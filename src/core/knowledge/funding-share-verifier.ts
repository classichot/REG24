/**
 * REG24 — Principled Transaction-Scoped Funding-Share Verification Engine
 *
 * Replaces ad-hoc conversation-wide complement token generation with structured,
 * role-bound, transaction-scoped funding-share verification:
 *   1. Extracts funding-share facts strictly by positive role binding
 *      (`foreign_funding` vs `domestic_funding`) scoped to each transaction (`tx_id`).
 *      Tax rates, fees, interest, discounts, and unrelated percentages NEVER enter
 *      as funding shares (structural role binding — no phrase blacklisting).
 *   2. Resolves affirmed vs negated/superseded values within corrections (e.g.
 *      "ที่ถูกต้องคือร้อยละ 70 ไม่ใช่ร้อยละ 75" AND "75% was wrong; correct is 70%"),
 *      preserving old values as superseded and withholding splits on ambiguous corrections.
 *   3. Derives a domestic remainder (`100 - foreign_pct`) ONLY when the same
 *      transaction's active facts establish that foreign and domestic funding make
 *      up the same whole AND domestic funding covers the balance. Retains source
 *      turn, source excerpt, remainder-basis excerpt, and derivation formula in
 *      verification evidence.
 *   4. Resolves the user's requested target transaction(s) from the user's request
 *      and trusted conversation facts BEFORE matching figures. An unlabeled claim
 *      inherits the target ONLY when exactly one transaction is in scope; NEVER
 *      selects a transaction by finding a numeric match. Ambiguous multi-sale
 *      requests withhold splits and ask which sale; explicit multi-sale requests
 *      require separate labeled claims.
 *   5. Normalizes ALL percentage formats identically (`35%`, `35 %`, `35 เปอร์เซ็นต์`,
 *      `35 percent`, `ร้อยละ 35`, Thai digits) through the exact same verification check.
 */

import type { StructuredCaseFactLedger } from "./case-fact-ledger";
import { thaiDigitsToArabic } from "./identity";

export type FundingShareRole = "foreign_funding" | "domestic_funding" | "total_whole";

export type RequestTransactionScopeStatus =
  | "SINGLE_TARGET"
  | "MULTI_TARGET_EXPLICIT"
  | "AMBIGUOUS_TARGET"
  | "NO_FUNDING_SHARE";

export interface FundingShareVerificationEvidence {
  tx_id: string;
  tx_label: string;
  funding_role: FundingShareRole;
  percentage: number;
  origin: "explicit_fact" | "derived_remainder" | "whole_100";
  source_turn: number;
  source_fact_excerpt: string;
  remainder_basis_turn: number | null;
  remainder_basis_excerpt: string | null;
  derivation_formula: string | null;
  superseded_percentages: number[];
}

export interface SupersededFundingShareRecord {
  percentage: number;
  source_turn: number;
  superseded_in_turn: number;
}

export interface TransactionFundingState {
  tx_id: string;
  tx_label: string;
  aliases: string[];
  active_foreign: FundingShareVerificationEvidence | null;
  active_domestic: FundingShareVerificationEvidence | null;
  domestic_covers_balance: boolean;
  remainder_basis_turn: number | null;
  remainder_basis_excerpt: string | null;
  split_status:
    | "COMPLETE_WHOLE"
    | "REMAINDER_SOURCE_UNSPECIFIED"
    | "INCONSISTENT_SUM"
    | "AMBIGUOUS_CORRECTION"
    | "NO_FUNDING_SHARE";
  superseded_foreign: SupersededFundingShareRecord[];
  superseded_domestic: SupersededFundingShareRecord[];
}

export interface ActiveFundingShareLedger {
  transactions: Record<string, TransactionFundingState>;
  ordered_tx_ids: string[];
  /** Transaction(s) requested by the user's current turn, resolved BEFORE any numeric claim check. */
  requested_tx_ids: string[];
  request_scope_status: RequestTransactionScopeStatus;
  request_scope_basis_excerpt: string | null;
  has_any_funding_share_context: boolean;
  /** Superseded active/derived funding-share percentages that must NOT satisfy current claims. */
  superseded_percentages: number[];
  /** Active funding-share records across transactions (never pooled blindly across tx_ids!). */
  active_funding_evidence: FundingShareVerificationEvidence[];
  /** Clarification questions when a transaction's split, correction, or target sale is unclear. */
  clarification_questions_th: string[];
}

export interface PercentageMention {
  raw: string;
  value: number;
  start: number;
  end: number;
}

export interface ClaimFundingShareCheckResult {
  ok: boolean;
  applicable: boolean;
  target_tx_id: string | null;
  seen_percentage_tokens: string[];
  matched_evidence: FundingShareVerificationEvidence[];
  /** Exact active numeric percentage strings allowed ONLY for THIS verified claim's target transaction. */
  allowed_numeric_tokens: string[];
  rejection_code?:
    | "UNGROUNDED_FUNDING_SHARE_ASSERTION"
    | "SUPERSEDED_FUNDING_SHARE"
    | "CROSS_TRANSACTION_FUNDING_SHARE"
    | "UNCLEAR_FUNDING_SPLIT_REMAINDER"
    | "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE";
  rejected_token?: string | null;
  rejected_percentage?: number | null;
  rejection_reason_th?: string;
  clarification_question_th?: string | null;
}

const UNIFIED_PERCENT_RE =
  /(?:ร้อยละ\s*([0-9]+(?:\.[0-9]+)?)|(?<![0-9.])([0-9]+(?:\.[0-9]+)?)\s*(?:%|เปอร์เซ็นต์|(?:percent|pct)(?![a-z])))/gi;

const NON_FUNDING_LEFT_RATE_RE =
  /(?:อัตรา(?:ภาษี(?:มูลค่าเพิ่ม|เงินได้|ธุรกิจเฉพาะ)?)?|ภาษี(?:มูลค่าเพิ่ม|เงินได้|ธุรกิจเฉพาะ|หัก\s*ณ\s*ที่จ่าย)?|ดอกเบี้ย|ส่วนลด|ค่าธรรมเนียม|เบี้ยปรับ|เงินเพิ่ม|\b(?:tax\s+rate|vat\s+rate|vat|tax|gst|sbt|cit|pit|standard|normal|statutory|reduced|zero[- ]?rated?|withholding|wht|interest|discount|penalty|fee)\s*(?:rate\s*)?(?:of\s+)?)\s*$/i;

const NON_FUNDING_RIGHT_RATE_RE =
  /^\s*(?:(?:vat|tax|wht|gst|sbt|cit|pit|interest|discount|fee|rate)\b|ภาษี|อากร|ดอกเบี้ย|ส่วนลด|ค่าธรรมเนียม)/i;

const FOREIGN_FUNDING_CUE_RE =
  /(?:เงินกู้(?:จาก)?ต่างประเทศ|เงินกู้ตามโครงการ|เงินช่วยเหลือ(?:จาก)?ต่างประเทศ|แหล่งเงินกู้(?:จาก)?ต่างประเทศ|เงินกู้โครงการ|เงินกู้|\bforeign[- ]?(?:loan|fund(?:ing|ed)?|grant|aid|share|portion)\b|\bproject\s+loan\b|\bexternal\s+(?:loan|fund(?:ing|ed)?)\b)/gi;

const DOMESTIC_FUNDING_CUE_RE =
  /(?:งบประมาณแผ่นดิน|เงินงบประมาณ|งบประมาณ(?:ในประเทศ|ของรัฐ|รัฐ)?|เงินทุนภายในประเทศ|เงินในประเทศ|แหล่งเงิน(?:ใน|ภายใน)ประเทศ|เงินรายได้(?:ของ)?(?:ส่วนราชการ|หน่วยงาน)?|ส่วนที่เหลือ|ที่เหลือ|\bnational\s+budget\b|\bdomestic[- ]?(?:budget|fund(?:ing|ed)?|share|portion)\b|\blocal\s+(?:budget|fund(?:ing|ed)?)\b|\bgovernment\s+budget\b|\b(?:remaining|remainder|balance|the\s+rest)\b)/gi;

const TOTAL_WHOLE_CUE_RE =
  /(?:มูลค่าทั้งหมด|มูลค่ารวมทั้งหมด|เต็มจำนวน|ทั้งจำนวน|ทั้งหมด|\b(?:total\s+value|full\s+value|entire\s+amount|whole\s+amount|full\s+amount)\b)/i;

// Negated / rejected / superseded left-side cues (scoped tightly to the text between the prior percentage and this one)
const SUPERSEDED_OR_NEGATED_LEFT_RE =
  /(?:(?:ไม่ใช่|มิใช่|ไม่ได้เป็น|ไม่เป็น|ไม่ได้ใช้|ไม่ใช้|ไม่เอา)(?:สัดส่วน|อัตรา|เพียง|แค่)?|(?:เปลี่ยน|แก้ไข|ปรับ|อัปเดต|ลด|เพิ่ม)[^.;\n]{0,30}จาก(?:เดิม)?|จากเดิม|เดิม(?:คือ|เป็น|อยู่ที่|ระบุ(?:ว่า)?|แจ้ง(?:ว่า)?)?|แทน(?:ที่)?(?:เดิม)?|ก่อนหน้า(?:นี้)?(?:ที่)?(?:ระบุ|แจ้ง)(?:ว่า)?|ที่แจ้งไว้ก่อนหน้า(?:คือ|เป็น)?|ที่ระบุไว้เดิม(?:คือ|เป็น)?|\b(?:not|no\s+longer|instead\s+of|rather\s+than|changed\s+from|updated\s+from|corrected\s+from|replaced|previously|formerly|earlier|originally|was|wrongly\s+stated\s+as|incorrectly\s+stated\s+as)\s*(?:being\s+|at\s+|as\s+)?)\s*(?:ร้อยละ\s*)?$/i;

// Negated / rejected / superseded right-side predicates (e.g. "75% ไม่ถูกต้อง", "75% ตามที่แจ้งไว้ก่อนหน้า", "75% was wrong")
const SUPERSEDED_OR_NEGATED_RIGHT_RE =
  /^\s*(?:ของมูลค่า|ของราคา|ของค่าสินค้า|ของค่าบริการ|of\s+the\s+(?:value|price|total|goods|services))?\s*(?:นั้น)?\s*(?:ไม่ถูกต้อง|ผิด(?:พลาด)?|คลาดเคลื่อน|ตามที่แจ้งไว้ก่อนหน้า|ที่แจ้งไว้ก่อนหน้า|ที่แจ้งไว้เดิม|เป็นข้อมูลเดิม|เดิมไม่ถูกต้อง|ถูกยกเลิก|ถูกแก้ไข|\b(?:is|was|were)?\s*(?:wrong|incorrect|erroneous|inaccurate|outdated|superseded|invalid|mistaken|previously\s+(?:stated|reported)|stated\s+earlier|as\s+stated\s+earlier)\b)/i;

// Explicit affirmative correction cues immediately preceding a percentage
const AFFIRMED_CORRECTION_LEFT_RE =
  /(?:ที่ถูกต้อง(?:คือ|เป็น)?|ถูกต้อง(?:คือ|เป็น)|แก้ไข(?:เป็น|ใหม่เป็น)|เปลี่ยน(?:เป็น|มาเป็น)|ปรับ(?:เป็น|มาเป็น)|อัปเดต(?:เป็น|ใหม่เป็น)|แท้จริง(?:คือ|เป็น)|ความจริง(?:คือ|เป็น)|ยืนยัน(?:ว่า)?(?:เป็น|คือ)|\b(?:correct(?:\s+share|\s+figure|\s+percentage|\s+value)?\s+(?:is|should\s+be)|actually(?:\s+is)?|corrected\s+to|changed\s+to|updated\s+to|revised\s+to|now(?:\s+is)?|should\s+be))\s*$/i;

// Ambiguous disjunction / uncertainty cues between two competing non-negated percentages
const AMBIGUOUS_CORRECTION_CUE_RE =
  /(?:หรือ|ไม่แน่ใจ|ยังไม่แน่ใจ|ไม่ชัดเจน|ยังไม่ยืนยัน|ระหว่าง|ประมาณ|\b(?:or|either|unsure|uncertain|unclear|between|maybe|perhaps|approximately)\b)/i;

const DOMESTIC_COVERS_BALANCE_PATTERNS: RegExp[] = [
  /(?:(?:ชำระ|จ่าย|ออก|รับผิดชอบ|ใช้|เบิกจ่าย)[^.;\n]{0,35}(?:ส่วนที่เหลือ|ที่เหลือ)|(?:ส่วนที่เหลือ|ที่เหลือ)[^.;\n]{0,45}(?:ชำระ|จ่าย|จาก|ด้วย|เป็น|ใช้|ออก|เบิกจ่าย))[^.;\n]{0,55}(?:งบประมาณแผ่นดิน|เงินงบประมาณ|งบประมาณ(?:ในประเทศ|ของรัฐ|รัฐ)?|เงินทุนภายในประเทศ|เงินในประเทศ|แหล่งเงิน(?:ใน|ภายใน)ประเทศ|เงินรายได้)/i,
  /(?:งบประมาณแผ่นดิน|เงินงบประมาณ|งบประมาณ(?:ในประเทศ|ของรัฐ|รัฐ)?|เงินทุนภายในประเทศ|เงินในประเทศ)[^.;\n]{0,45}(?:ชำระ|จ่าย|ครอบคลุม|รับผิดชอบ|รองรับ)[^.;\n]{0,30}(?:ส่วนที่เหลือ|ที่เหลือ)/i,
  /(?:\b(?:remaining(?:\s+portion|\s+balance|\s+share|\s+amount)?|the\s+rest|the\s+balance|balance|remainder)\b)[^.;\n]{0,55}(?:paid|funded|covered|financed|borne|from|by)[^.;\n]{0,55}(?:national\s+budget|domestic\s+(?:budget|fund(?:ing)?)|local\s+(?:budget|fund(?:ing)?)|government\s+budget)/i,
  /(?:national\s+budget|domestic\s+(?:budget|fund(?:ing)?)|local\s+(?:budget|fund(?:ing)?)|government\s+budget)[^.;\n]{0,45}(?:pays?|covers?|funds?|finances?)[^.;\n]{0,30}(?:the\s+)?(?:remaining|remainder|balance|rest)/i,
];

const UNCLEAR_REMAINDER_PATTERNS: RegExp[] = [
  /(?:ส่วนที่เหลือ|ที่เหลือ)[^.;\n]{0,40}(?:ยังไม่(?:ทราบ|ชัดเจน|ระบุ|แน่นอน)|ไม่(?:ทราบ|ชัดเจน|ระบุ)|ยังอยู่ระหว่างพิจารณา|ไม่ระบุแหล่งเงิน)/i,
  /(?:remaining|remainder|balance|rest)[^.;\n]{0,40}(?:unclear|unknown|unspecified|tbd|not\s+(?:yet\s+)?(?:known|specified|decided|confirmed))/i,
];

const EXPLICIT_TX_HEADER_RE =
  /(?:(?:ธุรกรรม|สัญญา|โครงการ|รายการ|คำสั่งซื้อ|การขาย(?:ครั้ง|รายการ)?)(?:\s*ที่\s*([0-9]+)|\s+([A-Za-zก-ฮ])(?![\u0E00-\u0E7FA-Za-z0-9]))|\b(?:transaction|contract|project|order|deal|sale)\s*(?:#\s*([0-9]+)|([0-9]+)|([A-Za-z])\b))/gi;

const SEPARATE_TX_INTRO_RE =
  /(?:อีกธุรกรรมหนึ่ง|ธุรกรรมอีก(?:แห่ง|ราย|ฉบับ|อัน)หนึ่ง|ธุรกรรมแยกต่างหาก|ธุรกรรมใหม่|อีกสัญญาหนึ่ง|สัญญาแยกต่างหาก|อีกโครงการหนึ่ง|โครงการแยกต่างหาก|\b(?:separate|another|second|different|distinct)\s+(?:transaction|contract|project|order|deal|sale)\b)/i;

const BOTH_OR_ALL_TX_RE =
  /(?:ทั้ง\s*(?:สอง|2)\s*(?:รายการ|ธุรกรรม|สัญญา|โครงการ|การขาย)|ทั้งสอง(?:รายการ|ธุรกรรม|สัญญา|การขาย)|แต่ละ(?:รายการ|ธุรกรรม|สัญญา|การขาย)|แยกแต่ละ(?:รายการ|ธุรกรรม|สัญญา|การขาย)|แยก(?:ทั้ง\s*2|สอง)(?:รายการ|ธุรกรรม|การขาย)|ทุกรายการ|ทุกธุรกรรม|\b(?:both\s+(?:sales?|transactions?|contracts?|projects?|items?)|each\s+(?:sale|transaction|contract|project)|all\s+(?:sales?|transactions?)|separately\s+for\s+each)\b)/i;

const REQUEST_FOCUS_CLAUSE_RE =
  /(?:(?:โปรด|ช่วย|ขอให้)?(?:สรุป|ตอบ|วิเคราะห์|พิจารณา)(?:เฉพาะ|แยก)?|สำหรับ|ถาม(?:เฉพาะ|เกี่ยวกับ)|เฉพาะ(?:รายการ|ธุรกรรม|สัญญา|โครงการ|การขาย)|\b(?:only\s+for|specifically\s+for|regarding|about\s+(?:sale|transaction|contract|project)|for\s+(?:both|each|sale|transaction|contract|project))\b)[^?\n]{0,120}/gi;

const NEGATED_TX_MENTION_LEFT_RE = /(?:ไม่ใช่|มิใช่|ไม่รวม|ยกเว้น|\b(?:not|except|excluding)\s+)$/i;

const ENTITY_ALIAS_RE =
  /(?:กรม[ก-ฮ\u0E30-\u0E4E]{2,28}|สำนัก(?:งาน)?[ก-ฮ\u0E30-\u0E4E]{2,28}|การ(?:ไฟฟ้า|ประปา|รถไฟ|ทางพิเศษ)[ก-ฮ\u0E30-\u0E4E]{0,24}|มหาวิทยาลัย[ก-ฮ\u0E30-\u0E4E]{2,28})/g;

const SHARED_NON_TX_ENTITIES = new Set<string>([
  "กรมสรรพากร",
  "กระทรวงการคลัง",
]);

const FUNDING_SHARE_DOMAIN_CUE_RE =
  /(?:เงินกู้(?:จาก)?ต่างประเทศ|เงินกู้ตามโครงการ|เงินช่วยเหลือ(?:จาก)?ต่างประเทศ|งบประมาณแผ่นดิน|เงินงบประมาณ|งบประมาณ|เงินทุนภายในประเทศ|เงินในประเทศ|ส่วนที่เหลือ|สัดส่วน(?:การ)?(?:ชำระ|จ่าย|เงินกู้|งบประมาณ)|ชำระบางส่วน|เพียงบางส่วน|foreign[- ]?(?:loan|fund(?:ing|ed)?|grant|aid)|national\s+budget|domestic[- ]?(?:budget|fund(?:ing|ed)?|share|portion)|local\s+budget|partial(?:ly)?\s+(?:paid|funded))/i;

function roundPct(n: number): number {
  return Math.round(n * 100) / 100;
}

export function extractAllPercentageMentions(text: string): PercentageMention[] {
  const norm = thaiDigitsToArabic(text || "");
  const out: PercentageMention[] = [];
  UNIFIED_PERCENT_RE.lastIndex = 0;
  for (const m of norm.matchAll(UNIFIED_PERCENT_RE)) {
    const rawNum = m[1] || m[2];
    if (!rawNum) continue;
    const val = Number(rawNum);
    if (!Number.isFinite(val)) continue;
    const start = m.index ?? 0;
    out.push({
      raw: m[0].trim(),
      value: roundPct(val),
      start,
      end: start + m[0].length,
    });
  }
  return out;
}

function getLocalClauseBounds(text: string, start: number, end: number): {
  clauseLeft: string;
  clauseRight: string;
  immediateLeft: string;
  immediateRight: string;
  excerpt: string;
} {
  let cStart = start;
  while (cStart > 0 && start - cStart < 120) {
    const ch = text[cStart - 1];
    if (ch === "\n" || ch === ";" || ch === "?") break;
    if (ch === "." && (text[cStart] === " " || text[cStart] === "\n")) break;
    cStart--;
  }
  let cEnd = end;
  while (cEnd < text.length && cEnd - end < 120) {
    const ch = text[cEnd];
    if (ch === "\n" || ch === ";" || ch === "?") break;
    if (ch === "." && (cEnd + 1 >= text.length || text[cEnd + 1] === " " || text[cEnd + 1] === "\n")) break;
    cEnd++;
  }
  return {
    clauseLeft: text.slice(cStart, start),
    clauseRight: text.slice(end, cEnd),
    immediateLeft: text.slice(Math.max(cStart, start - 28), start),
    immediateRight: text.slice(end, Math.min(cEnd, end + 22)),
    excerpt: text.slice(cStart, cEnd).trim().slice(0, 220),
  };
}

function trimToSentenceBoundaryLeft(s: string): string {
  const parts = s.split(/(?:\n|;|\.\s|\?)/);
  return parts[parts.length - 1] || s;
}

function trimToSentenceBoundaryRight(s: string): string {
  const parts = s.split(/(?:\n|;|\.\s|\?)/);
  return parts[0] || s;
}

function isNonFundingTaxOrFeeRate(immediateLeft: string, immediateRight: string): boolean {
  return NON_FUNDING_LEFT_RATE_RE.test(immediateLeft) || NON_FUNDING_RIGHT_RATE_RE.test(immediateRight);
}

function findClosestRoleCue(
  clauseLeft: string,
  clauseRight: string,
  value: number
): FundingShareRole | null {
  if (Math.abs(value - 100) < 0.001) {
    if (TOTAL_WHOLE_CUE_RE.test(clauseLeft.slice(-45)) || TOTAL_WHOLE_CUE_RE.test(clauseRight.slice(0, 45))) {
      return "total_whole";
    }
  }

  const subLeft = clauseLeft.split(/(?:และ|ส่วน|แต่|whereas|while|,)/i).pop() || clauseLeft;
  const subRight = clauseRight.split(/(?:และ|ส่วน|แต่|whereas|while|,)/i)[0] || clauseRight;

  const scoreRole = (re: RegExp, leftStr: string, rightStr: string): number => {
    let best = Infinity;
    re.lastIndex = 0;
    for (const m of leftStr.matchAll(re)) {
      const dist = leftStr.length - ((m.index ?? 0) + m[0].length);
      if (dist < best) best = dist;
    }
    re.lastIndex = 0;
    for (const m of rightStr.matchAll(re)) {
      const dist = (m.index ?? 0) + 2;
      if (dist < best) best = dist;
    }
    return best;
  };

  let foreignDist = scoreRole(FOREIGN_FUNDING_CUE_RE, subLeft, subRight);
  let domesticDist = scoreRole(DOMESTIC_FUNDING_CUE_RE, subLeft, subRight);

  if (!Number.isFinite(foreignDist) && !Number.isFinite(domesticDist)) {
    const wideLeft = clauseLeft.slice(-85);
    // Never cross into a following remainder clause ("ส่วนที่เหลือ..." / "remaining balance...")
    // when looking right for a role cue — that following clause describes the OTHER portion!
    const rightBeforeRemainder = clauseRight.split(
      /(?:ส่วนที่เหลือ|ที่เหลือ|\b(?:remaining|remainder|balance|the\s+rest)\b)/i
    )[0] || "";
    const wideRight = rightBeforeRemainder.slice(0, 75);
    foreignDist = scoreRole(FOREIGN_FUNDING_CUE_RE, wideLeft, wideRight);
    domesticDist = scoreRole(DOMESTIC_FUNDING_CUE_RE, wideLeft, wideRight);
  }

  if (!Number.isFinite(foreignDist) && !Number.isFinite(domesticDist)) {
    return null;
  }
  if (domesticDist < foreignDist) return "domestic_funding";
  if (foreignDist < domesticDist) return "foreign_funding";
  return "foreign_funding";
}

function canonicalizeTxHeaderMatch(m: RegExpMatchArray): { txId: string; txLabel: string; aliases: string[] } {
  const numPart = m[1] || m[3] || m[4];
  const letterPart = m[2] || m[5];
  const rawLabel = m[0].trim();
  if (numPart) {
    const key = numPart.trim();
    const txId = `tx_${key}`;
    return {
      txId,
      txLabel: rawLabel,
      aliases: [
        txId,
        rawLabel.toLowerCase(),
        `ธุรกรรมที่ ${key}`,
        `สัญญาที่ ${key}`,
        `โครงการที่ ${key}`,
        `รายการที่ ${key}`,
        `การขายที่ ${key}`,
        `transaction ${key}`,
        `contract ${key}`,
        `sale ${key}`,
      ],
    };
  }
  const ch = (letterPart || "a").toLowerCase();
  const txId = `tx_${ch}`;
  return {
    txId,
    txLabel: rawLabel,
    aliases: [
      txId,
      rawLabel.toLowerCase(),
      `ธุรกรรม ${ch}`,
      `สัญญา ${ch}`,
      `โครงการ ${ch}`,
      `รายการ ${ch}`,
      `transaction ${ch}`,
      `contract ${ch}`,
      `sale ${ch}`,
    ],
  };
}

function extractEntityCandidatesFromSegment(segText: string): string[] {
  const out = new Set<string>();
  ENTITY_ALIAS_RE.lastIndex = 0;
  for (const m of segText.matchAll(ENTITY_ALIAS_RE)) {
    const cleaned = m[0].trim();
    // Trim trailing Thai conjunctions/verbs if greedily captured
    const trimmed = cleaned.replace(/(?:ตาม|โดย|ใน|และ|เพื่อ|ซึ่ง|ต้อง|ชำระ|ออก|ที่).*$/, "").trim();
    if (trimmed.length >= 4 && !SHARED_NON_TX_ENTITIES.has(trimmed)) {
      out.add(trimmed.toLowerCase());
    }
  }
  return Array.from(out);
}

interface TurnTxSegment {
  txId: string;
  txLabel: string;
  aliases: string[];
  entityCandidates: string[];
  text: string;
  isExplicitNewOrNamed: boolean;
}

function segmentTurnByTransaction(
  rawText: string,
  existingTxIds: string[],
  separateCounterRef: { count: number }
): TurnTxSegment[] {
  const norm = thaiDigitsToArabic(rawText || "");
  EXPLICIT_TX_HEADER_RE.lastIndex = 0;
  const headerMatches: RegExpMatchArray[] = Array.from(norm.matchAll(EXPLICIT_TX_HEADER_RE));

  if (headerMatches.length > 0) {
    const segments: TurnTxSegment[] = [];
    const firstIdx = headerMatches[0].index ?? 0;
    const prefixText = norm.slice(0, firstIdx).trim();
    if (prefixText.length > 12 && extractAllPercentageMentions(prefixText).length > 0) {
      const defaultId = existingTxIds[0] || "tx_default";
      segments.push({
        txId: defaultId,
        txLabel: defaultId === "tx_default" ? "ธุรกรรมหลัก (Transaction 1)" : defaultId,
        aliases: [defaultId],
        entityCandidates: extractEntityCandidatesFromSegment(prefixText),
        text: prefixText,
        isExplicitNewOrNamed: false,
      });
    }

    for (let i = 0; i < headerMatches.length; i++) {
      const hm = headerMatches[i];
      const segStart = hm.index ?? 0;
      const segEnd = i + 1 < headerMatches.length ? (headerMatches[i + 1].index ?? norm.length) : norm.length;
      const segText = norm.slice(segStart, segEnd).trim();
      const canon = canonicalizeTxHeaderMatch(hm);
      const entities = extractEntityCandidatesFromSegment(segText);
      const existingSeg = segments.find((s) => s.txId === canon.txId);
      if (existingSeg) {
        existingSeg.text = `${existingSeg.text} ${segText}`;
        for (const e of entities) {
          if (!existingSeg.entityCandidates.includes(e)) existingSeg.entityCandidates.push(e);
        }
      } else {
        segments.push({
          txId: canon.txId,
          txLabel: canon.txLabel,
          aliases: canon.aliases,
          entityCandidates: entities,
          text: segText,
          isExplicitNewOrNamed: true,
        });
      }
    }
    return segments;
  }

  if (SEPARATE_TX_INTRO_RE.test(norm) && existingTxIds.length > 0) {
    separateCounterRef.count += 1;
    const txId = `tx_separate_${separateCounterRef.count}`;
    const introMatch = SEPARATE_TX_INTRO_RE.exec(norm);
    return [
      {
        txId,
        txLabel: introMatch ? introMatch[0] : `Separate Transaction #${separateCounterRef.count}`,
        aliases: [txId, (introMatch ? introMatch[0] : "").toLowerCase()].filter(Boolean),
        entityCandidates: extractEntityCandidatesFromSegment(norm),
        text: norm,
        isExplicitNewOrNamed: true,
      },
    ];
  }

  const fallbackTxId = existingTxIds.length === 1 ? existingTxIds[0] : existingTxIds[0] || "tx_default";
  return [
    {
      txId: fallbackTxId,
      txLabel: fallbackTxId === "tx_default" ? "ธุรกรรมหลัก (Primary Transaction)" : fallbackTxId,
      aliases: [fallbackTxId],
      entityCandidates: extractEntityCandidatesFromSegment(norm),
      text: norm,
      isExplicitNewOrNamed: false,
    },
  ];
}

function getOrCreateTxState(
  map: Record<string, TransactionFundingState>,
  ordered: string[],
  txId: string,
  txLabel: string,
  aliases: string[]
): TransactionFundingState {
  let state = map[txId];
  if (!state) {
    state = {
      tx_id: txId,
      tx_label: txLabel,
      aliases: Array.from(new Set(aliases)),
      active_foreign: null,
      active_domestic: null,
      domestic_covers_balance: false,
      remainder_basis_turn: null,
      remainder_basis_excerpt: null,
      split_status: "NO_FUNDING_SHARE",
      superseded_foreign: [],
      superseded_domestic: [],
    };
    map[txId] = state;
    ordered.push(txId);
  } else {
    for (const a of aliases) {
      if (a && !state.aliases.includes(a)) state.aliases.push(a);
    }
  }
  return state;
}

interface ParsedRoleShare {
  role: "foreign_funding" | "domestic_funding";
  pct: number;
  start: number;
  end: number;
  excerpt: string;
  isNegatedOrSuperseded: boolean;
  isExplicitlyAffirmed: boolean;
}

function resolveRoleUpdatesInTurn(
  updates: ParsedRoleShare[],
  segNorm: string
): {
  ambiguous: boolean;
  selected: ParsedRoleShare | null;
  superseded: ParsedRoleShare[];
} {
  const negated = updates.filter((u) => u.isNegatedOrSuperseded);
  const nonNegated = updates.filter((u) => !u.isNegatedOrSuperseded);

  // Deduplicate non-negated updates by percentage value (keeping affirmed flag if any occurrence is affirmed)
  const byPct = new Map<number, ParsedRoleShare>();
  for (const u of nonNegated) {
    const existing = byPct.get(u.pct);
    if (!existing || (!existing.isExplicitlyAffirmed && u.isExplicitlyAffirmed)) {
      byPct.set(u.pct, u);
    }
  }
  const distinct = Array.from(byPct.values());

  if (distinct.length === 0) {
    return { ambiguous: false, selected: null, superseded: negated };
  }
  if (distinct.length === 1) {
    return { ambiguous: false, selected: distinct[0], superseded: negated };
  }

  // Multiple distinct non-negated values in the same turn for the same (tx, role):
  // Check whether an uncertainty/disjunction cue sits between them OR whether one is uniquely affirmed.
  const firstStart = Math.min(...distinct.map((d) => d.start));
  const lastEnd = Math.max(...distinct.map((d) => d.end));
  const spanBetween = segNorm.slice(Math.max(0, firstStart - 20), Math.min(segNorm.length, lastEnd + 20));
  const hasAmbiguousDisjunction = AMBIGUOUS_CORRECTION_CUE_RE.test(spanBetween);

  const affirmedOnly = distinct.filter((d) => d.isExplicitlyAffirmed);
  if (!hasAmbiguousDisjunction && affirmedOnly.length === 1) {
    const winner = affirmedOnly[0];
    const losers = distinct.filter((d) => d.pct !== winner.pct);
    return { ambiguous: false, selected: winner, superseded: [...negated, ...losers] };
  }

  // Genuinely ambiguous correction (e.g., "70% หรือ 75%" / two conflicting non-negated percentages)
  return { ambiguous: true, selected: null, superseded: negated };
}

function findReferencedTxIdsInText(
  textNorm: string,
  transactions: Record<string, TransactionFundingState>,
  orderedTxIds: string[]
): string[] {
  const found = new Set<string>();

  EXPLICIT_TX_HEADER_RE.lastIndex = 0;
  const matches: RegExpMatchArray[] = Array.from(textNorm.matchAll(EXPLICIT_TX_HEADER_RE));
  for (const m of matches) {
    const idx = m.index ?? 0;
    const leftCtx = textNorm.slice(Math.max(0, idx - 24), idx);
    if (NEGATED_TX_MENTION_LEFT_RE.test(leftCtx)) continue;
    const canon = canonicalizeTxHeaderMatch(m);
    if (transactions[canon.txId]) {
      found.add(canon.txId);
    } else if (
      (canon.txId === "tx_1" || canon.txId === "tx_a") &&
      transactions["tx_default"]
    ) {
      found.add("tx_default");
    }
  }

  // Also check unique aliases (including unique counterparty/agency names like กรมชลประทาน vs กรมทรัพยากรน้ำ)
  const lower = textNorm.toLowerCase();
  for (const txId of orderedTxIds) {
    const st = transactions[txId];
    for (const al of st.aliases) {
      if (!al || al === "tx_default" || al.startsWith("tx_") || al.length < 4) continue;
      const pos = lower.indexOf(al);
      if (pos === -1) continue;
      const leftCtx = textNorm.slice(Math.max(0, pos - 24), pos);
      if (NEGATED_TX_MENTION_LEFT_RE.test(leftCtx)) continue;
      found.add(txId);
    }
  }

  return orderedTxIds.filter((id) => found.has(id));
}

function resolveUserRequestedTransactionScope(
  latestTurnRaw: string,
  transactions: Record<string, TransactionFundingState>,
  orderedTxIds: string[]
): {
  status: RequestTransactionScopeStatus;
  requestedTxIds: string[];
  basisExcerpt: string | null;
} {
  if (orderedTxIds.length === 0) {
    return { status: "NO_FUNDING_SHARE", requestedTxIds: [], basisExcerpt: null };
  }
  if (orderedTxIds.length === 1) {
    return {
      status: "SINGLE_TARGET",
      requestedTxIds: [orderedTxIds[0]],
      basisExcerpt: transactions[orderedTxIds[0]].tx_label,
    };
  }

  const norm = thaiDigitsToArabic(latestTurnRaw || "");

  // 1. Check explicit request-focus clauses first (e.g. "สำหรับรายการที่ 1 (กรมชลประทาน)...",
  //    "โปรดสรุปเฉพาะธุรกรรม A", "โปรดสรุปแยกแต่ละธุรกรรม", "for Sale 2")
  REQUEST_FOCUS_CLAUSE_RE.lastIndex = 0;
  const focusMatches: RegExpMatchArray[] = Array.from(norm.matchAll(REQUEST_FOCUS_CLAUSE_RE));
  for (const fm of focusMatches) {
    const clause = fm[0].trim();
    if (BOTH_OR_ALL_TX_RE.test(clause)) {
      const explicitInClause = findReferencedTxIdsInText(clause, transactions, orderedTxIds);
      return {
        status: "MULTI_TARGET_EXPLICIT",
        requestedTxIds: explicitInClause.length >= 2 ? explicitInClause : [...orderedTxIds],
        basisExcerpt: clause.slice(0, 140),
      };
    }
    const explicitInClause = findReferencedTxIdsInText(clause, transactions, orderedTxIds);
    if (explicitInClause.length === 1) {
      return {
        status: "SINGLE_TARGET",
        requestedTxIds: explicitInClause,
        basisExcerpt: clause.slice(0, 140),
      };
    }
    if (explicitInClause.length >= 2) {
      return {
        status: "MULTI_TARGET_EXPLICIT",
        requestedTxIds: explicitInClause,
        basisExcerpt: clause.slice(0, 140),
      };
    }
  }

  // 2. Check whole latest turn for explicit "both / each / all" cue
  if (BOTH_OR_ALL_TX_RE.test(norm)) {
    const explicitAll = findReferencedTxIdsInText(norm, transactions, orderedTxIds);
    return {
      status: "MULTI_TARGET_EXPLICIT",
      requestedTxIds: explicitAll.length >= 2 ? explicitAll : [...orderedTxIds],
      basisExcerpt: norm.slice(0, 140),
    };
  }

  // 3. Check whole latest turn for explicit transaction reference(s)
  const explicitInTurn = findReferencedTxIdsInText(norm, transactions, orderedTxIds);
  if (explicitInTurn.length === 1) {
    return {
      status: "SINGLE_TARGET",
      requestedTxIds: explicitInTurn,
      basisExcerpt: norm.slice(0, 140),
    };
  }
  if (explicitInTurn.length >= 2) {
    // If the latest turn itself INTRODUCED both sales (e.g. a single-turn multi-sale prompt)
    // and did NOT expressly ask for both nor focus on one, check if the question sentence specifies one;
    // otherwise it is ambiguous!
    const questionTail = norm.slice(Math.max(0, norm.length - 180));
    const tailRefs = findReferencedTxIdsInText(questionTail, transactions, orderedTxIds);
    if (tailRefs.length === 1) {
      return {
        status: "SINGLE_TARGET",
        requestedTxIds: tailRefs,
        basisExcerpt: questionTail.slice(0, 140),
      };
    }
    // Check if the user's latest turn introduced funding percentages for multiple sales without asking about both
    const turnHasMultipleFundingFacts = extractAllPercentageMentions(norm).length >= 2;
    if (turnHasMultipleFundingFacts) {
      return {
        status: "AMBIGUOUS_TARGET",
        requestedTxIds: [],
        basisExcerpt: norm.slice(0, 140),
      };
    }
    return {
      status: "MULTI_TARGET_EXPLICIT",
      requestedTxIds: explicitInTurn,
      basisExcerpt: norm.slice(0, 140),
    };
  }

  // 4. Multiple transactions exist, and the current user question specifies NONE of them
  return {
    status: "AMBIGUOUS_TARGET",
    requestedTxIds: [],
    basisExcerpt: norm.slice(0, 140),
  };
}

export function extractActiveFundingShareLedger(
  factLedger: StructuredCaseFactLedger
): ActiveFundingShareLedger {
  const transactions: Record<string, TransactionFundingState> = {};
  const orderedTxIds: string[] = [];
  const entityCandidatesByTx = new Map<string, Set<string>>();
  const separateCounterRef = { count: 1 };

  const sortedTurns = [...(factLedger.user_turns || [])].sort(
    (a, b) => a.turn_number - b.turn_number
  );

  for (const turn of sortedTurns) {
    const segments = segmentTurnByTransaction(turn.raw_text || "", orderedTxIds, separateCounterRef);

    for (const seg of segments) {
      const segNorm = seg.text;
      const pctMentions = extractAllPercentageMentions(segNorm);

      // Parse positive role-bound funding shares with polarity (affirmed vs negated/superseded)
      const existingTxForSeg = transactions[seg.txId];
      const parsedShares: ParsedRoleShare[] = [];

      for (let i = 0; i < pctMentions.length; i++) {
        const pm = pctMentions[i];
        if (pm.value <= 0 || pm.value >= 100) continue;
        const ctx = getLocalClauseBounds(segNorm, pm.start, pm.end);

        // Structural non-funding rate exclusion (tax rates, interest, discounts, fees)
        if (isNonFundingTaxOrFeeRate(ctx.immediateLeft, ctx.immediateRight)) {
          continue;
        }

        // Tightly bound polarity window strictly between adjacent percentage mentions
        // so negation on `75%` never leaks onto `70%` and vice versa!
        const prevEnd = i > 0 ? pctMentions[i - 1].end : 0;
        const nextStart = i + 1 < pctMentions.length ? pctMentions[i + 1].start : segNorm.length;
        const microLeft = trimToSentenceBoundaryLeft(
          segNorm.slice(Math.max(prevEnd, pm.start - 64), pm.start)
        );
        const microRight = trimToSentenceBoundaryRight(
          segNorm.slice(pm.end, Math.min(nextStart, pm.end + 64))
        );

        const isAffirmedLeft = AFFIRMED_CORRECTION_LEFT_RE.test(microLeft);
        const isNegatedLeft = SUPERSEDED_OR_NEGATED_LEFT_RE.test(microLeft);
        const isNegatedRight = SUPERSEDED_OR_NEGATED_RIGHT_RE.test(microRight);
        const isNegatedOrSuperseded = isNegatedLeft || (!isAffirmedLeft && isNegatedRight);

        // Positive role binding required — arbitrary numbers never enter as funding shares!
        // On an explicit same-transaction correction turn (e.g. "75% was wrong; correct is 70%" or
        // "ข้อมูลก่อนหน้าที่ระบุร้อยละ 75 ไม่ถูกต้อง ที่ถูกต้องคือร้อยละ 70"), inherit the existing
        // transaction's active funding role ONLY when this mention carries explicit correction/negation
        // polarity (never for arbitrary unrelated percentages!).
        let role = findClosestRoleCue(ctx.clauseLeft, ctx.clauseRight, pm.value);
        if (role !== "foreign_funding" && role !== "domestic_funding") {
          const isExplicitCorrectionMention = isAffirmedLeft || isNegatedOrSuperseded;
          if (isExplicitCorrectionMention && existingTxForSeg) {
            if (
              existingTxForSeg.active_foreign &&
              Math.abs(existingTxForSeg.active_foreign.percentage - pm.value) < 0.001
            ) {
              role = "foreign_funding";
            } else if (
              existingTxForSeg.active_domestic &&
              existingTxForSeg.active_domestic.origin === "explicit_fact" &&
              Math.abs(existingTxForSeg.active_domestic.percentage - pm.value) < 0.001
            ) {
              role = "domestic_funding";
            } else if (
              existingTxForSeg.active_foreign &&
              (!existingTxForSeg.active_domestic ||
                existingTxForSeg.active_domestic.origin === "derived_remainder")
            ) {
              role = "foreign_funding";
            }
          }
        }
        if (role !== "foreign_funding" && role !== "domestic_funding") {
          continue;
        }

        parsedShares.push({
          role,
          pct: pm.value,
          start: pm.start,
          end: pm.end,
          excerpt: ctx.excerpt,
          isNegatedOrSuperseded,
          isExplicitlyAffirmed: isAffirmedLeft && !isNegatedOrSuperseded,
        });
      }

      // Check whether this segment explicitly establishes domestic coverage of remainder
      let domesticBalanceExcerpt: string | null = null;
      for (const pat of DOMESTIC_COVERS_BALANCE_PATTERNS) {
        const bm = pat.exec(segNorm);
        if (bm) {
          const bStart = Math.max(0, (bm.index ?? 0) - 30);
          const bEnd = Math.min(segNorm.length, (bm.index ?? 0) + bm[0].length + 40);
          domesticBalanceExcerpt = segNorm.slice(bStart, bEnd).trim();
          break;
        }
      }
      const explicitUnclearRemainder = UNCLEAR_REMAINDER_PATTERNS.some((p) => p.test(segNorm));

      if (parsedShares.length === 0 && !domesticBalanceExcerpt && !explicitUnclearRemainder) {
        continue;
      }

      const tx = getOrCreateTxState(transactions, orderedTxIds, seg.txId, seg.txLabel, seg.aliases);
      const entSet = entityCandidatesByTx.get(tx.tx_id) || new Set<string>();
      for (const ent of seg.entityCandidates) entSet.add(ent);
      entityCandidatesByTx.set(tx.tx_id, entSet);

      if (explicitUnclearRemainder) {
        tx.domestic_covers_balance = false;
        tx.remainder_basis_turn = null;
        tx.remainder_basis_excerpt = null;
      } else if (domesticBalanceExcerpt) {
        tx.domestic_covers_balance = true;
        tx.remainder_basis_turn = turn.turn_number;
        tx.remainder_basis_excerpt = domesticBalanceExcerpt;
      }

      const foreignResolved = resolveRoleUpdatesInTurn(
        parsedShares.filter((s) => s.role === "foreign_funding"),
        segNorm
      );
      const domesticResolved = resolveRoleUpdatesInTurn(
        parsedShares.filter((s) => s.role === "domestic_funding"),
        segNorm
      );

      for (const sr of foreignResolved.superseded) {
        if (!tx.superseded_foreign.some((x) => Math.abs(x.percentage - sr.pct) < 0.001)) {
          tx.superseded_foreign.push({
            percentage: sr.pct,
            source_turn: tx.active_foreign?.source_turn ?? turn.turn_number,
            superseded_in_turn: turn.turn_number,
          });
        }
      }
      for (const sr of domesticResolved.superseded) {
        if (!tx.superseded_domestic.some((x) => Math.abs(x.percentage - sr.pct) < 0.001)) {
          tx.superseded_domestic.push({
            percentage: sr.pct,
            source_turn: tx.active_domestic?.source_turn ?? turn.turn_number,
            superseded_in_turn: turn.turn_number,
          });
        }
      }

      // Ambiguous correction (e.g. "70% หรือ 75%") -> clear active shares and mark AMBIGUOUS_CORRECTION
      if (foreignResolved.ambiguous || domesticResolved.ambiguous) {
        if (tx.active_foreign) {
          tx.superseded_foreign.push({
            percentage: tx.active_foreign.percentage,
            source_turn: tx.active_foreign.source_turn,
            superseded_in_turn: turn.turn_number,
          });
          if (tx.domestic_covers_balance) {
            const oldDerived = roundPct(100 - tx.active_foreign.percentage);
            if (oldDerived > 0 && oldDerived < 100) {
              tx.superseded_domestic.push({
                percentage: oldDerived,
                source_turn: tx.active_foreign.source_turn,
                superseded_in_turn: turn.turn_number,
              });
            }
          }
        }
        if (tx.active_domestic) {
          tx.superseded_domestic.push({
            percentage: tx.active_domestic.percentage,
            source_turn: tx.active_domestic.source_turn,
            superseded_in_turn: turn.turn_number,
          });
        }
        tx.active_foreign = null;
        tx.active_domestic = null;
        tx.split_status = "AMBIGUOUS_CORRECTION";
        continue;
      }

      if (foreignResolved.selected) {
        const latestForeign = foreignResolved.selected;
        if (tx.split_status === "AMBIGUOUS_CORRECTION") {
          tx.split_status = "NO_FUNDING_SHARE";
        }
        if (
          tx.active_foreign &&
          Math.abs(tx.active_foreign.percentage - latestForeign.pct) >= 0.001
        ) {
          if (
            !tx.superseded_foreign.some(
              (x) => Math.abs(x.percentage - tx.active_foreign!.percentage) < 0.001
            )
          ) {
            tx.superseded_foreign.push({
              percentage: tx.active_foreign.percentage,
              source_turn: tx.active_foreign.source_turn,
              superseded_in_turn: turn.turn_number,
            });
          }
          // Prior domestic share (whether derived or previously bound to the old foreign share) is now stale
          // unless this exact turn also provides a new explicit domestic share!
          if (tx.active_domestic && !domesticResolved.selected) {
            if (
              !tx.superseded_domestic.some(
                (x) => Math.abs(x.percentage - tx.active_domestic!.percentage) < 0.001
              )
            ) {
              tx.superseded_domestic.push({
                percentage: tx.active_domestic.percentage,
                source_turn: tx.active_domestic.source_turn,
                superseded_in_turn: turn.turn_number,
              });
            }
            tx.active_domestic = null;
          } else if (tx.domestic_covers_balance && !domesticResolved.selected) {
            const oldDerived = roundPct(100 - tx.active_foreign.percentage);
            if (
              oldDerived > 0 &&
              oldDerived < 100 &&
              !tx.superseded_domestic.some((x) => Math.abs(x.percentage - oldDerived) < 0.001)
            ) {
              tx.superseded_domestic.push({
                percentage: oldDerived,
                source_turn: tx.active_foreign.source_turn,
                superseded_in_turn: turn.turn_number,
              });
            }
          }
        }
        tx.active_foreign = {
          tx_id: tx.tx_id,
          tx_label: tx.tx_label,
          funding_role: "foreign_funding",
          percentage: latestForeign.pct,
          origin: "explicit_fact",
          source_turn: turn.turn_number,
          source_fact_excerpt: latestForeign.excerpt,
          remainder_basis_turn: null,
          remainder_basis_excerpt: null,
          derivation_formula: null,
          superseded_percentages: tx.superseded_foreign.map((s) => s.percentage),
        };
      }

      if (domesticResolved.selected) {
        const latestDomestic = domesticResolved.selected;
        if (tx.split_status === "AMBIGUOUS_CORRECTION") {
          tx.split_status = "NO_FUNDING_SHARE";
        }
        if (
          tx.active_domestic &&
          Math.abs(tx.active_domestic.percentage - latestDomestic.pct) >= 0.001
        ) {
          if (
            !tx.superseded_domestic.some(
              (x) => Math.abs(x.percentage - tx.active_domestic!.percentage) < 0.001
            )
          ) {
            tx.superseded_domestic.push({
              percentage: tx.active_domestic.percentage,
              source_turn: tx.active_domestic.source_turn,
              superseded_in_turn: turn.turn_number,
            });
          }
        }
        tx.active_domestic = {
          tx_id: tx.tx_id,
          tx_label: tx.tx_label,
          funding_role: "domestic_funding",
          percentage: latestDomestic.pct,
          origin: "explicit_fact",
          source_turn: turn.turn_number,
          source_fact_excerpt: latestDomestic.excerpt,
          remainder_basis_turn: null,
          remainder_basis_excerpt: null,
          derivation_formula: null,
          superseded_percentages: tx.superseded_domestic.map((s) => s.percentage),
        };
      }
    }
  }

  // Attach ONLY entity aliases that are unique to a single transaction (so shared entities never alias ambiguously)
  const entityOwnerCount = new Map<string, number>();
  for (const entSet of entityCandidatesByTx.values()) {
    for (const ent of entSet) {
      entityOwnerCount.set(ent, (entityOwnerCount.get(ent) || 0) + 1);
    }
  }
  for (const [txId, entSet] of entityCandidatesByTx.entries()) {
    const tx = transactions[txId];
    if (!tx) continue;
    for (const ent of entSet) {
      if (entityOwnerCount.get(ent) === 1 && !tx.aliases.includes(ent)) {
        tx.aliases.push(ent);
      }
    }
  }

  // Finalize derivations and split status per transaction
  const supersededSet = new Set<number>();
  const activeEvidence: FundingShareVerificationEvidence[] = [];
  const clarifications: string[] = [];

  for (const txId of orderedTxIds) {
    const tx = transactions[txId];
    for (const s of tx.superseded_foreign) supersededSet.add(s.percentage);
    for (const s of tx.superseded_domestic) supersededSet.add(s.percentage);

    if (tx.split_status === "AMBIGUOUS_CORRECTION") {
      clarifications.push(
        `คำแก้ไขสัดส่วนแหล่งเงินทุนของ ${tx.tx_label} ยังไม่ชัดเจนเนื่องจากมีการระบุตัวเลขสัดส่วนมากกว่าหนึ่งค่า กรุณายืนยันสัดส่วนเงินกู้ต่างประเทศที่ถูกต้องเพียงค่าเดียวก่อนสรุปสัดส่วนส่วนที่เหลือ`
      );
      continue;
    }

    if (tx.active_foreign && tx.active_domestic) {
      const sum = roundPct(tx.active_foreign.percentage + tx.active_domestic.percentage);
      if (Math.abs(sum - 100) <= 0.01) {
        tx.split_status = "COMPLETE_WHOLE";
      } else {
        tx.split_status = "INCONSISTENT_SUM";
        clarifications.push(
          `สัดส่วนแหล่งเงินทุนของ ${tx.tx_label} (เงินกู้ต่างประเทศร้อยละ ${tx.active_foreign.percentage} และงบประมาณในประเทศร้อยละ ${tx.active_domestic.percentage}) รวมกันไม่เท่ากับร้อยละ 100 กรุณายืนยันสัดส่วนที่ถูกต้องและแหล่งเงินของส่วนที่เหลือ`
        );
      }
    } else if (tx.active_foreign && !tx.active_domestic) {
      if (tx.domestic_covers_balance) {
        const derivedDomestic = roundPct(100 - tx.active_foreign.percentage);
        if (derivedDomestic > 0 && derivedDomestic < 100) {
          tx.active_domestic = {
            tx_id: tx.tx_id,
            tx_label: tx.tx_label,
            funding_role: "domestic_funding",
            percentage: derivedDomestic,
            origin: "derived_remainder",
            source_turn: tx.active_foreign.source_turn,
            source_fact_excerpt: tx.active_foreign.source_fact_excerpt,
            remainder_basis_turn: tx.remainder_basis_turn,
            remainder_basis_excerpt: tx.remainder_basis_excerpt,
            derivation_formula: `100 - ${tx.active_foreign.percentage} = ${derivedDomestic} (same-transaction remainder covered by domestic funding for ${tx.tx_label})`,
            superseded_percentages: tx.superseded_domestic.map((s) => s.percentage),
          };
          tx.split_status = "COMPLETE_WHOLE";
        }
      } else {
        tx.split_status = "REMAINDER_SOURCE_UNSPECIFIED";
        clarifications.push(
          `ข้อเท็จจริงระบุเฉพาะสัดส่วนเงินกู้ต่างประเทศของ ${tx.tx_label} (ร้อยละ ${tx.active_foreign.percentage}) แต่ยังไม่ได้ยืนยันว่าส่วนที่เหลือทั้งหมดชำระจากงบประมาณแผ่นดินหรือแหล่งเงินใด กรุณายืนยันแหล่งเงินและสัดส่วนของส่วนที่เหลือก่อนสรุปสัดส่วนส่วนที่ไม่เข้าเกณฑ์อัตราร้อยละ 0`
        );
      }
    } else if (!tx.active_foreign && tx.active_domestic) {
      tx.split_status = "REMAINDER_SOURCE_UNSPECIFIED";
    } else {
      tx.split_status = "NO_FUNDING_SHARE";
    }

    if (tx.active_foreign) {
      tx.active_foreign.superseded_percentages = tx.superseded_foreign.map((s) => s.percentage);
      activeEvidence.push(tx.active_foreign);
    }
    if (tx.active_domestic) {
      tx.active_domestic.superseded_percentages = tx.superseded_domestic.map((s) => s.percentage);
      activeEvidence.push(tx.active_domestic);
    }
  }

  // Resolve the user's requested target transaction(s) from the latest user turn BEFORE checking any claims!
  const latestTurnRaw = sortedTurns.length > 0 ? sortedTurns[sortedTurns.length - 1].raw_text || "" : "";
  const reqScope = resolveUserRequestedTransactionScope(latestTurnRaw, transactions, orderedTxIds);
  if (reqScope.status === "AMBIGUOUS_TARGET") {
    const txListLabels = orderedTxIds.map((id) => transactions[id].tx_label).join(" หรือ ");
    clarifications.push(
      `ในบทสนทนามีการขาย/ธุรกรรมมากกว่าหนึ่งรายการ (${txListLabels}) แต่คำถามไม่ได้ระบุว่าต้องการวิเคราะห์รายการใด กรุณาระบุให้ชัดเจนว่าต้องการคำตอบสำหรับรายการใดหรือต้องการให้แยกวิเคราะห์ทั้งสองรายการ`
    );
  }

  // Remove any percentage from supersededSet that is CURRENTLY active on the same/any tx
  const activeValueSet = new Set<number>(activeEvidence.map((e) => e.percentage));
  const strictlySuperseded = Array.from(supersededSet).filter((v) => !activeValueSet.has(v));

  const hasContext =
    orderedTxIds.length > 0 &&
    (activeEvidence.length > 0 ||
      orderedTxIds.some(
        (id) =>
          transactions[id].split_status === "AMBIGUOUS_CORRECTION" ||
          transactions[id].split_status === "REMAINDER_SOURCE_UNSPECIFIED"
      ));

  return {
    transactions,
    ordered_tx_ids: orderedTxIds,
    requested_tx_ids: reqScope.requestedTxIds,
    request_scope_status: reqScope.status,
    request_scope_basis_excerpt: reqScope.basisExcerpt,
    has_any_funding_share_context: hasContext,
    superseded_percentages: strictlySuperseded,
    active_funding_evidence: activeEvidence,
    clarification_questions_th: clarifications,
  };
}

function resolveClaimTargetTransaction(
  claimBlobNorm: string,
  ledger: ActiveFundingShareLedger
): {
  tx: TransactionFundingState | null;
  rejectionCode?: "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE" | "CROSS_TRANSACTION_FUNDING_SHARE";
  rejectionReasonTh?: string;
  clarificationQuestionTh?: string | null;
} {
  if (ledger.ordered_tx_ids.length === 0) {
    return { tx: null };
  }

  // Explicitly mentioned transaction(s) in the claim text ONLY (header or unique entity alias — NEVER numeric matching!)
  const claimExplicitTxIds = findReferencedTxIdsInText(
    claimBlobNorm,
    ledger.transactions,
    ledger.ordered_tx_ids
  );

  // Rule 1: If the user's request is AMBIGUOUS across multiple transactions, withhold ANY funding-share split
  //         and ask which sale/transaction is in scope!
  if (ledger.request_scope_status === "AMBIGUOUS_TARGET") {
    const clarify =
      ledger.clarification_questions_th.find((q) => q.includes("รายการใด")) ||
      "ในบทสนทนามีธุรกรรมมากกว่าหนึ่งรายการและคำถามไม่ได้ระบุว่ารายการใด กรุณาระบุรายการที่ต้องการให้ชัดเจนก่อนสรุปสัดส่วนแหล่งเงินทุน";
    return {
      tx: null,
      rejectionCode: "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE",
      rejectionReasonTh:
        "ระงับการรับรองตัวเลขสัดส่วนแหล่งเงินทุน เนื่องจากมีหลายธุรกรรมในบทสนทนาแต่คำถามไม่ได้ระบุว่าหมายถึงธุรกรรมใด",
      clarificationQuestionTh: clarify,
    };
  }

  // Rule 2: Exactly ONE transaction is in scope for the user's request (`SINGLE_TARGET`):
  //         - An unlabeled claim inherits that single requested transaction ONLY.
  //         - A claim labeled for a DIFFERENT transaction is rejected as CROSS_TRANSACTION_FUNDING_SHARE.
  //         - NEVER choose a transaction by finding a numeric match!
  if (ledger.request_scope_status === "SINGLE_TARGET" && ledger.requested_tx_ids.length === 1) {
    const reqId = ledger.requested_tx_ids[0];
    const reqTx = ledger.transactions[reqId];
    if (claimExplicitTxIds.length === 0) {
      return { tx: reqTx };
    }
    if (claimExplicitTxIds.length === 1) {
      if (claimExplicitTxIds[0] === reqId) {
        return { tx: reqTx };
      }
      const wrongTx = ledger.transactions[claimExplicitTxIds[0]];
      return {
        tx: null,
        rejectionCode: "CROSS_TRANSACTION_FUNDING_SHARE",
        rejectionReasonTh: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากคำถามระบุขอบเขตเป็น ${reqTx.tx_label} แต่ข้อกล่าวอ้างอ้างถึง ${wrongTx.tx_label}`,
      };
    }
    return {
      tx: null,
      rejectionCode: "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE",
      rejectionReasonTh:
        "ระงับการรับรองข้อกล่าวอ้าง เนื่องจากข้อกล่าวอ้างรวมอ้างถึงหลายธุรกรรมไว้ในประเด็นเดียวกัน",
    };
  }

  // Rule 3: User expressly requested BOTH / MULTIPLE transactions (`MULTI_TARGET_EXPLICIT`):
  //         Each claim MUST be explicitly labeled for exactly ONE requested transaction.
  if (ledger.request_scope_status === "MULTI_TARGET_EXPLICIT") {
    if (claimExplicitTxIds.length === 1 && ledger.requested_tx_ids.includes(claimExplicitTxIds[0])) {
      return { tx: ledger.transactions[claimExplicitTxIds[0]] };
    }
    return {
      tx: null,
      rejectionCode: "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE",
      rejectionReasonTh:
        "ระงับการรับรองข้อกล่าวอ้าง เนื่องจากคำถามขอให้วิเคราะห์หลายรายการแยกกัน แต่ข้อกล่าวอ้างไม่ได้ระบุชื่อรายการอย่างชัดเจนหรือรวมหลายรายการในประเด็นเดียว",
    };
  }

  return { tx: null };
}

export function verifyClaimFundingShares(params: {
  issueTitleTh: string;
  partyOrScopeTh: string;
  conclusionTh: string;
  applicationExplanationTh: string;
  materialFactsReliedOn?: string[];
  fundingLedger: ActiveFundingShareLedger;
}): ClaimFundingShareCheckResult {
  const { fundingLedger } = params;
  const fullClaimText = [
    params.issueTitleTh,
    params.partyOrScopeTh,
    params.conclusionTh,
    params.applicationExplanationTh,
  ]
    .filter(Boolean)
    .join(" ");
  const normClaim = thaiDigitsToArabic(fullClaimText);
  const mentions = extractAllPercentageMentions(normClaim);
  const seenTokens = mentions.map((m) => m.raw);

  // If neither the claim nor the ledger involves funding shares, not applicable
  const claimHasFundingDomain = FUNDING_SHARE_DOMAIN_CUE_RE.test(normClaim);
  if (!fundingLedger.has_any_funding_share_context && !claimHasFundingDomain) {
    return {
      ok: true,
      applicable: false,
      target_tx_id: null,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
    };
  }

  // Extract funding-share assertions from this claim
  const claimAssertions: Array<{
    role: FundingShareRole;
    pct: number;
    raw: string;
  }> = [];

  for (const pm of mentions) {
    const ctx = getLocalClauseBounds(normClaim, pm.start, pm.end);

    // Skip explicit tax/statutory rate mentions (e.g., "อัตราร้อยละ 0", "7% VAT", "อัตราร้อยละ 7")
    if (isNonFundingTaxOrFeeRate(ctx.immediateLeft, ctx.immediateRight)) {
      continue;
    }

    const role = findClosestRoleCue(ctx.clauseLeft, ctx.clauseRight, pm.value);
    if (!role) {
      continue;
    }

    claimAssertions.push({
      role,
      pct: pm.value,
      raw: pm.raw,
    });
  }

  if (claimAssertions.length === 0) {
    return {
      ok: true,
      applicable: false,
      target_tx_id: null,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
    };
  }

  const resolvedTarget = resolveClaimTargetTransaction(normClaim, fundingLedger);
  const targetTx = resolvedTarget.tx;

  if (!targetTx) {
    return {
      ok: false,
      applicable: true,
      target_tx_id: null,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
      rejection_code: resolvedTarget.rejectionCode || "UNGROUNDED_FUNDING_SHARE_ASSERTION",
      rejected_token: claimAssertions[0]?.raw || null,
      rejected_percentage: claimAssertions[0]?.pct ?? null,
      rejection_reason_th:
        resolvedTarget.rejectionReasonTh ||
        `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากไม่พบข้อเท็จจริงสัดส่วนแหล่งเงินทุนที่รองรับตัวเลข (${claimAssertions[0]?.raw || ""})`,
      clarification_question_th: resolvedTarget.clarificationQuestionTh ?? null,
    };
  }

  // Withhold split and ask for clarification if the transaction's correction itself was ambiguous
  if (targetTx.split_status === "AMBIGUOUS_CORRECTION") {
    return {
      ok: false,
      applicable: true,
      target_tx_id: targetTx.tx_id,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
      rejection_code: "UNCLEAR_FUNDING_SPLIT_REMAINDER",
      rejected_token: claimAssertions[0]?.raw || null,
      rejected_percentage: claimAssertions[0]?.pct ?? null,
      rejection_reason_th: `ระงับการรับรองตัวเลขสัดส่วน (${claimAssertions[0]?.raw || ""}) เนื่องจากคำแก้ไขสัดส่วนแหล่งเงินทุนของ ${targetTx.tx_label} ยังไม่ชัดเจน กรุณายืนยันสัดส่วนที่ถูกต้องก่อนเผยแพร่`,
      clarification_question_th:
        fundingLedger.clarification_questions_th[0] ||
        `กรุณายืนยันสัดส่วนเงินกู้ต่างประเทศที่ถูกต้องเพียงค่าเดียวของ ${targetTx.tx_label} ก่อนสรุปสัดส่วน`,
    };
  }

  const otherTxs = fundingLedger.ordered_tx_ids
    .filter((id) => id !== targetTx.tx_id)
    .map((id) => fundingLedger.transactions[id]);

  const isFromOtherTx = (pct: number): TransactionFundingState | undefined =>
    otherTxs.find(
      (otx) =>
        (otx.active_foreign && Math.abs(otx.active_foreign.percentage - pct) < 0.001) ||
        (otx.active_domestic && Math.abs(otx.active_domestic.percentage - pct) < 0.001)
    );

  const matchedEvidenceMap = new Map<string, FundingShareVerificationEvidence>();
  const allowedTokens = new Set<string>();

  for (const a of claimAssertions) {
    if (a.role === "total_whole") {
      if (Math.abs(a.pct - 100) < 0.001 && targetTx.split_status === "COMPLETE_WHOLE") {
        allowedTokens.add("100");
        matchedEvidenceMap.set(`${targetTx.tx_id}:total_whole:100`, {
          tx_id: targetTx.tx_id,
          tx_label: targetTx.tx_label,
          funding_role: "total_whole",
          percentage: 100,
          origin: "whole_100",
          source_turn: targetTx.active_foreign?.source_turn ?? targetTx.active_domestic?.source_turn ?? 1,
          source_fact_excerpt: targetTx.active_foreign?.source_fact_excerpt ?? "",
          remainder_basis_turn: targetTx.remainder_basis_turn,
          remainder_basis_excerpt: targetTx.remainder_basis_excerpt,
          derivation_formula: `${targetTx.active_foreign?.percentage ?? 0} + ${targetTx.active_domestic?.percentage ?? 0} = 100`,
          superseded_percentages: [],
        });
        continue;
      }
      return {
        ok: false,
        applicable: true,
        target_tx_id: targetTx.tx_id,
        seen_percentage_tokens: seenTokens,
        matched_evidence: [],
        allowed_numeric_tokens: [],
        rejection_code:
          targetTx.split_status === "REMAINDER_SOURCE_UNSPECIFIED"
            ? "UNCLEAR_FUNDING_SPLIT_REMAINDER"
            : "UNGROUNDED_FUNDING_SHARE_ASSERTION",
        rejected_token: a.raw,
        rejected_percentage: a.pct,
        rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากตัวเลขสัดส่วนรวม (${a.raw}) ไม่สอดคล้องกับโครงสร้างแหล่งเงินทุนที่ยืนยันแล้วของ ${targetTx.tx_label}`,
      };
    }

    if (a.role === "foreign_funding") {
      if (
        targetTx.active_foreign &&
        Math.abs(targetTx.active_foreign.percentage - a.pct) < 0.001
      ) {
        allowedTokens.add(String(targetTx.active_foreign.percentage));
        matchedEvidenceMap.set(
          `${targetTx.tx_id}:foreign_funding:${targetTx.active_foreign.percentage}`,
          targetTx.active_foreign
        );
        continue;
      }
      if (targetTx.superseded_foreign.some((s) => Math.abs(s.percentage - a.pct) < 0.001)) {
        return {
          ok: false,
          applicable: true,
          target_tx_id: targetTx.tx_id,
          seen_percentage_tokens: seenTokens,
          matched_evidence: [],
          allowed_numeric_tokens: [],
          rejection_code: "SUPERSEDED_FUNDING_SHARE",
          rejected_token: a.raw,
          rejected_percentage: a.pct,
          rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วนเงินกู้ต่างประเทศ (${a.raw}) เป็นค่าเดิมที่ถูกแก้ไขแทนที่แล้วในเทิร์นล่าสุดของ ${targetTx.tx_label}`,
        };
      }
      const otherTx = isFromOtherTx(a.pct);
      if (otherTx) {
        return {
          ok: false,
          applicable: true,
          target_tx_id: targetTx.tx_id,
          seen_percentage_tokens: seenTokens,
          matched_evidence: [],
          allowed_numeric_tokens: [],
          rejection_code: "CROSS_TRANSACTION_FUNDING_SHARE",
          rejected_token: a.raw,
          rejected_percentage: a.pct,
          rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วน (${a.raw}) เป็นข้อเท็จจริงของธุรกรรมอื่น (${otherTx.tx_label}) ไม่สามารถนำมาอ้างใช้กับ ${targetTx.tx_label} ได้`,
        };
      }
      return {
        ok: false,
        applicable: true,
        target_tx_id: targetTx.tx_id,
        seen_percentage_tokens: seenTokens,
        matched_evidence: [],
        allowed_numeric_tokens: [],
        rejection_code: "UNGROUNDED_FUNDING_SHARE_ASSERTION",
        rejected_token: a.raw,
        rejected_percentage: a.pct,
        rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วนเงินกู้ต่างประเทศ (${a.raw}) ไม่ตรงกับข้อเท็จจริงปัจจุบันของ ${targetTx.tx_label}`,
      };
    }

    // a.role === "domestic_funding"
    if (targetTx.split_status === "REMAINDER_SOURCE_UNSPECIFIED") {
      return {
        ok: false,
        applicable: true,
        target_tx_id: targetTx.tx_id,
        seen_percentage_tokens: seenTokens,
        matched_evidence: [],
        allowed_numeric_tokens: [],
        rejection_code: "UNCLEAR_FUNDING_SPLIT_REMAINDER",
        rejected_token: a.raw,
        rejected_percentage: a.pct,
        rejection_reason_th: `ระงับการรับรองตัวเลขสัดส่วนส่วนที่เหลือ (${a.raw}) เนื่องจากข้อเท็จจริงของ ${targetTx.tx_label} ยังไม่ยืนยันชัดเจนว่าส่วนที่เหลือทั้งหมดชำระจากงบประมาณในประเทศ`,
        clarification_question_th:
          fundingLedger.clarification_questions_th[0] ||
          `กรุณายืนยันว่าส่วนที่เหลือของ ${targetTx.tx_label} ชำระจากงบประมาณแผ่นดินหรือแหล่งเงินใดทั้งหมดก่อนสรุปสัดส่วน`,
      };
    }

    if (
      targetTx.active_domestic &&
      Math.abs(targetTx.active_domestic.percentage - a.pct) < 0.001
    ) {
      allowedTokens.add(String(targetTx.active_domestic.percentage));
      if (targetTx.split_status === "COMPLETE_WHOLE") {
        allowedTokens.add("100");
      }
      matchedEvidenceMap.set(
        `${targetTx.tx_id}:domestic_funding:${targetTx.active_domestic.percentage}`,
        targetTx.active_domestic
      );
      continue;
    }

    if (targetTx.superseded_domestic.some((s) => Math.abs(s.percentage - a.pct) < 0.001)) {
      return {
        ok: false,
        applicable: true,
        target_tx_id: targetTx.tx_id,
        seen_percentage_tokens: seenTokens,
        matched_evidence: [],
        allowed_numeric_tokens: [],
        rejection_code: "SUPERSEDED_FUNDING_SHARE",
        rejected_token: a.raw,
        rejected_percentage: a.pct,
        rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วนส่วนที่เหลือ/งบประมาณในประเทศ (${a.raw}) เป็นค่าเดิมที่ถูกแทนที่หลังแก้ไขสัดส่วนของ ${targetTx.tx_label} แล้ว`,
      };
    }

    const otherTx = isFromOtherTx(a.pct);
    if (otherTx) {
      return {
        ok: false,
        applicable: true,
        target_tx_id: targetTx.tx_id,
        seen_percentage_tokens: seenTokens,
        matched_evidence: [],
        allowed_numeric_tokens: [],
        rejection_code: "CROSS_TRANSACTION_FUNDING_SHARE",
        rejected_token: a.raw,
        rejected_percentage: a.pct,
        rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วนส่วนที่เหลือ (${a.raw}) เป็นของธุรกรรมอื่น (${otherTx.tx_label}) ไม่สามารถนำมาใช้กับ ${targetTx.tx_label} ได้`,
      };
    }

    return {
      ok: false,
      applicable: true,
      target_tx_id: targetTx.tx_id,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
      rejection_code: "UNGROUNDED_FUNDING_SHARE_ASSERTION",
      rejected_token: a.raw,
      rejected_percentage: a.pct,
      rejection_reason_th: `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากสัดส่วนส่วนที่เหลือ/งบประมาณในประเทศ (${a.raw}) ไม่ตรงกับสัดส่วนที่ยืนยันได้จากข้อเท็จจริงปัจจุบันของ ${targetTx.tx_label}`,
    };
  }

  return {
    ok: true,
    applicable: true,
    target_tx_id: targetTx.tx_id,
    seen_percentage_tokens: seenTokens,
    matched_evidence: Array.from(matchedEvidenceMap.values()),
    allowed_numeric_tokens: Array.from(allowedTokens),
  };
}
