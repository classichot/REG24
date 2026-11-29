/**
 * REG24 Batch 2 Route A (Step 2) — Verified RC8-to-Neo4j Staging Projection Importer,
 * Pre-Write Dry-Run Diff Gate, Two-Run Distinct-Run-ID Idempotency & Deep Reconciler.
 *
 * GOVERNANCE INVARIANTS:
 * 1. Source of legal truth remains the pinned canonical store + manifest-pinned RC8 projection
 *    (`canonical-state.json.gz` + `projections/rel.B01.rc8_graph.json.gz`). Neo4j is strictly
 *    a rebuildable projection — never a second source of legal truth.
 * 2. Strictly refuses legacy Aura instance `374f4f7e`.
 * 3. Strictly excludes client matters (`MatterAttachment` / `matter.*`), reviewer data,
 *    and sealed QA records (only `scope.platform.public` official corpus items admitted).
 * 4. Dry-run diff BEFORE writes rejects:
 *    - orphaned assertion endpoints,
 *    - missing evidence passage IDs on retrieval-controlling relationships,
 *    - conflicting content (`content_sha256` mismatch) under an existing stable ID.
 * 5. Two-run idempotency with DISTINCT `run_id`s ALWAYS reaches full reconciliation on Run 2
 *    (never skips merely by run ID) and passes ONLY when Run 2 mutates 0 legal content and
 *    creates 0 duplicate nodes or relationships.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { DurableKnowledgeStore } from "../knowledge/store";
import {
  getUnifiedCitationLedgerView,
  verifyPinnedReleaseCorpusIntegrity,
  type EligibleReleaseCorpusFingerprintResult,
} from "../knowledge/claim-traceability-engine";
import {
  loadGraphProjectionSnapshot,
  type GraphProjectionSnapshot,
} from "../knowledge/projections";
import type { Assertion, LegalVersion, LegalWork, Passage } from "../knowledge/contracts";

export const FORBIDDEN_LEGACY_AURA_INSTANCE_ID = "374f4f7e";

export const RETRIEVAL_CONTROLLING_PREDICATES = new Set<string>([
  "INTERPRETS",
  "CITES",
  "MADE_UNDER",
  "AMENDS",
  "SUPERSEDES",
  "HAS_CONDITION",
  "HAS_EXCEPTION",
]);

function sha256Json(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export interface Rc8PairedSourceVerification {
  ok: boolean;
  release_id: string;
  manifest_id: string;
  manifest_hash: string;
  canonical_state_path: string;
  canonical_state_gzip_sha256: string;
  graph_projection_path: string;
  graph_projection_gzip_sha256: string;
  graph_projection_json_sha256: string;
  receipt_checksum_matched: boolean;
  corpus_integrity: EligibleReleaseCorpusFingerprintResult;
  projection_vs_runtime_delta: {
    projection_works: number;
    runtime_eligible_documents: number;
    delta_works: number;
    projection_passages: number;
    runtime_eligible_passages: number;
    delta_passages: number;
    projection_graph_nodes: number;
    projection_graph_edges: number;
    ineligible_work_ids: string[];
    ineligible_passage_ids: string[];
    explanation: string;
  };
  errors: string[];
}

export interface PlannedWorkNode {
  work_id: string;
  type: string;
  title_th: string;
  official_identifier: string | null;
  access_scope: string;
  eligible_for_citation: boolean;
  content_sha256: string;
}

export interface PlannedVersionNode {
  version_id: string;
  work_id: string;
  draft_or_enacted_status: string | null;
  publication_date: string | null;
  valid_from: string | null;
  valid_to: string | null;
  applicability_basis: string | null;
  amendment_ledger_sha256: string;
  legal_applicability_json: string;
  content_sha256: string;
}

export interface PlannedPassageNode {
  passage_id: string;
  work_id: string;
  version_id: string;
  statement_role: string;
  scope: string;
  eligible_for_publication: boolean;
  origin_uri: string | null;
  artifact_id: string | null;
  structural_path_json: string;
  exact_text_sha256: string;
  exact_text: string;
  content_sha256: string;
}

export interface PlannedEntityNode {
  entity_id: string;
  entity_kind: "LegalIssue" | "FactPattern" | "Regulator" | "ExternalEntity";
  content_sha256: string;
}

export interface PlannedAssertionEdge {
  assertion_id: string;
  subject_id: string;
  object_id: string;
  predicate: string;
  review_state: string;
  scope: string;
  valid_from: string | null;
  valid_to: string | null;
  evidence_ids: string[];
  content_sha256: string;
}

export interface Rc8ProjectionPlan {
  release_id: string;
  manifest_id: string;
  manifest_hash: string;
  corpus_fingerprint_sha256: string;
  graph_projection_json_sha256: string;
  works: Map<string, PlannedWorkNode>;
  versions: Map<string, PlannedVersionNode>;
  passages: Map<string, PlannedPassageNode>;
  entities: Map<string, PlannedEntityNode>;
  assertions: Map<string, PlannedAssertionEdge>;
  excluded_non_public_or_matter_count: number;
  source_verification: Rc8PairedSourceVerification;
}

export interface TargetGraphSnapshot {
  server_identity: {
    database_name: string;
    neo4j_version: string;
    edition: string;
    uri_redacted: string;
  };
  release_meta: {
    release_id: string;
    manifest_id: string;
    manifest_hash: string;
    corpus_fingerprint_sha256: string;
    graph_projection_json_sha256: string;
    last_run_id: string | null;
  } | null;
  works: Map<string, { content_sha256: string; eligible_for_citation: boolean }>;
  versions: Map<
    string,
    {
      work_id: string;
      valid_from: string | null;
      valid_to: string | null;
      amendment_ledger_sha256: string;
      content_sha256: string;
    }
  >;
  passages: Map<
    string,
    {
      work_id: string;
      version_id: string;
      origin_uri: string | null;
      exact_text_sha256: string;
      content_sha256: string;
    }
  >;
  entities: Map<string, { entity_kind: string; content_sha256: string }>;
  assertions: Map<
    string,
    {
      subject_id: string;
      object_id: string;
      predicate: string;
      valid_from: string | null;
      valid_to: string | null;
      review_state: string;
      evidence_ids: string[];
      content_sha256: string;
    }
  >;
  duplicate_id_counts: {
    works: number;
    versions: number;
    passages: number;
    entities: number;
    assertions: number;
  };
}

export interface DryRunDiffResult {
  ok: boolean;
  blocking_errors: Array<{
    code:
      | "ORPHANED_ASSERTION_ENDPOINT"
      | "MISSING_EVIDENCE_FOR_CONTROLLING_EDGE"
      | "CONFLICTING_CONTENT_UNDER_EXISTING_ID"
      | "DISALLOWED_MATTER_OR_NONPUBLIC_DATA"
      | "SOURCE_PAIRING_MISMATCH";
    entity_id: string;
    detail: string;
  }>;
  summary: {
    works_to_create: number;
    works_unchanged: number;
    versions_to_create: number;
    versions_unchanged: number;
    passages_to_create: number;
    passages_unchanged: number;
    entities_to_create: number;
    entities_unchanged: number;
    assertions_to_create: number;
    assertions_unchanged: number;
    conflicts_count: number;
    orphaned_endpoints_count: number;
    missing_evidence_edges_count: number;
  };
  items_to_write: {
    works: PlannedWorkNode[];
    versions: PlannedVersionNode[];
    passages: PlannedPassageNode[];
    entities: PlannedEntityNode[];
    assertions: PlannedAssertionEdge[];
  };
}

export interface DeepReconciliationReport {
  ok: boolean;
  mismatches: string[];
  checked_counts: {
    works: number;
    versions: number;
    passages: number;
    entities: number;
    assertions: number;
  };
  version_intervals_verified: number;
  assertion_endpoints_verified: number;
  content_hashes_verified: number;
  duplicates_detected: number;
  projection_vs_runtime_delta: Rc8PairedSourceVerification["projection_vs_runtime_delta"];
}

export interface StagingImportRunReceipt {
  run_id: string;
  mode: "dry_run" | "execute";
  executed_at_utc: string;
  server_identity: TargetGraphSnapshot["server_identity"];
  release_id: string;
  manifest_id: string;
  manifest_hash: string;
  corpus_fingerprint_sha256: string;
  dry_run_diff: DryRunDiffResult["summary"];
  blocking_errors: DryRunDiffResult["blocking_errors"];
  legal_nodes_mutated: number;
  legal_edges_mutated: number;
  duplicates_created: number;
  reconciliation: DeepReconciliationReport | null;
}

export interface Neo4jStagingTargetAdapter {
  readCurrentSnapshot(): Promise<TargetGraphSnapshot>;
  applyProjectionWrite(params: {
    run_id: string;
    release_meta: NonNullable<TargetGraphSnapshot["release_meta"]>;
    items: DryRunDiffResult["items_to_write"];
  }): Promise<{ legal_nodes_written: number; legal_edges_written: number }>;
  /** Strictly read-only assertion lookup used by Step 3 live GraphRAG adapter */
  queryControllingAssertionsReadOnly(params: {
    expected_release_id: string;
    expected_manifest_hash: string;
    seed_work_ids: string[];
  }): Promise<{
    server_database_name: string;
    release_meta: NonNullable<TargetGraphSnapshot["release_meta"]>;
    assertions: PlannedAssertionEdge[];
    versions_by_work_id: Record<string, PlannedVersionNode[]>;
    passages_by_id: Record<string, PlannedPassageNode>;
  }>;
}

export function assertNotForbiddenLegacyAura(uriOrHost: string): void {
  if (uriOrHost.toLowerCase().includes(FORBIDDEN_LEGACY_AURA_INSTANCE_ID)) {
    throw new Error(
      `FORBIDDEN_LEGACY_AURA_374F4F7E: Refusing to connect to or mutate legacy Aura instance '${FORBIDDEN_LEGACY_AURA_INSTANCE_ID}'. Provision an empty isolated staging instance instead.`
    );
  }
}

export function verifyAndPairRc8SourceArtifacts(
  storeDir: string,
  releaseId: string = "rel.B01.rc8"
): {
  store: DurableKnowledgeStore;
  graphSnap: GraphProjectionSnapshot;
  verification: Rc8PairedSourceVerification;
} {
  const errors: string[] = [];
  const canonicalPath = fs.existsSync(path.join(storeDir, "canonical-state.json.gz"))
    ? path.join(storeDir, "canonical-state.json.gz")
    : path.join(storeDir, "canonical-state.json");
  const graphGzPath = path.join(storeDir, "projections", `${releaseId}_graph.json.gz`);
  const graphJsonPath = path.join(storeDir, "projections", `${releaseId}_graph.json`);
  const graphPath = fs.existsSync(graphGzPath) ? graphGzPath : graphJsonPath;

  if (!fs.existsSync(canonicalPath)) {
    throw new Error(`RC8_SOURCE_MISSING: Canonical store not found at ${canonicalPath}`);
  }
  if (!fs.existsSync(graphPath)) {
    throw new Error(`RC8_GRAPH_PROJECTION_MISSING: Graph projection not found at ${graphPath}`);
  }

  const store = new DurableKnowledgeStore(storeDir);
  const st = store.getState();
  const rel = st.releases[releaseId];
  if (!rel) {
    throw new Error(`RC8_RELEASE_NOT_FOUND: Release '${releaseId}' missing in canonical store.`);
  }

  const graphSnap = loadGraphProjectionSnapshot(store, releaseId);
  if (!graphSnap) {
    throw new Error(
      `RC8_GRAPH_PROJECTION_INCOMPATIBLE: Snapshot for '${releaseId}' failed manifest/compatibility check.`
    );
  }

  const graphRawStr = graphPath.endsWith(".gz")
    ? zlib.gunzipSync(fs.readFileSync(graphPath)).toString("utf8")
    : fs.readFileSync(graphPath, "utf8");
  const graphJsonSha = crypto.createHash("sha256").update(graphRawStr, "utf8").digest("hex");
  const graphReceipt = (st.projection_receipts[releaseId] || []).find(
    (r) => r.projection_kind === "GRAPH_LOCAL_DURABLE"
  );
  const receiptChecksumMatched = Boolean(
    graphReceipt && graphReceipt.manifest_checksum === graphJsonSha
  );
  if (!receiptChecksumMatched) {
    errors.push(
      `GRAPH_RECEIPT_CHECKSUM_MISMATCH: disk=${graphJsonSha} != receipt=${graphReceipt?.manifest_checksum || "missing"}`
    );
  }

  if (graphSnap.manifest_id !== rel.manifest_id) {
    errors.push(`MANIFEST_ID_MISMATCH: graph=${graphSnap.manifest_id} != release=${rel.manifest_id}`);
  }
  if (graphSnap.manifest_hash !== rel.manifest_hash) {
    errors.push(
      `MANIFEST_HASH_MISMATCH: graph=${graphSnap.manifest_hash} != release=${rel.manifest_hash}`
    );
  }

  const corpusIntegrity = verifyPinnedReleaseCorpusIntegrity(store, releaseId, {
    enforceFailClosed: false,
  });
  if (!corpusIntegrity.ok) {
    errors.push(`CORPUS_INTEGRITY_FAILED: ${corpusIntegrity.mismatch_reasons.join("; ")}`);
  }

  // Exact projection-vs-runtime-eligible count explanation (never forcing them to match!)
  const view = getUnifiedCitationLedgerView(store, releaseId);
  const ineligibleDocs = Object.values(view.documents).filter(
    (d) => !d.eligible_for_citation || d.record_type === "verified_official_attachment"
  );
  const ineligiblePsgs = Object.values(view.passages).filter((p) => !p.eligible_for_publication);
  const relPassages = store.getPassagesForRelease(releaseId);
  const projWorksCount = new Set(relPassages.map((p) => p.work_id)).size;

  const verification: Rc8PairedSourceVerification = {
    ok: errors.length === 0,
    release_id: releaseId,
    manifest_id: rel.manifest_id,
    manifest_hash: rel.manifest_hash,
    canonical_state_path: canonicalPath,
    canonical_state_gzip_sha256: sha256File(canonicalPath),
    graph_projection_path: graphPath,
    graph_projection_gzip_sha256: sha256File(graphPath),
    graph_projection_json_sha256: graphJsonSha,
    receipt_checksum_matched: receiptChecksumMatched,
    corpus_integrity: corpusIntegrity,
    projection_vs_runtime_delta: {
      projection_works: projWorksCount,
      runtime_eligible_documents: corpusIntegrity.eligible_official_documents,
      delta_works: projWorksCount - corpusIntegrity.eligible_official_documents,
      projection_passages: relPassages.length,
      runtime_eligible_passages: corpusIntegrity.eligible_evidence_passages,
      delta_passages: relPassages.length - corpusIntegrity.eligible_evidence_passages,
      projection_graph_nodes: graphSnap.node_count,
      projection_graph_edges: graphSnap.edge_count,
      ineligible_work_ids: ineligibleDocs.map((d) => d.canonical_work_id || d.doc_id).sort(),
      ineligible_passage_ids: ineligiblePsgs.map((p) => p.passage_id).sort(),
      explanation:
        `Projection includes all ${projWorksCount} release works (${relPassages.length} passages) and ${graphSnap.node_count} typed graph nodes across ${graphSnap.edge_count} edges (including typed non-work entity targets issue.*, fact.*, reg.*, and condition/exception psg.*). Runtime-eligible citation inventory (${corpusIntegrity.eligible_official_documents} docs, ${corpusIntegrity.eligible_evidence_passages} passages) explicitly excludes ${ineligibleDocs.length} work(s) [${ineligibleDocs.map((d) => d.doc_id).join(", ")}] and ${ineligiblePsgs.length} passage(s) flagged eligible_for_citation=false / eligible_for_publication=false rather than forcing counts to match.`,
    },
    errors,
  };

  return { store, graphSnap, verification };
}

function classifyNonWorkEntityKind(id: string): PlannedEntityNode["entity_kind"] {
  if (id.startsWith("issue.")) return "LegalIssue";
  if (id.startsWith("fact.")) return "FactPattern";
  if (id.startsWith("reg.")) return "Regulator";
  return "ExternalEntity";
}

export function buildRc8Neo4jProjectionPlan(
  storeDir: string,
  releaseId: string = "rel.B01.rc8",
  options?: {
    /** Optional subset of work_ids for focused unit tests; omit for full RC8 import */
    filterWorkIds?: Set<string>;
  }
): Rc8ProjectionPlan {
  const { store, graphSnap, verification } = verifyAndPairRc8SourceArtifacts(storeDir, releaseId);
  const st = store.getState();
  const view = getUnifiedCitationLedgerView(store, releaseId);

  const ineligibleWorkIds = new Set(verification.projection_vs_runtime_delta.ineligible_work_ids);
  const ineligiblePassageIds = new Set(verification.projection_vs_runtime_delta.ineligible_passage_ids);

  const relPassages = store.getPassagesForRelease(releaseId);
  const works = new Map<string, PlannedWorkNode>();
  const versions = new Map<string, PlannedVersionNode>();
  const passages = new Map<string, PlannedPassageNode>();
  const entities = new Map<string, PlannedEntityNode>();
  const assertions = new Map<string, PlannedAssertionEdge>();
  let excludedNonPublicOrMatter = 0;

  const isDisallowedMatterOrPrivate = (w: LegalWork | undefined, scope?: string): boolean => {
    if (!w) return true;
    const wType = String((w as { type?: string }).type || "");
    const wScope = scope || (w as { access_scope?: string }).access_scope || "scope.platform.public";
    if (
      w.work_id.startsWith("matter.") ||
      wType === "MatterAttachment" ||
      wScope !== "scope.platform.public"
    ) {
      return true;
    }
    return false;
  };

  const allowedWorkIds = new Set<string>();
  for (const p of relPassages) {
    if (options?.filterWorkIds && !options.filterWorkIds.has(p.work_id)) continue;
    const w = st.works[p.work_id];
    if (isDisallowedMatterOrPrivate(w, p.access_scope)) {
      excludedNonPublicOrMatter++;
      continue;
    }
    allowedWorkIds.add(p.work_id);

    if (!works.has(w.work_id)) {
      const workCore = {
        work_id: w.work_id,
        type: String(w.type),
        title_th: w.title_th,
        official_identifier: w.official_identifiers?.[0]?.normalized || null,
        access_scope: "scope.platform.public",
        eligible_for_citation: !ineligibleWorkIds.has(w.work_id),
      };
      works.set(w.work_id, {
        ...workCore,
        content_sha256: sha256Json(workCore),
      });
    }

    const v: LegalVersion | undefined = st.versions[p.version_id];
    if (v && !versions.has(v.version_id)) {
      const firstApp = v.legal_applicability?.[0];
      const ledgerSha = sha256Json(v.amendment_ledger || []);
      const legalAppJson = JSON.stringify(v.legal_applicability || []);
      const verCore = {
        version_id: v.version_id,
        work_id: v.work_id,
        draft_or_enacted_status: v.draft_or_enacted_status || null,
        publication_date: v.publication_date || null,
        valid_from: firstApp?.valid_from || null,
        valid_to: firstApp?.valid_to || null,
        applicability_basis: firstApp?.applicability_basis || null,
        amendment_ledger_sha256: ledgerSha,
        legal_applicability_json: legalAppJson,
      };
      versions.set(v.version_id, {
        ...verCore,
        content_sha256: sha256Json(verCore),
      });
    }

    if (!passages.has(p.passage_id)) {
      const textSha = crypto.createHash("sha256").update(p.exact_text || "", "utf8").digest("hex");
      const structJson = JSON.stringify(p.structural_path || []);
      const psgCore = {
        passage_id: p.passage_id,
        work_id: p.work_id,
        version_id: p.version_id,
        statement_role: p.statement_role,
        scope: p.access_scope || "scope.platform.public",
        eligible_for_publication: !ineligiblePassageIds.has(p.passage_id),
        origin_uri: p.real_locator?.origin_uri || null,
        artifact_id: p.real_locator?.artifact_id || null,
        structural_path_json: structJson,
        exact_text_sha256: textSha,
      };
      passages.set(p.passage_id, {
        ...psgCore,
        exact_text: p.exact_text,
        content_sha256: sha256Json(psgCore),
      });
    }
  }

  for (const edge of graphSnap.edges) {
    if (edge.scope !== "scope.platform.public") {
      excludedNonPublicOrMatter++;
      continue;
    }
    const asrt: Assertion | undefined = st.assertions[edge.assertion_id];
    if (!asrt || asrt.state !== "ACCEPTED") continue;
    if (options?.filterWorkIds) {
      const subjIn = options.filterWorkIds.has(edge.subject);
      const objIn =
        options.filterWorkIds.has(edge.object) ||
        edge.object.startsWith("issue.") ||
        edge.object.startsWith("fact.") ||
        edge.object.startsWith("reg.") ||
        passages.has(edge.object);
      if (!subjIn || !objIn) continue;
    }
    if (!works.has(edge.subject)) continue;

    // Ensure typed non-work entity targets (issue.*, fact.*, reg.*) are materialized as explicit nodes
    if (!works.has(edge.object) && !passages.has(edge.object)) {
      if (
        edge.object.startsWith("issue.") ||
        edge.object.startsWith("fact.") ||
        edge.object.startsWith("reg.")
      ) {
        if (!entities.has(edge.object)) {
          const kind = classifyNonWorkEntityKind(edge.object);
          const entCore = { entity_id: edge.object, entity_kind: kind };
          entities.set(edge.object, { ...entCore, content_sha256: sha256Json(entCore) });
        }
      } else if (st.works[edge.object] && !isDisallowedMatterOrPrivate(st.works[edge.object])) {
        // Rare case: work referenced by assertion whose passage wasn't in relPassages -> include work metadata
        const ow = st.works[edge.object];
        const workCore = {
          work_id: ow.work_id,
          type: String(ow.type),
          title_th: ow.title_th,
          official_identifier: ow.official_identifiers?.[0]?.normalized || null,
          access_scope: "scope.platform.public",
          eligible_for_citation: Boolean(view.documents[ow.work_id]?.eligible_for_citation),
        };
        works.set(ow.work_id, { ...workCore, content_sha256: sha256Json(workCore) });
      }
    }

    const sortedEvidenceIds = Array.from(new Set(edge.evidence_ids || [])).sort();
    // If an ACCEPTED assertion in the RC8 chain references a real historical evidence passage from an
    // earlier release version (e.g. RC6 v1 of RD 646/780/799/807 superseded by RC7/RC8 v2), materialize
    // that historical version & passage explicitly marked `eligible_for_publication: false` so zero
    // dangling evidence links exist and active-version retrieval remains strictly separated.
    for (const evPid of sortedEvidenceIds) {
      if (passages.has(evPid)) continue;
      const histPsg: Passage | undefined = st.passages[evPid];
      if (!histPsg || (histPsg.access_scope && histPsg.access_scope !== "scope.platform.public")) continue;
      const histWork = st.works[histPsg.work_id];
      if (isDisallowedMatterOrPrivate(histWork, histPsg.access_scope || "scope.platform.public")) continue;
      const histVer: LegalVersion | undefined = st.versions[histPsg.version_id];
      if (histVer && !versions.has(histVer.version_id)) {
        const firstApp = histVer.legal_applicability?.[0];
        const ledgerSha = sha256Json(histVer.amendment_ledger || []);
        const legalAppJson = JSON.stringify(histVer.legal_applicability || []);
        const verCore = {
          version_id: histVer.version_id,
          work_id: histVer.work_id,
          draft_or_enacted_status: histVer.draft_or_enacted_status || null,
          publication_date: histVer.publication_date || null,
          valid_from: firstApp?.valid_from || null,
          valid_to: firstApp?.valid_to || null,
          applicability_basis: firstApp?.applicability_basis || null,
          amendment_ledger_sha256: ledgerSha,
          legal_applicability_json: legalAppJson,
        };
        versions.set(histVer.version_id, {
          ...verCore,
          content_sha256: sha256Json(verCore),
        });
      }
      const textSha = crypto
        .createHash("sha256")
        .update(histPsg.exact_text || "", "utf8")
        .digest("hex");
      const structJson = JSON.stringify(histPsg.structural_path || []);
      const psgCore = {
        passage_id: histPsg.passage_id,
        work_id: histPsg.work_id,
        version_id: histPsg.version_id,
        statement_role: histPsg.statement_role,
        scope: histPsg.access_scope || "scope.platform.public",
        eligible_for_publication: false,
        origin_uri: histPsg.real_locator?.origin_uri || null,
        artifact_id: histPsg.real_locator?.artifact_id || null,
        structural_path_json: structJson,
        exact_text_sha256: textSha,
      };
      passages.set(histPsg.passage_id, {
        ...psgCore,
        exact_text: histPsg.exact_text,
        content_sha256: sha256Json(psgCore),
      });
    }

    const edgeCore = {
      assertion_id: edge.assertion_id,
      subject_id: edge.subject,
      object_id: edge.object,
      predicate: edge.predicate,
      review_state: asrt.state,
      scope: edge.scope,
      valid_from: edge.valid_from || null,
      valid_to: edge.valid_to || null,
      evidence_ids: sortedEvidenceIds,
    };
    assertions.set(edge.assertion_id, {
      ...edgeCore,
      content_sha256: sha256Json(edgeCore),
    });
  }

  return {
    release_id: releaseId,
    manifest_id: verification.manifest_id,
    manifest_hash: verification.manifest_hash,
    corpus_fingerprint_sha256: verification.corpus_integrity.eligible_corpus_fingerprint_sha256,
    graph_projection_json_sha256: verification.graph_projection_json_sha256,
    works,
    versions,
    passages,
    entities,
    assertions,
    excluded_non_public_or_matter_count: excludedNonPublicOrMatter,
    source_verification: verification,
  };
}

export function validateAndComputeDryRunDiff(
  plan: Rc8ProjectionPlan,
  currentTarget: TargetGraphSnapshot
): DryRunDiffResult {
  const blockingErrors: DryRunDiffResult["blocking_errors"] = [];

  if (!plan.source_verification.ok) {
    for (const err of plan.source_verification.errors) {
      blockingErrors.push({
        code: "SOURCE_PAIRING_MISMATCH",
        entity_id: plan.release_id,
        detail: err,
      });
    }
  }

  // 1. Guard against disallowed client matters / non-public data
  for (const w of plan.works.values()) {
    if (
      w.work_id.startsWith("matter.") ||
      w.type === "MatterAttachment" ||
      w.access_scope !== "scope.platform.public"
    ) {
      blockingErrors.push({
        code: "DISALLOWED_MATTER_OR_NONPUBLIC_DATA",
        entity_id: w.work_id,
        detail: `Work '${w.work_id}' has disallowed type='${w.type}' or scope='${w.access_scope}'`,
      });
    }
  }

  // 2. Validate assertion endpoints (zero orphans) & controlling-edge evidence
  let orphanedCount = 0;
  let missingEvidenceCount = 0;
  for (const a of plan.assertions.values()) {
    const hasSubject = plan.works.has(a.subject_id) || currentTarget.works.has(a.subject_id);
    const hasObject =
      plan.works.has(a.object_id) ||
      plan.passages.has(a.object_id) ||
      plan.entities.has(a.object_id) ||
      currentTarget.works.has(a.object_id) ||
      currentTarget.passages.has(a.object_id) ||
      currentTarget.entities.has(a.object_id);
    if (!hasSubject || !hasObject) {
      orphanedCount++;
      blockingErrors.push({
        code: "ORPHANED_ASSERTION_ENDPOINT",
        entity_id: a.assertion_id,
        detail: `Assertion '${a.assertion_id}' (${a.predicate}) has missing endpoint: subject=${a.subject_id}(exists=${hasSubject}), object=${a.object_id}(exists=${hasObject})`,
      });
    }
    if (RETRIEVAL_CONTROLLING_PREDICATES.has(a.predicate)) {
      const validEv = a.evidence_ids.filter(
        (pid) => plan.passages.has(pid) || currentTarget.passages.has(pid)
      );
      if (validEv.length === 0) {
        missingEvidenceCount++;
        blockingErrors.push({
          code: "MISSING_EVIDENCE_FOR_CONTROLLING_EDGE",
          entity_id: a.assertion_id,
          detail: `Controlling edge '${a.assertion_id}' (${a.predicate}) has no valid evidence passage in plan or target.`,
        });
      }
    }
  }

  // 3. Diff against existing target by stable ID + content_sha256 (reject conflicting content!)
  let conflictsCount = 0;
  const worksToCreate: PlannedWorkNode[] = [];
  let worksUnchanged = 0;
  for (const w of plan.works.values()) {
    const ex = currentTarget.works.get(w.work_id);
    if (!ex) {
      worksToCreate.push(w);
    } else if (ex.content_sha256 !== w.content_sha256) {
      conflictsCount++;
      blockingErrors.push({
        code: "CONFLICTING_CONTENT_UNDER_EXISTING_ID",
        entity_id: w.work_id,
        detail: `Existing Work '${w.work_id}' content_sha256=${ex.content_sha256} conflicts with incoming ${w.content_sha256}`,
      });
    } else {
      worksUnchanged++;
    }
  }

  const versionsToCreate: PlannedVersionNode[] = [];
  let versionsUnchanged = 0;
  for (const v of plan.versions.values()) {
    const ex = currentTarget.versions.get(v.version_id);
    if (!ex) {
      versionsToCreate.push(v);
    } else if (ex.content_sha256 !== v.content_sha256) {
      conflictsCount++;
      blockingErrors.push({
        code: "CONFLICTING_CONTENT_UNDER_EXISTING_ID",
        entity_id: v.version_id,
        detail: `Existing Version '${v.version_id}' content_sha256=${ex.content_sha256} conflicts with incoming ${v.content_sha256}`,
      });
    } else {
      versionsUnchanged++;
    }
  }

  const passagesToCreate: PlannedPassageNode[] = [];
  let passagesUnchanged = 0;
  for (const p of plan.passages.values()) {
    const ex = currentTarget.passages.get(p.passage_id);
    if (!ex) {
      passagesToCreate.push(p);
    } else if (ex.content_sha256 !== p.content_sha256) {
      conflictsCount++;
      blockingErrors.push({
        code: "CONFLICTING_CONTENT_UNDER_EXISTING_ID",
        entity_id: p.passage_id,
        detail: `Existing Passage '${p.passage_id}' content_sha256=${ex.content_sha256} conflicts with incoming ${p.content_sha256}`,
      });
    } else {
      passagesUnchanged++;
    }
  }

  const entitiesToCreate: PlannedEntityNode[] = [];
  let entitiesUnchanged = 0;
  for (const e of plan.entities.values()) {
    const ex = currentTarget.entities.get(e.entity_id);
    if (!ex) {
      entitiesToCreate.push(e);
    } else if (ex.content_sha256 !== e.content_sha256) {
      conflictsCount++;
      blockingErrors.push({
        code: "CONFLICTING_CONTENT_UNDER_EXISTING_ID",
        entity_id: e.entity_id,
        detail: `Existing Entity '${e.entity_id}' content_sha256=${ex.content_sha256} conflicts with incoming ${e.content_sha256}`,
      });
    } else {
      entitiesUnchanged++;
    }
  }

  const assertionsToCreate: PlannedAssertionEdge[] = [];
  let assertionsUnchanged = 0;
  for (const a of plan.assertions.values()) {
    const ex = currentTarget.assertions.get(a.assertion_id);
    if (!ex) {
      assertionsToCreate.push(a);
    } else if (ex.content_sha256 !== a.content_sha256) {
      conflictsCount++;
      blockingErrors.push({
        code: "CONFLICTING_CONTENT_UNDER_EXISTING_ID",
        entity_id: a.assertion_id,
        detail: `Existing Assertion '${a.assertion_id}' content_sha256=${ex.content_sha256} conflicts with incoming ${a.content_sha256}`,
      });
    } else {
      assertionsUnchanged++;
    }
  }

  return {
    ok: blockingErrors.length === 0,
    blocking_errors: blockingErrors,
    summary: {
      works_to_create: worksToCreate.length,
      works_unchanged: worksUnchanged,
      versions_to_create: versionsToCreate.length,
      versions_unchanged: versionsUnchanged,
      passages_to_create: passagesToCreate.length,
      passages_unchanged: passagesUnchanged,
      entities_to_create: entitiesToCreate.length,
      entities_unchanged: entitiesUnchanged,
      assertions_to_create: assertionsToCreate.length,
      assertions_unchanged: assertionsUnchanged,
      conflicts_count: conflictsCount,
      orphaned_endpoints_count: orphanedCount,
      missing_evidence_edges_count: missingEvidenceCount,
    },
    items_to_write: {
      works: worksToCreate,
      versions: versionsToCreate,
      passages: passagesToCreate,
      entities: entitiesToCreate,
      assertions: assertionsToCreate,
    },
  };
}

export function reconcileTargetAgainstPlan(
  plan: Rc8ProjectionPlan,
  afterTarget: TargetGraphSnapshot
): DeepReconciliationReport {
  const mismatches: string[] = [];
  let versionIntervalsVerified = 0;
  let assertionEndpointsVerified = 0;
  let contentHashesVerified = 0;

  const dupTotal =
    afterTarget.duplicate_id_counts.works +
    afterTarget.duplicate_id_counts.versions +
    afterTarget.duplicate_id_counts.passages +
    afterTarget.duplicate_id_counts.entities +
    afterTarget.duplicate_id_counts.assertions;
  if (dupTotal > 0) {
    mismatches.push(`DUPLICATE_IDS_DETECTED: ${JSON.stringify(afterTarget.duplicate_id_counts)}`);
  }

  for (const w of plan.works.values()) {
    const got = afterTarget.works.get(w.work_id);
    if (!got) mismatches.push(`MISSING_WORK:${w.work_id}`);
    else if (got.content_sha256 !== w.content_sha256)
      mismatches.push(`WORK_HASH_MISMATCH:${w.work_id}`);
    else contentHashesVerified++;
  }

  for (const v of plan.versions.values()) {
    const got = afterTarget.versions.get(v.version_id);
    if (!got) {
      mismatches.push(`MISSING_VERSION:${v.version_id}`);
    } else {
      if (
        got.work_id !== v.work_id ||
        got.valid_from !== v.valid_from ||
        got.valid_to !== v.valid_to ||
        got.amendment_ledger_sha256 !== v.amendment_ledger_sha256
      ) {
        mismatches.push(`VERSION_INTERVAL_MISMATCH:${v.version_id}`);
      } else {
        versionIntervalsVerified++;
      }
      if (got.content_sha256 !== v.content_sha256)
        mismatches.push(`VERSION_HASH_MISMATCH:${v.version_id}`);
      else contentHashesVerified++;
    }
  }

  for (const p of plan.passages.values()) {
    const got = afterTarget.passages.get(p.passage_id);
    if (!got) mismatches.push(`MISSING_PASSAGE:${p.passage_id}`);
    else if (
      got.work_id !== p.work_id ||
      got.version_id !== p.version_id ||
      got.origin_uri !== p.origin_uri ||
      got.exact_text_sha256 !== p.exact_text_sha256 ||
      got.content_sha256 !== p.content_sha256
    ) {
      mismatches.push(`PASSAGE_MISMATCH:${p.passage_id}`);
    } else {
      contentHashesVerified++;
    }
  }

  for (const a of plan.assertions.values()) {
    const got = afterTarget.assertions.get(a.assertion_id);
    if (!got) {
      mismatches.push(`MISSING_ASSERTION:${a.assertion_id}`);
    } else {
      const evSame =
        got.evidence_ids.length === a.evidence_ids.length &&
        got.evidence_ids.every((id, idx) => id === a.evidence_ids[idx]);
      if (
        got.subject_id !== a.subject_id ||
        got.object_id !== a.object_id ||
        got.predicate !== a.predicate ||
        got.valid_from !== a.valid_from ||
        got.valid_to !== a.valid_to ||
        got.review_state !== a.review_state ||
        !evSame
      ) {
        mismatches.push(`ASSERTION_ENDPOINT_OR_EVIDENCE_MISMATCH:${a.assertion_id}`);
      } else {
        assertionEndpointsVerified++;
      }
      if (got.content_sha256 !== a.content_sha256)
        mismatches.push(`ASSERTION_HASH_MISMATCH:${a.assertion_id}`);
      else contentHashesVerified++;
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches: mismatches.slice(0, 50),
    checked_counts: {
      works: plan.works.size,
      versions: plan.versions.size,
      passages: plan.passages.size,
      entities: plan.entities.size,
      assertions: plan.assertions.size,
    },
    version_intervals_verified: versionIntervalsVerified,
    assertion_endpoints_verified: assertionEndpointsVerified,
    content_hashes_verified: contentHashesVerified,
    duplicates_detected: dupTotal,
    projection_vs_runtime_delta: plan.source_verification.projection_vs_runtime_delta,
  };
}

/**
 * Executes either a dry-run diff or a full verified write + deep post-import reconciliation.
 * NEVER short-circuits on `run_id` — every invocation reads current target state and runs full diff!
 */
export async function runRc8StagingImport(params: {
  plan: Rc8ProjectionPlan;
  target: Neo4jStagingTargetAdapter;
  run_id: string;
  dry_run: boolean;
}): Promise<StagingImportRunReceipt> {
  const beforeSnap = await params.target.readCurrentSnapshot();
  const diff = validateAndComputeDryRunDiff(params.plan, beforeSnap);

  if (params.dry_run || !diff.ok) {
    return {
      run_id: params.run_id,
      mode: "dry_run",
      executed_at_utc: new Date().toISOString(),
      server_identity: beforeSnap.server_identity,
      release_id: params.plan.release_id,
      manifest_id: params.plan.manifest_id,
      manifest_hash: params.plan.manifest_hash,
      corpus_fingerprint_sha256: params.plan.corpus_fingerprint_sha256,
      dry_run_diff: diff.summary,
      blocking_errors: diff.blocking_errors,
      legal_nodes_mutated: 0,
      legal_edges_mutated: 0,
      duplicates_created: 0,
      reconciliation: null,
    };
  }

  const writeRes = await params.target.applyProjectionWrite({
    run_id: params.run_id,
    release_meta: {
      release_id: params.plan.release_id,
      manifest_id: params.plan.manifest_id,
      manifest_hash: params.plan.manifest_hash,
      corpus_fingerprint_sha256: params.plan.corpus_fingerprint_sha256,
      graph_projection_json_sha256: params.plan.graph_projection_json_sha256,
      last_run_id: params.run_id,
    },
    items: diff.items_to_write,
  });

  const afterSnap = await params.target.readCurrentSnapshot();
  const reconciliation = reconcileTargetAgainstPlan(params.plan, afterSnap);

  return {
    run_id: params.run_id,
    mode: "execute",
    executed_at_utc: new Date().toISOString(),
    server_identity: afterSnap.server_identity,
    release_id: params.plan.release_id,
    manifest_id: params.plan.manifest_id,
    manifest_hash: params.plan.manifest_hash,
    corpus_fingerprint_sha256: params.plan.corpus_fingerprint_sha256,
    dry_run_diff: diff.summary,
    blocking_errors: [],
    legal_nodes_mutated: writeRes.legal_nodes_written,
    legal_edges_mutated: writeRes.legal_edges_written,
    duplicates_created: reconciliation.duplicates_detected,
    reconciliation,
  };
}

/**
 * Deterministic in-memory Neo4j staging adapter for local/CI verification of Step 2 & Step 3
 * (enforces exact unique-ID semantics, content hashes, version intervals, and read-only lookups).
 */
export class InMemoryNeo4jStagingAdapter implements Neo4jStagingTargetAdapter {
  public releaseMeta: TargetGraphSnapshot["release_meta"] = null;
  public works = new Map<string, PlannedWorkNode>();
  public versions = new Map<string, PlannedVersionNode>();
  public passages = new Map<string, PlannedPassageNode>();
  public entities = new Map<string, PlannedEntityNode>();
  public assertions = new Map<string, PlannedAssertionEdge>();
  public runAuditHistory: string[] = [];
  public simulatedOutage = false;
  public simulatedManifestOverride: string | null = null;
  public readonly databaseName: string;

  constructor(databaseName: string = "staging_mem_neo4j") {
    this.databaseName = databaseName;
  }

  async readCurrentSnapshot(): Promise<TargetGraphSnapshot> {
    if (this.simulatedOutage) {
      throw new Error("LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Simulated Neo4j outage.");
    }
    return {
      server_identity: {
        database_name: this.databaseName,
        neo4j_version: "5.27-inmemory-test-double",
        edition: "staging-test",
        uri_redacted: `bolt+s://${this.databaseName}.local:7687`,
      },
      release_meta: this.releaseMeta ? { ...this.releaseMeta } : null,
      works: new Map(
        Array.from(this.works.entries()).map(([k, v]) => [
          k,
          { content_sha256: v.content_sha256, eligible_for_citation: v.eligible_for_citation },
        ])
      ),
      versions: new Map(
        Array.from(this.versions.entries()).map(([k, v]) => [
          k,
          {
            work_id: v.work_id,
            valid_from: v.valid_from,
            valid_to: v.valid_to,
            amendment_ledger_sha256: v.amendment_ledger_sha256,
            content_sha256: v.content_sha256,
          },
        ])
      ),
      passages: new Map(
        Array.from(this.passages.entries()).map(([k, v]) => [
          k,
          {
            work_id: v.work_id,
            version_id: v.version_id,
            origin_uri: v.origin_uri,
            exact_text_sha256: v.exact_text_sha256,
            content_sha256: v.content_sha256,
          },
        ])
      ),
      entities: new Map(
        Array.from(this.entities.entries()).map(([k, v]) => [
          k,
          { entity_kind: v.entity_kind, content_sha256: v.content_sha256 },
        ])
      ),
      assertions: new Map(
        Array.from(this.assertions.entries()).map(([k, v]) => [
          k,
          {
            subject_id: v.subject_id,
            object_id: v.object_id,
            predicate: v.predicate,
            valid_from: v.valid_from,
            valid_to: v.valid_to,
            review_state: v.review_state,
            evidence_ids: [...v.evidence_ids],
            content_sha256: v.content_sha256,
          },
        ])
      ),
      duplicate_id_counts: { works: 0, versions: 0, passages: 0, entities: 0, assertions: 0 },
    };
  }

  async applyProjectionWrite(params: {
    run_id: string;
    release_meta: NonNullable<TargetGraphSnapshot["release_meta"]>;
    items: DryRunDiffResult["items_to_write"];
  }): Promise<{ legal_nodes_written: number; legal_edges_written: number }> {
    if (this.simulatedOutage) {
      throw new Error("LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Simulated Neo4j outage.");
    }
    let nodesWritten = 0;
    let edgesWritten = 0;

    for (const w of params.items.works) {
      this.works.set(w.work_id, { ...w });
      nodesWritten++;
    }
    for (const v of params.items.versions) {
      this.versions.set(v.version_id, { ...v });
      nodesWritten++;
    }
    for (const p of params.items.passages) {
      this.passages.set(p.passage_id, { ...p });
      nodesWritten++;
    }
    for (const e of params.items.entities) {
      this.entities.set(e.entity_id, { ...e });
      nodesWritten++;
    }
    for (const a of params.items.assertions) {
      this.assertions.set(a.assertion_id, { ...a, evidence_ids: [...a.evidence_ids] });
      edgesWritten++;
    }
    this.releaseMeta = { ...params.release_meta };
    this.runAuditHistory.push(params.run_id);
    return { legal_nodes_written: nodesWritten, legal_edges_written: edgesWritten };
  }

  async queryControllingAssertionsReadOnly(params: {
    expected_release_id: string;
    expected_manifest_hash: string;
    seed_work_ids: string[];
  }) {
    if (this.simulatedOutage) {
      throw new Error(
        `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Live Neo4j staging graph '${this.databaseName}' is unavailable. Silent fallback to packaged graph is prohibited.`
      );
    }
    if (!this.releaseMeta) {
      throw new Error(
        `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Live Neo4j staging graph '${this.databaseName}' has no GraphReleaseMeta node.`
      );
    }
    const observedHash = this.simulatedManifestOverride ?? this.releaseMeta.manifest_hash;
    if (
      this.releaseMeta.release_id !== params.expected_release_id ||
      observedHash !== params.expected_manifest_hash
    ) {
      throw new Error(
        `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Manifest mismatch on '${this.databaseName}' (expected ${params.expected_release_id}/${params.expected_manifest_hash}, got ${this.releaseMeta.release_id}/${observedHash}). Silent fallback to packaged graph is prohibited.`
      );
    }

    const seedSet = new Set(params.seed_work_ids);
    const matchedAssertions: PlannedAssertionEdge[] = [];
    const relatedWorkIds = new Set<string>(seedSet);
    const passagesById: Record<string, PlannedPassageNode> = {};

    for (const a of this.assertions.values()) {
      if (a.review_state !== "ACCEPTED" || a.scope !== "scope.platform.public") continue;
      if (seedSet.has(a.subject_id) || seedSet.has(a.object_id)) {
        matchedAssertions.push({ ...a, evidence_ids: [...a.evidence_ids] });
        relatedWorkIds.add(a.subject_id);
        relatedWorkIds.add(a.object_id);
        for (const eid of a.evidence_ids) {
          const psg = this.passages.get(eid);
          if (psg) passagesById[eid] = psg;
        }
      }
    }

    const versionsByWorkId: Record<string, PlannedVersionNode[]> = {};
    for (const v of this.versions.values()) {
      if (relatedWorkIds.has(v.work_id)) {
        if (!versionsByWorkId[v.work_id]) versionsByWorkId[v.work_id] = [];
        versionsByWorkId[v.work_id].push(v);
      }
    }
    for (const p of this.passages.values()) {
      if (relatedWorkIds.has(p.work_id)) {
        passagesById[p.passage_id] = p;
      }
    }

    return {
      server_database_name: this.databaseName,
      release_meta: { ...this.releaseMeta },
      assertions: matchedAssertions,
      versions_by_work_id: versionsByWorkId,
      passages_by_id: passagesById,
    };
  }
}

/**
 * Live Bolt Neo4j Staging Adapter (strictly refuses legacy Aura `374f4f7e`;
 * enforces staging-only writer for `applyProjectionWrite` and `neo4j.session.READ` for reads).
 */
export class LiveNeo4jBoltStagingAdapter implements Neo4jStagingTargetAdapter {
  private readonly uri: string;
  private readonly username: string;
  private readonly password: string;
  private readonly database: string;
  private readonly allowWrites: boolean;

  constructor(config: {
    uri: string;
    username: string;
    password: string;
    database: string;
    allowWrites: boolean;
  }) {
    assertNotForbiddenLegacyAura(config.uri);
    assertNotForbiddenLegacyAura(config.database);
    this.uri = config.uri;
    this.username = config.username;
    this.password = config.password;
    this.database = config.database;
    this.allowWrites = config.allowWrites;
  }

  private async withSession<T>(
    mode: "READ" | "WRITE",
    fn: (session: {
      run: (
        cypher: string,
        params?: Record<string, unknown>
      ) => Promise<{
        records: Array<{ get: (k: string) => unknown }>;
        summary?: {
          database?: { name?: string | null };
          server?: { agent?: string; protocolVersion?: unknown };
        };
      }>;
    }) => Promise<T>
  ): Promise<T> {
    if (mode === "WRITE" && !this.allowWrites) {
      throw new Error(
        "READ_ONLY_RUNTIME_IDENTITY_VIOLATION: Runtime read-only Neo4j adapter attempted a WRITE session."
      );
    }
    const neo4j = await import("neo4j-driver");
    const driver = neo4j.default.driver(
      this.uri,
      neo4j.default.auth.basic(this.username, this.password),
      { connectionTimeout: 15000 }
    );
    const session = driver.session({
      defaultAccessMode: mode === "READ" ? neo4j.default.session.READ : neo4j.default.session.WRITE,
      database: this.database,
    });
    try {
      await driver.verifyConnectivity();
      return await fn(session);
    } finally {
      await session.close();
      await driver.close();
    }
  }

  async readCurrentSnapshot(): Promise<TargetGraphSnapshot> {
    return this.withSession("READ", async (session) => {
      const pingRes = await session.run("RETURN 1 AS ok");
      const dbName = String(pingRes.summary?.database?.name || this.database);
      const serverAgent = String(
        (pingRes.summary?.server as { agent?: string; protocolVersion?: string } | undefined)?.agent ||
          `bolt-v${pingRes.summary?.server?.protocolVersion || "unknown"}`
      );
      const neo4jVer = serverAgent;
      const edition = "aura-professional";

      const metaRes = await session.run(
        "MATCH (m:GraphReleaseMeta {meta_id: 'reg24.active_graph_release'}) RETURN m LIMIT 1"
      );
      const metaProps = (metaRes.records[0]?.get("m") as { properties?: Record<string, unknown> } | undefined)
        ?.properties;
      const releaseMeta = metaProps
        ? {
            release_id: String(metaProps.release_id || ""),
            manifest_id: String(metaProps.manifest_id || ""),
            manifest_hash: String(metaProps.manifest_hash || ""),
            corpus_fingerprint_sha256: String(metaProps.corpus_fingerprint_sha256 || ""),
            graph_projection_json_sha256: String(metaProps.graph_projection_json_sha256 || ""),
            last_run_id: metaProps.last_run_id ? String(metaProps.last_run_id) : null,
          }
        : null;

      const works = new Map<string, { content_sha256: string; eligible_for_citation: boolean }>();
      let dupWorks = 0;
      const wRes = await session.run(
        "MATCH (w:LegalWork) RETURN w.work_id AS id, w.content_sha256 AS sha, w.eligible_for_citation AS elig"
      );
      for (const r of wRes.records) {
        const id = String(r.get("id") || "");
        if (!id) continue;
        if (works.has(id)) dupWorks++;
        works.set(id, {
          content_sha256: String(r.get("sha") || ""),
          eligible_for_citation: Boolean(r.get("elig")),
        });
      }

      const versions = new Map<
        string,
        {
          work_id: string;
          valid_from: string | null;
          valid_to: string | null;
          amendment_ledger_sha256: string;
          content_sha256: string;
        }
      >();
      let dupVersions = 0;
      const vRes = await session.run(
        "MATCH (v:LegalVersion) RETURN v.version_id AS id, v.work_id AS wid, v.valid_from AS vf, v.valid_to AS vt, v.amendment_ledger_sha256 AS lsha, v.content_sha256 AS sha"
      );
      for (const r of vRes.records) {
        const id = String(r.get("id") || "");
        if (!id) continue;
        if (versions.has(id)) dupVersions++;
        versions.set(id, {
          work_id: String(r.get("wid") || ""),
          valid_from: r.get("vf") ? String(r.get("vf")) : null,
          valid_to: r.get("vt") ? String(r.get("vt")) : null,
          amendment_ledger_sha256: String(r.get("lsha") || ""),
          content_sha256: String(r.get("sha") || ""),
        });
      }

      const passages = new Map<
        string,
        {
          work_id: string;
          version_id: string;
          origin_uri: string | null;
          exact_text_sha256: string;
          content_sha256: string;
        }
      >();
      let dupPassages = 0;
      const pRes = await session.run(
        "MATCH (p:LegalPassage) RETURN p.passage_id AS id, p.work_id AS wid, p.version_id AS vid, p.origin_uri AS uri, p.exact_text_sha256 AS tsha, p.content_sha256 AS sha"
      );
      for (const r of pRes.records) {
        const id = String(r.get("id") || "");
        if (!id) continue;
        if (passages.has(id)) dupPassages++;
        passages.set(id, {
          work_id: String(r.get("wid") || ""),
          version_id: String(r.get("vid") || ""),
          origin_uri: r.get("uri") ? String(r.get("uri")) : null,
          exact_text_sha256: String(r.get("tsha") || ""),
          content_sha256: String(r.get("sha") || ""),
        });
      }

      const entities = new Map<string, { entity_kind: string; content_sha256: string }>();
      let dupEntities = 0;
      const eRes = await session.run(
        "MATCH (e:LegalGraphEntity) RETURN e.entity_id AS id, e.entity_kind AS kind, e.content_sha256 AS sha"
      );
      for (const r of eRes.records) {
        const id = String(r.get("id") || "");
        if (!id) continue;
        if (entities.has(id)) dupEntities++;
        entities.set(id, {
          entity_kind: String(r.get("kind") || ""),
          content_sha256: String(r.get("sha") || ""),
        });
      }

      const assertions = new Map<
        string,
        {
          subject_id: string;
          object_id: string;
          predicate: string;
          valid_from: string | null;
          valid_to: string | null;
          review_state: string;
          evidence_ids: string[];
          content_sha256: string;
        }
      >();
      let dupAssertions = 0;
      const aRes = await session.run(
        "MATCH (s)-[r:LEGAL_ASSERTION]->(o) RETURN r.assertion_id AS id, r.subject_id AS sid, r.object_id AS oid, r.predicate AS pred, r.valid_from AS vf, r.valid_to AS vt, r.review_state AS st, r.evidence_ids AS evs, r.content_sha256 AS sha"
      );
      for (const r of aRes.records) {
        const id = String(r.get("id") || "");
        if (!id) continue;
        if (assertions.has(id)) dupAssertions++;
        assertions.set(id, {
          subject_id: String(r.get("sid") || ""),
          object_id: String(r.get("oid") || ""),
          predicate: String(r.get("pred") || ""),
          valid_from: r.get("vf") ? String(r.get("vf")) : null,
          valid_to: r.get("vt") ? String(r.get("vt")) : null,
          review_state: String(r.get("st") || ""),
          evidence_ids: Array.isArray(r.get("evs")) ? (r.get("evs") as string[]) : [],
          content_sha256: String(r.get("sha") || ""),
        });
      }

      return {
        server_identity: {
          database_name: dbName,
          neo4j_version: neo4jVer,
          edition,
          uri_redacted: this.uri.replace(/:\/\/[^@]+@/, "://***@"),
        },
        release_meta: releaseMeta,
        works,
        versions,
        passages,
        entities,
        assertions,
        duplicate_id_counts: {
          works: dupWorks,
          versions: dupVersions,
          passages: dupPassages,
          entities: dupEntities,
          assertions: dupAssertions,
        },
      };
    });
  }

  async applyProjectionWrite(params: {
    run_id: string;
    release_meta: NonNullable<TargetGraphSnapshot["release_meta"]>;
    items: DryRunDiffResult["items_to_write"];
  }): Promise<{ legal_nodes_written: number; legal_edges_written: number }> {
    return this.withSession("WRITE", async (session) => {
      // Idempotent uniqueness constraints on stable canonical IDs
      const constraints = [
        "CREATE CONSTRAINT reg24_work_id_uniq IF NOT EXISTS FOR (n:LegalWork) REQUIRE n.work_id IS UNIQUE",
        "CREATE CONSTRAINT reg24_version_id_uniq IF NOT EXISTS FOR (n:LegalVersion) REQUIRE n.version_id IS UNIQUE",
        "CREATE CONSTRAINT reg24_passage_id_uniq IF NOT EXISTS FOR (n:LegalPassage) REQUIRE n.passage_id IS UNIQUE",
        "CREATE CONSTRAINT reg24_entity_id_uniq IF NOT EXISTS FOR (n:LegalGraphEntity) REQUIRE n.entity_id IS UNIQUE",
        "CREATE CONSTRAINT reg24_meta_id_uniq IF NOT EXISTS FOR (n:GraphReleaseMeta) REQUIRE n.meta_id IS UNIQUE",
      ];
      for (const c of constraints) {
        await session.run(c);
      }

      const chunk = <T>(arr: T[], size = 500): T[][] => {
        const out: T[][] = [];
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
        return out;
      };

      for (const batch of chunk(params.items.works)) {
        await session.run(
          `UNWIND $rows AS row
           MERGE (w:LegalWork {work_id: row.work_id})
           ON CREATE SET w += row`,
          { rows: batch }
        );
      }
      for (const batch of chunk(params.items.versions)) {
        await session.run(
          `UNWIND $rows AS row
           MERGE (v:LegalVersion {version_id: row.version_id})
           ON CREATE SET v += row
           WITH v, row
           MATCH (w:LegalWork {work_id: row.work_id})
           MERGE (w)-[:HAS_VERSION]->(v)`,
          { rows: batch }
        );
      }
      for (const batch of chunk(params.items.passages)) {
        await session.run(
          `UNWIND $rows AS row
           MERGE (p:LegalPassage {passage_id: row.passage_id})
           ON CREATE SET p += row
           WITH p, row
           MATCH (v:LegalVersion {version_id: row.version_id})
           MERGE (v)-[:HAS_PASSAGE]->(p)`,
          { rows: batch }
        );
      }
      for (const batch of chunk(params.items.entities)) {
        await session.run(
          `UNWIND $rows AS row
           MERGE (e:LegalGraphEntity {entity_id: row.entity_id})
           ON CREATE SET e += row`,
          { rows: batch }
        );
      }
      for (const batch of chunk(params.items.assertions)) {
        await session.run(
          `UNWIND $rows AS row
           MATCH (s:LegalWork {work_id: row.subject_id})
           OPTIONAL MATCH (ow:LegalWork {work_id: row.object_id})
           OPTIONAL MATCH (op:LegalPassage {passage_id: row.object_id})
           OPTIONAL MATCH (oe:LegalGraphEntity {entity_id: row.object_id})
           WITH s, coalesce(ow, op, oe) AS o, row
           WHERE o IS NOT NULL
           MERGE (s)-[r:LEGAL_ASSERTION {assertion_id: row.assertion_id}]->(o)
           ON CREATE SET r += row`,
          { rows: batch }
        );
      }

      // Operational release metadata updated independently of legal node/edge content
      await session.run(
        `MERGE (m:GraphReleaseMeta {meta_id: 'reg24.active_graph_release'})
         SET m.release_id = $release_id,
             m.manifest_id = $manifest_id,
             m.manifest_hash = $manifest_hash,
             m.corpus_fingerprint_sha256 = $corpus_fingerprint_sha256,
             m.graph_projection_json_sha256 = $graph_projection_json_sha256,
             m.last_run_id = $last_run_id,
             m.updated_at_utc = $updated_at_utc`,
        {
          ...params.release_meta,
          last_run_id: params.run_id,
          updated_at_utc: new Date().toISOString(),
        }
      );

      const legalNodesWritten =
        params.items.works.length +
        params.items.versions.length +
        params.items.passages.length +
        params.items.entities.length;
      return {
        legal_nodes_written: legalNodesWritten,
        legal_edges_written: params.items.assertions.length,
      };
    });
  }

  async queryControllingAssertionsReadOnly(params: {
    expected_release_id: string;
    expected_manifest_hash: string;
    seed_work_ids: string[];
  }) {
    try {
      return await this.withSession("READ", async (session) => {
        const metaRes = await session.run(
          "MATCH (m:GraphReleaseMeta {meta_id: 'reg24.active_graph_release'}) RETURN m LIMIT 1"
        );
        const dbName = String(metaRes.summary?.database?.name || this.database);
        const mp = (metaRes.records[0]?.get("m") as { properties?: Record<string, unknown> } | undefined)
          ?.properties;
        if (!mp) {
          throw new Error(
            `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: GraphReleaseMeta missing in database '${dbName}'.`
          );
        }
        const relId = String(mp.release_id || "");
        const mHash = String(mp.manifest_hash || "");
        if (relId !== params.expected_release_id || mHash !== params.expected_manifest_hash) {
          throw new Error(
            `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Manifest mismatch on '${dbName}' (expected ${params.expected_release_id}/${params.expected_manifest_hash}, got ${relId}/${mHash}). Silent fallback disabled.`
          );
        }

        const asrtRes = await session.run(
          `MATCH (s:LegalWork)-[r:LEGAL_ASSERTION]->(o)
           WHERE s.work_id IN $seeds
             AND r.review_state = 'ACCEPTED'
             AND r.scope = 'scope.platform.public'
           RETURN r.assertion_id AS assertion_id, r.subject_id AS subject_id, r.object_id AS object_id,
                  r.predicate AS predicate, r.review_state AS review_state, r.scope AS scope,
                  r.valid_from AS valid_from, r.valid_to AS valid_to, r.evidence_ids AS evidence_ids,
                  r.content_sha256 AS content_sha256
           UNION
           MATCH (s:LegalWork)-[r:LEGAL_ASSERTION]->(o:LegalWork)
           WHERE o.work_id IN $seeds
             AND r.review_state = 'ACCEPTED'
             AND r.scope = 'scope.platform.public'
           RETURN r.assertion_id AS assertion_id, r.subject_id AS subject_id, r.object_id AS object_id,
                  r.predicate AS predicate, r.review_state AS review_state, r.scope AS scope,
                  r.valid_from AS valid_from, r.valid_to AS valid_to, r.evidence_ids AS evidence_ids,
                  r.content_sha256 AS content_sha256`,
          { seeds: params.seed_work_ids }
        );
        const assertions: PlannedAssertionEdge[] = asrtRes.records.map((r) => ({
          assertion_id: String(r.get("assertion_id")),
          subject_id: String(r.get("subject_id")),
          object_id: String(r.get("object_id")),
          predicate: String(r.get("predicate")),
          review_state: String(r.get("review_state")),
          scope: String(r.get("scope")),
          valid_from: r.get("valid_from") ? String(r.get("valid_from")) : null,
          valid_to: r.get("valid_to") ? String(r.get("valid_to")) : null,
          evidence_ids: Array.isArray(r.get("evidence_ids")) ? (r.get("evidence_ids") as string[]) : [],
          content_sha256: String(r.get("content_sha256") || ""),
        }));

        const workIds = Array.from(
          new Set([
            ...params.seed_work_ids,
            ...assertions.map((a) => a.subject_id),
            ...assertions.map((a) => a.object_id),
          ])
        );
        const verRes = await session.run(
          `MATCH (v:LegalVersion) WHERE v.work_id IN $wids RETURN v`,
          { wids: workIds }
        );
        const versionsByWorkId: Record<string, PlannedVersionNode[]> = {};
        for (const r of verRes.records) {
          const vp = (r.get("v") as { properties: Record<string, unknown> }).properties;
          const vNode: PlannedVersionNode = {
            version_id: String(vp.version_id),
            work_id: String(vp.work_id),
            draft_or_enacted_status: vp.draft_or_enacted_status ? String(vp.draft_or_enacted_status) : null,
            publication_date: vp.publication_date ? String(vp.publication_date) : null,
            valid_from: vp.valid_from ? String(vp.valid_from) : null,
            valid_to: vp.valid_to ? String(vp.valid_to) : null,
            applicability_basis: vp.applicability_basis ? String(vp.applicability_basis) : null,
            amendment_ledger_sha256: String(vp.amendment_ledger_sha256 || ""),
            legal_applicability_json: String(vp.legal_applicability_json || "[]"),
            content_sha256: String(vp.content_sha256 || ""),
          };
          if (!versionsByWorkId[vNode.work_id]) versionsByWorkId[vNode.work_id] = [];
          versionsByWorkId[vNode.work_id].push(vNode);
        }

        const psgRes = await session.run(
          `MATCH (p:LegalPassage) WHERE p.work_id IN $wids RETURN p`,
          { wids: workIds }
        );
        const passagesById: Record<string, PlannedPassageNode> = {};
        for (const r of psgRes.records) {
          const pp = (r.get("p") as { properties: Record<string, unknown> }).properties;
          passagesById[String(pp.passage_id)] = {
            passage_id: String(pp.passage_id),
            work_id: String(pp.work_id),
            version_id: String(pp.version_id),
            statement_role: String(pp.statement_role),
            scope: String(pp.scope),
            eligible_for_publication: Boolean(pp.eligible_for_publication),
            origin_uri: pp.origin_uri ? String(pp.origin_uri) : null,
            artifact_id: pp.artifact_id ? String(pp.artifact_id) : null,
            structural_path_json: String(pp.structural_path_json || "[]"),
            exact_text_sha256: String(pp.exact_text_sha256 || ""),
            exact_text: String(pp.exact_text || ""),
            content_sha256: String(pp.content_sha256 || ""),
          };
        }

        return {
          server_database_name: dbName,
          release_meta: {
            release_id: relId,
            manifest_id: String(mp.manifest_id || ""),
            manifest_hash: mHash,
            corpus_fingerprint_sha256: String(mp.corpus_fingerprint_sha256 || ""),
            graph_projection_json_sha256: String(mp.graph_projection_json_sha256 || ""),
            last_run_id: mp.last_run_id ? String(mp.last_run_id) : null,
          },
          assertions,
          versions_by_work_id: versionsByWorkId,
          passages_by_id: passagesById,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503")) throw err;
      throw new Error(
        `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Live Neo4j staging query failed (${msg}). Silent fallback to packaged graph is prohibited.`
      );
    }
  }
}
