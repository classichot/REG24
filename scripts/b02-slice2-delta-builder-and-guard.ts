/**
 * REG24 Batch 2 Slice 2 — Versioned Delta Package Builder & STOP-ON-DRIFT Guard
 *
 * Modes:
 *   (default)       Materialize `data/knowledge-delta-b02-slice2-v1/{delta-package.json,manifest.json}`
 *                   from Track 1's `approved_delta_slice2_v1.json`, run all STOP-ON-DRIFT & immutability
 *                   guards, and emit `preview_build/delta_diff_and_immutability_receipt.json`.
 *   --verify-only   Run STOP-ON-DRIFT & immutability verification without rewriting delta files.
 *
 * Aborts immediately (exit code 1) if:
 *   - `data/knowledge-store-b01-rc2-staging/` has ANY git diff or changed SHA-256
 *   - ANY of the 5 cleared Slice 1 sources or 17 passages differs by 1 bit
 *   - ANY work outside the 4 Legal-approved instruments + RD 646 exclusion is touched
 *   - ANY proposed graph relationship (`MADE_UNDER`, `AMENDS`, `SUPERSEDES`, etc.) is activated
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { DurableKnowledgeStore } from "../src/core/knowledge/store";
import { verifyPinnedReleaseCorpusIntegrity } from "../src/core/knowledge/claim-traceability-engine";
import {
  B02_SLICE2_APPROVED_WORK_IDS,
  B02_SLICE2_BASE_MANIFEST_HASH,
  B02_SLICE2_BASE_RELEASE_ID,
  B02_SLICE2_DELTA_PACKAGE_ID,
  B02_SLICE2_EXCLUDED_WORK_IDS,
  clearB02DeltaPackageCacheForTesting,
  loadVerifiedB02DeltaPackage,
  type B02Slice2DeltaManifest,
  type B02Slice2DeltaPackage,
  type DeltaApprovedInstrumentEntry,
  type DeltaPassageEntry,
} from "../src/core/knowledge/b02-slice2-delta-overlay";
import type { StatementRole } from "../src/core/knowledge/contracts";

const REPO_ROOT = path.resolve(process.cwd());
const STAGING_DIR = path.join(REPO_ROOT, "data", "knowledge-store-b01-rc2-staging");
const DELTA_DIR = path.join(REPO_ROOT, "data", "knowledge-delta-b02-slice2-v1");
const DEFAULT_APPROVED_DELTA_PATH =
  "C:/Users/I7/.gemini/antigravity/brain/ade02dfd-8b7a-4fcf-a521-8f458561a22a/b02_slice2_preview_handoff/approved_delta_slice2_v1.json";
const DEFAULT_RECEIPT_PATH =
  "C:/Users/I7/.gemini/antigravity/brain/ade02dfd-8b7a-4fcf-a521-8f458561a22a/b02_slice2_preview_handoff/preview_build/delta_diff_and_immutability_receipt.json";

const EXPECTED_FROZEN_RC8_CORPUS_FP =
  "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2";

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function mapSourceRoleToCanonical(rawRole: string): StatementRole {
  if (rawRole === "official_reasoning") return "official_reasoning";
  if (rawRole === "official_conclusion") return "official_conclusion";
  if (rawRole === "condition_clause") return "condition_clause";
  if (rawRole === "exception_clause") return "exception_clause";
  return "statutory_text";
}

function verifyFrozenGitUntouched(): { clean: boolean; diff_output: string } {
  const out = execSync("git status --porcelain data/knowledge-store-b01-rc2-staging", {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  return { clean: out.length === 0, diff_output: out };
}

function buildDeltaPackageFromApprovedInput(
  approvedPath: string,
  approvedSha256: string,
  approved: Record<string, any>
): B02Slice2DeltaPackage {
  if (approved.delta_package_id !== B02_SLICE2_DELTA_PACKAGE_ID) {
    throw new Error(
      `STOP_ON_DRIFT: Unexpected delta_package_id '${approved.delta_package_id}' (expected '${B02_SLICE2_DELTA_PACKAGE_ID}')`
    );
  }
  if (!Array.isArray(approved.activated_graph_relationships) || approved.activated_graph_relationships.length !== 0) {
    throw new Error("STOP_ON_DRIFT: activated_graph_relationships MUST be empty []!");
  }

  const slice1Map: Record<string, string> = {};
  for (const item of approved.slice1_immutability_baseline.cleared_passage_checksums) {
    slice1Map[item.passage_id] = item.sha256;
  }
  if (Object.keys(slice1Map).length !== 17) {
    throw new Error(`STOP_ON_DRIFT: Expected 17 Slice 1 passage checksums, got ${Object.keys(slice1Map).length}`);
  }

  const approvedInstruments: DeltaApprovedInstrumentEntry[] = approved.approved_slice2_source_versions.map(
    (src: Record<string, any>): DeltaApprovedInstrumentEntry => {
      const workId: string = src.work_id;
      const versionId: string = src.approved_version_id;
      const dates = src.dates || {};
      const isConsolidated = src.source_classification === "official_rd_consolidated_text";
      const gazettePubIso =
        dates.gazette_publication_date_iso && dates.gazette_publication_date_iso !== "UNVERIFIED"
          ? String(dates.gazette_publication_date_iso)
          : null;
      const gazettePubStatus =
        dates.gazette_publication_source === "official_rd_gazette_pdf_dgvat181"
          ? "verified_gazette_pdf"
          : dates.gazette_publication_source === "rd_html_citation_only"
            ? "rd_html_citation_unverified_scan"
            : "unverified";

      const clauseScopes: DeltaApprovedInstrumentEntry["clause_applicability_scopes"] =
        Array.isArray(src.clause_effective_scopes?.amendments)
          ? src.clause_effective_scopes.amendments.map((am: Record<string, any>) => ({
              clause_label: (am.scoped_clauses || []).join(", "),
              passage_ids: [...(am.scoped_passage_ids || [])],
              effective_from: String(am.effective_from_iso),
              effective_to: null,
              amending_instrument: String(am.amending_instrument_th),
              pre_amendment_wording_excluded: Boolean(am.do_not_backfill_from_consolidated_page),
              note: `Amended by ${am.amending_instrument_th} effective >= ${am.effective_from_iso}; pre-amendment interval ${am.pre_amendment_excluded_interval_iso} excluded (DO NOT backfill from consolidated page).`,
            }))
          : undefined;

      const gazetteRef = src.gazette_pdf_reference || null;
      const gazetteWordingComparison: DeltaApprovedInstrumentEntry["gazette_wording_comparison"] =
        gazetteRef
          ? {
              gazette_pdf_url: String(gazetteRef.official_url),
              gazette_pdf_sha256: String(gazetteRef.official_file_sha256),
              gazette_publication_date: String(gazetteRef.gazette_publication_date_iso),
              html_clause_2_verbatim: String(gazetteRef.html_clause2_verbatim_th),
              gazette_clause_2_verbatim: String(gazetteRef.gazette_clause2_verbatim_th),
              wording_difference_note: `HTML (${src.official_url}) prints "${gazetteRef.html_clause2_verbatim_th}" whereas Royal Gazette PDF (${gazetteRef.official_url}, published ${gazetteRef.gazette_publication_date_iso}, ${gazetteRef.gazette_citation_th}) prints "${gazetteRef.gazette_clause2_verbatim_th}". Legal-approved effective date is ${dates.legal_effective_date_iso}; HTML is official_rd_webpage_transcription and NOT a verbatim Gazette copy.`,
              html_is_verbatim_gazette_copy: false,
            }
          : null;

      const passages: DeltaPassageEntry[] = (src.passages || []).map(
        (p: Record<string, any>): DeltaPassageEntry => {
          const pid = String(p.proposed_passage_id || p.passage_id);
          const rawRole = String(p.statement_role || "statutory_text");
          const canonicalRole = mapSourceRoleToCanonical(rawRole);
          const clauseScope = p.clause_effective_scope || null;
          return {
            passage_id: pid,
            clause_key: String(p.clause_key),
            chunk_index: Number(p.chunk_index),
            statement_role: canonicalRole,
            raw_source_role: rawRole,
            structural_path: [...(p.structural_path || [])],
            contextualized_header: String(p.contextualized_header),
            exact_text: String(p.exact_text),
            exact_text_utf8_bytes: Number(p.exact_text_utf8_bytes),
            exact_text_sha256: String(p.exact_text_sha256),
            effective_from: clauseScope?.effective_from_iso ?? dates.applicability_valid_from_iso ?? null,
            effective_to: dates.applicability_valid_to_iso ?? null,
            pre_amendment_wording_excluded: Boolean(
              clauseScope?.do_not_backfill_from_consolidated_page
            ),
            retrieval_context_annotations: p.retrieval_context
              ? {
                  parent_provision_ref: p.retrieval_context.parent_provision_ref,
                  governing_lead_in: p.retrieval_context.governing_lead_in ?? null,
                  conditions_and_exceptions: Array.isArray(p.retrieval_context.conditions_and_exceptions)
                    ? [...p.retrieval_context.conditions_and_exceptions]
                    : [],
                  linked_amendment_notes: Array.isArray(p.retrieval_context.linked_amendment_notes)
                    ? [...p.retrieval_context.linked_amendment_notes]
                    : [],
                }
              : undefined,
          };
        }
      );

      return {
        work_id: workId,
        instrument_name_th: String(src.instrument_name_th),
        instrument_name_en: String(src.instrument_name_en),
        source_classification: src.source_classification,
        gazette_scan_verified: Boolean(src.gazette_scan_verified),
        is_consolidated_derived: isConsolidated,
        draft_or_enacted_status: isConsolidated ? "CONSOLIDATED_DERIVED" : "ENACTED_ORIGINAL",
        version_id: versionId,
        supersedes_version_ids: [String(src.replaces_in_preview_overlay_only)],
        extraction_id: `ext.b02.slice2.${workId.replace(/[^a-z0-9]+/gi, "_")}.v2_ext1`,
        artifact_id: `art.b02.slice2.${workId.replace(/[^a-z0-9]+/gi, "_")}.html`,
        official_url: String(src.official_url),
        secondary_official_urls: gazetteRef ? [String(gazetteRef.official_url)] : undefined,
        official_file_sha256: String(src.official_file_sha256),
        official_file_bytes: Number(src.official_file_bytes),
        cleaned_extracted_text_sha256: String(src.cleaned_extracted_text_sha256),
        cleaned_extracted_text_bytes: Number(src.cleaned_extracted_text_bytes),
        dates: {
          signed_date: dates.signed_or_given_date_iso ? String(dates.signed_or_given_date_iso) : null,
          gazette_publication_date: gazettePubIso,
          gazette_publication_status: gazettePubStatus,
          effective_from: String(dates.legal_effective_date_iso),
          effective_to: dates.applicability_valid_to_iso ?? null,
          commencement_clause_summary: String(dates.commencement_source || dates.commencement_clause_verbatim_th || ""),
          raw_date_text: [
            dates.signed_or_given_date_th,
            dates.legal_effective_date_th ? `ใช้บังคับ ${dates.legal_effective_date_th}` : null,
            gazettePubIso ? `ราชกิจจาฯ ${dates.gazette_publication_date_th}` : null,
          ]
            .filter(Boolean)
            .join(" | "),
          royal_gazette_ref: gazetteRef?.gazette_citation_th ?? (gazettePubIso ? dates.gazette_publication_date_th : null),
        },
        ...(clauseScopes ? { clause_applicability_scopes: clauseScopes } : {}),
        gazette_wording_comparison: gazetteWordingComparison,
        passages,
      };
    }
  );

  return {
    schema_version: "reg24.b02.slice2.delta_package.v1",
    delta_package_id: B02_SLICE2_DELTA_PACKAGE_ID,
    base_release_id: B02_SLICE2_BASE_RELEASE_ID,
    base_manifest_hash: B02_SLICE2_BASE_MANIFEST_HASH,
    decision_ref: String(approved.decision_reference),
    source_approved_delta_path: path.basename(approvedPath),
    source_approved_delta_sha256: approvedSha256,
    generated_at_utc: String(approved.generated_at_utc),
    graph_mode: "rc8_packaged_graph_with_b02_slice2_delta_overlay",
    live_graph_cutover_enabled: false,
    activated_graph_relationships: [],
    excluded_works: [
      {
        work_id: "subreg.th.rc.royal_decree.646",
        status: "AUDIT_ONLY_HOLD",
        releasable: false,
        excluded_from: ["runtime_retrieval_pool", "citation_candidates", "active_packaged_graph"],
        reason:
          "Consolidated RD PDF + unverified 2017–2018 historical applicability interval; strictly AUDIT_ONLY_HOLD per Legal decision.",
        hosted_negative_receipt_ref: "ans.trc.658062ffcc751c.r1",
      },
    ],
    excluded_historical_clauses: [
      {
        work_id: "subreg.th.rd.dg_vat.105",
        clause_label: "ข้อ 2(1)",
        passage_ids: ["psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_chapeau_and_item_1"],
        excluded_before_iso: "2011-03-29",
        reason:
          "Consolidated rd_3288.html displays only post-DG-VAT-181 Clause 2(1) effective >= 2011-03-29; pre-2011 Clause 2(1) wording MUST NOT be backfilled from consolidated text.",
      },
      {
        work_id: "subreg.th.rd.dg_vat.105",
        clause_label: "ข้อ 2(4) และ ข้อ 4",
        passage_ids: [
          "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_item_4",
          "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_4",
        ],
        excluded_before_iso: "2002-01-01",
        reason:
          "DG VAT No. 122 amendments to Clauses 2(4) & 4 are effective >= 2002-01-01 only.",
      },
    ],
    slice1_immutability_anchor: {
      allowlist_id: String(approved.slice1_immutability_baseline.allowlist_id),
      source_count: Number(approved.slice1_immutability_baseline.source_versions_count),
      passage_count: Number(approved.slice1_immutability_baseline.passages_count),
      passage_sha256_by_id: slice1Map,
    },
    approved_instruments: approvedInstruments,
  };
}

function main() {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const approvedPath = process.env.APPROVED_DELTA_PATH || DEFAULT_APPROVED_DELTA_PATH;

  // 1. STOP-ON-DRIFT: Verify frozen Batch 1 store git cleanliness
  const gitCheck = verifyFrozenGitUntouched();
  if (!gitCheck.clean) {
    throw new Error(
      `STOP_ON_DRIFT: Frozen Batch 1 store has uncommitted modifications:\n${gitCheck.diff_output}`
    );
  }
  const canonicalGzPath = path.join(STAGING_DIR, "canonical-state.json.gz");
  const frozenCanonicalGzSha256 = sha256(fs.readFileSync(canonicalGzPath));

  // 2. Verify frozen base store WITHOUT delta overlay
  const baseStore = new DurableKnowledgeStore(STAGING_DIR, { deltaPackageId: null });
  const baseIntegrity = verifyPinnedReleaseCorpusIntegrity(baseStore, B02_SLICE2_BASE_RELEASE_ID, {
    enforceFailClosed: true,
  });
  if (baseIntegrity.eligible_corpus_fingerprint_sha256 !== EXPECTED_FROZEN_RC8_CORPUS_FP) {
    throw new Error(
      `STOP_ON_DRIFT: Frozen RC8 corpus fingerprint mismatch: ${baseIntegrity.eligible_corpus_fingerprint_sha256}`
    );
  }
  const basePassages = baseStore.getPassagesForRelease(B02_SLICE2_BASE_RELEASE_ID);
  const baseAssertions = baseStore.getAcceptedAssertionsForRelease(B02_SLICE2_BASE_RELEASE_ID);
  const baseState = baseStore.getState();

  // 3. Read approved Track 1 delta & materialize versioned delta package (unless --verify-only)
  const approvedRaw = fs.readFileSync(approvedPath);
  const approvedSha256 = sha256(approvedRaw);
  const approvedJson = JSON.parse(approvedRaw.toString("utf8"));

  if (!verifyOnly) {
    const deltaPkg = buildDeltaPackageFromApprovedInput(approvedPath, approvedSha256, approvedJson);
    const pkgJsonStr = JSON.stringify(deltaPkg, null, 2) + "\n";
    const pkgSha256 = sha256(pkgJsonStr);
    const pkgBytes = Buffer.byteLength(pkgJsonStr, "utf8");

    const instrumentChecksums: B02Slice2DeltaManifest["instrument_checksums"] = {};
    let totalDeltaPassages = 0;
    for (const inst of deltaPkg.approved_instruments) {
      instrumentChecksums[inst.work_id] = {
        version_id: inst.version_id,
        official_url: inst.official_url,
        official_file_sha256: inst.official_file_sha256,
        cleaned_extracted_text_sha256: inst.cleaned_extracted_text_sha256,
        passage_count: inst.passages.length,
      };
      totalDeltaPassages += inst.passages.length;
    }

    const slice1AnchorSha256 = sha256(
      Object.entries(deltaPkg.slice1_immutability_anchor.passage_sha256_by_id)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([pid, h]) => `${pid}:${h}`)
        .join("\n")
    );

    const manifest: B02Slice2DeltaManifest = {
      schema_version: "reg24.b02.slice2.delta_manifest.v1",
      delta_package_id: B02_SLICE2_DELTA_PACKAGE_ID,
      base_release_id: B02_SLICE2_BASE_RELEASE_ID,
      base_manifest_hash: B02_SLICE2_BASE_MANIFEST_HASH,
      frozen_rc8_canonical_state_gz_sha256: frozenCanonicalGzSha256,
      delta_package_file: "delta-package.json",
      delta_package_sha256: pkgSha256,
      delta_package_bytes: pkgBytes,
      source_approved_delta_sha256: approvedSha256,
      approved_work_ids: deltaPkg.approved_instruments.map((i) => i.work_id),
      excluded_work_ids: deltaPkg.excluded_works.map((w) => w.work_id),
      activated_graph_relationships_count: 0,
      total_delta_passages: totalDeltaPassages,
      instrument_checksums: instrumentChecksums,
      slice1_anchor_sha256: slice1AnchorSha256,
      generated_at_utc: deltaPkg.generated_at_utc,
    };

    fs.mkdirSync(DELTA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DELTA_DIR, "delta-package.json"), pkgJsonStr, "utf8");
    fs.writeFileSync(
      path.join(DELTA_DIR, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8"
    );
  }

  // 4. Reload through runtime loader + STOP-ON-DRIFT boundary diff!
  clearB02DeltaPackageCacheForTesting();
  const loadedDelta = loadVerifiedB02DeltaPackage(B02_SLICE2_DELTA_PACKAGE_ID, DELTA_DIR);
  const overlaidStore = new DurableKnowledgeStore(STAGING_DIR, {
    deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
    customDeltaDir: DELTA_DIR,
  });
  const overlaidIntegrity = verifyPinnedReleaseCorpusIntegrity(
    overlaidStore,
    B02_SLICE2_BASE_RELEASE_ID,
    { enforceFailClosed: true }
  );
  const overlaidPassages = overlaidStore.getPassagesForRelease(B02_SLICE2_BASE_RELEASE_ID);
  const overlaidAssertions = overlaidStore.getAcceptedAssertionsForRelease(B02_SLICE2_BASE_RELEASE_ID);
  const overlaidState = overlaidStore.getState();

  // 4a. Verify Slice 1 5 sources / 17 passages bit-for-bit unchanged in BOTH base & overlaid store
  const slice1Anchor = loadedDelta.pkg.slice1_immutability_anchor.passage_sha256_by_id;
  const slice1Verified: Array<{ passage_id: string; sha256: string; base_match: boolean; overlaid_match: boolean }> = [];
  for (const [pid, expectedHash] of Object.entries(slice1Anchor)) {
    const bp = baseState.passages[pid];
    const op = overlaidState.passages[pid];
    const baseMatch = Boolean(bp && sha256(bp.exact_text) === expectedHash);
    const overlaidMatch = Boolean(op && sha256(op.exact_text) === expectedHash);
    if (!baseMatch || !overlaidMatch) {
      throw new Error(`STOP_ON_DRIFT: Slice 1 passage '${pid}' mutated or missing!`);
    }
    slice1Verified.push({ passage_id: pid, sha256: expectedHash, base_match: baseMatch, overlaid_match: overlaidMatch });
  }

  // 4b. Compute EXACT passage diff between base `rel.B01.rc8` and overlaid `rel.B01.rc8 + b02.slice2.v1`
  const baseById = new Map(basePassages.map((p) => [p.passage_id, p]));
  const overlaidById = new Map(overlaidPassages.map((p) => [p.passage_id, p]));
  const allowedDeltaWorkSet = new Set([
    ...B02_SLICE2_APPROVED_WORK_IDS,
    ...B02_SLICE2_EXCLUDED_WORK_IDS,
  ]);

  const addedPassages: Array<{ passage_id: string; work_id: string; version_id: string }> = [];
  const removedPassages: Array<{ passage_id: string; work_id: string; version_id: string }> = [];
  const modifiedOutsideDelta: string[] = [];

  for (const [pid, op] of overlaidById.entries()) {
    const bp = baseById.get(pid);
    if (!bp) {
      addedPassages.push({ passage_id: pid, work_id: op.work_id, version_id: op.version_id });
      if (!B02_SLICE2_APPROVED_WORK_IDS.includes(op.work_id)) {
        modifiedOutsideDelta.push(`ADDED:${pid}:${op.work_id}`);
      }
    } else if (sha256(bp.exact_text) !== sha256(op.exact_text) || bp.version_id !== op.version_id) {
      modifiedOutsideDelta.push(`MODIFIED:${pid}:${op.work_id}`);
    }
  }
  for (const [pid, bp] of baseById.entries()) {
    if (!overlaidById.has(pid)) {
      removedPassages.push({ passage_id: pid, work_id: bp.work_id, version_id: bp.version_id });
      if (!allowedDeltaWorkSet.has(bp.work_id)) {
        modifiedOutsideDelta.push(`REMOVED:${pid}:${bp.work_id}`);
      }
    }
  }
  if (modifiedOutsideDelta.length > 0) {
    throw new Error(
      `STOP_ON_DRIFT: Unapproved passage drift detected outside 4 approved instruments + RD 646: ${modifiedOutsideDelta.join(", ")}`
    );
  }

  // 4c. Verify ZERO new graph assertions activated (and RD 646 assertions excluded)
  const baseAssertionIds = new Set(baseAssertions.map((a) => a.assertion_id));
  const overlaidAssertionIds = new Set(overlaidAssertions.map((a) => a.assertion_id));
  const newlyAddedAssertions = [...overlaidAssertionIds].filter((id) => !baseAssertionIds.has(id));
  const removedAssertions = baseAssertions.filter((a) => !overlaidAssertionIds.has(a.assertion_id));
  if (newlyAddedAssertions.length > 0) {
    throw new Error(
      `STOP_ON_DRIFT: Newly activated graph assertions prohibited: ${newlyAddedAssertions.join(", ")}`
    );
  }
  for (const ra of removedAssertions) {
    if (!B02_SLICE2_EXCLUDED_WORK_IDS.includes(ra.subject) && !B02_SLICE2_EXCLUDED_WORK_IDS.includes(ra.object)) {
      throw new Error(
        `STOP_ON_DRIFT: Assertion removed outside RD 646 exclusion: ${ra.assertion_id}`
      );
    }
  }

  // 4d. Re-verify frozen disk store STILL has 0 git changes after overlay load!
  const postGitCheck = verifyFrozenGitUntouched();
  if (!postGitCheck.clean) {
    throw new Error(
      `STOP_ON_DRIFT: Frozen Batch 1 store was touched during overlay load!\n${postGitCheck.diff_output}`
    );
  }

  const receipt = {
    schema_version: "reg24.b02.slice2.delta_diff_and_immutability_receipt.v1",
    verified_at_utc: new Date().toISOString(),
    mode: verifyOnly ? "verify_only" : "materialize_and_verify",
    stop_on_drift_passed: true,
    frozen_batch1_store: {
      path: "data/knowledge-store-b01-rc2-staging",
      git_status_clean: true,
      canonical_state_gz_sha256: frozenCanonicalGzSha256,
      base_release_id: B02_SLICE2_BASE_RELEASE_ID,
      base_manifest_hash: B02_SLICE2_BASE_MANIFEST_HASH,
      frozen_rc8_corpus_fingerprint_sha256: baseIntegrity.eligible_corpus_fingerprint_sha256,
      base_eligible_documents: baseIntegrity.eligible_official_documents,
      base_eligible_passages: baseIntegrity.eligible_evidence_passages,
      base_projection_passages: basePassages.length,
    },
    slice1_immutability_proof: {
      allowlist_id: loadedDelta.pkg.slice1_immutability_anchor.allowlist_id,
      sources_count: loadedDelta.pkg.slice1_immutability_anchor.source_count,
      passages_count: slice1Verified.length,
      all_17_bit_for_bit_unchanged: true,
      slice1_anchor_sha256: loadedDelta.manifest.slice1_anchor_sha256,
    },
    delta_package: {
      delta_package_id: loadedDelta.pkg.delta_package_id,
      delta_dir: "data/knowledge-delta-b02-slice2-v1",
      delta_manifest_sha256: loadedDelta.manifestSha256,
      delta_package_sha256: loadedDelta.packageSha256,
      source_approved_delta_sha256: approvedSha256,
      approved_work_ids: loadedDelta.manifest.approved_work_ids,
      excluded_work_ids: loadedDelta.manifest.excluded_work_ids,
      activated_graph_relationships_count: 0,
      effective_overlaid_corpus_fingerprint_sha256:
        overlaidIntegrity.eligible_corpus_fingerprint_sha256,
      overlaid_eligible_documents: overlaidIntegrity.eligible_official_documents,
      overlaid_eligible_passages: overlaidIntegrity.eligible_evidence_passages,
      overlaid_projection_passages: overlaidPassages.length,
    },
    diff_boundary_proof: {
      passages_added_count: addedPassages.length,
      passages_removed_count: removedPassages.length,
      passages_modified_outside_approved_delta_count: 0,
      added_by_work: Object.fromEntries(
        B02_SLICE2_APPROVED_WORK_IDS.map((wid) => [
          wid,
          addedPassages.filter((p) => p.work_id === wid).length,
        ])
      ),
      removed_by_work: Object.fromEntries(
        [...B02_SLICE2_APPROVED_WORK_IDS, ...B02_SLICE2_EXCLUDED_WORK_IDS].map((wid) => [
          wid,
          removedPassages.filter((p) => p.work_id === wid).length,
        ])
      ),
      newly_activated_graph_assertions_count: 0,
      excluded_rd646_graph_assertions_count: removedAssertions.length,
    },
  };

  fs.mkdirSync(path.dirname(DEFAULT_RECEIPT_PATH), { recursive: true });
  fs.writeFileSync(DEFAULT_RECEIPT_PATH, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(receipt, null, 2));
}

main();
