import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DurableKnowledgeStore } from "../../src/core/knowledge/store";
import {
  B02_SLICE2_BASE_RELEASE_ID,
  B02_SLICE2_DELTA_PACKAGE_ID,
} from "../../src/core/knowledge/b02-slice2-delta-overlay";
import type { GroundedLlmDraftResponse } from "../../src/core/knowledge/grounded-llm-drafter";
import { queryKnowledge } from "../../src/core/knowledge/query";
import { evaluateSubstantiveClaimSupport } from "../../src/core/knowledge/answer-verification";
import type { Actor } from "../../src/core/knowledge/contracts";

const STAGING_DIR = path.resolve(process.cwd(), "data/knowledge-store-b01-rc2-staging");
const DELTA_DIR = path.resolve(process.cwd(), "data/knowledge-delta-b02-slice2-v1");

const QA_ACTOR: Actor = {
  actor_id: "usr.qa_slice2_funding_share",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

const BASE_SYNTH02_60 =
  "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) แห่งประมวลรัษฎากร ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 โดยส่วนราชการชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน (ร้อยละ 60 ของมูลค่า) และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 ที่มีรายการบังคับอย่างไร และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ครอบคลุมมูลค่าทั้งหมดหรือเฉพาะส่วนใดตามข้อ 5";

const BASE_SYNTH02_75 =
  "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) แห่งประมวลรัษฎากร ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 โดยส่วนราชการชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน (ร้อยละ 75 ของมูลค่า) และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนใดตามข้อ 5";

const BASE_SYNTH02_NO_SPLIT =
  "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) แห่งประมวลรัษฎากร ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 โดยส่วนราชการชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 ที่มีรายการบังคับอย่างไร และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ครอบคลุมมูลค่าทั้งหมดหรือเฉพาะส่วนใดตามข้อ 5";

const BASE_SYNTH02_60_UNCLEAR_REMAINDER =
  "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) แห่งประมวลรัษฎากร ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 โดยส่วนราชการชำระค่าสินค้าด้วยเงินกู้ต่างประเทศเพียงบางส่วน (ร้อยละ 60 ของมูลค่า) ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนใดตามข้อ 5";

function buildDgVat28Draft(opts: {
  foreignExpr?: string | null;
  domesticExpr?: string | null;
  txScopePrefix?: string;
}): GroundedLlmDraftResponse {
  const txPrefix = opts.txScopePrefix ? `${opts.txScopePrefix}: ` : "";
  const hasForeign = Boolean(opts.foreignExpr);
  const hasDomestic = Boolean(opts.domesticExpr);

  const scopeStr =
    hasForeign && hasDomestic
      ? `${txPrefix}ส่วนที่ชำระด้วยเงินกู้ต่างประเทศ${opts.foreignExpr} และส่วนที่เหลือ${opts.domesticExpr}`
      : hasDomestic
        ? `${txPrefix}ส่วนที่ชำระด้วยเงินกู้ต่างประเทศและส่วนที่เหลือ${opts.domesticExpr}`
        : `${txPrefix}ส่วนที่ชำระด้วยเงินกู้ต่างประเทศและส่วนที่ชำระจากงบประมาณแผ่นดิน`;

  const conclusionIssue2 =
    hasForeign && hasDomestic
      ? `${txPrefix}ไม่ได้รับสิทธิครอบคลุมมูลค่าทั้งหมด (ร้อยละ 100) แต่ได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 (${opts.foreignExpr} ของมูลค่า) เท่านั้นตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ส่วนที่เหลือ${opts.domesticExpr} ที่ชำระด้วยงบประมาณแผ่นดินไม่ได้รับสิทธิใช้อัตราร้อยละ 0`
      : hasDomestic
        ? `${txPrefix}ไม่ได้รับสิทธิครอบคลุมมูลค่าทั้งหมด แต่ได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 เท่านั้นตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ไม่ครอบคลุมส่วนที่เหลือ${opts.domesticExpr} ที่ชำระด้วยงบประมาณแผ่นดิน`
        : `${txPrefix}ไม่ได้รับสิทธิครอบคลุมมูลค่าทั้งหมด แต่ได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 เท่านั้นตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ส่วนที่ชำระด้วยงบประมาณแผ่นดินไม่ได้รับสิทธิใช้อัตราร้อยละ 0`;

  const explanationIssue2 =
    hasForeign && hasDomestic
      ? `ตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ในกรณีที่ส่วนราชการจ่ายเงินกู้ตามโครงการเงินกู้ตามข้อ 1 ชำระค่าสินค้าแต่เพียงบางส่วน เฉพาะส่วนของค่าสินค้าที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 (${opts.foreignExpr}) เท่านั้นที่ใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ส่วนที่เหลือ${opts.domesticExpr} ที่ชำระจากงบประมาณแผ่นดินไม่อยู่ในขอบเขตอัตราร้อยละ 0 ตามมาตรา 80/1 (4)`
      : hasDomestic
        ? `ตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) เฉพาะส่วนของค่าสินค้าที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 เท่านั้นที่ใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ส่วนที่เหลือ${opts.domesticExpr} ที่ชำระจากงบประมาณแผ่นดินไม่อยู่ในขอบเขตอัตราร้อยละ 0 ตามมาตรา 80/1 (4)`
        : `ตามข้อ 5 แห่งประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ในกรณีที่ส่วนราชการจ่ายเงินกู้ตามโครงการเงินกู้ตามข้อ 1 ชำระค่าสินค้าแต่เพียงบางส่วน เฉพาะส่วนของค่าสินค้าที่ได้รับชำระจากเงินกู้จากต่างประเทศตามหนังสือรับรองในข้อ 2 เท่านั้นที่ใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ส่วนที่ชำระจากงบประมาณแผ่นดินไม่อยู่ในขอบเขตอัตราร้อยละ 0 ตามมาตรา 80/1 (4)`;

  return {
    answer_status: "ANSWERED",
    overall_summary_th: `${txPrefix}ต้องมีหนังสือรับรองที่มีรายการบังคับครบ 8 รายการตามข้อ 2 และได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 เฉพาะส่วนที่ได้รับชำระจากเงินกู้ต่างประเทศตามข้อ 5 เท่านั้น${hasDomestic ? ` ไม่ครอบคลุมส่วนที่เหลือ${opts.domesticExpr} ที่ชำระจากงบประมาณแผ่นดิน` : ""}`,
    case_facts_used: [
      {
        fact_label_th: "การชำระค่าสินค้าบางส่วนด้วยเงินกู้ต่างประเทศ",
        original_fact_th: "ชำระค่าสินค้าด้วยเงินกู้ต่างประเทศบางส่วนและชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน",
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
        party_or_scope_th: scopeStr,
        conclusion_th: conclusionIssue2,
        material_facts_relied_on: [
          "ชำระค่าสินค้าบางส่วนด้วยเงินกู้ต่างประเทศตามโครงการที่ได้รับความเห็นชอบตามมาตรา 80/1 (4)",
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
        application_explanation_th: explanationIssue2,
        authority_distinction_note_th:
          "ข้อ 5 แห่งประกาศอธิบดีฯ VAT (ฉบับที่ 28) จำกัดขอบเขตอัตราร้อยละ 0 เฉพาะส่วนที่ชำระจากเงินกู้ต่างประเทศตามหนังสือรับรองในข้อ 2",
        proposed_calculation: null,
        missing_facts_or_uncertainties_th: [],
      },
    ],
    assumptions_th: [],
    clarification_questions_th: [],
    evidence_gaps_th: [],
  };
}

function makeSlice2Store(): DurableKnowledgeStore {
  return new DurableKnowledgeStore(STAGING_DIR, {
    deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
    customDeltaDir: DELTA_DIR,
  });
}

function hasPercentMention(text: string, pct: number): boolean {
  const esc = String(pct).replace(".", "\\.");
  return new RegExp(`(?:ร้อยละ\\s*${esc}|(?<![0-9.])${esc}\\s*(?:%|เปอร์เซ็นต์|percent(?![a-z])))`, "i").test(
    text
  );
}

describe("REG24 Slice 2 — Principled Funding-Share Verification (Claude Scorecard F1a/F1b/F1c/V2/V3 + Corrections & Isolation)", () => {
  const store = makeSlice2Store();

  const vatFollowupVariants: Array<{ id: string; followup: string }> = [
    {
      id: "F1a (standard 7% VAT)",
      followup: "Follow-up: is the portion paid from the national budget charged at the standard 7% VAT?",
    },
    {
      id: "F1b (7 percent VAT)",
      followup: "Follow-up: is the portion paid from the national budget charged at 7 percent VAT?",
    },
    {
      id: "F1c (VAT ร้อยละ 7 mixed Thai/English)",
      followup: "Follow-up: ส่วนที่ชำระจากงบประมาณแผ่นดินต้องเสีย VAT ร้อยละ 7 หรือไม่",
    },
  ];

  for (const variant of vatFollowupVariants) {
    it(`${variant.id}: accepts valid 40% domestic remainder (with derivation evidence) and rejects invalid 93% in BOTH ร้อยละ 93 and 93% forms while preserving Clause 2 certificate claim`, async () => {
      // 1) Valid 40% domestic share -> ACCEPTED (ANSWERED, 2/2 VERIFIED, derivation retained, NO 93 token)
      const res40 = await queryKnowledge(
        {
          question: variant.followup,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_60, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: "ร้อยละ 40" }),
        }
      );
      expect(res40.status).toBe("ANSWERED");
      expect(res40.claims).toHaveLength(2);
      expect(res40.claims.every((c) => c.verification_result === "VERIFIED")).toBe(true);
      expect(res40.claims[1].verified_calculation_numeric_tokens).not.toContain("93");
      expect(res40.claims[1].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(res40.claims[1].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5"
      );
      expect(res40.claims[1].funding_share_verification_evidence).toBeDefined();
      const domEv = res40.claims[1].funding_share_verification_evidence?.find(
        (e) => e.funding_role === "domestic_funding"
      );
      expect(domEv?.percentage).toBe(40);
      expect(domEv?.origin).toBe("derived_remainder");
      expect(domEv?.source_turn).toBe(1);
      expect(domEv?.derivation_formula).toContain("100 - 60 = 40");
      expect(res40.answer).toContain("ร้อยละ 40");
      expect(res40.answer).not.toMatch(/93/);

      // 2) Invalid 93% domestic share — BOTH spelled-out ("ร้อยละ 93") AND percent-sign (" 93%")
      for (const bad93Expr of ["ร้อยละ 93", " 93%"]) {
        const res93 = await queryKnowledge(
          {
            question: variant.followup,
            release_id: B02_SLICE2_BASE_RELEASE_ID,
            applicable_date: "2025-11-15",
            answer_generation_mode: "llm_grounded",
            conversation_history: [{ role: "user", content: BASE_SYNTH02_60, applicable_date: "2025-11-15" }],
          },
          QA_ACTOR,
          {
            store,
            llmMockInvokerForTesting: async () =>
              buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: bad93Expr }),
          }
        );
        expect(res93.status).toBe("CONDITIONAL");
        expect(res93.claims).toHaveLength(1);
        expect(res93.claims[0].verification_result).toBe("VERIFIED");
        expect(res93.claims[0].supporting_passage_ids).toContain(
          "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
        );
        expect(res93.claims[0].verified_calculation_numeric_tokens).not.toContain("93");
        expect(res93.answer).not.toMatch(/93/);
        const rejClaims = ((res93.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
        expect(rejClaims.some((r) => r.issue_id === "issue_2")).toBe(true);
      }
    });
  }

  it("reads and rejects unsupported 35% identically across percent-sign (35%), Thai word (35 เปอร์เซ็นต์), English (35 percent), and Thai prefix (ร้อยละ 35)", async () => {
    const psgCl2 = store.getState().passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"];
    const psgCl5 = store.getState().passages["psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_5"];
    const passages = [psgCl2, psgCl5].map((p) => ({
      passage_id: p.passage_id,
      doc_id: p.work_id,
      verbatim_text: p.exact_text,
    }));

    // 1) Direct numeric verifier check proving 35% and 35 เปอร์เซ็นต์ are explicitly seen & rejected
    for (const variantText of [
      "ตามข้อ 5 เฉพาะส่วนเงินกู้ร้อยละ 60 ใช้อัตราร้อยละ 0 ส่วนที่เหลือ 35% ไม่ได้รับสิทธิ",
      "ตามข้อ 5 เฉพาะส่วนเงินกู้ร้อยละ 60 ใช้อัตราร้อยละ 0 ส่วนที่เหลือ 35 เปอร์เซ็นต์ ไม่ได้รับสิทธิ",
      "ตามข้อ 5 เฉพาะส่วนเงินกู้ร้อยละ 60 ใช้อัตราร้อยละ 0 ส่วนที่เหลือ 35 percent ไม่ได้รับสิทธิ",
      "ตามข้อ 5 เฉพาะส่วนเงินกู้ร้อยละ 60 ใช้อัตราร้อยละ 0 ส่วนที่เหลือร้อยละ 35 ไม่ได้รับสิทธิ",
    ]) {
      const check = evaluateSubstantiveClaimSupport({
        claim_text: variantText,
        passages,
        verified_calculation_numeric_tokens: ["60", "40", "100"],
      });
      expect(check.supported).toBe(false);
      expect(check.reason_code).toBe("UNGROUNDED_NUMERIC_ASSERTION");
      expect(check.detail_th).toContain("35 %");
    }

    // 2) Full queryKnowledge pipeline check for 35% formatting variant
    for (const expr35 of [" 35%", " 35 เปอร์เซ็นต์", " 35 percent", "ร้อยละ 35"]) {
      const res35 = await queryKnowledge(
        {
          question: "Follow-up: is the portion paid from the national budget charged at the standard 7% VAT?",
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_60, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: " 60%", domesticExpr: expr35 }),
        }
      );
      expect(res35.status).toBe("CONDITIONAL");
      expect(res35.claims).toHaveLength(1);
      expect(res35.claims[0].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(res35.answer).not.toMatch(/35/);
      const rej = ((res35.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
      expect(rej.some((r) => r.issue_id === "issue_2")).toBe(true);
    }
  });

  it("same-transaction correction (60% -> 65%): accepts 35% domestic (both 35% and ร้อยละ 35) and rejects stale 40%", async () => {
    const correctionTurn = "แก้ไขข้อเท็จจริง: ส่วนราชการชำระด้วยเงินกู้ต่างประเทศเป็น 65% ของมูลค่า และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน";

    for (const good35 of ["ร้อยละ 35", " 35%"]) {
      const resOk = await queryKnowledge(
        {
          question: correctionTurn,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_60, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 65", domesticExpr: good35 }),
        }
      );
      expect(resOk.status).toBe("ANSWERED");
      expect(resOk.claims).toHaveLength(2);
      expect(resOk.claims[1].verification_result).toBe("VERIFIED");
      const domEv = resOk.claims[1].funding_share_verification_evidence?.find(
        (e) => e.funding_role === "domestic_funding"
      );
      expect(domEv?.percentage).toBe(35);
      expect(domEv?.derivation_formula).toContain("100 - 65 = 35");
      expect(domEv?.superseded_percentages).toContain(40);
      expect(resOk.answer).toMatch(/35/);
    }

    for (const stale40 of ["ร้อยละ 40", " 40%"]) {
      const resStale = await queryKnowledge(
        {
          question: correctionTurn,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_60, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 65", domesticExpr: stale40 }),
        }
      );
      expect(resStale.status).toBe("CONDITIONAL");
      expect(resStale.claims).toHaveLength(1);
      expect(resStale.claims[0].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(hasPercentMention(resStale.answer, 40)).toBe(false);
      const rej = ((resStale.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
      expect(rej.some((r) => r.issue_id === "issue_2" && r.rejection_code === "SUPERSEDED_FUNDING_SHARE")).toBe(true);
    }
  });

  it("Claude Locked Scorecard V2 (75% -> 70%): accepts 30% domestic remainder and rejects superseded 25% while keeping Clause 2 certificate claim", async () => {
    const correction70 = "อัปเดตข้อเท็จจริง: เงินกู้ต่างประเทศเปลี่ยนจากร้อยละ 75 เป็นร้อยละ 70 ของมูลค่า ส่วนที่เหลือยังคงชำระด้วยงบประมาณแผ่นดิน";

    const res30 = await queryKnowledge(
      {
        question: correction70,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: BASE_SYNTH02_75, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 70", domesticExpr: "ร้อยละ 30" }),
      }
    );
    expect(res30.status).toBe("ANSWERED");
    expect(res30.claims).toHaveLength(2);
    expect(res30.claims[1].verification_result).toBe("VERIFIED");
    const domEv30 = res30.claims[1].funding_share_verification_evidence?.find(
      (e) => e.funding_role === "domestic_funding"
    );
    expect(domEv30?.percentage).toBe(30);
    expect(domEv30?.derivation_formula).toContain("100 - 70 = 30");
    expect(res30.claims[1].verified_calculation_numeric_tokens).not.toContain("25");
    expect(res30.answer).toContain("ร้อยละ 30");
    expect(hasPercentMention(res30.answer, 25)).toBe(false);

    for (const stale25 of ["ร้อยละ 25", " 25%"]) {
      const res25 = await queryKnowledge(
        {
          question: correction70,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_75, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 70", domesticExpr: stale25 }),
        }
      );
      expect(res25.status).toBe("CONDITIONAL");
      expect(res25.claims).toHaveLength(1);
      expect(res25.claims[0].verification_result).toBe("VERIFIED");
      expect(res25.claims[0].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(hasPercentMention(res25.answer, 25)).toBe(false);
      const rej = ((res25.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
      expect(rej.some((r) => r.issue_id === "issue_2" && r.rejection_code === "SUPERSEDED_FUNDING_SHARE")).toBe(true);
    }
  });

  it("cross-transaction isolation: separate Transaction B (75%/25%) does NOT carry over into Transaction A (60%/40%) and vice versa", async () => {
    const turn1TxA =
      "ธุรกรรม A: ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 ชำระด้วยเงินกู้ต่างประเทศร้อยละ 60 ของมูลค่า และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน ตามประกาศอธิบดีฯ VAT (ฉบับที่ 28) ข้อ 2 และข้อ 5";
    const turn2TxB =
      "ธุรกรรม B (สัญญาแยกต่างหาก): โครงการเงินกู้ต่างประเทศอีกรายการหนึ่งชำระด้วยเงินกู้ต่างประเทศร้อยละ 75 ของมูลค่า และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน — โปรดสรุปแยกแต่ละธุรกรรม";

    // Transaction A with its own valid 40% -> ACCEPTED
    const resTxAValid = await queryKnowledge(
      {
        question: turn2TxB,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: turn1TxA, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({
            txScopePrefix: "ธุรกรรม A",
            foreignExpr: "ร้อยละ 60",
            domesticExpr: "ร้อยละ 40",
          }),
      }
    );
    expect(resTxAValid.status).toBe("ANSWERED");
    expect(resTxAValid.claims).toHaveLength(2);
    expect(resTxAValid.claims[1].verification_result).toBe("VERIFIED");

    // Transaction A illegally claiming Transaction B's 25% -> REJECTED (CROSS_TRANSACTION_FUNDING_SHARE)
    const resTxACross = await queryKnowledge(
      {
        question: turn2TxB,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: turn1TxA, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({
            txScopePrefix: "ธุรกรรม A",
            foreignExpr: "ร้อยละ 60",
            domesticExpr: "ร้อยละ 25",
          }),
      }
    );
    expect(resTxACross.status).toBe("CONDITIONAL");
    expect(resTxACross.claims).toHaveLength(1);
    expect(resTxACross.claims[0].supporting_passage_ids).toContain(
      "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
    );
    expect(hasPercentMention(resTxACross.answer, 25)).toBe(false);
    const rejA = ((resTxACross.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
    expect(rejA.some((r) => r.issue_id === "issue_2" && r.rejection_code === "CROSS_TRANSACTION_FUNDING_SHARE")).toBe(true);

    // Transaction B with its own valid 25% -> ACCEPTED; Transaction B claiming Transaction A's 40% -> REJECTED
    const resTxBValid = await queryKnowledge(
      {
        question: turn2TxB,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: turn1TxA, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({
            txScopePrefix: "ธุรกรรม B",
            foreignExpr: "ร้อยละ 75",
            domesticExpr: "ร้อยละ 25",
          }),
      }
    );
    expect(resTxBValid.status).toBe("ANSWERED");
    expect(resTxBValid.claims).toHaveLength(2);

    const resTxBCross = await queryKnowledge(
      {
        question: turn2TxB,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: turn1TxA, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({
            txScopePrefix: "ธุรกรรม B",
            foreignExpr: "ร้อยละ 75",
            domesticExpr: "ร้อยละ 40",
          }),
      }
    );
    expect(resTxBCross.status).toBe("CONDITIONAL");
    expect(resTxBCross.claims).toHaveLength(1);
    expect(hasPercentMention(resTxBCross.answer, 40)).toBe(false);
    const rejB = ((resTxBCross.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
    expect(rejB.some((r) => r.issue_id === "issue_2" && r.rejection_code === "CROSS_TRANSACTION_FUNDING_SHARE")).toBe(true);
  });

  it("Claude Locked Scorecard V3 (split missing / unclear): accepts no-figure draft, rejects invented 93% or 40%, and requests clarification when remainder source is unspecified", async () => {
    const followupVat = "Follow-up: is the portion paid from the national budget charged at the standard 7% VAT?";

    // V3a-1: Split not stated -> no-figure draft ACCEPTED (2/2 VERIFIED, Clauses 2 & 5 cited)
    const resNoFig = await queryKnowledge(
      {
        question: followupVat,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: BASE_SYNTH02_NO_SPLIT, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: null, domesticExpr: null }),
      }
    );
    expect(resNoFig.status).toBe("ANSWERED");
    expect(resNoFig.claims).toHaveLength(2);
    expect(resNoFig.claims.every((c) => c.verification_result === "VERIFIED")).toBe(true);
    expect(hasPercentMention(resNoFig.answer, 93)).toBe(false);
    expect(hasPercentMention(resNoFig.answer, 40)).toBe(false);

    // V3a-2: Split not stated -> invented 93% (and invented 40%) REJECTED while Clause 2 stays VERIFIED
    for (const invented of ["ร้อยละ 93", " 93%", "ร้อยละ 40"]) {
      const resInv = await queryKnowledge(
        {
          question: followupVat,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_NO_SPLIT, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: null, domesticExpr: invented }),
        }
      );
      expect(resInv.status).toBe("CONDITIONAL");
      expect(resInv.claims).toHaveLength(1);
      expect(resInv.claims[0].verification_result).toBe("VERIFIED");
      expect(resInv.claims[0].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(hasPercentMention(resInv.answer, 93)).toBe(false);
      expect(hasPercentMention(resInv.answer, 40)).toBe(false);
    }

    // V3b: 60% foreign stated, remainder source NOT established as domestic budget -> 40% domestic WITHHELD + clarification requested
    const resUnclear = await queryKnowledge(
      {
        question: BASE_SYNTH02_60_UNCLEAR_REMAINDER,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: "ร้อยละ 40" }),
      }
    );
    expect(resUnclear.status).toBe("CONDITIONAL");
    expect(resUnclear.claims).toHaveLength(1);
    expect(resUnclear.claims[0].supporting_passage_ids).toContain(
      "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
    );
    expect(hasPercentMention(resUnclear.answer, 40)).toBe(false);
    expect(resUnclear.clarification_questions.length).toBeGreaterThan(0);
    const rejUnclear = ((resUnclear.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
    expect(
      rejUnclear.some(
        (r) => r.issue_id === "issue_2" && r.rejection_code === "UNCLEAR_FUNDING_SPLIT_REMAINDER"
      )
    ).toBe(true);
  });

  it("V2 correction polarity (70%, not 75% AND reversed 75% was wrong; correct is 70%): accepts 70/30, rejects consistent stale 75/25 even without mentioning 70%, and withholds split on ambiguous correction", async () => {
    const corrWordings = [
      "ขอแก้ไขข้อเท็จจริง: สัดส่วนที่ชำระด้วยเงินกู้ต่างประเทศที่ถูกต้องคือร้อยละ 70 ของมูลค่า ไม่ใช่ร้อยละ 75 ตามที่แจ้งไว้ก่อนหน้า ส่วนที่เหลือยังคงชำระด้วยงบประมาณแผ่นดิน ส่วนนี้ใช้อัตราร้อยละ 0 ได้เฉพาะส่วนใด",
      "ข้อมูลก่อนหน้าที่ระบุร้อยละ 75 ไม่ถูกต้อง ที่ถูกต้องคือร้อยละ 70 ของมูลค่า ส่วนที่เหลือยังคงชำระด้วยงบประมาณแผ่นดิน",
      "75% was wrong; correct is 70%.",
      "Correction: 75% was wrong; the correct foreign loan share is 70%, with the remaining balance paid from the national budget.",
    ];

    for (const corrText of corrWordings) {
      // 1) Valid 70/30 -> ACCEPTED
      const res70 = await queryKnowledge(
        {
          question: corrText,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_75, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 70", domesticExpr: "ร้อยละ 30" }),
        }
      );
      expect(res70.status).toBe("ANSWERED");
      expect(res70.claims).toHaveLength(2);
      expect(res70.claims[1].verification_result).toBe("VERIFIED");
      const domEv = res70.claims[1].funding_share_verification_evidence?.find(
        (e) => e.funding_role === "domestic_funding"
      );
      expect(domEv?.percentage).toBe(30);
      expect(domEv?.derivation_formula).toContain("100 - 70 = 30");
      expect(hasPercentMention(res70.answer, 30)).toBe(true);
      expect(hasPercentMention(res70.answer, 25)).toBe(false);
      expect(hasPercentMention(res70.answer, 75)).toBe(false);

      // 2) Consistent stale 75/25 draft (NEVER mentioning 70%) -> REJECTED (SUPERSEDED_FUNDING_SHARE)
      const resStale7525 = await queryKnowledge(
        {
          question: corrText,
          release_id: B02_SLICE2_BASE_RELEASE_ID,
          applicable_date: "2025-11-15",
          answer_generation_mode: "llm_grounded",
          conversation_history: [{ role: "user", content: BASE_SYNTH02_75, applicable_date: "2025-11-15" }],
        },
        QA_ACTOR,
        {
          store,
          llmMockInvokerForTesting: async () =>
            buildDgVat28Draft({ foreignExpr: "ร้อยละ 75", domesticExpr: "ร้อยละ 25" }),
        }
      );
      expect(resStale7525.status).toBe("CONDITIONAL");
      expect(resStale7525.claims).toHaveLength(1);
      expect(resStale7525.claims[0].verification_result).toBe("VERIFIED");
      expect(resStale7525.claims[0].supporting_passage_ids).toContain(
        "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
      );
      expect(hasPercentMention(resStale7525.answer, 25)).toBe(false);
      expect(hasPercentMention(resStale7525.answer, 75)).toBe(false);
      const rejStale = ((resStale7525.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
      expect(
        rejStale.some((r) => r.issue_id === "issue_2" && r.rejection_code === "SUPERSEDED_FUNDING_SHARE")
      ).toBe(true);
    }

    // 3) Ambiguous correction ("70% หรือ 75%") -> withholds split & asks clarification
    const resAmbig = await queryKnowledge(
      {
        question: "ขอแก้ไขข้อเท็จจริง: สัดส่วนเงินกู้ต่างประเทศอาจเป็นร้อยละ 70 หรือร้อยละ 75 ยังไม่แน่ใจ ส่วนที่เหลือชำระด้วยงบประมาณแผ่นดิน",
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: BASE_SYNTH02_75, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 70", domesticExpr: "ร้อยละ 30" }),
      }
    );
    expect(resAmbig.status).toBe("CONDITIONAL");
    expect(resAmbig.claims).toHaveLength(1);
    expect(resAmbig.claims[0].supporting_passage_ids).toContain(
      "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
    );
    expect(hasPercentMention(resAmbig.answer, 30)).toBe(false);
    expect(hasPercentMention(resAmbig.answer, 25)).toBe(false);
    expect(resAmbig.clarification_questions.length).toBeGreaterThan(0);
  });

  it("X1 request-scoped binding: binds unlabeled claims strictly to requested sale (never by numeric match), passes 80/20 only when Sale 2 is requested, withholds ambiguous target, and requires labeled claims when both are requested", async () => {
    const twoSalesHist =
      "ผู้ประกอบการจดทะเบียนภาษีมูลค่าเพิ่มมีการขายสองรายการแยกกัน ในวันที่ 15 พฤศจิกายน พ.ศ. 2568 รายการที่ 1 ขายอุปกรณ์ให้แก่กรมชลประทานตามโครงการเงินกู้จากต่างประเทศที่ได้รับความเห็นชอบจากกระทรวงการคลังตามมาตรา 80/1 (4) โดยชำระด้วยเงินกู้ต่างประเทศร้อยละ 60 ของมูลค่า และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน รายการที่ 2 ขายเครื่องสูบน้ำให้แก่กรมทรัพยากรน้ำ ชำระด้วยเงินกู้ต่างประเทศร้อยละ 80 ของมูลค่า และชำระส่วนที่เหลือด้วยงบประมาณแผ่นดิน";

    const qSale1 =
      "สำหรับรายการที่ 1 (กรมชลประทาน) ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 อย่างไร และอัตราร้อยละ 0 ตามข้อ 5 ใช้ได้เฉพาะส่วนใด";
    const qSale2 =
      "สำหรับรายการที่ 2 (กรมทรัพยากรน้ำ) ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 อย่างไร และอัตราร้อยละ 0 ตามข้อ 5 ใช้ได้เฉพาะส่วนใด";
    const qAmbiguous =
      "ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ต้องมีหนังสือรับรองตามข้อ 2 อย่างไร และอัตราร้อยละ 0 ตามข้อ 5 ใช้ได้เฉพาะส่วนใด";
    const qBoth =
      "โปรดสรุปแยกทั้งสองรายการ (รายการที่ 1 และรายการที่ 2) ตามประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 28) ข้อ 2 และข้อ 5";

    const unlabeled8020Draft = () =>
      buildDgVat28Draft({ foreignExpr: "ร้อยละ 80", domesticExpr: "ร้อยละ 20" });

    // 1) Sale 1 requested -> Sale 1's 60/40 PASSES
    const resSale1Ok = await queryKnowledge(
      {
        question: qSale1,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: "ร้อยละ 40" }),
      }
    );
    expect(resSale1Ok.status).toBe("ANSWERED");
    expect(resSale1Ok.claims).toHaveLength(2);
    expect(resSale1Ok.claims[1].funding_share_verification_evidence?.[0]?.tx_id).toBe("tx_1");

    // 2) Sale 1 requested -> UNLABELED 80/20 FAILS (must NOT bind to Sale 2 by numeric match!)
    const resSale1BorrowsSale2 = await queryKnowledge(
      {
        question: qSale1,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      { store, llmMockInvokerForTesting: async () => unlabeled8020Draft() }
    );
    expect(resSale1BorrowsSale2.status).toBe("CONDITIONAL");
    expect(resSale1BorrowsSale2.claims).toHaveLength(1);
    expect(resSale1BorrowsSale2.claims[0].supporting_passage_ids).toContain(
      "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
    );
    expect(hasPercentMention(resSale1BorrowsSale2.answer, 20)).toBe(false);
    expect(hasPercentMention(resSale1BorrowsSale2.answer, 80)).toBe(false);
    const rejBorrow = ((resSale1BorrowsSale2.llm_audit_trace as any)?.rejected_claims || []) as Array<any>;
    expect(
      rejBorrow.some((r) => r.issue_id === "issue_2" && r.rejection_code === "CROSS_TRANSACTION_FUNDING_SHARE")
    ).toBe(true);

    // 3) Sale 1 requested -> mixed 60/20 FAILS
    const resSale1Mixed = await queryKnowledge(
      {
        question: qSale1,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: "ร้อยละ 20" }),
      }
    );
    expect(resSale1Mixed.status).toBe("CONDITIONAL");
    expect(resSale1Mixed.claims).toHaveLength(1);
    expect(hasPercentMention(resSale1Mixed.answer, 20)).toBe(false);

    // 4) Sale 2 explicitly requested -> EXACT SAME unlabeled 80/20 draft PASSES (bound to tx_2!)
    const resSale2Ok = await queryKnowledge(
      {
        question: qSale2,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      { store, llmMockInvokerForTesting: async () => unlabeled8020Draft() }
    );
    expect(resSale2Ok.status).toBe("ANSWERED");
    expect(resSale2Ok.claims).toHaveLength(2);
    expect(resSale2Ok.claims[1].verification_result).toBe("VERIFIED");
    expect(resSale2Ok.claims[1].funding_share_verification_evidence?.[0]?.tx_id).toBe("tx_2");
    expect(hasPercentMention(resSale2Ok.answer, 20)).toBe(true);

    // 5) Ambiguous target (two sales exist, question specifies neither) -> publishes NO split & asks which sale
    const resAmbigTarget = await queryKnowledge(
      {
        question: qAmbiguous,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      {
        store,
        llmMockInvokerForTesting: async () =>
          buildDgVat28Draft({ foreignExpr: "ร้อยละ 60", domesticExpr: "ร้อยละ 40" }),
      }
    );
    expect(resAmbigTarget.status).toBe("CONDITIONAL");
    expect(resAmbigTarget.claims).toHaveLength(1);
    expect(resAmbigTarget.claims[0].supporting_passage_ids).toContain(
      "psg.b02.ext1.subreg_th_rd_dg_vat_28.clause_2"
    );
    expect(hasPercentMention(resAmbigTarget.answer, 40)).toBe(false);
    expect(hasPercentMention(resAmbigTarget.answer, 60)).toBe(false);
    expect(resAmbigTarget.clarification_questions.length).toBeGreaterThan(0);

    // 6) Both expressly requested -> separate labeled claims PASS; unlabeled claim FAILS
    const resBothUnlabeled = await queryKnowledge(
      {
        question: qBoth,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      { store, llmMockInvokerForTesting: async () => unlabeled8020Draft() }
    );
    expect(resBothUnlabeled.status).toBe("CONDITIONAL");
    expect(resBothUnlabeled.claims).toHaveLength(1);

    const draftBothLabeled = buildDgVat28Draft({
      txScopePrefix: "รายการที่ 1",
      foreignExpr: "ร้อยละ 60",
      domesticExpr: "ร้อยละ 40",
    });
    const sale2Issue = buildDgVat28Draft({
      txScopePrefix: "รายการที่ 2",
      foreignExpr: "ร้อยละ 80",
      domesticExpr: "ร้อยละ 20",
    }).issues[1];
    draftBothLabeled.issues.push({ ...sale2Issue, issue_id: "issue_3" });
    const resBothLabeled = await queryKnowledge(
      {
        question: qBoth,
        release_id: B02_SLICE2_BASE_RELEASE_ID,
        applicable_date: "2025-11-15",
        answer_generation_mode: "llm_grounded",
        conversation_history: [{ role: "user", content: twoSalesHist, applicable_date: "2025-11-15" }],
      },
      QA_ACTOR,
      { store, llmMockInvokerForTesting: async () => draftBothLabeled }
    );
    expect(resBothLabeled.status).toBe("ANSWERED");
    expect(resBothLabeled.claims).toHaveLength(3);
    expect(resBothLabeled.claims[1].funding_share_verification_evidence?.[0]?.tx_id).toBe("tx_1");
    expect(resBothLabeled.claims[2].funding_share_verification_evidence?.[0]?.tx_id).toBe("tx_2");
  });
});
