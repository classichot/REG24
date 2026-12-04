/**
 * REG24 Batch 3, Slice 2 — Signed Source Manifest, Validator, Review-Status Gate,
 * and Reversible Stacked Graph Delta (`b03.slice2.amendments.v1`)
 *
 * Strictly enforces:
 * - Default-OFF env flag `REG24_B03_SLICE2_ENABLED` (`false` by default in code) AND
 *   `B03_SLICE2_LIVE_ACTIVATION_ENABLED = false` so default/live runtime activates
 *   `0` unapproved rows and `0` held rows.
 * - Isolated test-only fixture approval override strictly blocks ALL `Hold` (`5`) and
 *   `Out of scope` (`6`) rows via `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN`.
 * - Reuses canonical source IDs from Slice 1 where shared (`0` duplicate nodes/edges on
 *   repeat import; turning `REG24_B03_SLICE2_ENABLED` OFF restores exact `14b0fab`
 *   corpus fingerprint `de10f6e3...` when B03-S1 ON and `d5004203...` when B03-S1 OFF).
 * - Publication dates are stored separately from effective dates and transitional clauses.
 * - Separates Binding Legal Authority (`STATUTE` | `BINDING_REGISTRAR_RULE`) from
 *   DBD Procedural Guidance & Official Forms (`PROCEDURAL_GUIDANCE` | `OFFICIAL_FORM`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes, thaiDigitsToArabic } from "./identity";
import {
  B03_ALLOWED_AUTHORITY_TIERS,
  computeB01B02BaselineFingerprint,
  extractVerifiedOfficialUrlFromAnchor,
  isValidIsoDate,
  type B03AuthorityTier,
  type B03PassageBackedEdgeType,
} from "./b03-slice1-formation-delta";
import type {
  Artifact,
  Assertion,
  Extraction,
  LegalVersion,
  LegalWork,
  Passage,
} from "./contracts";
import type { CanonicalPersistedState } from "./store";

export const B03_SLICE2_DELTA_PACKAGE_ID = "b03.slice2.amendments.v1" as const;
export const B03_SLICE2_SCHEMA_VERSION = "reg24.b03.slice2.delta_package.v1" as const;
export const B03_SLICE2_DELTA_MANIFEST_SCHEMA_VERSION =
  "reg24.b03.slice2.delta_manifest.v1" as const;

export const B03_SLICE2_BASE_RELEASE_ID = "rel.B01.rc8" as const;
export const B03_SLICE2_BASE_MANIFEST_HASH =
  "1366d1dcd562b431a6a00e2a9d8ea30670bfc66e0e4331b25c6424687acf42e3" as const;
export const B03_SLICE2_BASE_RC8_CORPUS_FP =
  "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2" as const;
export const B03_SLICE2_BASE_B02_OVERLAY_FP =
  "d50042031373a597f0a245effe1a3be635ec5866c475720cac447078491afc84" as const;
export const B03_SLICE2_CLEARED_S1_CORPUS_FP =
  "de10f6e392f75a80fc173d65ea758fc7af947bdd289bf480cb66911dfe249cb0" as const;

/** Hard fail-closed unflagged live activation constant: Slice 2 activates 0 rows in default/unflagged runtime; Preview activation requires explicit `REG24_B03_SLICE2_ENABLED=1`. */
export const B03_SLICE2_LIVE_ACTIVATION_ENABLED = false as const;

export const B03_SLICE2_CLEARANCE_REF = "CLEARED_2026_12_04" as const;

export const B03_S2_ORDER_4_2568_SHARED_ADDRESS_EFFECTIVE_DATE = "2026-01-01" as const;
export const B03_S2_ORDER_1_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE = "2026-04-01" as const;
export const B03_S2_ORDER_2_2569_PUBLICATION_DATE = "2026-07-27" as const;
export const B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE = "2026-08-01" as const;

/** 5 HELD_PENDING_VERIFICATION rows in `04_b03_slice2_legal_decision_packet.json` — strictly blocked in ALL modes. */
export const B03_SLICE2_HELD_ROW_IDS: readonly string[] = [
  "B03-S2-026",
  "B03-S2-038",
  "B03-S2-039",
  "B03-S2-045",
  "B03-S2-051",
] as const;

/** 6 Out-of-scope pruned rows in `04_b03_slice2_legal_decision_packet.json` — strictly blocked in ALL modes. */
export const B03_SLICE2_OUT_OF_SCOPE_ROW_IDS: readonly string[] = [
  "B03-S2-016",
  "B03-S2-017",
  "B03-S2-018",
  "B03-S2-019",
  "B03-S2-022",
  "B03-S2-031",
] as const;

export type B03S2ReviewStatus =
  | "APPROVED_FOR_ACTIVE_ANSWER_GENERATION"
  | "PENDING_LEGAL_REVIEW"
  | "HELD_PENDING_VERIFICATION"
  | "OUT_OF_SCOPE_EXCLUDED"
  | "SUPERSEDED_OBSOLETE"
  | "REJECTED";

export type B03S2RecommendedDecision = "Approve" | "Hold" | "Out of scope";

export type B03S2WorkflowStepId =
  | "workflow_a_director_authority_and_eligibility"
  | "workflow_a_director_appointment_rotation_removal"
  | "workflow_a_director_resignation_and_deadlines"
  | "workflow_a_signing_authority_seal_and_contested_filings"
  | "workflow_a_foreign_signatory_director_and_transition"
  | "workflow_b_same_province_office_move"
  | "workflow_b_cross_province_office_move_moa"
  | "workflow_b_shared_office_verification"
  | "general_meeting_and_emeeting_rules"
  | "filing_routes_signatures_fees_and_checklists"
  | "official_forms"
  | "out_of_scope_and_guidance_boundary";

export interface B03S2DecisionPacketRowInput {
  row_id: string;
  canonical_source_id: string;
  workflow_step: B03S2WorkflowStepId;
  authority_bucket?: "BINDING_AUTHORITY" | "DBD_PROCEDURAL_GUIDANCE_OR_FORM";
  authority_tier: B03AuthorityTier;
  required_fact: string;
  official_verbatim_thai_text?: string;
  exact_legal_provision_or_instruction?: string;
  exact_section_or_page?: string;
  document_version: string;
  official_url_and_anchor: string;
  content_sha256: string | null;
  publication_date: string;
  effective_date: string;
  effective_date_clause: string;
  transitional_clause?: string;
  triggering_facts?: string[];
  current_review_status?: string;
  review_status?: string;
  recommended_decision?: B03S2RecommendedDecision;
  local_snapshot_file?: string | null;
}

export interface B03S2DecisionPacketDocument {
  schema_version: string;
  batch_id: "B03";
  slice_id: "B03-S2";
  active_answer_generation_allowed: boolean;
  reconciled_rows?: B03S2DecisionPacketRowInput[];
  rows?: B03S2DecisionPacketRowInput[];
}

export interface B03S2ValidityWindow {
  valid_from: string | null;
  valid_to: string | null;
  new_filing_valid_to: string | null;
  date_status: "verified" | "held_unverified" | "out_of_scope_pruned";
}

export interface B03S2DeltaRecord {
  row_id: string;
  owner_batch_id: "B03";
  slice_id: "B03-S2";
  canonical_doc_id: string;
  version_id: string;
  passage_id: string;
  workflow_step: B03S2WorkflowStepId;
  authority_bucket: "BINDING_AUTHORITY" | "DBD_PROCEDURAL_GUIDANCE_OR_FORM";
  authority_tier: B03AuthorityTier;
  document_version: string;
  exact_section_or_page: string;
  official_url_and_anchor: string;
  content_sha256: string | null;
  publication_date_raw: string;
  publication_date_iso: string | null;
  effective_date_raw: string;
  effective_date_iso: string | null;
  effective_date_clause: string;
  transitional_clause: string;
  triggering_facts: string[];
  validity_window: B03S2ValidityWindow;
  recommended_decision: B03S2RecommendedDecision;
  review_status: B03S2ReviewStatus;
  required_fact: string;
  official_verbatim_thai_text: string;
  record_fingerprint_sha256: string;
}

export interface B03S2PassageBackedEdge {
  edge_id: string;
  edge_type: B03PassageBackedEdgeType;
  from_canonical_id: string;
  to_canonical_id: string;
  backing_row_id: string;
  backing_passage_id: string;
  backing_content_sha256: string | null;
  effective_from: string | null;
  effective_to: string | null;
  review_status: B03S2ReviewStatus;
  evidence_note: string;
  edge_fingerprint_sha256: string;
}

export interface B03Slice2DeltaPackage {
  schema_version: typeof B03_SLICE2_SCHEMA_VERSION;
  delta_package_id: typeof B03_SLICE2_DELTA_PACKAGE_ID;
  batch_id: "B03";
  slice_id: "B03-S2";
  base_release_id: typeof B03_SLICE2_BASE_RELEASE_ID;
  base_manifest_hash: typeof B03_SLICE2_BASE_MANIFEST_HASH;
  base_rc8_corpus_fingerprint_sha256: typeof B03_SLICE2_BASE_RC8_CORPUS_FP;
  base_b02_overlaid_corpus_fingerprint_sha256: typeof B03_SLICE2_BASE_B02_OVERLAY_FP;
  cleared_s1_corpus_fingerprint_sha256: typeof B03_SLICE2_CLEARED_S1_CORPUS_FP;
  decision_packet_sha256: string;
  active_answer_generation_enabled: boolean;
  test_fixture_override?: boolean;
  records: B03S2DeltaRecord[];
  edges: B03S2PassageBackedEdge[];
  package_fingerprint_sha256: string;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function sanitizeIdFragment(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, "_");
}

function canonicalStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalStableJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStableJson(obj[k])}`).join(",")}}`;
}

export function extractVerifiedS2IsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^(?:UNVERIFIED|HELD)/i.test(trimmed)) return null;
  const iso = trimmed.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (iso && isValidIsoDate(iso[1])) return iso[1];
  const comp = trimmed.match(/IN_FORCE_PER_CONSOLIDATED_CCC_(\d{4})_(\d{2})_(\d{2})/);
  if (comp) {
    const candidate = `${comp[1]}-${comp[2]}-${comp[3]}`;
    if (isValidIsoDate(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves ALL verified constituent commencement dates across a Slice 2 row or passage and returns
 * the LATEST constituent effective date (`max(dates)`).
 *
 * Prevents a combined row that bundles an older statute (e.g. CCC §§1145-1146 eff 1929-04-01 or
 * Offences Act B.E. 2499 eff 1957-01-01) alongside a later regulation/notification (e.g. Central
 * Registrar Regulation B.E. 2561 eff 2018-12-01 or Pinai Notification B.E. 2568 eff 2025-03-08)
 * from inheriting the older statute's date and becoming eligible on an intervening historical date
 * such as `2008-05-01` (`S2-08B`).
 */
export function resolveLatestConstituentSourceEffectiveDate(
  source: {
    row_id?: string | null;
    effective_date?: string | null;
    effective_date_raw?: string | null;
    effective_date_clause?: string | null;
    document_version?: string | null;
    official_url_and_anchor?: string | null;
    required_fact?: string | null;
  },
  passageText?: string | null
): string | null {
  const effRaw = (source.effective_date ?? source.effective_date_raw ?? "").trim();
  const baseDate = extractVerifiedS2IsoDate(effRaw);
  if (!baseDate) return null;

  const dates: string[] = [baseDate];

  // Strip explicit end-of-window / repeal phrases ("through YYYY-MM-DD", "..YYYY-MM-DD", "repealed YYYY-MM-DD")
  // so temporary pre-cutover instruments like B03-S2-049 (Order 1/2569 eff 2026-04-01..2026-07-31, repealed 2026-08-01)
  // keep their true commencement date (2026-04-01) while multi-commencement strings (e.g. B03-S2-033, B03-S2-035, B03-S2-048)
  // contribute every constituent commencement date.
  const sanitizedCommencementText = `${effRaw} | ${source.effective_date_clause ?? ""}`
    .replace(/(?:through|until|valid_to|repealed(?:\s+on)?)\s+\d{4}-\d{2}-\d{2}/gi, " ")
    .replace(/\.\.\s*\d{4}-\d{2}-\d{2}/g, " ");

  for (const m of sanitizedCommencementText.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) {
    if (isValidIsoDate(m[1])) {
      dates.push(m[1]);
    }
  }
  for (const m of sanitizedCommencementText.matchAll(
    /IN_FORCE_PER_CONSOLIDATED_CCC_(\d{4})_(\d{2})_(\d{2})/g
  )) {
    const candidate = `${m[1]}-${m[2]}-${m[3]}`;
    if (isValidIsoDate(candidate)) {
      dates.push(candidate);
    }
  }

  // Detect bundled later regulations/notifications referenced in the row's source anchors, document_version,
  // required_fact, or passage text when combined in a single passage with an older statute.
  const sourceBlob = [
    source.document_version ?? "",
    source.official_url_and_anchor ?? "",
    source.required_fact ?? "",
    passageText ?? "",
  ].join("\n");

  if (
    /03_central_reg_2561_consolidated\.pdf|\bReg(?:ulation)?\s*(?:B\.E\.\s*)?2561\b|ระเบียบ[^\n]{0,80}พ\.ศ\.\s*[2๒][5๕][6๖][1๑]/i.test(
      sourceBlob
    )
  ) {
    dates.push("2018-12-01");
  }
  if (/s2_08_pinai_notif_2568_offences_act\.pdf/i.test(sourceBlob)) {
    dates.push("2025-03-08");
  }
  if (/s2_02_mdes_emeeting_security_2563\.pdf/i.test(sourceBlob)) {
    dates.push("2020-05-27");
  }
  if (/06_central_reg_2567_dbd_biz_regist\.pdf/i.test(sourceBlob)) {
    dates.push("2024-06-04");
  }
  if (/07_central_reg_no2_2568_dbd_biz_regist\.pdf/i.test(sourceBlob)) {
    dates.push("2025-12-15");
  }
  if (/21_dbd_notif_2569_electronic_channels\.pdf/i.test(sourceBlob)) {
    dates.push("2026-05-22");
  }

  dates.sort();
  return dates[dates.length - 1] ?? baseDate;
}

interface CuratedS2EdgeSpec {
  edge_id: string;
  edge_type: B03PassageBackedEdgeType;
  from_canonical_id: string;
  to_canonical_id: string;
  backing_row_id: string;
  effective_to?: string | null;
  evidence_note: string;
}

const CURATED_B03_SLICE2_EDGE_SPECS: readonly CuratedS2EdgeSpec[] = [
  {
    edge_id: "edge.b03.s2.gov.director_auth.ccc1144",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1144",
    to_canonical_id: "step.b03.s2.workflow_a_director_authority_and_eligibility",
    backing_row_id: "B03-S2-001",
    evidence_note: "CCC §1144 governs director management under AoA and GM control.",
  },
  {
    edge_id: "edge.b03.s2.gov.director_appt.ccc1150_1151",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1150_1151",
    to_canonical_id: "step.b03.s2.workflow_a_director_appointment_rotation_removal",
    backing_row_id: "B03-S2-007",
    evidence_note: "CCC §§1150-1151 govern GM exclusive authority to appoint/remove directors and expand board size.",
  },
  {
    edge_id: "edge.b03.s2.gov.director_resign.ccc1153_1",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1153_1",
    to_canonical_id: "step.b03.s2.workflow_a_director_resignation_and_deadlines",
    backing_row_id: "B03-S2-011",
    evidence_note: "CCC §1153/1 governs resignation taking effect upon letter reaching the company.",
  },
  {
    edge_id: "edge.b03.s2.gov.director_deadline.ccc1157",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1157_reg2561_cl51_56",
    to_canonical_id: "step.b03.s2.workflow_a_director_resignation_and_deadlines",
    backing_row_id: "B03-S2-012",
    evidence_note: "CCC §1157 & Reg 2561 Cl. 51(4), 56 govern the strict 14-day director-change registration deadline.",
  },
  {
    edge_id: "edge.b03.s2.gov.signing_filer.reg2561_cl83",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2561.cl83",
    to_canonical_id: "step.b03.s2.workflow_a_signing_authority_seal_and_contested_filings",
    backing_row_id: "B03-S2-015",
    evidence_note: "Reg 2561 Cl. 83 governs who signs company amendment applications (existing registered authorized directors).",
  },
  {
    edge_id: "edge.b03.s2.gov.seal.reg2561_cl40_43",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2561.cl40_43",
    to_canonical_id: "step.b03.s2.workflow_a_signing_authority_seal_and_contested_filings",
    backing_row_id: "B03-S2-014",
    evidence_note: "Reg 2561 Cl. 40-43 govern optionality and registration of company seal.",
  },
  {
    edge_id: "edge.b03.s2.gov.foreign_sig.order2_2569",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.order2_2569.cl4_5",
    to_canonical_id: "step.b03.s2.workflow_a_foreign_signatory_director_and_transition",
    backing_row_id: "B03-S2-046",
    evidence_note: "Order No. 2/2569 Cl. 4(2), 5, 6 govern post-2026-08-01 foreign signing-director amendments and pre-cutover grandfathering.",
  },
  {
    edge_id: "edge.b03.s2.gov.same_prov.ccc1148",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1148",
    to_canonical_id: "step.b03.s2.workflow_b_same_province_office_move",
    backing_row_id: "B03-S2-020",
    evidence_note: "CCC §1148 governs registered head-office relocation notice (Board resolution for same-province move).",
  },
  {
    edge_id: "edge.b03.s2.gov.cross_prov.ccc1098_1145_1194",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "prov.th.ccc.1145_1146",
    to_canonical_id: "step.b03.s2.workflow_b_cross_province_office_move_moa",
    backing_row_id: "B03-S2-024",
    evidence_note: "CCC §§1145-1146 govern Special Resolution requirement for cross-province MOA Clause 2 amendments.",
  },
  {
    edge_id: "edge.b03.s2.gov.shared_office.order4_2568",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.order4_2568_headoffice",
    to_canonical_id: "step.b03.s2.workflow_b_shared_office_verification",
    backing_row_id: "B03-S2-028",
    evidence_note: "Order No. 4/2568 Cl. 1-2 govern civil-registry house-ID check and >=5 registered entities consent on head-office moves.",
  },
  {
    edge_id: "edge.b03.s2.gov.checklist.reg2568_no8_13_15",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "step.b03.s2.filing_routes_signatures_fees_and_checklists",
    backing_row_id: "B03-S2-034",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 13 & 15 govern mandatory forms and attachments for company amendments.",
  },
  {
    edge_id: "edge.b03.s2.gov.boundary.guidance_only",
    edge_type: "PROVISION_GOVERNS_STEP",
    from_canonical_id: "subreg.th.dbd.guidance_only_boundary",
    to_canonical_id: "step.b03.s2.out_of_scope_and_guidance_boundary",
    backing_row_id: "B03-S2-048",
    evidence_note: "Reg 2561 Cl. 4(2), 9, 11, 47 & DBD Biz Regist Cl. 7 establish guidance-only operational boundary.",
  },
  {
    edge_id: "edge.b03.s2.form.reg2568_requires_bororjor1",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "form.th.dbd.bororjor1",
    backing_row_id: "B03-S2-040",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 13 & 15 mandate Form BorOrJor.1.",
  },
  {
    edge_id: "edge.b03.s2.form.reg2568_requires_bororjor4",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "form.th.dbd.bororjor4",
    backing_row_id: "B03-S2-041",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 13 & 15 mandate Form BorOrJor.4.",
  },
  {
    edge_id: "edge.b03.s2.form.reg2568_requires_gor_incoming_only",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "form.th.dbd.gor",
    backing_row_id: "B03-S2-042",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Item 15 mandates Form Gor. ONLY for incoming newly appointed directors.",
  },
  {
    edge_id: "edge.b03.s2.form.reg2568_requires_cert",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "form.th.dbd.certification_company",
    backing_row_id: "B03-S2-043",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Items 13(1) & 15(3) mandate Company Certification Form.",
  },
  {
    edge_id: "edge.b03.s2.form.reg2568_requires_moa_amended_cross_prov",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.reg2568_no8.annex_13_15",
    to_canonical_id: "form.th.dbd.moa_amended",
    backing_row_id: "B03-S2-044",
    evidence_note: "Reg (No. 8) B.E. 2568 Annex Item 13(4) mandates Amended MOA (OP0147, 50 THB stamp duty) for cross-province moves.",
  },
  {
    edge_id: "edge.b03.s2.form.order2_2569_requires_op0002_op0003",
    edge_type: "INSTRUCTION_REQUIRES_FORM",
    from_canonical_id: "subreg.th.dbd.order2_2569.cl4_5",
    to_canonical_id: "form.th.dbd.order2_2569_op0002_op0003",
    backing_row_id: "B03-S2-050",
    evidence_note: "Order No. 2/2569 Cl. 4(2) & Cl. 5 mandate OP0002 and (when applicable) OP0003.",
  },
  {
    edge_id: "edge.b03.s2.amend.order2_2569_repeals_order1_2569_with_cl6_transition",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "subreg.th.dbd.order2_2569.cl4_5",
    to_canonical_id: "subreg.th.dbd.order1_2569.cl2_pre2026_08_01",
    backing_row_id: "B03-S2-046",
    evidence_note: "Order No. 2/2569 Cl. 1(2) repeals Order No. 1/2569 effective 2026-08-01 while Cl. 6 grandfathers pre-2026-08-01 lodged filings.",
  },
  {
    edge_id: "edge.b03.s2.amend.act23_changes_ccc1175_gm_notice",
    edge_type: "AMENDMENT_CHANGES_PROVISION",
    from_canonical_id: "prov.th.ccc.1175_1244.v2023_02_07",
    to_canonical_id: "guide.th.dbd.guideline2566_gm_notice_aoa",
    backing_row_id: "B03-S2-029",
    evidence_note: "Act Amending CCC (No. 23) B.E. 2565 §12 abolishes mandatory newspaper GM notice for registered-share companies effective 2023-02-07 (subject to legacy AoA trap).",
  },
];

function deriveS2RecommendedDecision(row: B03S2DecisionPacketRowInput): B03S2RecommendedDecision {
  if (row.recommended_decision) return row.recommended_decision;
  if ((B03_SLICE2_HELD_ROW_IDS as readonly string[]).includes(row.row_id)) return "Hold";
  if ((B03_SLICE2_OUT_OF_SCOPE_ROW_IDS as readonly string[]).includes(row.row_id)) {
    return "Out of scope";
  }
  if ((row.current_review_status || row.review_status) === "HELD_PENDING_VERIFICATION") {
    return "Hold";
  }
  return "Approve";
}

function deriveS2InitialReviewStatus(
  row: B03S2DecisionPacketRowInput,
  rec: B03S2RecommendedDecision
): B03S2ReviewStatus {
  if (rec === "Hold" || (B03_SLICE2_HELD_ROW_IDS as readonly string[]).includes(row.row_id)) {
    return "HELD_PENDING_VERIFICATION";
  }
  if (
    rec === "Out of scope" ||
    (B03_SLICE2_OUT_OF_SCOPE_ROW_IDS as readonly string[]).includes(row.row_id)
  ) {
    return "OUT_OF_SCOPE_EXCLUDED";
  }
  return "PENDING_LEGAL_REVIEW";
}

function deriveS2ValidityWindow(
  row: B03S2DecisionPacketRowInput,
  status: B03S2ReviewStatus
): B03S2ValidityWindow {
  if (status === "HELD_PENDING_VERIFICATION") {
    return {
      valid_from: null,
      valid_to: row.row_id === "B03-S2-051" ? "2026-03-31" : null,
      new_filing_valid_to: null,
      date_status: "held_unverified",
    };
  }
  if (status === "OUT_OF_SCOPE_EXCLUDED") {
    return {
      valid_from: resolveLatestConstituentSourceEffectiveDate(row),
      valid_to: null,
      new_filing_valid_to: null,
      date_status: "out_of_scope_pruned",
    };
  }
  const effIso = resolveLatestConstituentSourceEffectiveDate(row);
  return {
    valid_from: effIso,
    // Note: B03-S2-049 (Order 1/2569 Cl. 2) remains legally applicable after 2026-07-31 for
    // grandfathered pre-2026-08-01 lodged filings under Order 2/2569 Cl. 6; its new-filing
    // cutover end date is tracked explicitly in `new_filing_valid_to = "2026-07-31"`.
    valid_to: null,
    new_filing_valid_to: row.row_id === "B03-S2-049" ? "2026-07-31" : null,
    date_status: effIso ? "verified" : "held_unverified",
  };
}

function combineWorstS2ReviewStatus(statuses: B03S2ReviewStatus[]): B03S2ReviewStatus {
  if (statuses.includes("REJECTED")) return "REJECTED";
  if (statuses.includes("HELD_PENDING_VERIFICATION")) return "HELD_PENDING_VERIFICATION";
  if (statuses.includes("OUT_OF_SCOPE_EXCLUDED")) return "OUT_OF_SCOPE_EXCLUDED";
  if (statuses.includes("SUPERSEDED_OBSOLETE")) return "SUPERSEDED_OBSOLETE";
  if (statuses.includes("PENDING_LEGAL_REVIEW")) return "PENDING_LEGAL_REVIEW";
  return "APPROVED_FOR_ACTIVE_ANSWER_GENERATION";
}

export function buildB03Slice2DeltaPackageFromDecisionPacket(
  packet: B03S2DecisionPacketDocument,
  decisionPacketSha256: string
): B03Slice2DeltaPackage {
  const inputRows = packet.reconciled_rows ?? packet.rows ?? [];
  const records: B03S2DeltaRecord[] = inputRows.map((row) => {
    const rec = deriveS2RecommendedDecision(row);
    const reviewStatus = deriveS2InitialReviewStatus(row, rec);
    const pubIso = extractVerifiedS2IsoDate(row.publication_date);
    const effIso = extractVerifiedS2IsoDate(row.effective_date);
    const validityWindow = deriveS2ValidityWindow(row, reviewStatus);
    const version_id = `ver.b03.s2.${sanitizeIdFragment(row.canonical_source_id)}.v1`;
    const passage_id = `psg.b03.s2.${sanitizeIdFragment(row.row_id)}`;
    const authorityBucket: B03S2DeltaRecord["authority_bucket"] =
      row.authority_bucket ??
      (row.authority_tier === "STATUTE" || row.authority_tier === "BINDING_REGISTRAR_RULE"
        ? "BINDING_AUTHORITY"
        : "DBD_PROCEDURAL_GUIDANCE_OR_FORM");
    const verbatimText =
      row.official_verbatim_thai_text || row.exact_legal_provision_or_instruction || "";
    const exactSectionOrPage = row.exact_section_or_page || row.document_version;
    const rawSha =
      row.content_sha256 && SHA256_HEX_RE.test(row.content_sha256) ? row.content_sha256 : null;

    const basePayload = {
      row_id: row.row_id,
      owner_batch_id: "B03" as const,
      slice_id: "B03-S2" as const,
      canonical_doc_id: row.canonical_source_id,
      version_id,
      passage_id,
      workflow_step: row.workflow_step,
      authority_bucket: authorityBucket,
      authority_tier: row.authority_tier,
      document_version: row.document_version,
      exact_section_or_page: exactSectionOrPage,
      official_url_and_anchor: row.official_url_and_anchor,
      content_sha256: rawSha,
      publication_date_raw: row.publication_date,
      publication_date_iso: pubIso,
      effective_date_raw: row.effective_date,
      effective_date_iso: effIso,
      effective_date_clause: row.effective_date_clause,
      transitional_clause: row.transitional_clause || "NONE_STATED",
      triggering_facts: row.triggering_facts ?? [],
      validity_window: validityWindow,
      recommended_decision: rec,
      review_status: reviewStatus,
      required_fact: row.required_fact,
      official_verbatim_thai_text: verbatimText,
    };
    return {
      ...basePayload,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(basePayload)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));

  const edges: B03S2PassageBackedEdge[] = CURATED_B03_SLICE2_EDGE_SPECS.map((spec) => {
    const backing = recordByRowId.get(spec.backing_row_id);
    if (!backing) {
      throw new Error(
        `B03_S2_EDGE_BACKING_ROW_MISSING: Edge '${spec.edge_id}' references unknown row '${spec.backing_row_id}'.`
      );
    }
    const fromRec = recordByCanonicalId.get(spec.from_canonical_id);
    const toRec = recordByCanonicalId.get(spec.to_canonical_id);
    const statusInputs: B03S2ReviewStatus[] = [backing.review_status];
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
      review_status: combineWorstS2ReviewStatus(statusInputs),
      evidence_note: spec.evidence_note,
    };
    return {
      ...edgeBase,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(edgeBase)),
    };
  });

  const pkgBase = {
    schema_version: B03_SLICE2_SCHEMA_VERSION,
    delta_package_id: B03_SLICE2_DELTA_PACKAGE_ID,
    batch_id: "B03" as const,
    slice_id: "B03-S2" as const,
    base_release_id: B03_SLICE2_BASE_RELEASE_ID,
    base_manifest_hash: B03_SLICE2_BASE_MANIFEST_HASH,
    base_rc8_corpus_fingerprint_sha256: B03_SLICE2_BASE_RC8_CORPUS_FP,
    base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE2_BASE_B02_OVERLAY_FP,
    cleared_s1_corpus_fingerprint_sha256: B03_SLICE2_CLEARED_S1_CORPUS_FP,
    decision_packet_sha256: decisionPacketSha256,
    active_answer_generation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
    records,
    edges,
  };

  return {
    ...pkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(pkgBase)),
  };
}

export interface B03S2GateDecision {
  eligible: boolean;
  reason_code:
    | "ELIGIBLE_APPROVED_IN_WINDOW"
    | "BLOCKED_DELTA_ACTIVATION_DISABLED"
    | "BLOCKED_REVIEW_STATUS_HELD"
    | "BLOCKED_REVIEW_STATUS_OUT_OF_SCOPE"
    | "BLOCKED_REVIEW_STATUS_PENDING"
    | "BLOCKED_REVIEW_STATUS_NON_APPROVED"
    | "BLOCKED_MISSING_OR_INVALID_SHA256"
    | "BLOCKED_UNVERIFIED_EFFECTIVE_DATE"
    | "BLOCKED_MIXED_DATE_LATER_AUTHORITY"
    | "BLOCKED_OUTSIDE_VALIDITY_WINDOW";
}

export function evaluateB03S2RecordActiveAnswerEligibility(
  record: B03S2DeltaRecord,
  options?: {
    applicableDateIso?: string | null;
    filingOrLodgedDateIso?: string | null;
    deltaActivationEnabled?: boolean;
    passageText?: string | null;
    evaluationRole?: "substantive_as_of_authority" | "present_day_operational_boundary";
  }
): B03S2GateDecision {
  const activationEnabled = options?.deltaActivationEnabled ?? B03_SLICE2_LIVE_ACTIVATION_ENABLED;
  if (!activationEnabled) {
    return { eligible: false, reason_code: "BLOCKED_DELTA_ACTIVATION_DISABLED" };
  }
  if (
    record.review_status === "HELD_PENDING_VERIFICATION" ||
    record.recommended_decision === "Hold" ||
    (B03_SLICE2_HELD_ROW_IDS as readonly string[]).includes(record.row_id)
  ) {
    return { eligible: false, reason_code: "BLOCKED_REVIEW_STATUS_HELD" };
  }
  if (
    record.review_status === "OUT_OF_SCOPE_EXCLUDED" ||
    record.recommended_decision === "Out of scope" ||
    (B03_SLICE2_OUT_OF_SCOPE_ROW_IDS as readonly string[]).includes(record.row_id)
  ) {
    return { eligible: false, reason_code: "BLOCKED_REVIEW_STATUS_OUT_OF_SCOPE" };
  }
  if (record.review_status === "PENDING_LEGAL_REVIEW") {
    return { eligible: false, reason_code: "BLOCKED_REVIEW_STATUS_PENDING" };
  }
  if (record.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") {
    return { eligible: false, reason_code: "BLOCKED_REVIEW_STATUS_NON_APPROVED" };
  }
  if (!record.content_sha256 || !SHA256_HEX_RE.test(record.content_sha256)) {
    return { eligible: false, reason_code: "BLOCKED_MISSING_OR_INVALID_SHA256" };
  }
  if (
    record.validity_window.date_status !== "verified" ||
    !isValidIsoDate(record.validity_window.valid_from)
  ) {
    return { eligible: false, reason_code: "BLOCKED_UNVERIFIED_EFFECTIVE_DATE" };
  }

  // Only `out_of_scope_and_guidance_boundary` rows (047, 048) may ever be evaluated as a
  // standing present-day operational boundary; substantive corporate-law rows ALWAYS enforce
  // strict as-of eligibility across ALL constituent instruments in the passage.
  const isPresentDayOperationalBoundary =
    options?.evaluationRole === "present_day_operational_boundary" &&
    record.workflow_step === "out_of_scope_and_guidance_boundary";

  const checkDate = options?.applicableDateIso ?? null;
  if (checkDate && isValidIsoDate(checkDate) && !isPresentDayOperationalBoundary) {
    const latestConstituentDate = resolveLatestConstituentSourceEffectiveDate(
      record,
      options?.passageText ?? record.official_verbatim_thai_text
    );
    if (
      latestConstituentDate &&
      isValidIsoDate(latestConstituentDate) &&
      checkDate < latestConstituentDate
    ) {
      const baseLeadDate = extractVerifiedS2IsoDate(record.effective_date_raw);
      return {
        eligible: false,
        reason_code:
          baseLeadDate && baseLeadDate < latestConstituentDate
            ? "BLOCKED_MIXED_DATE_LATER_AUTHORITY"
            : "BLOCKED_OUTSIDE_VALIDITY_WINDOW",
      };
    }
    if (checkDate < record.validity_window.valid_from) {
      return { eligible: false, reason_code: "BLOCKED_OUTSIDE_VALIDITY_WINDOW" };
    }
    if (
      record.validity_window.valid_to &&
      isValidIsoDate(record.validity_window.valid_to) &&
      checkDate > record.validity_window.valid_to
    ) {
      return { eligible: false, reason_code: "BLOCKED_OUTSIDE_VALIDITY_WINDOW" };
    }
  }

  // Order 1/2569 Cl. 2 (`B03-S2-049`) applies ONLY when the filing/lodged date is within 2026-04-01..2026-07-31!
  if (record.validity_window.new_filing_valid_to) {
    const filingDate = options?.filingOrLodgedDateIso ?? checkDate;
    if (
      filingDate &&
      isValidIsoDate(filingDate) &&
      (filingDate < record.validity_window.valid_from ||
        filingDate > record.validity_window.new_filing_valid_to)
    ) {
      return { eligible: false, reason_code: "BLOCKED_OUTSIDE_VALIDITY_WINDOW" };
    }
  }

  return { eligible: true, reason_code: "ELIGIBLE_APPROVED_IN_WINDOW" };
}

export function getRecommendedApproveB03S2RowIds(packet: B03S2DecisionPacketDocument): string[] {
  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);
  const rows = packet.reconciled_rows ?? packet.rows ?? [];
  return rows
    .filter((r) => {
      const rec = deriveS2RecommendedDecision(r);
      return rec === "Approve" && !heldSet.has(r.row_id) && !oosSet.has(r.row_id);
    })
    .map((r) => r.row_id);
}

/**
 * Isolated offline test-only fixture approval override for Vitest.
 *
 * Hard invariant: STRICTLY blocks ALL `Hold` (`5`) and `Out of scope` (`6`) rows via
 * `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN`!
 */
export function buildB03Slice2TestApprovedDeltaPackage(
  packet: B03S2DecisionPacketDocument,
  decisionPacketSha256: string,
  options?: {
    testApprovedRowIds?: readonly string[];
  }
): B03Slice2DeltaPackage {
  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);
  const basePkg = buildB03Slice2DeltaPackageFromDecisionPacket(packet, decisionPacketSha256);
  const baseByRowId = new Map(basePkg.records.map((r) => [r.row_id, r]));

  const requestedIds = options?.testApprovedRowIds ?? getRecommendedApproveB03S2RowIds(packet);
  for (const rid of requestedIds) {
    const rec = baseByRowId.get(rid);
    if (
      heldSet.has(rid) ||
      oosSet.has(rid) ||
      rec?.review_status === "HELD_PENDING_VERIFICATION" ||
      rec?.review_status === "OUT_OF_SCOPE_EXCLUDED" ||
      rec?.recommended_decision === "Hold" ||
      rec?.recommended_decision === "Out of scope"
    ) {
      throw new Error(
        `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN: Row '${rid}' is marked '${rec?.recommended_decision || "Hold/Out of scope"}' and MUST NEVER be activated, even in offline test fixtures.`
      );
    }
  }

  const approvedSet = new Set(requestedIds);
  const records: B03S2DeltaRecord[] = basePkg.records.map((r) => {
    if (
      heldSet.has(r.row_id) ||
      oosSet.has(r.row_id) ||
      r.review_status === "HELD_PENDING_VERIFICATION" ||
      r.review_status === "OUT_OF_SCOPE_EXCLUDED" ||
      !approvedSet.has(r.row_id)
    ) {
      return r;
    }
    const { record_fingerprint_sha256: _unused, ...rest } = r;
    const updated = {
      ...rest,
      review_status: "APPROVED_FOR_ACTIVE_ANSWER_GENERATION" as const,
    };
    return {
      ...updated,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(updated)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));
  const edges: B03S2PassageBackedEdge[] = basePkg.edges.map((e) => {
    const backing = recordByRowId.get(e.backing_row_id);
    const fromRec = recordByCanonicalId.get(e.from_canonical_id);
    const toRec = recordByCanonicalId.get(e.to_canonical_id);
    const statusInputs: B03S2ReviewStatus[] = [];
    if (backing) statusInputs.push(backing.review_status);
    if (fromRec) statusInputs.push(fromRec.review_status);
    if (toRec) statusInputs.push(toRec.review_status);
    const { edge_fingerprint_sha256: _unused, ...rest } = e;
    const updatedEdge = {
      ...rest,
      review_status: combineWorstS2ReviewStatus(statusInputs),
    };
    return {
      ...updatedEdge,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(updatedEdge)),
    };
  });

  const { package_fingerprint_sha256: _unusedPkg, ...pkgRest } = basePkg;
  const updatedPkgBase = {
    ...pkgRest,
    active_answer_generation_enabled: true,
    test_fixture_override: true,
    records,
    edges,
  };
  return {
    ...updatedPkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(updatedPkgBase)),
  };
}

export interface B03S2DeltaValidationResult {
  valid: boolean;
  errors: string[];
  summary: {
    total_records: number;
    recommended_approve: number;
    recommended_hold: number;
    recommended_out_of_scope: number;
    approved_active_records: number;
    total_edges: number;
    b01_b02_collisions: number;
    shared_b03_slice1_work_ids: string[];
  };
}

export function validateB03Slice2DeltaPackage(
  pkg: B03Slice2DeltaPackage,
  existingWorkOwners?: ReadonlyMap<string, string>
): B03S2DeltaValidationResult {
  const errors: string[] = [];
  if (pkg.schema_version !== B03_SLICE2_SCHEMA_VERSION) {
    errors.push(`Invalid schema_version '${pkg.schema_version}'.`);
  }
  if (pkg.delta_package_id !== B03_SLICE2_DELTA_PACKAGE_ID) {
    errors.push(`Invalid delta_package_id '${pkg.delta_package_id}'.`);
  }

  const seenRowIds = new Set<string>();
  const seenCanonicalIds = new Set<string>();
  const seenPassageIds = new Set<string>();
  const recordByRowId = new Map<string, B03S2DeltaRecord>();
  const sharedB03WorkIds: string[] = [];
  let b01B02Collisions = 0;
  let recApprove = 0;
  let recHold = 0;
  let recOos = 0;
  let approvedActive = 0;

  for (const r of pkg.records) {
    if (seenRowIds.has(r.row_id)) errors.push(`Duplicate row_id '${r.row_id}'.`);
    seenRowIds.add(r.row_id);
    if (seenCanonicalIds.has(r.canonical_doc_id)) {
      errors.push(`Duplicate canonical_doc_id '${r.canonical_doc_id}'.`);
    }
    seenCanonicalIds.add(r.canonical_doc_id);
    if (seenPassageIds.has(r.passage_id)) errors.push(`Duplicate passage_id '${r.passage_id}'.`);
    seenPassageIds.add(r.passage_id);
    recordByRowId.set(r.row_id, r);

    const existingOwner = existingWorkOwners?.get(r.canonical_doc_id);
    if (existingOwner) {
      if (existingOwner !== "B03") {
        b01B02Collisions++;
        errors.push(
          `Collision with non-B03 work_id '${r.canonical_doc_id}' owned by '${existingOwner}'.`
        );
      } else {
        sharedB03WorkIds.push(r.canonical_doc_id);
      }
    }

    if (!B03_ALLOWED_AUTHORITY_TIERS.includes(r.authority_tier)) {
      errors.push(`Row '${r.row_id}' has invalid authority_tier '${r.authority_tier}'.`);
    }
    if (r.recommended_decision === "Approve") recApprove++;
    else if (r.recommended_decision === "Hold") recHold++;
    else recOos++;

    if (r.review_status === "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") {
      approvedActive++;
      if (r.recommended_decision === "Hold" || r.recommended_decision === "Out of scope") {
        errors.push(
          `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN: Row '${r.row_id}' marked '${r.recommended_decision}' cannot be APPROVED_FOR_ACTIVE_ANSWER_GENERATION.`
        );
      }
    }
    if (r.review_status !== "HELD_PENDING_VERIFICATION") {
      if (!r.content_sha256 || !SHA256_HEX_RE.test(r.content_sha256)) {
        errors.push(`Non-HELD row '${r.row_id}' lacks valid 64-hex content_sha256.`);
      }
      if (!isValidIsoDate(r.validity_window.valid_from)) {
        errors.push(`Non-HELD row '${r.row_id}' lacks valid ISO validity_window.valid_from.`);
      }
    }
  }

  for (const e of pkg.edges) {
    const backing = recordByRowId.get(e.backing_row_id);
    if (!backing) {
      errors.push(`Edge '${e.edge_id}' references unknown row '${e.backing_row_id}'.`);
    } else if (e.backing_passage_id !== backing.passage_id) {
      errors.push(`Edge '${e.edge_id}' backing_passage_id mismatch.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      total_records: pkg.records.length,
      recommended_approve: recApprove,
      recommended_hold: recHold,
      recommended_out_of_scope: recOos,
      approved_active_records: approvedActive,
      total_edges: pkg.edges.length,
      b01_b02_collisions: b01B02Collisions,
      shared_b03_slice1_work_ids: sharedB03WorkIds.sort(),
    },
  };
}

export interface B03Slice2RuntimeOverlayInfo {
  delta_package_id: typeof B03_SLICE2_DELTA_PACKAGE_ID;
  package_fingerprint_sha256: string;
  active_answer_generation_enabled: boolean;
  test_fixture_override_active: boolean;
  admitted_work_ids: string[];
  reused_shared_b03_work_ids: string[];
  admitted_version_ids: string[];
  admitted_passage_ids: string[];
  admitted_assertion_ids: string[];
  blocked_held_row_ids: string[];
  blocked_out_of_scope_row_ids: string[];
  blocked_unapproved_row_ids: string[];
  added_works: number;
  skipped_existing_works: number;
  added_passages: number;
  skipped_existing_passages: number;
  added_assertions: number;
  skipped_existing_assertions: number;
  duplicates_detected: number;
}

function mapS2TierToWorkType(tier: B03AuthorityTier): LegalWork["type"] {
  return tier === "STATUTE" ? "Statute" : "SubordinateLegislation";
}

function mapS2TierToStatementRole(tier: B03AuthorityTier): Passage["statement_role"] {
  return tier === "STATUTE" || tier === "BINDING_REGISTRAR_RULE"
    ? "statutory_text"
    : "official_conclusion";
}

function mapS2EdgeToPredicate(edgeType: B03PassageBackedEdgeType): Assertion["predicate"] {
  if (edgeType === "PROVISION_GOVERNS_STEP") return "APPLIES_TO";
  if (edgeType === "INSTRUCTION_REQUIRES_FORM") return "HAS_CONDITION";
  return "AMENDS";
}

/**
 * Pure read-only in-memory stacked canonical overlay projecting ONLY eligible approved
 * non-Hold, non-Out-of-scope Slice 2 records & edges ON TOP of `rel.B01.rc8 + b02.slice2.v1`
 * (and on top of `b03.slice1.formation.v1` when enabled).
 *
 * Reuses shared `B03` canonical work IDs without duplicating or mutating Slice 1 `works`,
 * and produces `0` duplicate nodes/edges on repeat application.
 */
export function buildB03Slice2StackedCanonicalOverlay(
  currentState: CanonicalPersistedState,
  pkg: B03Slice2DeltaPackage
): {
  state: CanonicalPersistedState;
  info: B03Slice2RuntimeOverlayInfo;
} {
  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);

  const works: CanonicalPersistedState["works"] = { ...currentState.works };
  const artifacts: CanonicalPersistedState["artifacts"] = { ...currentState.artifacts };
  const versions: CanonicalPersistedState["versions"] = { ...currentState.versions };
  const extractions: CanonicalPersistedState["extractions"] = { ...currentState.extractions };
  const passages: CanonicalPersistedState["passages"] = { ...currentState.passages };
  const assertions: CanonicalPersistedState["assertions"] = { ...currentState.assertions };

  const admittedWorkIds: string[] = [];
  const reusedSharedB03WorkIds: string[] = [];
  const admittedVersionIds: string[] = [];
  const admittedPassageIds: string[] = [];
  const admittedAssertionIds: string[] = [];
  const blockedHeldRowIds: string[] = [];
  const blockedOutOfScopeRowIds: string[] = [];
  const blockedUnapprovedRowIds: string[] = [];

  let addedWorks = 0;
  let skippedExistingWorks = 0;
  let addedPassages = 0;
  let skippedExistingPassages = 0;
  let addedAssertions = 0;
  let skippedExistingAssertions = 0;

  const admittedRowIdSet = new Set<string>();
  const admittedCanonicalIdSet = new Set<string>();

  for (const r of pkg.records) {
    if (
      r.review_status === "HELD_PENDING_VERIFICATION" ||
      r.recommended_decision === "Hold" ||
      heldSet.has(r.row_id)
    ) {
      blockedHeldRowIds.push(r.row_id);
      continue;
    }
    if (
      r.review_status === "OUT_OF_SCOPE_EXCLUDED" ||
      r.recommended_decision === "Out of scope" ||
      oosSet.has(r.row_id)
    ) {
      blockedOutOfScopeRowIds.push(r.row_id);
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
    const artifactId = `art.b03.s2.${sanitizeIdFragment(r.row_id)}`;
    const extractionId = `ext.b03.s2.${sanitizeIdFragment(r.row_id)}.v1`;
    const thaiUnitMirror = `${r.required_fact} ${r.official_verbatim_thai_text}`
      .replace(/(\d[\d,]*)\s*days?\b/gi, "$1 วัน")
      .replace(/(\d[\d,]*)\s*months?\b/gi, "$1 เดือน")
      .replace(/(\d[\d,]*)\s*years?\b/gi, "$1 ปี")
      .replace(/(\d[\d,]*)\s*(?:Baht|THB)\b/gi, "$1 บาท")
      .replace(/(\d+(?:\.\d+)?)%/g, "ร้อยละ $1");
    const exactText = [
      `[${r.row_id} | ${r.authority_tier} | ${r.authority_bucket} | ${r.workflow_step}] ${r.document_version}`,
      `ข้อกำหนด/สาระสำคัญ: ${r.required_fact}`,
      `ตัวบทภาษาไทยตามเอกสารปฐมภูมิ (${r.exact_section_or_page}): ${r.official_verbatim_thai_text}`,
      `หน่วยเวลาและจำนวนตามต้นฉบับไทย: ${thaiUnitMirror}`,
      `วันประกาศ: ${r.publication_date_raw} | วันมีผลใช้บังคับ: ${r.effective_date_raw} (${r.effective_date_clause})`,
      `บทเฉพาะกาล: ${r.transitional_clause}`,
      `แหล่งอ้างอิงทางการ: ${r.official_url_and_anchor}`,
    ].join("\n");

    if (works[r.canonical_doc_id]) {
      if (works[r.canonical_doc_id].owner_batch_id !== "B03") {
        throw new Error(
          `B03_S2_B01_B02_COLLISION_FORBIDDEN: Cannot overwrite non-B03 work '${r.canonical_doc_id}'.`
        );
      }
      reusedSharedB03WorkIds.push(r.canonical_doc_id);
      skippedExistingWorks++;
    } else {
      works[r.canonical_doc_id] = {
        work_id: r.canonical_doc_id,
        type: mapS2TierToWorkType(r.authority_tier),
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
      addedWorks++;
    }

    if (!artifacts[artifactId]) {
      artifacts[artifactId] = {
        artifact_id: artifactId,
        actual_bytes_sha256: r.content_sha256,
        size: Buffer.byteLength(exactText, "utf8"),
        MIME: "application/pdf",
        immutable_uri: `artifact://b03-slice2-v1/sha256/${r.content_sha256}`,
        fetched_at: "2026-12-04T10:30:00Z",
        origin_uri: officialUrl,
        authenticity_status: "official_original",
        access_scope: "scope.platform.public",
        rights_status: "approved_public",
        is_derivative: false,
      };
    }

    if (!extractions[extractionId]) {
      extractions[extractionId] = {
        extraction_id: extractionId,
        artifact_id: artifactId,
        work_id: r.canonical_doc_id,
        version_id: r.version_id,
        extractor_version: "b03-slice2-decision-packet-v1",
        model_version: "deterministic-verified-register",
        configuration_version: pkg.delta_package_id,
        raw_text_uri: `delta://${pkg.delta_package_id}/${r.row_id}/${r.version_id}`,
        raw_text: exactText,
        normalized_text: thaiDigitsToArabic(exactText),
        normalization_log: [
          `authority_tier=${r.authority_tier}`,
          `authority_bucket=${r.authority_bucket}`,
          `workflow_step=${r.workflow_step}`,
          `review_status=${r.review_status}`,
          `content_sha256=${r.content_sha256}`,
        ],
        quality_status: "VALIDATED",
        accepted_revision: 1,
        created_at: "2026-12-04T10:30:00Z",
      };
    }

    if (!versions[r.version_id]) {
      const isStandingOperationalBoundary =
        r.workflow_step === "out_of_scope_and_guidance_boundary";
      const version: LegalVersion = {
        version_id: r.version_id,
        work_id: r.canonical_doc_id,
        version_label: `${r.version_id} (${r.authority_tier})`,
        legal_applicability: [
          {
            valid_from: isStandingOperationalBoundary ? null : r.validity_window.valid_from,
            valid_to: r.validity_window.valid_to,
            conditions: [
              `authority_tier:${r.authority_tier}`,
              `workflow_step:${r.workflow_step}`,
              r.effective_date_clause,
              `transitional:${r.transitional_clause}`,
            ],
            date_status: isStandingOperationalBoundary ? "unknown_restricted" : "verified",
            applicability_basis: "TRANSACTION_OR_EVENT_DATE",
            enactment_effective_date: r.validity_window.valid_from,
            is_temporary_rule: Boolean(r.validity_window.new_filing_valid_to),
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
        known_from: "2026-12-04T10:30:00Z",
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
      passages[r.passage_id] = {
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
        structural_path: ["B03-S2", r.authority_tier, r.workflow_step, r.row_id],
        parent_id: null,
        adjacent_ids: { previous_id: null, next_id: null },
        language: "mixed",
        statement_role: mapS2TierToStatementRole(r.authority_tier),
        token_count: Math.max(1, Math.ceil(exactText.length / 4)),
        critical_tokens_flagged: [],
        contains_untrusted_instruction_like_text: false,
        access_scope: "scope.platform.public",
      };
      addedPassages++;
    }
  }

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
      assertions[e.edge_id] = {
        assertion_id: e.edge_id,
        release_id: pkg.base_release_id,
        subject: e.from_canonical_id,
        subject_type: "Provision",
        predicate: mapS2EdgeToPredicate(e.edge_type),
        object: e.to_canonical_id,
        object_type:
          e.edge_type === "PROVISION_GOVERNS_STEP"
            ? "Issue"
            : e.edge_type === "INSTRUCTION_REQUIRES_FORM"
              ? "Condition"
              : "Provision",
        qualifications: {
          conditions: [
            `b03_s2_edge_type:${e.edge_type}`,
            `backing_row_id:${e.backing_row_id}`,
            e.evidence_note,
          ],
          exceptions: [],
        },
        evidence_ids: [e.backing_passage_id],
        statement_role: "statutory_text",
        state: "ACCEPTED",
        review_id: `rev.b03.s2.test_fixture.${e.backing_row_id}`,
        validity: {
          valid_from: e.effective_from,
          valid_to: e.effective_to,
        },
        confidence: 1,
        legal_certainty: "settled_statutory",
        scope: "scope.platform.public",
      };
      addedAssertions++;
    }
  }

  return {
    state: {
      ...currentState,
      works,
      artifacts,
      versions,
      extractions,
      passages,
      assertions,
    },
    info: {
      delta_package_id: pkg.delta_package_id,
      package_fingerprint_sha256: pkg.package_fingerprint_sha256,
      active_answer_generation_enabled: pkg.active_answer_generation_enabled,
      test_fixture_override_active: Boolean(pkg.test_fixture_override),
      admitted_work_ids: admittedWorkIds,
      reused_shared_b03_work_ids: reusedSharedB03WorkIds,
      admitted_version_ids: admittedVersionIds,
      admitted_passage_ids: admittedPassageIds,
      admitted_assertion_ids: admittedAssertionIds,
      blocked_held_row_ids: blockedHeldRowIds,
      blocked_out_of_scope_row_ids: blockedOutOfScopeRowIds,
      blocked_unapproved_row_ids: blockedUnapprovedRowIds,
      added_works: addedWorks,
      skipped_existing_works: skippedExistingWorks,
      added_passages: addedPassages,
      skipped_existing_passages: skippedExistingPassages,
      added_assertions: addedAssertions,
      skipped_existing_assertions: skippedExistingAssertions,
      duplicates_detected: 0,
    },
  };
}

// ============================================================================
// PACKAGED SIGNED MANIFEST LOADER & DEFAULT-OFF `REG24_B03_SLICE2_ENABLED` GATE
// ============================================================================

export interface B03Slice2DeltaManifest {
  schema_version: typeof B03_SLICE2_DELTA_MANIFEST_SCHEMA_VERSION;
  delta_package_id: typeof B03_SLICE2_DELTA_PACKAGE_ID;
  base_release_id: typeof B03_SLICE2_BASE_RELEASE_ID;
  base_manifest_hash: typeof B03_SLICE2_BASE_MANIFEST_HASH;
  frozen_rc8_corpus_fingerprint_sha256: typeof B03_SLICE2_BASE_RC8_CORPUS_FP;
  base_b02_overlaid_corpus_fingerprint_sha256: typeof B03_SLICE2_BASE_B02_OVERLAY_FP;
  cleared_s1_corpus_fingerprint_sha256: typeof B03_SLICE2_CLEARED_S1_CORPUS_FP;
  legal_clearance_status: string;
  legal_cleared_by?: string;
  legal_cleared_date?: string;
  legal_clearance_record_sha256?: string;
  live_activation_enabled: typeof B03_SLICE2_LIVE_ACTIVATION_ENABLED;
  decision_packet_sha256: string;
  delta_package_file: "delta-package.json";
  delta_package_sha256: string;
  delta_package_bytes: number;
  active_approved_row_ids: string[];
  recommended_approve_pending_row_ids: string[];
  hard_blocked_held_row_ids: string[];
  hard_blocked_out_of_scope_row_ids: string[];
  shared_b03_slice1_canonical_source_ids: string[];
  total_records: number;
  total_edges: number;
  llm_calls_per_amendment_query: 0;
  vector_enabled: false;
  generated_at_utc: string;
}

export interface LoadedB03Slice2DeltaPackage {
  dir: string;
  pkg: B03Slice2DeltaPackage;
  manifest: B03Slice2DeltaManifest;
  manifestSha256: string;
  packageSha256: string;
}

const loadedB03Slice2Cache = new Map<string, LoadedB03Slice2DeltaPackage>();

/**
 * Env-flag runtime gate for Batch 3 Slice 2 (`REG24_B03_SLICE2_ENABLED=1`).
 * Strictly defaults to `false` (OFF) in code — NEVER implicitly activated by `VERCEL_ENV`.
 */
export function isB03Slice2RuntimeEnabled(explicitOverride?: boolean | null): boolean {
  if (explicitOverride !== undefined && explicitOverride !== null) {
    return explicitOverride;
  }
  const raw = (process.env.REG24_B03_SLICE2_ENABLED || "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function resolveB03Slice2DeltaDir(customDir?: string): string {
  if (customDir) return path.resolve(customDir);
  return path.resolve(process.cwd(), "data", "knowledge-delta-b03-slice2-v1");
}

export function clearB03Slice2DeltaPackageCacheForTesting(): void {
  loadedB03Slice2Cache.clear();
}

export function loadVerifiedB03Slice2DeltaPackage(
  customDir?: string
): LoadedB03Slice2DeltaPackage {
  const dir = resolveB03Slice2DeltaDir(customDir);
  const cached = loadedB03Slice2Cache.get(dir);
  if (cached) return cached;

  const manifestPath = path.join(dir, "manifest.json");
  const packagePath = path.join(dir, "delta-package.json");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(packagePath)) {
    throw new Error(
      `B03_SLICE2_DELTA_PACKAGE_MISSING_503: Packaged Slice 2 delta files missing under ${dir}`
    );
  }

  const manifestBytes = fs.readFileSync(manifestPath);
  const packageBytes = fs.readFileSync(packagePath);
  const manifestSha256 = sha256Bytes(manifestBytes);
  const packageSha256 = sha256Bytes(packageBytes);

  const manifest = JSON.parse(manifestBytes.toString("utf8")) as B03Slice2DeltaManifest;
  const pkg = JSON.parse(packageBytes.toString("utf8")) as B03Slice2DeltaPackage;

  if (
    manifest.schema_version !== B03_SLICE2_DELTA_MANIFEST_SCHEMA_VERSION ||
    manifest.delta_package_id !== B03_SLICE2_DELTA_PACKAGE_ID ||
    pkg.delta_package_id !== B03_SLICE2_DELTA_PACKAGE_ID
  ) {
    throw new Error(`B03_SLICE2_DELTA_MANIFEST_MISMATCH_500: Invalid Slice 2 manifest under ${dir}`);
  }
  if (manifest.delta_package_sha256 !== packageSha256) {
    throw new Error(
      `B03_SLICE2_DELTA_CHECKSUM_MISMATCH_500: delta-package.json SHA-256 ${packageSha256} != manifest ${manifest.delta_package_sha256}`
    );
  }

  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);
  for (const r of pkg.records) {
    if (
      (heldSet.has(r.row_id) && r.review_status !== "HELD_PENDING_VERIFICATION") ||
      (oosSet.has(r.row_id) && r.review_status !== "OUT_OF_SCOPE_EXCLUDED")
    ) {
      throw new Error(
        `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN: Row '${r.row_id}' has illegal review_status '${r.review_status}' in packaged delta.`
      );
    }
  }

  const loaded: LoadedB03Slice2DeltaPackage = {
    dir,
    pkg,
    manifest,
    manifestSha256,
    packageSha256,
  };
  loadedB03Slice2Cache.set(dir, loaded);
  return loaded;
}

export function buildGatedB03Slice2DeltaArtifacts(
  packet: B03S2DecisionPacketDocument,
  decisionPacketSha256: string,
  sharedSlice1CanonicalIds: string[],
  generatedAtUtc = "2026-12-04T11:00:00Z"
): {
  pkg: B03Slice2DeltaPackage;
  manifest: B03Slice2DeltaManifest;
  packageJsonLf: string;
  manifestJsonLf: string;
} {
  const pkg = buildB03Slice2DeltaPackageFromDecisionPacket(packet, decisionPacketSha256);
  const packageJsonLf = (JSON.stringify(pkg, null, 2) + "\n").replace(/\r\n/g, "\n");
  const packageSha256 = sha256Bytes(Buffer.from(packageJsonLf, "utf8"));

  const manifest: B03Slice2DeltaManifest = {
    schema_version: B03_SLICE2_DELTA_MANIFEST_SCHEMA_VERSION,
    delta_package_id: B03_SLICE2_DELTA_PACKAGE_ID,
    base_release_id: B03_SLICE2_BASE_RELEASE_ID,
    base_manifest_hash: B03_SLICE2_BASE_MANIFEST_HASH,
    frozen_rc8_corpus_fingerprint_sha256: B03_SLICE2_BASE_RC8_CORPUS_FP,
    base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE2_BASE_B02_OVERLAY_FP,
    cleared_s1_corpus_fingerprint_sha256: B03_SLICE2_CLEARED_S1_CORPUS_FP,
    legal_clearance_status: B03_SLICE2_CLEARANCE_REF,
    live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
    decision_packet_sha256: decisionPacketSha256,
    delta_package_file: "delta-package.json",
    delta_package_sha256: packageSha256,
    delta_package_bytes: Buffer.byteLength(packageJsonLf, "utf8"),
    active_approved_row_ids: [],
    recommended_approve_pending_row_ids: getRecommendedApproveB03S2RowIds(packet),
    hard_blocked_held_row_ids: [...B03_SLICE2_HELD_ROW_IDS],
    hard_blocked_out_of_scope_row_ids: [...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS],
    shared_b03_slice1_canonical_source_ids: [...sharedSlice1CanonicalIds].sort(),
    total_records: pkg.records.length,
    total_edges: pkg.edges.length,
    llm_calls_per_amendment_query: 0,
    vector_enabled: false,
    generated_at_utc: generatedAtUtc,
  };
  const manifestJsonLf = (JSON.stringify(manifest, null, 2) + "\n").replace(/\r\n/g, "\n");
  return { pkg, manifest, packageJsonLf, manifestJsonLf };
}

export interface B03S2LegalClearanceRecordInput {
  schema_version: string;
  generated_at_utc: string;
  clearance_event: {
    clearance_id: typeof B03_SLICE2_CLEARANCE_REF;
    cleared_by: string;
    cleared_date: string;
    legal_decision_packet_sha256: string;
  };
  runtime_activation_policy: {
    hard_blocked_held_row_ids: string[];
    hard_blocked_out_of_scope_row_ids: string[];
  };
  summary: {
    approved_row_ids: string[];
    held_row_ids: string[];
    out_of_scope_row_ids: string[];
  };
}

/**
 * Deterministically binds the Legal Clearance Record (`08_b03_slice2_legal_clearance_record.json` /
 * `CLEARED_2026_12_04`) into `delta-package.json` + `manifest.json`.
 *
 * Enforces:
 * - Default code gate (`isB03Slice2RuntimeEnabled()`) remains strictly `false` unless `REG24_B03_SLICE2_ENABLED=1`.
 * - Exactly `40` approved rows -> `APPROVED_FOR_ACTIVE_ANSWER_GENERATION` (`active_answer_generation_enabled: true`).
 * - All `5` Hold rows (`B03-S2-026, 038, 039, 045, 051`) and `6` Out-of-scope rows (`B03-S2-016..019, 022, 031`)
 *   remain HARD-BLOCKED via `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN`.
 */
export function buildLegalClearedB03Slice2DeltaArtifacts(
  packet: B03S2DecisionPacketDocument,
  decisionPacketSha256: string,
  clearance: B03S2LegalClearanceRecordInput,
  clearanceRecordSha256: string,
  sharedSlice1CanonicalIds: string[]
): {
  pkg: B03Slice2DeltaPackage;
  manifest: B03Slice2DeltaManifest;
  packageJsonLf: string;
  manifestJsonLf: string;
} {
  if (clearance.clearance_event.clearance_id !== B03_SLICE2_CLEARANCE_REF) {
    throw new Error(
      `B03_SLICE2_CLEARANCE_MISMATCH_500: Expected clearance_id='${B03_SLICE2_CLEARANCE_REF}', got '${clearance.clearance_event.clearance_id}'.`
    );
  }
  if (clearance.clearance_event.legal_decision_packet_sha256 !== decisionPacketSha256) {
    throw new Error(
      `B03_SLICE2_DECISION_PACKET_HASH_MISMATCH_500: Clearance packet SHA-256 '${clearance.clearance_event.legal_decision_packet_sha256}' != '${decisionPacketSha256}'.`
    );
  }

  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);
  const approvedSet = new Set<string>(clearance.summary.approved_row_ids);

  for (const rid of approvedSet) {
    if (heldSet.has(rid) || oosSet.has(rid)) {
      throw new Error(
        `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN: Clearance record cannot approve held or out-of-scope row '${rid}'.`
      );
    }
  }

  const basePkg = buildB03Slice2DeltaPackageFromDecisionPacket(packet, decisionPacketSha256);
  const records: B03S2DeltaRecord[] = basePkg.records.map((r) => {
    let reviewStatus: B03S2ReviewStatus;
    if (heldSet.has(r.row_id) || r.review_status === "HELD_PENDING_VERIFICATION") {
      reviewStatus = "HELD_PENDING_VERIFICATION";
    } else if (oosSet.has(r.row_id) || r.review_status === "OUT_OF_SCOPE_EXCLUDED") {
      reviewStatus = "OUT_OF_SCOPE_EXCLUDED";
    } else if (approvedSet.has(r.row_id)) {
      reviewStatus = "APPROVED_FOR_ACTIVE_ANSWER_GENERATION";
    } else {
      reviewStatus = "PENDING_LEGAL_REVIEW";
    }
    const { record_fingerprint_sha256: _unused, ...rest } = r;
    const updated = {
      ...rest,
      review_status: reviewStatus,
    };
    return {
      ...updated,
      record_fingerprint_sha256: sha256Bytes(canonicalStableJson(updated)),
    };
  });

  const recordByRowId = new Map(records.map((r) => [r.row_id, r]));
  const recordByCanonicalId = new Map(records.map((r) => [r.canonical_doc_id, r]));
  const edges: B03S2PassageBackedEdge[] = basePkg.edges.map((e) => {
    const backing = recordByRowId.get(e.backing_row_id);
    const fromRec = recordByCanonicalId.get(e.from_canonical_id);
    const toRec = recordByCanonicalId.get(e.to_canonical_id);
    const statusInputs: B03S2ReviewStatus[] = [];
    if (backing) statusInputs.push(backing.review_status);
    if (fromRec) statusInputs.push(fromRec.review_status);
    if (toRec) statusInputs.push(toRec.review_status);
    const { edge_fingerprint_sha256: _unused, ...rest } = e;
    const updatedEdge = {
      ...rest,
      review_status: combineWorstS2ReviewStatus(statusInputs),
    };
    return {
      ...updatedEdge,
      edge_fingerprint_sha256: sha256Bytes(canonicalStableJson(updatedEdge)),
    };
  });

  const { package_fingerprint_sha256: _unusedPkg, test_fixture_override: _unusedTest, ...pkgRest } = basePkg;
  const updatedPkgBase = {
    ...pkgRest,
    active_answer_generation_enabled: true,
    records,
    edges,
  };
  const pkg: B03Slice2DeltaPackage = {
    ...updatedPkgBase,
    package_fingerprint_sha256: sha256Bytes(canonicalStableJson(updatedPkgBase)),
  };

  const packageJsonLf = (JSON.stringify(pkg, null, 2) + "\n").replace(/\r\n/g, "\n");
  const packageBytes = Buffer.from(packageJsonLf, "utf8");
  const packageSha256 = sha256Bytes(packageBytes);

  const manifest: B03Slice2DeltaManifest = {
    schema_version: B03_SLICE2_DELTA_MANIFEST_SCHEMA_VERSION,
    delta_package_id: B03_SLICE2_DELTA_PACKAGE_ID,
    base_release_id: B03_SLICE2_BASE_RELEASE_ID,
    base_manifest_hash: B03_SLICE2_BASE_MANIFEST_HASH,
    frozen_rc8_corpus_fingerprint_sha256: B03_SLICE2_BASE_RC8_CORPUS_FP,
    base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE2_BASE_B02_OVERLAY_FP,
    cleared_s1_corpus_fingerprint_sha256: B03_SLICE2_CLEARED_S1_CORPUS_FP,
    legal_clearance_status: clearance.clearance_event.clearance_id,
    legal_cleared_by: clearance.clearance_event.cleared_by,
    legal_cleared_date: clearance.clearance_event.cleared_date,
    legal_clearance_record_sha256: clearanceRecordSha256,
    live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
    decision_packet_sha256: decisionPacketSha256,
    delta_package_file: "delta-package.json",
    delta_package_sha256: packageSha256,
    delta_package_bytes: packageBytes.byteLength,
    active_approved_row_ids: [...clearance.summary.approved_row_ids],
    recommended_approve_pending_row_ids: [],
    hard_blocked_held_row_ids: [...B03_SLICE2_HELD_ROW_IDS],
    hard_blocked_out_of_scope_row_ids: [...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS],
    shared_b03_slice1_canonical_source_ids: [...sharedSlice1CanonicalIds].sort(),
    total_records: pkg.records.length,
    total_edges: pkg.edges.length,
    llm_calls_per_amendment_query: 0,
    vector_enabled: false,
    generated_at_utc: clearance.generated_at_utc,
  };
  const manifestJsonLf = (JSON.stringify(manifest, null, 2) + "\n").replace(/\r\n/g, "\n");
  return { pkg, manifest, packageJsonLf, manifestJsonLf };
}

export { computeB01B02BaselineFingerprint };
