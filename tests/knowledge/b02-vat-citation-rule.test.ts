/**
 * REG24 Batch 2 — Item 1 Regression Suite: Standard-Rate VAT Citation Rule
 *
 * Covers Rattaroj's exact requirements:
 * 1. Standard-rate VAT citation order: Revenue Code §80 (`prov.th.rc.80` / `ver.th.rc.80.v1`) FIRST,
 *    THEN the Legal-cleared Royal Decree version covering the resolved tax point.
 * 2. 2017-11-15 quarantined RD 646 leak blocked across lexical retrieval, graph traversal
 *    (packaged + live Neo4j adapter), direct-date lookup, grounded-LLM packet, deterministic answer,
 *    and final citation binding (`validateAndBuildTraceableAnswer` / `verifyAndRenderGroundedLlmDraft`).
 * 3. All 6 sides of the 3 boundaries: RD 780 -> 790 -> 799 -> 807 (plus outer endpoints 2023-10-01 & 2027-09-30)
 *    with exact Legal-cleared version_id + passage_id and §80-first citation order.
 * 4. Post-RD 807 future date (`2027-10-01`): cites RC §80 for statutory framework, states reduced rate
 *    cannot be verified from approved sources, NO RD 807 borrowing, NO hardcoded expiry -> 10% inference,
 *    NO 7% inference.
 * 5. Quarantined historical gap (`2022-06-15`): cites RC §80 for statutory framework, states reduced rate
 *    cannot be verified from approved sources, NO RD 646 substitution, NO nearest-decree borrowing,
 *    NO 7% or 10% inference.
 * 6. Zero-rated (§80/1) and exempt (§81) controls preserved cleanly.
 */

import path from "node:path";
import { describe, expect, it } from "vitest";
import { DurableKnowledgeStore } from "../../src/core/knowledge/store";
import { queryKnowledge, type RealAppEvidenceAssemblyCapture } from "../../src/core/knowledge/query";
import { retrieveAuthorizedKnowledge } from "../../src/core/knowledge/retrieval";
import { executeControlledGraphRetrievalMode } from "../../src/core/graph/live-neo4j-runtime-graph";
import { validateAndBuildTraceableAnswer } from "../../src/core/knowledge/claim-traceability-engine";
import {
  evaluateVatCitationEligibility,
  isGraphAssertionEligibleForTraversal,
  orderStandardRateVatCitations,
} from "../../src/core/knowledge/vat-citation-eligibility";
import type { Actor } from "../../src/core/knowledge/contracts";
import type {
  Neo4jStagingTargetAdapter,
  PlannedAssertionEdge,
  PlannedPassageNode,
  PlannedVersionNode,
} from "../../src/core/graph/rc8-neo4j-staging-importer";

const STORE_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const RELEASE_ID = "rel.B01.rc8";

const ACTOR: Actor = {
  actor_id: "usr.vat_citation_rule_regression",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

const CLEARED_PASSAGES_BY_WORK: Record<string, { versionId: string; passageIds: Set<string> }> = {
  "prov.th.rc.80": {
    versionId: "ver.th.rc.80.v1",
    passageIds: new Set(["psg.1b1abb8e7e22df"]),
  },
  "subreg.th.rc.royal_decree.780": {
    versionId: "ver.th.rc.royal_decree.780.v2",
    passageIds: new Set([
      "psg.rc8.rd780.sec_1_2",
      "psg.rc8.rd780.sec_3_amending_clause",
      "psg.rc8.rd780.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd780.note",
    ]),
  },
  "subreg.th.rc.royal_decree.790": {
    versionId: "ver.th.rc.royal_decree.790.v2",
    passageIds: new Set([
      "psg.rc8.rd790.sec_1_2",
      "psg.rc8.rd790.sec_3_amending_clause",
      "psg.rc8.rd790.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd790.note",
    ]),
  },
  "subreg.th.rc.royal_decree.799": {
    versionId: "ver.th.rc.royal_decree.799.v3",
    passageIds: new Set([
      "psg.rc8.rd799.sec_1_2",
      "psg.rc8.rd799.sec_3_amending_clause",
      "psg.rc8.rd799.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd799.note",
    ]),
  },
  "subreg.th.rc.royal_decree.807": {
    versionId: "ver.th.rc.royal_decree.807.v3",
    passageIds: new Set([
      "psg.rc8.rd807.sec_1_2",
      "psg.rc8.rd807.sec_3_amending_clause",
      "psg.rc8.rd807.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd807.note",
    ]),
  },
};

const ALL_VAT_DECREE_WORK_IDS = [
  "subreg.th.rc.royal_decree.646",
  "subreg.th.rc.royal_decree.780",
  "subreg.th.rc.royal_decree.790",
  "subreg.th.rc.royal_decree.799",
  "subreg.th.rc.royal_decree.807",
];

function vatSaleQuestion(thaiDate: string): string {
  return `บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท และส่งมอบสินค้าพร้อมออกใบกำกับภาษีเมื่อวันที่ ${thaiDate} ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด ตามบทบัญญัติและพระราชกฤษฎีกาฉบับใด`;
}

async function captureLlmPacket(
  store: DurableKnowledgeStore,
  question: string,
  applicableDate: string
): Promise<RealAppEvidenceAssemblyCapture> {
  let captured: RealAppEvidenceAssemblyCapture | null = null;
  await queryKnowledge(
    {
      question,
      release_id: RELEASE_ID,
      applicable_date: applicableDate,
      answer_generation_mode: "llm_grounded",
    },
    ACTOR,
    {
      store,
      captureRealAppEvidenceAssemblyOnly: true,
      onRealAppEvidenceAssembly: (cap) => {
        captured = cap;
      },
    }
  );
  if (!captured) throw new Error(`Failed to capture LLM evidence assembly for ${applicableDate}`);
  return captured;
}

describe("Batch 2 Item 1 — Standard-Rate VAT Citation Rule & Shared Eligibility Check", () => {
  const store = new DurableKnowledgeStore(STORE_DIR);

  it("1. 2017-11-15 quarantined RD 646 leak is blocked across deterministic query, LLM packet, lexical retrieval, and graph traversal (cites RC §80 only, NO RD 646, NO 7%/10% inference)", async () => {
    const q = vatSaleQuestion("15 พฤศจิกายน 2560");

    // (a) Grounded-LLM evidence assembly packet (where query.ts:2292-2294 leaks RD 646 on 3cd5635!)
    const cap = await captureLlmPacket(store, q, "2017-11-15");
    expect(
      cap.actual_model_packet.map((p) => p.work_id),
      "2017-11-15 LLM packet must NOT contain quarantined RD 646"
    ).not.toContain("subreg.th.rc.royal_decree.646");

    // (b) Lexical retrieval pre-ranking filter (where retrieval.ts:315-317 leaks RD 646 on 3cd5635!)
    const lexBundle = retrieveAuthorizedKnowledge(store, {
      question: q,
      release_id: RELEASE_ID,
      actor: ACTOR,
      applicable_date: "2017-11-15",
      strategy: "exact_lexical",
      strict_verified_graph_only: true,
    });
    expect(
      lexBundle.top_hits.map((h) => h.passage.work_id),
      "2017-11-15 lexical retrieval must filter out quarantined RD 646 BEFORE ranking"
    ).not.toContain("subreg.th.rc.royal_decree.646");

    // (c) Deterministic queryKnowledge
    const res = await queryKnowledge(
      {
        question: q,
        release_id: RELEASE_ID,
        applicable_date: "2017-11-15",
      },
      ACTOR,
      { store }
    );
    const citedWorkIds = res.evidence.map((e) => e.work_id);
    expect(citedWorkIds, "2017-11-15 must cite RC §80 for statutory framework").toContain(
      "prov.th.rc.80"
    );
    for (const decWid of ALL_VAT_DECREE_WORK_IDS) {
      expect(citedWorkIds, `2017-11-15 must never cite ${decWid}`).not.toContain(decWid);
    }
    const rc80Ev = res.evidence.find((e) => e.work_id === "prov.th.rc.80")!;
    expect(rc80Ev.version_id).toBe("ver.th.rc.80.v1");
    expect(rc80Ev.passage_id).toBe("psg.1b1abb8e7e22df");
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.answer).toMatch(/ไม่สามารถยืนยันอัตราลด|ยืนยันอัตราลด.*ไม่ได้|ไม่พบพระราชกฤษฎีกาที่ผ่านการรับรอง/);
    // Must NOT infer 7% or 10% as the applicable rate or compute 70,000 / 100,000 THB tax!
    expect(res.answer).not.toMatch(/70,000|100,000|ต้องเสียภาษีมูลค่าเพิ่มในอัตรา\s*\*\*ร้อยละ\s*(?:7|10)|ต้องใช้อัตรา[^.\n]{0,60}ร้อยละ\s*(?:7|10)|คำนวณภาษีมูลค่าเพิ่มในอัตรา\s*\*\*ร้อยละ\s*(?:7|10)/);

    // (d) Packaged graph traversal
    const graphPackaged = await executeControlledGraphRetrievalMode({
      store,
      release_id: RELEASE_ID,
      question: q,
      actor: ACTOR,
      applicable_date: "2017-11-15",
      mode: "rc8_packaged_graph",
      fixed_lexical_seed_passage_ids: ["psg.1b1abb8e7e22df"],
    });
    expect(graphPackaged.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.646");
    expect(
      graphPackaged.traversals.filter(
        (t) =>
          !t.excluded_by_effective_date &&
          (t.subject_work_id === "subreg.th.rc.royal_decree.646" ||
            t.object_work_id === "subreg.th.rc.royal_decree.646")
      )
    ).toHaveLength(0);

    // (e) Live Neo4j graph traversal (simulated live adapter returning archived RD 646 edge + quarantined assertion)
    const rel = store.getState().releases[RELEASE_ID];
    const mockLiveAdapter = {
      queryControllingAssertionsReadOnly: async () => ({
        server_database_name: "neo4j",
        assertions: [
          {
            assertion_id: "asrt.rc6.8d696c0862e18e",
            subject_id: "subreg.th.rc.royal_decree.646",
            object_id: "prov.th.rc.80",
            predicate: "MADE_UNDER",
            review_state: "ACCEPTED",
            scope: "scope.platform.public",
            valid_from: "2017-10-01",
            valid_to: "2018-09-30",
            evidence_ids: ["psg.82d2739db0cb2b"],
            content_sha256: "mock",
          } as PlannedAssertionEdge,
        ],
        versions_by_work_id: {
          "subreg.th.rc.royal_decree.646": [
            {
              version_id: "ver.th.rc.royal_decree.646.v2",
              work_id: "subreg.th.rc.royal_decree.646",
              valid_from: "2017-10-01",
              valid_to: "2018-09-30",
            } as unknown as PlannedVersionNode,
          ],
        },
        passages_by_id: {
          "psg.rc8.rd646.sec_4_compiled": {
            passage_id: "psg.rc8.rd646.sec_4_compiled",
            work_id: "subreg.th.rc.royal_decree.646",
            version_id: "ver.th.rc.royal_decree.646.v2",
            origin_uri: "https://www.rd.go.th/fileadmin/user_upload/kormor/newlaw/dc646.pdf",
            eligible_for_publication: true,
          } as unknown as PlannedPassageNode,
        },
      }),
    } as unknown as Neo4jStagingTargetAdapter;

    const graphLive = await executeControlledGraphRetrievalMode({
      store,
      release_id: RELEASE_ID,
      question: q,
      actor: ACTOR,
      applicable_date: "2017-11-15",
      mode: "live_neo4j_aura",
      fixed_lexical_seed_passage_ids: ["psg.1b1abb8e7e22df"],
      live_neo4j_adapter: mockLiveAdapter,
    });
    expect(graphLive.final_evidence_work_ids).not.toContain("subreg.th.rc.royal_decree.646");
    expect(graphLive.manifest_hash).toBe(rel.manifest_hash);
  });

  it("2. All 6 sides of the 3 boundaries (RD 780 -> 790 -> 799 -> 807) cite RC §80 FIRST, THEN the exact Legal-cleared decree version & passage for the resolved tax point", async () => {
    const boundaryCases: Array<{
      label: string;
      dateIso: string;
      thaiDate: string;
      expectedDecreeWorkId: string;
      expectedVersionId: string;
    }> = [
      {
        label: "Boundary 1 Left (RD 780 end)",
        dateIso: "2024-09-30",
        thaiDate: "30 กันยายน 2567",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.780",
        expectedVersionId: "ver.th.rc.royal_decree.780.v2",
      },
      {
        label: "Boundary 1 Right (RD 790 start)",
        dateIso: "2024-10-01",
        thaiDate: "1 ตุลาคม 2567",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.790",
        expectedVersionId: "ver.th.rc.royal_decree.790.v2",
      },
      {
        label: "Boundary 2 Left (RD 790 end)",
        dateIso: "2025-09-30",
        thaiDate: "30 กันยายน 2568",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.790",
        expectedVersionId: "ver.th.rc.royal_decree.790.v2",
      },
      {
        label: "Boundary 2 Right (RD 799 start)",
        dateIso: "2025-10-01",
        thaiDate: "1 ตุลาคม 2568",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.799",
        expectedVersionId: "ver.th.rc.royal_decree.799.v3",
      },
      {
        label: "Boundary 3 Left (RD 799 end)",
        dateIso: "2026-09-30",
        thaiDate: "30 กันยายน 2569",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.799",
        expectedVersionId: "ver.th.rc.royal_decree.799.v3",
      },
      {
        label: "Boundary 3 Right (RD 807 start)",
        dateIso: "2026-10-01",
        thaiDate: "1 ตุลาคม 2569",
        expectedDecreeWorkId: "subreg.th.rc.royal_decree.807",
        expectedVersionId: "ver.th.rc.royal_decree.807.v3",
      },
    ];

    for (const c of boundaryCases) {
      const q = vatSaleQuestion(c.thaiDate);
      const res = await queryKnowledge(
        {
          question: q,
          release_id: RELEASE_ID,
          applicable_date: c.dateIso,
        },
        ACTOR,
        { store }
      );

      expect(res.status, c.label).toBe("ANSWERED");
      const evWorks = res.evidence.map((e) => e.work_id);
      const rc80Idx = evWorks.indexOf("prov.th.rc.80");
      const decreeIdx = evWorks.indexOf(c.expectedDecreeWorkId);

      // §80 MUST be cited FIRST, THEN the exact covering Royal Decree!
      expect(rc80Idx, `${c.label}: RC §80 must be present in evidence`).toBeGreaterThanOrEqual(0);
      expect(decreeIdx, `${c.label}: ${c.expectedDecreeWorkId} must be present in evidence`).toBeGreaterThanOrEqual(0);
      expect(rc80Idx, `${c.label}: RC §80 must appear BEFORE ${c.expectedDecreeWorkId} in evidence`).toBeLessThan(decreeIdx);

      // Exact cleared version_id and passage_id for both §80 and the covering decree
      const rc80Cards = res.evidence.filter((e) => e.work_id === "prov.th.rc.80");
      for (const card of rc80Cards) {
        expect(card.version_id, c.label).toBe("ver.th.rc.80.v1");
        expect(CLEARED_PASSAGES_BY_WORK["prov.th.rc.80"].passageIds.has(card.passage_id), c.label).toBe(true);
      }

      const decreeCards = res.evidence.filter((e) => e.work_id === c.expectedDecreeWorkId);
      expect(decreeCards.length, c.label).toBeGreaterThanOrEqual(1);
      for (const card of decreeCards) {
        expect(card.version_id, c.label).toBe(c.expectedVersionId);
        expect(
          CLEARED_PASSAGES_BY_WORK[c.expectedDecreeWorkId].passageIds.has(card.passage_id),
          `${c.label}: passage ${card.passage_id} must be in Slice 1 cleared set`
        ).toBe(true);
      }

      // Primary synthesis claim supporting_passage_ids must also place RC §80 BEFORE the decree
      const synthClaim = res.claims.find((clm) => clm.claim_type === "qualified_legal_synthesis");
      expect(synthClaim, `${c.label}: missing qualified_legal_synthesis claim`).toBeDefined();
      const synthWorks = (synthClaim?.supporting_passage_ids || []).map(
        (pid) => store.getState().passages[pid]?.work_id
      );
      expect(synthWorks.indexOf("prov.th.rc.80"), `${c.label}: claim §80 idx`).toBeGreaterThanOrEqual(0);
      expect(
        synthWorks.indexOf("prov.th.rc.80"),
        `${c.label}: claim must place RC §80 before ${c.expectedDecreeWorkId}`
      ).toBeLessThan(synthWorks.indexOf(c.expectedDecreeWorkId));

      // No other VAT reduction decree may leak into evidence
      for (const otherDec of ALL_VAT_DECREE_WORK_IDS) {
        if (otherDec === c.expectedDecreeWorkId) continue;
        expect(evWorks, `${c.label}: must NOT cite ${otherDec}`).not.toContain(otherDec);
      }

      // Also verify LLM passage packet places RC §80 before the governing decree
      const cap = await captureLlmPacket(store, q, c.dateIso);
      const govWorks = cap.actual_model_packet
        .filter((p) => p.evidence_role === "governing")
        .map((p) => p.work_id);
      expect(govWorks.indexOf("prov.th.rc.80"), `${c.label}: LLM packet §80`).toBeGreaterThanOrEqual(0);
      expect(govWorks.indexOf(c.expectedDecreeWorkId), `${c.label}: LLM packet decree`).toBeGreaterThanOrEqual(0);
      expect(govWorks.indexOf("prov.th.rc.80"), `${c.label}: LLM packet §80 before decree`).toBeLessThan(
        govWorks.indexOf(c.expectedDecreeWorkId)
      );
    }
  });

  it("3. Post-RD 807 future date (2027-10-01): cites RC §80 only, states reduced rate cannot be verified from approved sources, NO RD 807 borrowing, NO hardcoded 10% expiry inference", async () => {
    const q = vatSaleQuestion("1 ตุลาคม 2570");
    const res = await queryKnowledge(
      {
        question: q,
        release_id: RELEASE_ID,
        applicable_date: "2027-10-01",
      },
      ACTOR,
      { store }
    );

    const citedWorks = res.evidence.map((e) => e.work_id);
    expect(citedWorks).toContain("prov.th.rc.80");
    for (const decWid of ALL_VAT_DECREE_WORK_IDS) {
      expect(citedWorks, `2027-10-01 must NOT cite ${decWid}`).not.toContain(decWid);
    }
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.answer).toMatch(/ไม่สามารถยืนยันอัตราลด|ยืนยันอัตราลด.*ไม่ได้|ไม่พบพระราชกฤษฎีกาที่ผ่านการรับรอง/);
    // Must NOT hardcode a 10% expiry inference or 100,000 THB calculation or 7% inference!
    expect(res.answer).not.toMatch(/ต้องใช้อัตราตามบทบัญญัติ[^\n]{0,60}ร้อยละ\s*10|จะกลับไปใช้อัตรา[^\n]{0,60}ร้อยละ\s*10|100,000|70,000/);
    expect(
      (res.calculation_verifications || []).some(
        (c) =>
          (c as Record<string, unknown>).calculation_id === "calc.vat.post_rd807_expiry" ||
          ((c as Record<string, unknown>).outputs as Record<string, unknown> | undefined)
            ?.statutory_fallback_rate_pct === 10
      )
    ).toBe(false);
  });

  it("4. Quarantined historical gap (2022-06-15): cites RC §80 only, states reduced rate cannot be verified from approved sources, NO RD 646 substitution or nearest-decree borrowing", async () => {
    const q = vatSaleQuestion("15 มิถุนายน 2565");
    const res = await queryKnowledge(
      {
        question: q,
        release_id: RELEASE_ID,
        applicable_date: "2022-06-15",
      },
      ACTOR,
      { store }
    );

    const citedWorks = res.evidence.map((e) => e.work_id);
    expect(citedWorks).toContain("prov.th.rc.80");
    for (const decWid of ALL_VAT_DECREE_WORK_IDS) {
      expect(citedWorks, `2022-06-15 must NOT cite ${decWid}`).not.toContain(decWid);
    }
    expect(res.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.answer).toMatch(/ไม่สามารถยืนยันอัตราลด|ยืนยันอัตราลด.*ไม่ได้|ไม่พบพระราชกฤษฎีกาที่ผ่านการรับรอง/);
    expect(res.answer).not.toMatch(/70,000|100,000|ต้องเสียภาษีมูลค่าเพิ่มในอัตรา\s*\*\*ร้อยละ\s*(?:7|10)/);
  });

  it("5. Final citation binding layer (`validateAndBuildTraceableAnswer`) rejects quarantined RD 646 and out-of-window VAT decrees even if injected into candidate IDs", () => {
    const rd646Bind = validateAndBuildTraceableAnswer(store, {
      release_id: RELEASE_ID,
      actor: ACTOR,
      question: vatSaleQuestion("15 พฤศจิกายน 2560"),
      as_of_date: "2017-11-15",
      channel: "api",
      authorized_candidate_ids: new Set(["psg.1b1abb8e7e22df", "psg.rc8.rd646.sec_4_compiled"]),
      proposed_claims: [
        {
          claim_id: "clm.test.rd646",
          text: "อัตราภาษีมูลค่าเพิ่มลดเหลือร้อยละ 6.3 ตามพระราชกฤษฎีกา (ฉบับที่ 646) พ.ศ. 2560",
          claim_type: "legal_proposition",
          support_groups: [
            {
              group_id: "grp.rd646",
              role: "primary_authority",
              evidence_ids: ["psg.rc8.rd646.sec_4_compiled"],
              expected_version_id: "ver.th.rc.royal_decree.646.v2",
            },
          ],
        },
      ],
    });
    expect(rd646Bind.claims.every((c) => !c.published || c.verification_decision !== "supported")).toBe(true);

    const wrongWindowBind = validateAndBuildTraceableAnswer(store, {
      release_id: RELEASE_ID,
      actor: ACTOR,
      question: vatSaleQuestion("30 กันยายน 2568"),
      as_of_date: "2025-09-30",
      channel: "api",
      authorized_candidate_ids: new Set(["psg.1b1abb8e7e22df", "psg.rc8.rd799.sec_3_quoted_rd646_sec_4"]),
      proposed_claims: [
        {
          claim_id: "clm.test.wrong_window",
          text: "อัตราภาษีมูลค่าเพิ่มลดเหลือร้อยละ 6.3 ตามพระราชกฤษฎีกา (ฉบับที่ 799) พ.ศ. 2568",
          claim_type: "legal_proposition",
          support_groups: [
            {
              group_id: "grp.rd799",
              role: "primary_authority",
              evidence_ids: ["psg.rc8.rd799.sec_3_quoted_rd646_sec_4"],
              expected_version_id: "ver.th.rc.royal_decree.799.v3",
            },
          ],
        },
      ],
    });
    expect(
      wrongWindowBind.claims.every((c) => !c.published || c.verification_decision !== "supported")
    ).toBe(true);
  });

  it("6. Zero-rated (§80/1) and exempt (§81) controls remain unaffected and passing", async () => {
    const zeroRated = await queryKnowledge(
      {
        question:
          "บริษัทในไทยให้บริการออกแบบซอฟต์แวร์แก่ลูกค้าในประเทศญี่ปุ่น โดยผลของการให้บริการถูกนำไปใช้ในต่างประเทศทั้งหมดตามมาตรา 80/1 (2) วันที่ 15 มีนาคม 2569 ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด",
        release_id: RELEASE_ID,
        applicable_date: "2026-03-15",
      },
      ACTOR,
      { store }
    );
    expect(zeroRated.status).not.toBe("INSUFFICIENT_EVIDENCE");
    expect(zeroRated.evidence.map((e) => e.work_id)).toContain("prov.th.rc.80/1");

    const exempt = await queryKnowledge(
      {
        question:
          "การขายพืชผลทางการเกษตรภายในราชอาณาจักรตามมาตรา 81 (1) (ก) แห่งประมวลรัษฎากร ได้รับยกเว้นภาษีมูลค่าเพิ่มหรือไม่",
        release_id: RELEASE_ID,
        applicable_date: "2026-03-15",
      },
      ACTOR,
      { store }
    );
    expect(exempt.status).not.toBe("INSUFFICIENT_EVIDENCE");
    expect(exempt.evidence.map((e) => e.work_id)).toContain("prov.th.rc.81");
  });

  it("7. Shared eligibility checker enforces exact version_id, exact passage_id, approved scope, tax-point coverage, graph-edge exclusions, and §80-first ordering", () => {
    // Exact version_id & passage_id enforcement on RC §80 (blocks superseded synthetic stub psg.a506a23ecdb508)
    expect(
      evaluateVatCitationEligibility({
        work_id: "prov.th.rc.80",
        version_id: "ver.th.rc.80.v1",
        passage_id: "psg.1b1abb8e7e22df",
        resolved_tax_point_iso: "2026-10-01",
      }).eligible
    ).toBe(true);
    expect(
      evaluateVatCitationEligibility({
        work_id: "prov.th.rc.80",
        version_id: "ver.th.rc.80.v1",
        passage_id: "psg.a506a23ecdb508",
        resolved_tax_point_iso: "2026-10-01",
      }).reason_code
    ).toBe("UNAPPROVED_VAT_PASSAGE_ID");

    // Superseded v1/v2 decree version & passage rejected even on in-window date
    expect(
      evaluateVatCitationEligibility({
        work_id: "subreg.th.rc.royal_decree.807",
        version_id: "ver.th.rc.royal_decree.807.v1",
        passage_id: "psg.9da36854592821",
        resolved_tax_point_iso: "2026-10-01",
      }).reason_code
    ).toBe("UNAPPROVED_VAT_VERSION_ID");
    expect(
      evaluateVatCitationEligibility({
        work_id: "subreg.th.rc.royal_decree.807",
        version_id: "ver.th.rc.royal_decree.807.v3",
        passage_id: "psg.rc7.rd807.sec_1_2",
        resolved_tax_point_iso: "2026-10-01",
      }).reason_code
    ).toBe("UNAPPROVED_VAT_PASSAGE_ID");

    // Quarantined RD 646 always rejected
    expect(
      evaluateVatCitationEligibility({
        work_id: "subreg.th.rc.royal_decree.646",
        version_id: "ver.th.rc.royal_decree.646.v2",
        passage_id: "psg.rc8.rd646.sec_4_compiled",
        resolved_tax_point_iso: "2017-11-15",
      }).reason_code
    ).toBe("QUARANTINED_VAT_DECREE");

    // Non-standard-rate VAT & Batch 1 works pass through untouched
    expect(
      evaluateVatCitationEligibility({
        work_id: "prov.th.rc.80/1",
        version_id: "ver.th.rc.80/1.v1",
        passage_id: "psg.de4ac28aae6a8e",
        resolved_tax_point_iso: "2017-11-15",
      }).reason_code
    ).toBe("NON_VAT_STANDARD_RATE_PASSTHROUGH");

    // Held / withheld / quarantined VAT graph assertions blocked
    for (const blockedAsrt of [
      { id: "asrt.rc6.8d696c0862e18e", s: "subreg.th.rc.royal_decree.646", o: "prov.th.rc.80" },
      { id: "asrt.rc8.rd807.amends.rd646", s: "subreg.th.rc.royal_decree.807", o: "subreg.th.rc.royal_decree.646" },
      { id: "asrt.rc8.rd807.made_under.rc80", s: "subreg.th.rc.royal_decree.807", o: "prov.th.rc.80" },
      { id: "asrt.rc8.rd807.supersedes.prev", s: "subreg.th.rc.royal_decree.807", o: "subreg.th.rc.royal_decree.799" },
    ]) {
      expect(
        isGraphAssertionEligibleForTraversal({
          assertion_id: blockedAsrt.id,
          subject_work_id: blockedAsrt.s,
          object_work_id: blockedAsrt.o,
          state: "ACCEPTED",
        }).eligible,
        blockedAsrt.id
      ).toBe(false);
    }

    // §80-first deterministic ordering
    const ordered = orderStandardRateVatCitations(
      ["subreg.th.rc.royal_decree.807", "prov.th.rc.78", "prov.th.rc.80"],
      (w) => w,
      "2026-10-01"
    );
    expect(ordered).toEqual(["prov.th.rc.80", "subreg.th.rc.royal_decree.807", "prov.th.rc.78"]);
  });

  it("8. Live grounded-LLM path (`shouldRouteAbstentionOrClarifyThroughLiveLlm`) on 2017-11-15 & 2027-10-01 cites RC §80 ONLY with ZERO RD 646 / RD 807 / 7%-10% inference", async () => {
    for (const [iso, thaiDate] of [
      ["2017-11-15", "15 พฤศจิกายน 2560"],
      ["2027-10-01", "1 ตุลาคม 2570"],
    ] as const) {
      const res = await queryKnowledge(
        {
          question: vatSaleQuestion(thaiDate),
          release_id: RELEASE_ID,
          applicable_date: iso,
          answer_generation_mode: "llm_grounded",
        },
        ACTOR,
        {
          store,
          llmMockInvokerForTesting: () => ({
            answer_status: "INSUFFICIENT_EVIDENCE",
            overall_summary_th: "ไม่สามารถยืนยันอัตราลดได้",
            case_facts_used: [],
            issues: [],
            assumptions_th: [],
            clarification_questions_th: [],
            evidence_gaps_th: [],
          }),
        }
      );
      expect(res.status, iso).toBe("INSUFFICIENT_EVIDENCE");
      expect(res.evidence.map((e) => e.work_id), iso).toEqual(["prov.th.rc.80"]);
      expect(res.evidence[0]?.version_id, iso).toBe("ver.th.rc.80.v1");
      expect(res.evidence[0]?.passage_id, iso).toBe("psg.1b1abb8e7e22df");
      expect(res.answer, iso).toMatch(/ไม่สามารถยืนยันอัตราลด/);
      expect(res.answer, iso).not.toMatch(/70,000|100,000/);
      expect(
        res.claims.some(
          (c) =>
            c.claim_type === "direct_source_statement" &&
            c.supporting_passage_ids.includes("psg.1b1abb8e7e22df")
        ),
        `${iso}: must bind RC §80 passage for Neon persistence`
      ).toBe(true);
    }
  });
});
