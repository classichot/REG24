/**
 * REG24 — Task F5: Grounded Legal Answering, Claim Ledger, Comparison & Missing-Fact Abstention Engine
 *
 * Implements:
 * - SH-12, SH-14, SH-16
 * - AT05, AT08, AT11, AT12, AT13
 * - B01-U01 .. B01-U10
 */

import { verifyClaimAgainstPassages } from "./answer-verification";
import { getDeployedGitCommit } from "./baseline";
import {
  applyFactDelta,
  buildStructuredCaseFactLedger,
  computeLedgerStateHash,
  isPartialMixedOrUnknownServiceUseCategory,
  VAT_RATE_VERIFIED_COVERAGE_START_ISO,
  type StructuredCaseFactLedger,
} from "./case-fact-ledger";
import {
  evaluateFactDeltaFailClosed,
  extractStructuredFactDeltaWithModel,
  hasCorrectionKeywords,
  shouldRunStructuredFactDelta,
  type FactDeltaAuditRecord,
  type MockFactDeltaExtractorFn,
} from "./fact-delta";
import {
  attachTraceableEnvelopeToGroundedAnswer,
  CLAIM_RULESET_VERSION,
  CLAIM_VERIFIER_VERSION,
  getUnifiedCitationLedgerView,
  hydratePostgresSourcesIntoStore,
  isNavigationOrBoilerplatePassageText,
  resolveVerifiedOfficialUrlForDoc,
  tryAnswerFromOnboardedCitationSources,
  verifyPinnedReleaseCorpusIntegrity,
} from "./claim-traceability-engine";
import {
  buildUncoveredStandardRateVatMessageTh,
  CLEARED_STANDARD_RATE_VAT_DECREES,
  CLEARED_VAT_COVERAGE_END_ISO,
  CLEARED_VAT_COVERAGE_START_ISO,
  CLEARED_VAT_STATUTORY_FRAMEWORK,
  evaluateVatCitationEligibility,
  isTaxPointCoveredByClearedVatDecree,
  orderStandardRateVatCitations,
  resolveClearedVatDecreeForTaxPoint,
} from "./vat-citation-eligibility";
import {
  buildPre2011DgVat105Clause21AbstentionMessageTh,
  DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM,
  evaluateSlice2ClauseTemporalEligibility,
} from "./b02-slice2-delta-overlay";
import { answerB03FormationWorkbenchQuery } from "./b03-slice1-formation-workbench";
import { answerB03AmendmentWorkbenchQuery } from "./b03-slice2-amendments-workbench";
import { loadSavedAnswerFromPostgres } from "./citation-postgres-store";
import {
  orderSiblingPassages,
  resolveClauseRetrievalContextForPassage,
} from "./clause-context-resolver";
import { isStrictSingleReleasePreviewMode } from "./projections";
import {
  buildGroundedPassagePack,
  draftGroundedLegalAnswerWithLlm,
  GROUNDED_LLM_PROMPT_VERSION,
  type GroundedLlmDraftResponse,
  type GroundedLlmSpecialConstraints,
  type GroundedThinkingLevel,
} from "./grounded-llm-drafter";
import { QueryStageTracer } from "./query-stage-tracer";
import { verifyAndRenderGroundedLlmDraft } from "./grounded-llm-verifier";
import type {
  RejectedCalculationDiagnosticDto,
  TraceablePublicationChannel,
} from "./citation-contracts";
import { isPassageCurrentlyAuthorizedAndActive } from "./evidence";
import { sha256Bytes, thaiDigitsToArabic } from "./identity";
import { analyzeLegalIssuesAndFacts } from "./legal-issue-fact-analyzer";
import { detectSourceSectionTyposSic, extractConditionsAndExceptions } from "./profiles/B01";
import {
  extractExplicitIdentifiersFromQuery,
  retrieveAuthorizedKnowledge,
  type RetrievalStrategy,
} from "./retrieval";
import {
  executeControlledGraphRetrievalMode,
  type ControlledGraphBackendMode,
} from "../graph/live-neo4j-runtime-graph";
import { getDefaultKnowledgeStore, type DurableKnowledgeStore } from "./store";
import {
  consultVatTaxFoundationLayer,
  loadIsolatedVatFoundationLedger,
} from "./tax-foundation-layer";
import {
  evaluateRulingTemporalApplicability,
  evaluateStatutoryVersionApplicability,
  formatAmendmentLedgerSummaryTh,
  normalizeBilingualQueryForRetrieval,
  parseQueryTemporalAndIntentContext,
  type StatutoryVersionEvaluationResult,
} from "./temporal-versioning";
import type {
  Actor,
  AnswerStatus,
  Assertion,
  ClaimLedgerItem,
  EvidenceCard,
  GroundedAnswer,
  Passage,
  QueryRequest,
} from "./contracts";

function extractPassageUnitIndex(p: Passage): number {
  const lastSeg = p.structural_path[p.structural_path.length - 1] || "";
  const m = lastSeg.match(/Unit\s+(\d+)/i);
  if (m) return Number(m[1]);
  if (p.real_locator.kind === "text_byte_offset") return p.real_locator.byte_start ?? 0;
  return 0;
}

function reassembleOrderedSectionUnits(
  seed: Passage,
  releasePassages: Passage[],
  freshState: ReturnType<DurableKnowledgeStore["getState"]>,
  actor: Actor
): Passage[] {
  const sectionPrefix = seed.structural_path.slice(0, -1).join(" > ");
  const filteredUnits = releasePassages.filter(
    (p) =>
      p.work_id === seed.work_id &&
      p.version_id === seed.version_id &&
      p.extraction_id === seed.extraction_id &&
      p.statement_role === seed.statement_role &&
      p.structural_path.slice(0, -1).join(" > ") === sectionPrefix &&
      isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
  );
  const hasAdjacentLinks = filteredUnits.some(
    (p) => Boolean(p.adjacent_ids?.previous_id || p.adjacent_ids?.next_id)
  );
  const rawUnits = hasAdjacentLinks
    ? orderSiblingPassages(filteredUnits)
    : filteredUnits.sort(
        (a, b) =>
          extractPassageUnitIndex(a) - extractPassageUnitIndex(b) ||
          a.passage_id.localeCompare(b.passage_id)
      );
  const nonBoilerplate = rawUnits.filter((u) => !isNavigationOrBoilerplatePassageText(u.exact_text));
  if (nonBoilerplate.length > 0) return nonBoilerplate;
  return rawUnits.length > 0 ? rawUnits : [seed];
}

/**
 * Narrows supporting passage chunks of large multi-chunk statutes/schedules (e.g., §42, §48, §50,
 * Stamp Duty Schedule, RD 342, DG VAT 105) to ONLY the chunks relevant to the cited clauses in the
 * claim, preventing unrelated subsections (e.g., travel allowances, rice farmers, land lease/guarantee)
 * or website navigation chunks from polluting supporting evidence.
 */
function selectRelevantPassagesForClaimWork(
  workId: string,
  candidates: Passage[],
  claimStatementTh: string
): Passage[] {
  const clean = candidates.filter((p) => !isNavigationOrBoilerplatePassageText(p.exact_text));
  const pool = clean.length > 0 ? clean : candidates;
  if (pool.length <= 1) return pool;

  const patterns: RegExp[] = [];
  if (workId === "prov.th.rc.42") {
    if (/\(26\)|26/.test(claimStatementTh)) patterns.push(/\(26\)/);
    if (/\(27\)|27/.test(claimStatementTh)) patterns.push(/\(27\)/);
    if (/\(28\)|28/.test(claimStatementTh)) patterns.push(/\(28\)/);
    if (/\(10\)|มรดก/.test(claimStatementTh)) patterns.push(/\(10\)/);
  } else if (workId === "prov.th.rc.48") {
    if (/\(4\/1\)|4\/1/.test(claimStatementTh)) patterns.push(/\(4\/1\)/);
    if (/\(6\)/.test(claimStatementTh)) patterns.push(/(?:^|\n)\s*\(6\)/);
    if (/\(7\)/.test(claimStatementTh)) patterns.push(/(?:^|\n)\s*\(7\)/);
    if (
      /\(4\)|165|ซื้อ|มรดก|ถือครอง|วิธีหักค่าใช้จ่าย|หักค่าใช้จ่าย|อสังหาริมทรัพย์|ที่ดิน|ห้องชุด|อาคาร|41\s*ทวิ|50\s*\(5\)|50\s*\(6\)/.test(
        claimStatementTh
      )
    ) {
      patterns.push(/\(4\)\s*ผู้มีเงินได้จะเลือกเสียภาษี|ทางอื่นนอกจาก\s*\(ก\)|ฉบับที่\s*165/);
    }
  } else if (workId === "prov.th.rc.50") {
    const immovableWhtContext =
      /อสังหาริมทรัพย์|ที่ดิน|ห้องชุด|คอนโด|อาคาร|บ้าน|มรดก|ซื้อ|ถือครอง|หักค่าใช้จ่าย|165|41\s*ทวิ|42\s*\(26\)|บุตร/.test(
        claimStatementTh
      );
    if (/\(6\)/.test(claimStatementTh) || immovableWhtContext) {
      patterns.push(/(?:-->\s*|^|\n\s*)\(6\)\s*ในกรณี/);
    }
    if (/\(5\)/.test(claimStatementTh) || immovableWhtContext) {
      patterns.push(/(?:-->\s*|^|\n\s*)\(5\)\s*ในกรณี/);
    }
    if (/มาตรา\s*(?:40|50)\s*\(1\)|เงินเดือน|ค่าจ้าง|โอนเงินสด|ผ่านธนาคาร/.test(claimStatementTh)) {
      patterns.push(/(?:-->\s*|^|\n\s*)\([12]\)/);
    }
  } else if (workId === "prov.th.rc.40") {
    if (/\(8\)/.test(claimStatementTh)) patterns.push(/\(8\)/);
    if (/\(1\)|\(2\)/.test(claimStatementTh)) patterns.push(/\(1\)|\(2\)/);
    if (/\(4\)/.test(claimStatementTh)) patterns.push(/\(4\)/);
  } else if (workId === "sched.th.rc.stamp_duty") {
    if (/ใบรับ|28|ขายอสังหาริมทรัพย์|โอน/.test(claimStatementTh)) patterns.push(/28\.|ใบรับ/);
    if (/จ้างทำของ|ลักษณะแห่งตราสาร\s*4/.test(claimStatementTh)) patterns.push(/4\.\s*จ้างทำของ/);
    if (/กู้ยืมเงิน|ลักษณะแห่งตราสาร\s*5/.test(claimStatementTh)) patterns.push(/5\.\s*กู้ยืมเงิน/);
    if (/เช่าที่ดิน|ลักษณะแห่งตราสาร\s*1/.test(claimStatementTh)) patterns.push(/1\.\s*เช่าที่ดิน/);
  } else if (workId === "subreg.th.rc.royal_decree.342") {
    patterns.push(/มาตรา\s*4|\(6\)|\(ข\)|\(ค\)|\(ง\)|มาตรา\s*2/);
  } else if (workId === "subreg.th.rd.dg_vat.28") {
    const priorityOrder = [
      "clause_2",
      "clause_5",
      "clause_1",
      "clause_3_and_4",
      "commencement_and_issuance",
      "title_and_preamble",
    ];
    const rankOf = (pid: string): number => {
      const idx = priorityOrder.findIndex((k) => pid.endsWith(`.${k}`));
      return idx >= 0 ? idx : 50;
    };
    return [...pool].sort((a, b) => rankOf(a.passage_id) - rankOf(b.passage_id));
  } else if (workId === "subreg.th.rd.dg_vat.105") {
    const asksSpecialSubclause =
      /ต่อเรือ|ซ่อมแซมอากาศยาน|ประกันวินาศภัย|เขตปลอดอากร|ศุลกากร|นิคมอุตสาหกรรม/.test(
        claimStatementTh
      );
    if (!asksSpecialSubclause) {
      // Row 37 guarantee: for services used abroad / partly used abroad, ALWAYS prioritize
      // Clause 2(1) (`clause_2_chapeau_and_item_1`) AND full Clause 3 (`clause_3` payment-evidence
      // condition including no-compensation exception) ahead of shipping/insurance/FZ subclauses!
      const priorityOrder = [
        "clause_2_chapeau_and_item_1",
        "clause_3",
        "title_and_preamble",
        "commencement_and_issuance",
      ];
      const rankOf = (pid: string): number => {
        const idx = priorityOrder.findIndex((k) => pid.endsWith(`.${k}`));
        return idx >= 0 ? idx : 50;
      };
      const prioritized = [...pool].sort((a, b) => rankOf(a.passage_id) - rankOf(b.passage_id));
      return prioritized;
    }
    patterns.push(/ข้อ\s*2|ข้อ\s*3|ข้อ\s*4|หลักฐานแสดงการชำระราคา|ต่างประเทศ|ร้อยละ\s*0/);
  } else if (workId === "subreg.th.rd.dg_vat.181") {
    const priorityOrder = ["clause_1", "clause_2_and_issuance", "title_and_preamble"];
    const rankOf = (pid: string): number => {
      const idx = priorityOrder.findIndex((k) => pid.endsWith(`.${k}`));
      return idx >= 0 ? idx : 50;
    };
    return [...pool].sort((a, b) => rankOf(a.passage_id) - rankOf(b.passage_id));
  } else if (workId === "prov.th.rc.47") {
    patterns.push(/60,000|30,000|120,000|บิดามารดา|คนพิการ|บริจาค/);
  } else if (/^subreg\.th\.rc\.royal_decree\.(780|790|799|807)$/.test(workId)) {
    patterns.push(/6\.3|หกจุดสาม|มาตรา\s*4/);
  }

  if (patterns.length === 0) return pool;
  const narrowed = pool.filter((p) => patterns.some((re) => re.test(p.exact_text)));
  if (narrowed.length === 0) return pool;
  // For multi-chunk Revenue Code sections (§40, §42, §48, §50), always retain the section-header chunk
  // (`pool[0]`) alongside the matching subsection chunk(s) so statutory section identifiers (`มาตรา XX`)
  // remain verifiable in the cited passages while excluding unrelated middle chunks!
  if (workId.startsWith("prov.th.rc.")) {
    const withHeader = [pool[0], ...narrowed.filter((p) => p.passage_id !== pool[0].passage_id)];
    return withHeader;
  }
  return narrowed;
}

/**
 * Generalized Unrelated-Ruling Rejection Guard:
 * Prevents an unrelated TaxRuling (e.g., export of shoes for a service query, severance pay §48(5)
 * for a family gift query, SBT ruling for a gratuitous gift, or export VAT ruling for a domestic
 * service) from being promoted as the sole primary authority merely due to lexical keyword overlap.
 */
function isTaxRulingDomainIncompatibleWithQuery(
  questionText: string,
  rulingWorkTitle: string,
  rulingText: string
): boolean {
  const q = thaiDigitsToArabic(questionText);
  const r = `${rulingWorkTitle} ${rulingText}`;

  // 1. Service query must NEVER be answered by an export-of-goods ruling (e.g. shoes/merchandise)
  const qIsService = /ให้บริการ|ค่าบริการ|ซอฟต์แวร์|ที่ปรึกษา|ออกแบบระบบ/.test(q) && !/ส่งออกสินค้า|ส่งออกรองเท้า/.test(q);
  const rIsGoodsExportOnly = /ส่งออกรองเท้า|ส่งออกสินค้า|ตัวอย่างสินค้า/.test(r) && !/ประกาศอธิบดี[^\n]{0,30}105|มาตรา\s*80\/1\s*\(2\)/.test(r);
  if (qIsService && rIsGoodsExportOnly) return true;

  // 2. Purely domestic service VAT query must NEVER be answered solely by a cross-border/export-service ruling
  const qIsDomesticServiceVat =
    /ภาษีมูลค่าเพิ่ม|VAT/i.test(q) &&
    /ใช้บริการทั้งหมดในประเทศไทย|ลูกค้าในกรุงเทพมหานคร|ลูกค้าในประเทศไทย/.test(q) &&
    !/ต่างประเทศ|ส่งออก|สิงคโปร์|ญี่ปุ่น|ร้อยละ\s*0/.test(q);
  const rIsExportServiceRuling = /มาตรา\s*80\/1\s*\(2\)|ประกาศอธิบดี[^\n]{0,30}105/.test(r);
  if (qIsDomesticServiceVat && rIsExportServiceRuling) return true;

  // 3. Family gift / support transfer query must NEVER be answered by an employment severance (§48(5)) or SBT ruling
  const qIsGiftOrSupport =
    /(?:ให้โดยเสน่หา|โดยไม่มีค่าตอบแทน|ค่าอุปการะเลี้ยงดู|ของขวัญ|ยกที่ดิน|ยกห้องชุด|ยกอาคาร|โอนที่ดิน|โอนเงินสดให้)/.test(q) &&
    !/ออกจากงาน|เลิกจ้าง|ค่าชดเชย|ภาษีธุรกิจเฉพาะ/.test(q);
  const rIsSeveranceOrSbt =
    /มาตรา\s*48\s*\(5\)|เลิกสัญญาจ้าง|เงินชดเชยตามกฎหมายแรงงาน|เพราะเหตุออกจากงาน|มาตรา\s*91\/2|ภาษีธุรกิจเฉพาะ/.test(r);
  if (qIsGiftOrSupport && rIsSeveranceOrSbt) return true;

  return false;
}

function findOrderedRequesterUnitsForWork(
  seedOfficial: Passage,
  releasePassages: Passage[],
  freshState: ReturnType<DurableKnowledgeStore["getState"]>,
  actor: Actor
): Passage[] {
  return releasePassages
    .filter(
      (p) =>
        p.work_id === seedOfficial.work_id &&
        p.version_id === seedOfficial.version_id &&
        p.extraction_id === seedOfficial.extraction_id &&
        p.statement_role.startsWith("requester_") &&
        isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
    )
    .sort(
      (a, b) =>
        extractPassageUnitIndex(a) - extractPassageUnitIndex(b) ||
        a.passage_id.localeCompare(b.passage_id)
    );
}

function ensureEvidenceCardsForPassages(
  passagesToEnsure: Passage[],
  liveEvidenceCards: EvidenceCard[],
  freshState: ReturnType<DurableKnowledgeStore["getState"]>,
  acceptedAssertions: Assertion[]
): void {
  const existingIds = new Set(liveEvidenceCards.map((ec) => ec.passage_id));
  for (const p of passagesToEnsure) {
    if (existingIds.has(p.passage_id)) continue;
    existingIds.add(p.passage_id);
    const work = freshState.works[p.work_id];
    const ver = freshState.versions[p.version_id];
    const art = freshState.artifacts[p.real_locator.artifact_id];
    const relatedProvisions = acceptedAssertions
      .filter(
        (a) =>
          a.subject === p.work_id &&
          (a.predicate === "INTERPRETS" ||
            a.predicate === "CITES" ||
            a.predicate === "MADE_UNDER" ||
            a.predicate === "AMENDS" ||
            a.predicate === "REPEALS" ||
            a.predicate === "ISSUED_BY")
      )
      .map((a) => {
        const targetWork = freshState.works[a.object];
        return {
          work_id: a.object,
          label: targetWork?.title_th || a.object,
          predicate: a.predicate,
          resolved: Boolean(targetWork || a.object_type === "Agency"),
        };
      });
    const resolvedCardOrigin = resolveVerifiedOfficialUrlForDoc(
      p.work_id,
      p.real_locator.origin_uri
    );
    const normalizedLocator =
      resolvedCardOrigin && resolvedCardOrigin !== p.real_locator.origin_uri
        ? { ...p.real_locator, origin_uri: resolvedCardOrigin }
        : p.real_locator;
    liveEvidenceCards.push({
      passage_id: p.passage_id,
      work_id: p.work_id,
      version_id: p.version_id,
      official_identifier:
        work?.official_identifiers[0]?.normalized || work?.title_th || p.work_id,
      title_th: work?.title_th || p.contextualized_header,
      authority_type: work?.type || "TaxRuling",
      authenticity_status: art?.authenticity_status || "verified_corpus_mirror",
      is_derivative: Boolean(art?.is_derivative),
      statement_role: p.statement_role,
      issue_or_effective_date:
        ver?.decision_date || ver?.publication_date || ver?.legal_applicability?.[0]?.valid_from || null,
      raw_date_text: ver?.raw_date_text || null,
      exact_excerpt: p.exact_text,
      retrieval_context: resolveClauseRetrievalContextForPassage(freshState, p),
      locator: normalizedLocator,
      related_provisions: relatedProvisions,
    });
  }
}

function detectMissingFactSignals(question: string): string[] {
  const questions: string[] = [];
  const unknownMatches =
    question.match(
      /(?:โดยไม่ทราบว่า|ยังไม่ทราบว่า|ไม่ทราบข้อเท็จจริงว่า|โดยไม่ระบุว่า|ไม่ระบุว่า|ยังไม่ชัดเจนว่า|ไม่มีข้อมูลว่า|ยังไม่มีข้อมูลเรื่อง)([^?。\n]+)/g
    ) || [];
  for (const m of unknownMatches) {
    const cleaned = m
      .replace(
        /^(?:โดยไม่ทราบว่า|ยังไม่ทราบว่า|ไม่ทราบข้อเท็จจริงว่า|โดยไม่ระบุว่า|ไม่ระบุว่า|ยังไม่ชัดเจนว่า|ไม่มีข้อมูลว่า|ยังไม่มีข้อมูลเรื่อง)\s*/,
        ""
      )
      .trim();
    if (cleaned) {
      questions.push(`กรุณายืนยันข้อเท็จจริงสำคัญ: ${cleaned}`);
    }
  }
  const enUnknownMatches =
    question.match(
      /\b(?:without\s+(?:knowing|specifying|stating)\s+whether|it\s+is\s+(?:unknown|unclear)\s+whether)([^?.\n]+)/gi
    ) || [];
  for (const em of enUnknownMatches) {
    const cleanedEn = em
      .replace(
        /^(?:without\s+(?:knowing|specifying|stating)\s+whether|it\s+is\s+(?:unknown|unclear)\s+whether)\s*/i,
        ""
      )
      .trim();
    if (cleanedEn) {
      questions.push(`กรุณายืนยันข้อเท็จจริงชี้ขาด (Please clarify decisive fact): ${cleanedEn}`);
    }
  }
  return questions;
}

/**
 * Resolves multi-turn follow-up context (`req.conversation_history`) so follow-up questions
 * ("แล้วถ้าเปลี่ยนข้อเท็จจริงเป็น...", "แล้วถ้ารอบบัญชีเริ่ม 1 ม.ค. 2562 ล่ะ", "หากมีเจตนาหลีกเลี่ยงภาษีล่ะ")
 * retain the anchor provision/ruling/topic from prior turns while strictly evaluating the NEW turn's
 * changed facts, exceptions, and applicable dates without guessing!
 */
function resolveMultiTurnFollowUpRequest(req: QueryRequest): {
  effectiveReq: QueryRequest;
  followUpAssumptions: string[];
} {
  const history = (req.conversation_history || []).filter(
    (t) => t && typeof t.content === "string" && t.content.trim().length > 0
  );
  if (history.length === 0) {
    return { effectiveReq: req, followUpAssumptions: [] };
  }

  const qNorm = thaiDigitsToArabic(req.question);
  const currentHasExplicitLawRef =
    /(?:กค\s*0\d{3}\s*\/\s*\d+|มาตรา\s*\d+|พระราชกฤษฎีกา|คำสั่งกรมสรรพากร\s*ที่\s*ท\.ป\.|\bsection\s+\d+)/i.test(
      qNorm
    );
  const currentHasOutOfScopeDomain =
    /(พระราชบัญญัติคุ้มครองแรงงาน|กฎหมายแรงงาน|ประมวลกฎหมายอาญา|พระราชบัญญัติประกันสังคม|พระราชบัญญัติล้มละลาย|พิกัดอัตราศุลกากร)/.test(
      qNorm
    );
  if (currentHasOutOfScopeDomain) {
    return { effectiveReq: req, followUpAssumptions: [] };
  }

  const anchorTokens = new Set<string>();
  let carriedDate: string | null = null;
  for (const turn of history) {
    // CRITICAL ARCHITECTURAL FIX (WS5 / VAt2): Extract anchor law identifiers and topics STRICTLY from `user` turns!
    // Never carry assistant-drafted citations (e.g. Turn 1 `พ.ร.ฎ. ฉบับที่ 799` or `กค` rulings) into Turn 2's question!
    if (turn.role !== "user") {
      continue;
    }
    const tNorm = thaiDigitsToArabic(turn.content);
    const rulings = tNorm.match(/กค\s*0\d{3}\s*\/\s*\d+/g) || [];
    for (const r of rulings) anchorTokens.add(r.replace(/\s+/g, " ").trim());
    const sections =
      tNorm.match(
        /มาตรา\s*\d+(?:\/\d+)?(?:\s*(?:อัฏฐารส|สัตตรส|เอกาทศ|ทวาทศ|ปัณรส|จตุทศ|เตรส|โสฬส|ทวิ|ตรี|จัตวา|เบญจ|ฉ|สัตต|อัฏฐ))?(?:\s*\(\d+\))?/g
      ) || [];
    for (const s of sections) anchorTokens.add(s.replace(/\s+/g, " ").trim());
    const enSections =
      tNorm.match(/\bSection\s+\d+(?:\/\d+)?(?:\s*(?:bis|ter|quarter))?(?:\s*\(\d+\))?/gi) || [];
    for (const es of enSections) anchorTokens.add(es.trim());
    const tpOrders = tNorm.match(/(?:ท\.ป\.|ป\.)\s*\d+\/\d+(?:\s*ข้อ\s*\d+)?/g) || [];
    for (const tp of tpOrders) anchorTokens.add(tp.trim());
    const rdDecrees = tNorm.match(/พระราชกฤษฎีกา[^,\n?]{0,35}?ฉบับที่\s*\d+/g) || [];
    for (const rd of rdDecrees) anchorTokens.add(rd.trim());
    const keyTopics =
      tNorm.match(
        /(?:ภาษีมูลค่าเพิ่ม|อัตราร้อยละ\s*0|ส่งออกบริการ|ใช้บริการในต่างประเทศ|หักภาษี\s*ณ\s*ที่จ่าย|หมายเรียก|บริจาคสถานศึกษา|รายจ่ายต้องห้าม|ภาษีธุรกิจเฉพาะ|อากรแสตมป์|ภาษีเงินได้นิติบุคคล|ภาษีเงินได้บุคคลธรรมดา)/g
      ) || [];
    for (const kt of keyTopics) anchorTokens.add(kt.trim());
    if (turn.applicable_date) {
      carriedDate = turn.applicable_date;
    }
  }

  const followUpAssumptions: string[] = [];
  let effectiveQuestion = req.question;
  if (!currentHasExplicitLawRef && anchorTokens.size > 0) {
    const anchorSummary = Array.from(anchorTokens).slice(0, 4).join(" · ");
    effectiveQuestion = `${req.question} (อ้างอิงบริบทคำถามต่อเนื่องเกี่ยวกับ ${anchorSummary})`;
    followUpAssumptions.push(
      `วิเคราะห์ต่อเนื่องจากประเด็นข้อกฎหมายในบทสนทนาก่อนหน้า: ${anchorSummary}`
    );
  }

  const currentTemporal = parseQueryTemporalAndIntentContext({
    question: req.question,
    applicableDate: req.applicable_date ?? null,
    explicitRulingIds: [],
  });
  let effectiveApplicableDate = req.applicable_date ?? null;
  if (!effectiveApplicableDate && !currentTemporal.has_any_temporal_anchor && carriedDate) {
    effectiveApplicableDate = carriedDate;
    followUpAssumptions.push(
      `คงกรอบวันที่อ้างอิงต่อเนื่องจากคำถามก่อนหน้า (${carriedDate}) เนื่องจากคำถามต่อเนื่องไม่ได้เปลี่ยนแปลงช่วงเวลา`
    );
  }

  return {
    effectiveReq: {
      ...req,
      question: effectiveQuestion,
      applicable_date: effectiveApplicableDate,
    },
    followUpAssumptions,
  };
}

/**
 * Detects when a question (or follow-up with changed facts) explicitly introduces a factual
 * disqualifier that fails a mandatory condition in the retrieved statutory/ruling text.
 */
function buildChangingFactDisqualifierNotice(
  question: string,
  fullOfficialText: string,
  primaryIdLabel: string
): string | null {
  const qNorm = thaiDigitsToArabic(question);
  const srcNorm = thaiDigitsToArabic(fullOfficialText);

  // Case 1: Export of services VAT 0% (Section 80/1(2)) where user changes fact to partial/any usage in Thailand!
  const requiresStrictlyAbroad =
    /(?:ใช้บริการนั้นในต่างประเทศ|ไม่มีการใช้บริการ.*ในราชอาณาจักร|มิได้นำบริการ.*มาใช้ในประเทศไทย|ในต่างประเทศเพียงอย่างเดียว)/.test(
      srcNorm
    ) || /80\/1/.test(srcNorm);
  const userStatesUsedInThailand =
    /(?:ใช้(?:บริการ|งาน|ซอฟต์แวร์|ผลของ(?:การให้)?บริการ)?(?:นั้น)?ใน(?:ประเทศไทย|ราชอาณาจักร|ไทย)|นำ[^\n?]{0,40}?กลับมา(?:ใช้|ให้[^\n?]{0,30}?ใน(?:ประเทศไทย|ราชอาณาจักร|ไทย)ใช้)|ให้(?:สำนักงาน)?(?:สาขา|บริษัทย่อย)?ใน(?:ประเทศไทย|ราชอาณาจักร|ไทย)ใช้)/.test(
      qNorm
    ) && !/(?:ไม่มีการ|มิได้|ไม่ได้)[^,\n]{0,20}ใน(?:ประเทศไทย|ราชอาณาจักร|ไทย)/.test(qNorm);

  if (requiresStrictlyAbroad && userStatesUsedInThailand) {
    return (
      `**ผลของการเปลี่ยนแปลงข้อเท็จจริงต่อเงื่อนไขกฎหมาย (\`CONDITIONAL\` — ขาดเงื่อนไขการใช้บริการในต่างประเทศทั้งหมด)**:\n` +
      `ข้อเท็จจริงที่ระบุว่ามีการนำบริการหรือผลของบริการกลับมาใช้ในประเทศไทย (แม้เพียงบางส่วน) **ไม่เข้าเงื่อนไขการได้รับสิทธิเสียภาษีมูลค่าเพิ่มในอัตราร้อยละ 0** ตามหลักเกณฑ์ที่ปรากฏใน \`${primaryIdLabel}\` ซึ่งกำหนดให้ต้องเป็นการให้บริการที่กระทำในราชอาณาจักรและได้มีการใช้บริการนั้นในต่างประเทศเท่านั้น (ไม่มีการใช้บริการในราชอาณาจักร)`
    );
  }

  // Case 2: Section 19 summons extension when fraud/evasion suspicion or tax refund necessity is triggered!
  const isSection19Context = /มาตรา\s*19/.test(srcNorm) && /ไม่เกิน\s*5\s*ปี/.test(srcNorm);
  const userAsksEvasionException =
    /(?:เจตนาหลีกเลี่ยงภาษี|หลีกเลี่ยงภาษีอากร|ขอคืนภาษี|ขยายเวลาออกหมายเรียก)/.test(qNorm);
  if (isSection19Context && userAsksEvasionException) {
    return (
      `**ผลการปรับใช้ข้อยกเว้นตามประมวลรัษฎากร มาตรา 19 (กรณีมีเหตุอันควรสงสัยว่าเจตนาหลีกเลี่ยงภาษีอากร / เพื่อประโยชน์ในการคืนภาษี)**:\n` +
      `เมื่อข้อเท็จจริงเข้าข้อยกเว้นตาม \`${primaryIdLabel}\` โดยปรากฏหลักฐานหรือมีเหตุอันควรสงสัยว่าผู้ยื่นรายการมีเจตนาหลีกเลี่ยงภาษีอากร (หรือเป็นกรณีจำเป็นเพื่อประโยชน์ในการคืนภาษีอากร) **อธิบดีกรมสรรพากรมีอำนาจอนุมัติให้ขยายเวลาการออกหมายเรียกเกินกว่า 2 ปีได้ แต่ต้องไม่เกิน 5 ปีนับแต่วันที่ได้ยื่นรายการ** (ทั้งนี้ กรณีขยายเพื่อประโยชน์ในการคืนภาษีอากรให้ขยายได้ไม่เกินกำหนดเวลาตามที่มีสิทธิขอคืนภาษีอากร)`
    );
  }

  return null;
}

const AGENCY_LABELS_TH: Record<string, string> = {
  "reg.th.parliament": "รัฐสภา / ฝ่ายนิติบัญญัติ (reg.th.parliament)",
  "reg.th.cabinet": "คณะรัฐมนตรี / ฝ่ายบริหาร (reg.th.cabinet)",
  "reg.th.mof": "กระทรวงการคลัง (reg.th.mof)",
  "reg.th.rd": "กรมสรรพากร (reg.th.rd)",
  "reg.th.customs": "กรมศุลกากร (reg.th.customs)",
  "reg.th.excise": "กรมสรรพสามิต (reg.th.excise)",
  "reg.th.ocs": "สำนักงานคณะกรรมการกฤษฎีกา (reg.th.ocs)",
  "reg.th.opm": "สำนักนายกรัฐมนตรี (reg.th.opm)",
  "reg.th.moi": "กระทรวงมหาดไทย (reg.th.moi)",
};

function buildSingleAnswerPremiseAndOperativeSummary(params: {
  question: string;
  mode?: QueryRequest["mode"];
  primaryWorkId: string;
  primaryWorkType: string;
  primaryTitleTh: string;
  primaryIdLabel: string;
  fullOfficialText: string;
  hasSection19Proviso: boolean;
}): string[] {
  const notes: string[] = [];
  const qNorm = thaiDigitsToArabic(params.question).replace(/\s+/g, " ");
  const bodyNorm = thaiDigitsToArabic(params.fullOfficialText).replace(/\s+/g, " ");
  const titleNorm = thaiDigitsToArabic(params.primaryTitleTh).replace(/\s+/g, " ");

  // S-3 Premise Check: Question presupposes income-tax exemption under Royal Decree 244 s.3(5), when RD 244 s.3(5) subjects commercial sale / ขายฝาก to Specific Business Tax
  if (
    /ยกเว้นภาษีเงินได้/.test(qNorm) &&
    /ฉบับที่\s*244/.test(qNorm) &&
    /อยู่ในบังคับต้องเสียภาษีธุรกิจเฉพาะ/.test(bodyNorm)
  ) {
    notes.push(
      `**ข้อสังเกตความคลาดเคลื่อนของสมมติฐานในคำถาม**: คำถามกล่าวถึง *"การยกเว้นภาษีเงินได้ตามพระราชกฤษฎีกา ฉบับที่ 244 มาตรา 3 (5)"* แต่แท้จริงแล้ว **มาตรา 3(5) แห่งพระราชกฤษฎีกาฯ (ฉบับที่ 244) พ.ศ. 2534 มิใช่บทบัญญัติยกเว้นภาษีเงินได้** หากเป็นบทบัญญัติที่กำหนดให้การขายอสังหาริมทรัพย์ที่ผู้ขายมีไว้ในการประกอบกิจการ (รวมถึงการขายฝากที่ดิน) เข้าลักษณะเป็นการขายเป็นทางค้าหรือหากำไร ซึ่ง **อยู่ในบังคับต้องเสียภาษีธุรกิจเฉพาะตามมาตรา 91/2(6)** และบริษัทยังต้องนำรายได้มารวมคำนวณกำไรสุทธิเพื่อเสียภาษีเงินได้นิติบุคคลตามมาตรา 65 แห่งประมวลรัษฎากรด้วย`
    );
  } else if (
    /การขาย/.test(qNorm) &&
    !/การนำเข้า/.test(qNorm) &&
    params.primaryWorkType === "TaxRuling" &&
    /กรณีการนำเข้า/.test(titleNorm)
  ) {
    notes.push(
      `**ข้อสังเกตความคลาดเคลื่อนของสมมติฐานในคำถาม**: คำถามกล่าวถึง *"การขาย"* แต่หนังสือตอบข้อหารือ \`${params.primaryIdLabel}\` วินิจฉัยเฉพาะกรณี **การนำเข้าสินค้าจากต่างประเทศ**`
    );
  }

  // S-4 Concise 1-3 line grounded operative summary before statutory / substantive ruling blocks
  if (params.primaryWorkId === "prov.th.rc.65_ตรี") {
    notes.push(
      `**สรุปหลักเกณฑ์สำคัญตามแหล่งอ้างอิง**: ประมวลรัษฎากร มาตรา 65 ตรี กำหนดรายการรายจ่ายต้องห้าม (1)–(20) ที่ไม่ให้นำมาหักในการคำนวณกำไรสุทธิของบริษัทหรือห้างหุ้นส่วนนิติบุคคล (เช่น เงินสำรองนอกเกณฑ์ที่กำหนด รายจ่ายส่วนตัว/การกุศลเกินเพดานที่กฎหมายอนุญาต ค่ารับรองเกินเกณฑ์กฎกระทรวง รายจ่ายอันมีลักษณะเป็นการลงทุน เบี้ยปรับ/เงินเพิ่ม/ภาษีเงินได้นิติบุคคล รายจ่ายที่มิใช่เพื่อหากำไรหรือเพื่อกิจการโดยเฉพาะ และรายจ่ายที่พิสูจน์ผู้รับไม่ได้) ทั้งนี้ ตัวบทด้านล่างเป็นตัวบทรวมแก้ไขเพิ่มเติมฉบับปัจจุบัน โดยวันเริ่มใช้บังคับของแต่ละอนุมาตราเป็นไปตามหมายเหตุแก้ไขเพิ่มเติมท้ายอนุมาตรานั้น`
    );
  } else if (params.primaryWorkId === "prov.th.rc.47_ทวิ") {
    notes.push(
      `**สรุปหลักเกณฑ์สำคัญตามแหล่งอ้างอิง**: ผู้มีเงินได้ซึ่งมีภูมิลำเนาอยู่ในประเทศไทยหรือเป็นผู้อยู่ในประเทศไทย ที่ได้รับเงินปันผลหรือเงินส่วนแบ่งของกำไรตามมาตรา 40 (4) (ข) จากบริษัทหรือห้างหุ้นส่วนนิติบุคคลที่ตั้งขึ้นตามกฎหมายไทย (เฉพาะส่วนที่จ่ายจากกำไรสุทธิที่ได้เสียภาษีเงินได้นิติบุคคลแล้ว) มีสิทธิได้รับเครดิตภาษีเงินปันผลคำนวณตามอัตรา \`อัตราภาษีเงินได้นิติบุคคล / (100 - อัตราภาษีเงินได้นิติบุคคล)\` คูณด้วยเงินปันผลที่ได้รับ โดยต้องนำเครดิตภาษีมารวมเป็นเงินได้พึงประเมินตามมาตรา 48 ก่อนหักออกจากภาษีที่ต้องเสีย`
    );
  } else if (params.primaryWorkId === "prov.th.rc.70") {
    notes.push(
      `**สรุปหลักเกณฑ์สำคัญตามแหล่งอ้างอิง**: กรณีบริษัทหรือห้างหุ้นส่วนนิติบุคคลที่ตั้งขึ้นตามกฎหมายต่างประเทศและ **มิได้ประกอบกิจการในประเทศไทย** ได้รับเงินได้พึงประเมินตามมาตรา 40 (2) (3) (4) (5) หรือ (6) ที่จ่ายจากหรือในประเทศไทย ผู้จ่ายเงินได้มีหน้าที่หักภาษี ณ ที่จ่ายตามอัตราภาษีเงินได้สำหรับบริษัทหรือห้างหุ้นส่วนนิติบุคคล และนำส่งพร้อมยื่นแบบรายการภายใน **7 วันนับแต่วันสิ้นเดือนของเดือนที่จ่ายเงินได้** (ยกเว้นดอกเบี้ยที่จ่ายจากรัฐบาลหรือสถาบันการเงินที่มีกฎหมายเฉพาะจัดตั้งขึ้นเพื่อส่งเสริมเกษตรกรรม พาณิชยกรรม หรืออุตสาหกรรมตามวรรคสอง)`
    );
  } else if (params.primaryWorkId === "prov.th.rc.80/1") {
    notes.push(
      `**สรุปหลักเกณฑ์สำคัญตามแหล่งอ้างอิง**: ผู้ประกอบการจดทะเบียนได้รับสิทธิใช้อัตราภาษีมูลค่าเพิ่มร้อยละ 0 ตามมาตรา 80/1 เฉพาะกิจการที่เข้าเงื่อนไขตาม (1)–(6) ได้แก่ (1) การส่งออกสินค้าที่มิใช่สินค้าได้รับยกเว้นตามมาตรา 81 (3), (2) การให้บริการที่กระทำในราชอาณาจักรและได้มีการใช้บริการนั้นในต่างประเทศตามหลักเกณฑ์ วิธีการ และเงื่อนไขที่อธิบดีกำหนด (ประกาศอธิบดีฯ ภาษีมูลค่าเพิ่ม ฉบับที่ 105 รวมถึงบริการเพื่อใช้ผลิตสินค้าในเขตปลอดอากรเพื่อส่งออก), (3) การขนส่งระหว่างประเทศโดยอากาศยานหรือเรือเดินทะเลโดยนิติบุคคล, (4) การขาย/ให้บริการแก่ส่วนราชการหรือรัฐวิสาหกิจตามโครงการเงินกู้หรือเงินช่วยเหลือจากต่างประเทศ, (5) การขาย/ให้บริการแก่องค์การสหประชาชาติ สถานทูต หรือองค์การระหว่างประเทศตามหลักเกณฑ์ที่อธิบดีกำหนด และ (6) การขาย/ให้บริการระหว่างคลังสินค้าทัณฑ์บนหรือผู้ประกอบการในเขตปลอดอากร`
    );
  } else if (params.primaryWorkId === "prov.th.rc.19") {
    notes.push(
      `**สรุปหลักเกณฑ์สำคัญตามแหล่งอ้างอิง**: ตามมาตรา 19 แห่งประมวลรัษฎากร โดยหลักทั่วไปเจ้าพนักงานประเมินต้องออกหมายเรียกผู้ยื่นรายการมาไต่สวนภายใน **2 ปี** นับแต่วันที่ได้ยื่นรายการ (โดยให้เวลาล่วงหน้าไม่น้อยกว่า 7 วันนับแต่วันส่งหมาย) **เว้นแต่** ปรากฏหลักฐานหรือมีเหตุอันควรสงสัยว่าผู้ยื่นรายการมีเจตนาหลีกเลี่ยงภาษีอากร หรือเป็นกรณีจำเป็นเพื่อประโยชน์ในการคืนภาษีอากร **อธิบดีกรมสรรพากรมีอำนาจอนุมัติให้ขยายเวลาออกหมายเรียกเกินกว่า 2 ปีได้ แต่ต้องไม่เกิน 5 ปีนับแต่วันที่ได้ยื่นรายการ** (และกรณีเพื่อประโยชน์ในการคืนภาษีอากร ขยายได้ไม่เกินกำหนดเวลาตามที่มีสิทธิขอคืนภาษีอากร)`
    );
  } else if (
    params.primaryWorkType === "TaxRuling" &&
    params.mode !== "exact_lookup"
  ) {
    if (params.primaryIdLabel.includes("0702/1494")) {
      notes.push(
        `**สรุปคำตอบตามแนววินิจฉัยเฉพาะราย (\`กค 0702/1494\`)**: กองมรดกที่ยังมิได้แบ่งมีสิทธิได้รับเครดิตภาษีเงินปันผลตามมาตรา 47 ทวิ และมาตรา 48 แห่งประมวลรัษฎากร **เฉพาะตามข้อเท็จจริงของรายนี้** ที่ผู้จัดการมรดกตามคำสั่งศาลได้แสดงเจตนาเลือกเอาสถานที่ในประเทศไทยเป็น **ภูมิลำเนาเฉพาะการตามมาตรา 42 แห่งประมวลกฎหมายแพ่งและพาณิชย์** เพื่อยื่นแบบ ภ.ง.ด.90 ต่อเนื่องกันมา จึงไม่เข้าข้อยกเว้นผู้ไม่มีภูมิลำเนาในประเทศไทยตามมาตรา 47 ทวิ วรรคสาม`
      );
    } else if (params.primaryIdLabel.includes("0702/1230")) {
      notes.push(
        `**สรุปคำตอบตามแนววินิจฉัยเฉพาะราย (\`กค 0702/1230\`)**: การอนุญาตให้ใช้หรือขายลิขสิทธิ์ภาพยนตร์ให้แก่ผู้ซื้อในต่างประเทศโดยจัดส่งไฟล์ทางไปรษณีย์อิเล็กทรอนิกส์ (Email) เพื่อนำไปใช้ในต่างประเทศเพียงอย่างเดียว เข้าลักษณะเป็นการให้บริการที่กระทำในราชอาณาจักรและใช้บริการในต่างประเทศ ได้รับสิทธิเสียภาษีมูลค่าเพิ่ม **อัตราร้อยละ 0 ตามมาตรา 80/1 (2)** ประกอบ **ประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105)** โดยความรับผิดในการเสียภาษีมูลค่าเพิ่มเกิดขึ้นเมื่อได้รับชำระราคาค่าบริการตาม **มาตรา 78/1 (1) (ก)** แห่งประมวลรัษฎากร`
      );
    } else if (params.hasSection19Proviso) {
      notes.push(
        `**สรุปคำตอบตามแหล่งอ้างอิง**: แม้บันทึกกองกฎหมาย ที่ \`กค 0811(กม.03)/366\` (พ.ศ. 2545) จะกล่าวถึงหลักทั่วไปของการออกหมายเรียกภายใน **2 ปี** นับแต่วันยื่นรายการ แต่ตาม **มาตรา 19 แห่งประมวลรัษฎากร** ที่ใช้บังคับอยู่ปัจจุบัน **อธิบดีกรมสรรพากรมีอำนาจอนุมัติให้ขยายเวลาออกหมายเรียกเกินกว่า 2 ปีได้ แต่ไม่เกิน 5 ปีนับแต่วันที่ได้ยื่นรายการ** หากปรากฏหลักฐานหรือมีเหตุอันควรสงสัยว่าผู้ยื่นรายการมีเจตนาหลีกเลี่ยงภาษีอากร หรือเป็นกรณีจำเป็นเพื่อประโยชน์ในการคืนภาษีอากร`
      );
    }
  }

  return notes;
}

export function isDefaultGroundedLlmStagingEnabled(): boolean {
  // Staging/Preview default: strictly disabled in production until separate Owner release approval.
  if (process.env.VERCEL_ENV === "production") return false;
  const rawFlag = (process.env.REG24_GROUNDED_LLM_STAGING_ENABLED || "").trim().toLowerCase();
  if (rawFlag === "false" || rawFlag === "0") return false;
  if (rawFlag === "true" || rawFlag === "1") return true;
  return process.env.VERCEL_ENV === "preview";
}

export function isGroundedLlmStagingModeEnabled(req: QueryRequest): boolean {
  // Staging-only flag: strictly disabled in production until separate Owner release approval.
  if (process.env.VERCEL_ENV === "production") return false;
  if (req.answer_generation_mode === "baseline_deterministic") return false;
  if (req.answer_generation_mode === "llm_grounded") return true;
  return isDefaultGroundedLlmStagingEnabled();
}

export interface RealAppEvidenceAssemblyCapture {
  release_id: string;
  controlling_date_iso: string | null;
  retrieval_elapsed_ms: number;
  retrieval_top_hits: Array<{
    rank: number;
    passage_id: string;
    work_id: string;
    version_id: string;
    statement_role: string;
    score: number;
  }>;
  unresolved_explicit_ruling_ids: string[];
  pre_llm_response_status:
    | "READY_FOR_LLM_GROUNDED"
    | "CLARIFICATION_OR_CONDITIONAL_NEEDED"
    | "INSUFFICIENT_EVIDENCE";
  clarification_questions_th: string[];
  coverage_warnings_th: string[];
  actual_model_packet: Array<{
    position: number;
    passage_id: string;
    work_id: string;
    version_id: string;
    official_identifier: string;
    authority_tier: string;
    evidence_role:
      | "governing"
      | "conditional_branch_authority"
      | "historical_or_excluded_context"
      | "contextual_ruling_or_guidance";
    applicable_tax_point_dates?: string[];
    excluded_tax_point_dates?: string[];
    temporal_applicability_hint: string;
    pinpoint: string;
    official_url: string | null;
  }>;
}

export async function queryKnowledge(
  req: QueryRequest,
  actor: Actor,
  options?: {
    store?: DurableKnowledgeStore;
    retrievalStrategy?: RetrievalStrategy;
    channel?: TraceablePublicationChannel;
    persistAnswerAtomically?: boolean;
    /** Evaluation/diagnostic hook capturing the EXACT ordered model packet assembled by the real app path. */
    onRealAppEvidenceAssembly?: (capture: RealAppEvidenceAssemblyCapture) => void;
    /** When true, runs the full real app retrieval + evidence assembly and stops right before the LLM network call. */
    captureRealAppEvidenceAssemblyOnly?: boolean;
    /** Non-production test hook for exercising the full grounded-LLM path deterministically. */
    llmMockInvokerForTesting?: (args: {
      question: string;
      userPrompt: string;
      requestedModel: string;
      thinkingLevel: GroundedThinkingLevel;
      specialConstraints?: GroundedLlmSpecialConstraints;
    }) => Promise<GroundedLlmDraftResponse> | GroundedLlmDraftResponse;
    mockFactDeltaExtractorForTesting?: MockFactDeltaExtractorFn;
    /** Optional instrumentation-only metadata tracer keyed by trace_id (passed from HTTP route). */
    stageTracer?: QueryStageTracer;
  }
): Promise<GroundedAnswer> {
  const store = options?.store || getDefaultKnowledgeStore();
  // Hydrate any PostgreSQL-stored onboarded attachments/amendments so cold-start containers answer consistently!
  options?.stageTracer?.startStage("postgres_hydration");
  await hydratePostgresSourcesIntoStore(store, actor);
  options?.stageTracer?.endStage("postgres_hydration");

  const { effectiveReq, followUpAssumptions } = resolveMultiTurnFollowUpRequest(req);

  // Batch 3 Slice 1: Route explicit Thai private limited company formation workbench requests
  // cleanly without touching any Batch 1–2 tax/VAT/funding flow. Fail-closed when B03 Slice 1
  // live activation is OFF (emits 0 unapproved rows and 0 held rows).
  const activeFormationCtx = effectiveReq.formation_context ?? req.formation_context ?? null;
  if (activeFormationCtx) {
    let predecessorGuidance: GroundedAnswer["formation_guidance"] | null = null;
    const priorRevCandidate =
      req.prior_saved_answer_revision?.trim() ||
      [...(req.conversation_history || [])]
        .reverse()
        .find((t) => t.role === "assistant" && t.saved_answer_revision?.trim())
        ?.saved_answer_revision?.trim() ||
      null;
    if (priorRevCandidate) {
      const localLedger = getUnifiedCitationLedgerView(store);
      const localPrev = localLedger.published_answers[priorRevCandidate];
      if (localPrev?.grounded_answer_snapshot?.formation_guidance) {
        predecessorGuidance = localPrev.grounded_answer_snapshot.formation_guidance;
      } else {
        const pgPrev = await loadSavedAnswerFromPostgres(priorRevCandidate, actor).catch(() => null);
        if (pgPrev?.found && pgPrev.answer?.grounded_answer_snapshot?.formation_guidance) {
          predecessorGuidance = pgPrev.answer.grounded_answer_snapshot.formation_guidance;
        }
      }
    }
    return answerB03FormationWorkbenchQuery(
      store,
      {
        ...effectiveReq,
        formation_context: activeFormationCtx,
      },
      actor,
      {
        channel: options?.channel,
        persistAnswerAtomically: options?.persistAnswerAtomically,
        predecessorGuidance,
      }
    );
  }

  // Batch 3 Slice 2: Route explicit Thai private limited company amendment workbench requests
  // cleanly on a separate structured path (`amendment_context` or follow-ups whose saved predecessor
  // carries `amendment_guidance`), leaving B01-B02 and B03-S1 100% untouched. Fail-closed when
  // B03 Slice 2 is OFF (`0` unapproved rows, `0` held rows).
  let activeAmendmentCtx = effectiveReq.amendment_context ?? req.amendment_context ?? null;
  let predecessorAmendmentGuidance: GroundedAnswer["amendment_guidance"] | null = null;
  const s2PriorRevCandidate =
    req.prior_saved_answer_revision?.trim() ||
    [...(req.conversation_history || [])]
      .reverse()
      .find((t) => t.role === "assistant" && t.saved_answer_revision?.trim())
      ?.saved_answer_revision?.trim() ||
    null;
  if (s2PriorRevCandidate && !activeFormationCtx) {
    const localLedger = getUnifiedCitationLedgerView(store);
    const localPrev = localLedger.published_answers[s2PriorRevCandidate];
    if (localPrev?.grounded_answer_snapshot?.amendment_guidance) {
      predecessorAmendmentGuidance = localPrev.grounded_answer_snapshot.amendment_guidance;
    } else {
      const pgPrev = await loadSavedAnswerFromPostgres(s2PriorRevCandidate, actor).catch(() => null);
      if (pgPrev?.found && pgPrev.answer?.grounded_answer_snapshot?.amendment_guidance) {
        predecessorAmendmentGuidance = pgPrev.answer.grounded_answer_snapshot.amendment_guidance;
      }
    }
    if (!activeAmendmentCtx && predecessorAmendmentGuidance) {
      activeAmendmentCtx = {
        company_type: "thai_private_limited",
        requested_action: predecessorAmendmentGuidance.effective_requested_action ?? "unspecified",
        as_of_date: req.applicable_date || undefined,
      };
    }
  }
  if (activeAmendmentCtx) {
    return answerB03AmendmentWorkbenchQuery(
      store,
      {
        ...effectiveReq,
        amendment_context: activeAmendmentCtx,
      },
      actor,
      {
        channel: options?.channel,
        persistAnswerAtomically: options?.persistAnswerAtomically,
        predecessorGuidance: predecessorAmendmentGuidance,
      }
    );
  }

  const state = store.getState();
  const fallbackCandidateRel = Object.values(state.releases)
    .filter(
      (r) =>
        r.state === "READY_FOR_UAT" ||
        r.state === "ACCEPTED" ||
        r.state === "ACCEPTED_WITH_DECLARED_GAPS"
    )
    .sort(
      (a, b) =>
        b.updated_at.localeCompare(a.updated_at) ||
        b.release_id.localeCompare(a.release_id)
    )[0]?.release_id;
  const pinnedEnvRel = (process.env.REG24_PINNED_RELEASE_ID || "").trim() || null;
  if (pinnedEnvRel && !state.releases[pinnedEnvRel]) {
    throw new Error(`PINNED_RELEASE_NOT_FOUND_500: REG24_PINNED_RELEASE_ID='${pinnedEnvRel}' does not exist in canonical store (no silent UAT fallback).`);
  }
  const releaseId =
    effectiveReq.release_id || pinnedEnvRel || state.active_release_id || fallbackCandidateRel || "rel.B01.rc1";

  if (isStrictSingleReleasePreviewMode()) {
    verifyPinnedReleaseCorpusIntegrity(store, releaseId, { enforceFailClosed: true });
  }

  // Check if directly onboarded citation_ledger sources or verified official attachments match
  const directOnboarded = tryAnswerFromOnboardedCitationSources(store, {
    question: effectiveReq.question,
    applicable_date: effectiveReq.applicable_date ?? null,
    release_id: releaseId,
    actor,
    channel: options?.channel || "api",
    persist: options?.persistAnswerAtomically,
    attachment_doc_ids: effectiveReq.attachment_doc_ids,
  });
  const buildFallbackProvenance = () => {
    const stProv = store.getState();
    const relRec = stProv.releases[releaseId];
    const topInfo = store.getStorageTopology();
    return {
      git_commit_sha:
        process.env.VERCEL_GIT_COMMIT_SHA || getDeployedGitCommit() || relRec?.code_commit || "local",
      release_id: releaseId,
      manifest_id: relRec?.manifest_id || null,
      manifest_hash: relRec?.manifest_hash || null,
      model_id: "reg24-deterministic-legal-graphrag-v2.0",
      model_policy_version: "reg24-grounded-legal-v2.0",
      claim_verifier_version: CLAIM_VERIFIER_VERSION,
      calculation_verifier_version: "reg24-tax-calc-verifier-v1.0",
      ruleset_version: CLAIM_RULESET_VERSION,
      query_kind: "LEGAL_FACT_APPLICATION" as const,
      execution_mode: "rule_only_model_not_invoked" as const,
      configuration: {
        store_topology_mode: topInfo.topology_mode,
        hierarchy_of_authority_retrieval: true,
        separate_calculation_verification: true,
        negated_fact_stripping_enabled: true,
      },
    };
  };

  if (directOnboarded) {
    const prov = directOnboarded.execution_provenance || buildFallbackProvenance();
    if (followUpAssumptions.length > 0) {
      return {
        ...directOnboarded,
        assumptions: [...followUpAssumptions, ...(directOnboarded.assumptions || [])],
        execution_provenance: prov,
      };
    }
    return {
      ...directOnboarded,
      execution_provenance: prov,
    };
  }

  const baseAnswer = await executeCoreKnowledgeQuery(effectiveReq, actor, {
    ...options,
    rawOriginalQuestion: req.question,
  });
  const generatedAt = new Date().toISOString();
  const withTimestamp: GroundedAnswer = {
    ...baseAnswer,
    assumptions: [...followUpAssumptions, ...(baseAnswer.assumptions || [])],
    generated_at: generatedAt,
    execution_provenance: baseAnswer.execution_provenance || buildFallbackProvenance(),
  };
  const traceableEnvelope = attachTraceableEnvelopeToGroundedAnswer(store, withTimestamp, {
    question: req.question,
    actor,
    channel: options?.channel || "api",
    persist: options?.persistAnswerAtomically,
  });

  if (withTimestamp.llm_audit_trace && typeof withTimestamp.llm_audit_trace === "object") {
    withTimestamp.llm_audit_trace = {
      ...withTimestamp.llm_audit_trace,
      final_answer_revision_id: traceableEnvelope.answer_revision || null,
    };
  }

  // If a required passage on a Batch 1 work was explicitly withdrawn in citation_ledger, reflect the withheld status!
  if (
    traceableEnvelope.status === "insufficient" &&
    withTimestamp.status === "ANSWERED" &&
    withTimestamp.claims.some((c) => c.claim_type !== "abstention_notice")
  ) {
    return {
      ...withTimestamp,
      status: "INSUFFICIENT_EVIDENCE",
      answer: traceableEnvelope.rendered_answer_th,
      claims: [],
      evidence: [],
      traceable_answer: traceableEnvelope,
    };
  }

  return {
    ...withTimestamp,
    traceable_answer: traceableEnvelope,
  };
}

async function executeCoreKnowledgeQuery(
  req: QueryRequest,
  actor: Actor,
  options?: {
    store?: DurableKnowledgeStore;
    retrievalStrategy?: RetrievalStrategy;
    rawOriginalQuestion?: string;
    onRealAppEvidenceAssembly?: (capture: RealAppEvidenceAssemblyCapture) => void;
    captureRealAppEvidenceAssemblyOnly?: boolean;
    llmMockInvokerForTesting?: (args: {
      question: string;
      userPrompt: string;
      requestedModel: string;
      thinkingLevel: GroundedThinkingLevel;
      specialConstraints?: GroundedLlmSpecialConstraints;
    }) => Promise<GroundedLlmDraftResponse> | GroundedLlmDraftResponse;
    mockFactDeltaExtractorForTesting?: MockFactDeltaExtractorFn;
    stageTracer?: QueryStageTracer;
  }
): Promise<GroundedAnswer> {
  const startedAt = Date.now();
  const store = options?.store || getDefaultKnowledgeStore();
  const state = store.getState();
  const citationView = getUnifiedCitationLedgerView(store, req.release_id);

  const fallbackCandidateRel = Object.values(state.releases)
    .filter(
      (r) =>
        r.state === "READY_FOR_UAT" ||
        r.state === "ACCEPTED" ||
        r.state === "ACCEPTED_WITH_DECLARED_GAPS"
    )
    .sort(
      (a, b) =>
        b.updated_at.localeCompare(a.updated_at) ||
        b.release_id.localeCompare(a.release_id)
    )[0]?.release_id;

  const pinnedEnvRel = (process.env.REG24_PINNED_RELEASE_ID || "").trim() || null;
  if (pinnedEnvRel && !state.releases[pinnedEnvRel]) {
    throw new Error(`PINNED_RELEASE_NOT_FOUND_500: REG24_PINNED_RELEASE_ID='${pinnedEnvRel}' does not exist in canonical store (no silent UAT fallback).`);
  }
  const releaseId = req.release_id || pinnedEnvRel || state.active_release_id || fallbackCandidateRel || "rel.B01.rc1";
  const releaseRec = state.releases[releaseId];
  const snapshotAt = releaseRec?.updated_at || new Date().toISOString();
  const traceId = `trc.${sha256Bytes(`${releaseId}:${actor.actor_id}:${req.question}:${startedAt}`).slice(0, 14)}`;
  const stageTracer =
    options?.stageTracer ||
    new QueryStageTracer({
      traceId,
      surface: "direct_query_knowledge",
      requestReceivedAtIso: new Date(startedAt).toISOString(),
    });
  if (options?.stageTracer) {
    stageTracer.setTraceId(traceId);
  }
  stageTracer.recordRequestReceived({
    release_id: releaseId,
    mode: req.mode || "standard",
    graph_backend_requested: req.graph_backend_mode ?? null,
    answer_generation_mode: req.answer_generation_mode ?? null,
  });
  const topologyInfo = store.getStorageTopology();
  const gitCommitSha = process.env.VERCEL_GIT_COMMIT_SHA || getDeployedGitCommit() || releaseRec?.code_commit || "local";

  stageTracer.startStage("issue_and_fact_analysis");
  const preIds = extractExplicitIdentifiersFromQuery(req.question);
  const issueAnalysis = analyzeLegalIssuesAndFacts({
    question: req.question,
    applicableDate: req.applicable_date ?? null,
    mode: req.mode,
    explicitRulingIds: preIds.rulingIds,
    conversationHistory: req.conversation_history,
    state,
  });
  stageTracer.endStage("issue_and_fact_analysis", {
    controlling_works_count: issueAnalysis.controllingWorkIds.length,
    query_kind: issueAnalysis.queryKind,
  });

  const foundationPilotEnabled = Boolean(req.enable_tax_foundation_pilot);
  const foundationConsult = foundationPilotEnabled
    ? consultVatTaxFoundationLayer({
        question: req.question,
        mergedUserFacts: issueAnalysis.mergedUserFactContextText,
        applicableDateIso: req.applicable_date ?? null,
        ledger: loadIsolatedVatFoundationLedger(),
        state,
      })
    : null;

  if (foundationConsult && foundationConsult.verified_controlling_work_ids.length > 0) {
    for (const fWid of foundationConsult.verified_controlling_work_ids) {
      if (!issueAnalysis.controllingWorkIds.includes(fWid)) {
        issueAnalysis.controllingWorkIds.push(fWid);
      }
    }
  }
  if (foundationConsult && foundationConsult.missing_decisive_fact_questions_th.length > 0) {
    for (const dq of foundationConsult.missing_decisive_fact_questions_th) {
      if (!issueAnalysis.decisiveMissingFactQuestionsTh.includes(dq)) {
        issueAnalysis.decisiveMissingFactQuestionsTh.push(dq);
      }
    }
  }

  let graphRetrievalProvenance: Record<string, unknown> | null = null;
  const buildProvenance = () => ({
    git_commit_sha: gitCommitSha,
    release_id: releaseId,
    manifest_id: releaseRec?.manifest_id || null,
    manifest_hash: releaseRec?.manifest_hash || null,
    model_id: "reg24-deterministic-legal-graphrag-v2.0",
    model_policy_version: "reg24-grounded-legal-v2.0",
    claim_verifier_version: CLAIM_VERIFIER_VERSION,
    calculation_verifier_version: "reg24-tax-calc-verifier-v1.0",
    ruleset_version: CLAIM_RULESET_VERSION,
    query_kind: issueAnalysis.queryKind,
    execution_mode: "rule_only_model_not_invoked" as const,
    configuration: {
      store_topology_mode: topologyInfo.topology_mode,
      hierarchy_of_authority_retrieval: true,
      separate_calculation_verification: true,
      negated_fact_stripping_enabled: true,
      tax_foundation_pilot_enabled: foundationPilotEnabled,
    },
    ...(graphRetrievalProvenance ? { graph_retrieval: graphRetrievalProvenance } : {}),
  });

  const envProvider = (process.env.REG24_GROUNDED_LLM_PROVIDER || "").trim().toLowerCase();
  const usesOpenAiChallenger =
    req.challenger_provider === "openai" || (!req.challenger_provider && envProvider === "openai");
  const hasLiveLlmCredentialsOrMock =
    Boolean(options?.llmMockInvokerForTesting) ||
    (usesOpenAiChallenger
      ? Boolean((process.env.OPENAI_API_KEY || "").trim())
      : Boolean(
          (
            process.env.GEMINI_API_KEY ||
            process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
            process.env.GOOGLE_API_KEY ||
            ""
          ).trim()
        ));
  const shouldRouteAbstentionOrClarifyThroughLiveLlm =
    isGroundedLlmStagingModeEnabled(req) &&
    req.mode !== "exact_lookup" &&
    !options?.captureRealAppEvidenceAssemblyOnly &&
    hasLiveLlmCredentialsOrMock;

  // 1a-0. Explicit Supreme Court Decision (`คำพิพากษาศาลฎีกาที่ X/Y`) not in verified corpus -> Clean abstention (never substitute an unrelated ruling!)
  if (issueAnalysis.unverifiedAuthorityGuard.shouldAbstain && issueAnalysis.unverifiedAuthorityGuard.abstentionMessageTh) {
    const abstainMsg = issueAnalysis.unverifiedAuthorityGuard.abstentionMessageTh;
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: abstainMsg,
      claims: [
        {
          claim_id: `clm.${traceId}.abstain_unverified_court_decision`,
          statement: abstainMsg,
          claim_type: "abstention_notice",
          statement_role: "reg24_inference",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "UNSUPPORTED",
        },
      ],
      evidence: [],
      assumptions: [],
      clarification_questions: issueAnalysis.unverifiedAuthorityGuard.clarificationQuestionsTh,
      coverage_warnings: [...(releaseRec?.coverage_gaps || []), abstainMsg],
      applicable_date: req.applicable_date ?? null,
      model_policy_version: "reg24-grounded-legal-v2.0",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      execution_provenance: buildProvenance(),
    };
  }

  // Resolve effective retrieval date from structured fact ledger (so multi-turn & prompt-extracted dates filter out expired decrees at retrieval time, while date conflicts & split-payment multi-tax-point cases keep null so all relevant decrees remain inspectable!)
  const preRetrievalFactLedger = buildStructuredCaseFactLedger({
    question: options?.rawOriginalQuestion || req.question,
    applicableDate: req.applicable_date ?? null,
    conversationHistory: req.conversation_history,
  });
  const preRetrievalHasDateConflict = Boolean(
    preRetrievalFactLedger.temporal_facts.controlling_tax_point.is_ambiguous &&
      preRetrievalFactLedger.temporal_facts.controlling_tax_point.ambiguity_reason_th?.includes("ขัดแย้ง")
  );
  const preRetrievalIsSplitPayment = Boolean(
    preRetrievalFactLedger.temporal_facts.controlling_tax_point.is_split_payment_multi_tax_point &&
      (preRetrievalFactLedger.temporal_facts.split_payment_tax_points?.length || 0) >= 2
  );
  const retrievalEffectiveDateIso =
    preRetrievalHasDateConflict || preRetrievalIsSplitPayment
      ? null
      : (preRetrievalFactLedger.temporal_facts.controlling_tax_point.iso_date ??
        req.applicable_date ??
        null);

  // UNIVERSAL VERIFIED VAT-RATE COVERAGE GATE (applied BEFORE governing-source selection,
  // generation, and tax calculation on BOTH grounded-LLM and deterministic paths!):
  // Limit substantive domestic VAT-rate answers strictly to verified Gazette coverage starting
  // 2023-10-01 (1 ตุลาคม 2566). Pre-cutoff dates (including 2018-06-15, 2565, 2023-09-30) return
  // a clear limitation with NO rate, NO calculation, and NO consolidated RD 646 citation!
  const preMergedUserBlob = [
    ...preRetrievalFactLedger.user_turns.map((t) => t.cleaned_active_text),
    ...preRetrievalFactLedger.material_facts.map((f) => `${f.original_text_th} ${f.normalized_category}`),
  ].join(" ");
  const preIsVatQuery =
    /ภาษีมูลค่าเพิ่ม|\bVAT\b/i.test(preMergedUserBlob) ||
    preRetrievalFactLedger.material_facts.some((f) => f.fact_key === "vat_transaction_type");
  const preAnalyzerRoutedExportOnly =
    issueAnalysis.controllingWorkIds.includes("prov.th.rc.80/1") &&
    !issueAnalysis.controllingWorkIds.includes("prov.th.rc.80");
  const preAsksExportOrZeroRate =
    preAnalyzerRoutedExportOnly ||
    /ส่งออก|อัตราร้อยละ\s*0|ร้อยละ\s*0|อัตราศูนย์|นำไป(?:ใช้|ก่อสร้าง|ดำเนินการ)[^\n]{0,25}(?:ในต่างประเทศ|นอกราชอาณาจักร)|ใช้บริการในต่างประเทศ|นอกราชอาณาจักร|มาตรา\s*80\/1/i.test(
      preMergedUserBlob
    );
  const preAsksExempt =
    /ยกเว้นภาษีมูลค่าเพิ่ม|มาตรา\s*81|พืชผลทางการเกษตร|หนังสือพิมพ์|ตำราเรียน|สถานพยาบาล/i.test(
      preMergedUserBlob
    );
  const preAsksMixedUse =
    /เฉลี่ยภาษีซื้อ|มาตรา\s*82\/6|ทั้งกิจการที่ต้องเสีย.*และ.*ยกเว้น/i.test(preMergedUserBlob);
  const preAsksCrossBorderInbound =
    /ภ\.พ\.36|มาตรา\s*83\/6|มาตรา\s*77\/2|ผู้ประกอบการ.*ต่างประเทศ|ชำระค่าบริการไปต่างประเทศ/i.test(
      preMergedUserBlob
    );
  const preIsExplicitSec80_1Lookup =
    /มาตรา\s*80\/1(?:\s*\([0-9ก-ฮ]+\))?/.test(preMergedUserBlob) &&
    !/(?:พระราชกฤษฎีกา|พ\.ร\.ฎ\.|ร้อยละ\s*7|7%|มาตรา\s*80(?![/0-9]))/.test(preMergedUserBlob);
  const preIsIncidentalVatInWhtOnly =
    !issueAnalysis.implicatedRegimes.includes("VAT_RATE") &&
    issueAnalysis.implicatedRegimes.some((r) => r.startsWith("WHT_"));
  const preExplicitlyAsksDomesticRate =
    /(?:ร้อยละ\s*7|7%|พระราชกฤษฎีกา(?:ฉบับที่|\s*\(ฉบับที่)\s*(?:646|780|790|799|807)|พ\.ร\.ฎ\.\s*(?:ฉบับที่\s*)?(?:646|780|790|799|807)|มาตรา\s*80(?![/0-9])|อัตราร้อยละเท่าใด|อัตราเท่าใด|อัตราภาษีมูลค่าเพิ่ม)/i.test(
      preMergedUserBlob
    );
  const preIsDomesticVatRateQuery =
    preIsVatQuery &&
    req.mode !== "exact_lookup" &&
    preIds.rulingIds.length === 0 &&
    !preIsIncidentalVatInWhtOnly &&
    !preIsExplicitSec80_1Lookup &&
    !preAsksExportOrZeroRate &&
    !preAsksExempt &&
    !preAsksMixedUse &&
    !preAsksCrossBorderInbound &&
    (preExplicitlyAsksDomesticRate || issueAnalysis.implicatedRegimes.includes("VAT_RATE"));

  // Shared Slice 1 standard-rate VAT coverage check (ONLY Legal-cleared RD 780/790/799/807
  // covering 2023-10-01..2027-09-30 — quarantined RD 646 [2017-10-01..2018-09-30], historical gap
  // [2018-10-01..2023-09-30], and post-RD 807 future dates [> 2027-09-30] are ALL uncovered!).
  const isSupportedVatCoverageIso = (iso: string): boolean =>
    isTaxPointCoveredByClearedVatDecree(iso);
  const splitPointsPre = preRetrievalFactLedger.temporal_facts.split_payment_tax_points || [];
  const splitHasPreCutoff =
    preRetrievalIsSplitPayment &&
    splitPointsPre.some((p) => !isSupportedVatCoverageIso(p.iso_date));
  const singlePreCutoffDate =
    !preRetrievalIsSplitPayment &&
    !preRetrievalHasDateConflict &&
    retrievalEffectiveDateIso &&
    !isSupportedVatCoverageIso(retrievalEffectiveDateIso)
      ? retrievalEffectiveDateIso
      : null;

  const preCutoffVatConstraintForLlm =
    preIsDomesticVatRateQuery && (singlePreCutoffDate || splitHasPreCutoff)
      ? {
          controlling_date_iso: singlePreCutoffDate || splitPointsPre[0]?.iso_date || "uncovered-vat-date",
          raw_date_text:
            preRetrievalFactLedger.temporal_facts.transaction_or_event_dates[0]?.raw_text ||
            singlePreCutoffDate ||
            "อยู่นอกช่วงพระราชกฤษฎีกาที่ผ่านการรับรอง",
          verified_vat_window_start_iso: CLEARED_VAT_COVERAGE_START_ISO,
          verified_vat_window_end_iso: CLEARED_VAT_COVERAGE_END_ISO,
        }
      : null;

  if (preCutoffVatConstraintForLlm && !shouldRouteAbstentionOrClarifyThroughLiveLlm) {
    const gapMsg = splitHasPreCutoff
      ? `**กรอบกฎหมายแม่บท (ประมวลรัษฎากร มาตรา 80)**: ข้อจำกัดขอบเขตข้อมูล (กรณีแบ่งชำระหลายงวดที่มีวันเกิดความรับผิดอยู่นอกช่วงพระราชกฤษฎีกาที่ผ่านการรับรอง ${CLEARED_VAT_COVERAGE_START_ISO} ถึง ${CLEARED_VAT_COVERAGE_END_ISO}): ห้ามใช้วันที่ของงวดแรกบังคับกับทั้งธุรกรรม โดยแต่ละงวดต้องพิจารณาแยกตามวันเกิดความรับผิด ได้แก่ ${splitPointsPre
          .map(
            (p, idx) =>
              `งวดที่ ${idx + 1} วันที่ ${p.iso_date} (${
                isSupportedVatCoverageIso(p.iso_date)
                  ? `อยู่ในขอบเขตต้นฉบับราชกิจจานุเบกษาที่ผ่านการรับรอง: ${p.decree_window}`
                  : "อยู่นอกขอบเขตพระราชกฤษฎีกาที่ผ่านการรับรอง — ไม่สามารถยืนยันอัตราลดภาษีมูลค่าเพิ่มจากแหล่งข้อมูลที่ผ่านการรับรองได้"
              })`
          )
          .join(" ; ")} สำหรับงวดที่ไม่อยู่ในช่วงที่ผ่านการรับรอง ระบบระงับการระบุอัตราภาษีและการคำนวณภาษี โดยไม่นำ พ.ร.ฎ. ฉบับที่ 646 ที่ถูกกักกันมาใช้แทน ไม่หยิบยืมฉบับใกล้เคียง และไม่สันนิษฐานร้อยละ 7 หรือร้อยละ 10`
      : buildUncoveredStandardRateVatMessageTh({
          taxPointIso: singlePreCutoffDate!,
          releaseId,
        });
    const preCutoffClarification = [
      `กรุณาตรวจสอบต้นฉบับราชกิจจานุเบกษาของพระราชกฤษฎีกาลดอัตราภาษีมูลค่าเพิ่มที่ใช้บังคับสำหรับวันเกิดความรับผิด ${preCutoffVatConstraintForLlm.controlling_date_iso} โดยตรง (ช่วงที่ผ่านการรับรองในคลังข้อมูล: ${CLEARED_VAT_COVERAGE_START_ISO} ถึง ${CLEARED_VAT_COVERAGE_END_ISO})`,
    ];

    // Standard-Rate VAT Uncovered Tax-Point Rule: Cite Revenue Code §80 (`ver.th.rc.80.v1` /
    // `psg.1b1abb8e7e22df`) as statutory framework, with ZERO VAT reduction decree citations!
    const rc80Passage = store
      .getPassagesForRelease(releaseId)
      .find(
        (p) =>
          p.work_id === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id &&
          isPassageCurrentlyAuthorizedAndActive(state, p, actor) &&
          evaluateVatCitationEligibility({
            work_id: p.work_id,
            version_id: p.version_id,
            passage_id: p.passage_id,
            resolved_tax_point_iso: singlePreCutoffDate,
          }).eligible
      );
    const uncoveredEvidenceCards: EvidenceCard[] = [];
    if (rc80Passage) {
      ensureEvidenceCardsForPassages(
        [rc80Passage],
        uncoveredEvidenceCards,
        state,
        store.getAcceptedAssertionsForRelease(releaseId)
      );
    }

    options?.onRealAppEvidenceAssembly?.({
      release_id: releaseId,
      controlling_date_iso: singlePreCutoffDate,
      retrieval_elapsed_ms: 0,
      retrieval_top_hits: [],
      unresolved_explicit_ruling_ids: [],
      pre_llm_response_status: "INSUFFICIENT_EVIDENCE",
      clarification_questions_th: preCutoffClarification,
      coverage_warnings_th: [...(releaseRec?.coverage_gaps || []), gapMsg],
      actual_model_packet: [],
    });
    const uncoveredClaims: ClaimLedgerItem[] = [];
    if (rc80Passage) {
      uncoveredClaims.push({
        claim_id: `clm.${traceId}.vat_framework_rc80`,
        statement:
          "กรอบกฎหมายแม่บทตามประมวลรัษฎากร มาตรา 80 กำหนดโครงสร้างอัตราภาษีมูลค่าเพิ่มและให้อำนาจตราพระราชกฤษฎีกาเพื่อลดอัตราภาษีมูลค่าเพิ่มเป็นการชั่วคราว",
        claim_type: "direct_source_statement",
        statement_role: "statutory_text",
        supporting_passage_ids: [rc80Passage.passage_id],
        applicable_version_id: rc80Passage.version_id,
        factual_conditions: [],
        exceptions: [],
        counterevidence_passage_ids: [],
        verification_result: "VERIFIED",
      });
    }
    uncoveredClaims.push({
      claim_id: `clm.${traceId}.abstain_vat_uncovered_tax_point`,
      statement: gapMsg,
      claim_type: "abstention_notice",
      statement_role: "reg24_inference",
      supporting_passage_ids: [],
      applicable_version_id: null,
      factual_conditions: [],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "UNSUPPORTED",
    });
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: gapMsg,
      claims: uncoveredClaims,
      evidence: uncoveredEvidenceCards,
      assumptions: [],
      clarification_questions: preCutoffClarification,
      coverage_warnings: [...(releaseRec?.coverage_gaps || []), gapMsg],
      applicable_date: req.applicable_date ?? null,
      model_policy_version: isGroundedLlmStagingModeEnabled(req)
        ? GROUNDED_LLM_PROMPT_VERSION
        : "reg24-grounded-legal-v2.0",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      execution_provenance: buildProvenance(),
    };
  }

  // Batch 2 Slice 2 historical wording exclusion guard: pre-2011 DG VAT 105 Clause 2(1) (< 2011-03-29).
  // Consolidated RD webpage (`https://www.rd.go.th/3288.html`) ONLY establishes Clause 2(1) as amended
  // by DG VAT 181 effective >= 2011-03-29; refuse backfilling pre-2011 Clause 2(1) wording!
  const preAsksDgVat105Clause21 =
    /(?:ประกาศอธิบดี[^\n]{0,40}ฉบับที่\s*105|ข้อ\s*2\s*\(1\)|80\/1\s*\(2\)|ให้บริการ[^\n]{0,40}(?:ต่างประเทศ|บางส่วนในต่างประเทศ)|ส่งออกบริการ)/.test(
      thaiDigitsToArabic(req.question)
    ) &&
    !/(?:ประกาศอธิบดี[^\n]{0,35}ฉบับที่\s*28|80\/1\s*\(4\)|เงินช่วยเหลือจากต่างประเทศ|เงินกู้จากต่างประเทศ|ต่อเรือ|ซ่อมแซมอากาศยาน|ประกันวินาศภัย|เขตปลอดอากร)/.test(
      thaiDigitsToArabic(req.question)
    );
  if (
    preAsksDgVat105Clause21 &&
    retrievalEffectiveDateIso &&
    retrievalEffectiveDateIso < DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM
  ) {
    const abstainMsg = buildPre2011DgVat105Clause21AbstentionMessageTh({
      applicableDateIso: retrievalEffectiveDateIso,
      releaseId,
    });
    const rc801Passage = store
      .getPassagesForRelease(releaseId)
      .find(
        (p) =>
          p.work_id === "prov.th.rc.80/1" &&
          isPassageCurrentlyAuthorizedAndActive(state, p, actor)
      );
    const abstainEvidence: EvidenceCard[] = [];
    if (rc801Passage) {
      ensureEvidenceCardsForPassages(
        [rc801Passage],
        abstainEvidence,
        state,
        store.getAcceptedAssertionsForRelease(releaseId)
      );
    }
    const abstainClarification = [
      `กรุณาตรวจสอบต้นฉบับประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) และ (ฉบับที่ 122) สำหรับวันเกิดความรับผิด ${retrievalEffectiveDateIso} (ก่อนวันที่ 29 มีนาคม พ.ศ. 2554)`,
    ];
    options?.onRealAppEvidenceAssembly?.({
      release_id: releaseId,
      controlling_date_iso: retrievalEffectiveDateIso,
      retrieval_elapsed_ms: 0,
      retrieval_top_hits: [],
      unresolved_explicit_ruling_ids: [],
      pre_llm_response_status: "INSUFFICIENT_EVIDENCE",
      clarification_questions_th: abstainClarification,
      coverage_warnings_th: [...(releaseRec?.coverage_gaps || []), abstainMsg],
      actual_model_packet: [],
    });
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: abstainMsg,
      claims: [
        {
          claim_id: `clm.${traceId}.abstain_pre2011_dgvat105_clause2_1`,
          statement: abstainMsg,
          claim_type: "abstention_notice",
          statement_role: rc801Passage ? "statutory_text" : "reg24_inference",
          supporting_passage_ids: rc801Passage ? [rc801Passage.passage_id] : [],
          applicable_version_id: rc801Passage ? rc801Passage.version_id : null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: rc801Passage ? "VERIFIED" : "UNSUPPORTED",
        },
      ],
      evidence: abstainEvidence,
      assumptions: [],
      clarification_questions: abstainClarification,
      coverage_warnings: [...(releaseRec?.coverage_gaps || []), abstainMsg],
      applicable_date: req.applicable_date ?? null,
      model_policy_version: isGroundedLlmStagingModeEnabled(req)
        ? GROUNDED_LLM_PROMPT_VERSION
        : "reg24-grounded-legal-v2.0",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      execution_provenance: buildProvenance(),
    };
  }

  // Pre-compute publication-eligible passage IDs & quarantined graph assertions for pre-ranking retrieval filtering
  const preRankingEligiblePassageIds = new Set<string>(
    Object.values(citationView.passages)
      .filter((p) => p.eligible_for_publication)
      .map((p) => p.passage_id)
  );
  const quarantinedGraphAssertionIds = new Set<string>(
    Object.values(citationView.graph_assertions)
      .filter((ga) => ga.verification_state === "QUARANTINED")
      .map((ga) => ga.assertion_id)
  );

  const tRetrieve0 = performance.now();
  const envGraphBackend = (process.env.REG24_GRAPH_RUNTIME_BACKEND || "").trim();
  const requestedGraphBackend =
    process.env.VERCEL_ENV !== "production" && req.graph_backend_mode
      ? req.graph_backend_mode
      : envGraphBackend === "graph_off" ||
          envGraphBackend === "rc8_packaged_graph" ||
          envGraphBackend === "live_neo4j_aura"
        ? (envGraphBackend as ControlledGraphBackendMode)
        : "rc8_packaged_graph";
  stageTracer.startStage("retrieval_and_evidence_assembly", {
    graph_backend: requestedGraphBackend,
    release_id: releaseId,
  });

  let bundle: ReturnType<typeof retrieveAuthorizedKnowledge>;
  if (requestedGraphBackend === "graph_off") {
    bundle = retrieveAuthorizedKnowledge(store, {
      question: req.question,
      release_id: releaseId,
      actor,
      applicable_date: retrievalEffectiveDateIso,
      comparison_work_ids: req.comparison_work_ids,
      controlling_work_ids: issueAnalysis.controllingWorkIds,
      incidental_premise_section_ids: issueAnalysis.incidentalPremiseSectionIds,
      demote_rulings_before_iso: issueAnalysis.demoteRulingsIssuedBeforeIso,
      strategy: "exact_lexical",
      strict_verified_graph_only: true,
      eligible_passage_ids: preRankingEligiblePassageIds,
      quarantined_assertion_ids: quarantinedGraphAssertionIds,
    });
    graphRetrievalProvenance = {
      actual_graph_backend: "graph_off",
      server_database_name: null,
      neo4j_target_instance_id: null,
      release_id: releaseId,
      manifest_hash: releaseRec?.manifest_hash || null,
      applicable_date: retrievalEffectiveDateIso,
      silent_fallback_used: false,
      lexical_seed_passage_ids: bundle.top_hits.map((h) => h.passage.passage_id),
      lexical_seed_work_ids: Array.from(new Set(bundle.top_hits.map((h) => h.passage.work_id))),
      traversals: [],
      admitted_graph_passages_absent_from_lexical_shortlist: [],
      final_evidence_passage_ids: bundle.top_hits.map((h) => h.passage.passage_id),
      final_evidence_work_ids: Array.from(new Set(bundle.top_hits.map((h) => h.passage.work_id))),
    };
  } else if (requestedGraphBackend === "live_neo4j_aura") {
    // 1. Identify lexical seeds identically to graph_off, then traverse ONLY live Neo4j Aura read-only!
    //    Fails closed with LIVE_NEO4J_GRAPH_UNAVAILABLE_OR_MISMATCHED_503 (zero silent packaged fallback).
    const lexicalSeedBundle = retrieveAuthorizedKnowledge(store, {
      question: req.question,
      release_id: releaseId,
      actor,
      applicable_date: retrievalEffectiveDateIso,
      comparison_work_ids: req.comparison_work_ids,
      controlling_work_ids: issueAnalysis.controllingWorkIds,
      incidental_premise_section_ids: issueAnalysis.incidentalPremiseSectionIds,
      demote_rulings_before_iso: issueAnalysis.demoteRulingsIssuedBeforeIso,
      strategy: "exact_lexical",
      strict_verified_graph_only: true,
      eligible_passage_ids: preRankingEligiblePassageIds,
      quarantined_assertion_ids: quarantinedGraphAssertionIds,
    });
    const lexicalSeedPassageIds = lexicalSeedBundle.top_hits.slice(0, 10).map((h) => h.passage.passage_id);
    const liveReceipt = await executeControlledGraphRetrievalMode({
      store,
      release_id: releaseId,
      question: req.question,
      actor,
      applicable_date: retrievalEffectiveDateIso,
      mode: "live_neo4j_aura",
      fixed_lexical_seed_passage_ids: lexicalSeedPassageIds,
    });
    const liveAssertions: Assertion[] = liveReceipt.traversals
      .filter((t) => !t.excluded_by_effective_date)
      .map((t) => {
        const canonicalExisting = state.assertions[t.assertion_id];
        if (canonicalExisting) return canonicalExisting;
        return {
          assertion_id: t.assertion_id,
          subject: t.subject_work_id,
          predicate: t.predicate as Assertion["predicate"],
          object: t.object_work_id,
          scope: "scope.platform.public",
          state: "ACCEPTED",
          confidence: 1,
          valid_from: t.valid_from,
          valid_to: t.valid_to,
          evidence_ids: t.admitted_passage_id ? [t.admitted_passage_id] : [],
          created_at: snapshotAt,
          updated_at: snapshotAt,
          created_by: "neo4j_live_readonly",
        } as unknown as Assertion;
      });
    bundle = retrieveAuthorizedKnowledge(store, {
      question: req.question,
      release_id: releaseId,
      actor,
      applicable_date: retrievalEffectiveDateIso,
      comparison_work_ids: req.comparison_work_ids,
      controlling_work_ids: issueAnalysis.controllingWorkIds,
      incidental_premise_section_ids: issueAnalysis.incidentalPremiseSectionIds,
      demote_rulings_before_iso: issueAnalysis.demoteRulingsIssuedBeforeIso,
      strategy: options?.retrievalStrategy || "hybrid_with_graph",
      graph_source: "live_neo4j_aura",
      override_graph_assertions: liveAssertions,
      strict_verified_graph_only: true,
      eligible_passage_ids: preRankingEligiblePassageIds,
      quarantined_assertion_ids: quarantinedGraphAssertionIds,
    });
    const finalTopPassageSet = new Set(bundle.top_hits.map((h) => h.passage.passage_id));
    const uriMatch = /:\/\/([^:/]+)/.exec((process.env.REG24_NEO4J_READONLY_URI || "").trim());
    const neo4jHostId = uriMatch ? uriMatch[1].split(".")[0] : null;
    graphRetrievalProvenance = {
      actual_graph_backend: "live_neo4j_aura",
      server_database_name: liveReceipt.server_database_name,
      neo4j_target_instance_id: neo4jHostId,
      neo4j_readonly_username: (process.env.REG24_NEO4J_READONLY_USERNAME || "").trim() || null,
      release_id: liveReceipt.release_id,
      manifest_hash: liveReceipt.manifest_hash,
      applicable_date: liveReceipt.applicable_date,
      silent_fallback_used: false,
      lexical_seed_passage_ids: liveReceipt.lexical_seed_passage_ids,
      lexical_seed_work_ids: liveReceipt.lexical_seed_work_ids,
      traversals_total: liveReceipt.traversals.length,
      traversals_excluded_by_effective_date: liveReceipt.traversals.filter(
        (t) => t.excluded_by_effective_date
      ).length,
      traversals: liveReceipt.traversals.slice(0, 60).map((t) => ({
        ...t,
        present_in_final_evidence_packet:
          !t.excluded_by_effective_date &&
          Boolean(t.admitted_passage_id && finalTopPassageSet.has(t.admitted_passage_id)),
      })),
      admitted_graph_passages_absent_from_lexical_shortlist:
        liveReceipt.admitted_graph_passages_absent_from_lexical_shortlist
          .slice(0, 30)
          .map((p) => ({
            ...p,
            present_in_final_evidence_packet: finalTopPassageSet.has(p.passage_id),
          })),
      final_evidence_passage_ids: bundle.top_hits.map((h) => h.passage.passage_id),
      final_evidence_work_ids: Array.from(new Set(bundle.top_hits.map((h) => h.passage.work_id))),
    };
  } else {
    bundle = retrieveAuthorizedKnowledge(store, {
      question: req.question,
      release_id: releaseId,
      actor,
      applicable_date: retrievalEffectiveDateIso,
      comparison_work_ids: req.comparison_work_ids,
      controlling_work_ids: issueAnalysis.controllingWorkIds,
      incidental_premise_section_ids: issueAnalysis.incidentalPremiseSectionIds,
      demote_rulings_before_iso: issueAnalysis.demoteRulingsIssuedBeforeIso,
      strategy: options?.retrievalStrategy || "hybrid_with_graph",
      strict_verified_graph_only: true,
      eligible_passage_ids: preRankingEligiblePassageIds,
      quarantined_assertion_ids: quarantinedGraphAssertionIds,
    });
    graphRetrievalProvenance = {
      actual_graph_backend: "rc8_packaged_graph",
      server_database_name: null,
      neo4j_target_instance_id: null,
      release_id: releaseId,
      manifest_hash: releaseRec?.manifest_hash || null,
      applicable_date: retrievalEffectiveDateIso,
      silent_fallback_used: false,
      matched_assertions_count: bundle.matched_assertions.length,
      graph_hop_hits_count: bundle.top_hits.filter((h) => h.match_sources.includes("graph_hop"))
        .length,
      final_evidence_passage_ids: bundle.top_hits.map((h) => h.passage.passage_id),
      final_evidence_work_ids: Array.from(new Set(bundle.top_hits.map((h) => h.passage.work_id))),
    };
  }
  const retrievalElapsedMs = Number((performance.now() - tRetrieve0).toFixed(2));
  const captureTopHits = bundle.top_hits.map((h, idx) => ({
    rank: idx + 1,
    passage_id: h.passage.passage_id,
    work_id: h.passage.work_id,
    version_id: h.passage.version_id,
    statement_role: h.passage.statement_role,
    score: h.score,
  }));

  const coverageWarnings: string[] = [...(releaseRec?.coverage_gaps || [])];

  const unresolvedRulingsForLlm =
    shouldRouteAbstentionOrClarifyThroughLiveLlm && bundle.unresolved_explicit_ruling_ids.length > 0
      ? [...bundle.unresolved_explicit_ruling_ids]
      : [];

  // 1a. Explicit nonexistent or partially unresolved official ruling identifier -> Immediate clean abstention in ALL modes, ZERO silent substitution! (AT12a, B01-U10)
  if (bundle.unresolved_explicit_ruling_ids.length > 0 && !shouldRouteAbstentionOrClarifyThroughLiveLlm) {
    const missingLabel = bundle.unresolved_explicit_ruling_ids.join(", ");
    const resolvedIds = bundle.resolved_explicit_ruling_ids || [];
    const abstentionText =
      resolvedIds.length > 0
        ? `ไม่พบข้อมูล / หลักฐานไม่เพียงพอ — ไม่พบหนังสือตอบข้อหารือกรมสรรพากรเลขที่ ${missingLabel} ในคลังข้อมูลที่ผ่านการรับรองของ REG24 (${releaseId}) ระบบจึงระงับการสรุปเปรียบเทียบและไม่นำข้อหารือฉบับอื่นมาสวมรอยแทนโดยพลการ (เฉพาะเลขที่ที่ตรวจสอบพบต้นฉบับจริงในคลังข้อมูลคือ: ${resolvedIds.join(", ")})`
        : `ไม่พบข้อมูล / หลักฐานไม่เพียงพอ — ไม่พบหนังสือตอบข้อหารือกรมสรรพากรเลขที่ ${missingLabel} ในคลังข้อมูลที่ผ่านการรับรองของ REG24 (${releaseId}) ระบบจึงระงับการสรุปข้อกฎหมายและไม่สร้างเลขที่เอกสารหรือนำข้อหารือฉบับอื่นมาอ้างอิงแทน`;
    options?.onRealAppEvidenceAssembly?.({
      release_id: releaseId,
      controlling_date_iso: req.applicable_date ?? null,
      retrieval_elapsed_ms: retrievalElapsedMs,
      retrieval_top_hits: captureTopHits,
      unresolved_explicit_ruling_ids: bundle.unresolved_explicit_ruling_ids,
      pre_llm_response_status: "INSUFFICIENT_EVIDENCE",
      clarification_questions_th: [
        `กรุณาตรวจสอบเลขที่หนังสือตอบข้อหารือ (${missingLabel}) หรือวันที่ออกหนังสืออีกครั้ง`,
      ],
      coverage_warnings_th: coverageWarnings,
      actual_model_packet: [],
    });
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: abstentionText,
      claims: [
        {
          claim_id: `clm.${traceId}.abstain`,
          statement: abstentionText,
          claim_type: "abstention_notice",
          statement_role: "reg24_inference",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "UNSUPPORTED",
        },
      ],
      evidence: [],
      assumptions: [],
      clarification_questions: [
        `กรุณาตรวจสอบเลขที่หนังสือตอบข้อหารือ (${missingLabel}) หรือวันที่ออกหนังสืออีกครั้ง`,
      ],
      coverage_warnings: coverageWarnings,
      applicable_date: req.applicable_date ?? null,
      model_policy_version: "reg24-grounded-legal-v1.1",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
    };
  }

  // 1a-ii. Explicit ruling number exists in another year/date, NOT the year/date requested -> Never substitute another year's homonym!
  if ((bundle.year_mismatched_ruling_lookups?.length || 0) > 0) {
    const m = bundle.year_mismatched_ruling_lookups![0];
    const availSummary = m.available_versions
      .map((v) => `${m.ruling_id} ลงวันที่ ${v.raw_date_text || v.decision_date || "-"} (${v.origin_uri})`)
      .join("; ");
    const mismatchMsg = `ไม่พบข้อมูล / หลักฐานไม่เพียงพอ — ไม่พบหนังสือตอบข้อหารือกรมสรรพากรเลขที่ ${m.ruling_id} ที่ตรงกับวันที่หรือปีที่ระบุ (${m.requested_qualifier}) ในคลังข้อมูลที่ผ่านการรับรองของ REG24 (${releaseId}) ระบบจึงไม่นำข้อหารือเลขที่เดียวกันจากปีอื่นมาแสดงแทนโดยพลการ ทั้งนี้ ฉบับจริงของเลขที่ ${m.ruling_id} ที่มีในคลังข้อมูล ได้แก่: ${availSummary}`;
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: mismatchMsg,
      claims: [
        {
          claim_id: `clm.${traceId}.abstain_year_mismatch`,
          statement: mismatchMsg,
          claim_type: "abstention_notice",
          statement_role: "reg24_inference",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "UNSUPPORTED",
        },
      ],
      evidence: [],
      assumptions: [],
      clarification_questions: [
        `กรุณาระบุวันที่ออกหนังสือที่มีอยู่จริงของ ${m.ruling_id} (${m.available_versions.map((v) => v.raw_date_text).join(" หรือ ")})`,
      ],
      coverage_warnings: coverageWarnings,
      applicable_date: req.applicable_date ?? null,
      model_policy_version: "reg24-grounded-legal-v1.1",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
    };
  }

  // 1b. Out-of-scope non-RD legal domain & quarantined external statute guard (Trial Scope Control)
  const { normalizedQuestionForIdentifiers } = normalizeBilingualQueryForRetrieval(req.question);
  const qArabic = thaiDigitsToArabic(normalizedQuestionForIdentifiers);
  const hasTaxContext =
    /ภาษี|อากรแสตมป์|รัษฎากร|สรรพากร|หัก\s*ณ\s*ที่จ่าย|ภ\.ง\.ด\.|ภ\.พ\.|กค\s*\d|0\d{3}\s*\/|เครดิตภาษี|มูลค่าเพิ่ม|นิติบุคคล|บุคคลธรรมดา|ธุรกิจเฉพาะ/i.test(
      qArabic
    );
  const outOfScopeLawMatch = qArabic.match(
    /(พระราชบัญญัติคุ้มครองแรงงาน|กฎหมายแรงงาน|ประมวลกฎหมายอาญา|ประมวลกฎหมายวิธีพิจารณาความ(?:แพ่ง|อาญา)?|คำพิพากษาศาลฎีกา|พระราชบัญญัติประกันสังคม|พระราชบัญญัติล้มละลาย|พระราชบัญญัติศุลกากร|พิกัดอัตราศุลกากร)/
  );
  if (releaseId.startsWith("rel.B01.") && outOfScopeLawMatch && !hasTaxContext) {
    const uncoveredDomain = outOfScopeLawMatch[1];
    const scopeMsg = `ประเด็นคำถามเกี่ยวกับ "${uncoveredDomain}" อยู่นอกขอบเขตคลังข้อมูลที่ผ่านการรับรองในชุดทดลองใช้งานปัจจุบัน (${releaseId}: ครอบคลุมหนังสือตอบข้อหารือกรมสรรพากร 4,578 รายการ ประมวลรัษฎากร และกฎหมายลำดับรองของกรมสรรพากรที่ตรวจสอบต้นฉบับแล้วเท่านั้น) ระบบจึงระงับการตอบและไม่คาดเดาข้อกฎหมายนอกขอบเขต`;
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: scopeMsg,
      claims: [
        {
          claim_id: `clm.${traceId}.out_of_scope`,
          statement: scopeMsg,
          claim_type: "abstention_notice",
          statement_role: "reg24_inference",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "UNSUPPORTED",
        },
      ],
      evidence: [],
      assumptions: [],
      clarification_questions: [
        "หากต้องการถามภาระภาษีอากรตามประมวลรัษฎากรที่เกี่ยวข้องกับธุรกรรมนี้ กรุณาระบุประเด็นภาษีที่ต้องการตรวจสอบเพิ่มเติม",
      ],
      coverage_warnings: [...coverageWarnings, scopeMsg],
      applicable_date: req.applicable_date ?? null,
      model_policy_version: "reg24-grounded-legal-v1.1",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
    };
  }

  // Direct lookup of a quarantined Royal Decree's statutory text when no ruling is requested
  const directRdMatch = qArabic.match(/พระราชกฤษฎีกา[^0-9]{0,40}ฉบับที่\s*(\d+)/);
  if (
    directRdMatch &&
    bundle.explicit_ruling_ids_in_query.length === 0 &&
    !/ข้อหารือ|หนังสือตอบ|แนววินิจฉัย/.test(qArabic)
  ) {
    const rdNum = directRdMatch[1];
    const rdNumPattern = new RegExp(`ฉบับที่\\s*${rdNum}(?:\\D|$)`);
    const releasePassages = store.getPassagesForRelease(releaseId);
    const hasVerifiedRdWork = releasePassages.some((p) => {
      if (p.extraction_id.startsWith("ext.dep.")) return false;
      const w = state.works[p.work_id];
      if (!w) return false;
      return (
        w.work_id === `subreg.th.rc.royal_decree.${rdNum}` ||
        w.work_id === `subreg.th.rc.royal_decree_${rdNum}` ||
        (w.type === "SubordinateLegislation" &&
          w.title_th.includes("พระราชกฤษฎีกา") &&
          rdNumPattern.test(thaiDigitsToArabic(w.title_th)))
      );
    });
    if (!hasVerifiedRdWork) {
      const isQuarantinedRd = Object.values(state.unresolved_references).some(
        (u) =>
          rdNumPattern.test(thaiDigitsToArabic(u.raw_citation_text)) ||
          rdNumPattern.test(thaiDigitsToArabic(u.governing_instrument || "")) ||
          u.target_hint.endsWith(`.${rdNum}`) ||
          u.target_hint.endsWith(`_${rdNum}`)
      );
      const quarMsg = isQuarantinedRd
        ? `พระราชกฤษฎีกาฯ (ฉบับที่ ${rdNum}) ยังอยู่ระหว่างรอการตรวจรับรองตัวบทต้นฉบับจากราชกิจจานุเบกษาในชุดข้อมูล ${releaseId} ระบบจึงไม่สรุปหรือคาดเดาตัวบทมาตราและวันบังคับใช้ของพระราชกฤษฎีกาฉบับดังกล่าวโดยไม่มีต้นฉบับที่ผ่านการรับรอง ทั้งนี้ ท่านสามารถตรวจสอบตัวบททางการได้จากราชกิจจานุเบกษา (https://ratchakitcha.soc.go.th) หรือเว็บไซต์กรมสรรพากร (https://www.rd.go.th) โดยตรง (สถานะระบบ: usable_as_legal_evidence: false)`
        : `ไม่พบตัวบทพระราชกฤษฎีกาฯ (ฉบับที่ ${rdNum}) ที่ผ่านการตรวจรับรองต้นฉบับในคลังข้อมูลชุด ${releaseId} ระบบจึงระงับการตอบและไม่คาดเดาตัวบทกฎหมาย กรุณาตรวจสอบต้นฉบับจากราชกิจจานุเบกษา (https://ratchakitcha.soc.go.th) หรือเว็บไซต์กรมสรรพากร (https://www.rd.go.th)`;
      return {
        release_id: releaseId,
        knowledge_snapshot_at: snapshotAt,
        status: "INSUFFICIENT_EVIDENCE",
        answer: quarMsg,
        claims: [
          {
            claim_id: `clm.${traceId}.quarantined_statute`,
            statement: quarMsg,
            claim_type: "abstention_notice",
            statement_role: "reg24_inference",
            supporting_passage_ids: [],
            applicable_version_id: null,
            factual_conditions: [],
            exceptions: [],
            counterevidence_passage_ids: [],
            verification_result: "UNSUPPORTED",
          },
        ],
        evidence: [],
        assumptions: [],
        clarification_questions: [
          `หากต้องการดูแนววินิจฉัยหนังสือตอบข้อหารือกรมสรรพากรที่กล่าวถึงพระราชกฤษฎีกา (ฉบับที่ ${rdNum}) กรุณาระบุเลขที่หนังสือตอบข้อหารือหรือถามแนววินิจฉัยของกรมสรรพากรโดยตรง`,
        ],
        coverage_warnings: [...coverageWarnings, quarMsg],
        applicable_date: req.applicable_date ?? null,
        model_policy_version: "reg24-grounded-legal-v1.1",
        trace_id: traceId,
        latency_ms: Math.max(1, Date.now() - startedAt),
      };
    }
  }

  // 2. Final pre-delivery live authorization/withdrawal & shared VAT citation eligibility recheck (SH-16, AT08)
  const freshState = store.getState();
  let liveVerifiedHits = bundle.top_hits.filter((h) =>
    isPassageCurrentlyAuthorizedAndActive(freshState, h.passage, actor) &&
    citationView.passages[h.passage.passage_id]?.eligible_for_publication !== false &&
    evaluateVatCitationEligibility({
      work_id: h.passage.work_id,
      version_id: h.passage.version_id,
      passage_id: h.passage.passage_id,
      resolved_tax_point_iso: retrievalEffectiveDateIso,
      allow_all_cleared_when_tax_point_missing: true,
    }).eligible
  );
  // In exact_lookup mode with an explicit ruling identifier OR explicit Act+Section lookup, scope citations strictly (B01-U01, B02-U01)
  if (
    req.mode === "exact_lookup" &&
    (bundle.explicit_ruling_ids_in_query.length > 0 ||
      (bundle.explicit_section_refs_in_query.length > 0 &&
        (bundle.explicit_instrument_hints_in_query?.length || 0) > 0))
  ) {
    const exactScoped = liveVerifiedHits.filter(
      (h) =>
        h.match_sources.includes("exact_id") ||
        (bundle.explicit_ruling_ids_in_query.length > 0 &&
          h.match_sources.includes("graph_hop") &&
          (freshState.works[h.passage.work_id]?.type === "Provision" ||
            freshState.works[h.passage.work_id]?.type === "ProvisionVersion"))
    );
    if (exactScoped.length > 0) {
      liveVerifiedHits = exactScoped;
    }
  }
  const liveEvidenceCards = bundle.evidence_cards.filter((ec) =>
    liveVerifiedHits.some((h) => h.passage.passage_id === ec.passage_id)
  );

  // 3. Insufficient evidence gate when no relevant authorized passage is found
  if (
    (liveVerifiedHits.length === 0 || liveVerifiedHits[0].score < 1.15) &&
    unresolvedRulingsForLlm.length === 0 &&
    !preCutoffVatConstraintForLlm
  ) {
    const msg =
      "ไม่พบข้อมูล / หลักฐานไม่เพียงพอ — ไม่พบหลักฐานข้อกฎหมายหรือหนังสือตอบข้อหารือที่ได้รับอนุญาตและตรงกับประเด็นคำถามอย่างเพียงพอในคลังข้อมูลชุดปัจจุบัน ระบบจึงไม่คาดเดาคำตอบทางภาษี";
    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: msg,
      claims: [
        {
          claim_id: `clm.${traceId}.insufficient`,
          statement: msg,
          claim_type: "abstention_notice",
          statement_role: "reg24_inference",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "UNSUPPORTED",
        },
      ],
      evidence: [],
      assumptions: [],
      clarification_questions: [
        "กรุณาระบุประเภทภาษี เลขที่มาตราแห่งประมวลรัษฎากร หรือข้อเท็จจริงของธุรกรรมเพิ่มเติม",
      ],
      coverage_warnings: coverageWarnings,
      applicable_date: req.applicable_date ?? null,
      model_policy_version: "reg24-grounded-legal-v1.1",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
    };
  }

  const availablePassages: Passage[] = liveVerifiedHits.map((h) => h.passage);

  const isComparisonMode =
    req.mode === "comparison" ||
    (req.comparison_work_ids && req.comparison_work_ids.length >= 2) ||
    bundle.explicit_ruling_ids_in_query.length >= 2 ||
    /เปรียบเทียบ/.test(req.question);

  let singleExplicitRulingPassage: Passage | undefined;
  if (!isComparisonMode && bundle.explicit_ruling_ids_in_query.length === 1) {
    const targetRId = bundle.explicit_ruling_ids_in_query[0];
    const targetWithGk = targetRId.startsWith("กค ") ? targetRId : `กค ${targetRId}`;
    const targetWithoutGk = targetRId.replace(/^กค\s+/, "");
    singleExplicitRulingPassage = availablePassages.find((p) => {
      if (p.statement_role !== "official_conclusion") return false;
      const w = freshState.works[p.work_id];
      if (!w || w.type !== "TaxRuling") return false;
      return w.official_identifiers.some(
        (oid) =>
          oid.normalized === targetRId ||
          oid.normalized === targetWithGk ||
          oid.normalized === targetWithoutGk
      );
    });
  }

  // Scope conditions, exceptions & quarantined-law warnings strictly to the primary work(s) being answered so Hop-2 neighbor rulings never leak unrelated warnings
  const conditionScopeWorkIds = new Set<string>(
    isComparisonMode
      ? availablePassages.slice(0, 4).map((p) => p.work_id)
      : singleExplicitRulingPassage
        ? [singleExplicitRulingPassage.work_id]
        : availablePassages[0]
          ? [
              (
                availablePassages.find(
                  (p) =>
                    p.statement_role === "official_conclusion" ||
                    p.statement_role === "statutory_text"
                ) || availablePassages[0]
              ).work_id,
            ]
          : []
  );

  const quarantinedCitationsForAnswer = Array.from(
    new Set(
      Object.values(freshState.unresolved_references)
        .filter((u) => conditionScopeWorkIds.has(u.source_work_id) && !u.usable_as_legal_evidence)
        .map((u) => u.raw_citation_text)
    )
  ).slice(0, 4);
  if (quarantinedCitationsForAnswer.length > 0) {
    coverageWarnings.push(
      `หมายเหตุขอบเขตหลักฐาน: เอกสารที่อ้างอิงมีการกล่าวถึงกฎหมายภายนอกที่ยังอยู่ในทะเบียนกักกัน (usable_as_legal_evidence: false) ได้แก่ ${quarantinedCitationsForAnswer.join(", ")} — ระบบแสดงเฉพาะเนื้อหาหนังสือตอบข้อหารือ/บทบัญญัติที่รับรองต้นฉบับแล้ว และไม่ใช้ตัวบทที่ถูกกักกันเป็นหลักฐานยืนยัน`
    );
  }
  const allReleasePassages = store
    .getPassagesForRelease(releaseId)
    .filter((p) => citationView.passages[p.passage_id]?.eligible_for_publication !== false);
  const allAcceptedAssertions = store.getAcceptedAssertionsForRelease(releaseId);

  const extractedConditions = new Set<string>();
  const extractedExceptions = new Set<string>();
  const isCleanCompleteStoredQualification = (s: string) => {
    const t = s.trim();
    if (!t || t.length < 15) return false;
    if (/^(?:หากำไร|หากฎหมาย|เมื่อ\s*(?:วันที่|วัน|เดือน|ปี|พ\.ศ\.|คราว|ครั้ง|ใด(?:\s|$)))/u.test(t)) {
      return false;
    }
    if (/[\u0E40-\u0E44\u0E31]$/u.test(t)) return false;
    return true;
  };

  for (const scopeWorkId of conditionScopeWorkIds) {
    const scopeWork = freshState.works[scopeWorkId];
    if (scopeWork?.type === "TaxRuling") {
      // Derive complete, non-truncated conditions & exceptions directly from the reassembled full conclusion units
      const seed = availablePassages.find(
        (p) => p.work_id === scopeWorkId && p.statement_role === "official_conclusion"
      );
      if (seed) {
        const units = reassembleOrderedSectionUnits(seed, allReleasePassages, freshState, actor);
        const reassembled = units.map((u) => u.exact_text).join("\n");
        const parsed = extractConditionsAndExceptions(reassembled);
        for (const c of parsed.conditions) extractedConditions.add(c);
        for (const e of parsed.exceptions) extractedExceptions.add(e);
      }
    } else {
      for (const a of bundle.matched_assertions) {
        if (a.subject !== scopeWorkId) continue;
        for (const c of a.qualifications.conditions || []) {
          if (isCleanCompleteStoredQualification(c)) extractedConditions.add(c.trim());
        }
        for (const e of a.qualifications.exceptions || []) {
          if (isCleanCompleteStoredQualification(e)) extractedExceptions.add(e.trim());
        }
      }
    }
  }

  // 4. Missing material facts check (AT12b, B01-U09 + Decisive Missing Taxpayer Fact Check)
  const explicitMissingFactQuestions = [
    ...detectMissingFactSignals(req.question),
    ...issueAnalysis.decisiveMissingFactQuestionsTh,
  ];
  const hasExplicitUnknownFactSignal = explicitMissingFactQuestions.length > 0;
  if (hasExplicitUnknownFactSignal && issueAnalysis.decisiveMissingFactQuestionsTh.length === 0) {
    for (const cond of Array.from(extractedConditions).slice(0, 2)) {
      explicitMissingFactQuestions.push(`เงื่อนไขตามแนววินิจฉัยที่ต้องตรวจสอบ: ${cond}`);
    }
  }

  const temporalCtx = parseQueryTemporalAndIntentContext({
    question: normalizedQuestionForIdentifiers,
    applicableDate: req.applicable_date,
    mode: req.mode,
    explicitRulingIds: bundle.explicit_ruling_ids_in_query,
  });

  const claims: ClaimLedgerItem[] = [];
  const answerSections: string[] = [];
  const verificationPassageMap = new Map<string, Passage>(
    availablePassages.map((p) => [p.passage_id, p])
  );

  // ============================================================================
  // STAGING-ONLY GROUNDED LLM ANSWER PATH (Zero Prewritten Legal Conclusion Templates)
  // Triggered behind `REG24_GROUNDED_LLM_STAGING_ENABLED=true` or non-production
  // `answer_generation_mode: "llm_grounded"`. Strictly disabled in production.
  // ============================================================================
  if (isGroundedLlmStagingModeEnabled(req) && req.mode !== "exact_lookup") {
    const rawQ = options?.rawOriginalQuestion || req.question;
    const regexFactLedger = buildStructuredCaseFactLedger({
      question: rawQ,
      applicableDate: req.applicable_date ?? null,
      conversationHistory: req.conversation_history,
    });
    let factLedger: StructuredCaseFactLedger = regexFactLedger;
    let activeFactDeltaAudit: FactDeltaAuditRecord | null = null;

    // C12 Workstream A (A2 + A3 + A4):
    // On follow-up turns (`turn >= 2`) for VAT temporal/lot matters, extract a typed `FactDelta`
    // using constrained `gemini-4-neon @ low` (temperature 0, no fallback), apply it deterministically
    // via pure `applyFactDelta(priorLedger, delta)` (never copying prior allocation records), log any
    // cross-check disagreement with the legacy regex ledger, and fail closed on low confidence / unapplied corrections.
    const priorUserTurns = (req.conversation_history || []).filter(
      (t) => t.role === "user" && typeof t.content === "string" && t.content.trim().length > 0
    );
    const hasLiveGeminiKey = Boolean(
      (
        process.env.GEMINI_API_KEY ||
        process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
        process.env.GOOGLE_API_KEY ||
        ""
      ).trim()
    );
    const skipModelDeltaInOfflineMockVitest =
      Boolean(process.env.VITEST) &&
      Boolean(options?.llmMockInvokerForTesting) &&
      !options?.mockFactDeltaExtractorForTesting &&
      !hasLiveGeminiKey;

    if (
      priorUserTurns.length >= 1 &&
      !options?.captureRealAppEvidenceAssemblyOnly &&
      !skipModelDeltaInOfflineMockVitest
    ) {
      let priorLedger = buildStructuredCaseFactLedger({
        question: priorUserTurns[priorUserTurns.length - 1].content,
        applicableDate: null,
        conversationHistory: priorUserTurns.slice(0, -1),
      });

      // If an intermediate prior turn (turn k >= 2 in a 3+ turn chain) was itself a non-regex correction
      // (e.g., English turn 2 followed by turn 3), replay its structured FactDelta before applying the current turn.
      if (priorUserTurns.length >= 2 && shouldRunStructuredFactDelta(priorLedger)) {
        let chainedLedger = buildStructuredCaseFactLedger({
          question: priorUserTurns[0].content,
          applicableDate: null,
          conversationHistory: [],
        });
        let chainedFromStart = false;
        for (let ti = 1; ti < priorUserTurns.length; ti++) {
          const stepTurnText = priorUserTurns[ti].content;
          const stepRegexLedger = buildStructuredCaseFactLedger({
            question: stepTurnText,
            applicableDate: null,
            conversationHistory: priorUserTurns.slice(0, ti),
          });
          const beforeH = computeLedgerStateHash(chainedLedger);
          const regexH = computeLedgerStateHash(stepRegexLedger);
          if (chainedFromStart || (hasCorrectionKeywords(stepTurnText) && beforeH === regexH)) {
            chainedFromStart = true;
            const prevStepExtraction = await extractStructuredFactDeltaWithModel({
              priorLedger: chainedLedger,
              userTurnText: stepTurnText,
              overrideModel:
                process.env.VERCEL_ENV !== "production" ? req.override_model ?? null : null,
              thinkingLevel: "low",
              stageTracer,
              mockExtractorForTesting: options?.mockFactDeltaExtractorForTesting,
            });
            if (prevStepExtraction.validation.valid && prevStepExtraction.validation.normalized_delta) {
              chainedLedger = applyFactDelta(
                chainedLedger,
                prevStepExtraction.validation.normalized_delta,
                { userTurnText: stepTurnText, applicableDate: null }
              );
            }
          } else {
            chainedLedger = stepRegexLedger;
          }
        }
        if (chainedFromStart) {
          priorLedger = chainedLedger;
        }
      }

      if (shouldRunStructuredFactDelta(priorLedger)) {
        const ledgerBeforeHash = computeLedgerStateHash(priorLedger);
        const deltaExtraction = await extractStructuredFactDeltaWithModel({
          priorLedger,
          userTurnText: rawQ,
          overrideModel:
            process.env.VERCEL_ENV !== "production" ? req.override_model ?? null : null,
          thinkingLevel: "low",
          stageTracer,
          mockExtractorForTesting: options?.mockFactDeltaExtractorForTesting,
        });

        if (deltaExtraction.provider_failed) {
          const fc = deltaExtraction.invocation_audit.failure_classification || "PROVIDER_UNAVAILABLE";
          const unableMsg = `ไม่สามารถสกัดการเปลี่ยนแปลงข้อเท็จจริงในรอบถามต่อจากแบบจำลองภาษาได้ในขณะนี้ (Trace ID: ${traceId}, ${fc}) — ระบบระงับการคำนวณและไม่นำข้อมูลเดิมที่อาจล้าสมัยมาใช้แทนโดยอัตโนมัติ (No Silent Fallback)`;
          return {
            release_id: releaseId,
            knowledge_snapshot_at: snapshotAt,
            status: "REVIEW_REQUIRED",
            answer: unableMsg,
            claims: [],
            evidence: [],
            assumptions: [],
            clarification_questions: [],
            coverage_warnings: [
              `[${fc}] FactDelta extraction failed (${deltaExtraction.invocation_audit.error_summary || "provider unavailable"}); silent fallback disabled.`,
            ],
            applicable_date: req.applicable_date ?? null,
            model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
            trace_id: traceId,
            latency_ms: Math.max(1, Date.now() - startedAt),
            execution_provenance: {
              ...buildProvenance(),
              model_id: `${deltaExtraction.invocation_audit.provider}:${deltaExtraction.invocation_audit.requested_model}`,
              model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
              generation_mode: "llm_grounded",
              execution_mode: deltaExtraction.invocation_audit.live_provider_called
                ? "llm_invoked"
                : "rule_only_model_not_invoked",
              provider_invocation: {
                provider: deltaExtraction.invocation_audit.provider,
                requested_model: deltaExtraction.invocation_audit.requested_model,
                resolved_model: deltaExtraction.invocation_audit.resolved_model,
                actual_model_invoked: deltaExtraction.invocation_audit.resolved_model,
                live_provider_called: deltaExtraction.invocation_audit.live_provider_called,
                silent_fallback_disabled: true,
                failure_classification: fc,
                error_summary: deltaExtraction.invocation_audit.error_summary,
                latency_ms: deltaExtraction.invocation_audit.latency_ms,
                stage: "fact_delta_extraction",
              },
              ledger_before_hash: ledgerBeforeHash,
              ledger_after_hash: ledgerBeforeHash,
            },
          };
        }

        const candidateLedger =
          deltaExtraction.validation.valid && deltaExtraction.validation.normalized_delta
            ? applyFactDelta(priorLedger, deltaExtraction.validation.normalized_delta, {
                userTurnText: rawQ,
                applicableDate: req.applicable_date ?? null,
              })
            : priorLedger;
        const ledgerAfterHash = computeLedgerStateHash(candidateLedger);

        const summarizeAlloc = (l: StructuredCaseFactLedger): string => {
          const place =
            l.material_facts.find((f) => f.fact_key === "vat_place_of_use")?.normalized_category ||
            "";
          const placeSuffix = place ? `|use:${place}` : "";
          const rec = l.temporal_facts.vat_portion_allocation_record;
          if (!rec) return `ctrl:${l.temporal_facts.controlling_tax_point.iso_date || "null"}${placeSuffix}`;
          return (
            rec.lot_allocations
              .map((a) => `${a.lot_id}=${a.controlling_tax_point_iso}:${a.decree_window}:${a.taxable_base_thb}`)
              .sort()
              .join("|") + placeSuffix
          );
        };
        const deltaSig = summarizeAlloc(candidateLedger);
        const regexSig = summarizeAlloc(regexFactLedger);
        const deltaDisagreement = deltaSig !== regexSig;
        const deltaDisagreementSummary = deltaDisagreement
          ? `delta=[${deltaSig}] vs regex=[${regexSig}]`
          : null;

        const failClosed = evaluateFactDeltaFailClosed({
          userTurnText: rawQ,
          priorLedger,
          extraction: deltaExtraction,
          ledgerBeforeHash,
          ledgerAfterHash,
        });

        activeFactDeltaAudit = {
          schema_version: "reg24.fact_delta.v1",
          turn_number: priorUserTurns.length + 1,
          fact_delta: deltaExtraction.validation.normalized_delta ?? deltaExtraction.raw_delta,
          validation_passed: deltaExtraction.validation.valid,
          validation_rejection_reasons: deltaExtraction.validation.rejection_reasons,
          ledger_before_hash: ledgerBeforeHash,
          ledger_after_hash: ledgerAfterHash,
          ledger_changed: ledgerBeforeHash !== ledgerAfterHash,
          delta_disagreement: deltaDisagreement,
          delta_disagreement_summary: deltaDisagreementSummary,
          fail_closed_triggered: failClosed.fail_closed,
          fail_closed_reason: failClosed.reason,
          invocation_audit: deltaExtraction.invocation_audit,
        };

        candidateLedger.fact_delta_audit = activeFactDeltaAudit;

        if (failClosed.fail_closed && failClosed.clarification_question_th) {
          const clarifyQ = failClosed.clarification_question_th;
          return {
            release_id: releaseId,
            knowledge_snapshot_at: snapshotAt,
            status: "NEEDS_CLARIFICATION",
            answer: clarifyQ,
            claims: [],
            evidence: [],
            assumptions: [],
            clarification_questions: [clarifyQ],
            coverage_warnings: [...coverageWarnings],
            applicable_date: req.applicable_date ?? null,
            model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
            trace_id: traceId,
            latency_ms: Math.max(1, Date.now() - startedAt),
            execution_provenance: {
              ...buildProvenance(),
              model_id: `${deltaExtraction.invocation_audit.provider}:${deltaExtraction.invocation_audit.resolved_model || deltaExtraction.invocation_audit.requested_model}`,
              model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
              generation_mode: "llm_grounded",
              execution_mode: "llm_invoked",
              provider_invocation: deltaExtraction.invocation_audit as unknown as Record<string, unknown>,
              fact_delta: activeFactDeltaAudit.fact_delta as unknown as Record<string, unknown> | null,
              ledger_before_hash: ledgerBeforeHash,
              ledger_after_hash: ledgerAfterHash,
              delta_disagreement: deltaDisagreement,
              delta_disagreement_summary: deltaDisagreementSummary,
              configuration: {
                ...buildProvenance().configuration,
                grounded_llm_staging_enabled: true,
                template_fallback_disabled: true,
              },
            },
            llm_audit_trace: {
              schema_version: "reg24.llm_audit_trace.v1",
              generation_mode: "llm_grounded",
              staging_flag_active: true,
              template_fallback_used: false,
              input_fact_ledger: candidateLedger,
              fact_delta: activeFactDeltaAudit.fact_delta,
              ledger_before_hash: ledgerBeforeHash,
              ledger_after_hash: ledgerAfterHash,
              delta_disagreement: deltaDisagreement,
              delta_disagreement_summary: deltaDisagreementSummary,
              fact_delta_audit: activeFactDeltaAudit,
              supplied_passages: [],
              consumed_passage_ids: [],
              consumed_passage_versions: [],
              claims_before_verification: [],
              claims_after_verification: [],
              rejected_claims: [],
              rejected_calculations: [],
              final_answer_revision_id: null,
            },
          };
        }

        factLedger = candidateLedger;
      }
    }

    const candidatePassages: Passage[] = [];
    const seenWorkIds = new Set<string>();
    const rawPassagesById = new Map<string, Passage>();
    const mergedUserBlob = [
      ...factLedger.user_turns.map((t) => t.cleaned_active_text),
      ...factLedger.material_facts.map((f) => `${f.original_text_th} ${f.normalized_category}`),
    ].join(" ");
    const isGiftContext =
      factLedger.material_facts.some((f) => f.normalized_category === "GRATUITOUS_TRANSFER_NO_CONSIDERATION") ||
      /(?:โดยเสน่หา|โดยไม่มีค่าตอบแทน|ภาษีการรับให้|อุปการะ|(?:ยก|โอน|มอบ)[^\n]{0,55}ให้)/.test(mergedUserBlob);
    const isImmovableOrWhtDeductionContext =
      /(?:อสังหาริมทรัพย์|ที่ดิน|ห้องชุด|คอนโด|อาคาร|บ้าน|หักค่าใช้จ่าย|ถือครอง|สำนักงานที่ดิน)/.test(
        mergedUserBlob
      );
    const subsectionSelectionHint = [
      mergedUserBlob,
      isGiftContext || isImmovableOrWhtDeductionContext
        ? "(26) (27) (28) (4) (5) (6) (4/1) (7) (8) ทางอื่นนอกจาก (ก)"
        : "",
      /ภาษีธุรกิจเฉพาะ|ขายที่ดิน|มรดก|ซื้อ/.test(mergedUserBlob) ? "มาตรา 4 (6) (ข) (ค) (ง) 165 ใบรับ 28" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const isMissingVatTaxPointPreCheck =
      !factLedger.temporal_facts.controlling_tax_point.iso_date &&
      !(
        factLedger.temporal_facts.controlling_tax_point.is_split_payment_multi_tax_point &&
        (factLedger.temporal_facts.split_payment_tax_points?.length || 0) >= 2
      ) &&
      (/ภาษีมูลค่าเพิ่ม|\bVAT\b/i.test(mergedUserBlob) ||
        factLedger.material_facts.some((f) => f.fact_key === "vat_transaction_type")) &&
      bundle.explicit_ruling_ids_in_query.length === 0;

    const appendWorkPassages = (
      workId: string,
      seedOverride?: Passage,
      maxUnitsOverride?: number
    ) => {
      if (seenWorkIds.has(workId)) return;
      const seed =
        seedOverride ||
        availablePassages.find(
          (p) =>
            p.work_id === workId &&
            (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
            !p.extraction_id.startsWith("ext.dep.") &&
            !isNavigationOrBoilerplatePassageText(p.exact_text)
        ) ||
        allReleasePassages.find(
          (p) =>
            p.work_id === workId &&
            (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
            !p.extraction_id.startsWith("ext.dep.") &&
            !isNavigationOrBoilerplatePassageText(p.exact_text) &&
            isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
        );
      if (!seed) return;
      const workObj = freshState.works[workId];
      if (
        !singleExplicitRulingPassage &&
        workObj?.type === "TaxRuling" &&
        isTaxRulingDomainIncompatibleWithQuery(mergedUserBlob, workObj.title_th || "", seed.exact_text || "")
      ) {
        return;
      }
      const orderedUnits = reassembleOrderedSectionUnits(seed, allReleasePassages, freshState, actor);
      const narrowed = selectRelevantPassagesForClaimWork(
        workId,
        orderedUnits,
        subsectionSelectionHint
      );
      seenWorkIds.add(workId);
      const defaultMissingVatCap = isMissingVatTaxPointPreCheck
        ? /^subreg\.th\.rc\.royal_decree\.(780|790|799|807)$/.test(workId)
          ? 1
          : 2
        : undefined;
      const perWorkUnitCap =
        maxUnitsOverride ??
        defaultMissingVatCap ??
        (workId === "prov.th.rc.50" ||
        workId === "prov.th.rc.48" ||
        workId === "prov.th.rc.42" ||
        workId === "prov.th.rc.47"
          ? 5
          : 4);
      for (const u of narrowed.slice(0, perWorkUnitCap)) {
        const llmCtrlIso = factLedger.temporal_facts.controlling_tax_point.iso_date;
        const llmSplitDates = factLedger.temporal_facts.controlling_tax_point
          .is_split_payment_multi_tax_point
          ? (factLedger.temporal_facts.split_payment_tax_points || []).map((sp) => sp.iso_date)
          : null;
        const llmConflictDates =
          factLedger.temporal_facts.controlling_tax_point.is_ambiguous &&
          factLedger.temporal_facts.controlling_tax_point.ambiguity_reason_th?.includes("ขัดแย้ง")
            ? [llmCtrlIso, factLedger.temporal_facts.legal_as_of_date].filter((d): d is string =>
                Boolean(d)
              )
            : null;
        const vatElig = evaluateVatCitationEligibility({
          work_id: u.work_id,
          version_id: u.version_id,
          passage_id: u.passage_id,
          resolved_tax_point_iso:
            llmSplitDates && llmSplitDates.length >= 2
              ? null
              : llmConflictDates && llmConflictDates.length >= 2
                ? null
                : llmCtrlIso,
          allowed_tax_point_isos:
            llmSplitDates && llmSplitDates.length >= 2
              ? llmSplitDates
              : llmConflictDates && llmConflictDates.length >= 2
                ? llmConflictDates
                : null,
          allow_all_cleared_when_tax_point_missing: true,
        });
        if (!vatElig.eligible) continue;
        const slice2Elig = evaluateSlice2ClauseTemporalEligibility({
          work_id: u.work_id,
          passage_id: u.passage_id,
          applicable_date_iso: llmCtrlIso,
        });
        if (!slice2Elig.eligible) continue;
        if (!rawPassagesById.has(u.passage_id)) {
          rawPassagesById.set(u.passage_id, u);
          candidatePassages.push(u);
        }
      }
    };

    // 1. Prioritize controlling statutory & subordinate works mapped to the transaction
    for (const ctrlWorkId of issueAnalysis.controllingWorkIds) {
      appendWorkPassages(ctrlWorkId);
    }
    if (issueAnalysis.controllingWorkIds.includes("prov.th.rc.41_ทวิ")) {
      appendWorkPassages("prov.th.rc.42");
      appendWorkPassages("prov.th.rc.48");
    }
    if (
      issueAnalysis.controllingWorkIds.includes("prov.th.rc.91/2") ||
      /(?:ภาษีธุรกิจเฉพาะ|91\/2|ฉบับที่\s*342)/.test(mergedUserBlob)
    ) {
      appendWorkPassages("prov.th.rc.91/2");
      appendWorkPassages("prov.th.rc.91/5");
      appendWorkPassages("prov.th.rc.91/6");
      appendWorkPassages("subreg.th.rc.royal_decree.342");
    }

    // 2. For VAT queries, route governing provisions strictly by VAT regime & controlling tax-point date
    //    (keeping ordinary domestic VAT distinct from zero-rating §80/1, exemptions §81, mixed-use §82/6, and cross-border!)
    if (
      /ภาษีมูลค่าเพิ่ม|\bVAT\b/i.test(mergedUserBlob) ||
      factLedger.material_facts.some((f) => f.fact_key === "vat_transaction_type")
    ) {
      const ctrlDate = factLedger.temporal_facts.controlling_tax_point.iso_date;
      const activeVatPlaceOfUse =
        factLedger.material_facts.find((f) => f.fact_key === "vat_place_of_use")
          ?.normalized_category || null;
      const isActiveDomesticServiceUse =
        activeVatPlaceOfUse === "SERVICE_USED_IN_THAILAND_DOMESTIC";
      const isActiveOverseasServiceUse =
        activeVatPlaceOfUse === "SERVICE_USED_ENTIRELY_ABROAD_EXPORT";
      const isActiveMixedOrUnknownServiceUse =
        isPartialMixedOrUnknownServiceUseCategory(activeVatPlaceOfUse);
      const isThaiProviderService =
        factLedger.material_facts.some(
          (f) => f.fact_key === "vat_transaction_type" && f.normalized_category === "VAT_PROVISION_OF_SERVICE"
        ) &&
        factLedger.material_facts.some(
          (f) => f.fact_key === "vat_registrant_status" && f.normalized_category === "THAI_VAT_REGISTERED_OPERATOR"
        );

      const analyzerRoutedExportOnly =
        issueAnalysis.controllingWorkIds.includes("prov.th.rc.80/1") &&
        !issueAnalysis.controllingWorkIds.includes("prov.th.rc.80");
      const rawTextMentionsExportOrZeroRate =
        analyzerRoutedExportOnly ||
        /ส่งออก|อัตราร้อยละ\s*0|ร้อยละ\s*0|อัตราศูนย์|นำไป(?:ใช้|ก่อสร้าง|ดำเนินการ)[^\n]{0,25}(?:ในต่างประเทศ|นอกราชอาณาจักร)|ใช้บริการในต่างประเทศ|นอกราชอาณาจักร|มาตรา\s*80\/1/i.test(
          mergedUserBlob
        );
      // Route strictly from the ACTIVE service-use location when established in the fact ledger —
      // NEVER let superseded overseas conversation text or a foreign customer's address force the export path
      // after a domestic-use correction, and NEVER let stale domestic wording override a Thailand->overseas correction!
      const asksExportOrZeroRate = isActiveDomesticServiceUse
        ? false
        : isActiveOverseasServiceUse
          ? true
          : rawTextMentionsExportOrZeroRate;
      const asksExempt = /ยกเว้นภาษีมูลค่าเพิ่ม|มาตรา\s*81|พืชผลทางการเกษตร|หนังสือพิมพ์|ตำราเรียน|สถานพยาบาล/i.test(
        mergedUserBlob
      );
      const asksMixedUse = /เฉลี่ยภาษีซื้อ|มาตรา\s*82\/6|ทั้งกิจการที่ต้องเสีย.*และ.*ยกเว้น/i.test(
        mergedUserBlob
      );
      const asksCrossBorderInbound =
        !isActiveDomesticServiceUse &&
        !isActiveOverseasServiceUse &&
        !isThaiProviderService &&
        /ภ\.พ\.36|มาตรา\s*83\/6|มาตรา\s*77\/2|ผู้ประกอบการ.*ต่างประเทศ|ชำระค่าบริการไปต่างประเทศ/i.test(
          mergedUserBlob
        );

      const vatCoreWorkIds: string[] = [];
      const historicalContextWorkIds = new Set<string>();
      const nonGoverningContrastWorkIds = new Set<string>();
      const isExplicitSec80_1Lookup =
        !isActiveDomesticServiceUse &&
        /มาตรา\s*80\/1(?:\s*\([0-9ก-ฮ]+\))?/.test(mergedUserBlob) &&
        !/(?:พระราชกฤษฎีกา|พ\.ร\.ฎ\.|ร้อยละ\s*7|7%|มาตรา\s*80(?![/0-9]))/.test(mergedUserBlob);
      const isIncidentalVatInWhtOnly =
        !issueAnalysis.implicatedRegimes.includes("VAT_RATE") &&
        issueAnalysis.implicatedRegimes.some((r) => r.startsWith("WHT_"));
      const explicitlyAsksDomesticRate =
        /(?:ร้อยละ\s*7|7%|พระราชกฤษฎีกา(?:ฉบับที่|\s*\(ฉบับที่)\s*(?:780|790|799|807)|พ\.ร\.ฎ\.\s*(?:ฉบับที่\s*)?(?:780|790|799|807)|มาตรา\s*80(?![/0-9]))/.test(
          mergedUserBlob
        );
      const isDomesticVatRateQuery =
        !isIncidentalVatInWhtOnly &&
        !isExplicitSec80_1Lookup &&
        (isActiveDomesticServiceUse ||
          isActiveMixedOrUnknownServiceUse ||
          (!isActiveOverseasServiceUse &&
            ((!asksExportOrZeroRate && !asksExempt && !asksMixedUse && !asksCrossBorderInbound) ||
              explicitlyAsksDomesticRate)));

      // Uncovered standard-rate VAT tax point (not covered by any Legal-cleared Slice 1 decree:
      // 2017-10-01..2018-09-30 quarantined RD 646, 2018-10-01..2023-09-30 quarantined gap, < 2017-10-01,
      // or > 2027-09-30 post-RD 807) -> Cite RC §80 for statutory framework ONLY and abstain cleanly!
      if (
        !shouldRouteAbstentionOrClarifyThroughLiveLlm &&
        isDomesticVatRateQuery &&
        !asksExportOrZeroRate &&
        !asksExempt &&
        !asksMixedUse &&
        !asksCrossBorderInbound &&
        ctrlDate &&
        !isTaxPointCoveredByClearedVatDecree(ctrlDate)
      ) {
        const gapMsg = buildUncoveredStandardRateVatMessageTh({
          taxPointIso: ctrlDate,
          releaseId,
        });
        const rc80Psg = allReleasePassages.find(
          (p) =>
            p.work_id === CLEARED_VAT_STATUTORY_FRAMEWORK.work_id &&
            isPassageCurrentlyAuthorizedAndActive(freshState, p, actor) &&
            evaluateVatCitationEligibility({
              work_id: p.work_id,
              version_id: p.version_id,
              passage_id: p.passage_id,
              resolved_tax_point_iso: ctrlDate,
            }).eligible
        );
        const uncoveredEv: EvidenceCard[] = [];
        if (rc80Psg) {
          ensureEvidenceCardsForPassages(
            [rc80Psg],
            uncoveredEv,
            freshState,
            allAcceptedAssertions
          );
        }
        options?.onRealAppEvidenceAssembly?.({
          release_id: releaseId,
          controlling_date_iso: ctrlDate,
          retrieval_elapsed_ms: retrievalElapsedMs,
          retrieval_top_hits: captureTopHits,
          unresolved_explicit_ruling_ids: bundle.unresolved_explicit_ruling_ids,
          pre_llm_response_status: "INSUFFICIENT_EVIDENCE",
          clarification_questions_th: [
            `กรุณาตรวจสอบต้นฉบับราชกิจจานุเบกษาของพระราชกฤษฎีกาลดอัตราภาษีมูลค่าเพิ่มที่ใช้บังคับสำหรับวันที่ ${ctrlDate} โดยตรง`,
          ],
          coverage_warnings_th: [...coverageWarnings, gapMsg],
          actual_model_packet: [],
        });
        return {
          release_id: releaseId,
          knowledge_snapshot_at: snapshotAt,
          status: "INSUFFICIENT_EVIDENCE",
          answer: gapMsg,
          claims: [
            {
              claim_id: `clm.${traceId}.abstain_historical_vat_gap`,
              statement: gapMsg,
              claim_type: "abstention_notice",
              statement_role: rc80Psg ? "statutory_text" : "reg24_inference",
              supporting_passage_ids: rc80Psg ? [rc80Psg.passage_id] : [],
              applicable_version_id: rc80Psg ? rc80Psg.version_id : null,
              factual_conditions: [],
              exceptions: [],
              counterevidence_passage_ids: [],
              verification_result: rc80Psg ? "VERIFIED" : "UNSUPPORTED",
            },
          ],
          evidence: uncoveredEv,
          assumptions: [],
          clarification_questions: [
            `กรุณาตรวจสอบต้นฉบับราชกิจจานุเบกษาของพระราชกฤษฎีกาลดอัตราภาษีมูลค่าเพิ่มที่ใช้บังคับสำหรับวันที่ ${ctrlDate} โดยตรง`,
          ],
          coverage_warnings: [...coverageWarnings, gapMsg],
          applicable_date: req.applicable_date ?? null,
          model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
          trace_id: traceId,
          latency_ms: Math.max(1, Date.now() - startedAt),
          execution_provenance: buildProvenance(),
        };
      }

      const asksForeignAidOrLoanZeroRate =
        /(?:80\/1\s*\(4\)|ประกาศอธิบดี[^\n]{0,35}ฉบับที่\s*28|เงินช่วยเหลือจากต่างประเทศ|เงินกู้จากต่างประเทศ|โครงการเงินกู้|โครงการเงินช่วยเหลือ)/.test(
          mergedUserBlob
        );
      if (asksForeignAidOrLoanZeroRate) {
        vatCoreWorkIds.push("prov.th.rc.80/1", "subreg.th.rd.dg_vat.28");
      }

      // Pre-2011 DG VAT 105 Clause 2(1) historical wording exclusion guard (< 2011-03-29):
      // Consolidated RD webpage (`3288.html`) ONLY establishes Clause 2(1) as amended by DG VAT 181
      // effective >= 2011-03-29; refuse backfilling pre-2011 Clause 2(1) wording from consolidated text!
      const asksDgVat105Clause21Service =
        !asksForeignAidOrLoanZeroRate &&
        (asksExportOrZeroRate ||
          isActiveMixedOrUnknownServiceUse ||
          /(?:ประกาศอธิบดี[^\n]{0,35}ฉบับที่\s*105|ข้อ\s*2\s*\(1\)|80\/1\s*\(2\))/.test(
            mergedUserBlob
          )) &&
        !/ต่อเรือ|ซ่อมแซมอากาศยาน|ประกันวินาศภัย|เขตปลอดอากร/.test(mergedUserBlob);
      if (
        asksDgVat105Clause21Service &&
        ctrlDate &&
        ctrlDate < DG_VAT_105_CLAUSE_2_1_EFFECTIVE_FROM
      ) {
        const abstainMsg = buildPre2011DgVat105Clause21AbstentionMessageTh({
          applicableDateIso: ctrlDate,
          releaseId,
        });
        const rc801Psg = allReleasePassages.find(
          (p) =>
            p.work_id === "prov.th.rc.80/1" &&
            isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
        );
        const abstainEv: EvidenceCard[] = [];
        if (rc801Psg) {
          ensureEvidenceCardsForPassages(
            [rc801Psg],
            abstainEv,
            freshState,
            allAcceptedAssertions
          );
        }
        options?.onRealAppEvidenceAssembly?.({
          release_id: releaseId,
          controlling_date_iso: ctrlDate,
          retrieval_elapsed_ms: retrievalElapsedMs,
          retrieval_top_hits: captureTopHits,
          unresolved_explicit_ruling_ids: bundle.unresolved_explicit_ruling_ids,
          pre_llm_response_status: "INSUFFICIENT_EVIDENCE",
          clarification_questions_th: [
            `กรุณาตรวจสอบต้นฉบับประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) และ (ฉบับที่ 122) สำหรับวันเกิดความรับผิด ${ctrlDate} (ก่อนวันที่ 29 มีนาคม พ.ศ. 2554)`,
          ],
          coverage_warnings_th: [...coverageWarnings, abstainMsg],
          actual_model_packet: [],
        });
        return {
          release_id: releaseId,
          knowledge_snapshot_at: snapshotAt,
          status: "INSUFFICIENT_EVIDENCE",
          answer: abstainMsg,
          claims: [
            {
              claim_id: `clm.${traceId}.abstain_pre2011_dgvat105_clause2_1`,
              statement: abstainMsg,
              claim_type: "abstention_notice",
              statement_role: rc801Psg ? "statutory_text" : "reg24_inference",
              supporting_passage_ids: rc801Psg ? [rc801Psg.passage_id] : [],
              applicable_version_id: rc801Psg ? rc801Psg.version_id : null,
              factual_conditions: [],
              exceptions: [],
              counterevidence_passage_ids: [],
              verification_result: rc801Psg ? "VERIFIED" : "UNSUPPORTED",
            },
          ],
          evidence: abstainEv,
          assumptions: [],
          clarification_questions: [
            `กรุณาตรวจสอบต้นฉบับประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) และ (ฉบับที่ 122) สำหรับวันเกิดความรับผิด ${ctrlDate} (ก่อนวันที่ 29 มีนาคม พ.ศ. 2554)`,
          ],
          coverage_warnings: [...coverageWarnings, abstainMsg],
          applicable_date: req.applicable_date ?? null,
          model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
          trace_id: traceId,
          latency_ms: Math.max(1, Date.now() - startedAt),
          execution_provenance: buildProvenance(),
        };
      }

      if (asksExportOrZeroRate || isActiveMixedOrUnknownServiceUse) {
        vatCoreWorkIds.push(
          "prov.th.rc.80/1",
          ...(asksForeignAidOrLoanZeroRate
            ? ["subreg.th.rd.dg_vat.28"]
            : ["subreg.th.rd.dg_vat.105", "subreg.th.rd.dg_vat.181"]),
          "prov.th.rc.77/2",
          "prov.th.rc.78/1"
        );
      } else if (
        isActiveDomesticServiceUse &&
        (rawTextMentionsExportOrZeroRate ||
          factLedger.overrides.some((o) => o.fact_key.includes("vat_place_of_use") || o.fact_key.includes("set_service_use_location")))
      ) {
        // After an Overseas -> Thailand domestic-use correction, export provisions (§80/1, DG VAT 105/181)
        // may be included ONLY as non-governing contrast to explain why zero-rating does NOT apply —
        // NEVER as governing support!
        vatCoreWorkIds.push(
          "prov.th.rc.77/2",
          "prov.th.rc.80/1",
          "subreg.th.rd.dg_vat.105",
          "subreg.th.rd.dg_vat.181"
        );
        nonGoverningContrastWorkIds.add("prov.th.rc.80/1");
        nonGoverningContrastWorkIds.add("subreg.th.rd.dg_vat.105");
        nonGoverningContrastWorkIds.add("subreg.th.rd.dg_vat.181");
      }
      if (isActiveOverseasServiceUse) {
        nonGoverningContrastWorkIds.add("subreg.th.rc.royal_decree.780");
        nonGoverningContrastWorkIds.add("subreg.th.rc.royal_decree.790");
        nonGoverningContrastWorkIds.add("subreg.th.rc.royal_decree.799");
        nonGoverningContrastWorkIds.add("subreg.th.rc.royal_decree.807");
      }
      if (asksExempt) {
        vatCoreWorkIds.push("prov.th.rc.81");
      }
      if (asksMixedUse) {
        vatCoreWorkIds.push("prov.th.rc.82/6", "prov.th.rc.82/3");
      }
      if (asksCrossBorderInbound) {
        vatCoreWorkIds.push("prov.th.rc.77/2", "prov.th.rc.83/6");
      }

      // Ordinary domestic VAT rate & tax point routing (select ONLY governing decree for ctrlDate,
      // or include conditional branches when date is missing OR prompt/request dates conflict across windows!)
      const hasDateConflictForVat = Boolean(
        factLedger.temporal_facts.controlling_tax_point.is_ambiguous &&
          factLedger.temporal_facts.controlling_tax_point.ambiguity_reason_th?.includes("ขัดแย้ง")
      );
      const splitPointsForVat = factLedger.temporal_facts.split_payment_tax_points || [];
      const isSplitPaymentForVat = Boolean(
        factLedger.temporal_facts.controlling_tax_point.is_split_payment_multi_tax_point &&
          splitPointsForVat.length >= 2
      );
      const activeGoverningDecreeWorkIds = new Set<string>();
      const addDecreeForIso = (iso: string) => {
        // Shared Slice 1 standard-rate VAT decree resolver: ONLY adds a Legal-cleared decree
        // covering the ACTUAL RESOLVED TAX POINT (RD 780/790/799/807). NEVER adds quarantined
        // RD 646 (2017-10-01..2018-09-30), NEVER borrows RD 807 for > 2027-09-30!
        const cleared = resolveClearedVatDecreeForTaxPoint(iso);
        if (cleared) {
          activeGoverningDecreeWorkIds.add(cleared.work_id);
          vatCoreWorkIds.push(cleared.work_id);
        }
      };
      if (isDomesticVatRateQuery) {
        // Cite Revenue Code §80 FIRST as statutory framework, THEN the Legal-cleared Royal Decree
        // covering the resolved tax point, THEN supporting tax-point / local-tax provisions!
        vatCoreWorkIds.push("prov.th.rc.80");
        if (isSplitPaymentForVat) {
          for (const sp of splitPointsForVat) {
            addDecreeForIso(sp.iso_date);
          }
          // Per-tax-point rule: never let a later expired portion's `historicalContextWorkIds`
          // globally demote an instrument that actively governs an earlier portion!
          for (const activeWid of activeGoverningDecreeWorkIds) {
            historicalContextWorkIds.delete(activeWid);
          }
        } else if (!ctrlDate) {
          for (const dec of CLEARED_STANDARD_RATE_VAT_DECREES) {
            vatCoreWorkIds.push(dec.work_id);
          }
        } else if (hasDateConflictForVat) {
          addDecreeForIso(ctrlDate);
          if (factLedger.temporal_facts.legal_as_of_date) {
            addDecreeForIso(factLedger.temporal_facts.legal_as_of_date);
          }
        } else {
          addDecreeForIso(ctrlDate);
        }
        vatCoreWorkIds.push(
          "prov.th.rc.77/2",
          "prov.th.rc.78",
          "prov.th.rc.78/1",
          ...(activeGoverningDecreeWorkIds.size > 0 || !ctrlDate
            ? ["subreg.th.rd.vat_local_tax_guide"]
            : [])
        );
      }
      const isDomesticVatMissingTaxPoint =
        isDomesticVatRateQuery && !isSplitPaymentForVat && !ctrlDate;
      for (const vWid of Array.from(new Set(vatCoreWorkIds))) {
        const unitCapOverride =
          isDomesticVatMissingTaxPoint &&
          (/^subreg\.th\.rc\.royal_decree\.(780|790|799|807)$/.test(vWid) ||
            vWid === "prov.th.rc.78" ||
            vWid === "subreg.th.rd.vat_local_tax_guide")
            ? 2
            : undefined;
        appendWorkPassages(vWid, undefined, unitCapOverride);
      }
      // Candidate 8: for each governing amending VAT decree selected for a KNOWN tax point, also supply its own
      // Gazette commencement passage (`มาตรา ๑ – ๒`, same work + version as the bound amended-article text) so the
      // verifier can keep the decree's commencement separate from the period restated in the amended base article.
      if (!isDomesticVatMissingTaxPoint) {
        for (const govWid of Array.from(activeGoverningDecreeWorkIds)) {
          const boundUnits = candidatePassages.filter((p) => p.work_id === govWid);
          for (const unit of boundUnits) {
            const commencement = allReleasePassages.find(
              (p) =>
                p.work_id === govWid &&
                p.version_id === unit.version_id &&
                p.statement_role === "statutory_text" &&
                /พระราชกฤษฎีกานี้ให้ใช้บังคับตั้งแต่วันที่/.test(thaiDigitsToArabic(p.exact_text)) &&
                isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
            );
            if (commencement && !rawPassagesById.has(commencement.passage_id)) {
              rawPassagesById.set(commencement.passage_id, commencement);
              candidatePassages.push(commencement);
            }
          }
        }
      }
      (candidatePassages as Passage[] & { __historicalWorkIds?: Set<string> }).__historicalWorkIds =
        historicalContextWorkIds;
      (candidatePassages as Passage[] & { __nonGoverningContrastWorkIds?: Set<string> }).__nonGoverningContrastWorkIds =
        nonGoverningContrastWorkIds;
      (candidatePassages as Passage[] & { __excludeDomesticVatDecrees?: boolean }).__excludeDomesticVatDecrees =
        !isDomesticVatRateQuery;
      (candidatePassages as Passage[] & { __skipBackfillForVatDateClarification?: boolean }).__skipBackfillForVatDateClarification =
        isDomesticVatMissingTaxPoint && bundle.explicit_ruling_ids_in_query.length === 0;
    }

    // 3. Add top domain-compatible retrieved passages (hybrid+graph) up to pack budget
    //    (DEF-C3-4: when `VC` is a pure missing-tax-point VAT rate clarification without explicit ruling IDs,
    //    skip stuffing noisy TaxRuling backfills so the model packet stays lean and fast!)
    const excludeDomesticVatDecrees = Boolean(
      (candidatePassages as Passage[] & { __excludeDomesticVatDecrees?: boolean }).__excludeDomesticVatDecrees
    );
    const skipBackfillForVatDateClarification = Boolean(
      (candidatePassages as Passage[] & { __skipBackfillForVatDateClarification?: boolean })
        .__skipBackfillForVatDateClarification
    );
    for (const p of availablePassages) {
      if (skipBackfillForVatDateClarification) break;
      if (candidatePassages.length >= 32) break;
      if (p.statement_role !== "statutory_text" && p.statement_role !== "official_conclusion") {
        continue;
      }
      if (
        (excludeDomesticVatDecrees || Boolean(preCutoffVatConstraintForLlm)) &&
        /^subreg\.th\.rc\.royal_decree\.(646|780|790|799|807)$/.test(p.work_id)
      ) {
        continue;
      }
      appendWorkPassages(p.work_id, p);
    }

    const controllingDateIso = factLedger.temporal_facts.controlling_tax_point.iso_date;
    const isSplitPaymentMultiTaxPoint = Boolean(
      factLedger.temporal_facts.controlling_tax_point.is_split_payment_multi_tax_point &&
        (factLedger.temporal_facts.split_payment_tax_points?.length || 0) >= 2
    );
    const splitPaymentDatesForPack = isSplitPaymentMultiTaxPoint
      ? (factLedger.temporal_facts.split_payment_tax_points || []).map((p) => p.iso_date)
      : undefined;
    const hasDateConflictAmbiguity = Boolean(
      factLedger.temporal_facts.controlling_tax_point.is_ambiguous &&
        factLedger.temporal_facts.controlling_tax_point.ambiguity_reason_th?.includes("ขัดแย้ง")
    );
    const explicitRulingWorkIds = new Set<string>(
      singleExplicitRulingPassage ? [singleExplicitRulingPassage.work_id] : []
    );
    const historicalContextWorkIds =
      (candidatePassages as Passage[] & { __historicalWorkIds?: Set<string> })
        .__historicalWorkIds || new Set<string>();
    const nonGoverningContrastWorkIds =
      (candidatePassages as Passage[] & { __nonGoverningContrastWorkIds?: Set<string> })
        .__nonGoverningContrastWorkIds || new Set<string>();
    const passagePack = buildGroundedPassagePack({
      passages: candidatePassages,
      state: freshState,
      controllingDateIso:
        hasDateConflictAmbiguity || isSplitPaymentMultiTaxPoint ? null : controllingDateIso,
      maxPassages: 32,
      explicitWorkIds: explicitRulingWorkIds,
      historicalContextWorkIds,
      nonGoverningContrastWorkIds,
      splitPaymentTaxPointDates: splitPaymentDatesForPack,
    });
    const passagePackVerbatimChars = passagePack.reduce(
      (sum, item) => sum + (item.verbatim_text?.length || 0),
      0
    );
    const traversalsTotal =
      typeof (graphRetrievalProvenance as { traversals_total?: number } | null)?.traversals_total ===
      "number"
        ? Number((graphRetrievalProvenance as { traversals_total?: number }).traversals_total)
        : Array.isArray((graphRetrievalProvenance as { traversals?: unknown[] } | null)?.traversals)
          ? ((graphRetrievalProvenance as { traversals: unknown[] }).traversals.length)
          : 0;
    stageTracer.endStage("retrieval_and_evidence_assembly", {
      graph_backend: requestedGraphBackend,
      retrieval_only_ms: retrievalElapsedMs,
      top_hits_count: bundle.top_hits.length,
      traversals_total: traversalsTotal,
      candidate_passages_count: candidatePassages.length,
      passage_pack_count: passagePack.length,
      passage_pack_verbatim_chars: passagePackVerbatimChars,
    });

    // Candidate 10: Enrich the single verified VAT allocation record (`split_payment_tax_points` /
    // `vat_portion_allocation_record.tax_date_buckets`) with the exact resolved official passage IDs
    // and version ID from the release store so retrieval, drafter, verifier, and persisted revision
    // all consume the exact same authority + version + amount record.
    const allocBucketsToEnrich = [
      ...(factLedger.temporal_facts.split_payment_tax_points || []),
      ...(factLedger.temporal_facts.vat_portion_allocation_record?.tax_date_buckets || []),
    ];
    for (const bucket of allocBucketsToEnrich) {
      if (!bucket.governing_decree_work_id) continue;
      const matchingDecreePassages = passagePack.filter(
        (p) =>
          p.work_id === bucket.governing_decree_work_id &&
          p.evidence_role === "governing"
      );
      if (matchingDecreePassages.length > 0) {
        bucket.governing_version_id = matchingDecreePassages[0].version_id;
        bucket.official_passage_ids = Array.from(
          new Set(matchingDecreePassages.map((p) => p.passage_id))
        );
      }
    }

    const needsDateClarification =
      !isSplitPaymentMultiTaxPoint &&
      !preCutoffVatConstraintForLlm &&
      unresolvedRulingsForLlm.length === 0 &&
      (hasDateConflictAmbiguity ||
        (!controllingDateIso &&
          passagePack.some((item) => item.evidence_role === "conditional_branch_authority")));
    const preLlmStatus: RealAppEvidenceAssemblyCapture["pre_llm_response_status"] =
      unresolvedRulingsForLlm.length > 0 || preCutoffVatConstraintForLlm
        ? "INSUFFICIENT_EVIDENCE"
        : needsDateClarification
          ? "CLARIFICATION_OR_CONDITIONAL_NEEDED"
          : "READY_FOR_LLM_GROUNDED";
    const dateClarificationQuestions = hasDateConflictAmbiguity
      ? [factLedger.temporal_facts.controlling_tax_point.ambiguity_reason_th!]
      : needsDateClarification
        ? [
            "กรุณาระบุวันที่เกิดความรับผิดในการเสียภาษีมูลค่าเพิ่ม (เช่น วันส่งมอบสินค้า วันออกใบกำกับภาษี หรือวันรับชำระค่าบริการ) เพื่อยืนยันพระราชกฤษฎีกาที่ใช้บังคับ",
          ]
        : issueAnalysis.decisiveMissingFactQuestionsTh;
    options?.onRealAppEvidenceAssembly?.({
      release_id: releaseId,
      controlling_date_iso: controllingDateIso,
      retrieval_elapsed_ms: retrievalElapsedMs,
      retrieval_top_hits: captureTopHits,
      unresolved_explicit_ruling_ids: bundle.unresolved_explicit_ruling_ids,
      pre_llm_response_status: preLlmStatus,
      clarification_questions_th: dateClarificationQuestions,
      coverage_warnings_th: coverageWarnings,
      actual_model_packet: passagePack.map((item, idx) => ({
        position: idx + 1,
        passage_id: item.passage_id,
        work_id: item.work_id,
        version_id: item.version_id,
        official_identifier: item.official_identifier,
        authority_tier: item.authority_tier,
        evidence_role: item.evidence_role,
        ...(item.applicable_tax_point_dates
          ? {
              applicable_tax_point_dates: item.applicable_tax_point_dates,
              excluded_tax_point_dates: item.excluded_tax_point_dates || [],
            }
          : {}),
        temporal_applicability_hint: item.effective_dates.temporal_applicability_hint,
        pinpoint: item.pinpoint,
        official_url: item.official_url,
      })),
    });
    if (
      options?.captureRealAppEvidenceAssemblyOnly ||
      (needsDateClarification && !hasLiveLlmCredentialsOrMock)
    ) {
      const clarifyAnswer =
        dateClarificationQuestions[0] ||
        "กรุณาระบุวันที่เกิดความรับผิดในการเสียภาษีมูลค่าเพิ่ม (tax point ตามมาตรา 78 หรือมาตรา 78/1 (1)) ให้ชัดเจน ระบบยังไม่ระบุอัตราภาษีหรือคำนวณภาษี และไม่เลือกอ้างพระราชกฤษฎีกาฉบับใดโดยอัตโนมัติจนกว่าจะยืนยันวันที่";
      return {
        release_id: releaseId,
        knowledge_snapshot_at: snapshotAt,
        status: needsDateClarification ? "NEEDS_CLARIFICATION" : "ANSWERED",
        answer: needsDateClarification
          ? clarifyAnswer
          : "[DRY_RUN_EVIDENCE_ASSEMBLY_CAPTURED]",
        claims: [],
        evidence: [],
        assumptions: [],
        clarification_questions: dateClarificationQuestions,
        coverage_warnings: coverageWarnings,
        applicable_date: req.applicable_date ?? null,
        model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
        trace_id: traceId,
        latency_ms: Math.max(1, Date.now() - startedAt),
        execution_provenance: buildProvenance(),
      };
    }

    const specialConstraints: GroundedLlmSpecialConstraints | undefined =
      unresolvedRulingsForLlm.length > 0 ||
      preCutoffVatConstraintForLlm ||
      needsDateClarification
        ? {
            ...(unresolvedRulingsForLlm.length > 0
              ? { unresolved_explicit_ruling_ids: unresolvedRulingsForLlm }
              : {}),
            ...(preCutoffVatConstraintForLlm
              ? { pre_cutoff_vat_coverage_constraint: preCutoffVatConstraintForLlm }
              : {}),
            ...(needsDateClarification ? { needs_vat_date_clarification: true } : {}),
          }
        : undefined;

    const llmRes = await draftGroundedLegalAnswerWithLlm({
      question: rawQ,
      factLedger,
      passagePack,
      specialConstraints,
      challengerProvider:
        process.env.VERCEL_ENV !== "production" ? req.challenger_provider ?? null : null,
      overrideModel:
        process.env.VERCEL_ENV !== "production" ? req.override_model ?? null : null,
      thinkingLevel:
        process.env.VERCEL_ENV !== "production" ? req.thinking_level ?? null : null,
      stageTracer,
      mockInvokerForTesting: options?.llmMockInvokerForTesting,
    });

    stageTracer.startStage("verification", {
      llm_ok: llmRes.ok,
      draft_issues_count: llmRes.draft?.issues?.length ?? 0,
      failure_classification: llmRes.invocation_audit.failure_classification,
    });
    const verifiedOutcome = verifyAndRenderGroundedLlmDraft({
      traceId,
      factLedger,
      passagePack,
      rawPassagesById,
      state: freshState,
      llmOk: llmRes.ok,
      draft: llmRes.draft,
      invocationAudit: llmRes.invocation_audit,
      qaSyntheticFixture:
        process.env.VERCEL_ENV !== "production" ? req.qa_synthetic_fixture ?? null : null,
      specialConstraints,
      stagingFlagActive: true,
    });
    stageTracer.endStage("verification", {
      verified_status: verifiedOutcome.status,
      claims_count: verifiedOutcome.claims.length,
      evidence_count: verifiedOutcome.evidence_cards.length,
      rejected_claims_count: verifiedOutcome.audit_trace?.rejected_claims?.length ?? 0,
    });
    if (!options?.stageTracer) {
      stageTracer.recordFinalResponse(verifiedOutcome.status, {
        failure_classification: llmRes.invocation_audit.failure_classification,
      });
    }

    const resolvedOrReq =
      llmRes.invocation_audit.resolved_model || llmRes.invocation_audit.actual_model_invoked;
    const actualModelLabel = resolvedOrReq
      ? `${llmRes.invocation_audit.provider}:${resolvedOrReq}`
      : `${llmRes.invocation_audit.provider}:unavailable(${llmRes.invocation_audit.requested_model})`;

    return {
      release_id: releaseId,
      knowledge_snapshot_at: snapshotAt,
      status: verifiedOutcome.status,
      answer: verifiedOutcome.rendered_answer_th,
      claims: verifiedOutcome.claims,
      evidence: verifiedOutcome.evidence_cards,
      assumptions: verifiedOutcome.assumptions_th,
      clarification_questions: verifiedOutcome.clarification_questions_th,
      coverage_warnings: [...coverageWarnings, ...verifiedOutcome.coverage_warnings_th],
      applicable_date: req.applicable_date ?? factLedger.temporal_facts.legal_as_of_date ?? null,
      model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      rejected_calculations_diagnostic:
        verifiedOutcome.rejected_calculations_diagnostic.length > 0
          ? verifiedOutcome.rejected_calculations_diagnostic
          : undefined,
      execution_provenance: {
        ...buildProvenance(),
        model_id: actualModelLabel,
        model_policy_version: GROUNDED_LLM_PROMPT_VERSION,
        generation_mode: "llm_grounded",
        execution_mode: llmRes.invocation_audit.live_provider_called
          ? "llm_invoked"
          : "rule_only_model_not_invoked",
        provider_invocation: llmRes.invocation_audit as unknown as Record<string, unknown>,
        stage_trace: stageTracer.toSnapshot() as unknown as Record<string, unknown>,
        ...(activeFactDeltaAudit
          ? {
              fact_delta: activeFactDeltaAudit.fact_delta as unknown as Record<string, unknown> | null,
              ledger_before_hash: activeFactDeltaAudit.ledger_before_hash,
              ledger_after_hash: activeFactDeltaAudit.ledger_after_hash,
              delta_disagreement: activeFactDeltaAudit.delta_disagreement,
              delta_disagreement_summary: activeFactDeltaAudit.delta_disagreement_summary,
            }
          : {
              ledger_after_hash: factLedger.ledger_state_hash ?? null,
            }),
        configuration: {
          ...buildProvenance().configuration,
          grounded_llm_staging_enabled: true,
          template_fallback_disabled: true,
        },
      },
      llm_audit_trace: verifiedOutcome.audit_trace as unknown as Record<string, unknown>,
    };
  }

  const baselineRejectedCalcDiagnostics: RejectedCalculationDiagnosticDto[] = [];

  if (isComparisonMode) {
    // Guard historical period comparisons (`APPLICABLE_LAW_AT_TIME`) against unverified historical statutory versions or anachronistic rulings
    if (temporalCtx.query_intent === "APPLICABLE_LAW_AT_TIME" && temporalCtx.has_any_temporal_anchor) {
      for (const cp of availablePassages.slice(0, 6)) {
        const cw = freshState.works[cp.work_id];
        const cv = freshState.versions[cp.version_id];
        if (cp.statement_role === "statutory_text" && !cp.work_id.startsWith("statute.th.rc_amendment_")) {
          const cUnits = reassembleOrderedSectionUnits(cp, allReleasePassages, freshState, actor);
          const cEval = evaluateStatutoryVersionApplicability({
            work: cw,
            version: cv,
            verbatimText: cUnits.map((u) => u.exact_text).join("\n"),
            question: normalizedQuestionForIdentifiers,
            temporalCtx,
            releaseId,
            originUri: cUnits[0]?.real_locator?.origin_uri || cp.real_locator?.origin_uri || "",
          });
          if (cEval.action === "CONTAIN_UNVERIFIED_HISTORICAL_VERSION" && cEval.containment_message_th) {
            return {
              release_id: releaseId,
              knowledge_snapshot_at: snapshotAt,
              status: "INSUFFICIENT_EVIDENCE",
              answer: cEval.containment_message_th,
              claims: [
                {
                  claim_id: `clm.${traceId}.cmp_historical_contained`,
                  statement: cEval.containment_message_th,
                  claim_type: "abstention_notice",
                  statement_role: "reg24_inference",
                  supporting_passage_ids: [],
                  applicable_version_id: null,
                  factual_conditions: [],
                  exceptions: [],
                  counterevidence_passage_ids: [],
                  verification_result: "UNSUPPORTED",
                },
              ],
              evidence: [],
              assumptions: [],
              clarification_questions: cEval.clarification_question_th
                ? [cEval.clarification_question_th]
                : [],
              coverage_warnings: [...coverageWarnings, cEval.containment_message_th],
              applicable_date: req.applicable_date ?? null,
              model_policy_version: "reg24-grounded-legal-v1.3",
              trace_id: traceId,
              latency_ms: Math.max(1, Date.now() - startedAt),
            };
          }
        } else if (cw?.type === "TaxRuling" && cp.statement_role === "official_conclusion") {
          const rUnits = reassembleOrderedSectionUnits(cp, allReleasePassages, freshState, actor);
          const reqUnitsForCmp = findOrderedRequesterUnitsForWork(
            cp,
            allReleasePassages,
            freshState,
            actor
          );
          const cmpQuarantined = Array.from(
            new Set(
              Object.values(freshState.unresolved_references)
                .filter((u) => u.source_work_id === cp.work_id && !u.usable_as_legal_evidence)
                .map((u) => u.raw_citation_text)
            )
          ).slice(0, 4);
          const rEval = evaluateRulingTemporalApplicability({
            rulingWork: cw,
            rulingVersion: cv,
            conclusionText: rUnits.map((u) => u.exact_text).join("\n"),
            requesterFactsText: reqUnitsForCmp.map((u) => u.exact_text).join("\n"),
            originUri: rUnits[0]?.real_locator?.origin_uri || cp.real_locator?.origin_uri || "",
            hasQuarantinedExternalDependencies: cmpQuarantined.length > 0,
            quarantinedCitationLabels: cmpQuarantined,
            temporalCtx,
            releaseId,
          });
          if (rEval.shouldContainAnachronism && rEval.messageTh) {
            return {
              release_id: releaseId,
              knowledge_snapshot_at: snapshotAt,
              status: "INSUFFICIENT_EVIDENCE",
              answer: rEval.messageTh,
              claims: [
                {
                  claim_id: `clm.${traceId}.cmp_ruling_anachronism_contained`,
                  statement: rEval.messageTh,
                  claim_type: "abstention_notice",
                  statement_role: "reg24_inference",
                  supporting_passage_ids: [],
                  applicable_version_id: null,
                  factual_conditions: [],
                  exceptions: [],
                  counterevidence_passage_ids: [],
                  verification_result: "UNSUPPORTED",
                },
              ],
              evidence: [],
              assumptions: [],
              clarification_questions: [
                rEval.clarificationQuestionTh ||
                  "กรุณาตรวจสอบตัวบทกฎหมายที่ใช้บังคับจริงในช่วงเวลาที่ถาม หรือค้นหาเปรียบเทียบข้อหารือโดยไม่ระบุช่วงเวลาย้อนหลังอื่น",
              ],
              coverage_warnings: [...coverageWarnings, rEval.messageTh],
              applicable_date: req.applicable_date ?? null,
              model_policy_version: "reg24-grounded-legal-v1.3",
              trace_id: traceId,
              latency_ms: Math.max(1, Date.now() - startedAt),
            };
          }
        }
      }
    }

    // Group hits by canonical work_id OR by version_id when comparing two versions of the same statutory provision (B01-U03, B02-U03)
    const distinctWorkIds = new Set(
      availablePassages
        .filter((p) => freshState.works[p.work_id]?.type !== "ProvisionVersion")
        .map((p) => p.work_id)
    );
    const firstWorkId = availablePassages[0]?.work_id;
    const versionsOfFirstWork = new Set(
      availablePassages.filter((p) => p.work_id === firstWorkId).map((p) => p.version_id)
    );
    const groupByVersion = distinctWorkIds.size <= 1 || versionsOfFirstWork.size >= 2;

    const byGroup = new Map<string, Passage[]>();
    for (const p of availablePassages) {
      const w = freshState.works[p.work_id];
      if (!groupByVersion && w?.type === "ProvisionVersion" && byGroup.size >= 2) continue;
      const key = groupByVersion ? `${p.work_id}::${p.version_id}` : p.work_id;
      const list = byGroup.get(key) || [];
      list.push(p);
      byGroup.set(key, list);
    }

    const explicitCompSet = new Set(req.comparison_work_ids || []);
    const explicitLetterSet = new Set(bundle.explicit_ruling_ids_in_query || []);
    const rawGroupEntries = Array.from(byGroup.entries());
    const explicitMatchedEntries =
      explicitCompSet.size >= 2 || explicitLetterSet.size >= 2
        ? rawGroupEntries.filter(([, psgs]) => {
            const w = freshState.works[psgs[0].work_id];
            if (!w) return false;
            return (
              explicitCompSet.has(w.work_id) ||
              w.official_identifiers.some((o) => explicitLetterSet.has(o.normalized))
            );
          })
        : [];
    const targetGroupEntries =
      explicitMatchedEntries.length >= 2 ? explicitMatchedEntries : rawGroupEntries;

    const allComparedAreRulings = targetGroupEntries
      .slice(0, 3)
      .every(([, psgs]) => freshState.works[psgs[0].work_id]?.type === "TaxRuling");

    answerSections.push(
      allComparedAreRulings
        ? "### การเปรียบเทียบแนววินิจฉัยหนังสือตอบข้อหารือกรมสรรพากร"
        : "### การเปรียบเทียบแนววินิจฉัยและบทบัญญัติกฎหมาย"
    );

    const comparedItemsMeta: Array<{
      label: string;
      titleTh: string;
      rawDate: string | null;
      conclusionText: string;
    }> = [];
    const comparisonBulletSections: string[] = [];

    let idx = 0;
    for (const [, workPassages] of targetGroupEntries) {
      if (idx >= 3) break;
      const workId = workPassages[0].work_id;
      const work = freshState.works[workId];
      const ver = freshState.versions[workPassages[0].version_id];
      const isRuling = work?.type === "TaxRuling";
      const conclusionSeed =
        workPassages.find((p) => p.statement_role === "official_conclusion" || p.statement_role === "statutory_text") ||
        workPassages[0];
      const conclusionUnits = reassembleOrderedSectionUnits(
        conclusionSeed,
        allReleasePassages,
        freshState,
        actor
      );
      const requesterUnits =
        isRuling
          ? findOrderedRequesterUnitsForWork(conclusionSeed, allReleasePassages, freshState, actor)
          : workPassages.filter((p) => p.statement_role.startsWith("requester_"));
      for (const u of [...conclusionUnits, ...requesterUnits]) {
        verificationPassageMap.set(u.passage_id, u);
      }
      ensureEvidenceCardsForPassages(
        [...conclusionUnits, ...requesterUnits],
        liveEvidenceCards,
        freshState,
        allAcceptedAssertions
      );

      const fullConclusionText = conclusionUnits.map((u) => u.exact_text).join("\n");
      const fullFactsText = requesterUnits.map((u) => u.exact_text).join("\n");
      const label = work?.official_identifiers[0]?.normalized || work?.title_th || workId;
      const appInterval = ver?.legal_applicability?.[0];
      // S-2 / LSC-11: Never present case-specific TaxRulings as statutory "versions" with effective-period intervals!
      const intervalNote = isRuling
        ? ver?.raw_date_text
          ? ` ลงวันที่ ${ver.raw_date_text}`
          : ""
        : appInterval && (appInterval.valid_from || appInterval.valid_to)
          ? ` [ช่วงใช้บังคับ: ${appInterval.valid_from || "เดิม"} ถึง ${appInterval.valid_to || "ปัจจุบัน"}]`
          : ver?.raw_date_text
            ? ` (${ver.raw_date_text})`
            : "";

      comparedItemsMeta.push({
        label,
        titleTh: work?.title_th || label,
        rawDate: ver?.raw_date_text || null,
        conclusionText: fullConclusionText,
      });

      const stmt = `[${label}${intervalNote}] ${isRuling ? "แนววินิจฉัยกรมสรรพากร" : "บทบัญญัติกฎหมาย"}: ${fullConclusionText}`;
      const verCheck = verifyClaimAgainstPassages(
        {
          statement: stmt,
          supporting_passage_ids: conclusionUnits.map((u) => u.passage_id),
        },
        Array.from(verificationPassageMap.values())
      );

      claims.push({
        claim_id: `clm.${traceId}.cmp.${idx + 1}`,
        statement: stmt,
        claim_type: "fact_distinction",
        statement_role: conclusionSeed.statement_role,
        supporting_passage_ids: [
          ...conclusionUnits.map((u) => u.passage_id),
          ...requesterUnits.map((u) => u.passage_id),
        ],
        applicable_version_id: conclusionSeed.version_id,
        factual_conditions: Array.from(extractedConditions).slice(0, 3),
        exceptions: Array.from(extractedExceptions).slice(0, 3),
        counterevidence_passage_ids: [],
        verification_result: verCheck.verification_result,
      });

      const compOriginUri = conclusionUnits[0]?.real_locator?.origin_uri || conclusionSeed.real_locator?.origin_uri || "";
      const itemHeadingPrefix = isRuling
        ? `ข้อหารือที่ ${idx + 1}: ${work?.title_th || label}${intervalNote}`
        : `รายการที่ ${idx + 1}: ${work?.title_th || label}${intervalNote}`;
      comparisonBulletSections.push(
        `- **${itemHeadingPrefix}${compOriginUri ? ` · ต้นฉบับ: ${compOriginUri}` : ""}**` +
          (fullFactsText ? `\n  - *ข้อเท็จจริงของผู้หารือ*: ${fullFactsText}` : "") +
          `\n  - *${isRuling ? "แนววินิจฉัยของกรมสรรพากร" : "เนื้อหาบทบัญญัติ"}*: ${fullConclusionText}`
      );
      idx += 1;
    }

    // S-3 & S-4: Premise check (e.g., "การขาย" vs "การนำเข้า" in LSC-11) + grounded operative comparison summary
    if (allComparedAreRulings && comparedItemsMeta.length >= 2) {
      const qHasSale = /การขาย/.test(qArabic) && !/การนำเข้า/.test(qArabic);
      const allAreImport = comparedItemsMeta.every((m) => /กรณีการนำเข้า|การนำเข้าสินค้า|การนำเข้าทอง/.test(m.titleTh + " " + m.conclusionText));
      if (qHasSale && allAreImport) {
        answerSections.push(
          `**ข้อสังเกตความคลาดเคลื่อนของสมมติฐานในคำถาม**: คำถามกล่าวถึง *"การขาย"* แต่หนังสือตอบข้อหารือทั้ง ${comparedItemsMeta.length} ฉบับ (${comparedItemsMeta.map((m) => `\`${m.label}\``).join(" และ ")}) เป็นแนววินิจฉัยเฉพาะกรณี **การนำเข้าสินค้าจากต่างประเทศ** มิใช่การขายในประเทศ และเป็นหนังสือตอบข้อหารือเฉพาะราย มิใช่รุ่นของบทบัญญัติกฎหมาย`
        );
      }
      const summaryLines = comparedItemsMeta.map((m) => {
        const cleanBody = m.conclusionText
          .replace(/^ข้อกฎหมายที่อ้างอิง:[^\n]*\n?/u, "")
          .replace(/^แนววินิจฉัย(?:ของ)?กรมสรรพากร:\s*/u, "")
          .replace(/\s+/g, " ")
          .trim();
        return `  - **${m.label}${m.rawDate ? ` (ลงวันที่ ${m.rawDate})` : ""}**: ${cleanBody}`;
      });
      answerSections.push(`**สรุปผลการเปรียบเทียบตามแนววินิจฉัยต้นฉบับ**:\n${summaryLines.join("\n")}`);
    }

    answerSections.push(...comparisonBulletSections);
  } else {
    // Primary authoritative passages (`official_conclusion` or `statutory_text`) separated cleanly from `requester_facts` (B01-U04)
    const officialPassages = availablePassages.filter(
      (p, idx) =>
        p.statement_role === "official_conclusion" ||
        p.statement_role === "statutory_text" ||
        (idx === 0 && p.statement_role === "secondary_commentary")
    );
    const requesterPassages = availablePassages.filter((p) =>
      p.statement_role.startsWith("requester_")
    );

    let primaryOfficial =
      singleExplicitRulingPassage || officialPassages[0] || availablePassages[0];
    // Generalized Unrelated-Ruling Rejection Guard:
    // If the user did NOT ask for an explicit ruling ID and the top lexical hit is a TaxRuling
    // whose domain/transaction contradicts the user's question (e.g., export of shoes for a service,
    // severance §48(5) for a family gift, export ruling for a purely domestic service), NEVER promote
    // that unrelated ruling as primary authority; fall back to the controlling statutory provision instead!
    if (!singleExplicitRulingPassage && primaryOfficial) {
      const primWorkCheck = freshState.works[primaryOfficial.work_id];
      if (
        primWorkCheck?.type === "TaxRuling" &&
        isTaxRulingDomainIncompatibleWithQuery(
          issueAnalysis.mergedUserFactContextText || req.question,
          primWorkCheck.title_th || "",
          primaryOfficial.exact_text || ""
        )
      ) {
        const compatibleFallback =
          officialPassages.find((p) => {
            const w = freshState.works[p.work_id];
            if (p.statement_role === "statutory_text" && !p.extraction_id.startsWith("ext.dep.")) {
              return true;
            }
            if (w?.type === "TaxRuling") {
              return !isTaxRulingDomainIncompatibleWithQuery(
                issueAnalysis.mergedUserFactContextText || req.question,
                w.title_th || "",
                p.exact_text || ""
              );
            }
            return false;
          }) ||
          (issueAnalysis.controllingWorkIds.length > 0
            ? allReleasePassages.find(
                (p) =>
                  issueAnalysis.controllingWorkIds.includes(p.work_id) &&
                  (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
                  !p.extraction_id.startsWith("ext.dep.") &&
                  !isNavigationOrBoilerplatePassageText(p.exact_text) &&
                  isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
              )
            : undefined);
        if (compatibleFallback) {
          primaryOfficial = compatibleFallback;
        }
      }
    }
    // Standard-Rate VAT Citation Rule: When standard-rate VAT (`prov.th.rc.80`) is a controlling
    // authority and no explicit TaxRuling was requested, ALWAYS anchor `primaryOfficial` on
    // Revenue Code §80 (`ver.th.rc.80.v1` / `psg.1b1abb8e7e22df`) FIRST as statutory framework!
    if (
      !singleExplicitRulingPassage &&
      issueAnalysis.controllingWorkIds.includes("prov.th.rc.80") &&
      primaryOfficial?.work_id !== "prov.th.rc.80"
    ) {
      const rc80Primary =
        availablePassages.find(
          (p) =>
            p.work_id === "prov.th.rc.80" &&
            evaluateVatCitationEligibility({
              work_id: p.work_id,
              version_id: p.version_id,
              passage_id: p.passage_id,
              resolved_tax_point_iso: retrievalEffectiveDateIso,
            }).eligible
        ) ||
        allReleasePassages.find(
          (p) =>
            p.work_id === "prov.th.rc.80" &&
            isPassageCurrentlyAuthorizedAndActive(freshState, p, actor) &&
            evaluateVatCitationEligibility({
              work_id: p.work_id,
              version_id: p.version_id,
              passage_id: p.passage_id,
              resolved_tax_point_iso: retrievalEffectiveDateIso,
            }).eligible
        );
      if (rc80Primary) {
        primaryOfficial = rc80Primary;
      }
    }
    // Hierarchy of Authority: When a verified statutory calculation/application exists and the user did NOT
    // ask for a specific ruling number, prefer the primary statutory provision (`statutory_text`) over a
    // case-specific `TaxRuling` as `primaryOfficial` (the ruling remains attached as supporting co-authority).
    if (
      !singleExplicitRulingPassage &&
      issueAnalysis.verifiedCalculations.length > 0 &&
      primaryOfficial &&
      freshState.works[primaryOfficial.work_id]?.type === "TaxRuling"
    ) {
      const statutoryPrimary =
        officialPassages.find(
          (p) =>
            p.statement_role === "statutory_text" &&
            !p.extraction_id.startsWith("ext.dep.") &&
            issueAnalysis.controllingWorkIds.includes(p.work_id)
        ) ||
        allReleasePassages.find(
          (p) =>
            p.statement_role === "statutory_text" &&
            !p.extraction_id.startsWith("ext.dep.") &&
            issueAnalysis.controllingWorkIds.includes(p.work_id) &&
            !isNavigationOrBoilerplatePassageText(p.exact_text) &&
            isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
        );
      if (statutoryPrimary) {
        primaryOfficial = statutoryPrimary;
      }
    }
    let activeStatutoryEval: StatutoryVersionEvaluationResult | null = null;

    const hasVerifiedEnactedAmendmentPre2018Calc = issueAnalysis.verifiedCalculations.some(
      (c) => c.calculation_id === "calc.cit.donation.political_party.pre2018"
    );

    // Post-retrieval, data-model-driven statutory version & applicability selection (B01..B10)
    if (temporalCtx.query_intent === "APPLICABLE_LAW_AT_TIME" && !hasVerifiedEnactedAmendmentPre2018Calc) {
      const candidateStatPassages: Passage[] = [];
      const seenStatWorkIds = new Set<string>();
      const pushStatCand = (p: Passage | undefined) => {
        if (
          !p ||
          p.statement_role !== "statutory_text" ||
          p.work_id.startsWith("statute.th.rc_amendment_") ||
          p.extraction_id.startsWith("ext.dep.") ||
          seenStatWorkIds.has(p.work_id)
        ) {
          return;
        }
        seenStatWorkIds.add(p.work_id);
        candidateStatPassages.push(p);
      };

      pushStatCand(primaryOfficial);
      for (const ap of [
        ...availablePassages,
        ...bundle.top_hits.map((h) => h.passage),
      ]) {
        if (ap.work_id.startsWith("statute.th.rc_amendment_")) {
          // Keep the primary Royal Gazette Amending Act itself as a candidate too!
          pushStatCand(ap);
          for (const asrt of allAcceptedAssertions) {
            if (asrt.subject === ap.work_id && asrt.predicate === "AMENDS") {
              // Do not pull in a consolidated schedule (`sched.th.*`) that was later amended on unrelated items when answering historical queries grounded by the verbatim Gazette Act!
              if (
                (asrt.object.startsWith("sched.th.") &&
                  temporalCtx.accounting_period_start_iso &&
                  temporalCtx.accounting_period_start_iso < "2019-01-01") ||
                (ap.work_id === "statute.th.rc_amendment_51_2562" &&
                  /ฉบับที่\s*51|Act\s*\(?\s*No\.?\s*51/i.test(normalizedQuestionForIdentifiers) &&
                  temporalCtx.accounting_period_start_iso &&
                  temporalCtx.accounting_period_start_iso < "2018-01-01")
              ) {
                continue;
              }
              const targetPsg = allReleasePassages.find(
                (rp) =>
                  rp.work_id === asrt.object &&
                  rp.statement_role === "statutory_text" &&
                  !rp.extraction_id.startsWith("ext.dep.") &&
                  isPassageCurrentlyAuthorizedAndActive(freshState, rp, actor)
              );
              pushStatCand(targetPsg);
            }
          }
        } else {
          pushStatCand(ap);
        }
      }

      for (const candPsg of candidateStatPassages) {
        const candWork = freshState.works[candPsg.work_id];
        const candVer = freshState.versions[candPsg.version_id];
        const candUnits = reassembleOrderedSectionUnits(
          candPsg,
          allReleasePassages,
          freshState,
          actor
        );
        const candFullText = candUnits.map((u) => u.exact_text).join("\n");
        const candOriginUri =
          candUnits[0]?.real_locator?.origin_uri || candPsg.real_locator?.origin_uri || "";

        const candEval = evaluateStatutoryVersionApplicability({
          work: candWork,
          version: candVer,
          verbatimText: candFullText,
          question: normalizedQuestionForIdentifiers,
          temporalCtx,
          releaseId,
          originUri: candOriginUri,
        });

        const explicitSecSet = new Set(bundle.explicit_section_refs_in_query || []);
        const isExplicitlyNamedSection = Boolean(
          candWork?.official_identifiers.some((oid) => explicitSecSet.has(oid.normalized))
        );
        const isInitialPrimary = candPsg.work_id === primaryOfficial.work_id;
        const shouldAdoptSecondary =
          !isInitialPrimary &&
          ((candEval.has_direct_clause_match &&
            (primaryOfficial.work_id.startsWith("statute.th.rc_amendment_") ||
              candEval.action !== "ALLOW_CURRENT_CONSOLIDATED")) ||
            (isExplicitlyNamedSection &&
              candEval.action === "CONTAIN_UNVERIFIED_HISTORICAL_VERSION"));

        if (isInitialPrimary || shouldAdoptSecondary) {
          if (
            candEval.action === "CONTAIN_UNVERIFIED_HISTORICAL_VERSION" &&
            candEval.containment_message_th
          ) {
            return {
              release_id: releaseId,
              knowledge_snapshot_at: snapshotAt,
              status: "INSUFFICIENT_EVIDENCE",
              answer: candEval.containment_message_th,
              claims: [
                {
                  claim_id: `clm.${traceId}.historical_version_contained`,
                  statement: candEval.containment_message_th,
                  claim_type: "abstention_notice",
                  statement_role: "reg24_inference",
                  supporting_passage_ids: [],
                  applicable_version_id: null,
                  factual_conditions: [],
                  exceptions: [],
                  counterevidence_passage_ids: [],
                  verification_result: "UNSUPPORTED",
                },
              ],
              evidence: [],
              assumptions: [],
              clarification_questions: candEval.clarification_question_th
                ? [candEval.clarification_question_th]
                : [],
              coverage_warnings: [...coverageWarnings, candEval.containment_message_th],
              applicable_date: req.applicable_date ?? null,
              model_policy_version: "reg24-grounded-legal-v1.3",
              trace_id: traceId,
              latency_ms: Math.max(1, Date.now() - startedAt),
            };
          }

          primaryOfficial = candPsg;
          activeStatutoryEval = candEval;
          if (
            candEval.action === "ASK_FOR_MISSING_RELEVANT_DATE" &&
            candEval.clarification_question_th
          ) {
            explicitMissingFactQuestions.push(candEval.clarification_question_th);
          }
          break;
        }
      }
    }

    const primaryWork = freshState.works[primaryOfficial.work_id];
    const primaryVer = freshState.versions[primaryOfficial.version_id];
    const primaryIdLabel =
      primaryWork?.official_identifiers[0]?.normalized || primaryWork?.title_th || primaryOfficial.work_id;

    // Reassemble ALL sequential units (Unit 1 .. Unit N) of the official conclusion / statutory section so multi-point rulings never truncate (DEF-B01-05)
    const officialUnits = reassembleOrderedSectionUnits(
      primaryOfficial,
      allReleasePassages,
      freshState,
      actor
    );
    const officialUnitIds = officialUnits.map((u) => u.passage_id);
    const fullOfficialText = officialUnits.map((u) => u.exact_text).join("\n");

    const requesterUnitsFromStore =
      primaryWork?.type === "TaxRuling"
        ? findOrderedRequesterUnitsForWork(primaryOfficial, allReleasePassages, freshState, actor)
        : [];
    const fallbackRequester = requesterPassages.find((rp) => rp.work_id === primaryOfficial.work_id);
    const requesterUnits =
      requesterUnitsFromStore.length > 0
        ? requesterUnitsFromStore
        : fallbackRequester
          ? [fallbackRequester]
          : [];

    const primaryQuarantinedLabels = Array.from(
      new Set(
        Object.values(freshState.unresolved_references)
          .filter((u) => u.source_work_id === primaryOfficial.work_id && !u.usable_as_legal_evidence)
          .map((u) => u.raw_citation_text)
      )
    ).slice(0, 4);

    let rulingApplicabilityBannerTh: string | null = null;

    // Guard against projecting a TaxRuling onto an unverified historical/future period or certifying case-specific ruling applicability without date & factual verification
    if (
      primaryWork?.type === "TaxRuling" &&
      temporalCtx.query_intent === "APPLICABLE_LAW_AT_TIME"
    ) {
      const rulingTempEval = evaluateRulingTemporalApplicability({
        rulingWork: primaryWork,
        rulingVersion: primaryVer,
        conclusionText: fullOfficialText,
        requesterFactsText: requesterUnits.map((u) => u.exact_text).join("\n"),
        originUri:
          officialUnits[0]?.real_locator?.origin_uri || primaryOfficial.real_locator?.origin_uri || "",
        hasQuarantinedExternalDependencies: primaryQuarantinedLabels.length > 0,
        quarantinedCitationLabels: primaryQuarantinedLabels,
        temporalCtx,
        releaseId,
      });
      if (rulingTempEval.shouldContainAnachronism && rulingTempEval.messageTh) {
        return {
          release_id: releaseId,
          knowledge_snapshot_at: snapshotAt,
          status: "INSUFFICIENT_EVIDENCE",
          answer: rulingTempEval.messageTh,
          claims: [
            {
              claim_id: `clm.${traceId}.ruling_anachronism_contained`,
              statement: rulingTempEval.messageTh,
              claim_type: "abstention_notice",
              statement_role: "reg24_inference",
              supporting_passage_ids: [],
              applicable_version_id: null,
              factual_conditions: [],
              exceptions: [],
              counterevidence_passage_ids: [],
              verification_result: "UNSUPPORTED",
            },
          ],
          evidence: [],
          assumptions: [],
          clarification_questions: [
            rulingTempEval.clarificationQuestionTh ||
              "กรุณาตรวจสอบตัวบทกฎหมายที่ใช้บังคับจริงในช่วงปีที่ถามจากราชกิจจานุเบกษา หรือระบุเลขที่หนังสือตอบข้อหารือที่ต้องการค้นหาโดยตรง",
          ],
          coverage_warnings: [...coverageWarnings, rulingTempEval.messageTh],
          applicable_date: req.applicable_date ?? null,
          model_policy_version: "reg24-grounded-legal-v1.3",
          trace_id: traceId,
          latency_ms: Math.max(1, Date.now() - startedAt),
        };
      }
      if (rulingTempEval.shouldAskClarificationForApplicability) {
        rulingApplicabilityBannerTh = rulingTempEval.explanationBannerTh || null;
        if (rulingTempEval.clarificationQuestionTh) {
          explicitMissingFactQuestions.push(rulingTempEval.clarificationQuestionTh);
        }
      }
    }

    for (const u of [...officialUnits, ...requesterUnits]) {
      verificationPassageMap.set(u.passage_id, u);
    }
    ensureEvidenceCardsForPassages(
      [...officialUnits, ...requesterUnits],
      liveEvidenceCards,
      freshState,
      allAcceptedAssertions
    );

    const officialStatement = `[${primaryIdLabel}] ${fullOfficialText}`;
    const verCheck = verifyClaimAgainstPassages(
      {
        statement: officialStatement,
        supporting_passage_ids: officialUnitIds,
      },
      Array.from(verificationPassageMap.values())
    );

    if (!verCheck.allow_confident_answer) {
      return {
        release_id: releaseId,
        knowledge_snapshot_at: snapshotAt,
        status: "REVIEW_REQUIRED",
        answer:
          "ระบบตรวจพบความขัดแย้งระหว่างข้อสรุปกับข้อความต้นฉบับที่อ้างอิง จึงระงับการตอบแบบยืนยันและส่งต่อเพื่อตรวจสอบ",
        claims: [
          {
            claim_id: `clm.${traceId}.blocked`,
            statement: officialStatement,
            claim_type: "abstention_notice",
            statement_role: primaryOfficial.statement_role,
            supporting_passage_ids: officialUnitIds,
            applicable_version_id: primaryOfficial.version_id,
            factual_conditions: [],
            exceptions: [],
            counterevidence_passage_ids: [],
            verification_result: verCheck.verification_result,
          },
        ],
        evidence: liveEvidenceCards,
        assumptions: [],
        clarification_questions: [],
        coverage_warnings: coverageWarnings,
        applicable_date: req.applicable_date ?? null,
        model_policy_version: "reg24-grounded-legal-v1.2",
        trace_id: traceId,
        latency_ms: Math.max(1, Date.now() - startedAt),
      };
    }

    claims.push({
      claim_id: `clm.${traceId}.official.1`,
      statement: officialStatement,
      claim_type: "direct_source_statement",
      statement_role: primaryOfficial.statement_role,
      supporting_passage_ids: officialUnitIds,
      applicable_version_id: primaryOfficial.version_id,
      factual_conditions: Array.from(extractedConditions).slice(0, 4),
      exceptions: Array.from(extractedExceptions).slice(0, 4),
      counterevidence_passage_ids: [],
      verification_result: verCheck.verification_result,
    });

    const primaryLinkedTargets =
      primaryWork?.type === "TaxRuling"
        ? new Set(
            allAcceptedAssertions
              .filter(
                (a) =>
                  a.subject === primaryOfficial.work_id &&
                  (a.predicate === "INTERPRETS" || a.predicate === "CITES")
              )
              .map((a) => a.object)
          )
        : new Set<string>();
    const hasSection19Proviso = primaryLinkedTargets.has("prov.th.rc.19");
    const isInternalLegalMemo =
      primaryWork?.type === "TaxRuling" &&
      (/\(กม/.test(primaryIdLabel) ||
        /กระผมได้พิจารณาแล้วขอเรียนว่า/.test(fullOfficialText));

    // Prepend S-3 premise correction & S-4 concise 1-3 line grounded operative summary before verbatim text
    const premiseAndSummaryBlocks = buildSingleAnswerPremiseAndOperativeSummary({
      question: req.question,
      mode: req.mode,
      primaryWorkId: primaryOfficial.work_id,
      primaryWorkType: primaryWork?.type || "TaxRuling",
      primaryTitleTh: primaryWork?.title_th || primaryIdLabel,
      primaryIdLabel,
      fullOfficialText,
      hasSection19Proviso,
    });
    for (const blk of premiseAndSummaryBlocks) {
      answerSections.push(blk);
    }
    const changingFactNotice = buildChangingFactDisqualifierNotice(
      req.question,
      fullOfficialText,
      primaryIdLabel
    );
    if (changingFactNotice) {
      answerSections.push(changingFactNotice);
    }
    if (activeStatutoryEval?.explanation_banner_th) {
      answerSections.push(activeStatutoryEval.explanation_banner_th);
    }
    if (rulingApplicabilityBannerTh) {
      answerSections.push(rulingApplicabilityBannerTh);
    }

    if (isInternalLegalMemo) {
      answerSections.push(
        `**ประเภทเอกสารต้นฉบับ**: บันทึกความเห็นทางกฎหมายภายในกรมสรรพากร (\`บันทึกกองกฎหมาย\` — ความเห็นทางกฎหมายภายในระหว่างหน่วยงานของกรมสรรพากร มิใช่หนังสือตอบข้อหารือที่ตอบแก่ผู้เสียภาษีภายนอกโดยตรง)`
      );
    }

    if (req.applicable_date) {
      const isConsolidatedRc =
        primaryOfficial.work_id.startsWith("prov.th.rc.") ||
        primaryOfficial.work_id.startsWith("sched.th.rc.");
      answerSections.push(
        isConsolidatedRc
          ? `**ขอบเขตวันที่พิจารณา**: \`${req.applicable_date}\` — แสดงตัวบทรวมแก้ไขเพิ่มเติมฉบับปัจจุบันตามข้อมูลทางการกรมสรรพากร (\`rd.go.th\`) โดยวันเริ่มใช้บังคับของแต่ละวรรคหรืออนุมาตราให้ตรวจสอบจากหมายเหตุแก้ไขเพิ่มเติมท้ายวรรคนั้น`
          : `**ขอบเขตวันที่มีผลบังคับใช้ที่พิจารณา**: \`${req.applicable_date}\` (อ้างอิงรุ่นกฎหมาย \`${primaryOfficial.version_id}\`)`
      );
    }

    if (requesterUnits.length > 0) {
      const fullRequesterText = requesterUnits.map((u) => u.exact_text).join("\n");
      claims.push({
        claim_id: `clm.${traceId}.requester.1`,
        statement: `[ข้อเท็จจริง/ประเด็นของผู้ขอหารือ ใน ${primaryIdLabel}] ${fullRequesterText}`,
        claim_type: "direct_source_statement",
        statement_role: requesterUnits[0].statement_role,
        supporting_passage_ids: requesterUnits.map((u) => u.passage_id),
        applicable_version_id: requesterUnits[0].version_id,
        factual_conditions: [],
        exceptions: [],
        counterevidence_passage_ids: [],
        verification_result: "VERIFIED",
      });
      answerSections.push(
        `**ข้อเท็จจริงและประเด็น${isInternalLegalMemo ? "ที่หน่วยงานภายในขอความเห็น" : "ของผู้ขอหารือ"}** (*มิใช่คำวินิจฉัยที่มีผลผูกพันเป็นการทั่วไป*):\n${fullRequesterText}`
      );
    }

    const isDraftOrHistory =
      primaryVer?.draft_or_enacted_status === "DRAFT_BILL" ||
      primaryVer?.draft_or_enacted_status === "LEGISLATIVE_HISTORY";

    if (isDraftOrHistory) {
      answerSections.push(
        `**สถานะทางกฎหมาย: ร่างกฎหมาย / เอกสารประกอบการพิจารณานิติบัญญัติ (\`${primaryVer?.draft_or_enacted_status}\`) — ยังไม่ได้ประกาศใช้บังคับเป็นกฎหมายในราชกิจจานุเบกษา จึงยังไม่มีผลผูกพันเป็นกฎหมายปัจจุบัน**`
      );
    }

    // S-2: Honest Revenue Code consolidated text banner + structured per-clause Amendment History & Applicability Ledger
    if (
      primaryWork?.work_id.startsWith("prov.th.rc.") ||
      primaryWork?.work_id.startsWith("sched.th.rc.")
    ) {
      answerSections.push(
        `**สถานะตัวบทประมวลรัษฎากรและวันใช้บังคับ**: ตัวบทด้านล่างเป็น **ตัวบทรวมแก้ไขเพิ่มเติมฉบับปัจจุบันตามข้อมูลทางการกรมสรรพากร (\`rd.go.th\`)** ซึ่งรวมการแก้ไขเพิ่มเติมหลายคราวไว้ในมาตราเดียว วันเริ่มใช้บังคับและเงื่อนไขการใช้บังคับของแต่ละวรรคหรืออนุมาตรา (เช่น \`รอบระยะเวลาบัญชีที่เริ่มในหรือหลัง...\`) พิจารณาตามหมายเหตุการแก้ไขเพิ่มเติมท้ายวรรคและพระราชบัญญัติแก้ไขเพิ่มเติมในราชกิจจานุเบกษาโดยไม่เหมารวมว่าวันประกาศใช้บังคับกับรอบระยะเวลาบัญชีเป็นวันเดียวกัน`
      );
      const ledgerSummary = formatAmendmentLedgerSummaryTh(
        primaryVer?.amendment_ledger,
        activeStatutoryEval?.matched_amendment
      );
      if (ledgerSummary) {
        answerSections.push(ledgerSummary);
      }
    } else if (
      primaryWork?.type !== "TaxRuling" &&
      (primaryVer?.publication_date || primaryVer?.legal_applicability?.[0]?.valid_from)
    ) {
      const pubStr = primaryVer?.publication_date || "ไม่ปรากฏในหน้าต้นฉบับ";
      const effStr = primaryVer?.legal_applicability?.[0]?.valid_from || "ไม่ปรากฏ/ตามเงื่อนไขเฉพาะกาล";
      const condNote = primaryVer?.legal_applicability?.[0]?.conditions?.[0];
      answerSections.push(
        `**การแยกวันประกาศและวันเริ่มใช้บังคับ**: วันประกาศในราชกิจจานุเบกษา \`${pubStr}\` | วันที่มีผลเริ่มใช้บังคับ \`${effStr}\`${condNote ? ` (${condNote})` : ""}`
      );
    }

    const issuedByAsrt = bundle.matched_assertions.find(
      (a) => a.subject === primaryOfficial.work_id && a.predicate === "ISSUED_BY"
    );
    const madeUnderAsrt = bundle.matched_assertions.find(
      (a) => a.subject === primaryOfficial.work_id && a.predicate === "MADE_UNDER"
    );
    if (primaryWork?.type === "SubordinateLegislation" && (issuedByAsrt || madeUnderAsrt)) {
      const issuerName = issuedByAsrt
        ? AGENCY_LABELS_TH[issuedByAsrt.object] || issuedByAsrt.object
        : AGENCY_LABELS_TH[primaryWork.issuer_id] || primaryWork.issuer_id;
      const enablingWork = madeUnderAsrt ? freshState.works[madeUnderAsrt.object] : undefined;
      const enablingLabel =
        enablingWork?.title_th ||
        madeUnderAsrt?.qualifications.conditions?.[0] ||
        madeUnderAsrt?.object ||
        "ตามบทอาศัยอำนาจในตราสารต้นฉบับ";
      answerSections.push(
        `**การแยกหน่วยงานผู้ออกตราสารและกฎหมายแม่บท**: ผู้ออกตราสาร (\`ISSUED_BY\`): **${issuerName}** | อาศัยอำนาจตามกฎหมายแม่บท (\`MADE_UNDER\`): **${enablingLabel}**`
      );
    }

    const primaryOriginUri = resolveVerifiedOfficialUrlForDoc(
      primaryOfficial.work_id,
      officialUnits[0]?.real_locator?.origin_uri || primaryOfficial.real_locator?.origin_uri || ""
    );
    const isConsolidatedRcHeader =
      primaryOfficial.work_id.startsWith("prov.th.rc.") ||
      primaryOfficial.work_id.startsWith("sched.th.rc.");
    const headerDateNote = isConsolidatedRcHeader
      ? " — ตัวบทรวมแก้ไขเพิ่มเติมตามข้อมูลทางการกรมสรรพากร (rd.go.th)"
      : primaryVer?.raw_date_text
        ? ` — ${primaryVer.raw_date_text}`
        : "";
    answerSections.push(
      `**${isDraftOrHistory ? "สาระสำคัญของร่างกฎหมาย/รายงานวิเคราะห์ร่าง" : primaryOfficial.statement_role === "statutory_text" ? "บทบัญญัติกฎหมาย" : isInternalLegalMemo ? "บันทึกกองกฎหมาย / แนววินิจฉัยของกรมสรรพากร" : "แนววินิจฉัยของกรมสรรพากร"} (${primaryIdLabel}${headerDateNote}${primaryOriginUri ? ` · ต้นฉบับ: ${primaryOriginUri}` : ""})**:\n${fullOfficialText}`
    );

    // Attach verified Royal Gazette Amending Act (`p49.pdf`, `p51.pdf`, etc.) when transitional/effective-date proof is cited
    if (activeStatutoryEval?.amending_work_id_to_cite) {
      const amendWorkId = activeStatutoryEval.amending_work_id_to_cite;
      const amendSeed = allReleasePassages.find(
        (p) =>
          p.work_id === amendWorkId &&
          p.statement_role === "statutory_text" &&
          !p.extraction_id.startsWith("ext.dep.") &&
          isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
      );
      if (amendSeed) {
        const amendUnits = reassembleOrderedSectionUnits(
          amendSeed,
          allReleasePassages,
          freshState,
          actor
        );
        for (const au of amendUnits) {
          verificationPassageMap.set(au.passage_id, au);
        }
        ensureEvidenceCardsForPassages(
          amendUnits,
          liveEvidenceCards,
          freshState,
          allAcceptedAssertions
        );
        const amendWork = freshState.works[amendWorkId];
        const amendTitle = amendWork?.title_th || amendWorkId;
        const amendOriginUri =
          amendUnits[0]?.real_locator?.origin_uri || amendSeed.real_locator?.origin_uri || "";
        const fullAmendText = amendUnits.map((u) => u.exact_text).join("\n");
        claims.push({
          claim_id: `clm.${traceId}.amending_act.1`,
          statement: `[${amendTitle}] ${fullAmendText}`,
          claim_type: "direct_source_statement",
          statement_role: "statutory_text",
          supporting_passage_ids: amendUnits.map((u) => u.passage_id),
          applicable_version_id: amendSeed.version_id,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "VERIFIED",
        });
        answerSections.push(
          `**พระราชบัญญัติแก้ไขเพิ่มเติมและบทเฉพาะกาลที่ยืนยันการใช้บังคับ (${amendTitle}${amendOriginUri ? ` · ต้นฉบับราชกิจจานุเบกษา: ${amendOriginUri}` : ""})**:\n${fullAmendText}`
        );
      }
    }

    // S-6 [sic] Source Typo Disclosure: preserve verbatim RD text while flagging verified source typos (e.g., LSC-05 "มาตรา 46 ทวิ" for "มาตรา 49 ทวิ")
    if (primaryWork?.type === "TaxRuling") {
      const sicTypos = detectSourceSectionTyposSic(
        primaryWork.title_th,
        fullOfficialText,
        primaryOriginUri || null
      );
      for (const st of sicTypos) {
        answerSections.push(`**หมายเหตุความคลาดเคลื่อนของตัวอักษรในเอกสารต้นฉบับ (\`[sic]\`)**: ${st.note_th}`);
      }
    }

    // Multi-year / multi-date homonym disambiguation: explicitly disclose sibling real RD rulings sharing the same official number
    if (primaryWork?.type === "TaxRuling" && (bundle.homonym_ruling_groups?.length || 0) > 0) {
      const primaryWithGk = primaryIdLabel.startsWith("กค ") ? primaryIdLabel : `กค ${primaryIdLabel}`;
      const homonymGroup = bundle.homonym_ruling_groups!.find((g) => {
        const gWithGk = g.ruling_id.startsWith("กค ") ? g.ruling_id : `กค ${g.ruling_id}`;
        return gWithGk === primaryWithGk;
      });
      const siblings = (homonymGroup?.works || []).filter((w) => w.work_id !== primaryWork.work_id);
      if (siblings.length > 0) {
        const sibLines = siblings
          .map(
            (s) =>
              `- **${primaryIdLabel} ลงวันที่ ${s.raw_date_text || s.decision_date || "-"}** — ${s.title_th} (ต้นฉบับ: ${s.origin_uri})`
          )
          .join("\n");
        const exBeYear =
          siblings[0].raw_date_text?.match(/(25[3-7][0-9])/)?.[1] ||
          (siblings[0].decision_date ? String(Number(siblings[0].decision_date.slice(0, 4)) + 543) : "2555");
        answerSections.push(
          `**หมายเหตุข้อหารือเลขที่ซ้ำต่างฉบับในคลังกรมสรรพากร (${primaryIdLabel})**: เลขที่หนังสือ \`${primaryIdLabel}\` ปรากฏในเอกสารทางการของกรมสรรพากรมากกว่า 1 ฉบับ (ต่างปี พ.ศ. หรือต่างวันที่/เรื่อง) โดยคำตอบด้านบนแสดงฉบับ **ลงวันที่ ${primaryVer?.raw_date_text || "-"}** (${primaryOriginUri}) ทั้งนี้ยังมีข้อหารือจริงเลขที่เดียวกันอีกฉบับในคลังข้อมูล ได้แก่:\n${sibLines}\n*(หากต้องการดูฉบับอื่นโดยเฉพาะ กรุณาระบุปี พ.ศ. วันที่ หรือหัวข้อเรื่องต่อท้ายเลขที่หนังสือ เช่น \`${primaryIdLabel} ปี ${exBeYear}\` หรือ \`${primaryIdLabel} ลงวันที่ ${siblings[0].raw_date_text}\`)*`
        );
      }
    }

    // When answering a B01 TaxRuling and an upgraded B02 statutory provision passage ACTUALLY linked (`INTERPRETS`/`CITES`) by this ruling is in availablePassages
    // (or `prov.th.rc.19` summons extension proviso on S-5 / LSC-25), surface it explicitly!
    if (primaryWork?.type === "TaxRuling") {
      const linkedStatPsg =
        (hasSection19Proviso
          ? allReleasePassages.find(
              (p) =>
                p.work_id === "prov.th.rc.19" &&
                p.statement_role === "statutory_text" &&
                !p.extraction_id.startsWith("ext.dep.") &&
                isPassageCurrentlyAuthorizedAndActive(freshState, p, actor)
            )
          : undefined) ||
        availablePassages.find(
          (p) =>
            p.work_id !== primaryOfficial.work_id &&
            primaryLinkedTargets.has(p.work_id) &&
            p.statement_role === "statutory_text" &&
            !p.extraction_id.startsWith("ext.dep.")
        );
      if (linkedStatPsg) {
        const linkedStatUnits = reassembleOrderedSectionUnits(
          linkedStatPsg,
          allReleasePassages,
          freshState,
          actor
        );
        for (const su of linkedStatUnits) {
          verificationPassageMap.set(su.passage_id, su);
        }
        ensureEvidenceCardsForPassages(
          linkedStatUnits,
          liveEvidenceCards,
          freshState,
          allAcceptedAssertions
        );
        const fullLinkedStatText = linkedStatUnits.map((u) => u.exact_text).join("\n");
        const statWork = freshState.works[linkedStatPsg.work_id];
        const statOriginUri = resolveVerifiedOfficialUrlForDoc(
          linkedStatPsg.work_id,
          linkedStatUnits[0]?.real_locator?.origin_uri || linkedStatPsg.real_locator?.origin_uri || ""
        );
        const statLabel = statWork?.official_identifiers[0]?.normalized || statWork?.title_th || linkedStatPsg.work_id;
        const statStmt = `[บทบัญญัติกฎหมายอ้างอิง B02: ${statWork?.title_th || statLabel}] ${fullLinkedStatText}`;
        claims.push({
          claim_id: `clm.${traceId}.b02_statute.1`,
          statement: statStmt,
          claim_type: "direct_source_statement",
          statement_role: "statutory_text",
          supporting_passage_ids: linkedStatUnits.map((u) => u.passage_id),
          applicable_version_id: linkedStatPsg.version_id,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "VERIFIED",
        });

        if (linkedStatPsg.work_id === "prov.th.rc.19") {
          answerSections.push(
            `**การแยกความเห็นตามเอกสารปี พ.ศ. 2545 ออกจากหลักกฎหมายปัจจุบันตามประมวลรัษฎากร มาตรา 19 (แหล่งอ้างอิงแยกต่างหาก: ${statOriginUri})**:\n` +
              `- **ขอบเขตของเอกสารเดิม (\`${primaryIdLabel}\`)**: เอกสารฉบับนี้กล่าวถึงเฉพาะกำหนดเวลาออกหมายเรียกตามหลักทั่วไป **ภายในเวลา 2 ปีนับแต่วันที่ได้ยื่นรายการ** ในบริบทการชะลอการประเมินภาษี **จึงมิใช่คำอธิบายหลักกฎหมายปัจจุบันเรื่องกำหนดเวลาออกหมายเรียกที่ครบถ้วนสมบูรณ์**\n` +
              `- **ข้อยกเว้นการขยายเวลาออกหมายเรียกได้ไม่เกิน 5 ปีตามกฎหมายปัจจุบัน (\`${statWork?.title_th || "ประมวลรัษฎากร มาตรา 19"}\`)**: ตามมาตรา 19 แห่งประมวลรัษฎากร (แก้ไขเพิ่มเติมโดยพระราชกำหนดแก้ไขเพิ่มเติมประมวลรัษฎากร (ฉบับที่ 16) พ.ศ. 2534 ใช้บังคับตั้งแต่วันที่ 26 ธันวาคม 2534 เป็นต้นไป) หาก **ปรากฏหลักฐานหรือมีเหตุอันควรสงสัยว่าผู้ยื่นรายการมีเจตนาหลีกเลี่ยงภาษีอากร** หรือ **เป็นกรณีจำเป็นเพื่อประโยชน์ในการคืนภาษีอากร** **อธิบดีกรมสรรพากร** มีอำนาจอนุมัติให้ขยายเวลาการออกหมายเรียกดังกล่าวเกินกว่า 2 ปีได้ **แต่ต้องไม่เกิน 5 ปีนับแต่วันที่ได้ยื่นรายการ** (แต่กรณีขยายเวลาเพื่อประโยชน์ในการคืนภาษีอากรให้ขยายได้ไม่เกินกำหนดเวลาตามที่มีสิทธิขอคืนภาษีอากร)`
          );
        }

        answerSections.push(
          `**บทบัญญัติกฎหมายแม่บทที่เชื่อมโยง (${statWork?.title_th || linkedStatPsg.work_id}${statOriginUri ? ` · ต้นฉบับ: ${statOriginUri}` : ""})**:\n${fullLinkedStatText}`
        );
      }
    } else if (
      primaryOfficial.statement_role === "statutory_text" &&
      (/(?:แนววินิจฉัย|ข้อหารือ)/u.test(req.question) || hasExplicitUnknownFactSignal)
    ) {
      const directInterpretingIds = new Set(
        allAcceptedAssertions
          .filter((a) => a.object === primaryOfficial.work_id && a.predicate === "INTERPRETS")
          .map((a) => a.subject)
      );
      const topRulingSeed =
        availablePassages.find(
          (p) =>
            p.statement_role === "official_conclusion" &&
            freshState.works[p.work_id]?.type === "TaxRuling" &&
            directInterpretingIds.has(p.work_id)
        ) ||
        availablePassages.find(
          (p) => p.statement_role === "official_conclusion" && freshState.works[p.work_id]?.type === "TaxRuling"
        );
      if (topRulingSeed) {
        const rulingUnits = reassembleOrderedSectionUnits(
          topRulingSeed,
          allReleasePassages,
          freshState,
          actor
        );
        for (const ru of rulingUnits) {
          verificationPassageMap.set(ru.passage_id, ru);
        }
        ensureEvidenceCardsForPassages(
          rulingUnits,
          liveEvidenceCards,
          freshState,
          allAcceptedAssertions
        );
        const rulingWork = freshState.works[topRulingSeed.work_id];
        const rulingVer = freshState.versions[topRulingSeed.version_id];
        const rulingLabel =
          rulingWork?.official_identifiers[0]?.normalized || rulingWork?.title_th || topRulingSeed.work_id;
        const rulingOriginUri = rulingUnits[0]?.real_locator?.origin_uri || topRulingSeed.real_locator?.origin_uri || "";
        const fullRulingText = rulingUnits.map((u) => u.exact_text).join("\n");
        claims.push({
          claim_id: `clm.${traceId}.linked_ruling.1`,
          statement: `[แนววินิจฉัยตัวอย่าง ${rulingLabel}] ${fullRulingText}`,
          claim_type: "direct_source_statement",
          statement_role: "official_conclusion",
          supporting_passage_ids: rulingUnits.map((u) => u.passage_id),
          applicable_version_id: topRulingSeed.version_id,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "VERIFIED",
        });
        answerSections.push(
          `**แนววินิจฉัยกรมสรรพากรที่เกี่ยวข้อง (${rulingLabel}${rulingVer?.raw_date_text ? ` — ${rulingVer.raw_date_text}` : ""}${rulingOriginUri ? ` · ต้นฉบับ: ${rulingOriginUri}` : ""})**:\n${fullRulingText}`
        );
      }
    }

    // Multi-step analysis across multiple explicitly queried provisions/tax domains (e.g. CIT/WHT + VAT):
    // When the question explicitly mentions 2+ sections or 2+ tax types and another high-confidence verified authority is retrieved, surface it with its own claim & citation!
    const multiTaxDomainsMatched =
      [
        /(?:ภาษีเงินได้นิติบุคคล|มาตรา\s*65|มาตรา\s*70)/i.test(qArabic),
        /(?:หักภาษี\s*ณ\s*ที่จ่าย|มาตรา\s*3\s*เตรส|ท\.ป\.\s*4\/2528)/i.test(qArabic),
        /(?:ภาษีมูลค่าเพิ่ม|vat|มาตรา\s*77|มาตรา\s*80|มาตรา\s*83\/6)/i.test(qArabic),
        /(?:อากรแสตมป์|มาตรา\s*103|บัญชีอัตราอากรแสตมป์)/i.test(qArabic),
      ].filter(Boolean).length >= 2 || (bundle.explicit_section_refs_in_query?.length || 0) >= 2;

    if (multiTaxDomainsMatched && req.mode !== "exact_lookup") {
      const alreadyCitedWorkIds = new Set(
        claims.flatMap((c) =>
          c.supporting_passage_ids
            .map((pid) => verificationPassageMap.get(pid)?.work_id || freshState.passages[pid]?.work_id)
            .filter((wid): wid is string => Boolean(wid))
        )
      );
      const secondaryHit = liveVerifiedHits.find(
        (h) =>
          h.score >= 2.0 &&
          !alreadyCitedWorkIds.has(h.passage.work_id) &&
          (h.passage.statement_role === "statutory_text" ||
            h.passage.statement_role === "official_conclusion") &&
          !h.passage.extraction_id.startsWith("ext.dep.")
      );
      if (secondaryHit) {
        const secUnits = reassembleOrderedSectionUnits(
          secondaryHit.passage,
          allReleasePassages,
          freshState,
          actor
        );
        for (const su of secUnits) {
          verificationPassageMap.set(su.passage_id, su);
        }
        ensureEvidenceCardsForPassages(
          secUnits,
          liveEvidenceCards,
          freshState,
          allAcceptedAssertions
        );
        const secWork = freshState.works[secondaryHit.passage.work_id];
        const secLabel =
          secWork?.official_identifiers[0]?.normalized ||
          secWork?.title_th ||
          secondaryHit.passage.work_id;
        const secOriginUri =
          secUnits[0]?.real_locator?.origin_uri || secondaryHit.passage.real_locator?.origin_uri || "";
        const fullSecText = secUnits.map((u) => u.exact_text).join("\n");
        claims.push({
          claim_id: `clm.${traceId}.multistep_secondary.1`,
          statement: `[ประเด็นข้อกฎหมายประกอบ (${secLabel})] ${fullSecText}`,
          claim_type: "direct_source_statement",
          statement_role: secondaryHit.passage.statement_role,
          supporting_passage_ids: secUnits.map((u) => u.passage_id),
          applicable_version_id: secondaryHit.passage.version_id,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "VERIFIED",
        });
        answerSections.push(
          `**ประเด็นภาษี/ข้อกฎหมายประกอบในธุรกรรมเดียวกัน (${secLabel}${secOriginUri ? ` · ต้นฉบับ: ${secOriginUri}` : ""})**:\n${fullSecText}`
        );
      }
    }

    // Surface all co-required controlling schedules, Royal Decrees, Ministerial Regulations, DG Notifications, and Orders (`issueAnalysis.controllingWorkIds`)
    if (issueAnalysis.queryKind === "LEGAL_FACT_APPLICATION" && issueAnalysis.controllingWorkIds.length > 0) {
      const citedWorkSet = new Set(
        claims.flatMap((c) =>
          c.supporting_passage_ids
            .map((pid) => verificationPassageMap.get(pid)?.work_id || freshState.passages[pid]?.work_id)
            .filter((wid): wid is string => Boolean(wid))
        )
      );

      let coAuthIdx = 0;
      for (const ctrlWorkId of issueAnalysis.controllingWorkIds) {
        if (citedWorkSet.has(ctrlWorkId) || coAuthIdx >= 10) continue;
        const ctrlSeed =
          availablePassages.find(
            (p) =>
              p.work_id === ctrlWorkId &&
              (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
              !p.extraction_id.startsWith("ext.dep.") &&
              evaluateVatCitationEligibility({
                work_id: p.work_id,
                version_id: p.version_id,
                passage_id: p.passage_id,
                resolved_tax_point_iso: retrievalEffectiveDateIso,
                allow_all_cleared_when_tax_point_missing: true,
              }).eligible
          ) ||
          allReleasePassages.find(
            (p) =>
              p.work_id === ctrlWorkId &&
              (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
              !p.extraction_id.startsWith("ext.dep.") &&
              isPassageCurrentlyAuthorizedAndActive(freshState, p, actor) &&
              evaluateVatCitationEligibility({
                work_id: p.work_id,
                version_id: p.version_id,
                passage_id: p.passage_id,
                resolved_tax_point_iso: retrievalEffectiveDateIso,
                allow_all_cleared_when_tax_point_missing: true,
              }).eligible
          );
        if (!ctrlSeed) continue;
        const allCtrlUnits = reassembleOrderedSectionUnits(
          ctrlSeed,
          allReleasePassages,
          freshState,
          actor
        ).filter(
          (u) =>
            evaluateVatCitationEligibility({
              work_id: u.work_id,
              version_id: u.version_id,
              passage_id: u.passage_id,
              resolved_tax_point_iso: retrievalEffectiveDateIso,
              allow_all_cleared_when_tax_point_missing: true,
            }).eligible
        );
        if (allCtrlUnits.length === 0) continue;
        const combinedCalcSummaryForNarrowing = issueAnalysis.verifiedCalculations
          .map((c) => c.summary_statement_th)
          .join(" ");
        const ctrlUnits =
          combinedCalcSummaryForNarrowing.length > 0
            ? selectRelevantPassagesForClaimWork(
                ctrlWorkId,
                allCtrlUnits,
                combinedCalcSummaryForNarrowing
              )
            : allCtrlUnits;
        for (const cu of ctrlUnits) {
          verificationPassageMap.set(cu.passage_id, cu);
        }
        ensureEvidenceCardsForPassages(
          ctrlUnits,
          liveEvidenceCards,
          freshState,
          allAcceptedAssertions
        );
        const ctrlWork = freshState.works[ctrlWorkId];
        const ctrlLabel =
          ctrlWork?.official_identifiers[0]?.normalized || ctrlWork?.title_th || ctrlWorkId;
        const ctrlOriginUri = resolveVerifiedOfficialUrlForDoc(
          ctrlWorkId,
          ctrlUnits[0]?.real_locator?.origin_uri || ctrlSeed.real_locator?.origin_uri || ""
        );
        const fullCtrlText = ctrlUnits.map((u) => u.exact_text).join("\n");
        coAuthIdx++;
        citedWorkSet.add(ctrlWorkId);
        claims.push({
          claim_id: `clm.${traceId}.controlling_dep.${coAuthIdx}`,
          statement: `[บทบัญญัติ/กฎหมายลำดับรองที่ใช้บังคับร่วมกัน (${ctrlWork?.title_th || ctrlLabel})] ${fullCtrlText}`,
          claim_type: "direct_source_statement",
          statement_role: ctrlSeed.statement_role,
          supporting_passage_ids: ctrlUnits.map((u) => u.passage_id),
          applicable_version_id: ctrlSeed.version_id,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "VERIFIED",
        });
        answerSections.push(
          `**กฎหมาย/บัญชีอัตรา/ประกาศลำดับรองที่ใช้บังคับร่วมกัน (${ctrlWork?.title_th || ctrlLabel}${ctrlOriginUri ? ` · ต้นฉบับ: ${ctrlOriginUri}` : ""})**:\n${fullCtrlText}`
        );
      }
    }

    // Emit passage-grounded Law-to-Fact Application & Deterministically Verified Tax Calculations at the top of the answer!
    if (foundationConsult && foundationConsult.structured_issue_framing_th) {
      answerSections.unshift(foundationConsult.structured_issue_framing_th);
      for (const warn of foundationConsult.post_2018_05_warnings_th) {
        coverageWarnings.push(warn);
      }
    }
    if (issueAnalysis.conditionalFrameworkSummaryTh) {
      answerSections.unshift(issueAnalysis.conditionalFrameworkSummaryTh);
    }
    // Staging-only RC1 synthetic rejected-calculation fixture:
    // Injects an intentionally ungrounded proposed calculation directly into the REAL
    // `verifyClaimAgainstPassages` gate below so QA can verify live across UI, API, and
    // reopened saved revision that rejected figures (`999,888` / `88.5%`) and steps NEVER leak!
    const calcsToEvaluate = [...issueAnalysis.verifiedCalculations];
    if (
      req.qa_synthetic_fixture === "RC1_REJECTED_CALC" &&
      process.env.VERCEL_ENV !== "production"
    ) {
      calcsToEvaluate.push({
        calculation_id: "calc.qa.rc1_synthetic_ungrounded_fixture",
        verifier_version: "reg24-tax-calc-verifier-v1.0",
        regime: "VAT_RATE_AND_AMOUNT",
        formula_th: "RC1 synthetic ungrounded test fixture (expected to be rejected by verifier)",
        inputs: { synthetic_fixture: "RC1_REJECTED_CALC" },
        steps_th: [
          "RC1_LEAK_SENTINEL_STEP: คำนวณอัตราสมมติร้อยละ 88.5 เป็นภาษี 999,888 บาท (ต้องถูกระงับไม่ให้ปรากฏในผลลัพธ์)",
        ],
        outputs: { synthetic_rejected_tax_baht: 999_888, synthetic_rejected_rate_pct: 88.5 },
        verified_numeric_tokens: [],
        required_authority_work_ids: ["prov.th.rc.80"],
        summary_statement_th:
          "RC1_LEAK_SENTINEL_CONCLUSION: ต้องเสียภาษีในอัตราพิเศษร้อยละ 88.5 คิดเป็นภาษีจำนวน 999,888 บาท ตามมาตรา 999 แห่งประมวลรัษฎากร",
        arithmetic_verified: true,
      });
    }

    if (calcsToEvaluate.length > 0) {
      const calcBlocks: string[] = [];
      for (const [cIdx, calc] of calcsToEvaluate.entries()) {
        const calcSupportPassageIds: string[] = [];
        for (const reqWid of calc.required_authority_work_ids) {
          const workCandidates = Array.from(verificationPassageMap.values()).filter(
            (p) =>
              p.work_id === reqWid &&
              (p.statement_role === "statutory_text" || p.statement_role === "official_conclusion") &&
              !isNavigationOrBoilerplatePassageText(p.exact_text)
          );
          const narrowed = selectRelevantPassagesForClaimWork(
            reqWid,
            workCandidates,
            calc.summary_statement_th
          );
          for (const np of narrowed) {
            calcSupportPassageIds.push(np.passage_id);
          }
        }
        const dedupCalcPids = orderStandardRateVatCitations(
          Array.from(
            new Set(calcSupportPassageIds.length > 0 ? calcSupportPassageIds : officialUnitIds)
          ).filter((pid) => {
            const pObj = verificationPassageMap.get(pid);
            if (!pObj) return false;
            return evaluateVatCitationEligibility({
              work_id: pObj.work_id,
              version_id: pObj.version_id,
              passage_id: pObj.passage_id,
              resolved_tax_point_iso: retrievalEffectiveDateIso,
              allow_all_cleared_when_tax_point_missing: true,
            }).eligible;
          }),
          (pid) => verificationPassageMap.get(pid)?.work_id || "",
          retrievalEffectiveDateIso
        );
        const appVerCheck = verifyClaimAgainstPassages(
          {
            statement: calc.summary_statement_th,
            supporting_passage_ids: dedupCalcPids,
            verified_calculation_numeric_tokens: calc.verified_numeric_tokens,
          },
          Array.from(verificationPassageMap.values())
        );
        if (appVerCheck.allow_confident_answer) {
          const calcClaimId = `clm.${traceId}.law_application.${cIdx + 1}`;
          claims.unshift({
            claim_id: calcClaimId,
            statement: calc.summary_statement_th,
            claim_type: "qualified_legal_synthesis",
            statement_role: "statutory_text",
            supporting_passage_ids: dedupCalcPids,
            applicable_version_id: verificationPassageMap.get(dedupCalcPids[0])?.version_id || primaryOfficial.version_id,
            factual_conditions: [],
            exceptions: [],
            counterevidence_passage_ids: [],
            verification_result: appVerCheck.verification_result,
            verified_calculation_numeric_tokens: calc.verified_numeric_tokens,
            bound_calculation: {
              calculation_id: calc.calculation_id,
              claim_id: calcClaimId,
              answer_revision: `ans.${traceId}.r1`,
              verifier_version: calc.verifier_version,
              formula: calc.formula_th,
              inputs: calc.inputs as Record<string, number | string | boolean | null>,
              outputs: calc.outputs as Record<string, number | string | boolean | null>,
              units: {
                primary_unit: "MIXED",
                detail_th: "บาท (THB) / อัตราร้อยละ (%)",
              },
              source_versions: dedupCalcPids.map((pid) => {
                const pObj = verificationPassageMap.get(pid);
                return {
                  evidence_id: pid,
                  doc_id: pObj?.work_id || pid,
                  version_id: pObj?.version_id || primaryOfficial.version_id,
                };
              }),
              verified_numeric_tokens: calc.verified_numeric_tokens,
              verified_at: new Date().toISOString(),
            },
          });
          calcBlocks.push(
            `**สรุปผลการวินิจฉัยและการปรับใช้กฎหมายกับข้อเท็จจริง**:\n${calc.summary_statement_th}\n\n` +
              `**รายละเอียดขั้นตอนการคำนวณและเงื่อนไขกฎหมายที่ตรวจสอบแยกต่างหาก (\`${calc.verifier_version}\`)**:\n` +
              calc.steps_th.map((st) => `- ${st}`).join("\n")
          );
        } else {
          const redactedReason = (appVerCheck.reason || "UNSUPPORTED").replace(
            /999,?888|88\.5%?|1,?129,?808/g,
            "[REDACTED_REJECTED_VALUE]"
          );
          coverageWarnings.push(
            `ระงับการแสดงข้อสรุปการคำนวณ (${calc.calculation_id}) เนื่องจากไม่ผ่านการตรวจสอบหลักฐานอ้างอิงอย่างครบถ้วน (${redactedReason})`
          );
          baselineRejectedCalcDiagnostics.push({
            rejected_claim_or_issue_id: calc.calculation_id,
            rejection_code:
              calc.calculation_id === "calc.qa.rc1_synthetic_ungrounded_fixture"
                ? "SYNTHETIC_RC1_REJECTED_FIXTURE"
                : "UNGROUNDED_CALCULATION_REJECTED",
            reason_th:
              calc.calculation_id === "calc.qa.rc1_synthetic_ungrounded_fixture"
                ? "ระงับการคำนวณทดสอบสังเคราะห์ RC1 เนื่องจากไม่มีหลักฐานอัตราภาษีและมาตราที่อ้างอิงในหลักฐานต้นฉบับ"
                : `ระงับการคำนวณเนื่องจากไม่ผ่านการตรวจสอบหลักฐานอ้างอิง (${redactedReason})`,
            fixture_id:
              calc.calculation_id === "calc.qa.rc1_synthetic_ungrounded_fixture" ||
              req.qa_synthetic_fixture === "RC1_REJECTED_CALC"
                ? "RC1_REJECTED_CALC"
                : null,
          });
        }
      }
      if (calcBlocks.length > 0) {
        answerSections.unshift(calcBlocks.join("\n\n"));
      }
    }

    if (extractedConditions.size > 0) {
      answerSections.push(
        `**เงื่อนไขสำคัญที่ต้องเป็นไปตามหลักเกณฑ์**:\n${Array.from(extractedConditions)
          .slice(0, 3)
          .map((c) => `- ${c}`)
          .join("\n")}`
      );
    }
    if (extractedExceptions.size > 0) {
      answerSections.push(
        `**ข้อยกเว้น / ข้อจำกัด**:\n${Array.from(extractedExceptions)
          .slice(0, 3)
          .map((e) => `- ${e}`)
          .join("\n")}`
      );
    }
    if (quarantinedCitationsForAnswer.length > 0) {
      answerSections.push(
        `**ข้อจำกัดความครบถ้วนของหลักฐานกฎหมายประกอบ**: เอกสารต้นฉบับมีการกล่าวถึงกฎหมายหรือประกาศลำดับรองที่ยังอยู่ระหว่างรอตรวจรับรองตัวบทเต็มแยกต่างหากในคลังข้อมูลชุดนี้ ได้แก่ ${quarantinedCitationsForAnswer.join(", ")} ระบบจึงแสดงเฉพาะข้อความตามเอกสารต้นฉบับที่รับรองแล้วของกรมสรรพากรโดยครบถ้วน หากต้องใช้รายละเอียดของตัวบทดังกล่าวโดยตรง กรุณาตรวจสอบจากราชกิจจานุเบกษา (https://ratchakitcha.soc.go.th) หรือเว็บไซต์กรมสรรพากร (https://www.rd.go.th)`
      );
    }
    if (primaryWork?.type === "TaxRuling") {
      const decIso = primaryVer?.decision_date || "";
      const isOlderRuling = Boolean(decIso && decIso < "2016-01-01");
      const ageCurrencyNote = isOlderRuling
        ? ` ทั้งนี้ เอกสารฉบับนี้ออกเมื่อวันที่ ${primaryVer?.raw_date_text || decIso} (เกินกว่า 10 ปี) ก่อนนำไปปรับใช้กับธุรกรรมปัจจุบันควรตรวจสอบการแก้ไขเพิ่มเติมของประมวลรัษฎากร พระราชกฤษฎีกา หรือประกาศที่เกี่ยวข้องในภายหลังประกอบด้วย`
        : "";
      answerSections.push(
        `*หมายเหตุความแน่นอนทางกฎหมาย*: ${isInternalLegalMemo ? "บันทึกความเห็นทางกฎหมายภายในกรมสรรพากร" : "หนังสือตอบข้อหารือกรมสรรพากร"}เป็นการวินิจฉัยเฉพาะข้อเท็จจริงของเรื่องนั้น ภายใต้บทบัญญัติกฎหมายที่ใช้บังคับในขณะวินิจฉัย${ageCurrencyNote}`
      );
    }
  }

  const topVer = availablePassages[0] ? freshState.versions[availablePassages[0].version_id] : undefined;
  const topIsDraft =
    topVer?.draft_or_enacted_status === "DRAFT_BILL" ||
    topVer?.draft_or_enacted_status === "LEGISLATIVE_HISTORY";

  let finalStatus: AnswerStatus = "ANSWERED";
  if (explicitMissingFactQuestions.length > 0) {
    finalStatus = "NEEDS_CLARIFICATION";
    answerSections.unshift(
      `**สถานะการวิเคราะห์: ต้องการข้อเท็จจริงเพิ่มเติม (\`NEEDS_CLARIFICATION\`)** เนื่องจากข้อเท็จจริงอันเป็นเงื่อนไขชี้ขาดยังไม่ปรากฏชัดเจน จึงสรุปหลักเกณฑ์ตามแนววินิจฉัยแบบมีเงื่อนไขไว้ดังนี้:`
    );
  } else if (
    topIsDraft ||
    answerSections.some((s) => s.includes("ผลของการเปลี่ยนแปลงข้อเท็จจริงต่อเงื่อนไขกฎหมาย"))
  ) {
    finalStatus = "CONDITIONAL";
  } else if (
    quarantinedCitationsForAnswer.length > 0 &&
    req.mode !== "exact_lookup" &&
    bundle.explicit_ruling_ids_in_query.length === 0
  ) {
    finalStatus = "CONDITIONAL";
  } else if (
    extractedConditions.size > 0 &&
    req.mode !== "exact_lookup" &&
    issueAnalysis.verifiedCalculations.length === 0 &&
    /(?:หรือไม่|อย่างไร|ได้รับสิทธิหรือไม่|ต้องเสียภาษีหรือไม่)/.test(req.question) &&
    bundle.explicit_ruling_ids_in_query.length === 0
  ) {
    finalStatus = "CONDITIONAL";
  }

  const finalAnswerBody = answerSections.join("\n\n");

  // S-1 Citation Gate (P0): Cite ONLY sources whose passages were substantively used in `claims` AND whose identifier/title appears in the rendered answer/claims!
  const usedPassageIdSet = new Set(claims.flatMap((c) => c.supporting_passage_ids));
  const verificationTextHaystack = `${finalAnswerBody}\n${claims.map((c) => c.statement).join("\n")}`;
  const normHaystack = thaiDigitsToArabic(verificationTextHaystack).replace(/\s+/g, " ");
  const gatedEvidenceCards = orderStandardRateVatCitations(
    liveEvidenceCards.filter((ec) => {
      if (!usedPassageIdSet.has(ec.passage_id)) return false;
      if (
        !evaluateVatCitationEligibility({
          work_id: ec.work_id,
          version_id: ec.version_id,
          passage_id: ec.passage_id,
          resolved_tax_point_iso: retrievalEffectiveDateIso,
          allow_all_cleared_when_tax_point_missing: true,
        }).eligible
      ) {
        return false;
      }
      const bareId = ec.official_identifier.replace(/^กค\s+/, "").trim();
      const normId = thaiDigitsToArabic(ec.official_identifier).replace(/\s+/g, " ").trim();
      const normTitle = thaiDigitsToArabic(ec.title_th).replace(/\s+/g, " ").trim();
      return (
        verificationTextHaystack.includes(ec.official_identifier) ||
        (bareId.length >= 4 && verificationTextHaystack.includes(bareId)) ||
        verificationTextHaystack.includes(ec.title_th) ||
        (normId.length >= 4 && normHaystack.includes(normId)) ||
        (normTitle.length >= 6 && normHaystack.includes(normTitle))
      );
    }),
    (ec) => ec.work_id,
    retrievalEffectiveDateIso
  );

  return {
    release_id: releaseId,
    knowledge_snapshot_at: snapshotAt,
    status: finalStatus,
    answer: finalAnswerBody,
    claims,
    evidence: gatedEvidenceCards,
    assumptions:
      primaryWorkIsRuling(freshState, availablePassages[0])
        ? ["แนววินิจฉัยหนังสือตอบข้อหารือใช้บังคับเฉพาะข้อเท็จจริงที่ตรงกับข้อหารือต้นฉบับ"]
        : [],
    clarification_questions: explicitMissingFactQuestions,
    coverage_warnings: coverageWarnings,
    applicable_date: req.applicable_date ?? null,
    model_policy_version: "reg24-grounded-legal-v2.0",
    trace_id: traceId,
    latency_ms: Math.max(1, Date.now() - startedAt),
    calculation_verifications:
      issueAnalysis.verifiedCalculations.length > 0
        ? (issueAnalysis.verifiedCalculations as unknown as Array<Record<string, unknown>>)
        : undefined,
    rejected_calculations_diagnostic:
      typeof baselineRejectedCalcDiagnostics !== "undefined" &&
      baselineRejectedCalcDiagnostics.length > 0
        ? baselineRejectedCalcDiagnostics
        : undefined,
    execution_provenance: buildProvenance(),
    tax_foundation_trace: foundationConsult
      ? (foundationConsult as unknown as Record<string, unknown>)
      : undefined,
  };
}

function primaryWorkIsRuling(
  state: ReturnType<DurableKnowledgeStore["getState"]>,
  psg?: Passage
): boolean {
  if (!psg) return false;
  return state.works[psg.work_id]?.type === "TaxRuling";
}
