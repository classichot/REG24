/**
 * REG24 Batch 2 — Group 1 Remediation Regression Suite (23 Code Findings)
 *
 * Explicitly verifies:
 * 1. All 17 `ORPHANED_SUBITEM_CHUNK_NO_CHAPEAU` passages (RC §§77/1, 78/1, 80/1, 81, 42, 48, 65 ทวิ,
 *    65 ตรี, and DG VAT 105) restore governing section/clause lead-in (`governing_lead_in`,
 *    `parent_clause_lead_in`, `parent_provision_ref`, `dependent_conditions_or_exceptions`) as
 *    SEPARATE structured retrieval context while keeping verbatim `exact_text` bit-for-bit untouched.
 * 2. Deep end-to-end separation tests for `prov.th.rc.78/1` (§78/1 Unit 2) and
 *    `subreg.th.rd.dg_vat.105` (DG VAT 105 Unit 4) across resolver, evidence drawer, retrieval,
 *    and Grounded LLM passage pack assembly.
 * 3. All 4 `ORPHANED_AMENDMENT_NOTE_CHUNK` passages (RC §§77/1 Units 4 & 6, §42 Unit 5, §65 ทวิ Unit 7)
 *    link their leading detached amendment/repeal notes to the exact preceding qualified clause
 *    (`linked_amendment_notes`), mark leading notes as non-standalone (`not_standalone_rule: true`),
 *    and suppress bare detached amendment-note-only passages (`psg.67c1626b858fae` + synthetic bare notes)
 *    from standalone retrieval or citation.
 * 4. Updated `legal-structural-chunker.ts` preserves governing lead-in context separately from verbatim
 *    `raw_text`, keeps amendment notes bound to their qualified clause (0 detached note chunks),
 *    uses cryptographic SHA-256 hashes, and handles Thai Pali ordinals (`นว`, `ทศ`..`อัฏฐารส`).
 * 5. Both `prov.th.rc.49_ทวิ` anchor findings (`MISSING_OFFICIAL_PAGE_ANCHOR` +
 *    `HARDCODED_RESOLVER_ANCHOR_MISMATCH`) resolve strictly to `https://www.rd.go.th/5937.html#mata49_2`
 *    across `evidence.ts`, `claim-traceability-engine.ts`, `retrieval.ts`, and `queryKnowledge`,
 *    with ZERO `#mata49bis` anywhere.
 * 6. All 5 cleared Slice 1 sources and their 17 passages remain 100% bit-for-bit untouched.
 */

import * as crypto from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DurableKnowledgeStore } from "../../src/core/knowledge/store";
import { resolveAuthorizedEvidence } from "../../src/core/knowledge/evidence";
import {
  buildOfficialUrlWithAnchor,
  getUnifiedCitationLedgerView,
  reopenSavedTraceableAnswerWithPostgres,
  resolveVerifiedOfficialUrlForDoc,
  selectBestOfficialLocation,
} from "../../src/core/knowledge/claim-traceability-engine";
import {
  loadPinnedPassageFromPostgres,
  loadSavedAnswerFromPostgres,
  persistAnswerRevisionToPostgres,
  setCustomCitationDbTransportForTesting,
} from "../../src/core/knowledge/citation-postgres-store";
import {
  isBareDetachedAmendmentNotePassage,
  normalizeOfficialLocatorUri,
  resolveClauseRetrievalContextForPassage,
} from "../../src/core/knowledge/clause-context-resolver";
import { retrieveAuthorizedKnowledge } from "../../src/core/knowledge/retrieval";
import { buildGroundedPassagePack } from "../../src/core/knowledge/grounded-llm-drafter";
import { queryKnowledge } from "../../src/core/knowledge/query";
import {
  chunkLegalDocumentRecord,
  extractLegalCitations,
} from "../../src/core/ingestion/legal-structural-chunker";
import type { Actor, Passage } from "../../src/core/knowledge/contracts";
import type { LegalResourceMasterRecord } from "../../src/core/data/legal-resource-master-loader";

const STORE_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const RELEASE_ID = "rel.B01.rc8";

const ACTOR: Actor = {
  actor_id: "usr.b02_group1_code_fixes_test",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Exact 17 `ORPHANED_SUBITEM_CHUNK_NO_CHAPEAU` findings from `thai_boundary_inspection.json`.
 */
const ALL_17_ORPHANED_SUBITEM_FINDINGS: Array<{
  finding_label: string;
  work_id: string;
  passage_id: string;
  expected_verbatim_prefix: string;
  expected_governing_lead_in_contains: string;
  expected_parent_clause_contains?: string;
  expected_condition_contains?: string;
}> = [
  {
    finding_label: "RC §77/1 Unit 2",
    work_id: "prov.th.rc.77/1",
    passage_id: "psg.2478d7a22a31b6",
    expected_verbatim_prefix: "(7)",
    expected_governing_lead_in_contains: "มาตรา 77/1 ในหมวดนี้ เว้นแต่ข้อความจะแสดงให้เห็นเป็นอย่างอื่น",
    expected_condition_contains: "เว้นแต่ข้อความจะแสดงให้เห็นเป็นอย่างอื่น",
  },
  {
    finding_label: "RC §77/1 Unit 7",
    work_id: "prov.th.rc.77/1",
    passage_id: "psg.b1fbdaed9f07b2",
    expected_verbatim_prefix: "(ก)",
    expected_governing_lead_in_contains: "มาตรา 77/1 ในหมวดนี้",
    expected_parent_clause_contains: "(14) “ส่งออก”",
  },
  {
    finding_label: "RC §77/1 Unit 9",
    work_id: "prov.th.rc.77/1",
    passage_id: "psg.23b0a627a3d434",
    expected_verbatim_prefix: "(21)",
    expected_governing_lead_in_contains: "มาตรา 77/1 ในหมวดนี้",
  },
  {
    finding_label: "RC §78/1 Unit 2",
    work_id: "prov.th.rc.78/1",
    passage_id: "psg.1d6c914482f824",
    expected_verbatim_prefix: "(ก) ได้ออกใบกำกับภาษี",
    expected_governing_lead_in_contains: "มาตรา 78/1 ภายใต้บังคับมาตรา 78/3 ความรับผิดในการเสียภาษีมูลค่าเพิ่มที่เกิดจากการให้บริการ",
    expected_parent_clause_contains: "(2) การให้บริการตามสัญญาที่กำหนดค่าตอบแทนตามส่วนของบริการ",
    expected_condition_contains: "เว้นแต่กรณีที่ได้มีการกระทำดังต่อไปนี้เกิดขึ้นก่อนได้รับชำระราคาค่าบริการตามส่วนของบริการที่สิ้นสุดลง",
  },
  {
    finding_label: "RC §80/1 Unit 2",
    work_id: "prov.th.rc.80/1",
    passage_id: "psg.e8012d09c20b8e",
    expected_verbatim_prefix: "(4)",
    expected_governing_lead_in_contains: "มาตรา 80/1 ให้ใช้อัตราภาษีร้อยละ 0 ในการคำนวณภาษีมูลค่าเพิ่ม",
  },
  {
    finding_label: "RC §81 Unit 5",
    work_id: "prov.th.rc.81",
    passage_id: "psg.d277354ffa4d5f",
    expected_verbatim_prefix: "(ท)",
    expected_governing_lead_in_contains: "มาตรา 81 ให้ยกเว้นภาษีมูลค่าเพิ่มสำหรับการประกอบกิจการประเภทต่าง ๆ ดังต่อไปนี้",
    expected_parent_clause_contains: "(1) การขายสินค้าที่มิใช่การส่งออก หรือการให้บริการดังต่อไปนี้",
    expected_condition_contains: "การยกเว้นภาษีมูลค่าเพิ่มสำหรับการประกอบกิจการตามมาตรานี้",
  },
  {
    finding_label: "RC §42 Unit 2",
    work_id: "prov.th.rc.42",
    passage_id: "psg.6c8ede96613303",
    expected_verbatim_prefix: "(4)",
    expected_governing_lead_in_contains: "มาตรา 42 เงินได้พึงประเมินประเภทต่อไปนี้ ให้ได้รับยกเว้นไม่ต้องรวมคำนวณเพื่อเสียภาษีเงินได้",
  },
  {
    finding_label: "RC §42 Unit 3",
    work_id: "prov.th.rc.42",
    passage_id: "psg.9a52056eebcd0b",
    expected_verbatim_prefix: "(ข)",
    expected_governing_lead_in_contains: "มาตรา 42 เงินได้พึงประเมินประเภทต่อไปนี้",
    expected_parent_clause_contains: "(8) ดอกเบี้ยดังต่อไปนี้",
  },
  {
    finding_label: "RC §42 Unit 4",
    work_id: "prov.th.rc.42",
    passage_id: "psg.d1a2f3d213ae68",
    expected_verbatim_prefix: "(10)",
    expected_governing_lead_in_contains: "มาตรา 42 เงินได้พึงประเมินประเภทต่อไปนี้",
  },
  {
    finding_label: "RC §48 Unit 3",
    work_id: "prov.th.rc.48",
    passage_id: "psg.bf16a87e2d1f29",
    expected_verbatim_prefix: "(ข)",
    expected_governing_lead_in_contains: "มาตรา 48 เงินได้พึงประเมินต้องเสียภาษีเงินได้ดังต่อไปนี้",
    expected_parent_clause_contains: "(3) ผู้มีเงินได้จะเลือกเสียภาษีในอัตราร้อยละ 15.0",
  },
  {
    finding_label: "RC §48 Unit 8",
    work_id: "prov.th.rc.48",
    passage_id: "psg.975f660d15bdaf",
    expected_verbatim_prefix: "(6)",
    expected_governing_lead_in_contains: "มาตรา 48 เงินได้พึงประเมินต้องเสียภาษีเงินได้ดังต่อไปนี้",
  },
  {
    finding_label: "RC §65 ทวิ Unit 5",
    work_id: "prov.th.rc.65_ทวิ",
    passage_id: "psg.c3e367ae68c051",
    expected_verbatim_prefix: "(ข)",
    expected_governing_lead_in_contains: "มาตรา 65 ทวิ การคำนวณกำไรสุทธิและขาดทุนสุทธิในส่วนนี้ให้เป็นไปตามเงื่อนไขดังต่อไปนี้",
    expected_parent_clause_contains: "(5) เงินตรา ทรัพย์สิน หรือหนี้สินซึ่งมีค่าหรือราคาเป็นเงินตราต่างประเทศ",
  },
  {
    finding_label: "RC §65 ทวิ Unit 9",
    work_id: "prov.th.rc.65_ทวิ",
    passage_id: "psg.5a648b945c5047",
    expected_verbatim_prefix: "(10)",
    expected_governing_lead_in_contains: "มาตรา 65 ทวิ การคำนวณกำไรสุทธิและขาดทุนสุทธิในส่วนนี้ให้เป็นไปตามเงื่อนไขดังต่อไปนี้",
    expected_condition_contains: "ความในวรรคหนึ่งมิให้ใช้บังคับในกรณีที่บริษัทจำกัดหรือบริษัทจดทะเบียน",
  },
  {
    finding_label: "RC §65 ตรี Unit 3",
    work_id: "prov.th.rc.65_ตรี",
    passage_id: "psg.68b88eef17aeab",
    expected_verbatim_prefix: "(2)",
    expected_governing_lead_in_contains: "มาตรา 65 ตรี รายการต่อไปนี้ไม่ให้ถือเป็นรายจ่ายในการคำนวณกำไรสุทธิ",
  },
  {
    finding_label: "RC §65 ตรี Unit 5",
    work_id: "prov.th.rc.65_ตรี",
    passage_id: "psg.fa4d8d41999d82",
    expected_verbatim_prefix: "(6)",
    expected_governing_lead_in_contains: "มาตรา 65 ตรี รายการต่อไปนี้ไม่ให้ถือเป็นรายจ่ายในการคำนวณกำไรสุทธิ",
  },
  {
    finding_label: "RC §65 ตรี Unit 6",
    work_id: "prov.th.rc.65_ตรี",
    passage_id: "psg.ae0a5fcc0c1733",
    expected_verbatim_prefix: "(8)",
    expected_governing_lead_in_contains: "มาตรา 65 ตรี รายการต่อไปนี้ไม่ให้ถือเป็นรายจ่ายในการคำนวณกำไรสุทธิ",
  },
  {
    finding_label: "DG VAT 105 Unit 4",
    work_id: "subreg.th.rd.dg_vat.105",
    passage_id: "psg.ce5947ca68bf26",
    expected_verbatim_prefix: "(3) การให้บริการรับประกันวินาศภัย",
    expected_governing_lead_in_contains: "อาศัยอำนาจตามความในมาตรา 80/1(2) แห่งประมวลรัษฎากร",
    expected_parent_clause_contains: "ข้อ 2 กำหนดให้การประกอบกิจการดังต่อไปนี้ เป็นการให้บริการที่กระทำในราชอาณาจักรและได้มีการใช้บริการนั้นในต่างประเทศ",
    expected_condition_contains: "ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐานแสดงการชำระราคา",
  },
];

/**
 * Exact 4 `ORPHANED_AMENDMENT_NOTE_CHUNK` findings from `thai_boundary_inspection.json`.
 */
const ALL_4_ORPHANED_AMENDMENT_NOTE_FINDINGS: Array<{
  finding_label: string;
  work_id: string;
  note_bearing_passage_id: string;
  qualified_prev_passage_id: string;
  expected_qualified_clause_label: string;
  expected_effect_kind: "AMENDED" | "REPEALED";
  expected_note_contains: string;
  expected_effective_date_iso?: string;
}> = [
  {
    finding_label: "RC §77/1 Unit 4 detached note -> Unit 3 §77/1(9)",
    work_id: "prov.th.rc.77/1",
    note_bearing_passage_id: "psg.b620a6e87f566d",
    qualified_prev_passage_id: "psg.3facf1a23d93f9",
    expected_qualified_clause_label: "มาตรา 77/1 (9)",
    expected_effect_kind: "AMENDED",
    expected_note_contains: "ฉบับที่ 53",
    expected_effective_date_iso: "2021-02-11",
  },
  {
    finding_label: "RC §77/1 Unit 6 detached note -> Unit 5 §77/1(10/1)–(10/2)",
    work_id: "prov.th.rc.77/1",
    note_bearing_passage_id: "psg.b9bc1b1447d6a5",
    qualified_prev_passage_id: "psg.d0542641eeaec9",
    expected_qualified_clause_label: "มาตรา 77/1 (10/1)–(10/2)",
    expected_effect_kind: "AMENDED",
    expected_note_contains: "ฉบับที่ 53",
    expected_effective_date_iso: "2021-02-11",
  },
  {
    finding_label: "RC §42 Unit 5 detached repeal note -> Unit 4 §42(14)",
    work_id: "prov.th.rc.42",
    note_bearing_passage_id: "psg.eebcc41ea37af4",
    qualified_prev_passage_id: "psg.d1a2f3d213ae68",
    expected_qualified_clause_label: "มาตรา 42 (14)",
    expected_effect_kind: "REPEALED",
    expected_note_contains: "ฉบับที่ 39",
    expected_effective_date_iso: "2014-12-26",
  },
  {
    finding_label: "RC §65 ทวิ Unit 7 detached repeal note -> Unit 6 §65 ทวิ(8)",
    work_id: "prov.th.rc.65_ทวิ",
    note_bearing_passage_id: "psg.efc56826f0b1bf",
    qualified_prev_passage_id: "psg.0eac67c45bf9c9",
    expected_qualified_clause_label: "มาตรา 65 ทวิ (8)",
    expected_effect_kind: "REPEALED",
    expected_note_contains: "ฉบับที่ 50",
  },
];

/**
 * Exact 17 Slice 1 cleared passage SHA-256 digests from `allowlist_slice1_v4.json`
 * (proving Batch 2 code fixes leave Slice 1 100% untouched).
 */
const SLICE1_CLEARED_PASSAGE_SHA256: Record<string, string> = {
  "psg.1b1abb8e7e22df": "dafb6673e204ef6e1207fe16f0613ea35863e044816d38c873e1833a629fba20",
  "psg.rc8.rd780.sec_1_2": "9a15ae90a907b0de708071ab103bac00ef2e146c68db48000a6778f0f0a790cf",
  "psg.rc8.rd780.sec_3_amending_clause": "731c6c163ce798128c3d27b5efbc279b6350217aba4768cf57c60aacac3dc07c",
  "psg.rc8.rd780.sec_3_quoted_rd646_sec_4": "bdf082a4815be387ce9a6fb6d0d2c99219ad5f7be4fe0194b40bd718b8f9a554",
  "psg.rc8.rd780.note": "83609e08126b1850323c2ebeeb9ed054061eeefad5ec9bb88840fdbb84e2fa91",
  "psg.rc8.rd790.sec_1_2": "b02327289c216232ed6b4f07589d307431c4504b97c7f91e27d96909c5cd3993",
  "psg.rc8.rd790.sec_3_amending_clause": "cb29412a8f2b8ccdff9dbe86b15df847886882bbcc1a0ee194ad08beb62dea1b",
  "psg.rc8.rd790.sec_3_quoted_rd646_sec_4": "793df76827fe727fa49298684e87f9a0df2b022fadc2f27a392eab1bdf5c298d",
  "psg.rc8.rd790.note": "9d2b9bc45cd507da5ed99e5874dc03f36c43f5cd662c6ebb6446dc27736e06cb",
  "psg.rc8.rd799.sec_1_2": "bd0d12b0b182e2975fc1b59b37185d7e0f01a118a6096f85b7b9e5231b1c0ca2",
  "psg.rc8.rd799.sec_3_amending_clause": "b7c377e9a9ebc12e9c2e22bee15f41645db66907eebf257b07db91e43bd2759f",
  "psg.rc8.rd799.sec_3_quoted_rd646_sec_4": "3a08ac91a87689dab3090cd672f2faddcb1ecb269b13c9fe4f416d1541fc9a0f",
  "psg.rc8.rd799.note": "ba21ff3ca93939faabccbb9c2a9e0e38f714ea18338f09a8c3f447d0c7b969d9",
  "psg.rc8.rd807.sec_1_2": "b2030bf978ee41c8a60afd1f2e5d861cfff699cb19b9793d6a4189cb98b44926",
  "psg.rc8.rd807.sec_3_amending_clause": "c23ba0b6361551a47a95428a7bd1f27c89aabd527c4e2e5838af290589b7eab8",
  "psg.rc8.rd807.sec_3_quoted_rd646_sec_4": "89c200be43cf65210a8a29ab78a95831d6171cab1ceae746ca210c8898b081c4",
  "psg.rc8.rd807.note": "a1e81de6df5e777dd6cc5098da9312d339fc9ddc322cbefd003a18e8a9a2ef0c",
};

describe("REG24 Batch 2 — Group 1 Clause Context, Amendment Notes & §49 ทวิ Anchor Remediation", () => {
  const store = new DurableKnowledgeStore(STORE_DIR);
  const state = store.getState();

  it("restores separate structured governing chapeau & conditions for ALL 17 orphaned sub-item passages while keeping exact_text bit-for-bit untouched", () => {
    expect(ALL_17_ORPHANED_SUBITEM_FINDINGS).toHaveLength(17);

    for (const item of ALL_17_ORPHANED_SUBITEM_FINDINGS) {
      const psg = state.passages[item.passage_id];
      expect(psg, `missing passage ${item.passage_id}`).toBeDefined();
      expect(psg.work_id).toBe(item.work_id);

      const originalHash = sha256(psg.exact_text);
      expect(psg.exact_text.trim().startsWith(item.expected_verbatim_prefix)).toBe(true);

      const ctx = resolveClauseRetrievalContextForPassage(state, psg);
      // Verbatim citation span remains strictly untouched!
      expect(sha256(psg.exact_text)).toBe(originalHash);
      expect(ctx.verbatim_span_preserved).toBe(true);
      expect(ctx.is_subitem_continuation).toBe(true);
      expect(ctx.is_bare_amendment_note_only).toBe(false);

      // Governing lead-in attached as separate retrieval context (and free of RD nav chrome)
      expect(ctx.governing_lead_in).toBeTruthy();
      expect(ctx.governing_lead_in!).toContain(item.expected_governing_lead_in_contains);
      expect(ctx.governing_lead_in!).not.toMatch(/\|\s*กรมสรรพากร|รวมกฎหมายภาษี/);
      expect(ctx.governing_lead_in_passage_ids.length).toBeGreaterThanOrEqual(1);
      expect(ctx.parent_provision_ref.length).toBeGreaterThan(0);

      if (item.expected_parent_clause_contains) {
        expect(
          ctx.parent_clause_lead_in,
          `${item.finding_label} missing parent_clause_lead_in`
        ).toBeTruthy();
        expect(ctx.parent_clause_lead_in!).toContain(item.expected_parent_clause_contains);
      }

      if (item.expected_condition_contains) {
        expect(
          ctx.dependent_conditions_or_exceptions.some((c) =>
            c.includes(item.expected_condition_contains!)
          ),
          `${item.finding_label} missing expected dependent condition`
        ).toBe(true);
      }

      // Evidence drawer also surfaces retrieval_context strictly separate from passage.exact_text
      const drawer = resolveAuthorizedEvidence(store, item.passage_id, ACTOR);
      expect(drawer.allowed).toBe(true);
      expect(sha256(drawer.passage!.exact_text)).toBe(originalHash);
      expect(drawer.retrieval_context?.governing_lead_in).toContain(
        item.expected_governing_lead_in_contains
      );
    }
  });

  it("explicitly verifies RC §78/1 (prov.th.rc.78/1) retrieval context separation across retrieval, evidence drawer, and LLM passage pack", () => {
    const psg78_1_u2 = state.passages["psg.1d6c914482f824"];
    expect(psg78_1_u2).toBeDefined();
    const origVerbatim = psg78_1_u2.exact_text;
    const origSha = sha256(origVerbatim);

    // 1. Live retrieval on RC §78/1 (explicit section lookup returns all units including Unit 2)
    const bundle = retrieveAuthorizedKnowledge(store, {
      release_id: RELEASE_ID,
      question: "มาตรา 78/1 การให้บริการที่ทำในต่างประเทศ",
      actor: ACTOR,
      max_passages: 12,
    });

    const card78_1_u2 = bundle.evidence_cards.find((c) => c.passage_id === "psg.1d6c914482f824");
    expect(card78_1_u2).toBeDefined();
    // Verbatim span strictly untouched
    expect(card78_1_u2!.exact_excerpt).toBe(origVerbatim);
    expect(sha256(card78_1_u2!.exact_excerpt)).toBe(origSha);
    expect(card78_1_u2!.exact_excerpt.startsWith("(ก) ได้ออกใบกำกับภาษี")).toBe(true);
    // Governing lead-in, parent (2) clause, and exception attached separately
    expect(card78_1_u2!.retrieval_context).toBeDefined();
    expect(card78_1_u2!.retrieval_context!.verbatim_span_preserved).toBe(true);
    expect(card78_1_u2!.retrieval_context!.parent_provision_ref).toContain("มาตรา 78/1");
    expect(card78_1_u2!.retrieval_context!.parent_provision_ref).toContain("(2)");
    expect(card78_1_u2!.retrieval_context!.governing_lead_in).toContain(
      "มาตรา 78/1 ภายใต้บังคับมาตรา 78/3 ความรับผิดในการเสียภาษีมูลค่าเพิ่มที่เกิดจากการให้บริการ"
    );
    expect(card78_1_u2!.retrieval_context!.parent_clause_lead_in).toContain(
      "(2) การให้บริการตามสัญญาที่กำหนดค่าตอบแทนตามส่วนของบริการ"
    );
    expect(
      card78_1_u2!.retrieval_context!.dependent_conditions_or_exceptions.some((c) =>
        c.includes("ภายใต้บังคับมาตรา 78/3")
      )
    ).toBe(true);
    expect(
      card78_1_u2!.retrieval_context!.dependent_conditions_or_exceptions.some((c) =>
        c.includes("เว้นแต่กรณีที่ได้มีการกระทำดังต่อไปนี้เกิดขึ้นก่อนได้รับชำระราคาค่าบริการ")
      )
    ).toBe(true);

    // 2. Grounded LLM passage pack also preserves verbatim_text separately from retrieval_context
    const pack = buildGroundedPassagePack({
      state,
      passages: [psg78_1_u2],
      controllingDateIso: "2025-11-15",
    });
    expect(pack).toHaveLength(1);
    expect(pack[0].verbatim_text).toBe(origVerbatim);
    expect(pack[0].retrieval_context?.parent_clause_lead_in).toContain(
      "(2) การให้บริการตามสัญญาที่กำหนดค่าตอบแทนตามส่วนของบริการ"
    );
  });

  it("explicitly verifies DG VAT 105 (subreg.th.rd.dg_vat.105) retrieval context separation with clean enabling preamble, ข้อ 2 lead-in, and ข้อ 3 condition", () => {
    const psgDg105_u4 = state.passages["psg.ce5947ca68bf26"];
    expect(psgDg105_u4).toBeDefined();
    const origVerbatim = psgDg105_u4.exact_text;
    const origSha = sha256(origVerbatim);

    const bundle = retrieveAuthorizedKnowledge(store, {
      release_id: RELEASE_ID,
      question:
        "ประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม ฉบับที่ 105 การให้บริการรับประกันวินาศภัย สำหรับทรัพย์สินในต่างประเทศ อัตราร้อยละ 0",
      actor: ACTOR,
      max_passages: 12,
    });

    const cardDg105_u4 = bundle.evidence_cards.find((c) => c.passage_id === "psg.ce5947ca68bf26");
    expect(cardDg105_u4).toBeDefined();
    // Verbatim span strictly untouched
    expect(cardDg105_u4!.exact_excerpt).toBe(origVerbatim);
    expect(sha256(cardDg105_u4!.exact_excerpt)).toBe(origSha);
    expect(cardDg105_u4!.exact_excerpt.startsWith("(3) การให้บริการรับประกันวินาศภัย")).toBe(true);

    // Separate structured retrieval context
    const ctx = cardDg105_u4!.retrieval_context!;
    expect(ctx).toBeDefined();
    expect(ctx.verbatim_span_preserved).toBe(true);
    expect(ctx.is_subitem_continuation).toBe(true);
    expect(ctx.parent_provision_ref).toContain("ข้อ 2");
    expect(ctx.governing_lead_in).toContain("อาศัยอำนาจตามความในมาตรา 80/1(2) แห่งประมวลรัษฎากร");
    expect(ctx.governing_lead_in).not.toMatch(/\|\s*กรมสรรพากร|รวมกฎหมายภาษี|ปรับปรุงล่าสุด/);
    expect(ctx.parent_clause_lead_in).toContain(
      "ข้อ 2 กำหนดให้การประกอบกิจการดังต่อไปนี้ เป็นการให้บริการที่กระทำในราชอาณาจักรและได้มีการใช้บริการนั้นในต่างประเทศ"
    );
    expect(
      ctx.dependent_conditions_or_exceptions.some((c) =>
        c.includes("ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐานแสดงการชำระราคา")
      )
    ).toBe(true);

    // Grounded LLM passage pack keeps verbatim_text separate from retrieval_context
    const pack = buildGroundedPassagePack({
      state,
      passages: [psgDg105_u4],
      controllingDateIso: "2025-11-15",
    });
    expect(pack).toHaveLength(1);
    expect(pack[0].verbatim_text).toBe(origVerbatim.slice(0, 1800));
    expect(pack[0].retrieval_context?.parent_clause_lead_in).toContain("ข้อ 2 กำหนดให้การประกอบกิจการ");
  });

  it("links ALL 4 detached amendment notes to their exact qualified clauses and suppresses bare detached amendment-note chunks from standalone retrieval/citation", () => {
    expect(ALL_4_ORPHANED_AMENDMENT_NOTE_FINDINGS).toHaveLength(4);

    for (const item of ALL_4_ORPHANED_AMENDMENT_NOTE_FINDINGS) {
      const qualifiedPsg = state.passages[item.qualified_prev_passage_id];
      const notePsg = state.passages[item.note_bearing_passage_id];
      expect(qualifiedPsg, `missing qualified passage ${item.qualified_prev_passage_id}`).toBeDefined();
      expect(notePsg, `missing note passage ${item.note_bearing_passage_id}`).toBeDefined();

      const qualifiedHashBefore = sha256(qualifiedPsg.exact_text);
      const noteHashBefore = sha256(notePsg.exact_text);

      // 1. Qualified preceding passage receives `linked_amendment_notes` pointing to the exact clause
      const qualifiedCtx = resolveClauseRetrievalContextForPassage(state, qualifiedPsg);
      expect(qualifiedCtx.linked_amendment_notes.length).toBeGreaterThanOrEqual(1);
      const linked = qualifiedCtx.linked_amendment_notes.find(
        (n) => n.source_passage_id === item.note_bearing_passage_id
      );
      expect(linked, `${item.finding_label} not linked onto ${item.qualified_prev_passage_id}`).toBeDefined();
      expect(linked!.qualifies_passage_id).toBe(item.qualified_prev_passage_id);
      expect(linked!.qualifies_clause_label).toBe(item.expected_qualified_clause_label);
      expect(linked!.effect_kind).toBe(item.expected_effect_kind);
      expect(linked!.note_text).toContain(item.expected_note_contains);
      if (item.expected_effective_date_iso) {
        expect(linked!.effective_date_iso).toBe(item.expected_effective_date_iso);
      }

      // 2. The note-bearing mixed passage explicitly flags its leading note as non-standalone & qualifying the PREVIOUS passage
      const noteCtx = resolveClauseRetrievalContextForPassage(state, notePsg);
      expect(noteCtx.leading_detached_amendment_note).not.toBeNull();
      expect(noteCtx.leading_detached_amendment_note!.qualifies_previous_passage_id).toBe(
        item.qualified_prev_passage_id
      );
      expect(noteCtx.leading_detached_amendment_note!.qualifies_clause_label).toBe(
        item.expected_qualified_clause_label
      );
      expect(noteCtx.leading_detached_amendment_note!.not_standalone_rule).toBe(true);
      expect(noteCtx.leading_detached_amendment_note!.does_not_qualify_following_clauses).toBe(true);
      // Mixed passage still retains its own governing section lead-in for the substantive clauses after the note
      expect(noteCtx.governing_lead_in).toBeTruthy();

      // Verbatim text of BOTH passages remains untouched
      expect(sha256(qualifiedPsg.exact_text)).toBe(qualifiedHashBefore);
      expect(sha256(notePsg.exact_text)).toBe(noteHashBefore);
    }

    // 3. Bare detached amendment-note-only passage suppression (real RC §65 ตรี Unit 8 + synthetic bare note)
    const bareNotePsg = state.passages["psg.67c1626b858fae"];
    expect(bareNotePsg).toBeDefined();
    expect(isBareDetachedAmendmentNotePassage(bareNotePsg)).toBe(true);

    // Linked onto preceding qualified passage (§65 ตรี Unit 7 -> มาตรา 65 ตรี (20))
    const prev65TerCtx = resolveClauseRetrievalContextForPassage(
      state,
      state.passages["psg.7422ee19961903"]
    );
    expect(
      prev65TerCtx.linked_amendment_notes.some(
        (n) =>
          n.source_passage_id === "psg.67c1626b858fae" &&
          n.qualifies_clause_label === "มาตรา 65 ตรี (20)"
      )
    ).toBe(true);

    // Suppressed from standalone retrieval in `retrieveAuthorizedKnowledge`
    const bareRetrieval = retrieveAuthorizedKnowledge(store, {
      release_id: RELEASE_ID,
      question:
        "มาตรา 65 ตรี พระราชบัญญัติแก้ไขเพิ่มเติม (ฉบับที่ 10) พ.ศ. 2496 ดูพระราชกฤษฎีกา 315 504 574 ป.121/2545",
      actor: ACTOR,
      max_passages: 20,
    });
    expect(
      bareRetrieval.top_hits.some((h) => h.passage.passage_id === "psg.67c1626b858fae")
    ).toBe(false);
    expect(
      bareRetrieval.evidence_cards.some((c) => c.passage_id === "psg.67c1626b858fae")
    ).toBe(false);

    // Suppressed from Grounded LLM passage pack too
    const syntheticBareNote: Passage = {
      ...bareNotePsg,
      passage_id: "psg.synthetic.bare_amendment_note",
      exact_text:
        "(แก้ไขเพิ่มเติมโดยพระราชบัญญัติแก้ไขเพิ่มเติมประมวลรัษฎากร (ฉบับที่ 53) พ.ศ. 2564 ให้ใช้บังคับตั้งแต่วันที่ 11 กุมภาพันธ์ พ.ศ.2564 เป็นต้นไป)",
    };
    expect(isBareDetachedAmendmentNotePassage(syntheticBareNote)).toBe(true);
    const packWithBare = buildGroundedPassagePack({
      state,
      passages: [bareNotePsg, syntheticBareNote, state.passages["psg.7422ee19961903"]],
      controllingDateIso: "2025-11-15",
    });
    expect(packWithBare.map((p) => p.passage_id)).toEqual(["psg.7422ee19961903"]);
  });

  it("updates legal-structural-chunker.ts so future Batch 2 chunking keeps amendment notes bound to clauses, preserves chapeau separately from verbatim raw_text, uses real SHA-256, and handles Thai Pali ordinals", () => {
    const syntheticRecord: LegalResourceMasterRecord = {
      id: "b02.test.rc78_1",
      code: "RC-78-1-TEST",
      collection: "RD_Revenue_Code",
      authority_code: "RD",
      regulator: "กรมสรรพากร",
      instrument_type: "Act",
      title_th: "ประมวลรัษฎากร มาตรา 78/1 และ มาตรา 77/1",
      title_en: "Revenue Code Sections 78/1 and 77/1",
      folder_path: "RD/Revenue_Code/VAT",
      legal_provisions: "มาตรา 78/1; มาตรา 77/1; มาตรา 65 นว; มาตรา 4 ทศ",
      effective_date: "1992-01-01",
      year_be: 2535,
      file_name: "rc_78_1.html",
      file_size_bytes: 2048,
      status: "IN_FORCE",
      summary_th: "หลักเกณฑ์ความรับผิดในการเสียภาษีมูลค่าเพิ่มจากการให้บริการ",
      verbatim_excerpt: "มาตรา 78/1",
      drive_stable_id: "drv.test.78_1",
      drive_url: "https://www.rd.go.th/5205.html#mata78_1",
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    } as unknown as LegalResourceMasterRecord;

    const longSectionText = [
      "มาตรา 78/1 ภายใต้บังคับมาตรา 78/3 ความรับผิดในการเสียภาษีมูลค่าเพิ่มที่เกิดจากการให้บริการ ให้เป็นไปตามหลักเกณฑ์ดังต่อไปนี้",
      "(1) การให้บริการนอกจากที่อยู่ในบังคับตาม (2) (3) หรือ (4) ให้ความรับผิดทั้งหมดเกิดขึ้นเมื่อได้รับชำระราคาค่าบริการ เว้นแต่กรณีที่ได้มีการกระทำดังต่อไปนี้เกิดขึ้นก่อนได้รับชำระราคาค่าบริการ ก็ให้ถือว่าความรับผิดเกิดขึ้นเมื่อได้มีการกระทำนั้น ๆ ด้วย " +
        "รายละเอียดเพิ่มเติมเพื่อจำลองตัวบทที่มีความยาวเกินหนึ่งพันห้าร้อยตัวอักษรสำหรับทดสอบการแบ่งหน่วยข้อมูลแบบคงบริบท ".repeat(14),
      "(แก้ไขเพิ่มเติมโดยพระราชบัญญัติแก้ไขเพิ่มเติมประมวลรัษฎากร (ฉบับที่ 53) พ.ศ. 2564 ให้ใช้บังคับตั้งแต่วันที่ 11 กุมภาพันธ์ พ.ศ.2564 เป็นต้นไป)",
      "(2) การให้บริการตามสัญญาที่กำหนดค่าตอบแทนตามส่วนของบริการที่ทำให้ความรับผิดตามส่วนของบริการเกิดขึ้นเมื่อได้รับชำระราคาค่าบริการตามส่วนของบริการที่สิ้นสุดลง เว้นแต่กรณีที่ได้มีการกระทำดังต่อไปนี้เกิดขึ้นก่อนได้รับชำระราคาค่าบริการตามส่วนของบริการที่สิ้นสุดลง ก็ให้ถือว่าความรับผิดเกิดขึ้นเมื่อได้มีการกระทำนั้น ๆ ด้วย",
      "(ก) ได้ออกใบกำกับภาษี หรือ",
      "(ข) ได้ใช้บริการไม่ว่าโดยตนเองหรือบุคคลอื่น",
      "(ยกเลิกโดยพระราชบัญญัติแก้ไขเพิ่มเติม (ฉบับที่ 50) พ.ศ. 2562)",
    ].join("\n");

    const chunks = chunkLegalDocumentRecord(syntheticRecord, longSectionText);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    for (const chunk of chunks) {
      // 1. NEVER emit a chunk starting with a detached amendment/repeal note
      expect(chunk.raw_text.trim()).not.toMatch(/^\s*\(\s*(?:แก้ไขเพิ่มเติมโดย|ยกเลิกโดย)/);
      // 2. NEVER inject synthetic `[วรรคหนึ่ง/หลักเกณฑ์ตั้งต้น:...]` brackets into verbatim `raw_text`
      expect(chunk.raw_text).not.toContain("[วรรคหนึ่ง/หลักเกณฑ์ตั้งต้น:");
      expect(chunk.verbatim_span_preserved).toBe(true);
      // 3. Governing chapeau preserved in `chapeau_context` separately from `raw_text`
      expect(chunk.chapeau_context).toContain("มาตรา 78/1 ภายใต้บังคับมาตรา 78/3");
      // 4. Real 64-hex cryptographic SHA-256 hash (not seed-padded Murmur)
      expect(chunk.sha256_chunk_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(chunk.sha256_chunk_hash.endsWith("aaaaaaaaaaaa")).toBe(false);
    }

    // Verify sub-chunk containing (ก) retains parent (2) lead-in in `chapeau_context` AND binds the repeal note inline
    const subChunkWithKor = chunks.find((c) => c.raw_text.includes("(ก) ได้ออกใบกำกับภาษี"));
    expect(subChunkWithKor).toBeDefined();
    expect(subChunkWithKor!.chapeau_context).toContain("มาตรา 78/1 ภายใต้บังคับมาตรา 78/3");
    expect(subChunkWithKor!.raw_text).toContain("(ยกเลิกโดยพระราชบัญญัติแก้ไขเพิ่มเติม (ฉบับที่ 50) พ.ศ. 2562)");
    expect(subChunkWithKor!.linked_amendment_notes?.length).toBeGreaterThanOrEqual(1);

    // Verify Thai Pali ordinals `นว`, `ทศ`, `อัฏฐารส` extraction
    const extracted = extractLegalCitations(
      "ตามมาตรา 65 นว มาตรา 4 ทศ และมาตรา 3 อัฏฐารส แห่งประมวลรัษฎากร",
      ""
    );
    expect(extracted).toContain("มาตรา 65 นว");
    expect(extracted).toContain("มาตรา 4 ทศ");
    expect(extracted).toContain("มาตรา 3 อัฏฐารส");
  });

  it("fixes both prov.th.rc.49_ทวิ anchor findings to https://www.rd.go.th/5937.html#mata49_2 with ZERO #mata49bis across all resolvers, Postgres save/reopen, and queries", async () => {
    const BARE_49_URL = "https://www.rd.go.th/5937.html";
    const STALE_49_URL = "https://www.rd.go.th/5937.html#mata49bis";
    const EXPECTED_49_URL = "https://www.rd.go.th/5937.html#mata49_2";

    // 0. Guard against false pass: prove frozen canonical store passage `psg.9ae0fef7dcf0a6` is genuinely BARE
    //    and non-existent typo `psg.1a64ba277f6260` is absent from canonical store!
    const rawStorePsg49 = state.passages["psg.9ae0fef7dcf0a6"];
    expect(rawStorePsg49).toBeDefined();
    expect(rawStorePsg49.work_id).toBe("prov.th.rc.49_ทวิ");
    expect(rawStorePsg49.version_id).toBe("ver.th.rc.49_ทวิ.v1");
    expect(rawStorePsg49.real_locator.origin_uri).toBe(BARE_49_URL);
    expect(state.passages["psg.1a64ba277f6260"]).toBeUndefined();

    // 1. Canonical locator normalizer — BOTH bare AND stale `#mata49bis`
    expect(normalizeOfficialLocatorUri("prov.th.rc.49_ทวิ", BARE_49_URL)).toBe(EXPECTED_49_URL);
    expect(normalizeOfficialLocatorUri("prov.th.rc.49_ทวิ", STALE_49_URL)).toBe(EXPECTED_49_URL);

    // 2. evidence.ts (`resolveAuthorizedEvidence`) actively upgrades bare frozen passage -> `#mata49_2`
    const drawer = resolveAuthorizedEvidence(store, "psg.9ae0fef7dcf0a6", ACTOR);
    expect(drawer.allowed).toBe(true);
    expect(drawer.locator?.origin_uri).toBe(EXPECTED_49_URL);
    expect(drawer.locator?.origin_uri).not.toContain("mata49bis");

    // 3. claim-traceability-engine.ts (`resolveVerifiedOfficialUrlForDoc`, `selectBestOfficialLocation`, `buildOfficialUrlWithAnchor`)
    //    Explicitly test BOTH bare `https://www.rd.go.th/5937.html` AND stale `#mata49bis` so removing `#mata49bis` alone can NEVER false-pass!
    expect(resolveVerifiedOfficialUrlForDoc("prov.th.rc.49_ทวิ", BARE_49_URL)).toBe(EXPECTED_49_URL);
    expect(resolveVerifiedOfficialUrlForDoc("prov.th.rc.49_ทวิ", null)).toBe(EXPECTED_49_URL);
    expect(resolveVerifiedOfficialUrlForDoc("prov.th.rc.49_ทวิ", STALE_49_URL)).toBe(EXPECTED_49_URL);

    const makeTestLoc = (locationId: string, url: string) => ({
      location_id: locationId,
      doc_id: "prov.th.rc.49_ทวิ",
      version_id: "ver.th.rc.49_ทวิ.v1",
      exact_official_url: url,
      role: "primary_official" as const,
      parent_landing_location_id: null,
      original_observed_url: BARE_49_URL,
      redirect_history: [],
      prior_urls: [],
      first_verified_at: null,
      last_verified_at: null,
      last_successful_verified_at: null,
      verification_method: "test",
      identity_match_result: "VERIFIED_MATCH" as const,
      link_health: "unchecked_live" as const,
      last_http_status: null,
      failure_reason: null,
      is_active_primary: true,
    });

    const rawBareLoc = makeTestLoc("oloc.test.bare", BARE_49_URL);
    const rawStaleLoc = makeTestLoc("oloc.test.stale", STALE_49_URL);

    // 3a. `selectBestOfficialLocation` on BOTH bare AND stale inputs
    const bestLocFromBare = selectBestOfficialLocation(
      { "oloc.test.bare": rawBareLoc },
      "prov.th.rc.49_ทวิ",
      "ver.th.rc.49_ทวิ.v1"
    );
    expect(bestLocFromBare?.exact_official_url).toBe(EXPECTED_49_URL);

    const bestLocFromStale = selectBestOfficialLocation(
      { "oloc.test.stale": rawStaleLoc },
      "prov.th.rc.49_ทวิ",
      "ver.th.rc.49_ทวิ.v1"
    );
    expect(bestLocFromStale?.exact_official_url).toBe(EXPECTED_49_URL);

    // 3b. `buildOfficialUrlWithAnchor` DIRECTLY on raw un-normalized bare AND raw un-normalized stale locations
    const minimalPsg49 = {
      doc_id: "prov.th.rc.49_ทวิ",
      physical_page_start: null,
      anchors: [],
    } as any;
    expect(buildOfficialUrlWithAnchor(rawBareLoc, minimalPsg49)).toBe(EXPECTED_49_URL);
    expect(buildOfficialUrlWithAnchor(rawStaleLoc, minimalPsg49)).toBe(EXPECTED_49_URL);

    // 3c. Unified citation ledger view upgrades canonical bare passage to `#mata49_2` + html_fragment_id=`mata49_2`
    const unifiedView = getUnifiedCitationLedgerView(store, RELEASE_ID);
    const viewPsg49 = unifiedView.passages["psg.9ae0fef7dcf0a6"];
    expect(viewPsg49).toBeDefined();
    expect(viewPsg49.eligible_for_publication).toBe(true);
    expect(viewPsg49.anchors[0]?.html_fragment_id).toBe("mata49_2");
    const viewLoc49 = selectBestOfficialLocation(
      unifiedView.locations,
      "prov.th.rc.49_ทวิ",
      "ver.th.rc.49_ทวิ.v1"
    );
    expect(viewLoc49?.exact_official_url).toBe(EXPECTED_49_URL);

    // 4. Retrieval bundle & full queryKnowledge (deterministic baseline — zero external LLM/Aura calls)
    const bundle = retrieveAuthorizedKnowledge(store, {
      release_id: RELEASE_ID,
      question: "มาตรา 49 ทวิ แห่งประมวลรัษฎากร การกำหนดราคาขายอสังหาริมทรัพย์ตามราคาประเมินทุนทรัพย์",
      actor: ACTOR,
      max_passages: 10,
    });
    const card49 = bundle.evidence_cards.find((c) => c.work_id === "prov.th.rc.49_ทวิ");
    expect(card49).toBeDefined();
    expect(card49!.passage_id).toBe("psg.9ae0fef7dcf0a6");
    expect(card49!.locator.origin_uri).toBe(EXPECTED_49_URL);

    const answer = await queryKnowledge(
      {
        question:
          "มาตรา 49 ทวิ แห่งประมวลรัษฎากร กำหนดให้เจ้าพนักงานประเมินกำหนดราคาขายอสังหาริมทรัพย์อย่างไร",
        release_id: RELEASE_ID,
        applicable_date: "2025-08-12",
        mode: "exact_lookup",
        answer_generation_mode: "baseline_deterministic",
      },
      ACTOR,
      { store, persistAnswerAtomically: false }
    );

    const ev49 = answer.evidence.find((e) => e.work_id === "prov.th.rc.49_ทวิ");
    expect(ev49).toBeDefined();
    expect(ev49!.passage_id).toBe("psg.9ae0fef7dcf0a6");
    expect(ev49!.locator.origin_uri).toBe(EXPECTED_49_URL);

    const traceableRefs49 = (answer.traceable_answer?.claims || [])
      .flatMap((c) => c.evidence_references)
      .filter((r) => r.doc_id === "prov.th.rc.49_ทวิ");
    expect(traceableRefs49.length).toBeGreaterThanOrEqual(1);
    for (const ref of traceableRefs49) {
      expect(ref.evidence_id).toBe("psg.9ae0fef7dcf0a6");
      expect(ref.official_url).toBe(EXPECTED_49_URL);
      expect(ref.official_url_with_anchor).toBe(EXPECTED_49_URL);
    }

    // ZERO occurrences of `#mata49bis` anywhere in the serialized answer!
    expect(JSON.stringify(answer)).not.toContain("mata49bis");

    // 5. Mock-Postgres Save + Reopen proof:
    //    (a) Save writes exact `https://www.rd.go.th/5937.html#mata49_2` directly into `citation_claim_evidence_link.official_url`
    //    (b) Reopen (`loadSavedAnswerFromPostgres`, `reopenSavedTraceableAnswerWithPostgres`, `loadPinnedPassageFromPostgres`)
    //        normalizes BOTH legacy raw bare `https://www.rd.go.th/5937.html` AND legacy raw stale `#mata49bis` DB rows!
    const persistedLinkUrls: string[] = [];
    try {
      setCustomCitationDbTransportForTesting(async (query, params = []) => {
        if (/INSERT INTO citation_claim_evidence_link/i.test(query)) {
          // official_url is parameter $9 (0-based index 8)
          persistedLinkUrls.push(String(params[8] || ""));
        }
        return { rows: [], rowCount: 0 };
      });

      const persistRes = await persistAnswerRevisionToPostgres({
        envelope: answer.traceable_answer!,
        question_text:
          "มาตรา 49 ทวิ แห่งประมวลรัษฎากร กำหนดให้เจ้าพนักงานประเมินกำหนดราคาขายอสังหาริมทรัพย์อย่างไร",
        owner_actor_id: ACTOR.actor_id,
        owner_tenant_id: ACTOR.tenant_id,
        actor: ACTOR,
        revision_reason: "unit_test_rc49_save_raw_link_url",
        referenced_bundles: [],
      });
      expect(persistRes.persisted).toBe(true);
      expect(persistedLinkUrls.length).toBeGreaterThanOrEqual(1);
      for (const savedUrl of persistedLinkUrls) {
        expect(savedUrl).toBe(EXPECTED_49_URL);
        expect(savedUrl).not.toContain("mata49bis");
      }

      // Now test Reopen against BOTH raw bare AND raw stale `#mata49bis` stored Postgres rows
      for (const rawDbUrl of [BARE_49_URL, STALE_49_URL]) {
        setCustomCitationDbTransportForTesting((async (query: string) => {
          if (/FROM citation_published_answer/i.test(query)) {
            return {
              rows: [
                {
                  answer_revision_id: "ans.test.rc49.r1",
                  answer_id: "ans.test.rc49",
                  revision_number: 1,
                  supersedes_revision_id: null,
                  channel: "saved_answer",
                  question_text: "มาตรา 49 ทวิ",
                  generated_at: "2026-11-30T00:00:00.000Z",
                  as_of_date_raw: "2025-08-12",
                  status: "complete",
                  rendered_answer_th: "มาตรา 49 ทวิ",
                  ordered_claim_ids: ["clm.test.rc49.1"],
                  unresolved_issues: [],
                  user_supplied_facts: [],
                  assumptions: [],
                  legacy_warning_th: null,
                  release_id: RELEASE_ID,
                  verifier_version: "reg24-claim-verifier-v2.1",
                  ruleset_version: "th-official-traceability-2026.11.2",
                  owner_actor_id: ACTOR.actor_id,
                  owner_tenant_id: ACTOR.tenant_id,
                  actor_id: ACTOR.actor_id,
                  tenant_id: ACTOR.tenant_id,
                  revision_reason: "test_reopen",
                  execution_provenance: null,
                  save_payload_sha256: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (/FROM citation_atomic_claim/i.test(query)) {
            return {
              rows: [
                {
                  claim_id: "clm.test.rc49.1",
                  display_order: 1,
                  displayed_claim_text: "มาตรา 49 ทวิ",
                  claim_type: "legal_proposition",
                  premise_claim_ids: [],
                  verification_decision: "supported",
                  published: true,
                  withheld_reason_th: null,
                  bound_calculation: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (/FROM citation_claim_evidence_link/i.test(query)) {
            return {
              rows: [
                {
                  link_id: "cel.test.rc49.1",
                  claim_id: "clm.test.rc49.1",
                  passage_id: "psg.9ae0fef7dcf0a6",
                  version_id: "ver.th.rc.49_ทวิ.v1",
                  support_role: "primary_authority",
                  required_group: "grp.primary_statute",
                  citation_label_th: "มาตรา 49 ทวิ · มาตรา 49 ทวิ",
                  official_url: rawDbUrl,
                  resolver_url: "/api/v1/knowledge/evidence/psg.9ae0fef7dcf0a6",
                  human_pinpoint_th: "มาตรา 49 ทวิ",
                  doc_id: "prov.th.rc.49_ทวิ",
                  extraction_revision_id: "ext.ver.f62876c8b159",
                  section_paragraph_path: ["ประมวลรัษฎากร", "มาตรา 49 ทวิ", "Unit 1"],
                  physical_page_start: null,
                  physical_page_end: null,
                  printed_page_start: null,
                  printed_page_end: null,
                  anchors: [],
                  access_scope: "scope.platform.public",
                  verbatim_text: rawStorePsg49.exact_text,
                  original_title_th: "ประมวลรัษฎากร มาตรา 49 ทวิ",
                  issuer_id: "reg.th.rd",
                  source_family: "gazette_enactment",
                  record_type: "full_record",
                  access_permission: "public",
                  access_conditions_th: null,
                  eligible_for_citation: true,
                  eligible_for_publication: true,
                  ineligible_reason: null,
                  quarantine_reason: null,
                  effective_from: null,
                  publication_date: null,
                  link_health: "verified_online",
                  last_successful_verified_at: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (/FROM citation_evidence_passage/i.test(query)) {
            return {
              rows: [
                {
                  passage_id: "psg.9ae0fef7dcf0a6",
                  extraction_revision_id: "ext.ver.f62876c8b159",
                  version_id: "ver.th.rc.49_ทวิ.v1",
                  doc_id: "prov.th.rc.49_ทวิ",
                  verbatim_text: rawStorePsg49.exact_text,
                  text_sha256: sha256(rawStorePsg49.exact_text),
                  surrounding_before: "",
                  surrounding_after: "",
                  section_paragraph_path: ["ประมวลรัษฎากร", "มาตรา 49 ทวิ", "Unit 1"],
                  statement_role: "statutory_text",
                  physical_page_start: null,
                  physical_page_end: null,
                  printed_page_start: null,
                  printed_page_end: null,
                  anchors: [],
                  human_pinpoint_th: "มาตรา 49 ทวิ",
                  locator_replay_status: "VERIFIED",
                  quarantine_reason: null,
                  eligible_for_publication: true,
                  access_scope: "scope.platform.public",
                  psg_created_at: "2026-11-18T00:00:00.000Z",
                  source_family: "gazette_enactment",
                  issuer_id: "reg.th.rd",
                  source_native_id: "มาตรา 49 ทวิ",
                  reviewed_surrogate_id: null,
                  is_reviewed_surrogate: false,
                  original_title_th: "ประมวลรัษฎากร มาตรา 49 ทวิ",
                  language: "th",
                  record_type: "full_record",
                  access_permission: "public",
                  preservation_permission: "retained_artifact_permitted",
                  access_conditions_th: null,
                  eligible_for_citation: true,
                  ineligible_reason: null,
                  canonical_work_id: "prov.th.rc.49_ทวิ",
                  artifact_sha256: "0".repeat(64),
                  captured_at: "2026-11-18T00:00:00.000Z",
                  artifact_ref: "artifact://canonical/art.ver.3e128925103ebf",
                  mime_type: "text/html",
                  byte_size: 1396,
                  source_metadata: {},
                  publication_date: null,
                  effective_from: null,
                  effective_to: null,
                  parser_or_ocr_version: "canonical-native-v1",
                  is_scanned_material: false,
                  page_mapping: [],
                  raw_transcription: rawStorePsg49.exact_text,
                  normalized_search_text: rawStorePsg49.exact_text,
                  review_status: "VERIFIED_NATIVE",
                  reviewer_id: null,
                  reviewed_at: null,
                  correction_note: null,
                  location_id: "oloc.can.fc3a009ba2b7ea",
                  exact_official_url: rawDbUrl,
                  original_observed_url: BARE_49_URL,
                  link_health: "verified_online",
                  last_successful_verified_at: null,
                  prior_location_ids: [],
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        }) as import("../../src/core/knowledge/citation-postgres-store").CitationDbTransport);

        const lowLevelLoaded = await loadSavedAnswerFromPostgres("ans.test.rc49.r1", ACTOR);
        expect(lowLevelLoaded.found).toBe(true);
        const lowRef = lowLevelLoaded.answer!.claims[0].evidence_references[0];
        expect(lowRef.official_url).toBe(EXPECTED_49_URL);
        expect(lowRef.official_url_with_anchor).toBe(EXPECTED_49_URL);

        const highLevelReopened = await reopenSavedTraceableAnswerWithPostgres(
          store,
          "ans.test.rc49.r1",
          ACTOR,
          { requireDatabaseRead: true }
        );
        expect(highLevelReopened.found).toBe(true);
        const highRef = highLevelReopened.answer!.claims[0].evidence_references[0];
        expect(highRef.official_url).toBe(EXPECTED_49_URL);
        expect(highRef.official_url_with_anchor).toBe(EXPECTED_49_URL);

        const pinnedPg = await loadPinnedPassageFromPostgres("psg.9ae0fef7dcf0a6");
        expect(pinnedPg.found).toBe(true);
        expect(pinnedPg.location?.exact_official_url).toBe(EXPECTED_49_URL);
      }
    } finally {
      setCustomCitationDbTransportForTesting(null);
    }
  });

  it("guarantees all 5 cleared Slice 1 sources and their 17 passages remain 100% bit-for-bit untouched and eligible", () => {
    const entries = Object.entries(SLICE1_CLEARED_PASSAGE_SHA256);
    expect(entries).toHaveLength(17);

    for (const [passageId, expectedSha] of entries) {
      const psg = state.passages[passageId];
      expect(psg, `missing Slice 1 passage ${passageId}`).toBeDefined();
      expect(sha256(psg.exact_text)).toBe(expectedSha);
      expect(isBareDetachedAmendmentNotePassage(psg)).toBe(false);
      const ctx = resolveClauseRetrievalContextForPassage(state, psg);
      expect(ctx.verbatim_span_preserved).toBe(true);
      expect(ctx.is_bare_amendment_note_only).toBe(false);
    }
  });
});
