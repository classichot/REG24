/**
 * REG24 Batch 2 — Versioned Slice 2 Legal Delta Overlay Loader & Guard (`b02.slice2.v1`)
 *
 * Strictly enforces:
 * - Frozen Batch 1 baseline (`data/knowledge-store-b01-rc2-staging/`, `rel.B01.rc8`) stays 100%
 *   bit-for-bit untouched on disk; overlay is applied read-only in memory ONLY when enabled.
 * - Publishes ONLY the 4 Legal-approved `v2_proposed_ext1` cleaned instruments
 *   (`subreg.th.rc.royal_decree.342`, `subreg.th.rd.dg_vat.28`, `subreg.th.rd.dg_vat.181`,
 *   `subreg.th.rd.dg_vat.105`) with exact separated signing/publication/effective dates,
 *   explicit `official_rd_webpage_transcription` / `official_rd_consolidated_text` classification,
 *   RD 342 explanatory note kept separate as `official_reasoning`, DG VAT 181 Gazette 2011-05-11 +
 *   Clause 2 HTML-vs-Gazette wording difference preserved, and DG VAT 105 per-clause effective
 *   windows (Clause 2(1) >= 2011-03-29 with pre-2011 excluded; Clauses 2(4) & 4 >= 2002-01-01).
 * - Hard-excludes `subreg.th.rc.royal_decree.646` (consolidated PDF + unverified 2017–2018 interval)
 *   from runtime retrieval pool, citation candidates, LLM evidence packs, and active packaged graph.
 * - Keeps ALL proposed graph relationships (`MADE_UNDER`, `AMENDS`, `SUPERSEDES`) INACTIVE
 *   (`activated_graph_relationships: []`).
 * - Verifies `manifest.json` SHA-256 checksums before applying the delta (fail-closed on drift).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Bytes, thaiDigitsToArabic } from "./identity";
import type {
  Artifact,
  Extraction,
  LegalVersion,
  Passage,
  StatementRole,
} from "./contracts";
import type { CanonicalPersistedState } from "./store";

export const B02_SLICE2_DELTA_PACKAGE_ID = "b02.slice2.v1" as const;
export const B02_SLICE2_BASE_RELEASE_ID = "rel.B01.rc8" as const;
export const B02_SLICE2_BASE_MANIFEST_HASH =
  "1366d1dcd562b431a6a00e2a9d8ea30670bfc66e0e4331b25c6424687acf42e3" as const;

export const B02_SLICE2_APPROVED_WORK_IDS: readonly string[] = [
  "subreg.th.rc.royal_decree.342",
  "subreg.th.rd.dg_vat.28",
  "subreg.th.rd.dg_vat.181",
  "subreg.th.rd.dg_vat.105",
] as const;

export const B02_SLICE2_EXCLUDED_WORK_IDS: readonly string[] = [
  "subreg.th.rc.royal_decree.646",
] as const;

export const DG_VAT_105_CLAUSE_2_1_PASSAGE_ID =
  "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_chapeau_and_item_1" as const;
export const DG_VAT_105_CLAUSE_3_PASSAGE_ID =
  "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_3" as const;
export const DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM = "2011-03-29" as const;
export const DG_VAT_105_NO122_EFFECTIVE_FROM = "2002-01-01" as const;

export type DeltaSourceClassification =
  | "official_rd_webpage_transcription"
  | "official_rd_consolidated_text";

export interface DeltaPassageEntry {
  passage_id: string;
  clause_key: string;
  chunk_index: number;
  statement_role: StatementRole;
  raw_source_role?: string;
  structural_path: string[];
  contextualized_header: string;
  exact_text: string;
  exact_text_utf8_bytes: number;
  exact_text_sha256: string;
  effective_from?: string | null;
  effective_to?: string | null;
  pre_amendment_wording_excluded?: boolean;
  retrieval_context_annotations?: {
    parent_provision_ref?: string;
    governing_lead_in?: string | null;
    conditions_and_exceptions?: string[];
    linked_amendment_notes?: string[];
  };
}

export interface DeltaApprovedInstrumentEntry {
  work_id: string;
  instrument_name_th: string;
  instrument_name_en: string;
  source_classification: DeltaSourceClassification;
  gazette_scan_verified: boolean;
  is_consolidated_derived: boolean;
  draft_or_enacted_status: LegalVersion["draft_or_enacted_status"];
  version_id: string;
  supersedes_version_ids: string[];
  extraction_id: string;
  artifact_id: string;
  official_url: string;
  secondary_official_urls?: string[];
  official_file_sha256: string;
  official_file_bytes: number;
  cleaned_extracted_text_sha256: string;
  cleaned_extracted_text_bytes: number;
  dates: {
    signed_date: string | null;
    gazette_publication_date: string | null;
    gazette_publication_status: "verified_gazette_pdf" | "rd_html_citation_unverified_scan" | "unverified";
    effective_from: string;
    effective_to: string | null;
    commencement_clause_summary: string;
    raw_date_text: string;
    royal_gazette_ref?: string | null;
  };
  clause_applicability_scopes?: Array<{
    clause_label: string;
    passage_ids: string[];
    effective_from: string;
    effective_to: string | null;
    amending_instrument: string;
    pre_amendment_wording_excluded: boolean;
    note: string;
  }>;
  gazette_wording_comparison?: {
    gazette_pdf_url: string;
    gazette_pdf_sha256: string;
    gazette_publication_date: string;
    html_clause_2_verbatim: string;
    gazette_clause_2_verbatim: string;
    wording_difference_note: string;
    html_is_verbatim_gazette_copy: false;
  } | null;
  passages: DeltaPassageEntry[];
}

export interface B02Slice2DeltaPackage {
  schema_version: "reg24.b02.slice2.delta_package.v1";
  delta_package_id: typeof B02_SLICE2_DELTA_PACKAGE_ID;
  base_release_id: typeof B02_SLICE2_BASE_RELEASE_ID;
  base_manifest_hash: string;
  decision_ref: string;
  source_approved_delta_path: string;
  source_approved_delta_sha256: string;
  generated_at_utc: string;
  graph_mode: "rc8_packaged_graph_with_b02_slice2_delta_overlay";
  live_graph_cutover_enabled: false;
  activated_graph_relationships: [];
  excluded_works: Array<{
    work_id: string;
    status: "AUDIT_ONLY_HOLD";
    releasable: false;
    excluded_from: ["runtime_retrieval_pool", "citation_candidates", "active_packaged_graph"];
    reason: string;
    hosted_negative_receipt_ref: string;
  }>;
  excluded_historical_clauses: Array<{
    work_id: string;
    clause_label: string;
    passage_ids: string[];
    excluded_before_iso: string;
    reason: string;
  }>;
  slice1_immutability_anchor: {
    allowlist_id: string;
    source_count: number;
    passage_count: number;
    passage_sha256_by_id: Record<string, string>;
  };
  approved_instruments: DeltaApprovedInstrumentEntry[];
}

export interface B02Slice2DeltaManifest {
  schema_version: "reg24.b02.slice2.delta_manifest.v1";
  delta_package_id: typeof B02_SLICE2_DELTA_PACKAGE_ID;
  base_release_id: typeof B02_SLICE2_BASE_RELEASE_ID;
  base_manifest_hash: string;
  frozen_rc8_canonical_state_gz_sha256: string;
  delta_package_file: "delta-package.json";
  delta_package_sha256: string;
  delta_package_bytes: number;
  source_approved_delta_sha256: string;
  approved_work_ids: string[];
  excluded_work_ids: string[];
  activated_graph_relationships_count: 0;
  total_delta_passages: number;
  instrument_checksums: Record<
    string,
    {
      version_id: string;
      official_url: string;
      official_file_sha256: string;
      cleaned_extracted_text_sha256: string;
      passage_count: number;
    }
  >;
  slice1_anchor_sha256: string;
  generated_at_utc: string;
}

export interface B02DeltaOverlayRuntimeInfo {
  delta_package_id: string;
  delta_dir: string;
  delta_manifest_sha256: string;
  delta_package_sha256: string;
  base_release_id: string;
  base_manifest_hash: string;
  graph_mode: string;
  live_graph_cutover_enabled: false;
  approved_work_ids: string[];
  approved_version_ids: string[];
  excluded_work_ids: string[];
  activated_graph_relationships: [];
  delta_passage_count: number;
  delta_passage_ids: string[];
  superseded_v1_version_ids: string[];
  superseded_v1_passage_ids: string[];
  decision_ref: string;
}

export interface LoadedB02DeltaPackage {
  dir: string;
  pkg: B02Slice2DeltaPackage;
  manifest: B02Slice2DeltaManifest;
  manifestSha256: string;
  packageSha256: string;
  passageMetaById: Map<string, { instrument: DeltaApprovedInstrumentEntry; entry: DeltaPassageEntry }>;
  instrumentByWorkId: Map<string, DeltaApprovedInstrumentEntry>;
  excludedWorkIdSet: Set<string>;
}

const loadedDeltaCache = new Map<string, LoadedB02DeltaPackage>();

export function resolveActiveB02DeltaPackageId(explicitOption?: string | null): string | null {
  if (explicitOption !== undefined) {
    if (!explicitOption || explicitOption === "off" || explicitOption === "none" || explicitOption === "0") {
      return null;
    }
    return explicitOption;
  }
  const envVal = (process.env.REG24_B02_DELTA_PACKAGE || "").trim();
  if (envVal) {
    if (envVal === "off" || envVal === "none" || envVal === "0" || envVal === "false") {
      return null;
    }
    return envVal;
  }
  // On Vercel Preview for this Slice 2 Preview branch, default to `b02.slice2.v1`
  if (process.env.VERCEL_ENV === "preview") {
    return B02_SLICE2_DELTA_PACKAGE_ID;
  }
  return null;
}

export function resolveDeltaPackageDir(deltaPackageId: string): string {
  if (deltaPackageId === B02_SLICE2_DELTA_PACKAGE_ID) {
    return path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");
  }
  throw new Error(`UNKNOWN_B02_DELTA_PACKAGE_ID: '${deltaPackageId}'`);
}

export function loadVerifiedB02DeltaPackage(
  deltaPackageId: string = B02_SLICE2_DELTA_PACKAGE_ID,
  customDeltaDir?: string
): LoadedB02DeltaPackage {
  const dir = customDeltaDir ? path.resolve(customDeltaDir) : resolveDeltaPackageDir(deltaPackageId);
  const cacheKey = `${deltaPackageId}::${dir}`;
  const cached = loadedDeltaCache.get(cacheKey);
  if (cached) return cached;

  const manifestPath = path.join(dir, "manifest.json");
  const packagePath = path.join(dir, "delta-package.json");
  if (!fs.existsSync(manifestPath) || !fs.existsSync(packagePath)) {
    throw new Error(
      `B02_DELTA_PACKAGE_MISSING_503: Delta package '${deltaPackageId}' files missing under ${dir}`
    );
  }

  const manifestBytes = fs.readFileSync(manifestPath);
  const packageBytes = fs.readFileSync(packagePath);
  const manifestSha256 = sha256Bytes(manifestBytes);
  const packageSha256 = sha256Bytes(packageBytes);

  const manifest = JSON.parse(manifestBytes.toString("utf8")) as B02Slice2DeltaManifest;
  const pkg = JSON.parse(packageBytes.toString("utf8")) as B02Slice2DeltaPackage;

  // Fail-closed integrity & boundary verification
  if (manifest.delta_package_id !== deltaPackageId || pkg.delta_package_id !== deltaPackageId) {
    throw new Error(
      `B02_DELTA_MANIFEST_MISMATCH_500: Expected delta_package_id='${deltaPackageId}', got manifest='${manifest.delta_package_id}', pkg='${pkg.delta_package_id}'.`
    );
  }
  if (manifest.delta_package_sha256 !== packageSha256) {
    throw new Error(
      `B02_DELTA_CHECKSUM_MISMATCH_500: delta-package.json SHA-256 ${packageSha256} != manifest ${manifest.delta_package_sha256}.`
    );
  }
  if (pkg.activated_graph_relationships.length !== 0 || manifest.activated_graph_relationships_count !== 0) {
    throw new Error(
      `B02_DELTA_GRAPH_BOUNDARY_VIOLATION_500: Proposed graph relationships MUST remain inactive (count=0).`
    );
  }
  const approvedIds = pkg.approved_instruments.map((i) => i.work_id).sort();
  const expectedApprovedIds = [...B02_SLICE2_APPROVED_WORK_IDS].sort();
  if (JSON.stringify(approvedIds) !== JSON.stringify(expectedApprovedIds)) {
    throw new Error(
      `B02_DELTA_SCOPE_DRIFT_500: Approved work IDs [${approvedIds.join(", ")}] != expected [${expectedApprovedIds.join(", ")}].`
    );
  }
  const excludedIds = pkg.excluded_works.map((w) => w.work_id).sort();
  const expectedExcludedIds = [...B02_SLICE2_EXCLUDED_WORK_IDS].sort();
  if (JSON.stringify(excludedIds) !== JSON.stringify(expectedExcludedIds)) {
    throw new Error(
      `B02_DELTA_EXCLUSION_DRIFT_500: Excluded work IDs [${excludedIds.join(", ")}] != expected [${expectedExcludedIds.join(", ")}].`
    );
  }

  const passageMetaById = new Map<
    string,
    { instrument: DeltaApprovedInstrumentEntry; entry: DeltaPassageEntry }
  >();
  const instrumentByWorkId = new Map<string, DeltaApprovedInstrumentEntry>();

  for (const inst of pkg.approved_instruments) {
    instrumentByWorkId.set(inst.work_id, inst);
    for (const p of inst.passages) {
      const actualHash = sha256Bytes(p.exact_text);
      if (actualHash !== p.exact_text_sha256) {
        throw new Error(
          `B02_DELTA_PASSAGE_HASH_MISMATCH_500: Passage '${p.passage_id}' SHA-256 ${actualHash} != recorded ${p.exact_text_sha256}.`
        );
      }
      passageMetaById.set(p.passage_id, { instrument: inst, entry: p });
    }
  }

  const loaded: LoadedB02DeltaPackage = {
    dir,
    pkg,
    manifest,
    manifestSha256,
    packageSha256,
    passageMetaById,
    instrumentByWorkId,
    excludedWorkIdSet: new Set(excludedIds),
  };
  loadedDeltaCache.set(cacheKey, loaded);
  return loaded;
}

export function clearB02DeltaPackageCacheForTesting(): void {
  loadedDeltaCache.clear();
}

export function isDeltaOverlayApplicableToState(
  baseState: CanonicalPersistedState,
  loaded: LoadedB02DeltaPackage
): boolean {
  const baseRel = baseState.releases[loaded.pkg.base_release_id];
  if (!baseRel) return false;
  return baseRel.manifest_hash === loaded.pkg.base_manifest_hash;
}

/**
 * Applies the verified versioned Slice 2 delta package as a pure READ-ONLY in-memory overlay over
 * frozen `rel.B01.rc8` state. Never mutates `baseState` or writes to `data/knowledge-store-b01-rc2-staging/`.
 */
export function buildOverlaidCanonicalState(
  baseState: CanonicalPersistedState,
  loaded: LoadedB02DeltaPackage
): {
  state: CanonicalPersistedState;
  info: B02DeltaOverlayRuntimeInfo;
} {
  const artifacts: CanonicalPersistedState["artifacts"] = { ...baseState.artifacts };
  const versions: CanonicalPersistedState["versions"] = { ...baseState.versions };
  const extractions: CanonicalPersistedState["extractions"] = { ...baseState.extractions };
  const passages: CanonicalPersistedState["passages"] = { ...baseState.passages };
  const works: CanonicalPersistedState["works"] = { ...baseState.works };

  const approvedVersionIds: string[] = [];
  const deltaPassageIds: string[] = [];
  const supersededV1VersionIds: string[] = [];

  for (const inst of loaded.pkg.approved_instruments) {
    approvedVersionIds.push(inst.version_id);
    for (const supVerId of inst.supersedes_version_ids) {
      if (!supersededV1VersionIds.includes(supVerId)) {
        supersededV1VersionIds.push(supVerId);
      }
    }

    // Preserve work_id and official identifiers while ensuring clean canonical title
    const existingWork = works[inst.work_id];
    if (existingWork) {
      works[inst.work_id] = {
        ...existingWork,
        title_th: inst.instrument_name_th,
        title_en: inst.instrument_name_en,
        aliases: Array.from(
          new Set([
            ...(existingWork.aliases || []),
            existingWork.title_th,
            inst.instrument_name_th,
            inst.instrument_name_en,
          ])
        ),
      };
    }

    const artifact: Artifact = {
      artifact_id: inst.artifact_id,
      actual_bytes_sha256: inst.official_file_sha256,
      size: inst.official_file_bytes,
      MIME: "text/html",
      immutable_uri: `artifact://b02-slice2-v1/sha256/${inst.official_file_sha256}`,
      fetched_at: loaded.pkg.generated_at_utc,
      origin_uri: inst.official_url,
      authenticity_status: "official_html_snapshot",
      access_scope: "scope.platform.public",
      rights_status: "approved_public",
      is_derivative: inst.is_consolidated_derived,
    };
    artifacts[artifact.artifact_id] = artifact;

    const fullCleanedText = inst.passages.map((p) => p.exact_text).join("\n\n");
    const extraction: Extraction = {
      extraction_id: inst.extraction_id,
      artifact_id: inst.artifact_id,
      work_id: inst.work_id,
      version_id: inst.version_id,
      extractor_version: "b02-slice2-html-reextractor-v1",
      model_version: "deterministic-dom-content-frame",
      configuration_version: loaded.pkg.delta_package_id,
      raw_text_uri: `delta://${loaded.pkg.delta_package_id}/${inst.work_id}/${inst.version_id}`,
      raw_text: fullCleanedText,
      normalized_text: thaiDigitsToArabic(fullCleanedText),
      normalization_log: [
        `source_classification=${inst.source_classification}`,
        `gazette_scan_verified=${inst.gazette_scan_verified}`,
        `decision_ref=${loaded.pkg.decision_ref}`,
      ],
      quality_status: "VALIDATED",
      accepted_revision: 1,
      created_at: loaded.pkg.generated_at_utc,
    };
    extractions[extraction.extraction_id] = extraction;

    const amendmentLedger =
      inst.clause_applicability_scopes?.map((scope) => ({
        subprovision_label: scope.clause_label,
        amending_instrument_title_th: scope.amending_instrument,
        amending_work_id: scope.amending_instrument.includes("181")
          ? "subreg.th.rd.dg_vat.181"
          : null,
        amending_source_uri: scope.amending_instrument.includes("181")
          ? "https://www.rd.go.th/44671.html"
          : null,
        royal_gazette_ref:
          scope.amending_instrument.includes("181")
            ? "ราชกิจจานุเบกษา 11 พฤษภาคม พ.ศ. 2554 (dgvat181.pdf)"
            : null,
        gazette_publication_date: scope.amending_instrument.includes("181") ? "2011-05-11" : null,
        enactment_effective_date: scope.effective_from,
        applicability_basis: "TRANSACTION_OR_EVENT_DATE" as const,
        applicability_from_date: scope.effective_from,
        applicability_from_tax_year_be: null,
        applicability_rule_th: scope.note,
        saving_clause_th: null,
        pre_amendment_verified_version_id: null,
        pre_amendment_source_uri: null,
        clause_excerpt_th: null,
        topic_keywords: [],
      })) || undefined;

    const version: LegalVersion = {
      version_id: inst.version_id,
      work_id: inst.work_id,
      version_label: `${inst.version_id} (${inst.source_classification})`,
      legal_applicability: [
        {
          valid_from: inst.dates.effective_from,
          valid_to: inst.dates.effective_to,
          conditions: [
            `source_classification:${inst.source_classification}`,
            `gazette_scan_verified:${inst.gazette_scan_verified}`,
            inst.dates.commencement_clause_summary,
            ...(inst.gazette_wording_comparison
              ? [
                  `gazette_pdf_url:${inst.gazette_wording_comparison.gazette_pdf_url}`,
                  `gazette_clause2_diff:${inst.gazette_wording_comparison.wording_difference_note}`,
                ]
              : []),
          ],
          date_status:
            inst.dates.signed_date && inst.dates.effective_from < inst.dates.signed_date
              ? "retroactive_evidenced"
              : "verified",
          applicability_basis: "TRANSACTION_OR_EVENT_DATE",
          enactment_effective_date: inst.dates.effective_from,
          is_temporary_rule: false,
        },
      ],
      enactment_date: inst.dates.signed_date,
      publication_date: inst.dates.gazette_publication_date,
      commencement_date: inst.dates.effective_from,
      royal_gazette_ref: inst.dates.royal_gazette_ref ?? null,
      supersedes_version_ids: [...inst.supersedes_version_ids],
      decision_date: inst.dates.signed_date,
      raw_date_text: inst.dates.raw_date_text,
      temporal_evidence_ids: inst.passages.map((p) => p.passage_id),
      known_from: loaded.pkg.generated_at_utc,
      known_to: null,
      is_consolidated_derived: inst.is_consolidated_derived,
      draft_or_enacted_status: inst.draft_or_enacted_status,
      ...(amendmentLedger ? { amendment_ledger: amendmentLedger } : {}),
      access_scope: "scope.platform.public",
    };
    versions[version.version_id] = version;

    const sortedPassages = [...inst.passages].sort((a, b) => a.chunk_index - b.chunk_index);
    for (let i = 0; i < sortedPassages.length; i++) {
      const entry = sortedPassages[i];
      const prevId = i > 0 ? sortedPassages[i - 1].passage_id : null;
      const nextId = i + 1 < sortedPassages.length ? sortedPassages[i + 1].passage_id : null;

      const passage: Passage = {
        passage_id: entry.passage_id,
        work_id: inst.work_id,
        version_id: inst.version_id,
        extraction_id: inst.extraction_id,
        release_id: loaded.pkg.base_release_id,
        exact_text: entry.exact_text,
        contextualized_header: entry.contextualized_header,
        real_locator: {
          kind: "html_structural",
          artifact_id: inst.artifact_id,
          origin_uri: inst.official_url,
          structural_selector: `${inst.work_id}:${entry.clause_key}`,
          line_start: entry.chunk_index,
          line_end: entry.chunk_index,
        },
        structural_path: [...entry.structural_path],
        parent_id: null,
        adjacent_ids: {
          previous_id: prevId,
          next_id: nextId,
        },
        language: "th",
        statement_role: entry.statement_role,
        token_count: Math.max(1, Math.ceil(entry.exact_text.length / 4)),
        critical_tokens_flagged: [],
        contains_untrusted_instruction_like_text: false,
        access_scope: "scope.platform.public",
      };
      passages[passage.passage_id] = passage;
      deltaPassageIds.push(passage.passage_id);
    }
  }

  const supersededV1VersionSet = new Set(supersededV1VersionIds);
  const supersededV1PassageIds = Object.values(baseState.passages)
    .filter((p) => supersededV1VersionSet.has(p.version_id))
    .map((p) => p.passage_id)
    .sort();

  const overlaidState: CanonicalPersistedState = {
    ...baseState,
    works,
    artifacts,
    versions,
    extractions,
    passages,
    // Keep assertions 100% unchanged from frozen RC8 — 0 proposed relationships activated!
    assertions: baseState.assertions,
  };

  const info: B02DeltaOverlayRuntimeInfo = {
    delta_package_id: loaded.pkg.delta_package_id,
    delta_dir: loaded.dir,
    delta_manifest_sha256: loaded.manifestSha256,
    delta_package_sha256: loaded.packageSha256,
    base_release_id: loaded.pkg.base_release_id,
    base_manifest_hash: loaded.pkg.base_manifest_hash,
    graph_mode: loaded.pkg.graph_mode,
    live_graph_cutover_enabled: false,
    approved_work_ids: loaded.pkg.approved_instruments.map((i) => i.work_id),
    approved_version_ids: approvedVersionIds,
    excluded_work_ids: loaded.pkg.excluded_works.map((w) => w.work_id),
    activated_graph_relationships: [],
    delta_passage_count: deltaPassageIds.length,
    delta_passage_ids: deltaPassageIds,
    superseded_v1_version_ids: supersededV1VersionIds,
    superseded_v1_passage_ids: supersededV1PassageIds,
    decision_ref: loaded.pkg.decision_ref,
  };

  return { state: overlaidState, info };
}

export interface Slice2ClauseTemporalEligibility {
  eligible: boolean;
  reason_code:
    | "ELIGIBLE"
    | "EXCLUDED_AUDIT_ONLY_WORK"
    | "PRE_2011_DG_VAT_105_CLAUSE_2_1_EXCLUDED"
    | "PRE_2002_DG_VAT_105_NO122_CLAUSE_EXCLUDED"
    | "BEFORE_INSTRUMENT_EFFECTIVE_DATE";
  detail: string;
}

/**
 * Per-passage / per-clause temporal & exclusion guard for Batch 2 Slice 2 instruments:
 * - Hard-excludes `subreg.th.rc.royal_decree.646` unconditionally.
 * - Enforces `subreg.th.rd.dg_vat.105` Clause 2(1) effective `>= 2011-03-29` (explicitly excluding
 *   pre-2011 historical dates — NEVER backfill pre-2011 Clause 2(1) from consolidated text!).
 * - Enforces `subreg.th.rd.dg_vat.105` Clauses 2(4) & 4 effective `>= 2002-01-01` (No. 122).
 * - Enforces `subreg.th.rd.dg_vat.181` effective `>= 2011-03-29`.
 * - Enforces `subreg.th.rc.royal_decree.342` effective `>= 1999-01-01`.
 * - Enforces `subreg.th.rd.dg_vat.28` effective `>= 1992-01-01`.
 */
export function evaluateSlice2ClauseTemporalEligibility(input: {
  work_id: string;
  passage_id: string;
  applicable_date_iso?: string | null;
}): Slice2ClauseTemporalEligibility {
  const { work_id, passage_id, applicable_date_iso } = input;

  if (B02_SLICE2_EXCLUDED_WORK_IDS.includes(work_id)) {
    return {
      eligible: false,
      reason_code: "EXCLUDED_AUDIT_ONLY_WORK",
      detail: `Work '${work_id}' is strictly AUDIT_ONLY_HOLD and excluded from runtime retrieval, citations, and active packaged graph.`,
    };
  }

  const dateIso =
    applicable_date_iso && /^\d{4}-\d{2}-\d{2}$/.test(applicable_date_iso)
      ? applicable_date_iso
      : null;
  if (!dateIso) {
    return {
      eligible: true,
      reason_code: "ELIGIBLE",
      detail: "No applicable date specified; passage admitted for general/current lookup.",
    };
  }

  if (work_id === "subreg.th.rd.dg_vat.105") {
    if (
      passage_id === DG_VAT_105_CLAUSE_2_1_PASSAGE_ID &&
      dateIso < DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM
    ) {
      return {
        eligible: false,
        reason_code: "PRE_2011_DG_VAT_105_CLAUSE_2_1_EXCLUDED",
        detail: `DG VAT No. 105 Clause 2(1) in official RD consolidated text reflects DG VAT No. 181 (effective >= ${DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM}); pre-2011 date '${dateIso}' is excluded and MUST NOT be backfilled from consolidated text.`,
      };
    }
    if (
      (passage_id === "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_item_4" ||
        passage_id === "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_4") &&
      dateIso < DG_VAT_105_NO122_EFFECTIVE_FROM
    ) {
      return {
        eligible: false,
        reason_code: "PRE_2002_DG_VAT_105_NO122_CLAUSE_EXCLUDED",
        detail: `DG VAT No. 105 Clauses 2(4)/4 reflect DG VAT No. 122 (effective >= ${DG_VAT_105_NO122_EFFECTIVE_FROM}); date '${dateIso}' is prior to amendment effective date.`,
      };
    }
    if (dateIso < "2000-08-01") {
      return {
        eligible: false,
        reason_code: "BEFORE_INSTRUMENT_EFFECTIVE_DATE",
        detail: `DG VAT No. 105 original effective date is 2000-08-01; date '${dateIso}' precedes commencement.`,
      };
    }
  }

  if (work_id === "subreg.th.rd.dg_vat.181" && dateIso < "2011-03-29") {
    return {
      eligible: false,
      reason_code: "BEFORE_INSTRUMENT_EFFECTIVE_DATE",
      detail: `DG VAT No. 181 legal-approved effective date is 2011-03-29; date '${dateIso}' precedes commencement.`,
    };
  }

  if (work_id === "subreg.th.rc.royal_decree.342" && dateIso < "1999-01-01") {
    return {
      eligible: false,
      reason_code: "BEFORE_INSTRUMENT_EFFECTIVE_DATE",
      detail: `Royal Decree (No. 342) B.E. 2541 effective date is 1999-01-01 under §2 next-day rule; date '${dateIso}' precedes commencement.`,
    };
  }

  if (work_id === "subreg.th.rd.dg_vat.28" && dateIso < "1992-01-01") {
    return {
      eligible: false,
      reason_code: "BEFORE_INSTRUMENT_EFFECTIVE_DATE",
      detail: `DG VAT No. 28 effective date is 1992-01-01; date '${dateIso}' precedes commencement.`,
    };
  }

  return {
    eligible: true,
    reason_code: "ELIGIBLE",
    detail: `Passage '${passage_id}' is temporally eligible on '${dateIso}'.`,
  };
}

/**
 * Builds the canonical abstention notice when a query asks for DG VAT 105 Clause 2(1)
 * (cross-border / partly-used-abroad service under RC §80/1(2)) on a pre-2011 date (< 2011-03-29).
 * Refuses to backfill pre-2011 wording from the consolidated RD webpage (`https://www.rd.go.th/3288.html`).
 */
export function buildPre2011DgVat105Clause21AbstentionMessageTh(params: {
  applicableDateIso: string;
  releaseId: string;
}): string {
  return (
    `**ไม่สามารถยืนยันถ้อยคำเดิมของข้อ 2 (1) แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) สำหรับวันที่ ${params.applicableDateIso} ได้จากแหล่งข้อมูลที่ผ่านการรับรอง**:\n\n` +
    `- ประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) ในคลังข้อมูลรุ่นนี้ (${params.releaseId} + ชุดส่วนต่าง ${B02_SLICE2_DELTA_PACKAGE_ID}) เป็นฉบับประมวลแก้ไขเพิ่มเติมของกรมสรรพากร (\`official_rd_consolidated_text\`) ซึ่งข้อความ **ข้อ 2 (1)** ฉบับปัจจุบันเป็นข้อความที่ถูกแก้ไขเพิ่มเติมโดย **ประกาศอธิบดีฯ (ฉบับที่ 181)** โดยมีผลใช้บังคับตั้งแต่ **วันที่ 29 มีนาคม พ.ศ. 2554 (2011-03-29)** เป็นต้นไป\n` +
    `- วันที่เกิดความรับผิดทางภาษีที่พิจารณา (**${params.applicableDateIso}**) อยู่ก่อนวันที่ 29 มีนาคม พ.ศ. 2554 และในคลังข้อมูลยังไม่มีต้นฉบับข้อความข้อ 2 (1) เดิม (ฉบับก่อนประกาศอธิบดีฯ ฉบับที่ 181)\n` +
    `- ระบบจึงระงับการตอบยืนยันหลักเกณฑ์ข้อ 2 (1) สำหรับช่วงเวลาดังกล่าว โดย **ไม่นำถ้อยคำจากฉบับประมวลหลังปี พ.ศ. 2554 มาย้อนเติมหรืออนุมานแทนข้อความเดิมก่อนการแก้ไข** กรุณาตรวจสอบต้นฉบับประกาศอธิบดีฯ (ฉบับที่ 105) ลงวันที่ 12 กรกฎาคม พ.ศ. 2543 และประกาศอธิบดีฯ (ฉบับที่ 122) ลงวันที่ 15 มกราคม พ.ศ. 2545 ที่ใช้บังคับ ณ วันที่ ${params.applicableDateIso} โดยตรง`
  );
}

/**
 * Checks whether a passage ID belongs to the active Slice 2 delta package.
 */
export function isSlice2DeltaPassageId(passageId: string): boolean {
  return passageId.startsWith("psg.b02.ext1.");
}
