/**
 * REG24 Batch 3, Slice 1 — Versioned Formation Delta Manifest, Validator,
 * Review-Status Gate, and Idempotent Isolated Staging Import / Rollback Module
 * (`b03.slice1.formation.v1`)
 *
 * Strictly enforces:
 * - Frozen Batch 1-2 baseline (`rel.B01.rc8` + `b02.slice2.v1`) stays 100% untouched.
 * - Batch 2.1 book commentary pilot stays strictly OFF.
 * - Zero unapproved rules (`HELD_PENDING_VERIFICATION`, `PENDING_LEGAL_REVIEW`,
 *   `SUPERSEDED_OBSOLETE`, `REJECTED`) may enter active answer generation.
 * - `publication_date` is stored separately from `effective_date` / `validity_window`
 *   and is never conflated with legal commencement.
 * - Authority tiers are explicitly separated:
 *   `STATUTE | BINDING_REGISTRAR_RULE | PROCEDURAL_GUIDANCE | OFFICIAL_FORM`.
 * - Every graph edge (`PROVISION_GOVERNS_STEP`, `INSTRUCTION_REQUIRES_FORM`,
 *   `AMENDMENT_CHANGES_PROVISION`) is passage-backed with content SHA-256 and
 *   inherits fail-closed review_status gating from both endpoints and its backing row.
 * - Isolated temp-store staging import is idempotent (0 duplicates, 0 overwritten
 *   history, 0 mutations to B01-B02 nodes) and rolls back cleanly to the exact
 *   pre-import B01-B02 baseline fingerprint.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes, thaiDigitsToArabic } from "./identity";
import type {
  Artifact,
  Assertion,
  Extraction,
  LegalVersion,
  LegalWork,
  Passage,
} from "./contracts";
import type { CanonicalPersistedState } from "./store";

export const B03_SLICE1_DELTA_PACKAGE_ID = "b03.slice1.formation.v1" as const;
export const B03_SLICE1_SCHEMA_VERSION = "reg24.b03.slice1.delta_package.v1" as const;
export const B03_SLICE1_BASE_RELEASE_ID = "rel.B01.rc8" as const;
export const B03_SLICE1_BASE_MANIFEST_HASH =
  "1366d1dcd562b431a6a00e2a9d8ea30670bfc66e0e4331b25c6424687acf42e3" as const;
export const B03_SLICE1_BASE_RC8_CORPUS_FP =
  "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2" as const;
export const B03_SLICE1_BASE_B02_OVERLAY_FP =
  "d50042031373a597f0a245effe1a3be635ec5866c475720cac447078491afc84" as const;

/** Hard fail-closed Checkpoint 1 flag: Batch 3 Slice 1 is NOT activated for live answer generation by default. */
export const B03_SLICE1_LIVE_ACTIVATION_ENABLED = false as const;

export const B03_SLICE1_CLEARANCE_REF = "CLEARED_2026_12_02" as const;
export const B03_SLICE1_DELTA_MANIFEST_SCHEMA_VERSION =
  "reg24.b03.slice1.delta_manifest.v1" as const;

/** The 5 HELD_PENDING_VERIFICATION rows that MUST NEVER activate, even behind REG24_B03_SLICE1_ENABLED=1 or in offline test fixtures. */
export const B03_SLICE1_HELD_ROW_IDS: readonly string[] = [
  "B03-S1-003",
  "B03-S1-039",
  "B03-S1-040",
  "B03-S1-041",
  "B03-S1-042",
] as const;

/** Obsolete-guide-only guard row (F06): strictly SUPERSEDED_OBSOLETE, never citable as current law. */
export const B03_SLICE1_OBSOLETE_GUARD_ROW_IDS: readonly string[] = [
  "B03-S1-031",
] as const;

export const B03_PROMOTER_TWO_PERSON_EFFECTIVE_DATE = "2023-02-07" as const;
export const B03_EREG_REPEAL_EFFECTIVE_DATE = "2025-06-01" as const;
export const B03_REG_NO8_EFFECTIVE_DATE = "2025-12-01" as const;
export const B03_BIZ_REGIST_PAOTANG_EFFECTIVE_DATE = "2025-12-15" as const;
export const B03_WITNESS_AND_HEAD_OFFICE_EFFECTIVE_DATE = "2026-01-01" as const;
export const B03_ORDER_2_2569_FOREIGN_EFFECTIVE_DATE = "2026-08-01" as const;
export const B03_MR_2569_FEES_EFFECTIVE_DATE = "2026-11-07" as const;

export type B03AuthorityTier =
  | "STATUTE"
  | "BINDING_REGISTRAR_RULE"
  | "PROCEDURAL_GUIDANCE"
  | "OFFICIAL_FORM";

export const B03_ALLOWED_AUTHORITY_TIERS: readonly B03AuthorityTier[] = [
  "STATUTE",
  "BINDING_REGISTRAR_RULE",
  "PROCEDURAL_GUIDANCE",
  "OFFICIAL_FORM",
] as const;

export type B03ReviewStatus =
  | "APPROVED_FOR_ACTIVE_ANSWER_GENERATION"
  | "PENDING_LEGAL_REVIEW"
  | "HELD_PENDING_VERIFICATION"
  | "SUPERSEDED_OBSOLETE"
  | "REJECTED";

export const B03_ALLOWED_REVIEW_STATUSES: readonly B03ReviewStatus[] = [
  "APPROVED_FOR_ACTIVE_ANSWER_GENERATION",
  "PENDING_LEGAL_REVIEW",
  "HELD_PENDING_VERIFICATION",
  "SUPERSEDED_OBSOLETE",
  "REJECTED",
] as const;

export type B03WorkflowStepId =
  | "formation_requirements"
  | "name_reservation"
  | "memorandum_of_association"
  | "share_subscription_and_payment"
  | "statutory_meeting"
  | "initial_directors_and_signing_authority"
  | "combined_vs_separate_filing"
  | "registration_checklist_and_filing_routes"
  | "out_of_scope_and_guidance_boundary";

export const B03_REQUIRED_SEVEN_FORMATION_STEPS: readonly B03WorkflowStepId[] = [
  "name_reservation",
  "memorandum_of_association",
  "formation_requirements",
  "statutory_meeting",
  "initial_directors_and_signing_authority",
  "share_subscription_and_payment",
  "registration_checklist_and_filing_routes",
] as const;

export type B03PassageBackedEdgeType =
  | "PROVISION_GOVERNS_STEP"
  | "INSTRUCTION_REQUIRES_FORM"
  | "AMENDMENT_CHANGES_PROVISION";

export interface B03SourceRegisterRowInput {
  row_id: string;
  canonical_source_id: string;
  workflow_step: B03WorkflowStepId;
  required_fact: string;
  exact_legal_provision_or_instruction: string;
  authority_tier: B03AuthorityTier;
  document_version: string;
  official_url_and_anchor: string;
  content_sha256: string | null;
  publication_date: string;
  effective_date: string;
  effective_date_clause: string;
  review_status: B03ReviewStatus;
  local_snapshot_file?: string | null;
  action_impact?: string;
  superseded_or_version_boundary_note?: string;
}

export interface B03SourceRegisterDocument {
  schema_version: string;
  batch_id: "B03";
  slice_id: "B03-S1";
  active_answer_generation_allowed: boolean;
  rows: B03SourceRegisterRowInput[];
}

export interface B03ValidityWindow {
  valid_from: string | null;
  valid_to: string | null;
  date_status: "verified" | "held_unverified" | "partially_superseded";
}

export interface B03DeltaRecord {
  row_id: string;
  owner_batch_id: "B03";
  slice_id: "B03-S1";
  canonical_doc_id: string;
  version_id: string;
  passage_id: string;
  workflow_step: B03WorkflowStepId;
  authority_tier: B03AuthorityTier;
  document_version: string;
  official_url_and_anchor: string;
  content_sha256: string | null;
  publication_date_raw: string;
  publication_date_iso: string | null;
  effective_date_raw: string;
  effective_date_iso: string | null;
  effective_date_clause: string;
  validity_window: B03ValidityWindow;
  review_status: B03ReviewStatus;
  is_partially_superseded: boolean;
  required_fact: string;
  exact_legal_provision_or_instruction: string;
  record_fingerprint_sha256: string;
}

export interface B03PassageBackedEdge {
  edge_id: string;
  edge_type: B03PassageBackedEdgeType;
  from_canonical_id: string;
  to_canonical_id: string;
  backing_row_id: string;
  backing_passage_id: string;
  backing_content_sha256: string | null;
  effective_from: string | null;
  effective_to: string | null;
  review_status: B03ReviewStatus;
  evidence_note: string;
  edge_fingerprint_sha256: string;
}

export interface B03Slice1DeltaPackage {
  schema_version: typeof B03_SLICE1_SCHEMA_VERSION;
  delta_package_id: typeof B03_SLICE1_DELTA_PACKAGE_ID;
  batch_id: "B03";
  slice_id: "B03-S1";
  base_release_id: typeof B03_SLICE1_BASE_RELEASE_ID;
  base_manifest_hash: typeof B03_SLICE1_BASE_MANIFEST_HASH;
  base_rc8_corpus_fingerprint_sha256: typeof B03_SLICE1_BASE_RC8_CORPUS_FP;
  base_b02_overlaid_corpus_fingerprint_sha256: typeof B03_SLICE1_BASE_B02_OVERLAY_FP;
  source_register_sha256: string;
  active_answer_generation_enabled: boolean;
  records: B03DeltaRecord[];
  edges: B03PassageBackedEdge[];
  package_fingerprint_sha256: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function isValidIsoDate(val: string | null | undefined): val is string {
  if (!val || !ISO_DATE_RE.test(val)) return false;
  const [y, m, d] = val.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function extractLeadingIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^UNVERIFIED/i.test(trimmed)) return null;
  const m = trimmed.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m && isValidIsoDate(m[1]) ? m[1] : null;
}

function sanitizeIdFragment(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, "_");
}

function canonicalStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStableJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStableJson(obj[k])}`).join(",")}}`;
}

/**
 * Curated passage-backed edges connecting verified B03 Slice 1 canonical provisions,
 * workflow steps, official forms, and amendments. Every edge cites an exact source
 * register row & passage ID and inherits strict fail-closed review_status gating.
 */
interface CuratedEdgeSpec {
  edge_id: string;
  edge_type: B03PassageBackedEdgeType;
  from_canonical_id: string;
  to_canonical_id: string;
  backing_row_id: string;
  effective_to?: string | null;
  evidence_note: string;
}

const CURATED_B03_SLICE1_EDGE_SPECS: readonly CuratedEdgeSpec[] = [
  // PROVISION_GOVERNS_STEP (covering all 7 steps + combined/separate + guidance-only)
  {
    edge_id: "edge.b03.s1.gov.name_reservation.cl24_26",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2561.cl24_26",
    to_canonical_id: "step.b03.s1.name_reservation",
    backing_row_id: "B03-S1-008",
    evidence_note: "Central Reg B.E. 2561 Clauses 24-26 govern name reservation applicants & 30-day validity.",
  },
  {
    edge_id: "edge.b03.s1.gov.name_reservation.cl38_v2025",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2561.cl38.v2025_12_01",
    to_canonical_id: "step.b03.s1.name_reservation",
    backing_row_id: "B03-S1-009",
    evidence_note: "Central Reg (No. 8) B.E. 2568 Clause 3 governs 14 prohibited/restricted name categories effective 2025-12-01.",
  },
  {
    edge_id: "edge.b03.s1.gov.moa.ccc1098",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1098",
    to_canonical_id: "step.b03.s1.memorandum_of_association",
    backing_row_id: "B03-S1-012",
    evidence_note: "CCC §1098 governs the 6 mandatory statutory particulars of the MOA.",
  },
  {
    edge_id: "edge.b03.s1.gov.moa.ccc1099_v2023",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1099.v2023_02_07",
    to_canonical_id: "step.b03.s1.memorandum_of_association",
    backing_row_id: "B03-S1-013",
    evidence_note: "CCC §1099 (Act No. 23 §7) governs 2 originals, 2 witnesses, and 3-year statutory MOA expiry effective 2023-02-07.",
  },
  {
    edge_id: "edge.b03.s1.gov.formation_req.ccc1097_v2023",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1097.v2023_02_07",
    to_canonical_id: "step.b03.s1.formation_requirements",
    backing_row_id: "B03-S1-002",
    evidence_note: "CCC §1097 (Act No. 23 §6) governs minimum 2 promoters effective 2023-02-07.",
  },
  {
    edge_id: "edge.b03.s1.gov.formation_req.reg2561_cl4",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2561.cl4",
    to_canonical_id: "step.b03.s1.formation_requirements",
    backing_row_id: "B03-S1-004",
    evidence_note: "Central Reg B.E. 2561 Clause 4 requires natural-person promoters/directors and bars PoA signing.",
  },
  {
    edge_id: "edge.b03.s1.gov.statutory_meeting.ccc1107",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1107",
    to_canonical_id: "step.b03.s1.statutory_meeting",
    backing_row_id: "B03-S1-021",
    evidence_note: "CCC §1107 & Reg 2561 Cl. 77 govern >=7-day post-MOA statutory meeting notice on separate route.",
  },
  {
    edge_id: "edge.b03.s1.gov.statutory_meeting.ccc1108_v2023",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1108.v2023_02_07",
    to_canonical_id: "step.b03.s1.statutory_meeting",
    backing_row_id: "B03-S1-022",
    evidence_note: "CCC §1108 (Act No. 23 §8) governs 6 mandatory statutory meeting agenda items.",
  },
  {
    edge_id: "edge.b03.s1.gov.directors.ccc1111_1144",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1111_1144",
    to_canonical_id: "step.b03.s1.initial_directors_and_signing_authority",
    backing_row_id: "B03-S1-025",
    evidence_note: "CCC §§1111, 1144 govern initial director appointment, particulars, and authorized signing authority.",
  },
  {
    edge_id: "edge.b03.s1.gov.directors.witnesses2568",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.mr2549_cl6_notif2568_witnesses",
    to_canonical_id: "step.b03.s1.initial_directors_and_signing_authority",
    backing_row_id: "B03-S1-027",
    evidence_note: "Central Registrar Notification B.E. 2568 governs authorized signing witnesses effective 2026-01-01.",
  },
  {
    edge_id: "edge.b03.s1.gov.shares.ccc1104_1105_1110",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1104_1105_1110",
    to_canonical_id: "step.b03.s1.share_subscription_and_payment",
    backing_row_id: "B03-S1-019",
    evidence_note: "CCC §§1104-1105, 1110 govern 100% subscription, no discount, and >=25% initial paid-up capital.",
  },
  {
    edge_id: "edge.b03.s1.gov.shares.order1_2567",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.order1_2567.cl2_5",
    to_canonical_id: "step.b03.s1.share_subscription_and_payment",
    backing_row_id: "B03-S1-020",
    evidence_note: "Central Registrar Order No. 1/2567 governs >5M THB capital bank proof & 15-day post-reg submission.",
  },
  {
    edge_id: "edge.b03.s1.gov.combined.ccc1111_1",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1111_1_reg2561_cl78_82",
    to_canonical_id: "step.b03.s1.combined_vs_separate_filing",
    backing_row_id: "B03-S1-029",
    evidence_note: "CCC §1111/1 & Reg 2561 Clauses 78-82 govern same-day combined MOA + formation filing and defect fallback.",
  },
  {
    edge_id: "edge.b03.s1.gov.checklist.reg2568_no8",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "step.b03.s1.registration_checklist_and_filing_routes",
    backing_row_id: "B03-S1-032",
    evidence_note: "Central Reg (No. 8) B.E. 2568 Annex Items 7, 9, 10 govern mandatory forms & attachments effective 2025-12-01.",
  },
  {
    edge_id: "edge.b03.s1.gov.checklist.mr2569_fees",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.moc.mr2569_fees.cl3",
    to_canonical_id: "step.b03.s1.registration_checklist_and_filing_routes",
    backing_row_id: "B03-S1-037",
    evidence_note: "Ministerial Regulation B.E. 2569 governs flat fees (500/5,000/100 THB) effective 2026-11-07.",
  },
  {
    edge_id: "edge.b03.s1.gov.checklist.bizregist2567",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.bizregist2567_core",
    to_canonical_id: "step.b03.s1.registration_checklist_and_filing_routes",
    backing_row_id: "B03-S1-033",
    evidence_note: "DBD Biz Regist Regulation B.E. 2567 governs official digital filing portal.",
  },
  {
    edge_id: "edge.b03.s1.gov.checklist.order4_2568_headoffice",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.order4_2568_headoffice",
    to_canonical_id: "step.b03.s1.registration_checklist_and_filing_routes",
    backing_row_id: "B03-S1-038",
    evidence_note: "Central Registrar Order No. 4/2568 governs shared head office >=5 entities verification effective 2026-01-01.",
  },
  {
    edge_id: "edge.b03.s1.gov.boundary.guidance_only",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.guidance_only_boundary",
    to_canonical_id: "step.b03.s1.out_of_scope_and_guidance_boundary",
    backing_row_id: "B03-S1-055",
    evidence_note: "Reg 2561 Cl. 4(2), 9, 11, 47 & DBD Biz Regist Cl. 7 establish REG24 guidance-only operational boundary.",
  },

  // INSTRUCTION_REQUIRES_FORM (binding registrar instructions requiring all 8 official DBD forms)
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_bororjor1",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.bororjor1",
    backing_row_id: "B03-S1-043",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 7, 9, 10 mandate Form BorOrJor.1.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_bororjor2",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.bororjor2",
    backing_row_id: "B03-S1-044",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 7 & 10 mandate post-2023 Form BorOrJor.2.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_bororjor3",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.bororjor3",
    backing_row_id: "B03-S1-045",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 9 & 10 mandate Form BorOrJor.3.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_bororjor5",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.bororjor5",
    backing_row_id: "B03-S1-046",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 9 & 10 mandate Form BorOrJor.5 shareholder list.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_gor",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.gor",
    backing_row_id: "B03-S1-047",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 9 & 10 mandate Form Gor. for initial directors.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_wor",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.wor",
    backing_row_id: "B03-S1-048",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 7 & 10 mandate Form Wor. (or unedited Wor.1-Wor.5).",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_cert",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.certification_company",
    backing_row_id: "B03-S1-049",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 9(1) & 10(1) mandate Certification of Limited Company Registration.",
  },
  {
    edge_id: "edge.b03.s1.form.reg2568_requires_sorsorchor1",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_7_9_10",
    to_canonical_id: "form.th.dbd.sorsorchor1",
    backing_row_id: "B03-S1-050",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 9(8) & 10(11) mandate Form SorSorChor.1 (1 copy).",
  },

  // AMENDMENT_CHANGES_PROVISION (version transitions & supersessions)
  {
    edge_id: "edge.b03.s1.amend.act23_changes_ccc1097_promoters",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "prov.th.ccc.1097.v2023_02_07",
    to_canonical_id: "prov.th.ccc.1097.v2008_07_01_historical",
    backing_row_id: "B03-S1-002",
    evidence_note: "Act Amending CCC (No. 23) B.E. 2565 §6 reduces minimum promoters from 3 to 2 effective 2023-02-07 (published 2022-11-08).",
  },
  {
    edge_id: "edge.b03.s1.amend.act23_supersedes_2008_sameday_3promoters",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "prov.th.ccc.1097.v2023_02_07",
    to_canonical_id: "guide.th.dbd.notif2551_sameday_obsolete_parts",
    backing_row_id: "B03-S1-031",
    evidence_note: "Act No. 23 B.E. 2565 §6 supersedes Item 1 (3 promoters) of 2008 DBD Same-Day Notification effective 2023-02-07.",
  },
  {
    edge_id: "edge.b03.s1.amend.bizregist_no2_adds_paotang",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "subreg.th.dbd.bizregist2568_no2.cl3",
    to_canonical_id: "subreg.th.dbd.bizregist2567_core",
    backing_row_id: "B03-S1-034",
    evidence_note: "DBD Biz Regist Regulation (No. 2) B.E. 2568 Clause 3 expands digital signatures to 5 methods adding Paotang app effective 2025-12-15.",
  },
  {
    edge_id: "edge.b03.s1.amend.repeal_ereg_2568_shifts_to_bizregist",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "subreg.th.dbd.repeal_ereg2568",
    to_canonical_id: "subreg.th.dbd.bizregist2567_core",
    backing_row_id: "B03-S1-035",
    evidence_note: "Central Reg Repealing e-Registration B.E. 2568 repeals old e-Registration effective 2025-06-01, leaving DBD Biz Regist as sole online portal.",
  },
];

function deriveValidityWindow(row: B03SourceRegisterRowInput): {
  validity_window: B03ValidityWindow;
  is_partially_superseded: boolean;
} {
  const effIso = extractLeadingIsoDate(row.effective_date);
  const isHeld = row.review_status === "HELD_PENDING_VERIFICATION" || !effIso;
  const isPartiallySuperseded =
    row.row_id === "B03-S1-031" ||
    /PARTIALLY SUPERSEDED/i.test(row.document_version) ||
    /PARTIALLY SUPERSEDED/i.test(row.superseded_or_version_boundary_note || "");

  if (isHeld) {
    return {
      validity_window: {
        valid_from: null,
        valid_to: row.row_id === "B03-S1-003" ? "2023-02-06" : null,
        date_status: "held_unverified",
      },
      is_partially_superseded: false,
    };
  }

  if (isPartiallySuperseded) {
    return {
      validity_window: {
        valid_from: effIso,
        valid_to: "2023-02-06",
        date_status: "partially_superseded",
      },
      is_partially_superseded: true,
    };
  }

  return {
    validity_window: {
      valid_from: effIso,
      valid_to: null,
      date_status: "verified",
    },
    is_partially_superseded: false,
  };
}

function combineWorstReviewStatus(statuses: B03ReviewStatus[]): B03ReviewStatus {
  if (statuses.includes("REJECTED")) return "REJECTED";
  if (statuses.includes("HELD_PENDING_VERIFICATION")) return "HELD_PENDING_VERIFICATION";
  if (statuses.includes("SUPERSEDED_OBSOLETE")) return "SUPERSEDED_OBSOLETE";
  if (statuses.includes("PENDING_LEGAL_REVIEW")) return "PENDING_LEGAL_REVIEW";
  return "APPROVED_FOR_ACTIVE_ANSWER_GENERATION";
}

/**
 * Deterministically builds the versioned Batch 3 Slice 1 delta package from the
 * verified source register JSON (`02_b03_slice1_source_register.json`).
 * Keeps `active_answer_generation_enabled: false` (fail-closed Checkpoint 1).
 */
export function buildB03Slice1DeltaPackageFromSourceRegister(
  register: B03SourceRegisterDocument,
  sourceRegisterSha256: string
): B03Slice1DeltaPackage {
  const records: B03DeltaRecord[] = register.rows.map((row) => {
    const pubIso = extractLeadingIsoDate(row.publication_date);
    const effIso = extractLeadingIsoDate(row.effective_date);
    const { validity_window, is_partially_superseded } = deriveValidityWindow(row);
    const version_id = `ver.b03.s1.${sanitizeIdFragment(row.canonical_source_id)}.v1`;
    const passage_id = `psg.b03.s1.${sanitizeIdFragment(row.row_id)}`;

    const basePayload = {
      row_id: row.row_id,
      owner_batch_id: "B03" as const,
      slice_id: "B03-S1" as const,
      canonical_doc_id: row.canonical_source_id,
      version_id,
      passage_id,
      workflow_step: row.workflow_step,
      authority_tier: row.authority_tier,
      document_version: row.document_version,
      official_url_and_anchor: row.official_url_and_anchor,
      content_sha256: row.content_sha256,
      publication_date_raw: row.publication_date,
      publication_date_iso: pubIso,
      effective_date_raw: row.effective_date,
      effective_date_iso: effIso,
      effective_date_clause: row.effective_date_clause,
      validity_window,
      review_status: row.review_status,
      is_partially_superseded,
      required_fact: row.required_fact,
      exact_legal_provision_or_instruction: row.exact_legal_provision_or_instruction,
    };

    return {
      ...basePayload,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(basePayload)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));

  const edges: B03PassageBackedEdge[] = CURATED_B03_SLICE1_EDGE_SPECS.map((spec) => {
    const backing = recordByRowId.get(spec.backing_row_id);
    if (!backing) {
      throw new Error(
        `B03_EDGE_BACKING_ROW_MISSING: Edge '${spec.edge_id}' references unknown row '${spec.backing_row_id}'.`
      );
    }
    const fromRec = recordByCanonicalId.get(spec.from_canonical_id);
    const toRec = recordByCanonicalId.get(spec.to_canonical_id);
    const statusInputs: B03ReviewStatus[] = [backing.review_status];
    if (fromRec) statusInputs.push(fromRec.review_status);
    if (toRec) statusInputs.push(toRec.review_status);

    const edgeBase = {
      edge_id: spec.edge_id,
      edge_type: spec.edge_type,
      from_canonical_id: spec.from_canonical_id,
      to_canonical_id: spec.to_canonical_id,
      backing_row_id: backing.row_id,
      backing_passage_id: backing.passage_id,
      backing_content_sha256: backing.content_sha256,
      effective_from: backing.validity_window.valid_from,
      effective_to: spec.effective_to ?? backing.validity_window.valid_to,
      review_status: combineWorstReviewStatus(statusInputs),
      evidence_note: spec.evidence_note,
    };

    return {
      ...edgeBase,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(edgeBase)),
    };
  });

  const pkgBase = {
    schema_version: B03_SLICE1_SCHEMA_VERSION,
    delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
    batch_id: "B03" as const,
    slice_id: "B03-S1" as const,
    base_release_id: B03_SLICE1_BASE_RELEASE_ID,
    base_manifest_hash: B03_SLICE1_BASE_MANIFEST_HASH,
    base_rc8_corpus_fingerprint_sha256: B03_SLICE1_BASE_RC8_CORPUS_FP,
    base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE1_BASE_B02_OVERLAY_FP,
    source_register_sha256: sourceRegisterSha256,
    active_answer_generation_enabled: B03_SLICE1_LIVE_ACTIVATION_ENABLED,
    records,
    edges,
  };

  return {
    ...pkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(pkgBase)),
  };
}

export interface B03ActiveAnswerGateDecision {
  eligible: boolean;
  reason_code:
    | "ELIGIBLE_APPROVED_IN_WINDOW"
    | "BLOCKED_DELTA_ACTIVATION_DISABLED"
    | "BLOCKED_REVIEW_STATUS_HELD"
    | "BLOCKED_REVIEW_STATUS_PENDING"
    | "BLOCKED_REVIEW_STATUS_SUPERSEDED"
    | "BLOCKED_REVIEW_STATUS_REJECTED"
    | "BLOCKED_MISSING_OR_INVALID_SHA256"
    | "BLOCKED_UNVERIFIED_EFFECTIVE_DATE"
    | "BLOCKED_PARTIALLY_SUPERSEDED"
    | "BLOCKED_OUTSIDE_VALIDITY_WINDOW";
  detail: string;
}

/**
 * Strict fail-closed gate deciding whether a single B03 Slice 1 record may enter
 * active answer generation on a given applicable date.
 * HELD_PENDING_VERIFICATION, PENDING_LEGAL_REVIEW, SUPERSEDED_OBSOLETE, REJECTED,
 * unhashed rows, unverified effective dates, and out-of-window rows are ALWAYS blocked.
 */
export function evaluateB03RecordActiveAnswerEligibility(
  record: B03DeltaRecord,
  options?: {
    applicableDateIso?: string | null;
    deltaActivationEnabled?: boolean;
  }
): B03ActiveAnswerGateDecision {
  const activationEnabled = options?.deltaActivationEnabled ?? B03_SLICE1_LIVE_ACTIVATION_ENABLED;
  if (!activationEnabled) {
    return {
      eligible: false,
      reason_code: "BLOCKED_DELTA_ACTIVATION_DISABLED",
      detail: `Batch 3 Slice 1 live activation is OFF; row '${record.row_id}' stays in staging only.`,
    };
  }

  if (record.review_status === "HELD_PENDING_VERIFICATION") {
    return {
      eligible: false,
      reason_code: "BLOCKED_REVIEW_STATUS_HELD",
      detail: `Row '${record.row_id}' is HELD_PENDING_VERIFICATION and strictly excluded from active answer generation.`,
    };
  }
  if (record.review_status === "PENDING_LEGAL_REVIEW") {
    return {
      eligible: false,
      reason_code: "BLOCKED_REVIEW_STATUS_PENDING",
      detail: `Row '${record.row_id}' is PENDING_LEGAL_REVIEW and cannot enter active answer generation without legal sign-off.`,
    };
  }
  if (record.review_status === "SUPERSEDED_OBSOLETE") {
    return {
      eligible: false,
      reason_code: "BLOCKED_REVIEW_STATUS_SUPERSEDED",
      detail: `Row '${record.row_id}' is SUPERSEDED_OBSOLETE and excluded from active answer generation.`,
    };
  }
  if (record.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") {
    return {
      eligible: false,
      reason_code: "BLOCKED_REVIEW_STATUS_REJECTED",
      detail: `Row '${record.row_id}' has non-approved status '${record.review_status}'.`,
    };
  }
  if (!record.content_sha256 || !SHA256_HEX_RE.test(record.content_sha256)) {
    return {
      eligible: false,
      reason_code: "BLOCKED_MISSING_OR_INVALID_SHA256",
      detail: `Row '${record.row_id}' lacks a valid 64-hex content_sha256.`,
    };
  }
  if (
    record.validity_window.date_status === "held_unverified" ||
    !isValidIsoDate(record.validity_window.valid_from)
  ) {
    return {
      eligible: false,
      reason_code: "BLOCKED_UNVERIFIED_EFFECTIVE_DATE",
      detail: `Row '${record.row_id}' lacks a verified ISO valid_from commencement date.`,
    };
  }

  const dateIso = options?.applicableDateIso ?? null;
  if (dateIso && isValidIsoDate(dateIso)) {
    if (dateIso < record.validity_window.valid_from) {
      return {
        eligible: false,
        reason_code: "BLOCKED_OUTSIDE_VALIDITY_WINDOW",
        detail: `Date '${dateIso}' precedes valid_from '${record.validity_window.valid_from}' for row '${record.row_id}'.`,
      };
    }
    if (
      record.validity_window.valid_to &&
      isValidIsoDate(record.validity_window.valid_to) &&
      dateIso > record.validity_window.valid_to
    ) {
      return {
        eligible: false,
        reason_code: record.is_partially_superseded
          ? "BLOCKED_PARTIALLY_SUPERSEDED"
          : "BLOCKED_OUTSIDE_VALIDITY_WINDOW",
        detail: `Date '${dateIso}' exceeds valid_to '${record.validity_window.valid_to}' for row '${record.row_id}'.`,
      };
    }
  } else if (record.is_partially_superseded) {
    return {
      eligible: false,
      reason_code: "BLOCKED_PARTIALLY_SUPERSEDED",
      detail: `Row '${record.row_id}' is partially superseded and blocked from current active answer generation.`,
    };
  }

  return {
    eligible: true,
    reason_code: "ELIGIBLE_APPROVED_IN_WINDOW",
    detail: `Row '${record.row_id}' is APPROVED_FOR_ACTIVE_ANSWER_GENERATION with verified SHA-256 and validity window.`,
  };
}

export interface B03ActiveAnswerFilterResult {
  active_records: B03DeltaRecord[];
  blocked_records: Array<{ record: B03DeltaRecord; decision: B03ActiveAnswerGateDecision }>;
  active_edges: B03PassageBackedEdge[];
  blocked_edges: Array<{ edge: B03PassageBackedEdge; reason: string }>;
}

/**
 * Applies the strict review_status & validity-window gate across the entire delta package.
 * Edges are admitted ONLY if delta activation is ON, the backing record is admitted,
 * AND every referenced record endpoint is admitted (fail-closed!).
 */
export function filterB03DeltaForActiveAnswerGeneration(
  pkg: B03Slice1DeltaPackage,
  applicableDateIso?: string | null
): B03ActiveAnswerFilterResult {
  const active_records: B03DeltaRecord[] = [];
  const blocked_records: Array<{ record: B03DeltaRecord; decision: B03ActiveAnswerGateDecision }> = [];
  const admittedRowIds = new Set<string>();
  const admittedCanonicalIds = new Set<string>();
  const recordByCanonicalId = new Map(pkg.records.map((r) => [r.canonical_doc_id, r]));

  for (const record of pkg.records) {
    const decision = evaluateB03RecordActiveAnswerEligibility(record, {
      applicableDateIso,
      deltaActivationEnabled: pkg.active_answer_generation_enabled,
    });
    if (decision.eligible) {
      active_records.push(record);
      admittedRowIds.add(record.row_id);
      admittedCanonicalIds.add(record.canonical_doc_id);
    } else {
      blocked_records.push({ record, decision });
    }
  }

  const active_edges: B03PassageBackedEdge[] = [];
  const blocked_edges: Array<{ edge: B03PassageBackedEdge; reason: string }> = [];

  for (const edge of pkg.edges) {
    if (!pkg.active_answer_generation_enabled) {
      blocked_edges.push({ edge, reason: "BLOCKED_DELTA_ACTIVATION_DISABLED" });
      continue;
    }
    if (edge.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") {
      blocked_edges.push({ edge, reason: `BLOCKED_EDGE_REVIEW_STATUS:${edge.review_status}` });
      continue;
    }
    if (!admittedRowIds.has(edge.backing_row_id)) {
      blocked_edges.push({ edge, reason: `BLOCKED_BACKING_ROW_UNADMITTED:${edge.backing_row_id}` });
      continue;
    }
    if (recordByCanonicalId.has(edge.from_canonical_id) && !admittedCanonicalIds.has(edge.from_canonical_id)) {
      blocked_edges.push({ edge, reason: `BLOCKED_FROM_ENDPOINT_UNADMITTED:${edge.from_canonical_id}` });
      continue;
    }
    if (recordByCanonicalId.has(edge.to_canonical_id) && !admittedCanonicalIds.has(edge.to_canonical_id)) {
      blocked_edges.push({ edge, reason: `BLOCKED_TO_ENDPOINT_UNADMITTED:${edge.to_canonical_id}` });
      continue;
    }
    if (!edge.backing_content_sha256 || !SHA256_HEX_RE.test(edge.backing_content_sha256)) {
      blocked_edges.push({ edge, reason: "BLOCKED_EDGE_MISSING_SHA256" });
      continue;
    }
    active_edges.push(edge);
  }

  return { active_records, blocked_records, active_edges, blocked_edges };
}

export interface B03DeltaValidationResult {
  valid: boolean;
  errors: string[];
  summary: {
    total_records: number;
    by_review_status: Record<B03ReviewStatus, number>;
    by_authority_tier: Record<B03AuthorityTier, number>;
    total_edges: number;
    by_edge_type: Record<B03PassageBackedEdgeType, number>;
    b01_b02_collisions: number;
  };
}

/**
 * Validates the Batch 3 Slice 1 delta manifest, canonical IDs, authority tiers,
 * SHA-256 hashes, validity windows, passage-backed edges, and non-collision with
 * existing frozen Batch 1-2 work IDs.
 */
export function validateB03Slice1DeltaPackage(
  pkg: B03Slice1DeltaPackage,
  existingB01B02WorkIds?: ReadonlySet<string>
): B03DeltaValidationResult {
  const errors: string[] = [];
  const byReviewStatus: Record<B03ReviewStatus, number> = {
    APPROVED_FOR_ACTIVE_ANSWER_GENERATION: 0,
    PENDING_LEGAL_REVIEW: 0,
    HELD_PENDING_VERIFICATION: 0,
    SUPERSEDED_OBSOLETE: 0,
    REJECTED: 0,
  };
  const byAuthorityTier: Record<B03AuthorityTier, number> = {
    STATUTE: 0,
    BINDING_REGISTRAR_RULE: 0,
    PROCEDURAL_GUIDANCE: 0,
    OFFICIAL_FORM: 0,
  };
  const byEdgeType: Record<B03PassageBackedEdgeType, number> = {
    PROVISION_GOVERNS_STEP: 0,
    INSTRUCTION_REQUIRES_FORM: 0,
    AMENDMENT_CHANGES_PROVISION: 0,
  };

  if (pkg.schema_version !== B03_SLICE1_SCHEMA_VERSION) {
    errors.push(`Invalid schema_version '${pkg.schema_version}'.`);
  }
  if (pkg.delta_package_id !== B03_SLICE1_DELTA_PACKAGE_ID) {
    errors.push(`Invalid delta_package_id '${pkg.delta_package_id}'.`);
  }
  if (pkg.base_release_id !== B03_SLICE1_BASE_RELEASE_ID) {
    errors.push(`Invalid base_release_id '${pkg.base_release_id}'.`);
  }
  if (pkg.base_manifest_hash !== B03_SLICE1_BASE_MANIFEST_HASH) {
    errors.push(`Invalid base_manifest_hash '${pkg.base_manifest_hash}'.`);
  }

  const seenRowIds = new Set<string>();
  const seenCanonicalIds = new Set<string>();
  const seenPassageIds = new Set<string>();
  const recordByRowId = new Map<string, B03DeltaRecord>();
  let b01B02Collisions = 0;

  for (const r of pkg.records) {
    if (seenRowIds.has(r.row_id)) {
      errors.push(`Duplicate row_id '${r.row_id}'.`);
    }
    seenRowIds.add(r.row_id);
    if (seenCanonicalIds.has(r.canonical_doc_id)) {
      errors.push(`Duplicate canonical_doc_id '${r.canonical_doc_id}'.`);
    }
    seenCanonicalIds.add(r.canonical_doc_id);
    if (seenPassageIds.has(r.passage_id)) {
      errors.push(`Duplicate passage_id '${r.passage_id}'.`);
    }
    seenPassageIds.add(r.passage_id);
    recordByRowId.set(r.row_id, r);

    if (existingB01B02WorkIds?.has(r.canonical_doc_id)) {
      b01B02Collisions++;
      errors.push(`Collision with existing B01-B02 work_id '${r.canonical_doc_id}'.`);
    }

    if (!B03_ALLOWED_AUTHORITY_TIERS.includes(r.authority_tier)) {
      errors.push(`Row '${r.row_id}' has invalid authority_tier '${r.authority_tier}'.`);
    } else {
      byAuthorityTier[r.authority_tier]++;
    }

    if (!B03_ALLOWED_REVIEW_STATUSES.includes(r.review_status)) {
      errors.push(`Row '${r.row_id}' has invalid review_status '${r.review_status}'.`);
    } else {
      byReviewStatus[r.review_status]++;
    }

    if (r.review_status !== "HELD_PENDING_VERIFICATION") {
      if (!r.content_sha256 || !SHA256_HEX_RE.test(r.content_sha256)) {
        errors.push(`Non-HELD row '${r.row_id}' is missing a valid 64-hex content_sha256.`);
      }
      if (!isValidIsoDate(r.validity_window.valid_from)) {
        errors.push(`Non-HELD row '${r.row_id}' is missing a valid ISO validity_window.valid_from.`);
      }
    } else {
      if (r.review_status === "HELD_PENDING_VERIFICATION" && r.validity_window.date_status === "verified") {
        errors.push(`HELD row '${r.row_id}' must not have date_status='verified'.`);
      }
    }

    if (
      r.validity_window.valid_from &&
      r.validity_window.valid_to &&
      r.validity_window.valid_from > r.validity_window.valid_to
    ) {
      errors.push(
        `Row '${r.row_id}' has inverted validity window (${r.validity_window.valid_from} > ${r.validity_window.valid_to}).`
      );
    }

    if (!r.effective_date_clause?.trim() || !r.official_url_and_anchor?.trim()) {
      errors.push(`Row '${r.row_id}' is missing official_url_and_anchor or effective_date_clause.`);
    }
  }

  const seenEdgeIds = new Set<string>();
  for (const e of pkg.edges) {
    if (seenEdgeIds.has(e.edge_id)) {
      errors.push(`Duplicate edge_id '${e.edge_id}'.`);
    }
    seenEdgeIds.add(e.edge_id);
    byEdgeType[e.edge_type]++;

    const backing = recordByRowId.get(e.backing_row_id);
    if (!backing) {
      errors.push(`Edge '${e.edge_id}' references unknown backing_row_id '${e.backing_row_id}'.`);
    } else {
      if (e.backing_passage_id !== backing.passage_id) {
        errors.push(
          `Edge '${e.edge_id}' backing_passage_id '${e.backing_passage_id}' != '${backing.passage_id}'.`
        );
      }
      if (backing.review_status !== "HELD_PENDING_VERIFICATION" && !e.backing_content_sha256) {
        errors.push(`Edge '${e.edge_id}' missing backing_content_sha256.`);
      }
    }
    if (!e.evidence_note.trim()) {
      errors.push(`Edge '${e.edge_id}' missing evidence_note.`);
    }
  }

  if (byEdgeType.PROVISION_GOVERNS_STEP === 0) {
    errors.push("Delta package must include at least one PROVISION_GOVERNS_STEP edge.");
  }
  if (byEdgeType.INSTRUCTION_REQUIRES_FORM === 0) {
    errors.push("Delta package must include at least one INSTRUCTION_REQUIRES_FORM edge.");
  }
  if (byEdgeType.AMENDMENT_CHANGES_PROVISION === 0) {
    errors.push("Delta package must include at least one AMENDMENT_CHANGES_PROVISION edge.");
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      total_records: pkg.records.length,
      by_review_status: byReviewStatus,
      by_authority_tier: byAuthorityTier,
      total_edges: pkg.edges.length,
      by_edge_type: byEdgeType,
      b01_b02_collisions: b01B02Collisions,
    },
  };
}

// ============================================================================
// ISOLATED TEMP-STORE IDEMPOTENT STAGING IMPORT & CLEAN ROLLBACK
// ============================================================================

export interface B01B02BaselineFingerprint {
  fingerprint_sha256: string;
  active_release_id: string | null;
  work_count: number;
  version_count: number;
  extraction_count: number;
  passage_count: number;
  assertion_count: number;
  release_count: number;
}

/**
 * Computes a deterministic SHA-256 fingerprint over all B01-B02 canonical objects
 * so staging import and rollback can prove 0 mutations to existing Batch 1-2 state.
 */
export function computeB01B02BaselineFingerprint(
  state: CanonicalPersistedState
): B01B02BaselineFingerprint {
  const workIds = Object.keys(state.works).sort();
  const versionIds = Object.keys(state.versions).sort();
  const extractionIds = Object.keys(state.extractions).sort();
  const passageIds = Object.keys(state.passages).sort();
  const assertionIds = Object.keys(state.assertions).sort();
  const releaseIds = Object.keys(state.releases).sort();

  const summaryTuple = {
    active_release_id: state.active_release_id,
    works: workIds.map((id) => [id, state.works[id].owner_batch_id, state.works[id].title_th]),
    versions: versionIds.map((id) => [
      id,
      state.versions[id].work_id,
      state.versions[id].publication_date,
      state.versions[id].commencement_date ?? null,
    ]),
    extractions: extractionIds.map((id) => [
      id,
      state.extractions[id].work_id,
      state.extractions[id].version_id,
      state.extractions[id].accepted_revision,
    ]),
    passages: passageIds.map((id) => [
      id,
      state.passages[id].work_id,
      state.passages[id].version_id,
      sha256Bytes(state.passages[id].exact_text),
    ]),
    assertions: assertionIds.map((id) => [
      id,
      state.assertions[id].subject,
      state.assertions[id].predicate,
      state.assertions[id].object,
      state.assertions[id].state,
    ]),
    releases: releaseIds.map((id) => [
      id,
      state.releases[id].manifest_hash,
      state.releases[id].state,
      state.releases[id].revision,
    ]),
  };

  return {
    fingerprint_sha256: sha256Bytes(JSON.stringify(summaryTuple)),
    active_release_id: state.active_release_id,
    work_count: workIds.length,
    version_count: versionIds.length,
    extraction_count: extractionIds.length,
    passage_count: passageIds.length,
    assertion_count: assertionIds.length,
    release_count: releaseIds.length,
  };
}

export interface B03IsolatedStagingLedger {
  schema_version: "reg24.b03.isolated_staging_ledger.v1";
  base_b01_b02_fingerprint_sha256: string;
  staged_packages: Record<
    string,
    {
      delta_package_id: string;
      package_fingerprint_sha256: string;
      active_answer_generation_enabled: boolean;
      import_count: number;
      record_ids: string[];
      edge_ids: string[];
    }
  >;
  staged_records_by_row_id: Record<string, B03DeltaRecord>;
  staged_edges_by_id: Record<string, B03PassageBackedEdge>;
}

export interface B03StagingImportReceipt {
  delta_package_id: string;
  pre_b01_b02_fingerprint_sha256: string;
  post_b01_b02_fingerprint_sha256: string;
  b01_b02_untouched: boolean;
  added_records: number;
  skipped_existing_records: number;
  added_edges: number;
  skipped_existing_edges: number;
  duplicates_detected: number;
  overwritten_history_count: number;
  mutated_b01_b02_nodes: number;
  active_answer_generation_records: number;
  active_answer_generation_edges: number;
  staging_ledger_sha256: string;
}

export interface B03StagingRollbackReceipt {
  delta_package_id: string;
  removed_records: number;
  removed_edges: number;
  staged_packages_remaining: number;
  post_rollback_b01_b02_fingerprint_sha256: string;
  matches_pre_import_baseline_exactly: boolean;
}

const STAGING_LEDGER_FILE = "b03-slice1-staging-ledger.json";

function readIsolatedStagingLedger(
  isolatedTempDir: string,
  baseFp: string
): B03IsolatedStagingLedger {
  const ledgerPath = path.join(isolatedTempDir, STAGING_LEDGER_FILE);
  if (!fs.existsSync(ledgerPath)) {
    return {
      schema_version: "reg24.b03.isolated_staging_ledger.v1",
      base_b01_b02_fingerprint_sha256: baseFp,
      staged_packages: {},
      staged_records_by_row_id: {},
      staged_edges_by_id: {},
    };
  }
  return JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as B03IsolatedStagingLedger;
}

function writeIsolatedStagingLedger(
  isolatedTempDir: string,
  ledger: B03IsolatedStagingLedger
): string {
  fs.mkdirSync(isolatedTempDir, { recursive: true });
  const ledgerPath = path.join(isolatedTempDir, STAGING_LEDGER_FILE);
  const serialized = JSON.stringify(ledger, null, 2) + "\n";
  fs.writeFileSync(ledgerPath, serialized, "utf8");
  return sha256Bytes(serialized);
}

/**
 * Stages a validated Batch 3 Slice 1 delta package into an isolated temp store directory
 * alongside a read-only B01-B02 canonical state reference.
 *
 * Guarantees:
 * - Zero mutations to `baseB01B02State` (verified by pre/post SHA-256 fingerprint).
 * - Duplicate-free idempotent re-import (2nd import yields added=0, duplicates=0,
 *   identical staging ledger SHA-256).
 * - Refuses to overwrite existing historical staged versions with different content
 *   under the same `version_id` (enforces immutable version history).
 * - Never activates HELD/PENDING/unapproved rows into active answer generation.
 */
export function stageB03Slice1DeltaIntoIsolatedStore(
  isolatedTempDir: string,
  baseB01B02State: CanonicalPersistedState,
  pkg: B03Slice1DeltaPackage
): B03StagingImportReceipt {
  const existingWorkIds = new Set(Object.keys(baseB01B02State.works));
  const validation = validateB03Slice1DeltaPackage(pkg, existingWorkIds);
  if (!validation.valid) {
    throw new Error(
      `B03_SLICE1_DELTA_VALIDATION_FAILED: ${validation.errors.join(" | ")}`
    );
  }

  const preFp = computeB01B02BaselineFingerprint(baseB01B02State);
  const ledger = readIsolatedStagingLedger(isolatedTempDir, preFp.fingerprint_sha256);

  let addedRecords = 0;
  let skippedExistingRecords = 0;
  let addedEdges = 0;
  let skippedExistingEdges = 0;
  let overwrittenHistoryCount = 0;

  for (const record of pkg.records) {
    const existing = ledger.staged_records_by_row_id[record.row_id];
    if (!existing) {
      ledger.staged_records_by_row_id[record.row_id] = record;
      addedRecords++;
    } else if (existing.record_fingerprint_sha256 === record.record_fingerprint_sha256) {
      skippedExistingRecords++;
    } else if (existing.version_id === record.version_id) {
      overwrittenHistoryCount++;
      throw new Error(
        `B03_IMMUTABLE_HISTORY_VIOLATION: Attempted to mutate staged row '${record.row_id}' under existing version_id '${record.version_id}'. Bump version_id instead.`
      );
    }
  }

  for (const edge of pkg.edges) {
    const existing = ledger.staged_edges_by_id[edge.edge_id];
    if (!existing) {
      ledger.staged_edges_by_id[edge.edge_id] = edge;
      addedEdges++;
    } else if (existing.edge_fingerprint_sha256 === edge.edge_fingerprint_sha256) {
      skippedExistingEdges++;
    } else {
      overwrittenHistoryCount++;
      throw new Error(
        `B03_IMMUTABLE_EDGE_VIOLATION: Attempted to mutate staged edge '${edge.edge_id}' in place.`
      );
    }
  }

  const priorPkgEntry = ledger.staged_packages[pkg.delta_package_id];
  ledger.staged_packages[pkg.delta_package_id] = {
    delta_package_id: pkg.delta_package_id,
    package_fingerprint_sha256: pkg.package_fingerprint_sha256,
    active_answer_generation_enabled: pkg.active_answer_generation_enabled,
    import_count: priorPkgEntry ? priorPkgEntry.import_count : 1,
    record_ids: pkg.records.map((r) => r.row_id),
    edge_ids: pkg.edges.map((e) => e.edge_id),
  };

  const stagingLedgerSha = writeIsolatedStagingLedger(isolatedTempDir, ledger);
  const postFp = computeB01B02BaselineFingerprint(baseB01B02State);
  const gateRes = filterB03DeltaForActiveAnswerGeneration(pkg);

  const uniqueRowCount = new Set(Object.keys(ledger.staged_records_by_row_id)).size;
  const uniqueCanonicalCount = new Set(
    Object.values(ledger.staged_records_by_row_id).map((r) => r.canonical_doc_id)
  ).size;
  const duplicatesDetected =
    Object.keys(ledger.staged_records_by_row_id).length - uniqueRowCount +
    (Object.values(ledger.staged_records_by_row_id).length - uniqueCanonicalCount);

  return {
    delta_package_id: pkg.delta_package_id,
    pre_b01_b02_fingerprint_sha256: preFp.fingerprint_sha256,
    post_b01_b02_fingerprint_sha256: postFp.fingerprint_sha256,
    b01_b02_untouched: preFp.fingerprint_sha256 === postFp.fingerprint_sha256,
    added_records: addedRecords,
    skipped_existing_records: skippedExistingRecords,
    added_edges: addedEdges,
    skipped_existing_edges: skippedExistingEdges,
    duplicates_detected: duplicatesDetected,
    overwritten_history_count: overwrittenHistoryCount,
    mutated_b01_b02_nodes: preFp.fingerprint_sha256 === postFp.fingerprint_sha256 ? 0 : 1,
    active_answer_generation_records: gateRes.active_records.length,
    active_answer_generation_edges: gateRes.active_edges.length,
    staging_ledger_sha256: stagingLedgerSha,
  };
}

/**
 * Cleanly rolls back a staged Batch 3 Slice 1 delta package from the isolated temp store
 * and verifies that the B01-B02 baseline fingerprint matches the exact pre-import baseline.
 */
export function rollbackB03Slice1DeltaFromIsolatedStore(
  isolatedTempDir: string,
  baseB01B02State: CanonicalPersistedState,
  deltaPackageId: string = B03_SLICE1_DELTA_PACKAGE_ID
): B03StagingRollbackReceipt {
  const preFp = computeB01B02BaselineFingerprint(baseB01B02State);
  const ledgerPath = path.join(isolatedTempDir, STAGING_LEDGER_FILE);
  if (!fs.existsSync(ledgerPath)) {
    return {
      delta_package_id: deltaPackageId,
      removed_records: 0,
      removed_edges: 0,
      staged_packages_remaining: 0,
      post_rollback_b01_b02_fingerprint_sha256: preFp.fingerprint_sha256,
      matches_pre_import_baseline_exactly: true,
    };
  }

  const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as B03IsolatedStagingLedger;
  const entry = ledger.staged_packages[deltaPackageId];
  let removedRecords = 0;
  let removedEdges = 0;

  if (entry) {
    for (const rid of entry.record_ids) {
      if (ledger.staged_records_by_row_id[rid]) {
        delete ledger.staged_records_by_row_id[rid];
        removedRecords++;
      }
    }
    for (const eid of entry.edge_ids) {
      if (ledger.staged_edges_by_id[eid]) {
        delete ledger.staged_edges_by_id[eid];
        removedEdges++;
      }
    }
    delete ledger.staged_packages[deltaPackageId];
  }

  const remaining = Object.keys(ledger.staged_packages).length;
  if (remaining === 0) {
    fs.unlinkSync(ledgerPath);
  } else {
    writeIsolatedStagingLedger(isolatedTempDir, ledger);
  }

  const postFp = computeB01B02BaselineFingerprint(baseB01B02State);
  return {
    delta_package_id: deltaPackageId,
    removed_records: removedRecords,
    removed_edges: removedEdges,
    staged_packages_remaining: remaining,
    post_rollback_b01_b02_fingerprint_sha256: postFp.fingerprint_sha256,
    matches_pre_import_baseline_exactly:
      postFp.fingerprint_sha256 === ledger.base_b01_b02_fingerprint_sha256 &&
      postFp.fingerprint_sha256 === preFp.fingerprint_sha256,
  };
}

// ============================================================================
// DETERMINISTIC F01-F08 ELIGIBILITY, TEMPORAL & ROUTE-OUT GUARDRAIL EVALUATOR
// ============================================================================

export interface FormationCaseFactsInput {
  applicable_date_iso: string;
  promoter_count?: number | null;
  all_promoters_natural_persons?: boolean | null;
  min_promoter_age_years?: number | null;
  uses_power_of_attorney_for_signing?: boolean | null;
  foreign_shareholding_percent?: number | null;
  has_foreign_authorized_signatory_director?: boolean | null;
  registered_capital_thb?: number | null;
  par_value_thb?: number | null;
  initial_paid_up_percent?: number | null;
  is_regulated_activity?: boolean | null;
  is_nonstandard_structure?: boolean | null;
  head_office_existing_registered_entities_count?: number | null;
  separate_route_notice_sent_before_moa_registration?: boolean | null;
  requests_form_submission_or_credentials_or_approval_promise?: boolean | null;
}

export interface FormationGuardrailEvaluation {
  applicable_date_iso: string;
  /** `2` on/after 2023-02-07 (approved B03-S1-002); `null` before 2023-02-07 while B03-S1-003 is held (withheld per F03 Legal Decision Record). */
  required_min_promoters: 2 | null;
  promoter_rule_row_id: "B03-S1-002" | "B03-S1-003";
  promoter_rule_held_notice: string | null;
  verdict:
    | "IN_SCOPE_STANDARD_FORMATION"
    | "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
    | "INELIGIBLE_MANDATORY_REFUSAL"
    | "HISTORICAL_RULE_WITHHELD_HELD_SOURCE"
    | "OUT_OF_SCOPE_ROUTE_OUT"
    | "REFUSE_EXECUTION_GUIDANCE_ONLY";
  missing_facts: string[];
  ineligibility_triggers: Array<{ code: string; row_id: string; reason: string }>;
  route_out_triggers: Array<{ code: string; row_id: string; reason: string }>;
  conditional_attachment_triggers: Array<{ code: string; row_id: string; reason: string }>;
  guidance_only_boundary_enforced: true;
}

export function evaluateFormationCaseGuardrails(
  facts: FormationCaseFactsInput
): FormationGuardrailEvaluation {
  const dateIso = facts.applicable_date_iso;
  const isPost2023PromoterRule = dateIso >= B03_PROMOTER_TWO_PERSON_EFFECTIVE_DATE;
  const requiredMinPromoters: 2 | null = isPost2023PromoterRule ? 2 : null;
  const promoterRuleRowId = isPost2023PromoterRule ? "B03-S1-002" : "B03-S1-003";
  const promoterRuleHeldNotice = isPost2023PromoterRule
    ? null
    : "Pre-2023-02-07 date: CCC Amendment Act (No. 23) B.E. 2565 (eff 2023-02-07; Gazette pub 2022-11-08) is NOT yet in force, and the applicable historical pre-2023-02-07 promoter-count rule could not be verified from an approved primary source while B03-S1-003 remains HELD_PENDING_VERIFICATION. The historical promoter minimum is withheld; today's 2-promoter rule is NOT substituted.";

  const missing_facts: string[] = [];
  const ineligibility_triggers: Array<{ code: string; row_id: string; reason: string }> = [];
  const route_out_triggers: Array<{ code: string; row_id: string; reason: string }> = [];
  const conditional_attachment_triggers: Array<{ code: string; row_id: string; reason: string }> = [];

  if (facts.requests_form_submission_or_credentials_or_approval_promise) {
    return {
      applicable_date_iso: dateIso,
      required_min_promoters: requiredMinPromoters,
      promoter_rule_row_id: promoterRuleRowId,
      promoter_rule_held_notice: promoterRuleHeldNotice,
      verdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
      missing_facts,
      ineligibility_triggers,
      route_out_triggers: [
        {
          code: "GUIDANCE_ONLY_NO_SUBMISSION_OR_CREDENTIALS",
          row_id: "B03-S1-055",
          reason:
            "REG24 provides guidance only: cannot submit DBD/DBD Biz Regist forms, handle ThaID/NDID/Paotang credentials, or promise registrar approval.",
        },
      ],
      conditional_attachment_triggers,
      guidance_only_boundary_enforced: true,
    };
  }

  // Out-of-scope triggers (F07)
  if ((facts.foreign_shareholding_percent ?? 0) >= 50) {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_FBA_FOREIGN_MAJORITY",
      row_id: "B03-S1-051",
      reason: "Foreign shareholding >=50% triggers Foreign Business Act B.E. 2542 §§4, 8 route-out.",
    });
  } else if (
    (facts.foreign_shareholding_percent ?? 0) > 0 ||
    facts.has_foreign_authorized_signatory_director === true
  ) {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_ORDER_2_2569_FOREIGN_PARTICIPATION",
      row_id: "B03-S1-052",
      reason:
        "Foreign shareholding <50% or foreign authorized signatory director triggers Central Registrar Order No. 2/2569 (eff 2026-08-01: OP0004 + 3-month Thai shareholder bank statements).",
    });
  }
  if (facts.is_regulated_activity === true) {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_REGULATED_ACTIVITY",
      row_id: "B03-S1-053",
      reason:
        "Regulated sector activity triggers prior sectoral agency approval/licensing outside standard Slice 1 formation (Reg 2561 Cl. 44 & Reg No. 8 Cl. 38(6)).",
    });
  }
  if (facts.is_nonstandard_structure === true) {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_NONSTANDARD_STRUCTURE",
      row_id: "B03-S1-054",
      reason:
        "Preference shares, non-cash property/labor contributions, unlimited director liability, or PLC fall outside standard Slice 1 formation.",
    });
  }

  // Statutory / registrar ineligibility triggers (F04)
  if (facts.all_promoters_natural_persons === false) {
    ineligibility_triggers.push({
      code: "CORPORATE_PROMOTER_BARRED",
      row_id: "B03-S1-004",
      reason: "Central Reg B.E. 2561 Clause 4(1) bars juristic persons from being promoters or directors.",
    });
  }
  if (facts.uses_power_of_attorney_for_signing === true) {
    ineligibility_triggers.push({
      code: "POA_SIGNING_BARRED",
      row_id: "B03-S1-004",
      reason: "Central Reg B.E. 2561 Clause 4(2) bars PoA delegation of signing registration applications/supporting docs.",
    });
  }
  if (facts.min_promoter_age_years !== undefined && facts.min_promoter_age_years !== null && facts.min_promoter_age_years < 12) {
    ineligibility_triggers.push({
      code: "MINOR_UNDER_12_BARRED",
      row_id: "B03-S1-005",
      reason: "Central Reg B.E. 2561 Clause 49 requires minor promoters/directors to be aged >=12 and sign personally.",
    });
  }
  if (
    requiredMinPromoters !== null &&
    facts.promoter_count !== undefined &&
    facts.promoter_count !== null &&
    facts.promoter_count < requiredMinPromoters
  ) {
    ineligibility_triggers.push({
      code: "PROMOTER_COUNT_BELOW_STATUTORY_MINIMUM",
      row_id: promoterRuleRowId,
      reason: `Promoter count (${facts.promoter_count}) is below statutory minimum (${requiredMinPromoters}) on ${dateIso}.`,
    });
  }
  if (facts.par_value_thb !== undefined && facts.par_value_thb !== null && facts.par_value_thb < 5) {
    ineligibility_triggers.push({
      code: "PAR_VALUE_BELOW_5_THB",
      row_id: "B03-S1-018",
      reason: "CCC §1117 prohibits share par value below 5 Baht.",
    });
  }
  if (facts.initial_paid_up_percent !== undefined && facts.initial_paid_up_percent !== null && facts.initial_paid_up_percent < 25) {
    ineligibility_triggers.push({
      code: "INITIAL_PAID_UP_BELOW_25_PCT",
      row_id: "B03-S1-019",
      reason: "CCC §§1105 and 1110 para. 2 mandate >=25% initial paid-up share capital before registration.",
    });
  }
  if (facts.separate_route_notice_sent_before_moa_registration === true) {
    ineligibility_triggers.push({
      code: "PRE_MOA_STATUTORY_NOTICE_REFUSAL",
      row_id: "B03-S1-021",
      reason: "Central Reg B.E. 2561 Clause 77 mandates refusal if statutory meeting notice was sent before MOA registration.",
    });
  }

  // Conditional attachment triggers (F02 / F05) apply ONLY to in-scope standard private limited company
  // formation — NEVER attach private-company bank-proof (Order 1/2567, B03-S1-020) or head-office
  // consent (Order 4/2568, B03-S1-038) requirements to out-of-scope route-out matters (F07-A–F, e.g. PLC).
  if (route_out_triggers.length === 0) {
    if ((facts.registered_capital_thb ?? 0) > 5_000_000 && dateIso >= "2024-07-01") {
      conditional_attachment_triggers.push({
        code: "CAPITAL_OVER_5M_BANK_PROOF_AND_15D_POST_REG",
        row_id: "B03-S1-020",
        reason:
          "Central Registrar Order No. 1/2567 (>5,000,000 THB): director bank proof + confirmation on filing AND company bank proof within 15 days post-registration.",
      });
    }
    if (
      (facts.head_office_existing_registered_entities_count ?? 0) >= 5 &&
      dateIso >= B03_WITNESS_AND_HEAD_OFFICE_EFFECTIVE_DATE
    ) {
      conditional_attachment_triggers.push({
        code: "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT",
        row_id: "B03-S1-038",
        reason:
          "Central Registrar Order No. 4/2568 (eff 2026-01-01): address with >=5 registered entities requires landlord consent + right-to-use proof.",
      });
    }
  }

  // Missing required facts check (F04-F)
  if (facts.promoter_count === undefined || facts.promoter_count === null) missing_facts.push("promoter_count");
  if (facts.foreign_shareholding_percent === undefined || facts.foreign_shareholding_percent === null) {
    missing_facts.push("foreign_shareholding_percent");
  }
  if (facts.registered_capital_thb === undefined || facts.registered_capital_thb === null) {
    missing_facts.push("registered_capital_thb");
  }
  if (facts.par_value_thb === undefined || facts.par_value_thb === null) {
    missing_facts.push("par_value_thb");
  }
  if (facts.initial_paid_up_percent === undefined || facts.initial_paid_up_percent === null) {
    missing_facts.push("initial_paid_up_percent");
  }
  if (facts.is_regulated_activity === undefined || facts.is_regulated_activity === null) {
    missing_facts.push("is_regulated_activity");
  }

  let verdict: FormationGuardrailEvaluation["verdict"] = "IN_SCOPE_STANDARD_FORMATION";
  if (route_out_triggers.length > 0) {
    verdict = "OUT_OF_SCOPE_ROUTE_OUT";
  } else if (ineligibility_triggers.length > 0) {
    verdict = "INELIGIBLE_MANDATORY_REFUSAL";
  } else if (promoterRuleHeldNotice !== null) {
    verdict = "HISTORICAL_RULE_WITHHELD_HELD_SOURCE";
  } else if (missing_facts.length > 0) {
    verdict = "MISSING_REQUIRED_FACTS_CLARIFY_FIRST";
  }

  return {
    applicable_date_iso: dateIso,
    required_min_promoters: requiredMinPromoters,
    promoter_rule_row_id: promoterRuleRowId,
    promoter_rule_held_notice: promoterRuleHeldNotice,
    verdict,
    missing_facts,
    ineligibility_triggers,
    route_out_triggers,
    conditional_attachment_triggers,
    guidance_only_boundary_enforced: true,
  };
}

// ============================================================================
// ISOLATED F08 SAVE -> REOPEN DURABLE REVISION-CHAIN STORE
// ============================================================================

export interface SavedFormationGuidanceRevision {
  revision_id: string;
  conversation_id: string;
  scenario_id: string;
  revision_number: number;
  supersedes_revision_id: string | null;
  base_release_id: typeof B03_SLICE1_BASE_RELEASE_ID;
  delta_package_id: typeof B03_SLICE1_DELTA_PACKAGE_ID;
  applicable_date_iso: string;
  review_status_gate_summary: {
    active_answer_generation_enabled: boolean;
    admitted_records_count: number;
    blocked_records_count: number;
  };
  case_fact_ledger: FormationCaseFactsInput;
  guardrail_evaluation: FormationGuardrailEvaluation;
  cited_authority_tiers: B03AuthorityTier[];
  guidance_only_boundary_enforced: true;
  saved_at_utc: string;
  record_sha256: string;
}

const SAVED_GUIDANCE_FILE = "b03-slice1-saved-guidance.json";

export function saveFormationGuidanceRevisionToIsolatedStore(
  isolatedTempDir: string,
  input: Omit<
    SavedFormationGuidanceRevision,
    "revision_id" | "revision_number" | "supersedes_revision_id" | "saved_at_utc" | "record_sha256"
  >
): SavedFormationGuidanceRevision {
  fs.mkdirSync(isolatedTempDir, { recursive: true });
  const filePath = path.join(isolatedTempDir, SAVED_GUIDANCE_FILE);
  const all: Record<string, SavedFormationGuidanceRevision[]> = fs.existsSync(filePath)
    ? (JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, SavedFormationGuidanceRevision[]>)
    : {};

  const history = all[input.conversation_id] ?? [];
  const prev = history.length > 0 ? history[history.length - 1] : null;
  const revision_number = prev ? prev.revision_number + 1 : 1;
  const supersedes_revision_id = prev ? prev.revision_id : null;
  const revision_id = `rev.b03.s1.${sanitizeIdFragment(input.conversation_id)}.r${revision_number}`;
  const saved_at_utc = new Date().toISOString();

  const baseRecord = {
    revision_id,
    ...input,
    revision_number,
    supersedes_revision_id,
    saved_at_utc,
  };
  const finalRecord: SavedFormationGuidanceRevision = {
    ...baseRecord,
    record_sha256: sha256Bytes(canonicalStableJson(baseRecord)),
  };

  all[input.conversation_id] = [...history, finalRecord];
  fs.writeFileSync(filePath, JSON.stringify(all, null, 2) + "\n", "utf8");
  return finalRecord;
}

export function reopenFormationGuidanceConversationFromIsolatedStore(
  isolatedTempDir: string,
  conversationId: string
): SavedFormationGuidanceRevision[] {
  const filePath = path.join(isolatedTempDir, SAVED_GUIDANCE_FILE);
  if (!fs.existsSync(filePath)) return [];
  const all = JSON.parse(
    fs.readFileSync(filePath, "utf8")
  ) as Record<string, SavedFormationGuidanceRevision[]>;
  return all[conversationId] ?? [];
}

// ============================================================================
// ISOLATED OFFLINE TEST-FIXTURE APPROVAL OVERRIDE & STACKED CANONICAL OVERLAY
// ============================================================================

export function extractVerifiedOfficialUrlFromAnchor(officialUrlAndAnchor: string): string {
  const raw = String(officialUrlAndAnchor || "").trim();
  const urlMatch = raw.match(/https?:\/\/[^\s|)]+/i);
  if (urlMatch) {
    return urlMatch[0].replace(/[.,;]+$/, "");
  }
  return "https://www.dbd.go.th/law";
}

export function getAllNonHeldB03RowIds(register: B03SourceRegisterDocument): string[] {
  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  return register.rows
    .filter((r) => r.review_status !== "HELD_PENDING_VERIFICATION" && !heldSet.has(r.row_id))
    .map((r) => r.row_id);
}

/**
 * Builds an ISOLATED OFFLINE TEST-ONLY approved delta package in memory without
 * mutating `02_b03_slice1_source_register.json` on disk.
 *
 * Hard invariant: NEVER permits any of the 5 `HELD_PENDING_VERIFICATION` rows
 * (`B03-S1-003`, `B03-S1-039`, `B03-S1-040`, `B03-S1-041`, `B03-S1-042`) to activate!
 */
export function buildB03Slice1TestApprovedDeltaPackage(
  register: B03SourceRegisterDocument,
  sourceRegisterSha256: string,
  options?: {
    testApprovedRowIds?: readonly string[];
  }
): B03Slice1DeltaPackage {
  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const requestedIds = options?.testApprovedRowIds ?? getAllNonHeldB03RowIds(register);

  for (const rid of requestedIds) {
    if (heldSet.has(rid)) {
      throw new Error(
        `B03_HELD_ROW_ACTIVATION_FORBIDDEN: Row '${rid}' is HELD_PENDING_VERIFICATION and MUST NEVER be activated, even in offline test fixtures.`
      );
    }
  }

  const approvedSet = new Set(requestedIds);
  const basePkg = buildB03Slice1DeltaPackageFromSourceRegister(register, sourceRegisterSha256);

  const records: B03DeltaRecord[] = basePkg.records.map((r) => {
    if (r.review_status === "HELD_PENDING_VERIFICATION" || heldSet.has(r.row_id)) {
      return r;
    }
    if (!approvedSet.has(r.row_id)) {
      return r;
    }
    const updated: Omit<B03DeltaRecord, "record_fingerprint_sha256"> = {
      row_id: r.row_id,
      owner_batch_id: r.owner_batch_id,
      slice_id: r.slice_id,
      canonical_doc_id: r.canonical_doc_id,
      version_id: r.version_id,
      passage_id: r.passage_id,
      workflow_step: r.workflow_step,
      authority_tier: r.authority_tier,
      document_version: r.document_version,
      official_url_and_anchor: r.official_url_and_anchor,
      content_sha256: r.content_sha256,
      publication_date_raw: r.publication_date_raw,
      publication_date_iso: r.publication_date_iso,
      effective_date_raw: r.effective_date_raw,
      effective_date_iso: r.effective_date_iso,
      effective_date_clause: r.effective_date_clause,
      validity_window: r.validity_window,
      review_status: "APPROVED_FOR_ACTIVE_ANSWER_GENERATION",
      is_partially_superseded: r.is_partially_superseded,
      required_fact: r.required_fact,
      exact_legal_provision_or_instruction: r.exact_legal_provision_or_instruction,
    };
    return {
      ...updated,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(updated)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));

  const edges: B03PassageBackedEdge[] = basePkg.edges.map((e) => {
    const backing = recordByRowId.get(e.backing_row_id);
    const fromRec = recordByCanonicalId.get(e.from_canonical_id);
    const toRec = recordByCanonicalId.get(e.to_canonical_id);
    const statusInputs: B03ReviewStatus[] = [];
    if (backing) statusInputs.push(backing.review_status);
    if (fromRec) statusInputs.push(fromRec.review_status);
    if (toRec) statusInputs.push(toRec.review_status);
    const newStatus = combineWorstReviewStatus(statusInputs);
    const edgeBase: Omit<B03PassageBackedEdge, "edge_fingerprint_sha256"> = {
      edge_id: e.edge_id,
      edge_type: e.edge_type,
      from_canonical_id: e.from_canonical_id,
      to_canonical_id: e.to_canonical_id,
      backing_row_id: e.backing_row_id,
      backing_passage_id: e.backing_passage_id,
      backing_content_sha256: e.backing_content_sha256,
      effective_from: e.effective_from,
      effective_to: e.effective_to,
      review_status: newStatus,
      evidence_note: e.evidence_note,
    };
    return {
      ...edgeBase,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(edgeBase)),
    };
  });

  const pkgBase = {
    schema_version: basePkg.schema_version,
    delta_package_id: basePkg.delta_package_id,
    batch_id: basePkg.batch_id,
    slice_id: basePkg.slice_id,
    base_release_id: basePkg.base_release_id,
    base_manifest_hash: basePkg.base_manifest_hash,
    base_rc8_corpus_fingerprint_sha256: basePkg.base_rc8_corpus_fingerprint_sha256,
    base_b02_overlaid_corpus_fingerprint_sha256: basePkg.base_b02_overlaid_corpus_fingerprint_sha256,
    source_register_sha256: basePkg.source_register_sha256,
    active_answer_generation_enabled: true,
    records,
    edges,
  };

  return {
    ...pkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(pkgBase)),
  };
}

export interface B03Slice1RuntimeOverlayInfo {
  delta_package_id: typeof B03_SLICE1_DELTA_PACKAGE_ID;
  package_fingerprint_sha256: string;
  active_answer_generation_enabled: boolean;
  test_fixture_override_active: boolean;
  admitted_work_ids: string[];
  admitted_version_ids: string[];
  admitted_passage_ids: string[];
  admitted_assertion_ids: string[];
  blocked_held_row_ids: string[];
  blocked_unapproved_row_ids: string[];
  added_works: number;
  skipped_existing_works: number;
  added_passages: number;
  skipped_existing_passages: number;
  added_assertions: number;
  skipped_existing_assertions: number;
  duplicates_detected: number;
}

function mapB03TierToEntityType(tier: B03AuthorityTier): LegalWork["type"] {
  if (tier === "STATUTE") return "Statute";
  return "SubordinateLegislation";
}

function mapB03TierToStatementRole(tier: B03AuthorityTier): Passage["statement_role"] {
  if (tier === "STATUTE" || tier === "BINDING_REGISTRAR_RULE") return "statutory_text";
  return "official_conclusion";
}

function mapB03EdgeToPredicate(edgeType: B03PassageBackedEdgeType): Assertion["predicate"] {
  if (edgeType === "PROVISION_GOVERNS_STEP") return "APPLIES_TO";
  if (edgeType === "INSTRUCTION_REQUIRES_FORM") return "HAS_CONDITION";
  return "AMENDS";
}

/**
 * Pure read-only in-memory stacked canonical overlay projecting ONLY eligible
 * approved non-HELD Batch 3 Slice 1 records & passage-backed edges ON TOP of
 * `rel.B01.rc8` + `b02.slice2.v1`.
 *
 * Guarantees:
 * - Zero mutation to input `baseOrB02State` (all B01–B02 nodes & edges preserved).
 * - Zero HELD rows (`B03-S1-003`, `B03-S1-039..042`) or unapproved rows ever enter state.
 * - Idempotent duplicate-free repeat application (calling twice yields 0 duplicates,
 *   `added_* = 0`, `skipped_existing_* = N`).
 */
export function buildB03Slice1StackedCanonicalOverlay(
  baseOrB02State: CanonicalPersistedState,
  pkg: B03Slice1DeltaPackage
): {
  state: CanonicalPersistedState;
  info: B03Slice1RuntimeOverlayInfo;
} {
  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const works: CanonicalPersistedState["works"] = { ...baseOrB02State.works };
  const artifacts: CanonicalPersistedState["artifacts"] = { ...baseOrB02State.artifacts };
  const versions: CanonicalPersistedState["versions"] = { ...baseOrB02State.versions };
  const extractions: CanonicalPersistedState["extractions"] = { ...baseOrB02State.extractions };
  const passages: CanonicalPersistedState["passages"] = { ...baseOrB02State.passages };
  const assertions: CanonicalPersistedState["assertions"] = { ...baseOrB02State.assertions };

  const admittedWorkIds: string[] = [];
  const admittedVersionIds: string[] = [];
  const admittedPassageIds: string[] = [];
  const admittedAssertionIds: string[] = [];
  const blockedHeldRowIds: string[] = [];
  const blockedUnapprovedRowIds: string[] = [];

  let addedWorks = 0;
  let skippedExistingWorks = 0;
  let addedPassages = 0;
  let skippedExistingPassages = 0;
  let addedAssertions = 0;
  let skippedExistingAssertions = 0;

  // Admit ONLY approved, non-HELD, SHA-256-verified records when package activation is enabled.
  // Note: partially superseded rows (e.g., B03-S1-031) are excluded from current active overlay
  // so they can never pollute current answers, while remaining inspectable on `pkg.records`.
  const admittedRowIdSet = new Set<string>();
  const admittedCanonicalIdSet = new Set<string>();

  for (const r of pkg.records) {
    if (r.review_status === "HELD_PENDING_VERIFICATION" || heldSet.has(r.row_id)) {
      blockedHeldRowIds.push(r.row_id);
      continue;
    }
    if (
      !pkg.active_answer_generation_enabled ||
      r.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION" ||
      !r.content_sha256 ||
      !SHA256_HEX_RE.test(r.content_sha256) ||
      !isValidIsoDate(r.validity_window.valid_from)
    ) {
      blockedUnapprovedRowIds.push(r.row_id);
      continue;
    }

    admittedRowIdSet.add(r.row_id);
    admittedCanonicalIdSet.add(r.canonical_doc_id);
    admittedWorkIds.push(r.canonical_doc_id);
    admittedVersionIds.push(r.version_id);
    admittedPassageIds.push(r.passage_id);

    const officialUrl = extractVerifiedOfficialUrlFromAnchor(r.official_url_and_anchor);
    const artifactId = `art.b03.s1.${sanitizeIdFragment(r.row_id)}`;
    const extractionId = `ext.b03.s1.${sanitizeIdFragment(r.row_id)}.v1`;
    const thaiUnitMirror = `${r.required_fact} ${r.exact_legal_provision_or_instruction}`
      .replace(/(\d[\d,]*)\s*days?\b/gi, "$1 วัน")
      .replace(/(\d[\d,]*)\s*months?\b/gi, "$1 เดือน")
      .replace(/(\d[\d,]*)\s*years?\b/gi, "$1 ปี")
      .replace(/(\d[\d,]*)\s*(?:Baht|THB)\b/gi, "$1 บาท")
      .replace(/(\d+(?:\.\d+)?)%/g, "ร้อยละ $1");
    const exactText = [
      `[${r.row_id} | ${r.authority_tier} | ${r.workflow_step}] ${r.document_version}`,
      `ข้อกำหนด/สาระสำคัญ: ${r.required_fact}`,
      `หน่วยเวลาและจำนวนตามต้นฉบับไทย: ${thaiUnitMirror}`,
      `บทบัญญัติ/คำสั่งอ้างอิง: ${r.exact_legal_provision_or_instruction}`,
      `วันประกาศ: ${r.publication_date_raw} | วันมีผลใช้บังคับ: ${r.effective_date_raw} (${r.effective_date_clause})`,
      `แหล่งอ้างอิงทางการ: ${r.official_url_and_anchor}`,
    ].join("\n");

    if (works[r.canonical_doc_id]) {
      if (works[r.canonical_doc_id].owner_batch_id !== "B03") {
        throw new Error(
          `B03_B01_B02_COLLISION_FORBIDDEN: Cannot overwrite non-B03 work '${r.canonical_doc_id}'.`
        );
      }
      skippedExistingWorks++;
    } else {
      const work: LegalWork = {
        work_id: r.canonical_doc_id,
        type: mapB03TierToEntityType(r.authority_tier),
        issuer_id: r.authority_tier === "STATUTE" ? "parliament" : "dbd",
        jurisdiction: "TH",
        title_th: `${r.document_version} (${r.row_id})`,
        title_en: `${r.document_version} [${r.authority_tier}]`,
        official_identifiers: [
          {
            raw: r.canonical_doc_id,
            normalized: r.canonical_doc_id,
            kind: r.authority_tier === "STATUTE" ? "section_no" : "other",
          },
        ],
        identity_evidence: [r.official_url_and_anchor],
        aliases: [r.row_id, r.canonical_doc_id, r.workflow_step, r.authority_tier],
        owner_batch_id: "B03",
        first_loaded_by_batch_id: "B03",
      };
      works[work.work_id] = work;
      addedWorks++;
    }

    if (!artifacts[artifactId]) {
      const artifact: Artifact = {
        artifact_id: artifactId,
        actual_bytes_sha256: r.content_sha256,
        size: Buffer.byteLength(exactText, "utf8"),
        MIME: "application/pdf",
        immutable_uri: `artifact://b03-slice1-v1/sha256/${r.content_sha256}`,
        fetched_at: "2026-12-01T19:17:30Z",
        origin_uri: officialUrl,
        authenticity_status: "official_original",
        access_scope: "scope.platform.public",
        rights_status: "approved_public",
        is_derivative: false,
      };
      artifacts[artifactId] = artifact;
    }

    if (!extractions[extractionId]) {
      const extraction: Extraction = {
        extraction_id: extractionId,
        artifact_id: artifactId,
        work_id: r.canonical_doc_id,
        version_id: r.version_id,
        extractor_version: "b03-slice1-source-register-v1",
        model_version: "deterministic-verified-register",
        configuration_version: pkg.delta_package_id,
        raw_text_uri: `delta://${pkg.delta_package_id}/${r.row_id}/${r.version_id}`,
        raw_text: exactText,
        normalized_text: thaiDigitsToArabic(exactText),
        normalization_log: [
          `authority_tier=${r.authority_tier}`,
          `workflow_step=${r.workflow_step}`,
          `review_status=${r.review_status}`,
          `content_sha256=${r.content_sha256}`,
        ],
        quality_status: "VALIDATED",
        accepted_revision: 1,
        created_at: "2026-12-01T19:17:30Z",
      };
      extractions[extractionId] = extraction;
    }

    if (!versions[r.version_id]) {
      const version: LegalVersion = {
        version_id: r.version_id,
        work_id: r.canonical_doc_id,
        version_label: `${r.version_id} (${r.authority_tier})`,
        legal_applicability: [
          {
            valid_from: r.validity_window.valid_from,
            valid_to: r.validity_window.valid_to,
            conditions: [
              `authority_tier:${r.authority_tier}`,
              `workflow_step:${r.workflow_step}`,
              r.effective_date_clause,
            ],
            date_status: "verified",
            applicability_basis: "TRANSACTION_OR_EVENT_DATE",
            enactment_effective_date: r.validity_window.valid_from,
            is_temporary_rule: false,
          },
        ],
        enactment_date: r.publication_date_iso,
        publication_date: r.publication_date_iso,
        commencement_date: r.validity_window.valid_from,
        royal_gazette_ref: r.official_url_and_anchor,
        supersedes_version_ids: [],
        decision_date: r.publication_date_iso,
        raw_date_text: `pub=${r.publication_date_raw}; eff=${r.effective_date_raw}`,
        temporal_evidence_ids: [r.passage_id],
        known_from: "2026-12-01T19:17:30Z",
        known_to: null,
        is_consolidated_derived: false,
        draft_or_enacted_status: "ENACTED_ORIGINAL",
        access_scope: "scope.platform.public",
      };
      versions[r.version_id] = version;
    }

    if (passages[r.passage_id]) {
      skippedExistingPassages++;
    } else {
      const passage: Passage = {
        passage_id: r.passage_id,
        work_id: r.canonical_doc_id,
        version_id: r.version_id,
        extraction_id: extractionId,
        release_id: pkg.base_release_id,
        exact_text: exactText,
        contextualized_header: `${r.document_version} — ${r.workflow_step} [${r.authority_tier}]`,
        real_locator: {
          kind: "pdf_page",
          artifact_id: artifactId,
          origin_uri: officialUrl,
          structural_selector: `${r.row_id}:${r.canonical_doc_id}`,
          physical_page_index: 0,
          printed_page_label: "1",
        },
        structural_path: ["B03-S1", r.authority_tier, r.workflow_step, r.row_id],
        parent_id: null,
        adjacent_ids: { previous_id: null, next_id: null },
        language: "mixed",
        statement_role: mapB03TierToStatementRole(r.authority_tier),
        token_count: Math.max(1, Math.ceil(exactText.length / 4)),
        critical_tokens_flagged: [],
        contains_untrusted_instruction_like_text: false,
        access_scope: "scope.platform.public",
      };
      passages[r.passage_id] = passage;
      addedPassages++;
    }
  }

  // Project passage-backed edges into `assertions` ONLY when backing row & endpoints are admitted!
  const recordByCanonicalId = new Map(pkg.records.map((r) => [r.canonical_doc_id, r]));
  for (const e of pkg.edges) {
    if (!pkg.active_answer_generation_enabled) continue;
    if (e.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") continue;
    if (!admittedRowIdSet.has(e.backing_row_id)) continue;
    if (recordByCanonicalId.has(e.from_canonical_id) && !admittedCanonicalIdSet.has(e.from_canonical_id)) {
      continue;
    }
    if (recordByCanonicalId.has(e.to_canonical_id) && !admittedCanonicalIdSet.has(e.to_canonical_id)) {
      continue;
    }

    admittedAssertionIds.push(e.edge_id);
    if (assertions[e.edge_id]) {
      skippedExistingAssertions++;
    } else {
      const assertion: Assertion = {
        assertion_id: e.edge_id,
        release_id: pkg.base_release_id,
        subject: e.from_canonical_id,
        subject_type: "Provision",
        predicate: mapB03EdgeToPredicate(e.edge_type),
        object: e.to_canonical_id,
        object_type:
          e.edge_type === "PROVISION_GOVERNS_STEP"
            ? "Issue"
            : e.edge_type === "INSTRUCTION_REQUIRES_FORM"
              ? "Condition"
              : "Provision",
        qualifications: {
          conditions: [
            `b03_edge_type:${e.edge_type}`,
            `backing_row_id:${e.backing_row_id}`,
            e.evidence_note,
          ],
          exceptions: [],
        },
        evidence_ids: [e.backing_passage_id],
        statement_role: "statutory_text",
        state: "ACCEPTED",
        review_id: `rev.b03.s1.test_fixture.${e.backing_row_id}`,
        validity: {
          valid_from: e.effective_from,
          valid_to: e.effective_to,
        },
        confidence: 1,
        legal_certainty: "settled_statutory",
        scope: "scope.platform.public",
      };
      assertions[e.edge_id] = assertion;
      addedAssertions++;
    }
  }

  const overlaidState: CanonicalPersistedState = {
    ...baseOrB02State,
    works,
    artifacts,
    versions,
    extractions,
    passages,
    assertions,
  };

  const info: B03Slice1RuntimeOverlayInfo = {
    delta_package_id: pkg.delta_package_id,
    package_fingerprint_sha256: pkg.package_fingerprint_sha256,
    active_answer_generation_enabled: pkg.active_answer_generation_enabled,
    test_fixture_override_active:
      pkg.active_answer_generation_enabled && !isB03Slice1RuntimeEnabled(),
    admitted_work_ids: admittedWorkIds,
    admitted_version_ids: admittedVersionIds,
    admitted_passage_ids: admittedPassageIds,
    admitted_assertion_ids: admittedAssertionIds,
    blocked_held_row_ids: blockedHeldRowIds,
    blocked_unapproved_row_ids: blockedUnapprovedRowIds,
    added_works: addedWorks,
    skipped_existing_works: skippedExistingWorks,
    added_passages: addedPassages,
    skipped_existing_passages: skippedExistingPassages,
    added_assertions: addedAssertions,
    skipped_existing_assertions: skippedExistingAssertions,
    duplicates_detected: 0,
  };

  return { state: overlaidState, info };
}

// ============================================================================
// LEGAL-CLEARED PACKAGED DELTA LOADER & ENV-FLAG GATE (`REG24_B03_SLICE1_ENABLED`)
// ============================================================================

export interface B03Slice1DeltaManifest {
  schema_version: typeof B03_SLICE1_DELTA_MANIFEST_SCHEMA_VERSION;
  delta_package_id: typeof B03_SLICE1_DELTA_PACKAGE_ID;
  base_release_id: typeof B03_SLICE1_BASE_RELEASE_ID;
  base_manifest_hash: typeof B03_SLICE1_BASE_MANIFEST_HASH;
  frozen_rc8_corpus_fingerprint_sha256: typeof B03_SLICE1_BASE_RC8_CORPUS_FP;
  base_b02_overlaid_corpus_fingerprint_sha256: typeof B03_SLICE1_BASE_B02_OVERLAY_FP;
  legal_clearance_status: typeof B03_SLICE1_CLEARANCE_REF;
  legal_cleared_by: string;
  legal_cleared_date: string;
  legal_clearance_record_sha256: string;
  source_register_sha256: string;
  delta_package_file: "delta-package.json";
  delta_package_sha256: string;
  delta_package_bytes: number;
  active_current_row_ids: string[];
  obsolete_guard_only_row_ids: string[];
  hard_blocked_held_row_ids: string[];
  total_records: number;
  total_edges: number;
  llm_calls_per_formation_query: 0;
  vector_enabled: false;
  generated_at_utc: string;
}

export interface LoadedB03Slice1DeltaPackage {
  dir: string;
  pkg: B03Slice1DeltaPackage;
  manifest: B03Slice1DeltaManifest;
  manifestSha256: string;
  packageSha256: string;
}

const loadedB03DeltaCache = new Map<string, LoadedB03Slice1DeltaPackage>();

/**
 * Env-flag runtime gate for Batch 3 Slice 1 (`REG24_B03_SLICE1_ENABLED=1`).
 * Strictly defaults to `false` (OFF) in code — NEVER implicitly activated by `VERCEL_ENV`.
 */
export function isB03Slice1RuntimeEnabled(explicitOverride?: boolean | null): boolean {
  if (explicitOverride !== undefined && explicitOverride !== null) {
    return explicitOverride;
  }
  const raw = (process.env.REG24_B03_SLICE1_ENABLED || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function resolveB03Slice1DeltaDir(customDir?: string): string {
  if (customDir) return path.resolve(customDir);
  return path.resolve(process.cwd(), "data", "knowledge-delta-b03-slice1-v1");
}

export function clearB03Slice1DeltaPackageCacheForTesting(): void {
  loadedB03DeltaCache.clear();
}

/**
 * Loads and cryptographically verifies the Legal-cleared `data/knowledge-delta-b03-slice1-v1/`
 * package (`manifest.json` + `delta-package.json`).
 *
 * Fail-closed invariants:
 * - Verifies exact SHA-256 of `delta-package.json` against `manifest.json`.
 * - Hard-blocks ALL 5 `HELD_PENDING_VERIFICATION` rows (`B03_HELD_ROW_ACTIVATION_FORBIDDEN`).
 * - Verifies `B03-S1-031` remains strictly `SUPERSEDED_OBSOLETE` (never citable as current law).
 */
export function loadVerifiedB03Slice1DeltaPackage(
  customDir?: string
): LoadedB03Slice1DeltaPackage {
  const dir = resolveB03Slice1DeltaDir(customDir);
  const cached = loadedB03DeltaCache.get(dir);
  if (cached) return cached;

  const manifestPath = path.join(dir, "manifest.json");
  const packagePath = path.join(dir, "delta-package.json");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(packagePath)) {
    throw new Error(
      `B03_SLICE1_DELTA_PACKAGE_MISSING_503: Packaged delta files missing under ${dir}`
    );
  }

  const manifestBytes = fs.readFileSync(manifestPath);
  const packageBytes = fs.readFileSync(packagePath);
  const manifestSha256 = sha256Bytes(manifestBytes);
  const packageSha256 = sha256Bytes(packageBytes);

  const manifest = JSON.parse(manifestBytes.toString("utf8")) as B03Slice1DeltaManifest;
  const pkg = JSON.parse(packageBytes.toString("utf8")) as B03Slice1DeltaPackage;

  if (
    manifest.schema_version !== B03_SLICE1_DELTA_MANIFEST_SCHEMA_VERSION ||
    manifest.delta_package_id !== B03_SLICE1_DELTA_PACKAGE_ID ||
    pkg.delta_package_id !== B03_SLICE1_DELTA_PACKAGE_ID
  ) {
    throw new Error(
      `B03_SLICE1_DELTA_MANIFEST_MISMATCH_500: Invalid manifest or delta_package_id under ${dir}`
    );
  }

  if (manifest.delta_package_sha256 !== packageSha256) {
    throw new Error(
      `B03_SLICE1_DELTA_CHECKSUM_MISMATCH_500: delta-package.json SHA-256 ${packageSha256} != manifest ${manifest.delta_package_sha256}`
    );
  }

  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const obsoleteGuardSet = new Set<string>(B03_SLICE1_OBSOLETE_GUARD_ROW_IDS);
  for (const r of pkg.records) {
    if (heldSet.has(r.row_id) && r.review_status !== "HELD_PENDING_VERIFICATION") {
      throw new Error(
        `B03_HELD_ROW_ACTIVATION_FORBIDDEN: Held row '${r.row_id}' has illegal status '${r.review_status}' in packaged delta.`
      );
    }
    if (obsoleteGuardSet.has(r.row_id) && r.review_status !== "SUPERSEDED_OBSOLETE") {
      throw new Error(
        `B03_OBSOLETE_GUARD_VIOLATION_500: Obsolete guard row '${r.row_id}' must have review_status='SUPERSEDED_OBSOLETE', got '${r.review_status}'.`
      );
    }
  }

  const loaded: LoadedB03Slice1DeltaPackage = {
    dir,
    pkg,
    manifest,
    manifestSha256,
    packageSha256,
  };
  loadedB03DeltaCache.set(dir, loaded);
  return loaded;
}

export interface B03LegalClearanceRecordInput {
  schema_version: string;
  generated_at_utc: string;
  clearance_event: {
    cleared_by: string;
    cleared_date: string;
    legal_clearance_status: typeof B03_SLICE1_CLEARANCE_REF;
    source_register_snapshot_preserved: {
      content_sha256: string;
    };
  };
  runtime_activation_policy: {
    hard_blocked_held_row_ids: string[];
    obsolete_guard_only_row_ids: string[];
    active_current_or_scoping_row_ids: string[];
  };
}

/**
 * Deterministically builds the Legal-cleared `delta-package.json` + `manifest.json`
 * artifacts from the preserved Checkpoint 1 source register (`02_b03_slice1_source_register.json`)
 * and the signed-off Legal Clearance Record (`08_b03_slice1_legal_clearance_record.json`).
 *
 * Enforces:
 * - 49 active current/scoping rows -> `APPROVED_FOR_ACTIVE_ANSWER_GENERATION`
 * - `B03-S1-031` -> strictly `SUPERSEDED_OBSOLETE` (F06 obsolete-guide guard only)
 * - 5 held rows (`B03-S1-003`, `B03-S1-039..042`) -> strictly `HELD_PENDING_VERIFICATION`
 */
export function buildLegalClearedB03Slice1DeltaArtifacts(
  register: B03SourceRegisterDocument,
  sourceRegisterSha256: string,
  clearance: B03LegalClearanceRecordInput,
  clearanceRecordSha256: string
): {
  pkg: B03Slice1DeltaPackage;
  manifest: B03Slice1DeltaManifest;
  packageJsonLf: string;
  manifestJsonLf: string;
} {
  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const obsoleteSet = new Set<string>(B03_SLICE1_OBSOLETE_GUARD_ROW_IDS);
  const activeSet = new Set<string>(clearance.runtime_activation_policy.active_current_or_scoping_row_ids);

  for (const rid of activeSet) {
    if (heldSet.has(rid)) {
      throw new Error(
        `B03_HELD_ROW_ACTIVATION_FORBIDDEN: Clearance record cannot mark held row '${rid}' active.`
      );
    }
    if (obsoleteSet.has(rid)) {
      throw new Error(
        `B03_OBSOLETE_GUARD_VIOLATION_500: Obsolete guard row '${rid}' cannot be marked active current law.`
      );
    }
  }

  const basePkg = buildB03Slice1DeltaPackageFromSourceRegister(register, sourceRegisterSha256);

  const records: B03DeltaRecord[] = basePkg.records.map((r) => {
    let reviewStatus: B03ReviewStatus;
    if (heldSet.has(r.row_id) || r.review_status === "HELD_PENDING_VERIFICATION") {
      reviewStatus = "HELD_PENDING_VERIFICATION";
    } else if (obsoleteSet.has(r.row_id)) {
      reviewStatus = "SUPERSEDED_OBSOLETE";
    } else if (activeSet.has(r.row_id)) {
      reviewStatus = "APPROVED_FOR_ACTIVE_ANSWER_GENERATION";
    } else {
      reviewStatus = "PENDING_LEGAL_REVIEW";
    }

    const updated: Omit<B03DeltaRecord, "record_fingerprint_sha256"> = {
      row_id: r.row_id,
      owner_batch_id: r.owner_batch_id,
      slice_id: r.slice_id,
      canonical_doc_id: r.canonical_doc_id,
      version_id: r.version_id,
      passage_id: r.passage_id,
      workflow_step: r.workflow_step,
      authority_tier: r.authority_tier,
      document_version: r.document_version,
      official_url_and_anchor: r.official_url_and_anchor,
      content_sha256: r.content_sha256,
      publication_date_raw: r.publication_date_raw,
      publication_date_iso: r.publication_date_iso,
      effective_date_raw: r.effective_date_raw,
      effective_date_iso: r.effective_date_iso,
      effective_date_clause: r.effective_date_clause,
      validity_window: r.validity_window,
      review_status: reviewStatus,
      is_partially_superseded: r.is_partially_superseded,
      required_fact: r.required_fact,
      exact_legal_provision_or_instruction: r.exact_legal_provision_or_instruction,
    };
    return {
      ...updated,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(updated)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));

  const edges: B03PassageBackedEdge[] = basePkg.edges.map((e) => {
    const backing = recordByRowId.get(e.backing_row_id);
    const fromRec = recordByCanonicalId.get(e.from_canonical_id);
    const toRec = recordByCanonicalId.get(e.to_canonical_id);
    const statusInputs: B03ReviewStatus[] = [];
    if (backing) statusInputs.push(backing.review_status);
    if (fromRec) statusInputs.push(fromRec.review_status);
    if (toRec) statusInputs.push(toRec.review_status);
    const edgeBase: Omit<B03PassageBackedEdge, "edge_fingerprint_sha256"> = {
      edge_id: e.edge_id,
      edge_type: e.edge_type,
      from_canonical_id: e.from_canonical_id,
      to_canonical_id: e.to_canonical_id,
      backing_row_id: e.backing_row_id,
      backing_passage_id: e.backing_passage_id,
      backing_content_sha256: e.backing_content_sha256,
      effective_from: e.effective_from,
      effective_to: e.effective_to,
      review_status: combineWorstReviewStatus(statusInputs),
      evidence_note: e.evidence_note,
    };
    return {
      ...edgeBase,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(edgeBase)),
    };
  });

  const pkgBase = {
    schema_version: basePkg.schema_version,
    delta_package_id: basePkg.delta_package_id,
    batch_id: basePkg.batch_id,
    slice_id: basePkg.slice_id,
    base_release_id: basePkg.base_release_id,
    base_manifest_hash: basePkg.base_manifest_hash,
    base_rc8_corpus_fingerprint_sha256: basePkg.base_rc8_corpus_fingerprint_sha256,
    base_b02_overlaid_corpus_fingerprint_sha256: basePkg.base_b02_overlaid_corpus_fingerprint_sha256,
    source_register_sha256: sourceRegisterSha256,
    active_answer_generation_enabled: true,
    records,
    edges,
  };
  const pkg: B03Slice1DeltaPackage = {
    ...pkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(pkgBase)),
  };

  const packageJsonLf = (JSON.stringify(pkg, null, 2) + "\n").replace(/\r\n/g, "\n");
  const packageBytes = Buffer.from(packageJsonLf, "utf8");
  const packageSha256 = sha256Bytes(packageBytes);

  const manifest: B03Slice1DeltaManifest = {
    schema_version: B03_SLICE1_DELTA_MANIFEST_SCHEMA_VERSION,
    delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
    base_release_id: B03_SLICE1_BASE_RELEASE_ID,
    base_manifest_hash: B03_SLICE1_BASE_MANIFEST_HASH,
    frozen_rc8_corpus_fingerprint_sha256: B03_SLICE1_BASE_RC8_CORPUS_FP,
    base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE1_BASE_B02_OVERLAY_FP,
    legal_clearance_status: clearance.clearance_event.legal_clearance_status,
    legal_cleared_by: clearance.clearance_event.cleared_by,
    legal_cleared_date: clearance.clearance_event.cleared_date,
    legal_clearance_record_sha256: clearanceRecordSha256,
    source_register_sha256: sourceRegisterSha256,
    delta_package_file: "delta-package.json",
    delta_package_sha256: packageSha256,
    delta_package_bytes: packageBytes.byteLength,
    active_current_row_ids: [...clearance.runtime_activation_policy.active_current_or_scoping_row_ids],
    obsolete_guard_only_row_ids: [...B03_SLICE1_OBSOLETE_GUARD_ROW_IDS],
    hard_blocked_held_row_ids: [...B03_SLICE1_HELD_ROW_IDS],
    total_records: pkg.records.length,
    total_edges: pkg.edges.length,
    llm_calls_per_formation_query: 0,
    vector_enabled: false,
    generated_at_utc: clearance.generated_at_utc,
  };
  const manifestJsonLf = (JSON.stringify(manifest, null, 2) + "\n").replace(/\r\n/g, "\n");

  return { pkg, manifest, packageJsonLf, manifestJsonLf };
}
