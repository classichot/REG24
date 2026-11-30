/**
 * REG24 Batch 2 — Deterministic Clause-Context, Amendment-Note Linkage & Official Locator Normalizer
 *
 * Resolves the 23 Batch 2 code-level Group 1 findings without mutating frozen Batch 1 canonical
 * corpus files (`data/knowledge-store-b01-rc2-staging/*`) or touching any passage's `exact_text`:
 *
 * 1. Clause Context Separation (17 `ORPHANED_SUBITEM_CHUNK_NO_CHAPEAU` findings + all multi-unit statutes):
 *    - Attaches governing section/clause lead-in (`governing_lead_in`, `parent_clause_lead_in`),
 *      parent provision reference (`parent_provision_ref`), and dependent conditions/exceptions
 *      (`dependent_conditions_or_exceptions`) as SEPARATE structured retrieval context while
 *      keeping verbatim citation spans (`exact_text` / `exact_excerpt`) bit-for-bit untouched.
 *
 * 2. Detached Amendment-Note Linkage & Standalone Suppression (4 `ORPHANED_AMENDMENT_NOTE_CHUNK`
 *    findings + bare note-only chunks):
 *    - Links leading detached parenthetical amendment/repeal notes (`(แก้ไขเพิ่มเติมโดย...)`,
 *      `(ยกเลิกโดย...)`, `(พระราชบัญญัติแก้ไขเพิ่มเติม...)`) onto the exact preceding clause
 *      passage they qualify (`linked_amendment_notes`).
 *    - Flags mixed passages' leading detached notes (`leading_detached_amendment_note`) so
 *      downstream reasoning never misapplies them to following clauses or cites them standalone.
 *    - Suppresses bare amendment-note-only passages (containing no substantive statutory rule body)
 *      from being retrieved or cited as standalone legal rules.
 *
 * 3. Canonical Official Locator Normalization (2 `prov.th.rc.49_ทวิ` anchor findings):
 *    - Normalizes `prov.th.rc.49_ทวิ` locators to the verified official RD DOM anchor
 *      `https://www.rd.go.th/5937.html#mata49_2` (eliminating missing anchor and erroneous
 *      `#mata49bis` rewrite).
 */

import { parseThaiBuddhistDateToIso, thaiDigitsToArabic } from "./identity";
import type { Passage } from "./contracts";
import type { CanonicalPersistedState } from "./store";

export type AmendmentEffectKind = "AMENDED" | "REPEALED" | "ADDED" | "CROSS_REFERENCE";

export interface LinkedAmendmentNote {
  note_text: string;
  source_passage_id: string;
  qualifies_passage_id: string;
  qualifies_clause_label: string | null;
  effect_kind: AmendmentEffectKind;
  amending_instrument_label: string | null;
  effective_date_text: string | null;
  effective_date_iso: string | null;
}

export interface DetachedLeadingNoteContext {
  note_text: string;
  qualifies_previous_passage_id: string | null;
  qualifies_clause_label: string | null;
  effect_kind: AmendmentEffectKind;
  amending_instrument_label: string | null;
  effective_date_text: string | null;
  effective_date_iso: string | null;
  not_standalone_rule: true;
  does_not_qualify_following_clauses: true;
}

export interface ClauseRetrievalContext {
  /** Canonical parent provision / instrument reference (e.g., "ประมวลรัษฎากร มาตรา 78/1 > (2)"). */
  parent_provision_ref: string;
  /** Governing section or instrument lead-in (chapeau), kept strictly separate from verbatim `exact_text`. */
  governing_lead_in: string | null;
  /** Passage IDs from which governing lead-in and/or parent clause lead-in were sourced. */
  governing_lead_in_passage_ids: string[];
  /** Immediate governing numbered/clause lead-in (e.g., `(2) การให้บริการ...` or `ข้อ 2 กำหนดให้...`). */
  parent_clause_lead_in: string | null;
  /** Dependent statutory conditions, provisos, or exceptions governing this sub-item. */
  dependent_conditions_or_exceptions: string[];
  /** Detached amendment/repeal notes from the immediately following passage that qualify a clause in THIS passage. */
  linked_amendment_notes: LinkedAmendmentNote[];
  /** Non-null when THIS passage begins with a detached amendment/repeal note belonging to the preceding passage. */
  leading_detached_amendment_note: DetachedLeadingNoteContext | null;
  /** True when the passage begins at a sub-item `(N)` / `(ก)` without repeating its governing chapeau inside `exact_text`. */
  is_subitem_continuation: boolean;
  /** True when the passage contains ONLY detached amendment/editorial notes and no substantive statutory rule. */
  is_bare_amendment_note_only: boolean;
  /** Guarantees verbatim citation span (`exact_text` / `exact_excerpt`) is preserved bit-for-bit untouched. */
  verbatim_span_preserved: true;
}

/**
 * Validated official RD HTML DOM anchor overrides for multi-section Revenue Code pages where
 * frozen Batch 1 canonical locators omitted the verified `#mata...` fragment.
 * Verified directly against archived official `rd_5937.html` DOM anchors `[mata49, mata49_2]`.
 */
const VERIFIED_OFFICIAL_LOCATOR_ANCHORS: Readonly<
  Record<string, { baseUrl: string; verifiedUrl: string; legacyWrongFragments: readonly string[] }>
> = {
  "prov.th.rc.49_ทวิ": {
    baseUrl: "https://www.rd.go.th/5937.html",
    verifiedUrl: "https://www.rd.go.th/5937.html#mata49_2",
    legacyWrongFragments: ["#mata49bis"],
  },
};

/**
 * Normalizes an official source locator URI to its verified official DOM anchor without modifying
 * frozen Batch 1 store artifacts on disk.
 */
export function normalizeOfficialLocatorUri(
  workId: string | null | undefined,
  candidateUri?: string | null
): string {
  const trimmed = String(candidateUri || "").trim();
  if (!trimmed) return "";
  if (!workId) return trimmed;
  const spec = VERIFIED_OFFICIAL_LOCATOR_ANCHORS[workId];
  if (!spec) return trimmed;

  const lower = trimmed.toLowerCase();
  if (lower === spec.baseUrl.toLowerCase()) {
    return spec.verifiedUrl;
  }
  for (const wrongFrag of spec.legacyWrongFragments) {
    if (lower === `${spec.baseUrl}${wrongFrag}`.toLowerCase()) {
      return spec.verifiedUrl;
    }
  }
  return trimmed;
}

const AMENDMENT_NOTE_LINE_RE =
  /^\s*\(\s*(?:แก้ไขเพิ่มเติมโดย|ความเดิม(?:ถูกยกเลิก)?|เพิ่มความโดย|ยกเลิกโดย|เพิ่มเติมโดย|พระราชบัญญัติ\s*แก้ไขเพิ่มเติม|พระราชกำหนด\s*แก้ไขเพิ่มเติม|ประกาศของคณะปฏิวัติ)/;

const EDITORIAL_CROSSREF_LINE_RE =
  /^\s*\(\s*(?:ดู|ประกาศกรมสรรพากร|ประกาศอธิบดีกรมสรรพากร|พระราชกฤษฎีกา|พระราชกฤษฏีกา|กฎกระทรวง|คำสั่งกรมสรรพากร|คำวินิจฉัยของคณะกรรมการ)/;

const RD_NAV_CHROME_LINE_RE =
  /^(?:.*\|\s*กรมสรรพากร\s*-\s*The\s+Revenue\s+Department.*|รวมกฎหมายภาษี|ประมวลรัษฎากร|บทบัญญัติแห่งประมวลรัษฎากร|พระราชกฤษฎีกา|กฎกระทรวง|ประกาศกระทรวงการคลัง|คำสั่งกระทรวงการคลัง|คำวินิจฉัยของคณะกรรมการวินิจฉัยภาษีอากร|คำสั่งกรมสรรพากร|ประกาศกรมสรรพากร|ประกาศอธิบดีกรมสรรพากร|ทั่วไป|ผู้รับทำการวิจัยและพัฒนาเทคโนโลยีและนวัตกรรม|ภาษีเงินได้และภาษีการค้า|ภาษีเงินได้และภาษีมูลค่าเพิ่ม|ภาษีเงินได้|ภาษีมูลค่าเพิ่ม|ภาษีธุรกิจเฉพาะ|อากรแสตมป์|ระเบียบกระทรวงการคลัง|ระเบียบกรมสรรพากร|คำชี้แจงกรมสรรพากร|ข่าวการปรับปรุง|เกี่ยวกับภาษีมูลค่าเพิ่ม\s*ฉบับที่\s*\d+|ปรับปรุงล่าสุด:\s*\d{2}-\d{2}-\d{4}|-{4,})$/i;

const SUBITEM_START_RE = /^\s*(?:["“”'\u0093\u0094]\s*)?\(([0-9๐-๙]+(?:\/[0-9๐-๙]+)?(?:\s*(?:ทวิ|ตรี|จัตวา))?|[ก-ฮ])\)/;
const THAI_LETTER_SUBITEM_START_RE = /^\s*(?:["“”'\u0093\u0094]\s*)?\(([ก-ฮ])\)/;
const NUMBERED_SUBITEM_START_RE = /^\s*(?:["“”'\u0093\u0094]\s*)?\(([0-9๐-๙]+(?:\/[0-9๐-๙]+)?(?:\s*(?:ทวิ|ตรี|จัตวา))?)\)/;
const CHAPEAU_SELF_PRESENT_RE =
  /(?:มาตรา\s*[0-9๐-๙]|ข้อ\s*[0-9๐-๙]|ให้ยกเว้น|ให้ลดอัตรา|ให้เสียภาษี|เงินได้พึงประเมิน|ให้ผู้จ่ายเงินได้)/;

const THAI_DATE_IN_NOTE_RE =
  /([0-9๐-๙]{1,2}\s*(?:มกราคม|กุมภาพันธ์|กุมพาภัณฑ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|กรกฏาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม|ม\.ค\.|ก\.พ\.|มี\.ค\.|เม\.ย\.|พ\.ค\.|มิ\.ย\.|ก\.ค\.|ส\.ค\.|ก\.ย\.|ต\.ค\.|พ\.ย\.|ธ\.ค\.)\s*(?:พ\.ศ\.\s*)?[0-9๐-๙]{4})/;

export function isAmendmentNoteLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  return AMENDMENT_NOTE_LINE_RE.test(t) && t.endsWith(")");
}

export function isEditorialCrossRefNoteLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  return EDITORIAL_CROSSREF_LINE_RE.test(t) && t.endsWith(")");
}

/**
 * Returns true if the passage text begins with a detached parenthetical amendment/repeal note.
 */
export function startsWithDetachedAmendmentNote(text: string): boolean {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  return AMENDMENT_NOTE_LINE_RE.test(trimmed);
}

/**
 * Returns true if the passage consists SOLELY of detached parenthetical amendment/repeal notes
 * (optionally accompanied by editorial `( ดู... )` cross-reference lines) and has NO substantive
 * legal rule text. Such passages MUST NEVER be retrieved or cited as standalone legal rules.
 */
export function isBareDetachedAmendmentNotePassage(
  passage: Pick<Passage, "exact_text" | "statement_role">
): boolean {
  if (passage.statement_role === "official_reasoning") {
    return false;
  }
  const lines = String(passage.exact_text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return false;

  let hasAmendmentLine = false;
  for (const line of lines) {
    if (isAmendmentNoteLine(line)) {
      hasAmendmentLine = true;
      continue;
    }
    if (isEditorialCrossRefNoteLine(line)) {
      continue;
    }
    // Any other non-parenthetical substantive legal text means this is NOT a bare note-only chunk
    return false;
  }
  return hasAmendmentLine;
}

/**
 * Returns true when a passage starts directly at a sub-item `(7)`, `(ก)`, `(3)` without repeating
 * its governing section/clause lead-in chapeau inside `exact_text`.
 */
export function startsWithOrphanedSubItem(text: string): boolean {
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;
  if (!SUBITEM_START_RE.test(trimmed)) return false;
  return !CHAPEAU_SELF_PRESENT_RE.test(trimmed.slice(0, 120));
}

function classifyAmendmentEffect(noteText: string): AmendmentEffectKind {
  if (/^\s*\(\s*(?:ยกเลิกโดย|ความเดิมถูกยกเลิก)/.test(noteText)) return "REPEALED";
  if (/^\s*\(\s*(?:เพิ่มความโดย|เพิ่มเติมโดย)/.test(noteText)) return "ADDED";
  if (AMENDMENT_NOTE_LINE_RE.test(noteText)) return "AMENDED";
  return "CROSS_REFERENCE";
}

function extractAmendingInstrumentLabel(noteText: string): string | null {
  const cleaned = thaiDigitsToArabic(noteText)
    .replace(/^\s*\(\s*/, "")
    .replace(/\s*\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const m = cleaned.match(
    /((?:พระราชบัญญัติ|พระราชกำหนด|ประกาศของคณะปฏิวัติ|ประกาศอธิบดีกรมสรรพากร)[^()]{0,120}?(?:\(ฉบับที่\s*\d+\s*\)\s*(?:พ\.ศ\.\s*\d{4})?|พ\.ศ\.\s*\d{4}))/
  );
  if (m) return m[1].replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 120) || null;
}

export function extractLeadingAmendmentNote(text: string): {
  note_text: string;
  effect_kind: AmendmentEffectKind;
  amending_instrument_label: string | null;
  effective_date_text: string | null;
  effective_date_iso: string | null;
  remainder_text: string;
} | null {
  const trimmed = String(text || "").trim();
  if (!startsWithDetachedAmendmentNote(trimmed)) return null;

  // Match balanced parentheses for the leading note (handles nested `(ฉบับที่ 53)` inside `(แก้ไขเพิ่มเติมโดย ... (ฉบับที่ 53) ...)`!)
  let depth = 0;
  let endIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx < 0) {
    const firstNewline = trimmed.indexOf("\n");
    endIdx = firstNewline >= 0 ? firstNewline - 1 : trimmed.length - 1;
  }

  const noteText = trimmed.slice(0, endIdx + 1).trim();
  const remainder = trimmed.slice(endIdx + 1).trim();
  const dateMatch = noteText.match(THAI_DATE_IN_NOTE_RE);
  const effectiveDateText = dateMatch ? dateMatch[1].trim() : null;
  const effectiveDateIso = effectiveDateText ? parseThaiBuddhistDateToIso(effectiveDateText) : null;

  return {
    note_text: noteText,
    effect_kind: classifyAmendmentEffect(noteText),
    amending_instrument_label: extractAmendingInstrumentLabel(noteText),
    effective_date_text: effectiveDateText,
    effective_date_iso: effectiveDateIso,
    remainder_text: remainder,
  };
}

/**
 * Extracts the exact final clause label at the end of a passage (e.g., `มาตรา 77/1 (9)`,
 * `มาตรา 77/1 (10/1)–(10/2)`, `มาตรา 42 (14)`, `มาตรา 65 ทวิ (8)`, `มาตรา 65 ตรี (20)`)
 * so detached amendment/repeal notes in the following passage bind to the precise clause they qualify.
 */
export function extractLastClauseLabel(
  text: string,
  sectionLabel?: string | null
): string | null {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isEditorialCrossRefNoteLine(l) && !isAmendmentNoteLine(l));

  if (lines.length === 0) return sectionLabel || null;

  const prefix = sectionLabel ? `${sectionLabel} ` : "";
  const clauseMarkers: string[] = [];

  for (const line of lines) {
    const cleanLine = line.replace(/^.*-->\s*/, "").trim();
    const numMatch = cleanLine.match(NUMBERED_SUBITEM_START_RE);
    if (numMatch) {
      clauseMarkers.push(`(${thaiDigitsToArabic(numMatch[1]).replace(/\s+/g, " ").trim()})`);
      continue;
    }
    const letterMatch = cleanLine.match(THAI_LETTER_SUBITEM_START_RE);
    if (letterMatch) {
      clauseMarkers.push(`(${letterMatch[1]})`);
      continue;
    }
    const khoMatch = cleanLine.match(/^(?:["“”']\s*)?(ข้อ\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?)/);
    if (khoMatch) {
      clauseMarkers.push(thaiDigitsToArabic(khoMatch[1]).replace(/\s+/g, " ").trim());
      continue;
    }
    const matraMatch = cleanLine.match(
      /^(มาตรา\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?(?:\s*(?:ทวิ|ตรี|จัตวา|เบญจ|ฉ|สัตต|อัฐ|นว|ทศ))?)/
    );
    if (matraMatch) {
      clauseMarkers.push(thaiDigitsToArabic(matraMatch[1]).replace(/\s+/g, " ").trim());
    }
  }

  if (clauseMarkers.length === 0) {
    return sectionLabel || null;
  }

  const last = clauseMarkers[clauseMarkers.length - 1];
  // Handle consecutive slash-inserted pairs like (10/1) + (10/2) introduced by a single amendment note
  if (clauseMarkers.length >= 2) {
    const prev = clauseMarkers[clauseMarkers.length - 2];
    const mLast = last.match(/^\((\d+)\/(\d+)\)$/);
    const mPrev = prev.match(/^\((\d+)\/(\d+)\)$/);
    if (mLast && mPrev && mLast[1] === mPrev[1] && Number(mLast[2]) === Number(mPrev[2]) + 1) {
      return `${prefix}${prev}–${last}`.trim();
    }
  }

  if (last.startsWith("มาตรา") || last.startsWith("ข้อ")) {
    return last;
  }
  return `${prefix}${last}`.trim();
}

/**
 * Deterministically orders sibling passages of the same `(work_id, version_id)` using `adjacent_ids`
 * when unbroken, falling back to natural Thai numeric `structural_path` ordering.
 */
export function orderSiblingPassages(passages: Passage[]): Passage[] {
  if (passages.length <= 1) return [...passages];

  const byId = new Map<string, Passage>();
  for (const p of passages) byId.set(p.passage_id, p);

  const heads = passages.filter(
    (p) => !p.adjacent_ids?.previous_id || !byId.has(p.adjacent_ids.previous_id)
  );
  if (heads.length === 1) {
    const ordered: Passage[] = [];
    const seen = new Set<string>();
    let cur: Passage | undefined = heads[0];
    while (cur && !seen.has(cur.passage_id)) {
      ordered.push(cur);
      seen.add(cur.passage_id);
      cur = cur.adjacent_ids?.next_id ? byId.get(cur.adjacent_ids.next_id) : undefined;
    }
    if (ordered.length === passages.length) {
      return ordered;
    }
  }

  return [...passages].sort((a, b) => {
    const pathA = (a.structural_path || []).join(">");
    const pathB = (b.structural_path || []).join(">");
    return pathA.localeCompare(pathB, "th", { numeric: true });
  });
}

function extractCleanSectionLabel(passage: Passage, workTitle?: string): string {
  const fromPath = (passage.structural_path || [])
    .filter((s) => s && !/^Unit\s+\d+$/i.test(s) && s !== "consolidated_rd_current" && s !== "บทบัญญัติ")
    .join(" ");
  if (fromPath) return fromPath.trim();
  if (passage.contextualized_header) return passage.contextualized_header.trim();
  return (workTitle || passage.work_id).trim();
}

function extractShortMatraOrClauseLabel(passage: Passage): string | null {
  for (const seg of passage.structural_path || []) {
    const m = seg.match(
      /^(มาตรา\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?(?:\s*(?:ทวิ|ตรี|จัตวา|เบญจ|ฉ|สัตต|อัฐ|นว|ทศ))?)/
    );
    if (m) return thaiDigitsToArabic(m[1]).replace(/\s+/g, " ").trim();
  }
  const h = (passage.contextualized_header || "").match(
    /(มาตรา\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?(?:\s*(?:ทวิ|ตรี|จัตวา|เบญจ|ฉ|สัตต|อัฐ|นว|ทศ))?)/
  );
  if (h) return thaiDigitsToArabic(h[1]).replace(/\s+/g, " ").trim();
  return null;
}

function extractGoverningChapeauFromSiblings(orderedSiblings: Passage[]): {
  leadIn: string | null;
  passageId: string | null;
} {
  for (const p of orderedSiblings) {
    const lines = String(p.exact_text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));

    // Prefer explicit `มาตรา ...` lead-in line
    for (const line of lines) {
      if (/^มาตรา\s*[0-9๐-๙]/.test(line)) {
        return { leadIn: line, passageId: p.passage_id };
      }
    }
    // For Director-General Notifications / Subordinate Regulations: enabling preamble `อาศัยอำนาจตามความใน...`
    for (const line of lines) {
      if (/^อาศัยอำนาจตามความใน/.test(line)) {
        return { leadIn: line, passageId: p.passage_id };
      }
    }
    // Fallback: first `ข้อ \d+` lead-in line
    for (const line of lines) {
      if (/^(?:["“”']\s*)?ข้อ\s*[0-9๐-๙]/.test(line)) {
        return { leadIn: line, passageId: p.passage_id };
      }
    }
  }
  return { leadIn: null, passageId: null };
}

function extractConditionsFromText(text: string): string[] {
  const out: string[] = [];
  const t = String(text || "").trim();
  if (!t) return out;

  // Capture explicit statutory dependency/proviso/exception phrases
  const patterns: RegExp[] = [
    /(ภายใต้บังคับ(?:มาตรา|ข้อ|บทบัญญัติ)[^\n]{0,120})/,
    /(เว้นแต่[^\n]{10,320})/,
    /(ทั้งนี้\s*(?:เฉพาะ|เว้นแต่|ไม่รวมถึง|มิให้|ต้อง|ตามหลักเกณฑ์)[^\n]{8,260})/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m && m[1]) {
      const cleaned = m[1].trim();
      if (cleaned.length >= 12 && !out.includes(cleaned)) {
        out.push(cleaned);
      }
    }
  }
  return out;
}

function extractActiveParentClauseBeforeIndex(
  orderedSiblings: Passage[],
  targetIdx: number
): {
  activeClauseHeading: string | null;
  activeClausePassageId: string | null;
  activeClauseMarker: string | null;
  activeNumberedLeadIn: string | null;
  activeNumberedPassageId: string | null;
  activeNumberedMarker: string | null;
} {
  let activeClauseHeading: string | null = null;
  let activeClausePassageId: string | null = null;
  let activeClauseMarker: string | null = null;
  let activeNumberedLeadIn: string | null = null;
  let activeNumberedPassageId: string | null = null;
  let activeNumberedMarker: string | null = null;

  for (let i = 0; i < targetIdx; i++) {
    const p = orderedSiblings[i];
    const lines = String(p.exact_text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));

    for (const rawLine of lines) {
      const line = rawLine.replace(/^.*-->\s*/, "").trim();
      if (!line || isAmendmentNoteLine(line) || isEditorialCrossRefNoteLine(line)) continue;

      const khoMatch = line.match(/^(?:["“”']\s*)?(ข้อ\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?)\s+/);
      if (khoMatch) {
        activeClauseHeading = line;
        activeClausePassageId = p.passage_id;
        activeClauseMarker = thaiDigitsToArabic(khoMatch[1]).replace(/\s+/g, " ").trim();
        // Reset numbered sub-item when entering a new top-level ข้อ
        activeNumberedLeadIn = null;
        activeNumberedPassageId = null;
        activeNumberedMarker = null;
        continue;
      }

      const numMatch = line.match(NUMBERED_SUBITEM_START_RE);
      if (numMatch) {
        activeNumberedLeadIn = line;
        activeNumberedPassageId = p.passage_id;
        activeNumberedMarker = `(${thaiDigitsToArabic(numMatch[1]).replace(/\s+/g, " ").trim()})`;
      }
    }
  }

  return {
    activeClauseHeading,
    activeClausePassageId,
    activeClauseMarker,
    activeNumberedLeadIn,
    activeNumberedPassageId,
    activeNumberedMarker,
  };
}

/**
 * Extracts trailing dependent conditions/exceptions from the current or subsequent sibling passages
 * (e.g., `ความในวรรคหนึ่งมิให้ใช้บังคับ...` in RC §65 ทวิ Unit 10 qualifying `(10)` in Unit 9,
 * section-closing conditions in RC §81 Unit 6, or `ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐาน...` in DG VAT 105).
 */
function extractSiblingDependentConditions(
  orderedSiblings: Passage[],
  targetIdx: number,
  activeClauseMarker: string | null
): string[] {
  const conditions: string[] = [];
  const current = orderedSiblings[targetIdx];
  const currentText = String(current.exact_text || "").trim();

  // 1. Check immediately following passage for a direct continuation proviso/exception (`ความในวรรคหนึ่งมิให้ใช้บังคับ...`, `ทั้งนี้...`, `เว้นแต่...`)
  if (targetIdx + 1 < orderedSiblings.length) {
    const nextLines = String(orderedSiblings[targetIdx + 1].exact_text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !isAmendmentNoteLine(l) && !isEditorialCrossRefNoteLine(l));
    const firstNext = nextLines[0] || "";
    if (
      /^(?:ความในวรรค(?:หนึ่ง|ก่อน|สอง)|เว้นแต่|ทั้งนี้|การให้บริการตามวรรคหนึ่ง|การคำนวณ.*ตามวรรคก่อน)/.test(
        firstNext
      )
    ) {
      conditions.push(firstNext);
    }
  }

  // 2. Check if current or later passage defines a clause-level condition referencing `effectiveClauseMarker`
  //    (e.g., `ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐาน... เว้นแต่ กรณีผู้ประกอบการจดทะเบียนให้บริการโดยไม่มีค่าตอบแทน...` in DG VAT 105).
  //    If the CURRENT passage itself opens a new top-level `ข้อ N` (e.g., `clause_2_chapeau_and_item_1` starting with `ข้อ 2`),
  //    that self-defined `ข้อ N` MUST take precedence over a prior passage's `ข้อ 1` marker!
  const firstNonEmptyLine = currentText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));
  const selfKhoMatch = firstNonEmptyLine?.match(
    /^(?:["“”'\u0093\u0094]\s*)?(ข้อ\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?)\s+/
  );
  const effectiveClauseMarker = selfKhoMatch
    ? thaiDigitsToArabic(selfKhoMatch[1]).replace(/\s+/g, " ").trim()
    : activeClauseMarker;
  if (effectiveClauseMarker && /^ข้อ\s*\d+/.test(effectiveClauseMarker)) {
    const refRe = new RegExp(`(?:ตาม|ใน)\\s*${effectiveClauseMarker.replace(/\s+/g, "\\s*")}(?!\\d)`);
    for (let j = targetIdx; j < orderedSiblings.length; j++) {
      const lines = String(orderedSiblings[j].exact_text || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));
      for (const line of lines) {
        if (/^(?:["“”']\s*)?ข้อ\s*[0-9๐-๙]+/.test(line) && refRe.test(line)) {
          if (!conditions.includes(line)) {
            conditions.push(line);
          }
        }
      }
    }
  }

  // 3. Check section-wide closing condition/exception paragraph on the last passage (e.g., RC §81 final paragraph `...ตามมาตรานี้...`)
  if (targetIdx < orderedSiblings.length - 1) {
    const lastPsg = orderedSiblings[orderedSiblings.length - 1];
    const lastLines = String(lastPsg.exact_text || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !isAmendmentNoteLine(l) && !isEditorialCrossRefNoteLine(l));
    const tailLine = lastLines[lastLines.length - 1] || "";
    if (
      tailLine.length >= 40 &&
      !/^\s*\(/.test(tailLine) &&
      /(?:ตามมาตรานี้|ไม่ได้รับยกเว้น|จะไม่ได้รับยกเว้น|เงื่อนไขในการประกอบกิจการ)/.test(tailLine) &&
      !currentText.includes(tailLine) &&
      !conditions.includes(tailLine)
    ) {
      conditions.push(tailLine);
    }
  }

  return conditions;
}

/**
 * Resolves full structured clause retrieval context for a single passage given all sibling passages
 * of the same `(work_id, version_id)`. Never mutates any passage's `exact_text`.
 */
export function resolveClauseRetrievalContext(
  passage: Passage,
  siblingPassages: Passage[],
  workTitle?: string
): ClauseRetrievalContext {
  const ordered = orderSiblingPassages(
    siblingPassages.length > 0 ? siblingPassages : [passage]
  );
  const idx = ordered.findIndex((p) => p.passage_id === passage.passage_id);
  const effectiveIdx = idx >= 0 ? idx : 0;

  const trimmed = String(passage.exact_text || "").trim();
  const baseSectionRef = extractCleanSectionLabel(passage, workTitle);
  const shortSectionLabel = extractShortMatraOrClauseLabel(passage);

  const bareNoteOnly = isBareDetachedAmendmentNotePassage(passage);
  const leadingNoteParsed = extractLeadingAmendmentNote(trimmed);
  const effectiveBodyForSubItemCheck = leadingNoteParsed
    ? leadingNoteParsed.remainder_text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !isEditorialCrossRefNoteLine(l) && !isAmendmentNoteLine(l))
        .join("\n")
    : trimmed;

  const isSubItemCont = !bareNoteOnly && startsWithOrphanedSubItem(trimmed);
  const startsWithThaiLetter = THAI_LETTER_SUBITEM_START_RE.test(trimmed);
  const startsWithNumberedAfterClause =
    NUMBERED_SUBITEM_START_RE.test(trimmed) ||
    NUMBERED_SUBITEM_START_RE.test(effectiveBodyForSubItemCheck);

  const chapeau = extractGoverningChapeauFromSiblings(ordered);
  const priorHierarchy = extractActiveParentClauseBeforeIndex(ordered, effectiveIdx);

  // Determine whether this passage needs the governing section chapeau and/or parent clause lead-in
  const selfHasChapeau = CHAPEAU_SELF_PRESENT_RE.test(trimmed.slice(0, 120));
  const governingLeadIn =
    !selfHasChapeau || isSubItemCont || Boolean(leadingNoteParsed) || effectiveIdx > 0
      ? chapeau.leadIn
      : chapeau.leadIn;

  let parentClauseLeadIn: string | null = null;
  let parentClauseMarkerForRef: string | null = null;
  const leadInPassageIds: string[] = [];
  if (chapeau.passageId && chapeau.passageId !== passage.passage_id) {
    leadInPassageIds.push(chapeau.passageId);
  } else if (chapeau.passageId && effectiveIdx === 0) {
    leadInPassageIds.push(chapeau.passageId);
  }

  if (startsWithThaiLetter && priorHierarchy.activeNumberedLeadIn) {
    parentClauseLeadIn = priorHierarchy.activeNumberedLeadIn;
    parentClauseMarkerForRef = priorHierarchy.activeNumberedMarker;
    if (
      priorHierarchy.activeNumberedPassageId &&
      !leadInPassageIds.includes(priorHierarchy.activeNumberedPassageId)
    ) {
      leadInPassageIds.push(priorHierarchy.activeNumberedPassageId);
    }
  } else if (startsWithNumberedAfterClause && priorHierarchy.activeClauseHeading) {
    parentClauseLeadIn = priorHierarchy.activeClauseHeading;
    parentClauseMarkerForRef = priorHierarchy.activeClauseMarker;
    if (
      priorHierarchy.activeClausePassageId &&
      !leadInPassageIds.includes(priorHierarchy.activeClausePassageId)
    ) {
      leadInPassageIds.push(priorHierarchy.activeClausePassageId);
    }
  } else {
    // Row 37 & cross-clause lead-in resolution:
    // (a) When a passage itself starts with `ข้อ 2 ...` followed by `(1) ...` (e.g. DG VAT 105 Clause 2(1)),
    //     capture that `ข้อ 2` lead-in as `parent_clause_lead_in` while keeping verbatim `exact_text` untouched.
    // (b) When a dependent condition clause explicitly references a prior clause `ตามข้อ N` (e.g. DG VAT 105
    //     `ข้อ 3 การประกอบกิจการตามข้อ 2 ต้องมีหลักฐาน...`), attach the governing `ข้อ N` lead-in as `parent_clause_lead_in`!
    const currentLines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));
    const firstCurLine = currentLines[0] || "";
    const selfClauseMatch = firstCurLine.match(/^(?:["“”'\u0093\u0094]\s*)?(ข้อ\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?)\s+/);
    const refPriorClauseMatch = firstCurLine.match(/ตาม\s*(ข้อ\s*[0-9๐-๙]+(?:\/[0-9๐-๙]+)?)(?!\d)/);

    if (refPriorClauseMatch) {
      const targetClauseMarker = thaiDigitsToArabic(refPriorClauseMatch[1]).replace(/\s+/g, " ").trim();
      const targetClauseRe = new RegExp(`^(?:["“”']\\s*)?${targetClauseMarker.replace(/\s+/g, "\\s*")}\\s+`);
      for (let i = 0; i < effectiveIdx; i++) {
        const sibLines = String(ordered[i].exact_text || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l));
        const foundLine = sibLines.find((l) => targetClauseRe.test(thaiDigitsToArabic(l)));
        if (foundLine) {
          parentClauseLeadIn = foundLine;
          parentClauseMarkerForRef = targetClauseMarker;
          if (!leadInPassageIds.includes(ordered[i].passage_id)) {
            leadInPassageIds.push(ordered[i].passage_id);
          }
          break;
        }
      }
    } else if (
      selfClauseMatch &&
      currentLines.slice(1).some((l) => NUMBERED_SUBITEM_START_RE.test(l))
    ) {
      parentClauseLeadIn = firstCurLine;
      parentClauseMarkerForRef = thaiDigitsToArabic(selfClauseMatch[1]).replace(/\s+/g, " ").trim();
      if (!leadInPassageIds.includes(passage.passage_id)) {
        leadInPassageIds.push(passage.passage_id);
      }
    }
  }

  // Build canonical parent_provision_ref
  const parentProvisionRef = parentClauseMarkerForRef
    ? `${baseSectionRef} > ${parentClauseMarkerForRef}`
    : baseSectionRef;

  // Gather dependent conditions / provisos / exceptions from governing chapeau, parent clause, and siblings
  const dependentConditions: string[] = [];
  const addCond = (c: string) => {
    const clean = c.trim();
    if (clean.length >= 10 && !dependentConditions.includes(clean)) {
      dependentConditions.push(clean);
    }
  };
  if (governingLeadIn) {
    for (const c of extractConditionsFromText(governingLeadIn)) addCond(c);
  }
  if (parentClauseLeadIn) {
    for (const c of extractConditionsFromText(parentClauseLeadIn)) addCond(c);
  }
  for (const c of extractSiblingDependentConditions(
    ordered,
    effectiveIdx,
    priorHierarchy.activeClauseMarker
  )) {
    addCond(c);
  }
  // If THIS passage is itself a dependent condition clause referencing a prior clause (`ข้อ 3 การประกอบกิจการตามข้อ 2 ... เว้นแต่ ...`),
  // also capture its full payment-evidence + exception line in `dependent_conditions_or_exceptions` so downstream model assembly
  // receives the complete payment-evidence rule AND no-compensation exception whether Clause 2(1) OR Clause 3 is retrieved!
  {
    const firstCurLine =
      trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !RD_NAV_CHROME_LINE_RE.test(l)) || "";
    if (/^(?:["“”']\s*)?ข้อ\s*[0-9๐-๙]+/.test(firstCurLine) && /ตาม\s*ข้อ\s*[0-9๐-๙]+/.test(firstCurLine)) {
      addCond(firstCurLine);
    }
  }

  // Build leading_detached_amendment_note when THIS passage begins with a detached amendment/repeal note
  let leadingDetachedNote: DetachedLeadingNoteContext | null = null;
  if (leadingNoteParsed && effectiveIdx > 0) {
    const prevPassage = ordered[effectiveIdx - 1];
    const prevClauseLabel = extractLastClauseLabel(
      prevPassage.exact_text,
      shortSectionLabel || baseSectionRef
    );
    leadingDetachedNote = {
      note_text: leadingNoteParsed.note_text,
      qualifies_previous_passage_id: prevPassage.passage_id,
      qualifies_clause_label: prevClauseLabel,
      effect_kind: leadingNoteParsed.effect_kind,
      amending_instrument_label: leadingNoteParsed.amending_instrument_label,
      effective_date_text: leadingNoteParsed.effective_date_text,
      effective_date_iso: leadingNoteParsed.effective_date_iso,
      not_standalone_rule: true,
      does_not_qualify_following_clauses: true,
    };
  }

  // Build linked_amendment_notes when the IMMEDIATELY FOLLOWING passage starts with a detached
  // amendment/repeal note qualifying THIS passage's final clause!
  const linkedAmendmentNotes: LinkedAmendmentNote[] = [];
  if (effectiveIdx + 1 < ordered.length) {
    const nextPassage = ordered[effectiveIdx + 1];
    const nextLeading = extractLeadingAmendmentNote(nextPassage.exact_text);
    if (nextLeading) {
      const qualifiesClauseLabel = extractLastClauseLabel(
        passage.exact_text,
        shortSectionLabel || baseSectionRef
      );
      linkedAmendmentNotes.push({
        note_text: nextLeading.note_text,
        source_passage_id: nextPassage.passage_id,
        qualifies_passage_id: passage.passage_id,
        qualifies_clause_label: qualifiesClauseLabel,
        effect_kind: nextLeading.effect_kind,
        amending_instrument_label: nextLeading.amending_instrument_label,
        effective_date_text: nextLeading.effective_date_text,
        effective_date_iso: nextLeading.effective_date_iso,
      });
    }
  }

  return {
    parent_provision_ref: parentProvisionRef,
    governing_lead_in: governingLeadIn,
    governing_lead_in_passage_ids: leadInPassageIds,
    parent_clause_lead_in: parentClauseLeadIn,
    dependent_conditions_or_exceptions: dependentConditions,
    linked_amendment_notes: linkedAmendmentNotes,
    leading_detached_amendment_note: leadingDetachedNote,
    is_subitem_continuation: isSubItemCont,
    is_bare_amendment_note_only: bareNoteOnly,
    verbatim_span_preserved: true,
  };
}

/**
 * Per-state cache of sibling passages grouped by `(work_id, version_id)` for O(1) lookup during retrieval.
 */
const siblingPassagesByVersionCache = new WeakMap<
  CanonicalPersistedState,
  { passageCount: number; byWorkVersion: Map<string, Passage[]> }
>();

function getSiblingsForWorkVersion(
  state: CanonicalPersistedState,
  workId: string,
  versionId: string
): Passage[] {
  const passageCount = Object.keys(state.passages).length;
  let cached = siblingPassagesByVersionCache.get(state);
  if (!cached || cached.passageCount !== passageCount) {
    const byWorkVersion = new Map<string, Passage[]>();
    for (const p of Object.values(state.passages)) {
      if (p.extraction_id?.startsWith("ext.dep.")) continue;
      const key = `${p.work_id}::${p.version_id}`;
      let list = byWorkVersion.get(key);
      if (!list) {
        list = [];
        byWorkVersion.set(key, list);
      }
      list.push(p);
    }
    for (const [key, list] of byWorkVersion.entries()) {
      byWorkVersion.set(key, orderSiblingPassages(list));
    }
    cached = { passageCount, byWorkVersion };
    siblingPassagesByVersionCache.set(state, cached);
  }
  return cached.byWorkVersion.get(`${workId}::${versionId}`) || [];
}

/**
 * Resolves structured `ClauseRetrievalContext` for any passage in `CanonicalPersistedState`.
 */
export function resolveClauseRetrievalContextForPassage(
  state: CanonicalPersistedState,
  passage: Passage
): ClauseRetrievalContext {
  const siblings = getSiblingsForWorkVersion(state, passage.work_id, passage.version_id);
  const work = state.works[passage.work_id];
  const ctx = resolveClauseRetrievalContext(
    passage,
    siblings.length > 0 ? siblings : [passage],
    work?.title_th
  );
  // Preserve version-level Gazette wording comparison note (e.g. DG VAT 181 Clause 2 HTML vs Gazette PDF)
  // in separate `retrieval_context` without modifying verbatim `exact_text`.
  const ver = state.versions[passage.version_id];
  const verConds = ver?.legal_applicability?.[0]?.conditions || [];
  if (verConds.length > 0 && /ข้อ\s*2/.test(passage.exact_text)) {
    for (const vc of verConds) {
      if (vc.startsWith("gazette_clause2_diff:")) {
        const diffNote = vc.slice("gazette_clause2_diff:".length).trim();
        if (diffNote && !ctx.dependent_conditions_or_exceptions.includes(diffNote)) {
          ctx.dependent_conditions_or_exceptions.push(diffNote);
        }
      }
    }
  }
  return ctx;
}

/**
 * Builds a complete map of `passage_id -> ClauseRetrievalContext` for all sibling passages
 * of a work version.
 */
export function buildClauseContextMapForVersion(
  siblingPassages: Passage[],
  workTitle?: string
): Map<string, ClauseRetrievalContext> {
  const ordered = orderSiblingPassages(siblingPassages);
  const map = new Map<string, ClauseRetrievalContext>();
  for (const p of ordered) {
    map.set(p.passage_id, resolveClauseRetrievalContext(p, ordered, workTitle));
  }
  return map;
}
