/**
 * REG24 Batch 2 — Shared Standard-Rate VAT Citation Eligibility & Ordering Module
 *
 * Single source of truth enforcing Rattaroj's 2026-11-30 Legal Sign-off
 * (`allowlist.b02.g1.slice1.v4` / `SIGNED_CITATION_ONLY_SLICE1`) across ALL four layers:
 *   1. Lexical retrieval path (pre-ranking filter in `retrieval.ts`)
 *   2. Graph traversal path (packaged & live Neo4j runtime graph in `retrieval.ts` & `live-neo4j-runtime-graph.ts`)
 *   3. Direct-date / deterministic & grounded-LLM VAT lookup path (`query.ts`, `legal-issue-fact-analyzer.ts`,
 *      `tax-calculation-verifier.ts`, `grounded-llm-drafter.ts`)
 *   4. Final citation binding & claim verification layer (`grounded-llm-verifier.ts`, `claim-traceability-engine.ts`)
 *
 * RULES:
 * - Standard-rate VAT citations MUST cite Revenue Code §80 (`prov.th.rc.80` / `ver.th.rc.80.v1` /
 *   `psg.1b1abb8e7e22df`) FIRST as statutory framework, THEN the Legal-cleared Royal Decree version
 *   covering the case's ACTUAL RESOLVED TAX POINT (never today's date, never Gazette publication date,
 *   never "most recently published").
 * - Checks exact `version_id` AND exact `passage_id`, approved citation scope (`CITATION_ONLY`),
 *   and effective coverage against the resolved tax point.
 * - Quarantined VAT decrees (e.g., consolidated RD 646 `ver.th.rc.royal_decree.646.v2`, historical
 *   RD 669/684/709/724/744/766), superseded non-Slice-1 passages/versions of cleared works, and
 *   held/quarantined VAT graph assertions are strictly ineligible across all layers.
 * - When NO Legal-cleared decree covers the resolved tax point (e.g., `2017-11-15` quarantined RD 646,
 *   `2022-06-15` quarantined gap, or `2027-10-01` after last verified extension RD 807):
 *   cite RC §80 for statutory framework, state clearly that the reduced rate cannot be verified from
 *   approved sources, NEVER substitute consolidated RD 646, NEVER borrow the nearest decree, and NEVER
 *   infer 7% OR 10% from the evidence gap (no hardcoded expiry inference!).
 * - Zero-rated (§80/1), exempt (§81), and all non-VAT / Batch 1 / G5 works pass through untouched.
 */

export type StandardRateVatApprovedScope =
  | "CITATION_ONLY_STATUTORY_FRAMEWORK"
  | "CITATION_ONLY_REDUCED_RATE_DECREE";

export interface ClearedStandardRateVatFrameworkSpec {
  work_id: "prov.th.rc.80";
  version_id: "ver.th.rc.80.v1";
  clearance_mode: "CITATION_ONLY";
  approved_scope: "CITATION_ONLY_STATUTORY_FRAMEWORK";
  cleared_passage_ids: ReadonlySet<string>;
}

export interface ClearedStandardRateVatDecreeSpec {
  work_id: string;
  decree_number: number;
  version_id: string;
  clearance_mode: "CITATION_ONLY";
  approved_scope: "CITATION_ONLY_REDUCED_RATE_DECREE";
  effective_from: string;
  effective_to: string;
  gazette_publication_date: string;
  title_th: string;
  cleared_passage_ids: ReadonlySet<string>;
}

export const SLICE1_ALLOWLIST_ID = "allowlist.b02.g1.slice1.v4" as const;

export const CLEARED_VAT_STATUTORY_FRAMEWORK: ClearedStandardRateVatFrameworkSpec = {
  work_id: "prov.th.rc.80",
  version_id: "ver.th.rc.80.v1",
  clearance_mode: "CITATION_ONLY",
  approved_scope: "CITATION_ONLY_STATUTORY_FRAMEWORK",
  cleared_passage_ids: new Set(["psg.1b1abb8e7e22df"]),
};

export const CLEARED_STANDARD_RATE_VAT_DECREES: readonly ClearedStandardRateVatDecreeSpec[] = [
  {
    work_id: "subreg.th.rc.royal_decree.780",
    decree_number: 780,
    version_id: "ver.th.rc.royal_decree.780.v2",
    clearance_mode: "CITATION_ONLY",
    approved_scope: "CITATION_ONLY_REDUCED_RATE_DECREE",
    effective_from: "2023-10-01",
    effective_to: "2024-09-30",
    gazette_publication_date: "2023-09-16",
    title_th:
      "พระราชกฤษฎีกาออกตามความในประมวลรัษฎากร ว่าด้วยการลดอัตราภาษีมูลค่าเพิ่ม (ฉบับที่ 780) พ.ศ. 2566 (ใช้บังคับสำหรับความรับผิดตั้งแต่ 1 ตุลาคม 2566 ถึง 30 กันยายน 2567)",
    cleared_passage_ids: new Set([
      "psg.rc8.rd780.sec_1_2",
      "psg.rc8.rd780.sec_3_amending_clause",
      "psg.rc8.rd780.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd780.note",
    ]),
  },
  {
    work_id: "subreg.th.rc.royal_decree.790",
    decree_number: 790,
    version_id: "ver.th.rc.royal_decree.790.v2",
    clearance_mode: "CITATION_ONLY",
    approved_scope: "CITATION_ONLY_REDUCED_RATE_DECREE",
    effective_from: "2024-10-01",
    effective_to: "2025-09-30",
    gazette_publication_date: "2024-09-20",
    title_th:
      "พระราชกฤษฎีกาออกตามความในประมวลรัษฎากร ว่าด้วยการลดอัตราภาษีมูลค่าเพิ่ม (ฉบับที่ 790) พ.ศ. 2567 (ใช้บังคับสำหรับความรับผิดตั้งแต่ 1 ตุลาคม 2567 ถึง 30 กันยายน 2568)",
    cleared_passage_ids: new Set([
      "psg.rc8.rd790.sec_1_2",
      "psg.rc8.rd790.sec_3_amending_clause",
      "psg.rc8.rd790.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd790.note",
    ]),
  },
  {
    work_id: "subreg.th.rc.royal_decree.799",
    decree_number: 799,
    version_id: "ver.th.rc.royal_decree.799.v3",
    clearance_mode: "CITATION_ONLY",
    approved_scope: "CITATION_ONLY_REDUCED_RATE_DECREE",
    effective_from: "2025-10-01",
    effective_to: "2026-09-30",
    gazette_publication_date: "2025-09-14",
    title_th:
      "พระราชกฤษฎีกาออกตามความในประมวลรัษฎากร ว่าด้วยการลดอัตราภาษีมูลค่าเพิ่ม (ฉบับที่ 799) พ.ศ. 2568 (ใช้บังคับสำหรับความรับผิดตั้งแต่ 1 ตุลาคม 2568 ถึง 30 กันยายน 2569)",
    cleared_passage_ids: new Set([
      "psg.rc8.rd799.sec_1_2",
      "psg.rc8.rd799.sec_3_amending_clause",
      "psg.rc8.rd799.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd799.note",
    ]),
  },
  {
    work_id: "subreg.th.rc.royal_decree.807",
    decree_number: 807,
    version_id: "ver.th.rc.royal_decree.807.v3",
    clearance_mode: "CITATION_ONLY",
    approved_scope: "CITATION_ONLY_REDUCED_RATE_DECREE",
    effective_from: "2026-10-01",
    effective_to: "2027-09-30",
    gazette_publication_date: "2026-08-23",
    title_th:
      "พระราชกฤษฎีกาออกตามความในประมวลรัษฎากร ว่าด้วยการลดอัตราภาษีมูลค่าเพิ่ม (ฉบับที่ 807) พ.ศ. 2569 (ใช้บังคับสำหรับความรับผิดตั้งแต่ 1 ตุลาคม 2569 ถึง 30 กันยายน 2570)",
    cleared_passage_ids: new Set([
      "psg.rc8.rd807.sec_1_2",
      "psg.rc8.rd807.sec_3_amending_clause",
      "psg.rc8.rd807.sec_3_quoted_rd646_sec_4",
      "psg.rc8.rd807.note",
    ]),
  },
] as const;

export const CLEARED_VAT_DECREE_BY_WORK_ID: ReadonlyMap<string, ClearedStandardRateVatDecreeSpec> =
  new Map(CLEARED_STANDARD_RATE_VAT_DECREES.map((d) => [d.work_id, d]));

export const CLEARED_VAT_COVERAGE_START_ISO = "2023-10-01" as const;
export const CLEARED_VAT_COVERAGE_END_ISO = "2027-09-30" as const;

/**
 * Explicitly quarantined standard-rate VAT reduction decrees (consolidated RD 646 + historical gap
 * RD 669..766). Archived copies or graph matches for these works are NEVER approval to cite them.
 */
export const QUARANTINED_STANDARD_RATE_VAT_WORK_IDS: ReadonlySet<string> = new Set([
  "subreg.th.rc.royal_decree.646",
  "subreg.th.rc.royal_decree.669",
  "subreg.th.rc.royal_decree.684",
  "subreg.th.rc.royal_decree.709",
  "subreg.th.rc.royal_decree.724",
  "subreg.th.rc.royal_decree.744",
  "subreg.th.rc.royal_decree.766",
]);

/**
 * Held / withheld / superseded VAT decree graph assertions from `allowlist_slice1_v4.json`
 * (0 edges cleared in Slice 1 for standard-rate VAT decrees: AMENDS->RD646 held,
 * MADE_UNDER->RC80 pending, SUPERSEDES withheld, and superseded RC6/RC7 legacy edges).
 */
export const EXCLUDED_STANDARD_RATE_VAT_ASSERTION_IDS: ReadonlySet<string> = new Set([
  // Pending MADE_UNDER -> RC §80 (target RC §80 consolidated HTML provenance flagged)
  "asrt.rc8.rd780.made_under.rc80",
  "asrt.rc8.rd790.made_under.rc80",
  "asrt.rc8.rd799.made_under.rc80",
  "asrt.rc8.rd807.made_under.rc80",
  // Withheld SUPERSEDES (whole-decree repeal implication risk)
  "asrt.rc8.rd790.supersedes.prev",
  "asrt.rc8.rd799.supersedes.prev",
  "asrt.rc8.rd807.supersedes.prev",
  // Held AMENDS -> quarantined RD 646 + legacy RD 646 -> RC §80
  "asrt.rc8.rd780.amends.rd646",
  "asrt.rc8.rd790.amends.rd646",
  "asrt.rc8.rd799.amends.rd646",
  "asrt.rc8.rd807.amends.rd646",
  "asrt.rc6.8d696c0862e18e",
  // Excluded superseded RC6 / RC7 legacy assertions (incl. the 4 quarantined v1 assertions in Track 2 GAP-ISO-04)
  "asrt.rc6.3e55095ea0626b",
  "asrt.rc6.4c5f47438d3f1d",
  "asrt.rc6.94d9a7e1f643b3",
  "asrt.rc7.rd790.amends.prev",
  "asrt.rc7.rd790.amends.rd646",
  "asrt.rc7.rd790.made_under.rc80",
  "asrt.rc7.rd799.amends.prev",
  "asrt.rc7.rd799.amends.rd646",
  "asrt.rc7.rd799.made_under.rc80",
  "asrt.rc7.rd807.amends.prev",
  "asrt.rc7.rd807.amends.rd646",
  "asrt.rc7.rd807.made_under.rc80",
]);

export type VatCitationEligibilityReasonCode =
  | "NON_VAT_STANDARD_RATE_PASSTHROUGH"
  | "CLEARED_STATUTORY_FRAMEWORK_RC80"
  | "CLEARED_VAT_DECREE_COVERS_TAX_POINT"
  | "CLEARED_VAT_DECREE_CONDITIONAL_DATE_MISSING"
  | "QUARANTINED_VAT_DECREE"
  | "UNAPPROVED_VAT_VERSION_ID"
  | "UNAPPROVED_VAT_PASSAGE_ID"
  | "OUTSIDE_CLEARED_DECREE_EFFECTIVE_WINDOW";

export interface VatCitationEligibilityDecision {
  eligible: boolean;
  controlled: boolean;
  reason_code: VatCitationEligibilityReasonCode;
  approved_scope: StandardRateVatApprovedScope | null;
  detail: string;
}

export function isQuarantinedStandardRateVatWork(workId: string): boolean {
  return QUARANTINED_STANDARD_RATE_VAT_WORK_IDS.has(workId);
}

export function isClearedStandardRateVatDecreeWork(workId: string): boolean {
  return CLEARED_VAT_DECREE_BY_WORK_ID.has(workId);
}

/**
 * Returns true ONLY for works governed by the Batch 2 Slice 1 standard-rate VAT citation rule:
 * RC §80, the 4 cleared standard-rate VAT decrees (RD 780/790/799/807), and quarantined VAT
 * reduction decrees (RD 646, RD 669..766).
 *
 * Returns false for zero-rated (§80/1), exempt (§81), PIT/CIT/SBT/G5, and all TaxRulings so
 * Batch 1 and non-standard-rate VAT citations stay 100% untouched.
 */
export function isStandardRateVatControlledWork(workId: string): boolean {
  return (
    workId === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id ||
    CLEARED_VAT_DECREE_BY_WORK_ID.has(workId) ||
    QUARANTINED_STANDARD_RATE_VAT_WORK_IDS.has(workId)
  );
}

/**
 * Resolves the exact Legal-cleared Royal Decree covering an ALREADY RESOLVED tax point ISO date
 * (`YYYY-MM-DD`). Returns `null` if no Legal-cleared decree covers the date (including `2017-11-15`
 * quarantined RD 646, `2022-06-15` quarantined gap, `2027-10-01` post-RD 807, or null/invalid date).
 */
export function resolveClearedVatDecreeForTaxPoint(
  resolvedTaxPointIso: string | null | undefined
): ClearedStandardRateVatDecreeSpec | null {
  if (!resolvedTaxPointIso || !/^\d{4}-\d{2}-\d{2}$/.test(resolvedTaxPointIso)) {
    return null;
  }
  for (const dec of CLEARED_STANDARD_RATE_VAT_DECREES) {
    if (resolvedTaxPointIso >= dec.effective_from && resolvedTaxPointIso <= dec.effective_to) {
      return dec;
    }
  }
  return null;
}

export function isTaxPointCoveredByClearedVatDecree(
  resolvedTaxPointIso: string | null | undefined
): boolean {
  return resolveClearedVatDecreeForTaxPoint(resolvedTaxPointIso) !== null;
}

/**
 * Shared eligibility check used across lexical retrieval, graph traversal, direct-date lookup,
 * and final citation binding.
 *
 * Enforces:
 * - exact `version_id` AND exact `passage_id` against the Legal-cleared Slice 1 allowlist
 * - approved citation scope (`CITATION_ONLY`)
 * - effective coverage against the resolved tax point (single or multi-tax-point)
 * - strict quarantine blocking for RD 646 & historical gap decrees
 */
export function evaluateVatCitationEligibility(input: {
  work_id: string;
  version_id: string;
  passage_id: string;
  resolved_tax_point_iso?: string | null;
  allowed_tax_point_isos?: ReadonlyArray<string> | null;
  /** When true (default), cleared decrees remain eligible during missing-tax-point date clarification. */
  allow_all_cleared_when_tax_point_missing?: boolean;
  /** Optional release_id; exact RC8/Slice-1 version_id & passage_id pinning applies to rel.B01.rc8, rel.B02.*, or unspecified releases. */
  release_id?: string | null;
}): VatCitationEligibilityDecision {
  const { work_id, version_id, passage_id } = input;
  const enforceExactSlice1Ids =
    !input.release_id ||
    input.release_id === "rel.B01.rc8" ||
    input.release_id.startsWith("rel.B02.");

  if (!isStandardRateVatControlledWork(work_id)) {
    return {
      eligible: true,
      controlled: false,
      reason_code: "NON_VAT_STANDARD_RATE_PASSTHROUGH",
      approved_scope: null,
      detail: "Work is outside standard-rate VAT decree control; passthrough preserved.",
    };
  }

  if (QUARANTINED_STANDARD_RATE_VAT_WORK_IDS.has(work_id)) {
    return {
      eligible: false,
      controlled: true,
      reason_code: "QUARANTINED_VAT_DECREE",
      approved_scope: null,
      detail: `Work '${work_id}' is QUARANTINED under ${SLICE1_ALLOWLIST_ID} and MUST NOT be cited or admitted into ranking/graph/binding.`,
    };
  }

  if (work_id === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id) {
    if (enforceExactSlice1Ids && version_id !== CLEARED_VAT_STATUTORY_FRAMEWORK.version_id) {
      return {
        eligible: false,
        controlled: true,
        reason_code: "UNAPPROVED_VAT_VERSION_ID",
        approved_scope: null,
        detail: `RC §80 version '${version_id}' is not the Legal-cleared Slice 1 version ('${CLEARED_VAT_STATUTORY_FRAMEWORK.version_id}').`,
      };
    }
    if (
      enforceExactSlice1Ids &&
      !CLEARED_VAT_STATUTORY_FRAMEWORK.cleared_passage_ids.has(passage_id)
    ) {
      return {
        eligible: false,
        controlled: true,
        reason_code: "UNAPPROVED_VAT_PASSAGE_ID",
        approved_scope: null,
        detail: `RC §80 passage '${passage_id}' is not in the Legal-cleared Slice 1 passage set (expected 'psg.1b1abb8e7e22df').`,
      };
    }
    return {
      eligible: true,
      controlled: true,
      reason_code: "CLEARED_STATUTORY_FRAMEWORK_RC80",
      approved_scope: CLEARED_VAT_STATUTORY_FRAMEWORK.approved_scope,
      detail: "Legal-cleared CITATION_ONLY statutory framework (RC §80 v1).",
    };
  }

  const clearedDecree = CLEARED_VAT_DECREE_BY_WORK_ID.get(work_id)!;
  if (enforceExactSlice1Ids && version_id !== clearedDecree.version_id) {
    return {
      eligible: false,
      controlled: true,
      reason_code: "UNAPPROVED_VAT_VERSION_ID",
      approved_scope: null,
      detail: `VAT decree '${work_id}' version '${version_id}' is not the Legal-cleared Slice 1 version ('${clearedDecree.version_id}').`,
    };
  }
  if (enforceExactSlice1Ids && !clearedDecree.cleared_passage_ids.has(passage_id)) {
    return {
      eligible: false,
      controlled: true,
      reason_code: "UNAPPROVED_VAT_PASSAGE_ID",
      approved_scope: null,
      detail: `VAT decree '${work_id}' passage '${passage_id}' is not in the Legal-cleared Slice 1 passage set for '${clearedDecree.version_id}'.`,
    };
  }

  const validMultiDates = (input.allowed_tax_point_isos || []).filter((d) =>
    /^\d{4}-\d{2}-\d{2}$/.test(d)
  );
  if (validMultiDates.length > 0) {
    const coversAny = validMultiDates.some(
      (iso) => iso >= clearedDecree.effective_from && iso <= clearedDecree.effective_to
    );
    if (!coversAny) {
      return {
        eligible: false,
        controlled: true,
        reason_code: "OUTSIDE_CLEARED_DECREE_EFFECTIVE_WINDOW",
        approved_scope: null,
        detail: `${clearedDecree.work_id} (${clearedDecree.effective_from}..${clearedDecree.effective_to}) does not cover any resolved tax point in [${validMultiDates.join(", ")}].`,
      };
    }
    return {
      eligible: true,
      controlled: true,
      reason_code: "CLEARED_VAT_DECREE_COVERS_TAX_POINT",
      approved_scope: clearedDecree.approved_scope,
      detail: `${clearedDecree.version_id} covers at least one resolved tax point in [${validMultiDates.join(", ")}].`,
    };
  }

  const singleIso =
    input.resolved_tax_point_iso && /^\d{4}-\d{2}-\d{2}$/.test(input.resolved_tax_point_iso)
      ? input.resolved_tax_point_iso
      : null;

  if (singleIso) {
    if (singleIso < clearedDecree.effective_from || singleIso > clearedDecree.effective_to) {
      return {
        eligible: false,
        controlled: true,
        reason_code: "OUTSIDE_CLEARED_DECREE_EFFECTIVE_WINDOW",
        approved_scope: null,
        detail: `${clearedDecree.work_id} (${clearedDecree.effective_from}..${clearedDecree.effective_to}) does not cover resolved tax point '${singleIso}'.`,
      };
    }
    return {
      eligible: true,
      controlled: true,
      reason_code: "CLEARED_VAT_DECREE_COVERS_TAX_POINT",
      approved_scope: clearedDecree.approved_scope,
      detail: `${clearedDecree.version_id} covers resolved tax point '${singleIso}'.`,
    };
  }

  if (input.allow_all_cleared_when_tax_point_missing === false) {
    return {
      eligible: false,
      controlled: true,
      reason_code: "OUTSIDE_CLEARED_DECREE_EFFECTIVE_WINDOW",
      approved_scope: null,
      detail: `No resolved tax point supplied; strict coverage check declines to admit ${clearedDecree.version_id}.`,
    };
  }

  return {
    eligible: true,
    controlled: true,
    reason_code: "CLEARED_VAT_DECREE_CONDITIONAL_DATE_MISSING",
    approved_scope: clearedDecree.approved_scope,
    detail: `No resolved tax point yet; ${clearedDecree.version_id} admitted strictly for conditional date clarification.`,
  };
}

/**
 * Shared graph-assertion eligibility check for both local packaged graph and live Neo4j runtime graph.
 * Archived source or graph edge match is NEVER approval to traverse or cite a quarantined/held VAT edge.
 */
export function isGraphAssertionEligibleForTraversal(input: {
  assertion_id: string;
  subject_work_id: string;
  object_work_id: string;
  predicate?: string | null;
  state?: string | null;
  verification_state?: string | null;
}): { eligible: boolean; reason: string | null } {
  if (input.state && input.state !== "ACCEPTED") {
    return { eligible: false, reason: `assertion state is '${input.state}' (expected ACCEPTED)` };
  }
  if (input.verification_state === "QUARANTINED") {
    return {
      eligible: false,
      reason: `assertion '${input.assertion_id}' is QUARANTINED in citation traceability view`,
    };
  }
  if (EXCLUDED_STANDARD_RATE_VAT_ASSERTION_IDS.has(input.assertion_id)) {
    return {
      eligible: false,
      reason: `assertion '${input.assertion_id}' is excluded/held under ${SLICE1_ALLOWLIST_ID}`,
    };
  }
  if (
    QUARANTINED_STANDARD_RATE_VAT_WORK_IDS.has(input.subject_work_id) ||
    QUARANTINED_STANDARD_RATE_VAT_WORK_IDS.has(input.object_work_id)
  ) {
    return {
      eligible: false,
      reason: `assertion '${input.assertion_id}' touches quarantined VAT work (${input.subject_work_id} -> ${input.object_work_id})`,
    };
  }
  return { eligible: true, reason: null };
}

/**
 * Enforces the Standard-Rate VAT Citation Order deterministically:
 *   1. Revenue Code §80 (`prov.th.rc.80`) FIRST (as statutory framework)
 *   2. The Legal-cleared Royal Decree covering `resolvedTaxPointIso` (or cleared VAT decrees in
 *      chronological order when spanning multiple resolved tax points)
 *   3. All other citations in their original relative order
 *
 * No-op (preserves exact input order) when neither `prov.th.rc.80` nor any cleared VAT decree is present.
 */
export function orderStandardRateVatCitations<T>(
  items: readonly T[],
  getWorkId: (item: T) => string,
  resolvedTaxPointIso?: string | null
): T[] {
  const hasStandardRateVatAuthority = items.some((item) => {
    const wid = getWorkId(item);
    return wid === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id || CLEARED_VAT_DECREE_BY_WORK_ID.has(wid);
  });
  if (!hasStandardRateVatAuthority) {
    return [...items];
  }
  const coveringDecree = resolveClearedVatDecreeForTaxPoint(resolvedTaxPointIso);
  const rankForWork = (wid: string): number => {
    if (wid === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id) return 0;
    if (coveringDecree && wid === coveringDecree.work_id) return 1;
    const dec = CLEARED_VAT_DECREE_BY_WORK_ID.get(wid);
    if (dec) return 2 + dec.decree_number / 10000;
    return 10;
  };
  return items
    .map((item, idx) => ({ item, idx, rank: rankForWork(getWorkId(item)) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.item);
}

/**
 * Builds the canonical uncovered-tax-point standard-rate VAT response message:
 * - Cites Revenue Code §80 (`ver.th.rc.80.v1`) strictly as statutory framework
 * - Explicitly states that the reduced rate CANNOT BE VERIFIED from the approved sources
 * - Does NOT substitute consolidated RD 646
 * - Does NOT borrow the nearest decree
 * - Does NOT infer 7% OR infer 10% from the evidence gap (no hardcoded future expiry assumption!)
 */
export function buildUncoveredStandardRateVatMessageTh(params: {
  taxPointIso: string;
  releaseId: string;
}): string {
  const isPostLastVerified = params.taxPointIso > CLEARED_VAT_COVERAGE_END_ISO;
  const periodReasonTh = isPostLastVerified
    ? `วันเกิดความรับผิดทางภาษีที่พิจารณา (${params.taxPointIso}) อยู่พ้นช่วงเวลาที่พระราชกฤษฎีกาฉบับสุดท้ายที่ผ่านการรับรองต้นฉบับครอบคลุม (ถึงวันที่ 30 กันยายน 2570 / 2027-09-30)`
    : `วันเกิดความรับผิดทางภาษีที่พิจารณา (${params.taxPointIso}) ไม่อยู่ในช่วงเวลาที่พระราชกฤษฎีกาที่ผ่านการรับรองต้นฉบับในคลังข้อมูลครอบคลุม (ช่วงที่ผ่านการรับรอง: 1 ตุลาคม 2566 – 30 กันยายน 2570 / 2023-10-01 ถึง 2027-09-30)`;

  return (
    `**กรอบกฎหมายแม่บท (ประมวลรัษฎากร มาตรา 80)**: ประมวลรัษฎากร มาตรา 80 กำหนดกรอบโครงสร้างอัตราภาษีมูลค่าเพิ่มและให้อำนาจตราพระราชกฤษฎีกาเพื่อลดอัตราภาษีมูลค่าเพิ่มเป็นการชั่วคราว\n\n` +
    `**ไม่สามารถยืนยันอัตราลดภาษีมูลค่าเพิ่มจากแหล่งข้อมูลที่ผ่านการรับรองได้สำหรับวันเกิดความรับผิด ${params.taxPointIso}**: ` +
    `${periodReasonTh} ในคลังข้อมูลที่ผ่านการรับรอง (${params.releaseId}, ชุด ${SLICE1_ALLOWLIST_ID}) ` +
    `ไม่พบพระราชกฤษฎีกาที่ผ่านการรับรองจากฝ่ายกฎหมายซึ่งครอบคลุมวันเกิดความรับผิดดังกล่าว ` +
    `ระบบจึงระงับการระบุอัตราภาษีและการคำนวณจำนวนภาษีมูลค่าเพิ่ม โดย **ไม่นำเอกสารฉบับรวมกฎหมาย พ.ร.ฎ. (ฉบับที่ 646) ที่ถูกกักกันมาใช้แทน ไม่หยิบยืมพระราชกฤษฎีกาช่วงเวลาใกล้เคียง และไม่สันนิษฐานหรืออนุมานอัตราภาษีใด ๆ (ไม่ว่าจะร้อยละ 7 หรือร้อยละ 10) จากช่องว่างของหลักฐาน**`
  );
}
