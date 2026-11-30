/**
 * REG24 Batch 2 — Slice 2 Legal Delta & Preview Automated Gates (`b02.slice2.v1`)
 *
 * Verifies every governance, immutability, temporal, citation, and Row 37 engineering gate:
 * 1. Frozen Batch 1 store + Slice 1 (5 sources / 17 passages) SHA-256 immutability proof
 * 2. Delta-boundary guard (0 changes outside 4 approved instruments + RD 646 exclusion;
 *    0 proposed relationships activated; RD 646 hard-excluded across retrieval, citations, LLM pack & graph)
 * 3. Date boundaries (RD 780 -> 790 -> 799 -> 807 + uncovered dates 2017-11-15, 2022-06-15, 2027-10-01 —
 *    §80 first, zero later-decree substitution or guessed 7%/10% rate)
 * 4. Historical wording exclusion (RD 646 2017–2018 + pre-2011 DG VAT 105 Clause 2(1) e.g. 2009-06-15
 *    abstains/refuses backfilling from consolidated text; Clauses 2(4)/4 >= 2002-01-01)
 * 5. Exact passage & official URL mapping (`2818.html`, `3404.html`, `44671.html` + `dgvat181.pdf`, `3288.html`)
 *    and separated signing / publication / effective dates + source classification
 * 6. Row 37 engineering check: model receives BOTH DG VAT 105 Clause 2 lead-in AND full Clause 3
 *    payment-evidence condition including no-compensation exception (`เว้นแต่ กรณีผู้ประกอบการจดทะเบียนให้บริการโดยไม่มีค่าตอบแทน...`)
 *    via separate `retrieval_context` / evidence assembly WITHOUT altering verbatim citation spans!
 * 7. RD 342 §4(6) seven exceptions (ก)–(ช) untruncated + separate `official_reasoning` explanatory note;
 *    DG VAT 28 Clause 2 certificates (1)–(8) + Clause 5 partial 0% limit;
 *    DG VAT 181 Gazette 2011-05-11 + Clause 2 HTML-vs-Gazette wording difference preserved.
 * 8. `/api/v1/knowledge/environment` metadata & projection diagnostics parity under delta overlay.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  DurableKnowledgeStore,
  setDefaultKnowledgeStoreForTesting,
} from "../../src/core/knowledge/store";
import {
  B02_SLICE2_APPROVED_WORK_IDS,
  B02_SLICE2_BASE_RELEASE_ID,
  B02_SLICE2_DELTA_PACKAGE_ID,
  B02_SLICE2_EXCLUDED_WORK_IDS,
  DG_VAT_105_CLAUSE_2_1_PASSAGE_ID,
  DG_VAT_105_CLAUSE_3_PASSAGE_ID,
  evaluateSlice2ClauseTemporalEligibility,
  loadVerifiedB02DeltaPackage,
} from "../../src/core/knowledge/b02-slice2-delta-overlay";
import {
  getUnifiedCitationLedgerView,
  verifyPinnedReleaseCorpusIntegrity,
} from "../../src/core/knowledge/claim-traceability-engine";
import { resolveClauseRetrievalContextForPassage } from "../../src/core/knowledge/clause-context-resolver";
import { resolveAuthorizedEvidence } from "../../src/core/knowledge/evidence";
import {
  buildGroundedLlmUserPrompt,
  buildGroundedPassagePack,
  type GroundedLlmDraftResponse,
} from "../../src/core/knowledge/grounded-llm-drafter";
import { buildStructuredCaseFactLedger } from "../../src/core/knowledge/case-fact-ledger";
import { inspectReleaseProjectionDiagnostics } from "../../src/core/knowledge/projections";
import { queryKnowledge, type RealAppEvidenceAssemblyCapture } from "../../src/core/knowledge/query";
import { retrieveAuthorizedKnowledge } from "../../src/core/knowledge/retrieval";
import { GET as getKnowledgeEnvironment } from "../../src/app/api/v1/knowledge/environment/route";
import type { Actor } from "../../src/core/knowledge/contracts";

const STAGING_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const DELTA_DIR = path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");
const RELEASE_ID = B02_SLICE2_BASE_RELEASE_ID;
const FROZEN_RC8_FP = "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2";

const ACTOR: Actor = {
  actor_id: "usr.b02_slice2_delta_gates",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

function sha256(s: string | Buffer): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

async function captureLlmAssembly(
  store: DurableKnowledgeStore,
  question: string,
  applicableDate: string
): Promise<{
  answer: Awaited<ReturnType<typeof queryKnowledge>>;
  capture: RealAppEvidenceAssemblyCapture | null;
}> {
  let capture: RealAppEvidenceAssemblyCapture | null = null;
  const answer = await queryKnowledge(
    {
      question,
      release_id: RELEASE_ID,
      applicable_date: applicableDate,
      answer_generation_mode: "llm_grounded",
    },
    ACTOR,
    {
      store: store,
      captureRealAppEvidenceAssemblyOnly: true,
      onRealAppEvidenceAssembly: (c) => {
        capture = c;
      },
    }
  );
  return { answer, capture };
}

describe("REG24 Batch 2 — Slice 2 Legal Delta Gates (b02.slice2.v1)", () => {
  const baseStore = new DurableKnowledgeStore(STAGING_DIR, { deltaPackageId: null });
  const deltaStore = new DurableKnowledgeStore(STAGING_DIR, {
    deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
    customDeltaDir: DELTA_DIR,
  });
  const loadedDelta = loadVerifiedB02DeltaPackage(B02_SLICE2_DELTA_PACKAGE_ID, DELTA_DIR);

  it("1. Proves frozen Batch 1 store AND all 5 cleared Slice 1 sources / 17 passages remain 100% bit-for-bit untouched by SHA-256", () => {
    const gitDiff = execSync("git status --porcelain data/knowledge-store-b01-rc2-staging", {
      cwd: process.cwd(),
      encoding: "utf8",
    }).trim();
    expect(gitDiff).toBe("");

    const baseIntegrity = verifyPinnedReleaseCorpusIntegrity(baseStore, RELEASE_ID, {
      enforceFailClosed: true,
    });
    expect(baseIntegrity.ok).toBe(true);
    expect(baseIntegrity.eligible_corpus_fingerprint_sha256).toBe(FROZEN_RC8_FP);
    expect(baseIntegrity.eligible_official_documents).toBe(5070);
    expect(baseIntegrity.eligible_evidence_passages).toBe(11783);

    const deltaIntegrity = verifyPinnedReleaseCorpusIntegrity(deltaStore, RELEASE_ID, {
      enforceFailClosed: true,
    });
    expect(deltaIntegrity.ok).toBe(true);
    expect(deltaIntegrity.frozen_rc8_corpus_fingerprint_sha256).toBe(FROZEN_RC8_FP);
    expect(deltaIntegrity.delta_package_id).toBe(B02_SLICE2_DELTA_PACKAGE_ID);
    expect(deltaIntegrity.delta_manifest_sha256).toBe(loadedDelta.manifestSha256);

    const baseState = baseStore.getState();
    const overlaidState = deltaStore.getState();
    const slice1Entries = Object.entries(
      loadedDelta.pkg.slice1_immutability_anchor.passage_sha256_by_id
    );
    expect(slice1Entries).toHaveLength(17);

    const slice1Works = new Set<string>();
    for (const [pid, expectedSha] of slice1Entries) {
      const bp = baseState.passages[pid];
      const op = overlaidState.passages[pid];
      expect(bp, `base missing Slice 1 passage ${pid}`).toBeDefined();
      expect(op, `overlaid missing Slice 1 passage ${pid}`).toBeDefined();
      expect(sha256(bp.exact_text)).toBe(expectedSha);
      expect(sha256(op.exact_text)).toBe(expectedSha);
      expect(op.version_id).toBe(bp.version_id);
      slice1Works.add(op.work_id);
    }
    expect(slice1Works.size).toBe(5);
  });

  it("2. Enforces strict delta boundary: 0 changes outside 4 approved instruments + RD 646 exclusion, 0 proposed relationships activated, and hard RD 646 exclusion everywhere", () => {
    expect(loadedDelta.pkg.activated_graph_relationships).toEqual([]);
    expect(loadedDelta.manifest.activated_graph_relationships_count).toBe(0);

    const basePsgs = baseStore.getPassagesForRelease(RELEASE_ID);
    const deltaPsgs = deltaStore.getPassagesForRelease(RELEASE_ID);
    const baseById = new Map(basePsgs.map((p) => [p.passage_id, p]));
    const deltaById = new Map(deltaPsgs.map((p) => [p.passage_id, p]));
    const allowedSet = new Set([
      ...B02_SLICE2_APPROVED_WORK_IDS,
      ...B02_SLICE2_EXCLUDED_WORK_IDS,
    ]);

    let added = 0;
    let removed = 0;
    for (const [pid, dp] of deltaById.entries()) {
      const bp = baseById.get(pid);
      if (!bp) {
        added++;
        expect(B02_SLICE2_APPROVED_WORK_IDS).toContain(dp.work_id);
      } else {
        expect(dp.version_id).toBe(bp.version_id);
        expect(sha256(dp.exact_text)).toBe(sha256(bp.exact_text));
      }
    }
    for (const [pid, bp] of baseById.entries()) {
      if (!deltaById.has(pid)) {
        removed++;
        expect(allowedSet.has(bp.work_id)).toBe(true);
      }
    }
    expect(added).toBe(23);
    expect(removed).toBe(19);

    // Zero newly activated graph assertions; RD 646 excluded from active packaged graph
    const baseAsrts = baseStore.getAcceptedAssertionsForRelease(RELEASE_ID);
    const deltaAsrts = deltaStore.getAcceptedAssertionsForRelease(RELEASE_ID);
    const baseAsrtIds = new Set(baseAsrts.map((a) => a.assertion_id));
    for (const da of deltaAsrts) {
      expect(baseAsrtIds.has(da.assertion_id)).toBe(true);
      expect(da.subject).not.toBe("subreg.th.rc.royal_decree.646");
      expect(da.object).not.toBe("subreg.th.rc.royal_decree.646");
    }

    // RD 646 hard-excluded from runtime retrieval pool & citation candidates
    expect(deltaPsgs.some((p) => p.work_id === "subreg.th.rc.royal_decree.646")).toBe(false);
    const citationView = getUnifiedCitationLedgerView(deltaStore, RELEASE_ID);
    expect(citationView.documents["subreg.th.rc.royal_decree.646"]).toBeUndefined();
    expect(
      Object.values(citationView.passages).some(
        (p) => p.doc_id === "subreg.th.rc.royal_decree.646"
      )
    ).toBe(false);

    const rd646Retrieval = retrieveAuthorizedKnowledge(deltaStore, {
      release_id: RELEASE_ID,
      question: "พระราชกฤษฎีกา ฉบับที่ 646 พ.ศ. 2560 ลดอัตราภาษีมูลค่าเพิ่ม 15 พฤศจิกายน 2560",
      applicable_date: "2017-11-15",
      actor: ACTOR,
    });
    expect(
      rd646Retrieval.top_hits.some((h) => h.passage.work_id === "subreg.th.rc.royal_decree.646")
    ).toBe(false);
    expect(
      rd646Retrieval.matched_assertions.some(
        (a) =>
          a.subject === "subreg.th.rc.royal_decree.646" ||
          a.object === "subreg.th.rc.royal_decree.646"
      )
    ).toBe(false);
  });

  it("3. Preserves exact VAT decree date boundaries (RD 780->790->799->807) and uncovered dates (2017-11-15, 2022-06-15, 2027-10-01) with §80 first and zero guessed rate under delta overlay", async () => {
    const boundaryExpectations: Array<{
      iso: string;
      thaiDate: string;
      expectedWork: string;
      expectedVersion: string;
    }> = [
      { iso: "2024-09-30", thaiDate: "30 กันยายน 2567", expectedWork: "subreg.th.rc.royal_decree.780", expectedVersion: "ver.th.rc.royal_decree.780.v2" },
      { iso: "2024-10-01", thaiDate: "1 ตุลาคม 2567", expectedWork: "subreg.th.rc.royal_decree.790", expectedVersion: "ver.th.rc.royal_decree.790.v2" },
      { iso: "2025-09-30", thaiDate: "30 กันยายน 2568", expectedWork: "subreg.th.rc.royal_decree.790", expectedVersion: "ver.th.rc.royal_decree.790.v2" },
      { iso: "2025-10-01", thaiDate: "1 ตุลาคม 2568", expectedWork: "subreg.th.rc.royal_decree.799", expectedVersion: "ver.th.rc.royal_decree.799.v3" },
      { iso: "2026-09-30", thaiDate: "30 กันยายน 2569", expectedWork: "subreg.th.rc.royal_decree.799", expectedVersion: "ver.th.rc.royal_decree.799.v3" },
      { iso: "2026-10-01", thaiDate: "1 ตุลาคม 2569", expectedWork: "subreg.th.rc.royal_decree.807", expectedVersion: "ver.th.rc.royal_decree.807.v3" },
    ];

    for (const b of boundaryExpectations) {
      const q = `บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท ส่งมอบสินค้าและออกใบกำกับภาษีเมื่อวันที่ ${b.thaiDate} ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด`;
      const { capture } = await captureLlmAssembly(deltaStore, q, b.iso);
      expect(capture, `missing capture for ${b.iso}`).not.toBeNull();
      const pkt = capture!.actual_model_packet;
      const rc80Idx = pkt.findIndex((p) => p.work_id === "prov.th.rc.80");
      const decIdx = pkt.findIndex((p) => p.work_id === b.expectedWork);
      expect(rc80Idx, `RC §80 missing for ${b.iso}`).toBeGreaterThanOrEqual(0);
      expect(decIdx, `${b.expectedWork} missing for ${b.iso}`).toBeGreaterThan(rc80Idx);
      expect(pkt[decIdx].version_id).toBe(b.expectedVersion);
      expect(pkt.some((p) => p.work_id === "subreg.th.rc.royal_decree.646")).toBe(false);
    }

    // Uncovered dates: 2017-11-15 (RD 646), 2022-06-15 (historical gap), 2027-10-01 (post-RD 807)
    const uncoveredDates = [
      { iso: "2017-11-15", thai: "15 พฤศจิกายน 2560" },
      { iso: "2022-06-15", thai: "15 มิถุนายน 2565" },
      { iso: "2027-10-01", thai: "1 ตุลาคม 2570" },
    ];
    for (const u of uncoveredDates) {
      const q = `บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท ส่งมอบสินค้าและออกใบกำกับภาษีเมื่อวันที่ ${u.thai} ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด`;
      const ans = await queryKnowledge(
        {
          question: q,
          release_id: RELEASE_ID,
          applicable_date: u.iso,
          answer_generation_mode: "baseline_deterministic",
        },
        ACTOR,
        { store: deltaStore }
      );
      expect(ans.status).toBe("INSUFFICIENT_EVIDENCE");
      expect(ans.evidence.some((e) => e.work_id === "prov.th.rc.80")).toBe(true);
      expect(
        ans.evidence.some((e) =>
          /^subreg\.th\.rc\.royal_decree\.(646|780|790|799|807)$/.test(e.work_id)
        )
      ).toBe(false);
      expect(ans.answer).toContain("มาตรา 80");
      expect(ans.answer).toContain("ไม่สามารถยืนยันอัตราลดภาษีมูลค่าเพิ่ม");
    }
  });

  it("4. Excludes historical pre-2011 DG VAT 105 Clause 2(1) wording (e.g. 2009-06-15) and enforces No. 181 (>= 2011-03-29) & No. 122 (>= 2002-01-01) clause scopes", async () => {
    // Unit-level clause temporal eligibility checks
    expect(
      evaluateSlice2ClauseTemporalEligibility({
        work_id: "subreg.th.rd.dg_vat.105",
        passage_id: DG_VAT_105_CLAUSE_2_1_PASSAGE_ID,
        applicable_date_iso: "2009-06-15",
      }).eligible
    ).toBe(false);
    expect(
      evaluateSlice2ClauseTemporalEligibility({
        work_id: "subreg.th.rd.dg_vat.105",
        passage_id: DG_VAT_105_CLAUSE_2_1_PASSAGE_ID,
        applicable_date_iso: "2011-03-28",
      }).eligible
    ).toBe(false);
    expect(
      evaluateSlice2ClauseTemporalEligibility({
        work_id: "subreg.th.rd.dg_vat.105",
        passage_id: DG_VAT_105_CLAUSE_2_1_PASSAGE_ID,
        applicable_date_iso: "2011-03-29",
      }).eligible
    ).toBe(true);
    expect(
      evaluateSlice2ClauseTemporalEligibility({
        work_id: "subreg.th.rd.dg_vat.105",
        passage_id: "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_item_4",
        applicable_date_iso: "2001-12-31",
      }).eligible
    ).toBe(false);
    expect(
      evaluateSlice2ClauseTemporalEligibility({
        work_id: "subreg.th.rd.dg_vat.105",
        passage_id: "psg.b02.ext1.subreg_th_rd_dg_vat_105.clause_2_item_4",
        applicable_date_iso: "2002-01-01",
      }).eligible
    ).toBe(true);

    // Retrieval on 2009-06-15 MUST exclude DG VAT 105 Clause 2(1) and DG VAT 181
    const pre2011Retrieval = retrieveAuthorizedKnowledge(deltaStore, {
      release_id: RELEASE_ID,
      question:
        "ประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม ฉบับที่ 105 ข้อ 2 (1) ให้บริการแก่ผู้รับบริการในต่างประเทศและใช้บริการบางส่วนในราชอาณาจักร เมื่อวันที่ 15 มิถุนายน 2552",
      applicable_date: "2009-06-15",
      actor: ACTOR,
    });
    expect(
      pre2011Retrieval.top_hits.some(
        (h) => h.passage.passage_id === DG_VAT_105_CLAUSE_2_1_PASSAGE_ID
      )
    ).toBe(false);
    expect(
      pre2011Retrieval.top_hits.some((h) => h.passage.work_id === "subreg.th.rd.dg_vat.181")
    ).toBe(false);

    // Full query on 2009-06-15 MUST abstain with INSUFFICIENT_EVIDENCE and refuse backfilling from consolidated text
    const pre2011Answer = await queryKnowledge(
      {
        question:
          "บริษัทให้บริการแก่ผู้รับบริการในต่างประเทศและใช้บริการบางส่วนในราชอาณาจักร เมื่อวันที่ 15 มิถุนายน พ.ศ. 2552 ตามมาตรา 80/1 (2) และประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) ข้อ 2 (1) ได้รับสิทธิเสียภาษีมูลค่าเพิ่มร้อยละ 0 สำหรับส่วนที่ใช้ในต่างประเทศหรือไม่",
        release_id: RELEASE_ID,
        applicable_date: "2009-06-15",
        answer_generation_mode: "llm_grounded",
      },
      ACTOR,
      { store: deltaStore, captureRealAppEvidenceAssemblyOnly: true }
    );
    expect(pre2011Answer.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(pre2011Answer.answer).toContain("2009-06-15");
    expect(pre2011Answer.answer).toContain("2011-03-29");
    expect(pre2011Answer.answer).toContain("official_rd_consolidated_text");
    expect(
      pre2011Answer.evidence.some((e) => e.passage_id === DG_VAT_105_CLAUSE_2_1_PASSAGE_ID)
    ).toBe(false);
    expect(
      pre2011Answer.evidence.some((e) => e.work_id === "subreg.th.rd.dg_vat.181")
    ).toBe(false);
  });

  it("5. Verifies exact passage IDs, official URLs (2818.html, 3404.html, 44671.html + dgvat181.pdf, 3288.html), separated dates, and source classifications", () => {
    const state = deltaStore.getState();

    // RD 342
    const ver342 = state.versions["ver.th.rc.royal_decree.342.v2_proposed_ext1"];
    expect(ver342).toBeDefined();
    expect(ver342.version_label).toContain("official_rd_webpage_transcription");
    expect(ver342.enactment_date).toBe("1998-12-24");
    expect(ver342.publication_date).toBe("1998-12-31");
    expect(ver342.commencement_date).toBe("1999-01-01");
    expect(ver342.legal_applicability[0].valid_from).toBe("1999-01-01");
    expect(ver342.legal_applicability[0].conditions).toContain("gazette_scan_verified:false");
    const psg342Sec4 = state.passages["psg.b02.ext1.subreg_th_rc_royal_decree_342.sec_4_complete"];
    const psg342Note = state.passages["psg.b02.ext1.subreg_th_rc_royal_decree_342.note_and_gazette_ref"];
    expect(psg342Sec4.real_locator.origin_uri).toBe("https://www.rd.go.th/2818.html");
    expect(psg342Sec4.statement_role).toBe("statutory_text");
    expect(psg342Note.statement_role).toBe("official_reasoning");
    expect(psg342Note.exact_text).toContain("หมายเหตุ :-");

    // DG VAT 28
    const ver28 = state.versions["ver.th.rd.dg_vat.28.v2_proposed_ext1"];
    expect(ver28).toBeDefined();
    expect(ver28.version_label).toContain("official_rd_webpage_transcription");
    expect(ver28.enactment_date).toBe("1992-03-05");
    expect(ver28.publication_date).toBeNull();
    expect(ver28.commencement_date).toBe("1992-01-01");
    expect(ver28.legal_applicability[0].valid_from).toBe("1992-01-01");
    expect(
      state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"].real_locator.origin_uri
    ).toBe("https://www.rd.go.th/3404.html");
    expect(
      state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5"].real_locator.origin_uri
    ).toBe("https://www.rd.go.th/3404.html");

    // DG VAT 181
    const ver181 = state.versions["ver.th.rd.dg_vat.181.v2_proposed_ext1"];
    expect(ver181).toBeDefined();
    expect(ver181.version_label).toContain("official_rd_webpage_transcription");
    expect(ver181.enactment_date).toBe("2011-03-29");
    expect(ver181.commencement_date).toBe("2011-03-29");
    expect(ver181.publication_date).toBe("2011-05-11");
    expect(
      ver181.legal_applicability[0].conditions.some((c) =>
        c.includes("https://www.rd.go.th/fileadmin/user_upload/kormor/newlaw/dgvat181.pdf")
      )
    ).toBe(true);
    const psg181Cl2 = state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_181.clause_2_and_issuance"];
    expect(psg181Cl2.real_locator.origin_uri).toBe("https://www.rd.go.th/44671.html");
    expect(psg181Cl2.exact_text).toContain("ตั้งแต่วันที่ลงในประกาศนี้เป็นต้นไป");
    const ctx181 = resolveClauseRetrievalContextForPassage(state, psg181Cl2);
    expect(
      ctx181.dependent_conditions_or_exceptions.some(
        (c) =>
          c.includes("ตั้งแต่วันประกาศเป็นต้นไป") &&
          c.includes("2011-05-11") &&
          c.includes("NOT a verbatim Gazette copy")
      )
    ).toBe(true);

    // DG VAT 105
    const ver105 = state.versions["ver.th.rd.dg_vat.105.v2_proposed_ext1"];
    expect(ver105).toBeDefined();
    expect(ver105.version_label).toContain("official_rd_consolidated_text");
    expect(ver105.is_consolidated_derived).toBe(true);
    expect(ver105.enactment_date).toBe("2000-07-12");
    expect(ver105.commencement_date).toBe("2000-08-01");
    expect(ver105.publication_date).toBeNull();
    expect(
      state.passages[DG_VAT_105_CLAUSE_2_1_PASSAGE_ID].real_locator.origin_uri
    ).toBe("https://www.rd.go.th/3288.html");
  });

  it("6. Row 37 Engineering Check: model receives BOTH DG VAT 105 Clause 2 lead-in AND full Clause 3 payment-evidence + no-compensation exception without altering verbatim spans", async () => {
    const state = deltaStore.getState();
    const psgCl21 = state.passages[DG_VAT_105_CLAUSE_2_1_PASSAGE_ID];
    const psgCl3 = state.passages[DG_VAT_105_CLAUSE_3_PASSAGE_ID];
    expect(psgCl21).toBeDefined();
    expect(psgCl3).toBeDefined();

    const origCl21Sha = sha256(psgCl21.exact_text);
    const origCl3Sha = sha256(psgCl3.exact_text);

    const EXPECTED_CL2_LEAD_IN =
      "ข้อ 2 กำหนดให้การประกอบกิจการดังต่อไปนี้ เป็นการให้บริการที่กระทำในราชอาณาจักรและได้มีการใช้บริการนั้นในต่างประเทศ ตามมาตรา 80/1(2) แห่ง ประมวลรัษฎากร";
    const EXPECTED_NO_COMP_EXCEPTION =
      "เว้นแต่ กรณีผู้ประกอบการจดทะเบียนให้บริการโดยไม่มีค่าตอบแทนก็ไม่จำต้องมีหลักฐานแสดงการชำระราคาค่าบริการ";

    // A. Direct resolver on Clause 2(1) AND Clause 3
    for (const [label, psg, origSha] of [
      ["Clause 2(1)", psgCl21, origCl21Sha],
      ["Clause 3", psgCl3, origCl3Sha],
    ] as const) {
      const ctx = resolveClauseRetrievalContextForPassage(state, psg);
      expect(sha256(psg.exact_text), `${label} verbatim mutated`).toBe(origSha);
      expect(ctx.verbatim_span_preserved).toBe(true);
      expect(ctx.parent_clause_lead_in, `${label} missing Clause 2 lead-in`).toContain(
        EXPECTED_CL2_LEAD_IN
      );
      expect(
        ctx.dependent_conditions_or_exceptions.some(
          (c) =>
            c.includes("ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐานแสดงการชำระราคา") &&
            c.includes(EXPECTED_NO_COMP_EXCEPTION)
        ),
        `${label} missing full Clause 3 payment-evidence + no-compensation exception`
      ).toBe(true);

      // Evidence drawer also exposes separate retrieval_context with verbatim span untouched
      const drawer = resolveAuthorizedEvidence(deltaStore, psg.passage_id, ACTOR);
      expect(drawer.allowed).toBe(true);
      expect(sha256(drawer.passage!.exact_text)).toBe(origSha);
      expect(drawer.retrieval_context?.parent_clause_lead_in).toContain(EXPECTED_CL2_LEAD_IN);
      expect(
        drawer.retrieval_context?.dependent_conditions_or_exceptions.some((c) =>
          c.includes(EXPECTED_NO_COMP_EXCEPTION)
        )
      ).toBe(true);
    }

    // B. LLM Prompt serialization (`buildGroundedPassagePack` + `buildGroundedLlmUserPrompt`)
    //    even if ONLY Clause 2(1) OR ONLY Clause 3 is passed in isolation!
    const q =
      "บริษัทจดทะเบียนภาษีมูลค่าเพิ่มในไทยให้บริการออกแบบระบบแก่ลูกค้าในต่างประเทศ เมื่อวันที่ 15 พฤศจิกายน 2568 โดยใช้บริการบางส่วนในไทยและบางส่วนในต่างประเทศ ตามมาตรา 80/1 (2) และประกาศอธิบดีฯ VAT (ฉบับที่ 105) ต้องเสียภาษีมูลค่าเพิ่มและมีหลักฐานชำระราคาอย่างไร";
    const factLedger = buildStructuredCaseFactLedger({ question: q, applicableDate: "2025-11-15" });

    for (const isolatedPsg of [psgCl21, psgCl3]) {
      const pack = buildGroundedPassagePack({
        passages: [isolatedPsg],
        state,
        controllingDateIso: "2025-11-15",
      });
      expect(pack).toHaveLength(1);
      expect(pack[0].verbatim_text).toBe(isolatedPsg.exact_text);
      const userPrompt = buildGroundedLlmUserPrompt({
        question: q,
        factLedger,
        passagePack: pack,
      });
      expect(userPrompt).toContain(EXPECTED_CL2_LEAD_IN);
      expect(userPrompt).toContain("ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐานแสดงการชำระราคา");
      expect(userPrompt).toContain(EXPECTED_NO_COMP_EXCEPTION);
      expect(userPrompt).toContain('"retrieval_context"');
    }

    // C. End-to-end `queryKnowledge` evidence assembly for service partly used abroad
    const { capture } = await captureLlmAssembly(deltaStore, q, "2025-11-15");
    expect(capture).not.toBeNull();
    const pktIds = capture!.actual_model_packet.map((p) => p.passage_id);
    expect(pktIds).toContain(DG_VAT_105_CLAUSE_2_1_PASSAGE_ID);
    expect(pktIds).toContain(DG_VAT_105_CLAUSE_3_PASSAGE_ID);
  });

  it("7. Verifies RD 342 §4(6) all 7 exceptions (ก)–(ช) untruncated + separate official_reasoning note, and DG VAT 28 Clause 2 certificates + Clause 5 partial 0% limit", async () => {
    const state = deltaStore.getState();

    // RD 342: all 7 exceptions (ก)–(ช) intact & NOT truncated in GroundedPassagePack
    const psg342Sec4 = state.passages["psg.b02.ext1.subreg_th_rc_royal_decree_342.sec_4_complete"];
    const pack342 = buildGroundedPassagePack({
      passages: [psg342Sec4],
      state,
      controllingDateIso: "2025-11-15",
    });
    expect(pack342).toHaveLength(1);
    expect(pack342[0].verbatim_text).toBe(psg342Sec4.exact_text);
    for (const marker of ["(ก)", "(ข)", "(ค)", "(ง)", "(จ)", "(ฉ)", "(ช)"]) {
      expect(pack342[0].verbatim_text, `RD 342 §4(6) missing exception ${marker}`).toContain(
        marker
      );
    }

    const { capture: cap342 } = await captureLlmAssembly(
      deltaStore,
      "บุคคลธรรมดาได้รับมรดกที่ดินมาในปี พ.ศ. 2567 และขายที่ดินในวันที่ 15 พฤศจิกายน 2568 ต้องเสียภาษีธุรกิจเฉพาะหรือไม่ ตามมาตรา 91/2 (6) และพระราชกฤษฎีกา (ฉบับที่ 342) พ.ศ. 2541",
      "2025-11-15"
    );
    expect(cap342).not.toBeNull();
    expect(
      cap342!.actual_model_packet.some(
        (p) =>
          p.passage_id === "psg.b02.ext1.subreg_th_rc_royal_decree_342.sec_4_complete" &&
          p.version_id === "ver.th.rc.royal_decree.342.v2_proposed_ext1" &&
          p.official_url === "https://www.rd.go.th/2818.html"
      )
    ).toBe(true);
    // Explanatory note (`official_reasoning`) stays strictly separate from operative statutory_text
    expect(
      cap342!.actual_model_packet.some(
        (p) => p.passage_id === "psg.b02.ext1.subreg_th_rc_royal_decree_342.note_and_gazette_ref"
      )
    ).toBe(false);

    // DG VAT 28: Clause 2 certificates (1)–(8) AND Clause 5 partial 0% limit
    const psg28Cl2 = state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"];
    const psg28Cl5 = state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5"];
    for (const item of ["(1)", "(2)", "(3)", "(4)", "(5)", "(6)", "(7)", "(8)"]) {
      expect(psg28Cl2.exact_text).toContain(item);
    }
    expect(psg28Cl5.exact_text).toContain("เฉพาะส่วนของค่าสินค้าหรือค่าบริการที่ได้รับชำระจากเงินช่วยเหลือจากต่างประเทศ");
    expect(psg28Cl5.exact_text).toContain("ร้อยละ 0");

    const { capture: cap28 } = await captureLlmAssembly(
      deltaStore,
      "ผู้ประกอบการจดทะเบียนขายอุปกรณ์ให้ส่วนราชการตามโครงการเงินกู้จากต่างประเทศที่กระทรวงการคลังเห็นชอบตามมาตรา 80/1 (4) เมื่อวันที่ 15 พฤศจิกายน 2568 ชำระด้วยเงินกู้ต่างประเทศบางส่วน ตามประกาศอธิบดีฯ VAT (ฉบับที่ 28) ข้อ 2 และข้อ 5 ต้องใช้หนังสือรับรองอย่างไรและได้อัตราร้อยละ 0 เฉพาะส่วนใด",
      "2025-11-15"
    );
    expect(cap28).not.toBeNull();
    const pkt28Ids = cap28!.actual_model_packet.map((p) => p.passage_id);
    expect(pkt28Ids).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2");
    expect(pkt28Ids).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5");
    expect(
      cap28!.actual_model_packet
        .filter((p) => p.work_id === "subreg.th.rd.dg_vat.28")
        .every(
          (p) =>
            p.version_id === "ver.th.rd.dg_vat.28.v2_proposed_ext1" &&
            p.official_url === "https://www.rd.go.th/3404.html"
        )
    ).toBe(true);
  });

  it("8. Reports delta package ID, delta manifest SHA-256, frozen RC8 fingerprint, graph mode, and ready projections cleanly on /api/v1/knowledge/environment", async () => {
    const diag = inspectReleaseProjectionDiagnostics(deltaStore, RELEASE_ID);
    expect(diag.lexical.status).toBe("ready");
    expect(diag.graph.status).toBe("ready");
    expect(diag.lexical.tokenizer_parity_verified).toBe(true);

    setDefaultKnowledgeStoreForTesting(deltaStore);
    try {
      const res = await getKnowledgeEnvironment(
        new Request("http://localhost:3000/api/v1/knowledge/environment")
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body.ok).toBe(true);
      expect(body.data_version.release_id).toBe(RELEASE_ID);
      expect(body.data_version.frozen_rc8_corpus_fingerprint_sha256).toBe(FROZEN_RC8_FP);
      expect(body.data_version.corpus_fingerprint_verified).toBe(true);
      expect(body.data_version.delta_overlay.enabled).toBe(true);
      expect(body.data_version.delta_overlay.delta_package_id).toBe(B02_SLICE2_DELTA_PACKAGE_ID);
      expect(body.data_version.delta_overlay.delta_manifest_sha256).toBe(
        loadedDelta.manifestSha256
      );
      expect(body.data_version.delta_overlay.activated_graph_relationships).toEqual([]);
      expect(body.data_version.delta_overlay.excluded_work_ids).toEqual([
        "subreg.th.rc.royal_decree.646",
      ]);
      expect(body.environment.graph_runtime.configured_backend).toBe("rc8_packaged_graph");
      expect(body.environment.graph_runtime.graph_mode).toBe(
        "rc8_packaged_graph_with_b02_slice2_delta_overlay"
      );
      expect(body.environment.graph_runtime.live_graph_cutover_enabled).toBe(false);
    } finally {
      setDefaultKnowledgeStoreForTesting(null);
    }
  });

  it("9. Regression (SLICE2_SYNTH_02): retrieves, packs, and verifies BOTH DG VAT 28 clause_2 AND clause_5 for 60%/40% partial foreign-funded payment while blocking hallucinated numbers", async () => {
    const state = deltaStore.getState();
    const psg28Cl2 = state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"];
    const psg28Cl5 = state.passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5"];
    const origCl2Sha = sha256(psg28Cl2.exact_text);
    const origCl5Sha = sha256(psg28Cl5.exact_text);

    // 1. Clause 2 retrieval_context links Clause 5 ('ในข้อ 2') without mutating verbatim exact_text
    const ctxCl2 = resolveClauseRetrievalContextForPassage(state, psg28Cl2);
    expect(sha256(psg28Cl2.exact_text)).toBe(origCl2Sha);
    expect(sha256(psg28Cl5.exact_text)).toBe(origCl5Sha);
    expect(ctxCl2.verbatim_span_preserved).toBe(true);
    expect(
      ctxCl2.dependent_conditions_or_exceptions.some(
        (c) =>
          c.includes("ข้อ 5") &&
          c.includes("ตามหนังสือรับรองในข้อ 2 เท่านั้นที่ใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0")
      )
    ).toBe(true);

    // 2. Real-corpus-DF delta lexical retrieval ranks DG VAT 28 clause_5 + clause_2 cleanly
    //    WITHOUT unrelated SBT RD 342 polluting VAT retrieval top_hits
    const synth02Prompt =
      "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) แห่งประมวลรัษฎากร ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 โดยส่วนราชการชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน (ร้อยละ 60 ของมูลค่า) และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 ที่มีรายการบังคับอย่างไร และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ครอบคลุมมูลค่าทั้งหมดหรือเฉพาะส่วนใดตามข้อ 5";

    const retrieval = retrieveAuthorizedKnowledge(deltaStore, {
      question: synth02Prompt,
      release_id: RELEASE_ID,
      applicable_date: "2025-11-15",
      actor: ACTOR,
    });
    const topHitIds = retrieval.top_hits.map((h) => h.passage.passage_id);
    expect(topHitIds).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2");
    expect(topHitIds).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5");
    expect(
      retrieval.top_hits.some((h) => h.passage.work_id === "subreg.th.rc.royal_decree.342")
    ).toBe(false);

    // 3. End-to-end grounded verification with a realistic 2-issue LLM draft mentioning BOTH
    //    the user-stated 60% foreign-loan portion (0% under Clause 5) AND the complementary 40%
    //    national-budget remaining portion (not covered by 100% / 0%): BOTH clause_2 & clause_5 pass!
    let assembledPacket: NonNullable<RealAppEvidenceAssemblyCapture["actual_model_packet"]> = [];
    const verifiedAns = await queryKnowledge(
      {
        question: synth02Prompt,
        release_id: RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
      },
      ACTOR,
      {
        store: deltaStore,
        onRealAppEvidenceAssembly: (cap) => {
          assembledPacket = cap.actual_model_packet;
        },
        llmMockInvokerForTesting: async (): Promise<GroundedLlmDraftResponse> => ({
          answer_status: "ANSWERED",
          overall_summary_th:
            "ต้องมีหนังสือรับรองที่มีรายการบังคับครบ 8 รายการตามข้อ 2 และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้ต่างประเทศร้อยละ 60 ตามข้อ 5 เท่านั้น ไม่ครอบคลุมส่วนที่เหลือร้อยละ 40 ที่ชำระจากงบประมาณแผ่นดิน",
          case_facts_used: [
            {
              fact_label_th: "การชำระค่าสินค้าบางส่วนด้วยเงินกู้ต่างประเทศ",
              original_fact_th:
                "ชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน (ร้อยละ 60 ของมูลค่า) และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน",
              source_turn: 1,
              legal_significance_th: "ปรับใช้ข้อ 2 และข้อ 5 แห่งประกาศอธิบดีฯ VAT (ฉบับที่ 28)",
            },
          ],
          issues: [
            {
              issue_id: "issue_1",
              issue_title_th: "ข้อกำหนดหนังสือรับรองและรายการบังคับตามข้อ 2",
              party_or_scope_th: "กรมชลประทานและผู้ประกอบการจดทะเบียน",
              conclusion_th:
                "กรมชลประทานต้องออกหนังสือรับรองการชำระค่าสินค้าจากเงินกู้ที่ได้รับความเห็นชอบจากกระทรวงการคลังทุกครั้งที่มีการซื้อสินค้า โดยมีรายการบังคับครบ (1)–(8) ตามข้อ 2 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28)",
              material_facts_relied_on: [
                "ขายอุปกรณ์ให้กรมชลประทานตามโครงการเงินกู้ต่างประเทศที่กระทรวงการคลังเห็นชอบตามมาตรา 80/1 (4)",
              ],
              governing_passage_ids: [
                "psg.e8012d09c20b8e",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_1",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_3_and_4",
              ],
              asserted_authorities: [
                { work_id: "prov.th.rc.80/1", section: "มาตรา 80/1 (4)" },
                { work_id: "subreg.th.rd.dg_vat.28", section: "ข้อ 1–4" },
              ],
              contrast_mentions: [],
              application_explanation_th:
                "ตามมาตรา 80/1 (4) และข้อ 1–2 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ส่วนราชการต้องออกหนังสือรับรองที่มีชื่อ ที่อยู่ เลขที่หนังสือ รายการและมูลค่าสินค้า วันเดือนปี ลายมือชื่อผู้มีอำนาจ และข้อความแสดงแหล่งที่มาของเงินกู้จากต่างประเทศ พร้อมจัดส่งสำเนาตามข้อ 3 และข้อ 4",
              authority_distinction_note_th:
                "มาตรา 80/1 (4) เป็นกฎหมายแม่บท และประกาศอธิบดีฯ VAT (ฉบับที่ 28) เป็นกฎหมายลำดับรองที่บังคับใช้โดยตรง",
              proposed_calculation: null,
              missing_facts_or_uncertainties_th: [],
            },
            {
              issue_id: "issue_2",
              issue_title_th: "ขอบเขตสิทธิอัตราภาษีมูลค่าเพิ่มร้อยละ 0 กรณีชำระบางส่วนตามข้อ 5",
              party_or_scope_th: "ส่วนที่ชำระด้วยเงินกู้ต่างประเทศร้อยละ 60 และส่วนที่เหลือร้อยละ 40",
              conclusion_th:
                "ไม่ได้รับสิทธิครอบคลุมมูลค่าทั้งหมด (ร้อยละ 100) แต่ได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 (ร้อยละ 60 ของมูลค่า) เท่านั้นตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ส่วนที่เหลือร้อยละ 40 ที่ชำระด้วยงบประมาณแผ่นดินไม่ได้รับสิทธิใช้อัตราร้อยละ 0",
              material_facts_relied_on: [
                "ชำระค่าสินค้าด้วยเงินกู้ต่างประเทศร้อยละ 60 และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน",
              ],
              governing_passage_ids: [
                "psg.e8012d09c20b8e",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5",
              ],
              asserted_authorities: [
                { work_id: "prov.th.rc.80/1", section: "มาตรา 80/1 (4)" },
                { work_id: "subreg.th.rd.dg_vat.28", section: "ข้อ 2 และข้อ 5" },
              ],
              contrast_mentions: [],
              application_explanation_th:
                "ตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ในกรณีที่ส่วนราชการจ่ายเงินกู้ตามโครงการเงินกู้ตามข้อ 1 ชำระค่าสินค้าแต่เพียงบางส่วน เฉพาะส่วนของค่าสินค้าที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 (ร้อยละ 60) เท่านั้นที่ใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ส่วนที่เหลือร้อยละ 40 ที่ชำระจากงบประมาณแผ่นดินไม่อยู่ในขอบเขตอัตราร้อยละ 0 ตามมาตรา 80/1 (4)",
              authority_distinction_note_th:
                "ข้อ 5 แห่งประกาศอธิบดีฯ VAT (ฉบับที่ 28) จำกัดขอบเขตอัตราร้อยละ 0 เฉพาะส่วนที่ชำระจากเงินกู้ต่างประเทศตามหนังสือรับรองในข้อ 2",
              proposed_calculation: null,
              missing_facts_or_uncertainties_th: [],
            },
          ],
          assumptions_th: [],
          clarification_questions_th: [],
          evidence_gaps_th: [],
        }),
      }
    );

    const pktIds = assembledPacket.map((p) => p.passage_id);
    expect(pktIds).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2");
    expect(pktIds).toContain("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5");
    expect(verifiedAns.status).toBe("ANSWERED");
    expect(verifiedAns.claims).toHaveLength(2);
    const publishedPids = new Set([
      ...verifiedAns.evidence.map((e) => e.passage_id),
      ...verifiedAns.claims.flatMap((c) => c.supporting_passage_ids),
    ]);
    expect(publishedPids.has("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2")).toBe(true);
    expect(publishedPids.has("psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5")).toBe(true);
    expect(
      verifiedAns.evidence
        .filter((e) => e.work_id === "subreg.th.rd.dg_vat.28")
        .every(
          (e) =>
            e.version_id === "ver.th.rd.dg_vat.28.v2_proposed_ext1" &&
            e.locator.origin_uri === "https://www.rd.go.th/3404.html"
        )
    ).toBe(true);

    // 4. Negative guard: an ungrounded hallucinated percentage (e.g. ร้อยละ 35) MUST still fail closed!
    const hallucinatedAns = await queryKnowledge(
      {
        question: synth02Prompt,
        release_id: RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
      },
      ACTOR,
      {
        store: deltaStore,
        llmMockInvokerForTesting: async (): Promise<GroundedLlmDraftResponse> => ({
          answer_status: "ANSWERED",
          overall_summary_th: "ส่วนที่เหลือร้อยละ 35 ต้องเสียภาษี",
          case_facts_used: [],
          issues: [
            {
              issue_id: "issue_bad_pct",
              issue_title_th: "ขอบเขตอัตราร้อยละ 0 ตามข้อ 5",
              party_or_scope_th: "ผู้ขาย",
              conclusion_th:
                "เฉพาะส่วนร้อยละ 60 ได้รับสิทธิร้อยละ 0 ตามข้อ 5 ส่วนที่เหลือร้อยละ 35 ต้องเสียภาษี",
              material_facts_relied_on: ["ชำระบางส่วนร้อยละ 60"],
              governing_passage_ids: [
                "psg.e8012d09c20b8e",
                "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5",
              ],
              asserted_authorities: [
                { work_id: "prov.th.rc.80/1", section: "มาตรา 80/1 (4)" },
                { work_id: "subreg.th.rd.dg_vat.28", section: "ข้อ 5" },
              ],
              contrast_mentions: [],
              application_explanation_th:
                "ตามข้อ 5 เฉพาะส่วนร้อยละ 60 ใช้อัตราร้อยละ 0 ส่วนที่เหลือร้อยละ 35 ไม่ได้รับสิทธิ",
              authority_distinction_note_th: "ประกาศอธิบดีฯ VAT (ฉบับที่ 28)",
              proposed_calculation: null,
              missing_facts_or_uncertainties_th: [],
            },
          ],
          assumptions_th: [],
          clarification_questions_th: [],
          evidence_gaps_th: [],
        }),
      }
    );
    expect(
      (hallucinatedAns.coverage_warnings || []).some(
        (w) => w.includes("issue_bad_pct") && w.includes("UNGROUNDED_NUMERIC_ASSERTION")
      )
    ).toBe(true);
  });
});
