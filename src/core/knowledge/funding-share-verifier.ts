/**
 * REG24 — Principled Transaction-Scoped Funding-Share Verification Engine
 *
 * Replaces ad-hoc conversation-wide complement token generation with structured,
 * role-bound, transaction-scoped funding-share verification:
 *   1. Extracts funding-share facts strictly by positive role binding
 *      (`foreign_funding` vs `domestic_funding`) scoped to each transaction (`tx_id`).
 *      Tax rates, fees, interest, discounts, and unrelated percentages NEVER enter
 *      as funding shares (structural role binding — no phrase blacklisting).
 *   2. Derives a domestic remainder (`100 - foreign_pct`) ONLY when the same
 *      transaction's active facts establish that foreign and domestic funding make
 *      up the same whole AND domestic funding covers the balance. Retains source
 *      turn, source excerpt, remainder-basis excerpt, and derivation formula in
 *      verification evidence.
 *   3. Tracks chronological same-transaction corrections (superseding old shares
 *      for that transaction without altering saved revisions) and strictly isolates
 *      separate transactions so shares never leak across transactions.
 *   4. Normalizes ALL percentage formats identically (`35%`, `35 %`, `35 เปอร์เซ็นต์`,
 *      `35 percent`, `ร้อยละ 35`, Thai digits) through the exact same verification check.
 */

import type { StructuredCaseFactLedger } from "./case-fact-ledger";
import { thaiDigitsToArabic } from "./identity";

export type FundingShareRole = "foreign_funding" | "domestic_funding" | "total_whole";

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
    | "NO_FUNDING_SHARE";
  superseded_foreign: SupersededFundingShareRecord[];
  superseded_domestic: SupersededFundingShareRecord[];
}

export interface ActiveFundingShareLedger {
  transactions: Record<string, TransactionFundingState>;
  ordered_tx_ids: string[];
  has_any_funding_share_context: boolean;
  /** Superseded active/derived funding-share percentages that must NOT satisfy current claims. */
  superseded_percentages: number[];
  /** Active funding-share records across transactions (never pooled blindly across tx_ids!). */
  active_funding_evidence: FundingShareVerificationEvidence[];
  /** Clarification questions when a transaction's remaining funding source is unclear. */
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

const SUPERSEDED_FROM_LEFT_RE =
  /(?:(?:เปลี่ยน|แก้ไข|ปรับ|อัปเดต|ลด|เพิ่ม)[^.;\n]{0,30}จาก(?:เดิม)?|จากเดิม|เดิม(?:คือ|เป็น|อยู่ที่)?|แทน(?:ที่)?(?:เดิม)?|\b(?:instead\s+of|rather\s+than|changed\s+from|updated\s+from|corrected\s+from|replaced|previously|formerly|was)\s*(?:being\s+)?)\s*(?:ร้อยละ\s*)?$/i;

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
  /(?:(?:ธุรกรรม|สัญญา|โครงการ|รายการ|คำสั่งซื้อ)(?:\s*ที่\s*([0-9]+)|\s+([A-Za-zก-ฮ])(?![\u0E00-\u0E7FA-Za-z0-9]))|\b(?:transaction|contract|project|order|deal)\s*(?:#\s*([0-9]+)|([0-9]+)|([A-Za-z])\b))/gi;

const SEPARATE_TX_INTRO_RE =
  /(?:อีกธุรกรรมหนึ่ง|ธุรกรรมอีก(?:แห่ง|ราย|ฉบับ|อัน)หนึ่ง|ธุรกรรมแยกต่างหาก|ธุรกรรมใหม่|อีกสัญญาหนึ่ง|สัญญาแยกต่างหาก|อีกโครงการหนึ่ง|โครงการแยกต่างหาก|\b(?:separate|another|second|different|distinct)\s+(?:transaction|contract|project|order|deal)\b)/i;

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

function isNonFundingTaxOrFeeRate(immediateLeft: string, immediateRight: string): boolean {
  return NON_FUNDING_LEFT_RATE_RE.test(immediateLeft) || NON_FUNDING_RIGHT_RATE_RE.test(immediateRight);
}

function findClosestRoleCue(
  clauseLeft: string,
  clauseRight: string,
  value: number
): FundingShareRole | null {
  // Check whole-value cue strictly for 100%
  if (Math.abs(value - 100) < 0.001) {
    if (TOTAL_WHOLE_CUE_RE.test(clauseLeft.slice(-45)) || TOTAL_WHOLE_CUE_RE.test(clauseRight.slice(0, 45))) {
      return "total_whole";
    }
  }

  // Prefer cues in the same immediate sub-clause (split on conjunctions when both roles appear in one sentence)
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
      const dist = (m.index ?? 0) + 2; // slight tie-break preference for preceding cue
      if (dist < best) best = dist;
    }
    return best;
  };

  let foreignDist = scoreRole(FOREIGN_FUNDING_CUE_RE, subLeft, subRight);
  let domesticDist = scoreRole(DOMESTIC_FUNDING_CUE_RE, subLeft, subRight);

  // If neither matched inside the tight sub-clause, fall back to the full local clause (bounded by 85 chars)
  if (!Number.isFinite(foreignDist) && !Number.isFinite(domesticDist)) {
    const wideLeft = clauseLeft.slice(-85);
    const wideRight = clauseRight.slice(0, 75);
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
      aliases: [txId, rawLabel.toLowerCase(), `ธุรกรรมที่ ${key}`, `สัญญาที่ ${key}`, `โครงการที่ ${key}`, `transaction ${key}`, `contract ${key}`],
    };
  }
  const ch = (letterPart || "a").toLowerCase();
  const txId = `tx_${ch}`;
  return {
    txId,
    txLabel: rawLabel,
    aliases: [txId, rawLabel.toLowerCase(), `ธุรกรรม ${ch}`, `สัญญา ${ch}`, `โครงการ ${ch}`, `transaction ${ch}`, `contract ${ch}`],
  };
}

interface TurnTxSegment {
  txId: string;
  txLabel: string;
  aliases: string[];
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
    // If there is meaningful funding text BEFORE the first explicit header (e.g. a separate transaction introduced mid-turn)
    const firstIdx = headerMatches[0].index ?? 0;
    const prefixText = norm.slice(0, firstIdx).trim();
    if (prefixText.length > 12 && extractAllPercentageMentions(prefixText).length > 0) {
      const defaultId = existingTxIds[0] || "tx_default";
      segments.push({
        txId: defaultId,
        txLabel: defaultId === "tx_default" ? "ธุรกรรมหลัก (Transaction 1)" : defaultId,
        aliases: [defaultId],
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
      // Merge consecutive segments with the same txId in the same turn
      const existingSeg = segments.find((s) => s.txId === canon.txId);
      if (existingSeg) {
        existingSeg.text = `${existingSeg.text} ${segText}`;
      } else {
        segments.push({
          txId: canon.txId,
          txLabel: canon.txLabel,
          aliases: canon.aliases,
          text: segText,
          isExplicitNewOrNamed: true,
        });
      }
    }
    return segments;
  }

  // No explicit numbered/lettered header — check if the turn introduces an unlabeled separate transaction!
  if (SEPARATE_TX_INTRO_RE.test(norm) && existingTxIds.length > 0) {
    separateCounterRef.count += 1;
    const txId = `tx_separate_${separateCounterRef.count}`;
    const introMatch = SEPARATE_TX_INTRO_RE.exec(norm);
    return [
      {
        txId,
        txLabel: introMatch ? introMatch[0] : `Separate Transaction #${separateCounterRef.count}`,
        aliases: [txId, (introMatch ? introMatch[0] : "").toLowerCase()].filter(Boolean),
        text: norm,
        isExplicitNewOrNamed: true,
      },
    ];
  }

  // Otherwise belongs to the single active transaction (or default)
  const fallbackTxId = existingTxIds.length === 1 ? existingTxIds[0] : existingTxIds[0] || "tx_default";
  return [
    {
      txId: fallbackTxId,
      txLabel: fallbackTxId === "tx_default" ? "ธุรกรรมหลัก (Primary Transaction)" : fallbackTxId,
      aliases: [fallbackTxId],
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

export function extractActiveFundingShareLedger(
  factLedger: StructuredCaseFactLedger
): ActiveFundingShareLedger {
  const transactions: Record<string, TransactionFundingState> = {};
  const orderedTxIds: string[] = [];
  const separateCounterRef = { count: 1 };

  const sortedTurns = [...(factLedger.user_turns || [])].sort(
    (a, b) => a.turn_number - b.turn_number
  );

  for (const turn of sortedTurns) {
    const segments = segmentTurnByTransaction(turn.raw_text || "", orderedTxIds, separateCounterRef);

    for (const seg of segments) {
      const segNorm = seg.text;
      const pctMentions = extractAllPercentageMentions(segNorm);

      // Parse positive role-bound funding shares in this segment
      const parsedShares: Array<{
        role: "foreign_funding" | "domestic_funding";
        pct: number;
        excerpt: string;
        isSupersededReference: boolean;
      }> = [];

      for (const pm of pctMentions) {
        if (pm.value <= 0 || pm.value >= 100) continue;
        const ctx = getLocalClauseBounds(segNorm, pm.start, pm.end);

        // Structural non-funding rate exclusion (tax rates, interest, discounts, fees)
        if (isNonFundingTaxOrFeeRate(ctx.immediateLeft, ctx.immediateRight)) {
          continue;
        }

        // Positive role binding required — arbitrary numbers never enter as funding shares!
        const role = findClosestRoleCue(ctx.clauseLeft, ctx.clauseRight, pm.value);
        if (role !== "foreign_funding" && role !== "domestic_funding") {
          continue;
        }

        const isSupersededRef = SUPERSEDED_FROM_LEFT_RE.test(ctx.clauseLeft.slice(-60));
        parsedShares.push({
          role,
          pct: pm.value,
          excerpt: ctx.excerpt,
          isSupersededReference: isSupersededRef,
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

      if (explicitUnclearRemainder) {
        tx.domestic_covers_balance = false;
        tx.remainder_basis_turn = null;
        tx.remainder_basis_excerpt = null;
      } else if (domesticBalanceExcerpt) {
        tx.domestic_covers_balance = true;
        tx.remainder_basis_turn = turn.turn_number;
        tx.remainder_basis_excerpt = domesticBalanceExcerpt;
      }

      // Apply superseded explicit references (e.g. "เปลี่ยนจาก 60% เป็น 65%") first
      const activeForeignUpdates = parsedShares.filter(
        (s) => s.role === "foreign_funding" && !s.isSupersededReference
      );
      const supersededForeignRefs = parsedShares.filter(
        (s) => s.role === "foreign_funding" && s.isSupersededReference
      );
      const activeDomesticUpdates = parsedShares.filter(
        (s) => s.role === "domestic_funding" && !s.isSupersededReference
      );
      const supersededDomesticRefs = parsedShares.filter(
        (s) => s.role === "domestic_funding" && s.isSupersededReference
      );

      for (const sr of supersededForeignRefs) {
        if (!tx.superseded_foreign.some((x) => Math.abs(x.percentage - sr.pct) < 0.001)) {
          tx.superseded_foreign.push({
            percentage: sr.pct,
            source_turn: tx.active_foreign?.source_turn ?? turn.turn_number,
            superseded_in_turn: turn.turn_number,
          });
        }
      }
      for (const sr of supersededDomesticRefs) {
        if (!tx.superseded_domestic.some((x) => Math.abs(x.percentage - sr.pct) < 0.001)) {
          tx.superseded_domestic.push({
            percentage: sr.pct,
            source_turn: tx.active_domestic?.source_turn ?? turn.turn_number,
            superseded_in_turn: turn.turn_number,
          });
        }
      }

      if (activeForeignUpdates.length > 0) {
        const latestForeign = activeForeignUpdates[activeForeignUpdates.length - 1];
        if (
          tx.active_foreign &&
          Math.abs(tx.active_foreign.percentage - latestForeign.pct) >= 0.001
        ) {
          tx.superseded_foreign.push({
            percentage: tx.active_foreign.percentage,
            source_turn: tx.active_foreign.source_turn,
            superseded_in_turn: turn.turn_number,
          });
          // Prior domestic share (whether derived or previously bound to the old foreign share) is now stale
          // unless this exact turn also provides a new explicit domestic share!
          if (tx.active_domestic && activeDomesticUpdates.length === 0) {
            tx.superseded_domestic.push({
              percentage: tx.active_domestic.percentage,
              source_turn: tx.active_domestic.source_turn,
              superseded_in_turn: turn.turn_number,
            });
            tx.active_domestic = null;
          } else if (tx.domestic_covers_balance && activeDomesticUpdates.length === 0) {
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

      if (activeDomesticUpdates.length > 0) {
        const latestDomestic = activeDomesticUpdates[activeDomesticUpdates.length - 1];
        if (
          tx.active_domestic &&
          Math.abs(tx.active_domestic.percentage - latestDomestic.pct) >= 0.001
        ) {
          tx.superseded_domestic.push({
            percentage: tx.active_domestic.percentage,
            source_turn: tx.active_domestic.source_turn,
            superseded_in_turn: turn.turn_number,
          });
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

  // Finalize derivations and split status per transaction
  const supersededSet = new Set<number>();
  const activeEvidence: FundingShareVerificationEvidence[] = [];
  const clarifications: string[] = [];

  for (const txId of orderedTxIds) {
    const tx = transactions[txId];
    for (const s of tx.superseded_foreign) supersededSet.add(s.percentage);
    for (const s of tx.superseded_domestic) supersededSet.add(s.percentage);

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

  // Remove any percentage from supersededSet that is CURRENTLY active on the same/any tx
  // (e.g. if Turn 1 had 60 -> Turn 2 changed to 65 -> Turn 3 reverted to 60)
  const activeValueSet = new Set<number>(activeEvidence.map((e) => e.percentage));
  const strictlySuperseded = Array.from(supersededSet).filter((v) => !activeValueSet.has(v));

  return {
    transactions,
    ordered_tx_ids: orderedTxIds,
    has_any_funding_share_context: orderedTxIds.length > 0 && activeEvidence.length > 0,
    superseded_percentages: strictlySuperseded,
    active_funding_evidence: activeEvidence,
    clarification_questions_th: clarifications,
  };
}

function resolveClaimTargetTransaction(
  claimBlobNorm: string,
  ledger: ActiveFundingShareLedger,
  claimForeignPcts: number[]
): { tx: TransactionFundingState | null; ambiguous: boolean } {
  if (ledger.ordered_tx_ids.length === 0) {
    return { tx: null, ambiguous: false };
  }

  // 1. Check explicit transaction header in the claim text
  EXPLICIT_TX_HEADER_RE.lastIndex = 0;
  const matches: RegExpMatchArray[] = Array.from(claimBlobNorm.matchAll(EXPLICIT_TX_HEADER_RE));
  const matchedTxIds = new Set<string>();
  for (const m of matches) {
    const canon = canonicalizeTxHeaderMatch(m);
    if (ledger.transactions[canon.txId]) {
      matchedTxIds.add(canon.txId);
    } else if (
      (canon.txId === "tx_1" || canon.txId === "tx_a") &&
      ledger.transactions["tx_default"]
    ) {
      matchedTxIds.add("tx_default");
    }
  }
  if (matchedTxIds.size === 1) {
    const onlyId = Array.from(matchedTxIds)[0];
    return { tx: ledger.transactions[onlyId], ambiguous: false };
  }
  if (matchedTxIds.size > 1) {
    return { tx: null, ambiguous: true };
  }

  // 2. Check alias match (e.g. "อีกธุรกรรมหนึ่ง" / "separate transaction")
  const aliasMatches = ledger.ordered_tx_ids.filter((id) => {
    const st = ledger.transactions[id];
    return st.aliases.some(
      (al) => al !== "tx_default" && !al.startsWith("tx_") && al.length >= 4 && claimBlobNorm.toLowerCase().includes(al)
    );
  });
  if (aliasMatches.length === 1) {
    return { tx: ledger.transactions[aliasMatches[0]], ambiguous: false };
  }

  // 3. Single-transaction conversation -> unambiguously binds to that transaction
  if (ledger.ordered_tx_ids.length === 1) {
    return { tx: ledger.transactions[ledger.ordered_tx_ids[0]], ambiguous: false };
  }

  // 4. Multi-transaction conversation without explicit label:
  //    If the claim states an active foreign share that uniquely identifies ONE transaction, bind to it
  //    (so a domestic share borrowed from Transaction B is caught immediately against Transaction A!).
  if (claimForeignPcts.length > 0) {
    const matchingForeignTxs = ledger.ordered_tx_ids.filter((id) => {
      const af = ledger.transactions[id].active_foreign;
      return af !== null && claimForeignPcts.some((fp) => Math.abs(af.percentage - fp) < 0.001);
    });
    if (matchingForeignTxs.length === 1) {
      return { tx: ledger.transactions[matchingForeignTxs[0]], ambiguous: false };
    }
  }

  return { tx: null, ambiguous: true };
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
    isSupersededHistoricalMention: boolean;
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

    const isSupersededHist = SUPERSEDED_FROM_LEFT_RE.test(ctx.clauseLeft.slice(-50));
    claimAssertions.push({
      role,
      pct: pm.value,
      raw: pm.raw,
      isSupersededHistoricalMention: isSupersededHist,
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

  const claimForeignPcts = claimAssertions
    .filter((a) => a.role === "foreign_funding" && !a.isSupersededHistoricalMention)
    .map((a) => a.pct);

  const { tx: targetTx, ambiguous } = resolveClaimTargetTransaction(
    normClaim,
    fundingLedger,
    claimForeignPcts
  );

  if (!targetTx) {
    return {
      ok: false,
      applicable: true,
      target_tx_id: null,
      seen_percentage_tokens: seenTokens,
      matched_evidence: [],
      allowed_numeric_tokens: [],
      rejection_code: ambiguous
        ? "AMBIGUOUS_TRANSACTION_FUNDING_SCOPE"
        : "UNGROUNDED_FUNDING_SHARE_ASSERTION",
      rejected_token: claimAssertions[0]?.raw || null,
      rejected_percentage: claimAssertions[0]?.pct ?? null,
      rejection_reason_th: ambiguous
        ? "ระงับการรับรองข้อกล่าวอ้าง เนื่องจากมีหลายธุรกรรมในบทสนทนาแต่ข้อกล่าวอ้างไม่ระบุขอบเขตธุรกรรมให้ชัดเจนและไม่สามารถผูกสัดส่วนแหล่งเงินทุนกับธุรกรรมเดียวกันได้"
        : `ระงับการรับรองข้อกล่าวอ้าง เนื่องจากไม่พบข้อเท็จจริงสัดส่วนแหล่งเงินทุนที่รองรับตัวเลข (${claimAssertions[0]?.raw || ""})`,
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
