/**
 * REG24 Batch 2 Route A (Step 3) — Live Read-Only Neo4j GraphRAG Adapter,
 * 3-Mode Controlled Comparison (`graph_off` | `rc8_packaged_graph` | `live_neo4j_aura`),
 * Effective-Date Version Negative Control, and Fail-Closed Unavailability Guard.
 *
 * INVARIANTS:
 * - Runtime uses a strictly READ-ONLY identity (`allowWrites: false`, `neo4j.session.READ`).
 * - NEVER silently substitutes `rel.B01.rc8_graph.json.gz` when `mode === "live_neo4j_aura"`
 *   and Neo4j is unavailable or manifest-mismatched -> fails explicitly with
 *   `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503`.
 * - Does NOT alter Batch 1 model, prompts, ranking weights, or reranker configuration.
 * - Logs full traversal provenance: actual backend, assertion_id, predicate, both endpoints,
 *   admitted passage_id, effective version_id, effective-date filter outcome, and presence in
 *   the final evidence packet.
 */

import { DurableKnowledgeStore } from "../knowledge/store";
import { loadGraphProjectionSnapshot } from "../knowledge/projections";
import { retrieveAuthorizedKnowledge } from "../knowledge/retrieval";
import { getUnifiedCitationLedgerView } from "../knowledge/claim-traceability-engine";
import {
  CLEARED_STANDARD_RATE_VAT_DECREES,
  evaluateVatCitationEligibility,
  isGraphAssertionEligibleForTraversal,
} from "../knowledge/vat-citation-eligibility";
import type { Actor, LegalVersion, Passage } from "../knowledge/contracts";
import {
  LiveNeo4jBoltStagingAdapter,
  RETRIEVAL_CONTROLLING_PREDICATES,
  type Neo4jStagingTargetAdapter,
  type PlannedAssertionEdge,
  type PlannedPassageNode,
  type PlannedVersionNode,
} from "./rc8-neo4j-staging-importer";

export type ControlledGraphBackendMode =
  | "graph_off"
  | "rc8_packaged_graph"
  | "live_neo4j_aura";

export interface GraphTraversalProvenanceRecord {
  actual_graph_backend: ControlledGraphBackendMode;
  assertion_id: string;
  predicate: string;
  subject_work_id: string;
  object_work_id: string;
  admitted_passage_id: string | null;
  effective_version_id: string | null;
  valid_from: string | null;
  valid_to: string | null;
  excluded_by_effective_date: boolean;
  exclusion_reason: string | null;
  present_in_final_evidence_packet: boolean;
}

export interface ControlledThreeModeRunReceipt {
  actual_graph_backend: ControlledGraphBackendMode;
  server_database_name: string | null;
  release_id: string;
  manifest_hash: string;
  applicable_date: string | null;
  lexical_seed_passage_ids: string[];
  lexical_seed_work_ids: string[];
  traversals: GraphTraversalProvenanceRecord[];
  admitted_graph_passages_absent_from_lexical_shortlist: Array<{
    passage_id: string;
    work_id: string;
    version_id: string;
    assertion_id: string;
    predicate: string;
    origin_uri: string | null;
  }>;
  final_evidence_passage_ids: string[];
  final_evidence_work_ids: string[];
  silent_fallback_used: false;
}

function isDateWithinEffectiveInterval(
  applicableDate: string | null,
  validFrom: string | null,
  validTo: string | null
): { ok: boolean; reason: string | null } {
  if (!applicableDate) return { ok: true, reason: null };
  if (validFrom && applicableDate < validFrom) {
    return {
      ok: false,
      reason: `applicable_date (${applicableDate}) < valid_from (${validFrom})`,
    };
  }
  if (validTo && applicableDate > validTo) {
    return {
      ok: false,
      reason: `applicable_date (${applicableDate}) > valid_to (${validTo})`,
    };
  }
  return { ok: true, reason: null };
}

/**
 * Legal-cleared Slice 1 temporary VAT decree effective-date windows (strictly derived from
 * shared `vat-citation-eligibility.ts` — quarantined RD 646 is NEVER included).
 */
const VERIFIED_TEMPORARY_DECREE_WINDOWS: Record<
  string,
  { valid_from: string; valid_to: string }
> = Object.fromEntries(
  CLEARED_STANDARD_RATE_VAT_DECREES.map((d) => [
    d.work_id,
    { valid_from: d.effective_from, valid_to: d.effective_to },
  ])
);

function resolveEffectiveBoundsForWorkVersion(
  workId: string,
  version: { valid_from: string | null; valid_to: string | null } | null,
  edge: { valid_from: string | null; valid_to: string | null }
): { valid_from: string | null; valid_to: string | null } {
  const known = VERIFIED_TEMPORARY_DECREE_WINDOWS[workId];
  return {
    valid_from: version?.valid_from || edge.valid_from || known?.valid_from || null,
    valid_to: version?.valid_to || edge.valid_to || known?.valid_to || null,
  };
}

export function createReadOnlyRuntimeNeo4jAdapterFromEnv(): LiveNeo4jBoltStagingAdapter {
  const uri = (process.env.REG24_NEO4J_READONLY_URI || "").trim();
  const username = (process.env.REG24_NEO4J_READONLY_USERNAME || "").trim();
  const password = (process.env.REG24_NEO4J_READONLY_PASSWORD || "").trim();
  const database = (process.env.REG24_NEO4J_READONLY_DATABASE || "neo4j").trim();
  if (!uri || !username || !password) {
    throw new Error(
      "LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503: Read-only runtime Neo4j env vars (REG24_NEO4J_READONLY_URI/USERNAME/PASSWORD) are not configured. Silent fallback to packaged graph is prohibited."
    );
  }
  return new LiveNeo4jBoltStagingAdapter({
    uri,
    username,
    password,
    database,
    allowWrites: false,
  });
}

/**
 * Runs one controlled retrieval pass using IDENTICAL lexical seeds across:
 *   1. `graph_off`
 *   2. `rc8_packaged_graph`
 *   3. `live_neo4j_aura`
 *
 * When `mode === "live_neo4j_aura"`, fails closed with `LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503`
 * on any outage or manifest mismatch — NEVER silently falls back to `rc8_packaged_graph`.
 */
export async function executeControlledGraphRetrievalMode(params: {
  store: DurableKnowledgeStore;
  release_id: string;
  question: string;
  actor: Actor;
  applicable_date: string | null;
  mode: ControlledGraphBackendMode;
  max_lexical_seeds?: number;
  /** Optional explicit lexical seed shortlist to guarantee 100% identical seeds across all 3 modes */
  fixed_lexical_seed_passage_ids?: string[];
  live_neo4j_adapter?: Neo4jStagingTargetAdapter;
}): Promise<ControlledThreeModeRunReceipt> {
  const st = params.store.getState();
  const citationView = getUnifiedCitationLedgerView(params.store, params.release_id);
  const rel = st.releases[params.release_id];
  if (!rel) {
    throw new Error(`PINNED_RELEASE_NOT_FOUND_500: Release '${params.release_id}' not found.`);
  }
  const expectedManifestHash = rel.manifest_hash;
  const maxSeeds = params.max_lexical_seeds ?? 6;

  // 1. Compute (or reuse) the exact lexical-only seed shortlist (identical across all 3 modes!)
  // Filter seeds through shared VAT citation & publication eligibility BEFORE graph traversal!
  let lexicalSeedPassages: Passage[];
  if (params.fixed_lexical_seed_passage_ids && params.fixed_lexical_seed_passage_ids.length > 0) {
    lexicalSeedPassages = params.fixed_lexical_seed_passage_ids
      .map((pid) => st.passages[pid])
      .filter((p): p is Passage => Boolean(p))
      .filter((p) => {
        if (citationView.passages[p.passage_id]?.eligible_for_publication === false) return false;
        return evaluateVatCitationEligibility({
          work_id: p.work_id,
          version_id: p.version_id,
          passage_id: p.passage_id,
          resolved_tax_point_iso: params.applicable_date,
          allow_all_cleared_when_tax_point_missing: true,
        }).eligible;
      });
  } else {
    const lexBundle = retrieveAuthorizedKnowledge(params.store, {
      question: params.question,
      release_id: params.release_id,
      actor: params.actor,
      applicable_date: params.applicable_date,
      strategy: "exact_lexical",
      max_passages: maxSeeds,
      require_pinned_projections: false,
    });
    lexicalSeedPassages = lexBundle.top_hits.map((h) => h.passage);
  }

  const lexicalSeedPassageIds = lexicalSeedPassages.map((p) => p.passage_id);
  const lexicalSeedPassageSet = new Set(lexicalSeedPassageIds);
  const lexicalSeedWorkIds = Array.from(new Set(lexicalSeedPassages.map((p) => p.work_id)));
  const lexicalSeedWorkSet = new Set(lexicalSeedWorkIds);

  if (params.mode === "graph_off") {
    return {
      actual_graph_backend: "graph_off",
      server_database_name: null,
      release_id: params.release_id,
      manifest_hash: expectedManifestHash,
      applicable_date: params.applicable_date,
      lexical_seed_passage_ids: lexicalSeedPassageIds,
      lexical_seed_work_ids: lexicalSeedWorkIds,
      traversals: [],
      admitted_graph_passages_absent_from_lexical_shortlist: [],
      final_evidence_passage_ids: [...lexicalSeedPassageIds],
      final_evidence_work_ids: [...lexicalSeedWorkIds],
      silent_fallback_used: false,
    };
  }

  // 2. Fetch cross-document controlling assertions from the selected backend (NO silent fallback!)
  let serverDbName: string | null = null;
  let candidateAssertions: PlannedAssertionEdge[] = [];
  let versionsByWorkId: Record<string, Array<{ version_id: string; valid_from: string | null; valid_to: string | null }>> = {};
  let eligiblePassagesByWorkId: Record<string, Array<{ passage_id: string; version_id: string; work_id: string; origin_uri: string | null; eligible: boolean }>> = {};

  if (params.mode === "rc8_packaged_graph") {
    const diskGraph = loadGraphProjectionSnapshot(params.store, params.release_id);
    if (!diskGraph) {
      throw new Error(
        `PROJECTION_ARTIFACT_MISSING_OR_INCOMPATIBLE_503: Packaged graph snapshot missing or mismatched for '${params.release_id}'.`
      );
    }
    const relPassages = params.store.getPassagesForRelease(params.release_id);
    for (const p of relPassages) {
      const citPsg = citationView.passages[p.passage_id];
      const vatElig = evaluateVatCitationEligibility({
        work_id: p.work_id,
        version_id: p.version_id,
        passage_id: p.passage_id,
        resolved_tax_point_iso: params.applicable_date,
        allow_all_cleared_when_tax_point_missing: true,
      });
      const psgEligible = citPsg?.eligible_for_publication !== false && vatElig.eligible;
      if (!eligiblePassagesByWorkId[p.work_id]) eligiblePassagesByWorkId[p.work_id] = [];
      eligiblePassagesByWorkId[p.work_id].push({
        passage_id: p.passage_id,
        version_id: p.version_id,
        work_id: p.work_id,
        origin_uri: p.real_locator?.origin_uri || null,
        eligible: psgEligible,
      });
    }
    for (const v of Object.values(st.versions) as LegalVersion[]) {
      if (!versionsByWorkId[v.work_id]) versionsByWorkId[v.work_id] = [];
      const app0 = v.legal_applicability?.[0];
      versionsByWorkId[v.work_id].push({
        version_id: v.version_id,
        valid_from: app0?.valid_from || null,
        valid_to: app0?.valid_to || null,
      });
    }
    for (const e of diskGraph.edges) {
      const asrt = st.assertions[e.assertion_id];
      if (!asrt || asrt.state !== "ACCEPTED" || e.scope !== "scope.platform.public") continue;
      if (!RETRIEVAL_CONTROLLING_PREDICATES.has(e.predicate)) continue;
      const graphElig = isGraphAssertionEligibleForTraversal({
        assertion_id: e.assertion_id,
        subject_work_id: e.subject,
        object_work_id: e.object,
        predicate: e.predicate,
        state: asrt.state,
        verification_state: citationView.graph_assertions[e.assertion_id]?.verification_state ?? null,
      });
      if (!graphElig.eligible) continue;
      if (lexicalSeedWorkSet.has(e.subject) || lexicalSeedWorkSet.has(e.object)) {
        candidateAssertions.push({
          assertion_id: e.assertion_id,
          subject_id: e.subject,
          object_id: e.object,
          predicate: e.predicate,
          review_state: asrt.state,
          scope: e.scope,
          valid_from: e.valid_from || null,
          valid_to: e.valid_to || null,
          evidence_ids: e.evidence_ids || [],
          content_sha256: "",
        });
      }
    }
  } else if (params.mode === "live_neo4j_aura") {
    const adapter = params.live_neo4j_adapter ?? createReadOnlyRuntimeNeo4jAdapterFromEnv();
    // Throws explicit LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503 on outage or mismatch — NEVER falls back!
    const liveRes = await adapter.queryControllingAssertionsReadOnly({
      expected_release_id: params.release_id,
      expected_manifest_hash: expectedManifestHash,
      seed_work_ids: lexicalSeedWorkIds,
    });
    serverDbName = liveRes.server_database_name;
    candidateAssertions = liveRes.assertions.filter(
      (a) =>
        RETRIEVAL_CONTROLLING_PREDICATES.has(a.predicate) &&
        isGraphAssertionEligibleForTraversal({
          assertion_id: a.assertion_id,
          subject_work_id: a.subject_id,
          object_work_id: a.object_id,
          predicate: a.predicate,
          state: a.review_state,
          verification_state:
            citationView.graph_assertions[a.assertion_id]?.verification_state ?? null,
        }).eligible
    );
    for (const [wid, vers] of Object.entries(liveRes.versions_by_work_id) as Array<
      [string, PlannedVersionNode[]]
    >) {
      versionsByWorkId[wid] = vers.map((v) => ({
        version_id: v.version_id,
        valid_from: v.valid_from,
        valid_to: v.valid_to,
      }));
    }
    for (const psg of Object.values(liveRes.passages_by_id) as PlannedPassageNode[]) {
      const citPsg = citationView.passages[psg.passage_id];
      const vatElig = evaluateVatCitationEligibility({
        work_id: psg.work_id,
        version_id: psg.version_id,
        passage_id: psg.passage_id,
        resolved_tax_point_iso: params.applicable_date,
        allow_all_cleared_when_tax_point_missing: true,
      });
      const psgEligible =
        psg.eligible_for_publication &&
        citPsg?.eligible_for_publication !== false &&
        vatElig.eligible;
      if (!eligiblePassagesByWorkId[psg.work_id]) eligiblePassagesByWorkId[psg.work_id] = [];
      eligiblePassagesByWorkId[psg.work_id].push({
        passage_id: psg.passage_id,
        version_id: psg.version_id,
        work_id: psg.work_id,
        origin_uri: psg.origin_uri,
        eligible: psgEligible,
      });
    }
  }

  // 3. Traverse cross-document edges with strict effective-date filtering & full provenance logging
  const finalPassageIds = new Set<string>(lexicalSeedPassageIds);
  const finalWorkIds = new Set<string>(lexicalSeedWorkIds);
  const traversals: GraphTraversalProvenanceRecord[] = [];
  const newlyAdmittedAbsentFromLexical: ControlledThreeModeRunReceipt["admitted_graph_passages_absent_from_lexical_shortlist"] =
    [];

  // Deterministic ordering by assertion_id so packaged & live Neo4j runs compare cleanly
  candidateAssertions.sort((a, b) => a.assertion_id.localeCompare(b.assertion_id));

  for (const a of candidateAssertions) {
    // Identify the target work across the edge that brings in new cross-document legal authority
    const targetWorkId = lexicalSeedWorkSet.has(a.subject_id) ? a.object_id : a.subject_id;
    const targetPsgs = (eligiblePassagesByWorkId[targetWorkId] || []).filter((p) => p.eligible);
    if (targetPsgs.length === 0) continue;

    const targetVersions = versionsByWorkId[targetWorkId] || [];
    const primaryPsg = targetPsgs[0];
    const matchedVer =
      targetVersions.find((v) => v.version_id === primaryPsg.version_id) || targetVersions[0] || null;

    const bounds = resolveEffectiveBoundsForWorkVersion(targetWorkId, matchedVer, {
      valid_from: a.valid_from,
      valid_to: a.valid_to,
    });
    const dateCheck = isDateWithinEffectiveInterval(
      params.applicable_date,
      bounds.valid_from,
      bounds.valid_to
    );

    if (!dateCheck.ok) {
      // Effective-date negative control: edge exists in legal history, but wrong version MUST NOT enter packet!
      traversals.push({
        actual_graph_backend: params.mode,
        assertion_id: a.assertion_id,
        predicate: a.predicate,
        subject_work_id: a.subject_id,
        object_work_id: a.object_id,
        admitted_passage_id: null,
        effective_version_id: matchedVer?.version_id || primaryPsg.version_id,
        valid_from: bounds.valid_from,
        valid_to: bounds.valid_to,
        excluded_by_effective_date: true,
        exclusion_reason: dateCheck.reason,
        present_in_final_evidence_packet: false,
      });
      continue;
    }

    const wasAbsentFromLexical = !lexicalSeedPassageSet.has(primaryPsg.passage_id);
    finalPassageIds.add(primaryPsg.passage_id);
    finalWorkIds.add(targetWorkId);

    traversals.push({
      actual_graph_backend: params.mode,
      assertion_id: a.assertion_id,
      predicate: a.predicate,
      subject_work_id: a.subject_id,
      object_work_id: a.object_id,
      admitted_passage_id: primaryPsg.passage_id,
      effective_version_id: primaryPsg.version_id,
      valid_from: bounds.valid_from,
      valid_to: bounds.valid_to,
      excluded_by_effective_date: false,
      exclusion_reason: null,
      present_in_final_evidence_packet: finalPassageIds.has(primaryPsg.passage_id),
    });

    if (wasAbsentFromLexical) {
      newlyAdmittedAbsentFromLexical.push({
        passage_id: primaryPsg.passage_id,
        work_id: targetWorkId,
        version_id: primaryPsg.version_id,
        assertion_id: a.assertion_id,
        predicate: a.predicate,
        origin_uri: primaryPsg.origin_uri,
      });
    }
  }

  return {
    actual_graph_backend: params.mode,
    server_database_name: serverDbName,
    release_id: params.release_id,
    manifest_hash: expectedManifestHash,
    applicable_date: params.applicable_date,
    lexical_seed_passage_ids: lexicalSeedPassageIds,
    lexical_seed_work_ids: lexicalSeedWorkIds,
    traversals,
    admitted_graph_passages_absent_from_lexical_shortlist: newlyAdmittedAbsentFromLexical,
    final_evidence_passage_ids: Array.from(finalPassageIds),
    final_evidence_work_ids: Array.from(finalWorkIds),
    silent_fallback_used: false,
  };
}
