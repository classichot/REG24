import { describe, expect, it } from "vitest";
import * as path from "node:path";
import { DurableKnowledgeStore } from "../../src/core/knowledge/store";
import {
  assertNotForbiddenLegacyAura,
  buildRc8Neo4jProjectionPlan,
  InMemoryNeo4jStagingAdapter,
  runRc8StagingImport,
  validateAndComputeDryRunDiff,
} from "../../src/core/graph/rc8-neo4j-staging-importer";
import { executeControlledGraphRetrievalMode } from "../../src/core/graph/live-neo4j-runtime-graph";
import type { Actor } from "../../src/core/knowledge/contracts";

const RC8_STORE_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");

const PUBLIC_SYNTH_ACTOR: Actor = {
  actor_id: "qa.route_a.synthetic@reg24.th",
  role: "reader",
  tenant_id: "PUBLIC",
  authorized_scopes: ["scope.platform.public"],
  csrf_verified: true,
};

describe("Batch 2 Route A — Step 2 (RC8 Neo4j Import, Dry-Run Diff & 2-Run Idempotency) + Step 3 (3-Mode Live GraphRAG & Fail-Closed)", () => {
  it("Step 1/2: refuses legacy Aura 374f4f7e and verifies RC8 artifact pairing + exact projection-vs-runtime delta", () => {
    expect(() => assertNotForbiddenLegacyAura("neo4j+s://374f4f7e.databases.neo4j.io")).toThrow(
      /FORBIDDEN_LEGACY_AURA_374F4F7E/
    );

    const plan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8");
    expect(plan.source_verification.ok).toBe(true);
    expect(plan.source_verification.receipt_checksum_matched).toBe(true);
    expect(plan.source_verification.corpus_integrity.ok).toBe(true);
    expect(plan.corpus_fingerprint_sha256).toBe(
      "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2"
    );
    expect(plan.excluded_non_public_or_matter_count).toBe(0);

    // Exact explained delta: 5,071 projection works vs 5,070 runtime-eligible docs (-1 work, -8 passages)
    const delta = plan.source_verification.projection_vs_runtime_delta;
    expect(delta.projection_works).toBe(5071);
    expect(delta.runtime_eligible_documents).toBe(5070);
    expect(delta.delta_works).toBe(1);
    expect(delta.projection_passages).toBe(11791);
    expect(delta.runtime_eligible_passages).toBe(11783);
    expect(delta.delta_passages).toBe(8);
    expect(delta.ineligible_work_ids).toEqual(["work.th.rd.gk_0706_10072_2005_d0f2527d"]);
    expect(delta.ineligible_passage_ids.length).toBe(8);
  });

  it("Step 2: dry-run diff rejects orphaned endpoints, missing controlling-edge evidence, conflicting content under existing ID, and disallowed matter data", async () => {
    const subset = new Set<string>([
      "prov.th.rc.80",
      "subreg.th.rc.royal_decree.799",
      "subreg.th.rc.royal_decree.807",
    ]);
    const plan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8", {
      filterWorkIds: subset,
    });
    const target = new InMemoryNeo4jStagingAdapter("staging_negative_controls");

    // 1. Orphaned endpoint rejection
    const orphanPlan = {
      ...plan,
      assertions: new Map(plan.assertions),
    };
    orphanPlan.assertions.set("asrt.bad.orphan", {
      assertion_id: "asrt.bad.orphan",
      subject_id: "prov.th.rc.80",
      object_id: "work.th.nonexistent.999999",
      predicate: "CITES",
      review_state: "ACCEPTED",
      scope: "scope.platform.public",
      valid_from: null,
      valid_to: null,
      evidence_ids: Array.from(plan.passages.keys()).slice(0, 1),
      content_sha256: "abc",
    });
    const orphanDiff = validateAndComputeDryRunDiff(orphanPlan, await target.readCurrentSnapshot());
    expect(orphanDiff.ok).toBe(false);
    expect(orphanDiff.blocking_errors.some((e) => e.code === "ORPHANED_ASSERTION_ENDPOINT")).toBe(true);

    // 2. Missing evidence for retrieval-controlling relationship rejection
    const noEvPlan = {
      ...plan,
      assertions: new Map(plan.assertions),
    };
    noEvPlan.assertions.set("asrt.bad.no_evidence", {
      assertion_id: "asrt.bad.no_evidence",
      subject_id: "subreg.th.rc.royal_decree.799",
      object_id: "prov.th.rc.80",
      predicate: "MADE_UNDER",
      review_state: "ACCEPTED",
      scope: "scope.platform.public",
      valid_from: null,
      valid_to: null,
      evidence_ids: [],
      content_sha256: "def",
    });
    const noEvDiff = validateAndComputeDryRunDiff(noEvPlan, await target.readCurrentSnapshot());
    expect(noEvDiff.ok).toBe(false);
    expect(
      noEvDiff.blocking_errors.some((e) => e.code === "MISSING_EVIDENCE_FOR_CONTROLLING_EDGE")
    ).toBe(true);

    // 3. Conflicting content under existing stable ID rejection
    await runRc8StagingImport({
      plan,
      target,
      run_id: "run.seed.conflict_check",
      dry_run: false,
    });
    const conflictPlan = {
      ...plan,
      works: new Map(plan.works),
    };
    const origWork = conflictPlan.works.get("prov.th.rc.80")!;
    conflictPlan.works.set("prov.th.rc.80", {
      ...origWork,
      title_th: "TAMPERED TITLE",
      content_sha256: "tampered_hash_000",
    });
    const conflictDiff = validateAndComputeDryRunDiff(
      conflictPlan,
      await target.readCurrentSnapshot()
    );
    expect(conflictDiff.ok).toBe(false);
    expect(
      conflictDiff.blocking_errors.some((e) => e.code === "CONFLICTING_CONTENT_UNDER_EXISTING_ID")
    ).toBe(true);

    // 4. Disallowed client matter data rejection
    const matterPlan = {
      ...plan,
      works: new Map(plan.works),
    };
    matterPlan.works.set("matter.client.secret_1", {
      work_id: "matter.client.secret_1",
      type: "MatterAttachment",
      title_th: "Confidential client memo",
      official_identifier: null,
      access_scope: "scope.tenant.client_a",
      eligible_for_citation: false,
      content_sha256: "sec",
    });
    const matterDiff = validateAndComputeDryRunDiff(matterPlan, await target.readCurrentSnapshot());
    expect(matterDiff.ok).toBe(false);
    expect(
      matterDiff.blocking_errors.some((e) => e.code === "DISALLOWED_MATTER_OR_NONPUBLIC_DATA")
    ).toBe(true);
  });

  it("Step 2: executes full RC8 two-run distinct-run_id idempotent import + deep reconciliation (0 legal mutations & 0 duplicates on Run 2)", async () => {
    const plan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8");
    const target = new InMemoryNeo4jStagingAdapter("staging_rc8_full");

    const run1 = await runRc8StagingImport({
      plan,
      target,
      run_id: "run.rc8.full.1",
      dry_run: false,
    });
    expect(run1.blocking_errors).toEqual([]);
    expect(run1.reconciliation?.ok).toBe(true);
    expect(run1.reconciliation?.checked_counts.works).toBe(5071);
    expect(run1.reconciliation?.checked_counts.assertions).toBe(43166);
    expect(run1.reconciliation?.duplicates_detected).toBe(0);
    expect(run1.legal_edges_mutated).toBe(43166);

    // Run 2 with a DISTINCT run_id — must reach full reconciliation and mutate 0 legal content!
    const run2 = await runRc8StagingImport({
      plan,
      target,
      run_id: "run.rc8.full.2_distinct",
      dry_run: false,
    });
    expect(run2.run_id).toBe("run.rc8.full.2_distinct");
    expect(run2.blocking_errors).toEqual([]);
    expect(run2.reconciliation?.ok).toBe(true);
    expect(run2.legal_nodes_mutated).toBe(0);
    expect(run2.legal_edges_mutated).toBe(0);
    expect(run2.duplicates_created).toBe(0);
    expect(run2.dry_run_diff.works_unchanged).toBe(5071);
    expect(run2.dry_run_diff.assertions_unchanged).toBe(43166);
    expect(target.runAuditHistory).toEqual(["run.rc8.full.1", "run.rc8.full.2_distinct"]);
  }, 30000);

  it("Step 3: proves 3-mode GraphRAG parity (graph_off vs rc8_packaged_graph vs live_neo4j_aura), effective-date negative control, and fail-closed outage/mismatch", async () => {
    const store = new DurableKnowledgeStore(RC8_STORE_DIR);
    const plan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8");
    const liveAdapter = new InMemoryNeo4jStagingAdapter("staging_aura_sim");
    await runRc8StagingImport({
      plan,
      target: liveAdapter,
      run_id: "run.step3.seed",
      dry_run: false,
    });

    // Public synthetic VAT case anchored on lexical seed prov.th.rc.80 ONLY (RD 799 & RD 807 absent from lexical seed!)
    const s80Passage = store
      .getPassagesForRelease("rel.B01.rc8")
      .find((p) => p.work_id === "prov.th.rc.80");
    expect(s80Passage).toBeTruthy();
    const fixedSeeds = [s80Passage!.passage_id];
    const question = "อัตราภาษีมูลค่าเพิ่มตามประมวลรัษฎากร มาตรา 80 ณ วันที่ 30 กันยายน 2569";

    // Mode 1: graph_off -> ONLY lexical seed prov.th.rc.80, NO RD 799!
    const resOff = await executeControlledGraphRetrievalMode({
      store,
      release_id: "rel.B01.rc8",
      question,
      actor: PUBLIC_SYNTH_ACTOR,
      applicable_date: "2026-09-30",
      mode: "graph_off",
      fixed_lexical_seed_passage_ids: fixedSeeds,
    });
    expect(resOff.actual_graph_backend).toBe("graph_off");
    expect(resOff.final_evidence_work_ids).toEqual(["prov.th.rc.80"]);
    expect(resOff.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.799");

    // Mode 2: rc8_packaged_graph -> admits RD 799 via verified MADE_UNDER edge, excludes RD 646 & RD 807 by effective date!
    const resPackaged = await executeControlledGraphRetrievalMode({
      store,
      release_id: "rel.B01.rc8",
      question,
      actor: PUBLIC_SYNTH_ACTOR,
      applicable_date: "2026-09-30",
      mode: "rc8_packaged_graph",
      fixed_lexical_seed_passage_ids: fixedSeeds,
    });
    expect(resPackaged.actual_graph_backend).toBe("rc8_packaged_graph");
    expect(resPackaged.final_evidence_work_ids).toContain("subreg.th.rc.royal_decree.799");
    expect(resPackaged.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.807");
    expect(resPackaged.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.646");

    // Mode 3: live_neo4j_aura -> identical controlling passage admitted with full traversal provenance!
    const resLive = await executeControlledGraphRetrievalMode({
      store,
      release_id: "rel.B01.rc8",
      question,
      actor: PUBLIC_SYNTH_ACTOR,
      applicable_date: "2026-09-30",
      mode: "live_neo4j_aura",
      fixed_lexical_seed_passage_ids: fixedSeeds,
      live_neo4j_adapter: liveAdapter,
    });
    expect(resLive.actual_graph_backend).toBe("live_neo4j_aura");
    expect(resLive.server_database_name).toBe("staging_aura_sim");
    expect(resLive.silent_fallback_used).toBe(false);
    expect(resLive.final_evidence_work_ids).toContain("subreg.th.rc.royal_decree.799");
    expect(resLive.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.807");
    expect(resLive.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.646");

    // Verify full structured traversal log for RD 799 (admitted) and RD 807 / RD 646 (negative-control excluded!)
    const rd799Trav = resLive.traversals.find(
      (t) => t.subject_work_id === "subreg.th.rc.royal_decree.799" && t.predicate === "MADE_UNDER"
    );
    expect(rd799Trav).toBeTruthy();
    expect(rd799Trav!.assertion_id).toBe("asrt.rc6.3e55095ea0626b");
    expect(rd799Trav!.object_work_id).toBe("prov.th.rc.80");
    expect(rd799Trav!.admitted_passage_id).toBeTruthy();
    expect(rd799Trav!.effective_version_id).toBeTruthy();
    expect(rd799Trav!.excluded_by_effective_date).toBe(false);
    expect(rd799Trav!.present_in_final_evidence_packet).toBe(true);

    const rd807NegTrav = resLive.traversals.find(
      (t) => t.subject_work_id === "subreg.th.rc.royal_decree.807" && t.predicate === "MADE_UNDER"
    );
    expect(rd807NegTrav).toBeTruthy();
    expect(rd807NegTrav!.excluded_by_effective_date).toBe(true);
    expect(rd807NegTrav!.present_in_final_evidence_packet).toBe(false);

    // Flip boundary date to 2026-10-01 -> RD 807 admitted, RD 799 excluded!
    const resLiveOct1 = await executeControlledGraphRetrievalMode({
      store,
      release_id: "rel.B01.rc8",
      question: "อัตราภาษีมูลค่าเพิ่มตามประมวลรัษฎากร มาตรา 80 ณ วันที่ 1 ตุลาคม 2569",
      actor: PUBLIC_SYNTH_ACTOR,
      applicable_date: "2026-10-01",
      mode: "live_neo4j_aura",
      fixed_lexical_seed_passage_ids: fixedSeeds,
      live_neo4j_adapter: liveAdapter,
    });
    expect(resLiveOct1.final_evidence_work_ids).toContain("subreg.th.rc.royal_decree.807");
    expect(resLiveOct1.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.799");

    // Parity check between rc8_packaged_graph and live_neo4j_aura on 2026-09-30
    expect(new Set(resLive.final_evidence_work_ids)).toEqual(
      new Set(resPackaged.final_evidence_work_ids)
    );

    // Fail-closed test 1: Simulated Neo4j outage MUST throw 503 (zero silent fallback to packaged graph!)
    liveAdapter.simulatedOutage = true;
    await expect(
      executeControlledGraphRetrievalMode({
        store,
        release_id: "rel.B01.rc8",
        question,
        actor: PUBLIC_SYNTH_ACTOR,
        applicable_date: "2026-09-30",
        mode: "live_neo4j_aura",
        fixed_lexical_seed_passage_ids: fixedSeeds,
        live_neo4j_adapter: liveAdapter,
      })
    ).rejects.toThrow(/LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503/);
    liveAdapter.simulatedOutage = false;

    // Fail-closed test 2: Manifest mismatch MUST throw 503 (zero silent fallback!)
    liveAdapter.simulatedManifestOverride = "stale_mismatched_manifest_hash_999";
    await expect(
      executeControlledGraphRetrievalMode({
        store,
        release_id: "rel.B01.rc8",
        question,
        actor: PUBLIC_SYNTH_ACTOR,
        applicable_date: "2026-09-30",
        mode: "live_neo4j_aura",
        fixed_lexical_seed_passage_ids: fixedSeeds,
        live_neo4j_adapter: liveAdapter,
      })
    ).rejects.toThrow(/LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503/);
  }, 30000);

  it("Step 4.2: shared provision reimport (prov.th.rc.80/1) preserves all Batch 1 ruling citations with 0 duplicate nodes, passages, or edges", async () => {
    const plan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8");
    const target = new InMemoryNeo4jStagingAdapter("staging_shared_prov_reimport");

    // Seed full RC8
    await runRc8StagingImport({
      plan,
      target,
      run_id: "run.rc8.base",
      dry_run: false,
    });

    const b01RulingEdgesToS80_1Before = Array.from(target.assertions.values()).filter(
      (a) => a.object_id === "prov.th.rc.80/1" && a.predicate === "INTERPRETS"
    );
    expect(b01RulingEdgesToS80_1Before.length).toBeGreaterThan(20);
    const worksCountBefore = target.works.size;
    const passagesCountBefore = target.passages.size;
    const assertionsCountBefore = target.assertions.size;

    // Reimport ONLY shared provision prov.th.rc.80/1 (unchanged law -> must reuse existing IDs!)
    const sharedProvPlan = buildRc8Neo4jProjectionPlan(RC8_STORE_DIR, "rel.B01.rc8", {
      filterWorkIds: new Set(["prov.th.rc.80/1"]),
    });
    const reimportRes = await runRc8StagingImport({
      plan: sharedProvPlan,
      target,
      run_id: "run.b02.shared_prov_80_1_reimport",
      dry_run: false,
    });

    expect(reimportRes.blocking_errors).toEqual([]);
    expect(reimportRes.legal_nodes_mutated).toBe(0);
    expect(reimportRes.legal_edges_mutated).toBe(0);
    expect(reimportRes.duplicates_created).toBe(0);
    expect(target.works.size).toBe(worksCountBefore);
    expect(target.passages.size).toBe(passagesCountBefore);
    expect(target.assertions.size).toBe(assertionsCountBefore);

    // Every single existing Batch 1 ruling INTERPRETS citation to prov.th.rc.80/1 still resolves cleanly!
    const b01RulingEdgesToS80_1After = Array.from(target.assertions.values()).filter(
      (a) => a.object_id === "prov.th.rc.80/1" && a.predicate === "INTERPRETS"
    );
    expect(b01RulingEdgesToS80_1After.length).toBe(b01RulingEdgesToS80_1Before.length);
  }, 30000);
});
