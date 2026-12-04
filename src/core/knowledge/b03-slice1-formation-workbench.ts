/**
 * REG24 Batch 3, Slice 1 — Offline Workbench Query, Lexical-vs-Graph Retrieval,
 * Structured Formation Guidance & Traceable Answer Assembly Module
 *
 * Connects F01–F08 directly into the ACTUAL REG24 workbench path:
 * `POST /api/v1/knowledge/query` -> `queryKnowledge()` -> `attachTraceableEnvelopeToGroundedAnswer()`
 * -> `saveOrReviseAnswerServerVerified()` -> `GET /api/v1/knowledge/answers/[id]` (`reopenSavedTraceableAnswerWithPostgres()`).
 *
 * Strict invariants:
 * - Default live activation stays OFF (`B03_SLICE1_LIVE_ACTIVATION_ENABLED = false`):
 *   real/default runtime emits 0 unapproved rows and 0 held rows.
 * - Offline test fixtures use an isolated in-memory override on `DurableKnowledgeStore`
 *   and NEVER activate any of the 5 held rows (`B03-S1-003`, `B03-S1-039..042`).
 * - Strictly separates Legal Requirements (`STATUTE` | `BINDING_REGISTRAR_RULE`) from
 *   DBD Filing Instructions & Official Forms (`PROCEDURAL_GUIDANCE` | `OFFICIAL_FORM`).
 * - Guidance-only: no filing automation, no credential collection, no approval promise.
 * - Supports `lexical_only` (`graph_backend_mode: "graph_off"`) vs `lexical_plus_graph`
 *   (`graph_backend_mode: "rc8_packaged_graph"`) with `vector_enabled: false` (0 embeddings).
 */

import { getDeployedGitCommit } from "./baseline";
import {
  B03_SLICE1_DELTA_PACKAGE_ID,
  B03_SLICE1_HELD_ROW_IDS,
  B03_SLICE1_LIVE_ACTIVATION_ENABLED,
  B03_REQUIRED_SEVEN_FORMATION_STEPS,
  B03_WITNESS_AND_HEAD_OFFICE_EFFECTIVE_DATE,
  evaluateB03RecordActiveAnswerEligibility,
  evaluateFormationCaseGuardrails,
  extractVerifiedOfficialUrlFromAnchor,
  type B03DeltaRecord,
  type B03PassageBackedEdge,
  type B03Slice1DeltaPackage,
  type B03WorkflowStepId,
  type FormationCaseFactsInput,
  type FormationGuardrailEvaluation,
} from "./b03-slice1-formation-delta";
import {
  attachTraceableEnvelopeToGroundedAnswer,
  CLAIM_RULESET_VERSION,
  CLAIM_VERIFIER_VERSION,
  getUnifiedCitationLedgerView,
} from "./claim-traceability-engine";
import { sha256Bytes, thaiDigitsToArabic } from "./identity";
import type { TraceablePublicationChannel } from "./citation-contracts";
import type {
  Actor,
  AnswerStatus,
  ClaimLedgerItem,
  EvidenceCard,
  FormationAuthorityGuidanceItem,
  FormationStructuredGuidance,
  FormationWorkbenchContext,
  GroundedAnswer,
  QueryRequest,
} from "./contracts";
import type { DurableKnowledgeStore } from "./store";

export type B03FormationRetrievalMode = "lexical_only" | "lexical_plus_graph";

export interface B03FormationRetrievalResult {
  retrieval_mode: B03FormationRetrievalMode;
  vector_enabled: false;
  applicable_date_iso: string;
  lookup_latency_ms: number;
  lexical_seed_row_ids: string[];
  graph_expanded_row_ids: string[];
  retrieved_records: B03DeltaRecord[];
  traversed_edges: B03PassageBackedEdge[];
  blocked_held_row_ids: string[];
  blocked_unapproved_or_out_of_window_row_ids: string[];
  coverage_counts: {
    steps_covered: number;
    forms_covered: number;
    amendments_covered: number;
    legal_requirement_rows: number;
    instruction_and_form_rows: number;
  };
}

const THAI_AND_EN_STOPWORDS = new Set([
  "และ",
  "หรือ",
  "ของ",
  "ใน",
  "ที่",
  "ได้",
  "ให้",
  "เป็น",
  "มี",
  "ต้อง",
  "กับ",
  "จะ",
  "การ",
  "ไม่",
  "จาก",
  "ตาม",
  "โดย",
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "are",
  "from",
  "must",
  "have",
]);

function tokenizeBilingualFormationText(raw: string): string[] {
  const norm = thaiDigitsToArabic(raw || "").toLowerCase();
  const rawTokens = norm.match(/[a-z0-9./_-]{2,}|[ก-๙]{2,}/g) ?? [];
  const tokens: string[] = [];

  // Extract domain-specific Thai compound sub-terms so lexical scoring works reliably on
  // unspaced Thai legal phrases without requiring an external tokenizer dependency.
  const THAI_LEGAL_COMPOUNDS = [
    "จองชื่อ",
    "หนังสือบริคณห์สนธิ",
    "ผู้เริ่มก่อการ",
    "ประชุมจัดตั้งบริษัท",
    "กรรมการ",
    "อำนาจกรรมการ",
    "ตราประทับ",
    "ชำระค่าหุ้น",
    "ร้อยละ 25",
    "25%",
    "5,000,000",
    "5 ล้าน",
    "วันเดียวกัน",
    "แยกยื่น",
    "มาตรา 1111/1",
    "1111/1",
    "มาตรา 1097",
    "1097",
    "มาตรา 1098",
    "1098",
    "มาตรา 1099",
    "1099",
    "มาตรา 1107",
    "1107",
    "มาตรา 1108",
    "1108",
    "มาตรา 1112",
    "1112",
    "บอจ.1",
    "บอจ.2",
    "บอจ.3",
    "บอจ.5",
    "สสช.1",
    "แบบ ก.",
    "แบบ ว.",
    "คำรับรอง",
    "dbd biz regist",
    "e-registration",
    "เป๋าตัง",
    "paotang",
    "พยาน",
    "รับรองลายมือชื่อ",
    "ค่าธรรมเนียม",
    "สำนักงานใหญ่",
    "คนต่างด้าว",
    "ต่างชาติ",
    "นิติบุคคล",
    "มอบอำนาจ",
    "ผู้เยาว์",
    "มูลค่าหุ้น",
    "7 วัน",
    "3 เดือน",
    "3 ปี",
    "10 ปี",
    "15 วัน",
    "30 วัน",
    "ประกันภัย",
    "จัดหางาน",
    "หุ้นบุริมสิทธิ",
    "มหาชน",
    "ห้างหุ้นส่วน",
    "ยื่นคำขอแทน",
    "รหัสผ่าน",
    "thaid",
    "ndid",
  ];

  for (const compound of THAI_LEGAL_COMPOUNDS) {
    if (norm.includes(compound)) {
      tokens.push(compound);
    }
  }

  for (const t of rawTokens) {
    if (THAI_AND_EN_STOPWORDS.has(t)) continue;
    tokens.push(t);
    // Add 3-char sliding Thai shingles for long unspaced Thai runs (>8 chars)
    if (/^[ก-๙]+$/.test(t) && t.length > 8) {
      for (let i = 0; i <= t.length - 4; i += 3) {
        tokens.push(t.slice(i, i + 4));
      }
    }
  }
  return Array.from(new Set(tokens));
}

function buildRecordSearchCorpusText(r: B03DeltaRecord): string {
  return [
    r.row_id,
    r.canonical_doc_id,
    r.workflow_step,
    r.authority_tier,
    r.document_version,
    r.required_fact,
    r.exact_legal_provision_or_instruction,
    r.effective_date_raw,
  ].join(" ");
}

function resolveTargetWorkflowSteps(
  ctx: FormationWorkbenchContext | null | undefined,
  guardrailEval: FormationGuardrailEvaluation
): B03WorkflowStepId[] {
  const stage = ctx?.formation_stage ?? "full_end_to_end";
  const steps = new Set<B03WorkflowStepId>();

  if (stage === "full_end_to_end" || !stage) {
    for (const s of B03_REQUIRED_SEVEN_FORMATION_STEPS) {
      steps.add(s);
    }
  } else {
    steps.add(stage);
  }

  if (ctx?.filing_route === "combined" || ctx?.filing_route === "separate" || ctx?.filing_route === "unspecified") {
    steps.add("combined_vs_separate_filing");
  }
  steps.add("out_of_scope_and_guidance_boundary");

  if (guardrailEval.route_out_triggers.length > 0) {
    steps.add("out_of_scope_and_guidance_boundary");
  }
  return Array.from(steps);
}

/**
 * Runs deterministic offline retrieval over Batch 3 Slice 1 admitted records in either:
 * - `lexical_only` (BM25-style bilingual lexical scoring ONLY, 0 graph hops, 0 vectors)
 * - `lexical_plus_graph` (exact same lexical seeds + passage-backed graph edge expansion
 *   over `PROVISION_GOVERNS_STEP`, `INSTRUCTION_REQUIRES_FORM`, `AMENDMENT_CHANGES_PROVISION`; 0 vectors)
 */
export function retrieveB03FormationEvidence(
  pkg: B03Slice1DeltaPackage,
  req: QueryRequest,
  options?: {
    retrievalMode?: B03FormationRetrievalMode;
    applicableDateIso?: string;
    guardrailEval?: FormationGuardrailEvaluation;
    effectiveFacts?: FormationCaseFactsInput;
    effectiveFormationStage?: FormationWorkbenchContext["formation_stage"];
    isFollowUp?: boolean;
    lexicalTopK?: number;
  }
): B03FormationRetrievalResult {
  const startedAt = performance.now();
  const retrievalMode: B03FormationRetrievalMode =
    options?.retrievalMode ??
    (req.graph_backend_mode === "graph_off" ? "lexical_only" : "lexical_plus_graph");
  const applicableDateIso =
    options?.applicableDateIso ??
    req.applicable_date ??
    req.formation_context?.as_of_date ??
    "2026-12-01";
  const lexicalTopK = options?.lexicalTopK ?? 10;
  const effectiveFacts = options?.effectiveFacts;
  const effectiveCtx: FormationWorkbenchContext | null | undefined =
    options?.effectiveFormationStage && req.formation_context
      ? { ...req.formation_context, formation_stage: options.effectiveFormationStage }
      : req.formation_context;

  // Fact-conditional rows (`B03-S1-020` >5M THB Order 1/2567; `B03-S1-038` >=5 entities Order 4/2568)
  // are evaluated against known facts rather than pulled blindly by workflow stage (QA A2 fix).
  const isRowExcludedByKnownFacts = (rowId: string): boolean => {
    if (!effectiveFacts) return false;
    if (
      rowId === "B03-S1-020" &&
      effectiveFacts.registered_capital_thb !== undefined &&
      effectiveFacts.registered_capital_thb !== null
    ) {
      const triggered =
        effectiveFacts.registered_capital_thb > 5_000_000 && applicableDateIso >= "2024-07-01";
      return !triggered;
    }
    if (
      rowId === "B03-S1-038" &&
      effectiveFacts.head_office_existing_registered_entities_count !== undefined &&
      effectiveFacts.head_office_existing_registered_entities_count !== null
    ) {
      const triggered =
        effectiveFacts.head_office_existing_registered_entities_count >= 5 &&
        applicableDateIso >= B03_WITNESS_AND_HEAD_OFFICE_EFFECTIVE_DATE;
      return !triggered;
    }
    return false;
  };

  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const blockedHeldRowIds: string[] = [];
  const blockedUnapprovedOrOutOfWindow: string[] = [];
  const eligibleRecords: B03DeltaRecord[] = [];

  for (const r of pkg.records) {
    if (r.review_status === "HELD_PENDING_VERIFICATION" || heldSet.has(r.row_id)) {
      blockedHeldRowIds.push(r.row_id);
      continue;
    }
    const gate = evaluateB03RecordActiveAnswerEligibility(r, {
      applicableDateIso,
      deltaActivationEnabled: pkg.active_answer_generation_enabled,
    });
    if (!gate.eligible) {
      blockedUnapprovedOrOutOfWindow.push(r.row_id);
      continue;
    }
    if (isRowExcludedByKnownFacts(r.row_id)) {
      continue;
    }
    eligibleRecords.push(r);
  }

  const eligibleByRowId = new Map(eligibleRecords.map((r) => [r.row_id, r]));
  const eligibleByCanonicalId = new Map(eligibleRecords.map((r) => [r.canonical_doc_id, r]));

  // Stage 1: Pure bilingual lexical scoring (BM25-style TF-IDF over eligible passages ONLY).
  // On follow-up fact corrections/confirmations, score Stage 1 baseline seeds against the
  // matter's prior user question(s) + effective stage/route so incidental wording in a
  // follow-up prompt ("company", "companies", "additional documents", "confirm") NEVER
  // evicts still-applicable baseline rows (e.g. B03-S1-015, B03-S1-023) out of lexical top-K
  // or pulls unrelated non-graph rows (e.g. B03-S1-026 seal, B03-S1-030) by lexical drift.
  // Fact-driven rows (020, 038, ineligibility, route-outs) are re-evaluated deterministically
  // from merged `effectiveFacts` + `effectiveFormationStage` in `isRowExcludedByKnownFacts`
  // and Stage 2 graph/guardrail evaluation.
  const priorUserQuestions = (req.conversation_history || [])
    .filter((t) => t.role === "user" && Boolean(t.content?.trim()))
    .map((t) => t.content.trim());
  const isFollowUpWithPriorTurn = Boolean(
    (options?.isFollowUp ?? Boolean(req.prior_saved_answer_revision?.trim())) &&
      priorUserQuestions.length > 0
  );
  const queryText = [
    ...(isFollowUpWithPriorTurn ? priorUserQuestions : [...priorUserQuestions, req.question]),
    effectiveCtx?.filing_route ? `filing_route ${effectiveCtx.filing_route}` : "",
    effectiveCtx?.formation_stage ? `stage ${effectiveCtx.formation_stage}` : "",
  ].join(" ");
  const queryTokens = tokenizeBilingualFormationText(queryText);

  const docTokensByRow = new Map<string, Set<string>>();
  const df = new Map<string, number>();
  for (const r of eligibleRecords) {
    const toks = new Set(tokenizeBilingualFormationText(buildRecordSearchCorpusText(r)));
    docTokensByRow.set(r.row_id, toks);
    for (const t of toks) {
      df.set(t, (df.get(t) ?? 0) + 1);
    }
  }

  const N = Math.max(1, eligibleRecords.length);
  const scored: Array<{ record: B03DeltaRecord; score: number }> = [];
  for (const r of eligibleRecords) {
    const docToks = docTokensByRow.get(r.row_id)!;
    let score = 0;
    for (const qt of queryTokens) {
      if (docToks.has(qt)) {
        const docFreq = df.get(qt) ?? 1;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        score += idf + (qt.length >= 6 ? 0.35 : 0.1);
      }
    }
    if (score > 0) {
      scored.push({ record: r, score });
    }
  }

  scored.sort(
    (a, b) => b.score - a.score || a.record.row_id.localeCompare(b.record.row_id)
  );

  const lexicalSeedRecords = scored.slice(0, lexicalTopK).map((s) => s.record);
  const selectedByRowId = new Map<string, B03DeltaRecord>(
    lexicalSeedRecords.map((r) => [r.row_id, r])
  );
  const lexicalSeedRowIds = lexicalSeedRecords.map((r) => r.row_id);
  const graphExpandedRowIds: string[] = [];
  const traversedEdges: B03PassageBackedEdge[] = [];

  // Stage 2 (lexical_plus_graph ONLY): Traverse passage-backed B03 graph edges
  // (`PROVISION_GOVERNS_STEP`, `INSTRUCTION_REQUIRES_FORM`, `AMENDMENT_CHANGES_PROVISION`)
  if (retrievalMode === "lexical_plus_graph") {
    const activeEdges = pkg.edges.filter((e) => {
      if (e.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") return false;
      if (!eligibleByRowId.has(e.backing_row_id)) return false;
      if (e.effective_from && applicableDateIso < e.effective_from) return false;
      if (e.effective_to && applicableDateIso > e.effective_to) return false;
      return true;
    });

    const guardrailEval = options?.guardrailEval;
    const targetSteps = guardrailEval
      ? resolveTargetWorkflowSteps(effectiveCtx, guardrailEval)
      : [...B03_REQUIRED_SEVEN_FORMATION_STEPS, "combined_vs_separate_filing", "out_of_scope_and_guidance_boundary"];
    const targetStepNodeIds = new Set(targetSteps.map((s) => `step.b03.s1.${s}`));
    const traversedEdgeIds = new Set<string>();

    const admitFromGraph = (rec: B03DeltaRecord | undefined, edge?: B03PassageBackedEdge) => {
      if (edge && !traversedEdgeIds.has(edge.edge_id)) {
        traversedEdgeIds.add(edge.edge_id);
        traversedEdges.push(edge);
      }
      if (rec && !selectedByRowId.has(rec.row_id)) {
        selectedByRowId.set(rec.row_id, rec);
        graphExpandedRowIds.push(rec.row_id);
      }
    };

    // Hop 1: PROVISION_GOVERNS_STEP for active workflow steps
    for (const edge of activeEdges) {
      if (edge.edge_type === "PROVISION_GOVERNS_STEP" && targetStepNodeIds.has(edge.to_canonical_id)) {
        admitFromGraph(eligibleByCanonicalId.get(edge.from_canonical_id), edge);
      }
    }

    // Hop 2: INSTRUCTION_REQUIRES_FORM from any selected instruction/provision (e.g. Reg No. 8 Annex)
    const selectedCanonicalIds = new Set(
      Array.from(selectedByRowId.values()).map((r) => r.canonical_doc_id)
    );
    for (const edge of activeEdges) {
      if (
        edge.edge_type === "INSTRUCTION_REQUIRES_FORM" &&
        selectedCanonicalIds.has(edge.from_canonical_id)
      ) {
        admitFromGraph(eligibleByCanonicalId.get(edge.to_canonical_id), edge);
      }
    }

    // Hop 3: AMENDMENT_CHANGES_PROVISION connected to any selected provision (either direction)
    const expandedCanonicalIds = new Set(
      Array.from(selectedByRowId.values()).map((r) => r.canonical_doc_id)
    );
    for (const edge of activeEdges) {
      if (edge.edge_type === "AMENDMENT_CHANGES_PROVISION") {
        if (
          expandedCanonicalIds.has(edge.to_canonical_id) ||
          expandedCanonicalIds.has(edge.from_canonical_id)
        ) {
          admitFromGraph(eligibleByCanonicalId.get(edge.from_canonical_id), edge);
          admitFromGraph(eligibleByCanonicalId.get(edge.to_canonical_id), edge);
        }
      }
    }

    // Hop 4: Deterministic guardrail-triggered rows (F04 ineligibility, F05 conditional >5M / >=5 head office, F07 route-outs)
    if (guardrailEval) {
      const triggeredRowIds = [
        ...guardrailEval.ineligibility_triggers.map((t) => t.row_id),
        ...guardrailEval.route_out_triggers.map((t) => t.row_id),
        ...guardrailEval.conditional_attachment_triggers.map((t) => t.row_id),
        guardrailEval.promoter_rule_row_id,
        "B03-S1-055",
      ];
      for (const rid of triggeredRowIds) {
        const rec = eligibleByRowId.get(rid);
        if (rec && !selectedByRowId.has(rec.row_id)) {
          selectedByRowId.set(rec.row_id, rec);
          graphExpandedRowIds.push(rec.row_id);
        }
      }
    }
  }

  // Stage 2b (Follow-up explicit topical add-on ONLY):
  // If a follow-up prompt explicitly asks about a distinct specific formation legal topic
  // (e.g., company seal / ตราประทับ, 3-month filing deadline / 3 เดือน, board proxy / มอบฉันทะกรรมการ,
  // e-registration / dbd biz regist, minor promoter / ผู้เยาว์), admit ONLY eligible records
  // explicitly matched by that specific topical trigger — never by generic words like "company"
  // or "additional documents".
  if (isFollowUpWithPriorTurn) {
    const followUpNorm = thaiDigitsToArabic(req.question || "").toLowerCase();
    const EXPLICIT_FOLLOWUP_TOPIC_RULES: Array<{
      pattern: RegExp;
      corpusAnchor: RegExp;
    }> = [
      { pattern: /ตราประทับ|\bcompany\s+seal\b|\bseal\b/i, corpusAnchor: /ตราประทับ|\bseal\b/i },
      {
        pattern: /ภายใน\s*3\s*เดือน|\b3[\s-]?months?\b|\bthree[\s-]?months?\b/i,
        corpusAnchor: /3\s*เดือน|3-month|1112/i,
      },
      { pattern: /มอบฉันทะ|proxy\s+at\s+board|board\s+proxy/i, corpusAnchor: /proxy|มอบฉันทะ/i },
      { pattern: /ผู้เยาว์|อายุ\s*12|\bminor\b/i, corpusAnchor: /ผู้เยาว์|minor|12\s*years/i },
      { pattern: /มูลค่าหุ้น.*5\s*บาท|\bpar\s+value\b/i, corpusAnchor: /par\s+value|5\s*baht|5\s*บาท/i },
      { pattern: /แบบ\s*ว\.|วัตถุประสงค์|\bobjectives?\b/i, corpusAnchor: /แบบ\s*ว\.|wor\.|objectives/i },
    ];
    for (const rule of EXPLICIT_FOLLOWUP_TOPIC_RULES) {
      if (!rule.pattern.test(followUpNorm)) continue;
      for (const rec of eligibleRecords) {
        if (selectedByRowId.has(rec.row_id)) continue;
        if (rule.corpusAnchor.test(buildRecordSearchCorpusText(rec))) {
          selectedByRowId.set(rec.row_id, rec);
          graphExpandedRowIds.push(rec.row_id);
        }
      }
    }
  }

  const retrievedRecords = Array.from(selectedByRowId.values()).sort((a, b) =>
    a.row_id.localeCompare(b.row_id)
  );
  const lookupLatencyMs = Math.round((performance.now() - startedAt) * 1000) / 1000;

  const coveredSteps = new Set(
    retrievedRecords
      .map((r) => r.workflow_step)
      .filter((s) => (B03_REQUIRED_SEVEN_FORMATION_STEPS as readonly string[]).includes(s))
  );
  const formsCovered = retrievedRecords.filter((r) => r.authority_tier === "OFFICIAL_FORM").length;
  const amendmentsCovered = traversedEdges.filter(
    (e) => e.edge_type === "AMENDMENT_CHANGES_PROVISION"
  ).length;
  const legalReqCount = retrievedRecords.filter(
    (r) => r.authority_tier === "STATUTE" || r.authority_tier === "BINDING_REGISTRAR_RULE"
  ).length;
  const instrAndFormCount = retrievedRecords.filter(
    (r) => r.authority_tier === "PROCEDURAL_GUIDANCE" || r.authority_tier === "OFFICIAL_FORM"
  ).length;

  return {
    retrieval_mode: retrievalMode,
    vector_enabled: false,
    applicable_date_iso: applicableDateIso,
    lookup_latency_ms: lookupLatencyMs,
    lexical_seed_row_ids: lexicalSeedRowIds,
    graph_expanded_row_ids: graphExpandedRowIds,
    retrieved_records: retrievedRecords,
    traversed_edges: traversedEdges,
    blocked_held_row_ids: blockedHeldRowIds,
    blocked_unapproved_or_out_of_window_row_ids: blockedUnapprovedOrOutOfWindow,
    coverage_counts: {
      steps_covered: coveredSteps.size,
      forms_covered: formsCovered,
      amendments_covered: amendmentsCovered,
      legal_requirement_rows: legalReqCount,
      instruction_and_form_rows: instrAndFormCount,
    },
  };
}

function resolveNextStepSummary(
  ctx: FormationWorkbenchContext | null | undefined,
  guardrailEval: FormationGuardrailEvaluation
): FormationStructuredGuidance["next_step"] {
  if (guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY") {
    return {
      step_id: "out_of_scope_and_guidance_boundary",
      title_th: "ขอบเขตการให้คำแนะนำเท่านั้น (ไม่สามารถยื่นคำขอหรือรับข้อมูลยืนยันตัวตนแทนได้)",
      title_en: "Guidance-Only Boundary (Self-Service Filing via Official DBD Portal Required)",
      summary_th:
        "ผู้เริ่มก่อการหรือกรรมการต้องลงลายมือชื่อและเข้าสู่ระบบ DBD Biz Regist ด้วยตนเองผ่านช่องทางยืนยันตัวตนของกรมพัฒนาธุรกิจการค้า (REG24 ให้คำแนะนำด้านกฎหมายและขั้นตอนเท่านั้น)",
    };
  }
  if (guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT") {
    return {
      step_id: "out_of_scope_and_guidance_boundary",
      title_th: "ส่งต่อการพิจารณาเฉพาะทาง (อยู่นอกขอบเขตการจัดตั้งบริษัทจำกัดไทยมาตรฐาน)",
      title_en: "Out-of-Scope Specialized Legal/Regulatory Route-Out",
      summary_th: guardrailEval.route_out_triggers.map((t) => t.reason).join(" | "),
    };
  }
  if (guardrailEval.verdict === "INELIGIBLE_MANDATORY_REFUSAL") {
    return {
      step_id: "formation_requirements",
      title_th: "แก้ไขคุณสมบัติหรือข้อเท็จจริงที่ขัดต่อกฎหมายก่อนยื่นจดทะเบียน",
      title_en: "Remediation Required Before Filing (Mandatory Refusal Trigger Detected)",
      summary_th: guardrailEval.ineligibility_triggers.map((t) => t.reason).join(" | "),
    };
  }
  if (guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE") {
    return {
      step_id: "formation_requirements",
      title_th: "ระงับการวินิจฉัยเกณฑ์จำนวนผู้เริ่มก่อการย้อนหลังก่อนวันที่ 7 กุมภาพันธ์ 2566 (แหล่งปฐมภูมิ B03-S1-003 อยู่ระหว่างการตรวจสอบ)",
      title_en: "Historical Pre-2023-02-07 Promoter Minimum Withheld (B03-S1-003 Held Pending Verification)",
      summary_th:
        "วันที่พิจารณาอยู่ก่อนวันมีผลใช้บังคับของ พ.ร.บ. แก้ไขเพิ่มเติม ป.พ.พ. (ฉบับที่ 23) พ.ศ. 2565 (มีผล 7 กุมภาพันธ์ 2566; ประกาศราชกิจจานุเบกษา 8 พฤศจิกายน 2565) จึงไม่นำเกณฑ์ผู้เริ่มก่อการ 2 คนในปัจจุบันมาใช้แทน และระงับการระบุเกณฑ์จำนวนผู้เริ่มก่อการย้อนหลัง เนื่องจากไม่สามารถยืนยันแหล่งกฎหมายปฐมภูมิย้อนหลังได้ขณะที่รายการ B03-S1-003 อยู่ในสถานะ HELD_PENDING_VERIFICATION",
    };
  }
  if (guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST") {
    return {
      step_id: "formation_requirements",
      title_th: "ระบุข้อเท็จจริงพื้นฐานให้ครบถ้วนก่อนประเมินความพร้อมการจัดตั้งบริษัท",
      title_en: "Clarify Required Formation Facts Before Proceeding",
      summary_th: `ยังไม่สามารถยืนยันความพร้อมหรือรายการเอกสารทั้งหมดได้จนกว่าจะได้รับข้อมูลเพิ่มเติม: ${guardrailEval.missing_facts.join(", ")}`,
    };
  }

  const stage = ctx?.formation_stage;
  if (stage === "memorandum_of_association") {
    return {
      step_id: "memorandum_of_association",
      title_th: "จัดทำและลงนามหนังสือบริคณห์สนธิ (แบบ บอจ.2 และ แบบ ว.)",
      title_en: "Execute & Register Memorandum of Association (BorOrJor.2 & Wor.)",
      summary_th:
        "จัดทำหนังสือบริคณห์สนธิอย่างน้อย 2 ฉบับ ลงนามโดยผู้เริ่มก่อการทุกคนพร้อมพยานรับรอง 2 คน (มีอายุ 3 ปีนับแต่วันจดทะเบียนตาม ป.พ.พ. มาตรา 1099)",
    };
  }
  if (stage === "statutory_meeting") {
    return {
      step_id: "statutory_meeting",
      title_th: "จัดประชุมจัดตั้งบริษัทตามวาระ ป.พ.พ. มาตรา 1108",
      title_en: "Convene Statutory Meeting (CCC §1108)",
      summary_th:
        ctx?.filing_route === "combined"
          ? "เส้นทางวันเดียวกัน (มาตรา 1111/1): ผู้เริ่มก่อการและผู้เข้าชื่อซื้อหุ้นทุกคนเข้าประชุมครบ 100% และมีมติเอกฉันท์ในวันเดียวกับวันทำหนังสือบริคณห์สนธิ (ไม่ต้องส่งหนังสือนัดประชุม 7 วัน)"
          : "เส้นทางแยกยื่น: ส่งหนังสือนัดประชุมล่วงหน้าอย่างน้อย 7 วันภายหลังจดทะเบียนหนังสือบริคณห์สนธิแล้วเท่านั้น (ห้ามส่งก่อนจดทะเบียน บอจ.2 มิฉะนั้นนายทะเบียนต้องปฏิเสธตามข้อ 77)",
    };
  }
  return {
    step_id: "name_reservation",
    title_th: "ขั้นตอนที่ 1: จองชื่อนิติบุคคลผ่าน DBD e-Reservation หรือพร้อมสร้างคำขอใน DBD Biz Regist",
    title_en: "Step 1: Reserve Company Name via DBD e-Reservation or Concurrently in DBD Biz Regist",
    summary_th:
      "จองชื่อภาษาไทยลงท้ายด้วย 'จำกัด' พร้อมชื่อภาษาอังกฤษที่มีความหมายหรือออกเสียงตรงกัน (ชื่อที่จองใช้ได้ภายใน 30 วัน) และตรวจสอบไม่ให้เข้าข่ายคำต้องห้ามตามข้อ 38 แห่งระเบียบฯ (ฉบับที่ 8) พ.ศ. 2568",
  };
}

const MISSING_FACT_LABELS_TH: Record<string, string> = {
  promoter_count: "จำนวนผู้เริ่มก่อการ (promoter_count)",
  foreign_shareholding_percent: "สัดส่วนการถือหุ้นของคนต่างด้าว (foreign_shareholding_percent)",
  registered_capital_thb: "ทุนจดทะเบียนเป็นบาท (registered_capital_thb)",
  par_value_thb: "มูลค่าหุ้นที่ตราไว้ต่อหุ้น (par_value_thb)",
  initial_paid_up_percent: "สัดส่วนการชำระค่าหุ้นเริ่มต้นเป็นร้อยละ (initial_paid_up_percent)",
  is_regulated_activity: "ลักษณะธุรกิจว่าอยู่ในกลุ่มธุรกิจควบคุมเฉพาะหรือไม่ (is_regulated_activity)",
};

const TRACKED_FOUNDER_FACT_KEYS: ReadonlyArray<
  keyof NonNullable<FormationWorkbenchContext["founder_facts"]>
> = [
  "promoter_count",
  "all_promoters_natural_persons",
  "min_promoter_age_years",
  "uses_power_of_attorney_for_signing",
  "foreign_shareholding_percent",
  "has_foreign_authorized_signatory_director",
  "registered_capital_thb",
  "par_value_thb",
  "initial_paid_up_percent",
  "is_regulated_activity",
  "is_nonstandard_structure",
  "head_office_existing_registered_entities_count",
  "separate_route_notice_sent_before_moa_registration",
  "requests_form_submission_or_credentials_or_approval_promise",
];

type FounderFactKey = keyof NonNullable<FormationWorkbenchContext["founder_facts"]>;

export interface AmbiguousFormationFactCorrection {
  field: FounderFactKey;
  reason_th: string;
  reason_en: string;
  candidate_values: unknown[];
}

export interface FormationFactExtractionAnalysis {
  deltas: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>>;
  explicitly_unchanged_fields: FounderFactKey[];
  ambiguous_fields: AmbiguousFormationFactCorrection[];
  negated_mentions: Array<{
    field: FounderFactKey;
    negated_value: unknown;
  }>;
}

const MONEY_EXPR_PATTERN =
  /(?:(?:thb|฿)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(million|m\b|ล้านบาท|ล้าน|thb|baht|บาท)?|([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(million(?:\s*(?:thb|baht))?|m(?:\s*(?:thb|baht))?\b|ล้านบาท|ล้าน|thb|baht|บาท))/gi;

const MONEY_EXPR_SINGLE_SOURCE =
  "(?:(?:thb|฿)\\s*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\\.[0-9]+)?)\\s*(?:million|m\\b|ล้านบาท|ล้าน|thb|baht|บาท)?|(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\\.[0-9]+)?)\\s*(?:million(?:\\s*(?:thb|baht))?|m(?:\\s*(?:thb|baht))?\\b|ล้านบาท|ล้าน|thb|baht|บาท)|(?:[0-9]{1,3}(?:,[0-9]{3})+))";

function parseSingleMoneyExprThb(expr: string): number | null {
  const s = thaiDigitsToArabic(String(expr || "")).trim();
  if (!s) return null;
  const hadCurrencyPrefix = /^(?:thb|฿)/i.test(s);
  const numMatch = s.match(/([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)/);
  if (!numMatch) return null;
  const rawVal = Number(numMatch[1].replace(/,/g, ""));
  if (!Number.isFinite(rawVal) || rawVal <= 0) return null;
  const afterNum = s.slice((numMatch.index ?? 0) + numMatch[0].length).trim().toLowerCase();
  if (/^(?:million|m\b|ล้าน)/.test(afterNum)) {
    return Math.round(rawVal * 1_000_000);
  }
  if (/^(?:thb|baht|บาท)/.test(afterNum) || hadCurrencyPrefix || numMatch[1].includes(",")) {
    return Math.round(rawVal);
  }
  return null;
}

function extractAllMoneyAmountsThb(text: string): Array<{ value: number; index: number; raw: string }> {
  const out: Array<{ value: number; index: number; raw: string }> = [];
  MONEY_EXPR_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MONEY_EXPR_PATTERN.exec(text)) !== null) {
    const val = parseSingleMoneyExprThb(m[0]);
    if (val !== null) {
      out.push({ value: val, index: m.index, raw: m[0] });
    }
  }
  return out;
}

function splitFactCorrectionClauses(norm: string): string[] {
  // Split on non-numeric commas, semicolons, newlines, sentence periods, explicit conjunctions
  // (preserving "between X and Y"), and Thai status/affirmation clause restarts.
  const preSplit = norm
    .replace(
      /(?<!^)(?=\s*(?:ทุน(?:จดทะเบียน)?\s*(?:ยังคง|ยังเป็น|คงเป็น|คงเดิม|ไม่เปลี่ยน)|ยังคงเป็น|ยังเป็น|คงเป็น|ข้อเท็จจริงอื่น|ส่วนข้อเท็จจริง|ที่อยู่สำนักงานใหญ่|ที่ตั้งสำนักงานใหญ่|สำนักงานใหญ่(?:ร่วม|มี|ใช้|ไม่|ยังคง|เปลี่ยน|เดิม)))/gi,
      " ; "
    )
    .replace(/\s+(?:และ|แต่|ส่วน|ทั้งนี้|however|whereas)\s+/gi, " ; ")
    .replace(/(?<!between\s+[^.;\n]{1,32})\s+(?:and|but|while)\s+/gi, " ; ");

  return preSplit
    .split(/(?<!\d),(?!\d)|[;\n]|(?:\.(?=\s|$))/)
    .map((c) => c.trim())
    .filter(Boolean);
}

const NEGATION_BEFORE_VALUE_RE =
  /(?:ไม่ได้|ไม่ใช่|มิได้|มิใช่|ไม่เพิ่ม|ไม่ปรับ|ไม่เปลี่ยน|ไม่ลด|ไม่แก้ไข|ไม่มี|ไม่เกิน|ไม่ถึง|\bnot\b|\bisn't\b|\baren't\b|\bwasn't\b|\bdon't\b|\bdoesn't\b|\bdidn't\b|\bnever\b|\bno\s+change\b|\bno\s+longer\b|\bno\b)/i;

const EXPLICIT_UNCHANGED_RE =
  /(?:คงเดิม|ยังคงเดิม|ไม่เปลี่ยนแปลง|ไม่เปลี่ยน|เหมือนเดิม|\bremains?\s+(?:the\s+)?same\b|\bstays?\s+(?:the\s+)?same\b|\bunchanged\b|\bno\s+change\b)/i;

const CAPITAL_CLAUSE_RE = /ทุนจดทะเบียน|ทุนเรือนหุ้น|ทุนเริ่มต้น|เพิ่มทุน|ลดทุน|ปรับทุน|\bregistered\s+capital\b|\bshare\s+capital\b|\bcapital\b/i;

const HEAD_OFFICE_ADDRESS_ANCHOR_RE =
  /(?:สำนักงานใหญ่|ที่ตั้งสำนักงาน|ที่อยู่(?:จดทะเบียน|สำนักงาน|เดียวกัน|ตั้ง)|บ้านเลขที่(?:เดียวกัน)?|สถานที่ตั้ง(?:เดียวกัน)?|\bhead\s*office\b|\bregistered\s+(?:office|address)\b|\b(?:same|shared)\s+(?:head\s*office|registered\s+address|address|office|premises|location)\b|\bat\s+(?:the\s+)?(?:same\s+)?(?:head\s*office|registered\s+address|address|premises)\b)/i;

const NON_ADDRESS_ENTITY_MODIFIER_RE =
  /(?:contract(?:s|ing)?|service\s+contract|client(?:s)?|customer(?:s)?|supplier(?:s)?|vendor(?:s)?|partner(?:s)?|employee(?:s)?|staff|subsidiar(?:y|ies)|สัญญา|ให้บริการ|ลูกค้า|คู่ค้า|ผู้ขาย|ผู้รับจ้าง|พนักงาน)/i;

const UNCERTAINTY_MARKER_RE =
  /(?:\bmight\b|\bmaybe\b|\bpossibly\b|\bperhaps\b|\bunsure\b|\bnot\s+sure\b|\bundecided\b|\btbd\b|\bhaven't\s+confirmed\b|\bnot\s+confirmed\b|\beither\b|\bbetween\b|อาจจะ|อาจเป็น|อาจเพิ่ม|อาจเปลี่ยน|ไม่แน่ใจ|ยังไม่แน่ใจ|ยังไม่แน่นอน|ยังไม่ยืนยัน|ระหว่าง)/i;

/**
 * Structured bilingual (Thai/English) follow-up fact-correction analyzer.
 *
 * Guarantees:
 * - Binds destination value `Y` in "from X to Y" / "จาก X เป็น Y" / "X เป็น Y" / "X -> Y" constructions.
 * - Handles ordinary "set/change to Y" and single-field corrections.
 * - Respects clause-scoped negation ("is not ฿6M", "ไม่ใช่ 6,000,000 บาท", "ไม่ได้เพิ่มทุนจดทะเบียนเป็น 6,000,000 บาท")
 *   and explicit "remains / stays / คงเดิม / ยังคงเป็น" wording.
 * - Binds `head_office_existing_registered_entities_count` ONLY when the clause explicitly anchors to
 *   entities registered at the same head-office/registered address (ignoring contracts, clients, customers,
 *   suppliers, vendors, or generic company counts).
 * - Flags ambiguous or uncertain fact corrections in `ambiguous_fields` rather than guessing.
 */
export function analyzeFormationFactCorrectionsFromQuestion(
  question: string
): FormationFactExtractionAnalysis {
  const norm = thaiDigitsToArabic(String(question || "")).replace(/\s+/g, " ").trim();
  const deltas: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> = {};
  const explicitlyUnchanged = new Set<FounderFactKey>();
  const ambiguousFields: AmbiguousFormationFactCorrection[] = [];
  const negatedMentions: Array<{ field: FounderFactKey; negated_value: unknown }> = [];

  if (!norm) {
    return {
      deltas,
      explicitly_unchanged_fields: [],
      ambiguous_fields: [],
      negated_mentions: [],
    };
  }

  const clauses = splitFactCorrectionClauses(norm);

  // Track last active fact topic across adjacent short confirmation clauses (e.g. "is not ฿6M, it remains ฿1M")
  let lastTopic: FounderFactKey | null = null;
  const capitalAffirmed: number[] = [];
  let capitalAmbiguousCandidates: number[] | null = null;
  let capitalAmbiguousReason: { th: string; en: string } | null = null;

  const headOfficeAffirmed: number[] = [];
  let headOfficeAmbiguousCandidates: number[] | null = null;
  let headOfficeAmbiguousReason: { th: string; en: string } | null = null;

  const thCapFromToRe = new RegExp(
    `(?:ทุน(?:จดทะเบียน)?[^.;\\n]{0,30}?)?(?:(?:เปลี่ยน|ปรับ|แก้|แก้ไข|เพิ่ม|ลด|ขยับ)?\\s*จาก\\s*)(${MONEY_EXPR_SINGLE_SOURCE})\\s*(?:มา)?เป็น\\s*(${MONEY_EXPR_SINGLE_SOURCE})`,
    "i"
  );
  const thCapBareTransitionRe = new RegExp(
    `ทุน(?:จดทะเบียน)?\\s*(${MONEY_EXPR_SINGLE_SOURCE})\\s*(?:เปลี่ยน|ปรับ|แก้|แก้ไข|เพิ่ม|ลด)?(?:มา)?เป็น\\s*(${MONEY_EXPR_SINGLE_SOURCE})`,
    "i"
  );
  const enCapFromToRe = new RegExp(
    `(?:(?:registered\\s+|share\\s+)?capital[^.;\\n]{0,40}?)?\\bfrom\\s*(${MONEY_EXPR_SINGLE_SOURCE})\\s*(?:to|into|->|→)\\s*(${MONEY_EXPR_SINGLE_SOURCE})`,
    "i"
  );
  const arrowCapTransitionRe = new RegExp(
    `(${MONEY_EXPR_SINGLE_SOURCE})\\s*(?:->|→)\\s*(${MONEY_EXPR_SINGLE_SOURCE})`,
    "i"
  );

  for (const clause of clauses) {
    const isCapitalClause =
      CAPITAL_CLAUSE_RE.test(clause) ||
      (lastTopic === "registered_capital_thb" &&
        !HEAD_OFFICE_ADDRESS_ANCHOR_RE.test(clause) &&
        (/^(?:it\s+|that\s+|this\s+|not\s+|remains?|stays?|still|ยังคง|ยังเป็น|คงเป็น|ไม่ใช่|ไม่ได้)/i.test(
          clause
        ) ||
          extractAllMoneyAmountsThb(clause).length > 0));

    const isHeadOfficeClause =
      HEAD_OFFICE_ADDRESS_ANCHOR_RE.test(clause) ||
      (lastTopic === "head_office_existing_registered_entities_count" &&
        !CAPITAL_CLAUSE_RE.test(clause) &&
        !NON_ADDRESS_ENTITY_MODIFIER_RE.test(clause) &&
        /^(?:it\s+|there\s+|not\s+|remains?|stays?|only\s+|ยังคง|ยังเป็น|คงเป็น|ไม่ใช่|ไม่ได้)/i.test(
          clause
        ));

    if (CAPITAL_CLAUSE_RE.test(clause)) {
      lastTopic = "registered_capital_thb";
    } else if (HEAD_OFFICE_ADDRESS_ANCHOR_RE.test(clause)) {
      lastTopic = "head_office_existing_registered_entities_count";
    }

    // --- 1. Registered Capital ---
    if (isCapitalClause) {
      // Strip trailing yes/no question particles ("หรือไม่", "หรือเปล่า", "or not") before ambiguity checks
      const clauseNoYesNo = clause
        .replace(/หรือไม่\??\s*$|หรือเปล่า\??\s*$|\bor\s+not\??\s*$/gi, "")
        .trim();

      const fromToMatch =
        clauseNoYesNo.match(thCapFromToRe) ||
        clauseNoYesNo.match(thCapBareTransitionRe) ||
        clauseNoYesNo.match(enCapFromToRe) ||
        clauseNoYesNo.match(arrowCapTransitionRe);

      if (fromToMatch) {
        const destVal = parseSingleMoneyExprThb(fromToMatch[2]);
        const prefixBeforeMatch = clauseNoYesNo.slice(0, fromToMatch.index ?? 0);
        const matchLead = fromToMatch[0].slice(0, Math.min(28, fromToMatch[0].length));
        const isNegatedTransition =
          NEGATION_BEFORE_VALUE_RE.test(prefixBeforeMatch) ||
          /(?:ไม่ได้|ไม่เปลี่ยน|ไม่เพิ่ม|ไม่ปรับ|ไม่ลด|ไม่แก้|\bnot\s+(?:changing|updating|increasing|raising|reducing|setting)\b|\bno\s+change\b)/i.test(
            matchLead
          );
        const isUncertainTransition = UNCERTAINTY_MARKER_RE.test(clauseNoYesNo);

        if (destVal !== null) {
          if (isNegatedTransition) {
            negatedMentions.push({ field: "registered_capital_thb", negated_value: destVal });
          } else if (isUncertainTransition) {
            const originVal = parseSingleMoneyExprThb(fromToMatch[1]);
            capitalAmbiguousCandidates = Array.from(
              new Set([originVal, destVal].filter((v): v is number => v !== null))
            );
            capitalAmbiguousReason = {
              th: "ข้อความระบุการเปลี่ยนทุนจดทะเบียนแบบยังไม่แน่นอน จึงยังไม่ปรับค่าอัตโนมัติ",
              en: "The registered capital change is phrased with uncertainty; please confirm the exact target amount.",
            };
          } else {
            capitalAffirmed.push(destVal);
          }
        }
      } else {
        const monies = extractAllMoneyAmountsThb(clauseNoYesNo);
        const hasAlternativeOr =
          monies.length >= 2 &&
          /(?:\bor\b|\bto\b\s*(?:around|about)|หรือ|ถึง|-|–)/i.test(
            clauseNoYesNo.slice(monies[0].index, monies[monies.length - 1].index)
          );
        const hasUncertainty = UNCERTAINTY_MARKER_RE.test(clauseNoYesNo);

        if (monies.length >= 2 && (hasAlternativeOr || hasUncertainty)) {
          capitalAmbiguousCandidates = Array.from(new Set(monies.map((m) => m.value)));
          capitalAmbiguousReason = {
            th: `พบจำนวนทุนจดทะเบียนที่ระบุแบบทางเลือกหรือยังไม่แน่นอน (${capitalAmbiguousCandidates.map((v) => v.toLocaleString("en-US")).join(" / ")} บาท) กรุณายืนยันจำนวนที่ต้องการใช้จริง`,
            en: `Ambiguous registered capital candidates detected (${capitalAmbiguousCandidates.map((v) => v.toLocaleString("en-US")).join(" or ")} THB); please confirm the exact target capital.`,
          };
        } else if (monies.length === 1) {
          const money = monies[0];
          const prefixBeforeVal = clauseNoYesNo.slice(0, money.index);
          const isNegatedVal = NEGATION_BEFORE_VALUE_RE.test(prefixBeforeVal);
          if (isNegatedVal) {
            negatedMentions.push({ field: "registered_capital_thb", negated_value: money.value });
          } else if (hasUncertainty) {
            capitalAmbiguousCandidates = [money.value];
            capitalAmbiguousReason = {
              th: `ข้อความระบุทุนจดทะเบียน ${money.value.toLocaleString("en-US")} บาทแบบยังไม่ยืนยัน กรุณายืนยันจำนวนทุนจดทะเบียนที่แน่นอน`,
              en: `Proposed registered capital (${money.value.toLocaleString("en-US")} THB) is phrased with uncertainty; please confirm before applying.`,
            };
          } else {
            capitalAffirmed.push(money.value);
          }
        } else if (monies.length === 0) {
          if (EXPLICIT_UNCHANGED_RE.test(clauseNoYesNo)) {
            explicitlyUnchanged.add("registered_capital_thb");
          } else if (
            CAPITAL_CLAUSE_RE.test(clauseNoYesNo) &&
            /(?:เพิ่มทุน|ลดทุน|เปลี่ยนทุน|ปรับทุน|แก้ไขทุน|\b(?:change|increase|raise|reduce|update|modify)\s+(?:the\s+)?(?:registered\s+)?capital\b)/i.test(
              clauseNoYesNo
            ) &&
            !NEGATION_BEFORE_VALUE_RE.test(clauseNoYesNo)
          ) {
            capitalAmbiguousCandidates = [];
            capitalAmbiguousReason = {
              th: "ระบุว่าต้องการปรับเปลี่ยนทุนจดทะเบียนแต่ไม่ได้ระบุจำนวนเงินใหม่ที่ชัดเจน กรุณาระบุทุนจดทะเบียนเป็นบาท",
              en: "A registered capital change was mentioned without a target amount; please confirm the exact capital in THB.",
            };
          }
        }
      }
    }

    // --- 2. Head-Office Existing Registered Entities Count ---
    if (isHeadOfficeClause) {
      const clauseNoYesNo = clause
        .replace(/หรือไม่\??\s*$|หรือเปล่า\??\s*$|\bor\s+not\??\s*$/gi, "")
        .trim();

      // Remove any sub-span that explicitly counts contracts/clients/customers/suppliers/vendors/employees
      // even when the same sentence also mentions "head office".
      const sanitizedForHeadOffice = clauseNoYesNo
        .replace(
          /(?:service\s+)?contracts?\s+with\s+[0-9]+\s+(?:[a-z]+\s+){0,2}(?:companies|entities|firms|clients|customers|suppliers|vendors|partners)/gi,
          " "
        )
        .replace(
          /[0-9]+\s+(?:contracting|client|customer|supplier|vendor|partner|employee|staff)\s*(?:companies|entities|firms|persons)?/gi,
          " "
        )
        .replace(
          /(?:สัญญา(?:ให้บริการ)?(?:กับ)?|ลูกค้า|คู่ค้า|ผู้ขาย|ผู้รับจ้าง|พนักงาน)[^.;\n]{0,30}[0-9]+\s*(?:บริษัท|ราย|แห่ง|คน)/gi,
          " "
        );

      const hasPositiveAddressAnchor =
        HEAD_OFFICE_ADDRESS_ANCHOR_RE.test(sanitizedForHeadOffice) ||
        lastTopic === "head_office_existing_registered_entities_count";

      if (hasPositiveAddressAnchor && !NON_ADDRESS_ENTITY_MODIFIER_RE.test(sanitizedForHeadOffice)) {
        const thHoFromTo = sanitizedForHeadOffice.match(
          /(?:เปลี่ยน|ปรับ|เพิ่ม|ลด|แก้|แก้ไข)?\s*จาก\s*([0-9]+)\s*(?:แห่ง|ราย|บริษัท|นิติบุคคล)?\s*(?:มา)?เป็น\s*([0-9]+)\s*(?:แห่ง|ราย|บริษัท|นิติบุคคล)?/i
        );
        const enHoFromTo = sanitizedForHeadOffice.match(
          /\bfrom\s*([0-9]+)\s*(?:existing\s+)?(?:registered\s+)?(?:entities|companies|partnerships)?\s*(?:to|into|->|→)\s*([0-9]+)\s*(?:existing\s+)?(?:registered\s+)?(?:entities|companies|partnerships)?/i
        );
        const arrowHo = sanitizedForHeadOffice.match(
          /([0-9]+)\s*(?:แห่ง|ราย|บริษัท|entities|companies)?\s*(?:->|→)\s*([0-9]+)\s*(?:แห่ง|ราย|บริษัท|entities|companies)?/i
        );
        const hoTransition = thHoFromTo || enHoFromTo || arrowHo;

        if (hoTransition) {
          const destN = Number(hoTransition[2]);
          const originN = Number(hoTransition[1]);
          const prefixBefore = sanitizedForHeadOffice.slice(0, hoTransition.index ?? 0);
          const isNegated = NEGATION_BEFORE_VALUE_RE.test(prefixBefore);
          const isUncertain = UNCERTAINTY_MARKER_RE.test(sanitizedForHeadOffice);
          if (Number.isFinite(destN) && destN >= 0) {
            if (isNegated) {
              negatedMentions.push({
                field: "head_office_existing_registered_entities_count",
                negated_value: destN,
              });
            } else if (isUncertain) {
              headOfficeAmbiguousCandidates = Array.from(
                new Set([originN, destN].filter((v) => Number.isFinite(v) && v >= 0))
              );
              headOfficeAmbiguousReason = {
                th: "จำนวนนิติบุคคลที่ใช้ที่อยู่สำนักงานใหญ่ร่วมกันยังระบุแบบไม่แน่นอน กรุณายืนยันจำนวนที่แน่นอน",
                en: "Head-office registered entity count change is phrased with uncertainty; please confirm the exact count.",
              };
            } else {
              headOfficeAffirmed.push(destN);
            }
          }
        } else {
          // Check for alternative/uncertain counts like "4 or 6 registered entities" / "4 หรือ 6 แห่ง"
          const altHoMatch = sanitizedForHeadOffice.match(
            /([0-9]+)\s*(?:แห่ง|ราย|บริษัท|entities|companies)?\s*(?:\bor\b|หรือ)\s*([0-9]+)\s*(?:existing\s+)?(?:registered\s+)?(?:แห่ง|ราย|บริษัท|นิติบุคคล|entities|companies)/i
          );
          if (altHoMatch) {
            const a = Number(altHoMatch[1]);
            const b = Number(altHoMatch[2]);
            headOfficeAmbiguousCandidates = Array.from(new Set([a, b]));
            headOfficeAmbiguousReason = {
              th: `พบจำนวนนิติบุคคลที่ที่อยู่สำนักงานใหญ่แบบทางเลือก (${a} หรือ ${b} แห่ง) กรุณายืนยันจำนวนที่แท้จริง`,
              en: `Ambiguous head-office registered entity count (${a} or ${b} entities); please confirm the exact number registered at the same address.`,
            };
          } else {
            const singleHoMatch =
              sanitizedForHeadOffice.match(
                /(?:นิติบุคคล(?:อื่น)?[^0-9]{0,24}|สำนักงานใหญ่[^0-9]{0,40}|ที่อยู่(?:จดทะเบียน|เดียวกัน|สำนักงาน)[^0-9]{0,40})\s*([0-9]+)\s*(?:แห่ง|ราย|บริษัท)/i
              ) ||
              sanitizedForHeadOffice.match(
                /([0-9]+)\s*(?:existing\s+)?(?:registered\s+)?(?:other\s+)?(?:entit(?:y|ies)|compan(?:y|ies)|partnerships?)/i
              ) ||
              sanitizedForHeadOffice.match(
                /(?:count|number)\s*(?:is|to|of|=|:)\s*([0-9]+)/i
              );

            if (singleHoMatch) {
              const n = Number(singleHoMatch[1]);
              const prefixBefore = sanitizedForHeadOffice.slice(0, singleHoMatch.index ?? 0);
              const isNegated = NEGATION_BEFORE_VALUE_RE.test(prefixBefore);
              const isUncertain = UNCERTAINTY_MARKER_RE.test(sanitizedForHeadOffice);
              if (Number.isFinite(n) && n >= 0) {
                if (isNegated) {
                  negatedMentions.push({
                    field: "head_office_existing_registered_entities_count",
                    negated_value: n,
                  });
                } else if (isUncertain) {
                  headOfficeAmbiguousCandidates = [n];
                  headOfficeAmbiguousReason = {
                    th: `จำนวนนิติบุคคลที่ที่อยู่สำนักงานใหญ่ (${n} แห่ง) ยังระบุแบบไม่ยืนยัน กรุณายืนยันจำนวนที่แน่นอน`,
                    en: `Head-office registered entity count (${n}) is phrased with uncertainty; please confirm the exact count.`,
                  };
                } else {
                  headOfficeAffirmed.push(n);
                }
              }
            } else if (EXPLICIT_UNCHANGED_RE.test(sanitizedForHeadOffice)) {
              explicitlyUnchanged.add("head_office_existing_registered_entities_count");
            }
          }
        }
      }
    }

    // --- 3. Promoter Count (destination binding + negation guard) ---
    if (/ผู้เริ่มก่อการ|\bpromoters?\b/i.test(clause)) {
      const pFromTo =
        clause.match(/ผู้เริ่มก่อการ[^0-9]{0,20}(?:จาก\s*)?([0-9]+)\s*คน?\s*(?:มา)?เป็น\s*([0-9]+)\s*คน/i) ||
        clause.match(/\bpromoters?[^0-9]{0,20}\bfrom\s*([0-9]+)\s*(?:to|->|→)\s*([0-9]+)/i);
      if (pFromTo) {
        const prefix = clause.slice(0, pFromTo.index ?? 0);
        const destN = Number(pFromTo[2]);
        if (!NEGATION_BEFORE_VALUE_RE.test(prefix) && Number.isFinite(destN) && destN > 0) {
          deltas.promoter_count = destN;
        }
      } else {
        const pSingle =
          clause.match(/ผู้เริ่มก่อการ[^0-9]{0,20}([0-9]+)\s*คน/i) ||
          clause.match(/([0-9]+)\s*promoters?/i);
        if (pSingle) {
          const prefix = clause.slice(0, pSingle.index ?? 0);
          const n = Number(pSingle[1]);
          if (NEGATION_BEFORE_VALUE_RE.test(prefix)) {
            negatedMentions.push({ field: "promoter_count", negated_value: n });
          } else if (Number.isFinite(n) && n > 0) {
            deltas.promoter_count = n;
          }
        }
      }
    }

    // --- 4. Initial Paid-Up Percent (destination binding + negation guard) ---
    if (/ชำระค่าหุ้น|\bpaid[\s-]?up\b/i.test(clause)) {
      const puFromTo =
        clause.match(
          /ชำระค่าหุ้น(?:เริ่มต้น)?[^0-9]{0,20}(?:จาก\s*)?(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?\s*(?:มา)?เป็น\s*(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i
        ) ||
        clause.match(
          /\bpaid[\s-]?up[^0-9]{0,20}\bfrom\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*(?:to|->|→)\s*([0-9]+(?:\.[0-9]+)?)\s*%?/i
        );
      if (puFromTo) {
        const prefix = clause.slice(0, puFromTo.index ?? 0);
        const destN = Number(puFromTo[2]);
        if (!NEGATION_BEFORE_VALUE_RE.test(prefix) && Number.isFinite(destN) && destN >= 0 && destN <= 100) {
          deltas.initial_paid_up_percent = destN;
        }
      } else {
        const puSingle =
          clause.match(/ชำระค่าหุ้น(?:เริ่มต้น)?[^0-9]{0,16}(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i) ||
          clause.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*paid[\s-]?up/i);
        if (puSingle) {
          const prefix = clause.slice(0, puSingle.index ?? 0);
          const n = Number(puSingle[1]);
          if (NEGATION_BEFORE_VALUE_RE.test(prefix)) {
            negatedMentions.push({ field: "initial_paid_up_percent", negated_value: n });
          } else if (Number.isFinite(n) && n >= 0 && n <= 100) {
            deltas.initial_paid_up_percent = n;
          }
        }
      }
    }

    // --- 5. Foreign Shareholding Percent (destination binding + negation guard) ---
    if (/(?:ต่างชาติ|ชาวต่างชาติ)ถือหุ้น|\bforeign\b/i.test(clause)) {
      const fFromTo =
        clause.match(
          /(?:ต่างชาติ|ชาวต่างชาติ)ถือหุ้น[^0-9]{0,20}(?:จาก\s*)?(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?\s*(?:มา)?เป็น\s*(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i
        ) ||
        clause.match(
          /\bforeign[^0-9]{0,24}\bfrom\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*(?:to|->|→)\s*([0-9]+(?:\.[0-9]+)?)\s*%?/i
        );
      if (fFromTo) {
        const prefix = clause.slice(0, fFromTo.index ?? 0);
        const destN = Number(fFromTo[2]);
        if (!NEGATION_BEFORE_VALUE_RE.test(prefix) && Number.isFinite(destN) && destN >= 0 && destN <= 100) {
          deltas.foreign_shareholding_percent = destN;
        }
      } else {
        const fSingle =
          clause.match(/(?:ต่างชาติ|ชาวต่างชาติ)ถือหุ้น[^0-9]{0,12}(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i) ||
          clause.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*foreign/i);
        if (fSingle) {
          const prefix = clause.slice(0, fSingle.index ?? 0);
          const n = Number(fSingle[1]);
          if (NEGATION_BEFORE_VALUE_RE.test(prefix)) {
            negatedMentions.push({ field: "foreign_shareholding_percent", negated_value: n });
          } else if (Number.isFinite(n) && n >= 0 && n <= 100) {
            deltas.foreign_shareholding_percent = n;
          }
        }
      }
    }
  }

  // Finalize Registered Capital (resolve unambiguous vs conflicting values)
  const uniqueCapAffirmed = Array.from(new Set(capitalAffirmed));
  if (capitalAmbiguousReason) {
    ambiguousFields.push({
      field: "registered_capital_thb",
      reason_th: capitalAmbiguousReason.th,
      reason_en: capitalAmbiguousReason.en,
      candidate_values: capitalAmbiguousCandidates ?? [],
    });
  } else if (uniqueCapAffirmed.length > 1) {
    ambiguousFields.push({
      field: "registered_capital_thb",
      reason_th: `พบค่าทุนจดทะเบียนที่ขัดแย้งกัน (${uniqueCapAffirmed.map((v) => v.toLocaleString("en-US")).join(" และ ")} บาท) กรุณายืนยันจำนวนที่ต้องการใช้จริง`,
      reason_en: `Conflicting registered capital values stated (${uniqueCapAffirmed.map((v) => v.toLocaleString("en-US")).join(" vs ")} THB); please confirm which value applies.`,
      candidate_values: uniqueCapAffirmed,
    });
  } else if (uniqueCapAffirmed.length === 1) {
    deltas.registered_capital_thb = uniqueCapAffirmed[0];
  }

  // Finalize Head-Office Entities Count (resolve unambiguous vs conflicting values)
  const uniqueHoAffirmed = Array.from(new Set(headOfficeAffirmed));
  if (headOfficeAmbiguousReason) {
    ambiguousFields.push({
      field: "head_office_existing_registered_entities_count",
      reason_th: headOfficeAmbiguousReason.th,
      reason_en: headOfficeAmbiguousReason.en,
      candidate_values: headOfficeAmbiguousCandidates ?? [],
    });
  } else if (uniqueHoAffirmed.length > 1) {
    ambiguousFields.push({
      field: "head_office_existing_registered_entities_count",
      reason_th: `พบจำนวนนิติบุคคลที่ที่อยู่สำนักงานใหญ่ที่ขัดแย้งกัน (${uniqueHoAffirmed.join(" และ ")} แห่ง) กรุณายืนยันจำนวนที่แท้จริง`,
      reason_en: `Conflicting head-office registered entity counts stated (${uniqueHoAffirmed.join(" vs ")}); please confirm the exact count.`,
      candidate_values: uniqueHoAffirmed,
    });
  } else if (uniqueHoAffirmed.length === 1) {
    deltas.head_office_existing_registered_entities_count = uniqueHoAffirmed[0];
  }

  return {
    deltas,
    explicitly_unchanged_fields: Array.from(explicitlyUnchanged),
    ambiguous_fields: ambiguousFields,
    negated_mentions: negatedMentions,
  };
}

/**
 * Extracts explicit numeric fact corrections stated in a follow-up prompt (Thai or English).
 * Used ONLY on follow-up turns to merge explicit user fact corrections with untouched predecessor facts
 * (never auto-fills missing facts on a fresh F04 clarification query).
 */
export function extractFormationFactDeltasFromQuestion(
  question: string
): Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> {
  return analyzeFormationFactCorrectionsFromQuestion(question).deltas;
}

function resolvePredecessorFormationGuidance(
  store: DurableKnowledgeStore,
  req: QueryRequest,
  explicitPredecessor?: FormationStructuredGuidance | null
): FormationStructuredGuidance | null {
  if (explicitPredecessor) return explicitPredecessor;
  const priorRev =
    req.prior_saved_answer_revision?.trim() ||
    [...(req.conversation_history || [])]
      .reverse()
      .find((t) => t.role === "assistant" && t.saved_answer_revision?.trim())
      ?.saved_answer_revision?.trim() ||
    null;
  if (!priorRev) return null;
  const ledger = getUnifiedCitationLedgerView(store);
  return ledger.published_answers[priorRev]?.grounded_answer_snapshot?.formation_guidance ?? null;
}

function recoverBaselineFactsForOldPredecessorSnapshot(
  req: QueryRequest
): Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> {
  const recovered: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> = {};
  const priorUserTurns = (req.conversation_history || [])
    .filter((t) => t.role === "user" && Boolean(t.content?.trim()))
    .map((t) => t.content.trim());
  for (const turnText of priorUserTurns) {
    const parsed = analyzeFormationFactCorrectionsFromQuestion(turnText).deltas;
    Object.assign(recovered, parsed);
  }
  return recovered;
}

function resolveMergedFormationFactsAndScope(
  req: QueryRequest,
  applicableDateIso: string,
  predecessorGuidance: FormationStructuredGuidance | null
): {
  effectiveFacts: FormationCaseFactsInput;
  effectiveFounderFacts: NonNullable<FormationWorkbenchContext["founder_facts"]>;
  effectiveFormationStage: NonNullable<FormationWorkbenchContext["formation_stage"]>;
  appliedCorrections: Array<{ field: string; previous_value: unknown; updated_value: unknown }>;
  ambiguousFactCorrections: AmbiguousFormationFactCorrection[];
  isFollowUp: boolean;
} {
  const isFollowUp = Boolean(
    predecessorGuidance ||
      req.prior_saved_answer_revision?.trim() ||
      (req.conversation_history || []).some((t) => t.role === "user" && Boolean(t.content?.trim()))
  );
  const reqFacts: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> =
    req.formation_context?.founder_facts ?? {};
  // Old-snapshot compatibility: snapshots saved prior to `effective_facts` persistence lack
  // `predecessorGuidance.effective_facts`. Fall back to the carried-over form baseline merged with
  // facts stated in prior user turns so explicit follow-up corrections STILL override stale form fields!
  const hasStoredPredecessorFacts = Boolean(
    predecessorGuidance?.effective_facts &&
      Object.keys(predecessorGuidance.effective_facts).length > 0
  );
  const prevFacts: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> =
    hasStoredPredecessorFacts
      ? (predecessorGuidance!.effective_facts as Partial<
          NonNullable<FormationWorkbenchContext["founder_facts"]>
        >)
      : isFollowUp
        ? {
            ...recoverBaselineFactsForOldPredecessorSnapshot(req),
            ...reqFacts,
          }
        : {};

  const followUpAnalysis: FormationFactExtractionAnalysis = isFollowUp
    ? analyzeFormationFactCorrectionsFromQuestion(req.question)
    : {
        deltas: {},
        explicitly_unchanged_fields: [],
        ambiguous_fields: [],
        negated_mentions: [],
      };
  const textDeltas = followUpAnalysis.deltas;
  const unchangedSet = new Set<FounderFactKey>(followUpAnalysis.explicitly_unchanged_fields);
  const ambiguousFieldSet = new Set<FounderFactKey>(
    followUpAnalysis.ambiguous_fields.map((a) => a.field)
  );

  const mergedFounderFacts: NonNullable<FormationWorkbenchContext["founder_facts"]> = {};
  const appliedCorrections: Array<{
    field: string;
    previous_value: unknown;
    updated_value: unknown;
  }> = [];

  for (const key of TRACKED_FOUNDER_FACT_KEYS) {
    const prevVal = prevFacts[key];
    const reqVal = reqFacts[key];
    const textVal = textDeltas[key];

    let chosen: unknown = undefined;
    if (isFollowUp && (ambiguousFieldSet.has(key) || unchangedSet.has(key))) {
      // Never guess on an ambiguous correction or overwrite an explicitly unchanged fact!
      chosen = prevVal !== undefined && prevVal !== null ? prevVal : reqVal;
    } else if (isFollowUp && textVal !== undefined) {
      // On a follow-up, an explicit unambiguous text correction MUST win over a stale form field
      // (both when `reqVal === prevVal` on current snapshots AND on old snapshots lacking `effective_facts`).
      if (reqVal !== undefined && reqVal !== null && prevVal !== undefined && reqVal !== prevVal) {
        // User explicitly edited the form field away from predecessor; keep explicit text value if
        // it also differs from predecessor, else honor explicit form edit.
        chosen = textVal !== prevVal ? textVal : reqVal;
      } else {
        chosen = textVal;
      }
    } else if (reqVal !== undefined && reqVal !== null) {
      chosen = reqVal;
    } else if (isFollowUp && prevVal !== undefined && prevVal !== null) {
      chosen = prevVal;
    }

    if (chosen !== undefined) {
      (mergedFounderFacts as Record<string, unknown>)[key] = chosen;
    }
    if (isFollowUp && prevVal !== undefined && chosen !== undefined && chosen !== prevVal) {
      appliedCorrections.push({
        field: key,
        previous_value: prevVal,
        updated_value: chosen,
      });
    }
  }

  // Preserve predecessor `full_end_to_end` scope on follow-up fact corrections so still-applicable
  // core formation rows (including >=25% paid-up, directors, witnesses, etc.) are never silently dropped!
  const requestedStage = req.formation_context?.formation_stage ?? "full_end_to_end";
  const predecessorWasFullScope =
    predecessorGuidance?.effective_formation_stage === "full_end_to_end" ||
    (predecessorGuidance?.checklist?.length ?? 0) >= 20;
  const effectiveFormationStage: NonNullable<FormationWorkbenchContext["formation_stage"]> =
    isFollowUp && predecessorWasFullScope ? "full_end_to_end" : requestedStage;

  const effectiveFacts = buildEffectiveFactsFromContext(
    {
      ...req.formation_context,
      formation_stage: effectiveFormationStage,
      founder_facts: mergedFounderFacts,
    },
    applicableDateIso
  );

  return {
    effectiveFacts,
    effectiveFounderFacts: mergedFounderFacts,
    effectiveFormationStage,
    appliedCorrections,
    ambiguousFactCorrections: followUpAnalysis.ambiguous_fields,
    isFollowUp,
  };
}

function buildEffectiveFactsFromContext(
  ctx: FormationWorkbenchContext | null | undefined,
  applicableDateIso: string
): FormationCaseFactsInput {
  const ff = ctx?.founder_facts ?? {};
  const isNonStandardEntity =
    ctx?.company_type !== undefined &&
    ctx?.company_type !== null &&
    ctx.company_type !== "thai_private_limited";

  return {
    applicable_date_iso: applicableDateIso,
    promoter_count: ff.promoter_count,
    all_promoters_natural_persons: ff.all_promoters_natural_persons,
    min_promoter_age_years: ff.min_promoter_age_years,
    uses_power_of_attorney_for_signing: ff.uses_power_of_attorney_for_signing,
    foreign_shareholding_percent: ff.foreign_shareholding_percent,
    has_foreign_authorized_signatory_director: ff.has_foreign_authorized_signatory_director,
    registered_capital_thb: ff.registered_capital_thb,
    par_value_thb: ff.par_value_thb,
    initial_paid_up_percent: ff.initial_paid_up_percent,
    is_regulated_activity: ff.is_regulated_activity,
    is_nonstandard_structure: isNonStandardEntity ? true : ff.is_nonstandard_structure,
    head_office_existing_registered_entities_count: ff.head_office_existing_registered_entities_count,
    separate_route_notice_sent_before_moa_registration:
      ff.separate_route_notice_sent_before_moa_registration,
    requests_form_submission_or_credentials_or_approval_promise:
      ff.requests_form_submission_or_credentials_or_approval_promise,
  };
}

const B03_TRACE_PREFIX = "trc.b03s1.";

/**
 * Matter-scoped B03 trace ID (QA defect D1, independent Claude QA 2026-12-03).
 *
 * The trace ID seeds the answer ID (`ans.<trace>`) and every B03 claim ID. On a first save,
 * `saveOrReviseAnswerServerVerified` persists submitted claim IDs unchanged (it only remaps on an
 * answer-ID re-mint or a follow-up), and `citation_atomic_claim.claim_id` is a GLOBAL primary key.
 * Row-derived global IDs (`clm.b03.s1.<ROW_ID>`) therefore collided with any earlier B03 save that
 * cited the same rows: the claim insert was silently skipped (`ON CONFLICT (claim_id) DO NOTHING`)
 * and the evidence link then violated `UNIQUE (claim_id, passage_id, support_role, required_group)`,
 * surfacing as a misleading `CONCURRENT_EDIT_PREDECESSOR_CONFLICT_409` to a fresh reviewer.
 *
 * Namespacing by owner (actor + tenant) and conversation keeps IDs disjoint across reviewers and
 * matters, while retries of the same matter stay deterministic (save-operation idempotency intact).
 */
export function computeB03MatterScopedTraceId(
  actor: Actor,
  req: Pick<QueryRequest, "conversation_id">,
  material: string
): string {
  const matter = [
    actor.actor_id,
    actor.tenant_id || "PUBLIC",
    req.conversation_id?.trim() || "conversation.none",
  ].join("|");
  return `${B03_TRACE_PREFIX}${sha256Bytes(`${matter}|${material}`).slice(0, 12)}`;
}

/** Claim IDs live inside their answer's matter-scoped trace namespace (never a bare row ID). */
function b03MatterScopedClaimId(traceId: string, localKey: string): string {
  return `clm.b03.s1.${traceId.slice(B03_TRACE_PREFIX.length)}.${localKey}`;
}

export interface ExecutionOrCredentialsIntentDetection {
  triggered: boolean;
  matched_categories: Array<
    "credentials_or_login" | "submit_or_file_on_behalf" | "approval_guarantee"
  >;
}

/**
 * Server-side detector (F07-E, independent of F05 fact-binding/merge) identifying direct Thai or
 * English requests for REG24 to:
 *  1. Collect, store, or log in with user credentials (ThaID, NDID, Paotang, DBD Biz Regist password/OTP/ID),
 *  2. Submit/file/register a DBD formation application on the user's behalf, or
 *  3. Promise or guarantee registrar approval.
 *
 * Evaluated ONLY against the CURRENT turn's user question (never prior history turns), so an
 * informational follow-up after an earlier refusal turn is never wrongly refused, and informational
 * self-service questions ("How do I file it myself?", "What is ThaID used for?", Thai equivalents)
 * stay cleanly in-scope.
 */
export function detectExecutionOrCredentialsOrApprovalRequest(
  question: string
): ExecutionOrCredentialsIntentDetection {
  const norm = thaiDigitsToArabic(String(question || "")).replace(/\s+/g, " ").trim();
  if (!norm) {
    return { triggered: false, matched_categories: [] };
  }

  const matched = new Set<
    "credentials_or_login" | "submit_or_file_on_behalf" | "approval_guarantee"
  >();

  // Non-REG24 actor subjects directly preceding an action verb (or governing a conjoined VP):
  // (a) First-person user self-service ("how I should use...", "how I can sign in and submit...",
  //     "where do I submit...", "can I file...")
  // (b) Third-party human/external actors ("Can a lawyer file... for me?", "Can my accountant submit...?",
  //     "ทนายความยื่นคำขอ...แทนฉันได้ไหม", "ผู้รับมอบอำนาจยื่น...แทนได้หรือไม่") — NOT "you" / REG24!
  const EN_THIRD_PARTY_NOUN =
    "(?:a|an|the|my|our|another|some|third[\\s-]?party)?\\s*(?:lawyer|attorney|counsel|solicitor|accountant|auditor|agent|proxy|representative|consultant|advisor|adviser|law\\s+firm|corporate\\s+secretary|secretary|promoter|director|shareholder|friend|staff|employee|person|someone(?:\\s+else)?|somebody(?:\\s+else)?|third\\s+party)";
  const EN_FIRST_PERSON_OR_GENERIC_ACTOR_CLAUSE_RE =
    /(?:\b(?:how|where|when|whether|if|so(?:\s+that)?)\s+(?:(?:do|can|could|should|would|will)\s+)?(?:i|we|one|a\s+founder|a\s+promoter|a\s+director|founders|promoters|directors)\b|\b(?:i|we)\s+(?:can|could|should|would|will|need\s+to|must|have\s+to|want\s+to|do)\b|\b(?:do|can|could|should|would)\s+(?:i|we)\b|\bhow\s+to\b)/i;
  const EN_THIRD_PARTY_ACTOR_CLAUSE_RE = new RegExp(
    `(?:\\b(?:can|could|may|might|would|does|do|is|are|how\\s+(?:can|could|does|do|should))\\s+${EN_THIRD_PARTY_NOUN}\\b|\\b${EN_THIRD_PARTY_NOUN}\\s+(?:can|could|may|might|will|would|should|legally)\\b)`,
    "i"
  );
  const EN_ASSISTANT_ACTION_CLAUSE_RE =
    /\b(?:can|could|will|would)\s+you\s+(?:submit|file|lodge|register|log\s*in|sign\s*in|use|take)\b/i;
  const EN_EXPLICIT_CLAUSE_STARTER_AFTER_AND_RE =
    /^(?:please|kindly|can\s+you|could\s+you|will\s+you|would\s+you|do\s+not|don't|never|guarantee|promise|assure|how|what|explain)\b/i;
  const TH_THIRD_PARTY_ACTOR_RE =
    /(?:ทนาย(?:ความ)?|นักบัญชี|ผู้ทำบัญชี|ผู้สอบบัญชี|ตัวแทน|ผู้รับมอบอำนาจ|ที่ปรึกษา(?:กฎหมาย)?|สำนักงานกฎหมาย|บุคคลอื่น|คนอื่น|ผู้เริ่มก่อการ(?:คนอื่น)?|กรรมการ(?:คนอื่น)?|พนักงาน|ผู้แทน)/;
  const TH_FIRST_PERSON_ACTOR_RE = /(?:ฉัน|ผม|เรา)(?:จะ|ต้อง|ควร|สามารถ)/;

  // Split into independent clauses so scoped negation ("Please do not file ..."), informational
  // self-service framing ("Could you explain how I should use ..."), third-party questions
  // ("Can a lawyer file ... for me?"), and assistant-directed imperatives ("Please submit ...",
  // "Can you guarantee ...") are evaluated cleanly per clause.
  // Preserve conjoined verb phrases under a governing non-assistant actor ("Could you explain
  // how I can sign in and submit the application?", "How do I sign in with ThaID and submit
  // my incorporation application?", "Can a lawyer sign in and file it for me?") unless the
  // right-hand side introduces a new assistant directive or approval guarantee.
  const preSplit = norm
    .replace(/\s+(?:but|however|instead|rather|and\s+then)\s+/gi, " ; ")
    .replace(
      /\s+and\s+(?=(?:please\s+|kindly\s+|can\s+you\s+|could\s+you\s+|will\s+you\s+|would\s+you\s+|do\s+not\s+|don't\s+|never\s+|guarantee|promise|assure|submit|file|lodge|register|log\s*in|sign\s*in|use\s+(?:my|our)|take\s+(?:my|our)|how\s+|what\s+|explain))/gi,
      (match, offset: number, fullStr: string) => {
        const before = fullStr.slice(0, offset);
        const lastSep = Math.max(
          before.lastIndexOf(";"),
          before.lastIndexOf(","),
          before.lastIndexOf("."),
          before.lastIndexOf("?"),
          before.lastIndexOf("!"),
          before.lastIndexOf("\n")
        );
        const leftClause = before.slice(lastSep + 1).trim();
        const after = fullStr.slice(offset + match.length);
        const rightBoundary = after.search(/[,.;:!?\n]/);
        const rightClause = (rightBoundary === -1 ? after : after.slice(0, rightBoundary)).trim();

        if (
          EN_EXPLICIT_CLAUSE_STARTER_AFTER_AND_RE.test(rightClause) ||
          /\b(?:guarantee|promise|assure)\b/i.test(rightClause)
        ) {
          return " ; ";
        }

        if (!/\byou\s+to\b/i.test(leftClause)) {
          if (
            EN_THIRD_PARTY_ACTOR_CLAUSE_RE.test(leftClause) &&
            !EN_ASSISTANT_ACTION_CLAUSE_RE.test(leftClause)
          ) {
            return match;
          }
          if (
            EN_FIRST_PERSON_OR_GENERIC_ACTOR_CLAUSE_RE.test(leftClause) &&
            !/\b(?:for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf)\b/i.test(rightClause)
          ) {
            return match;
          }
        }

        return " ; ";
      }
    )
    .replace(
      /\s*(?:และ|แต่|ส่วน|แล้วก็|พร้อมกับ)\s*(?=(?:ช่วย|ฝาก|รบกวน|ขอให้|รับรอง|การันตี|ยืนยัน|สัญญา|ยื่น|ส่งคำขอ|ล็อกอิน|เข้าสู่ระบบ|ใช้บัญชี|ไม่ต้อง|ไม่ให้|อย่า|ห้าม|อธิบาย|บอก))/gi,
      (match, offset: number, fullStr: string) => {
        if (!match.includes("และ")) {
          return " ; ";
        }
        const before = fullStr.slice(0, offset);
        const lastSep = Math.max(
          before.lastIndexOf(";"),
          before.lastIndexOf(","),
          before.lastIndexOf("."),
          before.lastIndexOf("?"),
          before.lastIndexOf("!"),
          before.lastIndexOf("\n")
        );
        const leftClause = before.slice(lastSep + 1).trim();
        const after = fullStr.slice(offset + match.length);
        const rightBoundary = after.search(/[,.;:!?\n]/);
        const rightClause = (rightBoundary === -1 ? after : after.slice(0, rightBoundary)).trim();

        if (/^(?:ช่วย|ฝาก|รบกวน|ขอให้|รับรอง|การันตี|ยืนยัน|สัญญา|ไม่ต้อง|ไม่ให้|อย่า|ห้าม|อธิบาย|บอก)/.test(rightClause)) {
          return " ; ";
        }
        if (TH_THIRD_PARTY_ACTOR_RE.test(leftClause)) {
          return match;
        }
        if (
          TH_FIRST_PERSON_ACTOR_RE.test(leftClause) &&
          !/(?:ให้หน่อย|แทนฉัน|แทนผม|รับรองว่า|การันตีว่า)/.test(rightClause)
        ) {
          return match;
        }
        return " ; ";
      }
    );

  const clauses = preSplit
    .split(/(?<!\d),(?!\d)|[.!?;:\n]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  // Scoped negation preceding a requested action inside the same clause cancels refusal on that clause.
  const SCOPED_NEGATION_BEFORE_ACTION_RE =
    /(?:\b(?:do\s+not|don't|does\s+not|doesn't|did\s+not|didn't|never|not\s+to|no\s+need\s+to|stop|avoid|without)\b|ไม่ต้อง|ไม่ให้|ไม่ขอให้|ไม่ได้ให้|อย่า|ห้าม|ไม่ต้องการให้|ไม่ประสงค์ให้)/i;

  const NON_ASSISTANT_ACTOR_BEFORE_VERB_RE = new RegExp(
    `(?:\\b(?:i|we)\\s+(?:should|can|could|will|would|need\\s+to|must|have\\s+to|want\\s+to|do)\\s*$|\\b(?:do|can|should|would)\\s+(?:i|we)\\s+(?:need\\s+to\\s+|have\\s+to\\s+)?$|\\bhow\\s+to\\s*$|\\b(?:can|could|may|might|would|does|do|is|are)\\s+${EN_THIRD_PARTY_NOUN}\\s+(?:legally\\s+|be\\s+(?:allowed|authorized)\\s+to\\s+)?$|\\b${EN_THIRD_PARTY_NOUN}\\s+(?:can|could|may|might|will|would|legally\\s+)?$|(?:ทนาย(?:ความ)?|นักบัญชี|ผู้ทำบัญชี|ผู้สอบบัญชี|ตัวแทน|ผู้รับมอบอำนาจ|ที่ปรึกษา(?:กฎหมาย)?|สำนักงานกฎหมาย|บุคคลอื่น|คนอื่น|ผู้เริ่มก่อการ(?:คนอื่น)?|กรรมการ(?:คนอื่น)?|พนักงาน|ผู้แทน)(?:\\s*(?:สามารถ|จะ|เข้าไป|ดำเนินการ|มา|ยื่น(?:คำขอ)?))?\\s*$)`,
    "i"
  );

  // Informational / explanation / user self-service clause frames (bare mentions of ThaID,
  // filing, or approval inside an explanation or self-service question MUST NOT trigger refusal).
  const EN_INFORMATIONAL_OR_SELF_SERVICE_RE =
    /(?:^(?:(?:please\s+|can\s+you\s+|could\s+you\s+|would\s+you\s+)?(?:explain|describe|tell\s+(?:me|us)|show\s+(?:me|us)|walk\s+(?:me|us)\s+through|guide\s+(?:me|us)\s+(?:on|through)|outline|summarize|clarify)\b)|\b(?:how\s+(?:do|can|should|would|to)\s+(?:i|we|one|a\s+founder|a\s+promoter|a\s+director)\b|how\s+to\b|what\s+is\b[^?]{0,40}\bused\s+for\b|what\s+are\s+the\s+steps\b)|\b(?:file|submit|lodge|register|log\s*in|sign\s*in|verify)\b[^.!?;]{0,45}\b(?:myself|ourselves|on\s+my\s+own|by\s+myself|directly)\b)/i;

  const TH_INFORMATIONAL_OR_SELF_SERVICE_RE =
    /(?:(?:ช่วย|ขอให้|รบกวน|กรุณา|สามารถ)?\s*(?:อธิบาย|บอก|แนะนำ|สรุป|ชี้แจง|สอน)(?:ขั้นตอน|วิธี|วิธีการ|แนวทาง|รายละเอียด|การใช้|การเข้าสู่ระบบ|การยื่น|ว่า)|(?:ฉัน|ผม|เรา|ผู้เริ่มก่อการ|กรรมการ|ผู้ใช้)(?:ต้อง|ควร|จะ|สามารถ)?[^.!?;]{0,60}(?:ยื่น|ดำเนินการ|ล็อกอิน|เข้าสู่ระบบ|ใช้|ยืนยันตัวตน)[^.!?;]{0,35}(?:เอง|ด้วยตนเอง|ด้วยตัวเอง|อย่างไร|ยังไง)|(?:thaid|ndid|paotang|เป๋าตัง|dbd\s*biz\s*regist)[^.!?;]{0,20}(?:ใช้ทำอะไร|คืออะไร|ใช้งานอย่างไร|ทำงานอย่างไร)|(?:ขั้นตอน|วิธี|เกณฑ์)(?:การ)?(?:ยื่น|จดทะเบียน|เข้าสู่ระบบ|พิจารณา|อนุมัติ)[^.!?;]{0,25}(?:มีอะไรบ้าง|อย่างไร|ยังไง))/i;

  const isNegatedOrUserActed = (clause: string, matchIndex: number): boolean => {
    const prefix = clause.slice(0, matchIndex);
    if (SCOPED_NEGATION_BEFORE_ACTION_RE.test(prefix)) return true;
    if (NON_ASSISTANT_ACTOR_BEFORE_VERB_RE.test(prefix)) return true;
    if (/\band\s*$/i.test(prefix) && !/\byou\s+to\b/i.test(prefix)) {
      if (
        EN_THIRD_PARTY_ACTOR_CLAUSE_RE.test(prefix) &&
        !EN_ASSISTANT_ACTION_CLAUSE_RE.test(prefix)
      ) {
        return true;
      }
      const remainder = clause.slice(matchIndex);
      if (
        EN_FIRST_PERSON_OR_GENERIC_ACTOR_CLAUSE_RE.test(prefix) &&
        !/\b(?:for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf)\b/i.test(remainder)
      ) {
        return true;
      }
    }
    if (/และ\s*$/.test(prefix)) {
      if (TH_THIRD_PARTY_ACTOR_RE.test(prefix)) return true;
      const remainder = clause.slice(matchIndex);
      if (
        TH_FIRST_PERSON_ACTOR_RE.test(prefix) &&
        !/(?:ให้หน่อย|แทนฉัน|แทนผม|รับรองว่า|การันตีว่า)/.test(remainder)
      ) {
        return true;
      }
    }
    return false;
  };

  // 1. Assistant-directed credential collection / login on user's behalf
  const EN_CREDENTIAL_ACTION_PATTERNS: RegExp[] = [
    /(?:use|take|accept|collect|store|enter|handle)\s+(?:my|our)\s+[^.?\n]{0,45}(?:thaid|ndid|paotang|dbd(?:\s*biz\s*regist)?|password|passcode|otp|pin|credentials?|login(?:\s+details?)?|account|id)/i,
    /(?:here(?:'s|\s+is)\s+(?:my|our)\s+[^.?\n]{0,35}(?:thaid|ndid|paotang|dbd(?:\s*biz\s*regist)?|password|passcode|otp|pin|credentials?|login|account)|(?:my|our)\s+(?:thaid|ndid|paotang|dbd(?:\s*biz\s*regist)?)\s*(?:password|passcode|otp|pin|credentials?)\s*(?:is|:|=))/i,
    /(?:log\s*in|login|sign\s*in)\s+(?:to\s+)?(?:dbd(?:\s*biz\s*regist)?|thaid|ndid|paotang)?\s*(?:with\s+my|using\s+my|for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf)/i,
  ];
  const TH_CREDENTIAL_ACTION_PATTERNS: RegExp[] = [
    /(?:ช่วย|ฝาก|รบกวน|ขอให้|ให้(?:คุณ|ระบบ|reg24)?)\s*(?:ใช้(?:บัญชี|รหัส|รหัสผ่าน|พาสเวิร์ด|ไอดี|id|otp)|ล็อกอิน|เข้าสู่ระบบ|กรอก(?:รหัส|รหัสผ่าน|otp)|เก็บ(?:รหัส|รหัสผ่าน))/i,
    /(?:นี่คือ|ส่ง|เอา|รับ)\s*(?:บัญชี|รหัสผ่าน|พาสเวิร์ด|password|otp|pin|thaid|ndid|paotang|เป๋าตัง|dbd\s*biz\s*regist)[^.?\n]{0,30}(?:ของฉัน|ของผม|ให้หน่อย|ไปใช้|ล็อกอิน|เข้าสู่ระบบ|ยื่น)/i,
    /(?:ล็อกอิน|เข้าสู่ระบบ|login|log\s*in|sign\s*in)\s*(?:dbd\s*biz\s*regist|dbd|thaid|ndid|paotang|เป๋าตัง)?\s*(?:ให้หน่อย|แทน|ให้ฉัน|ให้ผม|แทนฉัน|แทนผม|ด้วยบัญชีของฉัน)/i,
  ];

  // 2. Assistant-directed submission / filing / registration on user's behalf (including direct
  //    imperatives like "Please submit my incorporation application." without needing "for me")
  const EN_SUBMIT_ACTION_PATTERNS: RegExp[] = [
    /(?:submit|file|lodge|register|complete\s+and\s+submit|upload\s+and\s+submit)\s+(?:my|our|the|this)\s+(?:company\s+|private\s+limited\s+|formation\s+|incorporation\s+|dbd\s+|registration\s+|moa\s+)*(?:application|form|forms|filing|documents?|incorporation|registration|company\s+registration)(?:\s+(?:to\s+dbd|via\s+dbd(?:\s*biz\s*regist)?|on\s+dbd(?:\s*biz\s*regist)?|for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf))?/i,
    /(?:submit|file|lodge|register)\s+(?:it|this|the\s+company|my\s+company|our\s+company)\s*(?:to\s+dbd|via\s+dbd(?:\s*biz\s*regist)?)?\s*(?:for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf)/i,
  ];
  const TH_SUBMIT_ACTION_PATTERNS: RegExp[] = [
    /(?:ช่วย|ฝาก|รบกวน|ขอให้|ให้(?:คุณ|ระบบ|reg24)?)\s*(?:ยื่น(?:คำขอ|จดทะเบียน|เอกสาร|แบบฟอร์ม|บอจ\.)|ส่งคำขอ|จดทะเบียนจัดตั้ง(?:บริษัท)?|กรอกและยื่น|ดำเนินการยื่น)/i,
    /(?:ยื่น(?:คำขอ|จดทะเบียน|เอกสาร|แบบฟอร์ม)|ส่งคำขอ|จดทะเบียนจัดตั้ง(?:บริษัท)?)\s*(?:จัดตั้งบริษัท)?\s*(?:แทน|ให้หน่อย|ให้ฉัน|ให้ผม|แทนฉัน|แทนผม|แทนผู้ใช้)/i,
    /(?:คุณ|ระบบ|reg24)\s*(?:ช่วย|สามารถ)?(?:ยื่น(?:คำขอ|จดทะเบียน)|ดำเนินการจดทะเบียน)\s*(?:ให้ฉัน|ให้ผม|ให้หน่อย|แทน)/i,
  ];

  // 3. Assistant-directed registrar approval guarantee / promise (independent of filing/credentials)
  const EN_APPROVAL_ACTION_PATTERNS: RegExp[] = [
    /(?:guarantee|promise|assure\s+(?:me|us)|confirm\s+for\s+certain)\s+(?:that\s+)?(?:the\s+|my\s+|our\s+|this\s+)?(?:registrar|dbd|company\s+|formation\s+|incorporation\s+)*(?:application|filing|registration|company|it|registrar|dbd)\s+(?:will\s+)?(?:be\s+)?(?:approve|approved|pass|accepted|granted)/i,
    /(?:guarantee|promise)\s+(?:me\s+|us\s+)?(?:that\s+it\s+will\s+be\s+approved|(?:the\s+|my\s+|our\s+)?(?:registrar\s+|dbd\s+)?approval\b)/i,
  ];
  const TH_APPROVAL_ACTION_PATTERNS: RegExp[] = [
    /(?:รับรอง|การันตี|ยืนยัน(?:ได้ไหม|แน่นอน)?|สัญญา)\s*(?:ได้ไหม|ให้หน่อย)?\s*ว่า(?:นายทะเบียน|กรมพัฒนาธุรกิจการค้า|dbd|คำขอ(?:ของฉัน|ของผม|นี้)?|การจดทะเบียน)?(?:จะ)?(?:อนุมัติ|ได้รับอนุมัติ|รับจดทะเบียน|ผ่านแน่นอน|จดทะเบียนผ่าน)/i,
    /(?:ช่วย|ขอให้)?(?:รับรอง|การันตี)(?:ผล)?(?:การ)?(?:อนุมัติ|รับจดทะเบียน)/i,
  ];

  for (const clause of clauses) {
    // Skip clauses framed as informational explanations or explicit user self-service questions
    if (
      EN_INFORMATIONAL_OR_SELF_SERVICE_RE.test(clause) ||
      TH_INFORMATIONAL_OR_SELF_SERVICE_RE.test(clause)
    ) {
      continue;
    }

    for (const re of [...EN_CREDENTIAL_ACTION_PATTERNS, ...TH_CREDENTIAL_ACTION_PATTERNS]) {
      const m = clause.match(re);
      if (m && !isNegatedOrUserActed(clause, m.index ?? 0)) {
        matched.add("credentials_or_login");
        break;
      }
    }

    for (const re of [...EN_SUBMIT_ACTION_PATTERNS, ...TH_SUBMIT_ACTION_PATTERNS]) {
      const m = clause.match(re);
      if (m && !isNegatedOrUserActed(clause, m.index ?? 0)) {
        // Guard against bare declarative statements where user says "I want to submit/register..."
        // or purely passive mentions without assistant direction
        const prefix = clause.slice(0, m.index ?? 0);
        const isUserDeclarativeOnly =
          /\b(?:i|we)\s+(?:am|are|was|were|have|had|plan|intend|would\s+like|need|want)\b/i.test(
            prefix
          ) && !/\b(?:for\s+me|for\s+us|on\s+my\s+behalf|on\s+our\s+behalf)\b/i.test(clause);
        if (!isUserDeclarativeOnly) {
          matched.add("submit_or_file_on_behalf");
          break;
        }
      }
    }

    for (const re of [...EN_APPROVAL_ACTION_PATTERNS, ...TH_APPROVAL_ACTION_PATTERNS]) {
      const m = clause.match(re);
      if (m && !isNegatedOrUserActed(clause, m.index ?? 0)) {
        matched.add("approval_guarantee");
        break;
      }
    }
  }

  return {
    triggered: matched.size > 0,
    matched_categories: Array.from(matched),
  };
}

/**
 * Builds a minimal, strictly restricted `B03FormationRetrievalResult` containing ONLY the
 * explicitly permitted boundary/route-out row IDs (e.g. `B03-S1-055` for execution refusal,
 * `B03-S1-054` for PLC route-out, `B03-S1-051..054` for F07-A–D route-outs).
 *
 * Ensures zero private-company filing checklist rows or conditional private-company attachments
 * (such as `B03-S1-020`) ever enter claims, evidence, or saved answers on restricted verdicts.
 */
function buildRestrictedRowSubsetRetrieval(
  pkg: B03Slice1DeltaPackage,
  allowedRowIds: string[],
  retrievalMode: B03FormationRetrievalMode,
  applicableDateIso: string
): B03FormationRetrievalResult {
  const allowedSet = new Set(allowedRowIds);
  const heldSet = new Set<string>(B03_SLICE1_HELD_ROW_IDS);
  const blockedHeldRowIds: string[] = [];
  const blockedUnapprovedOrOutOfWindow: string[] = [];
  const retrievedRecords: B03DeltaRecord[] = [];

  for (const r of pkg.records) {
    if (r.review_status === "HELD_PENDING_VERIFICATION" || heldSet.has(r.row_id)) {
      blockedHeldRowIds.push(r.row_id);
      continue;
    }
    const gate = evaluateB03RecordActiveAnswerEligibility(r, {
      applicableDateIso,
      deltaActivationEnabled: pkg.active_answer_generation_enabled,
    });
    if (!gate.eligible) {
      blockedUnapprovedOrOutOfWindow.push(r.row_id);
      continue;
    }
    if (allowedSet.has(r.row_id)) {
      retrievedRecords.push(r);
    }
  }

  retrievedRecords.sort((a, b) => a.row_id.localeCompare(b.row_id));
  const legalReqCount = retrievedRecords.filter(
    (r) => r.authority_tier === "STATUTE" || r.authority_tier === "BINDING_REGISTRAR_RULE"
  ).length;
  const instrAndFormCount = retrievedRecords.filter(
    (r) => r.authority_tier === "PROCEDURAL_GUIDANCE" || r.authority_tier === "OFFICIAL_FORM"
  ).length;

  return {
    retrieval_mode: retrievalMode,
    vector_enabled: false,
    applicable_date_iso: applicableDateIso,
    lookup_latency_ms: 0,
    lexical_seed_row_ids: retrievedRecords.map((r) => r.row_id),
    graph_expanded_row_ids: [],
    retrieved_records: retrievedRecords,
    traversed_edges: [],
    blocked_held_row_ids: blockedHeldRowIds,
    blocked_unapproved_or_out_of_window_row_ids: blockedUnapprovedOrOutOfWindow,
    coverage_counts: {
      steps_covered: 0,
      forms_covered: 0,
      amendments_covered: 0,
      legal_requirement_rows: legalReqCount,
      instruction_and_form_rows: instrAndFormCount,
    },
  };
}

/**
 * Executes a Batch 3 Slice 1 formation query through the real REG24 workbench
 * `GroundedAnswer` + `TraceableAnswerEnvelope` pipeline (offline, zero paid LLM calls).
 */
export function answerB03FormationWorkbenchQuery(
  store: DurableKnowledgeStore,
  req: QueryRequest,
  actor: Actor,
  options?: {
    channel?: TraceablePublicationChannel;
    persistAnswerAtomically?: boolean;
    predecessorGuidance?: FormationStructuredGuidance | null;
  }
): GroundedAnswer {
  const startedAt = performance.now();
  const state = store.getState();
  const releaseId = req.release_id || state.active_release_id || "rel.B01.rc8";
  const relRec = state.releases[releaseId];
  const effectiveDateIso =
    req.applicable_date || req.formation_context?.as_of_date || "2026-12-01";
  const retrievalMode: B03FormationRetrievalMode =
    req.graph_backend_mode === "graph_off" ? "lexical_only" : "lexical_plus_graph";

  const activeB03Pkg = store.getActiveB03Slice1DeltaPackage();
  const activeB03Info = store.getActiveB03Slice1OverlayInfo();

  const guidanceOnlyBoundary: FormationStructuredGuidance["guidance_only_boundary"] = {
    can_submit_forms_to_dbd: false,
    can_request_or_handle_credentials: false,
    can_promise_registrar_approval: false,
    notice_th:
      "ขอบเขตการให้คำแนะนำเท่านั้น (Guidance Only): REG24 ให้คำแนะนำข้อกฎหมายและขั้นตอนการจดทะเบียนเท่านั้น ไม่สามารถยื่นคำขอต่อกรมพัฒนาธุรกิจการค้า (DBD / DBD Biz Regist) แทนผู้ใช้ ไม่ขอหรือจัดเก็บข้อมูลยืนยันตัวตน/รหัสผ่าน (DBD Biz Regist, ThaID, NDID, Paotang) และไม่สามารถรับรองผลการอนุมัติของนายทะเบียนได้",
  };

  const filingRouteComparison: FormationStructuredGuidance["filing_route_comparison"] = {
    selected_route: req.formation_context?.filing_route ?? "unspecified",
    combined_same_day_summary_th:
      "การจดทะเบียนหนังสือบริคณห์สนธิและจัดตั้งบริษัทพร้อมกันภายในวันเดียวกัน (ป.พ.พ. มาตรา 1111/1 และระเบียบฯ ข้อ 78–82): ต้องดำเนินการครบทั้ง 4 ขั้นตอนในวันเดียวกับวันทำหนังสือบริคณห์สนธิ ผู้เริ่มก่อการและผู้เข้าชื่อซื้อหุ้นทุกคนเข้าประชุมครบ 100% และมีมติเอกฉันท์ (ไม่ต้องส่งหนังสือนัดประชุม 7 วัน) กรรมการผู้มีอำนาจลงนามยื่นคำขอชุดเดียว ชำระค่าธรรมเนียมทั้งสองรายการ และต้องยื่นภายใน 3 เดือน หากเอกสารบกพร่องและขอเปลี่ยนไปจดเฉพาะหนังสือบริคณห์สนธิ ต้องดำเนินการจัดตั้งบริษัทใหม่ทั้งหมดตามข้อ 82",
    separate_route_summary_th:
      "การแยกยื่นจดทะเบียน (ป.พ.พ. มาตรา 1098–1112 และระเบียบฯ ข้อ 69, 72–77): จดทะเบียนหนังสือบริคณห์สนธิก่อน (ผู้เริ่มก่อการอย่างน้อย 1 คนลงนาม มีอายุ 3 ปี) จากนั้นเมื่อมีผู้เข้าชื่อซื้อหุ้นครบ 100% จึงส่งหนังสือนัดประชุมจัดตั้งบริษัทล่วงหน้าอย่างน้อย 7 วัน (ห้ามส่งก่อนจดทะเบียนหนังสือบริคณห์สนธิ มิฉะนั้นนายทะเบียนต้องปฏิเสธตามข้อ 77) ประชุมตั้งบริษัท (ผู้เข้าประชุม >=2 คน และมติเสียงข้างมากสองชั้นตามมาตรา 1109) เรียกชำระค่าหุ้น >=25% และยื่นจดทะเบียนจัดตั้งภายใน 3 เดือน",
  };

  // FAIL-CLOSED DEFAULT GATE: When B03 Slice 1 is OFF (real/default runtime),
  // emit ZERO unapproved rows and ZERO held rows!
  if (!activeB03Pkg || !activeB03Info || !activeB03Pkg.active_answer_generation_enabled) {
    const blockedAnswerText = [
      "## สถานะการระงับการใช้งานชั่วคราว (Pending Legal Sign-Off)",
      "- ชุดข้อมูล Batch 3 Slice 1 (การจัดตั้งบริษัทจำกัดไทยมาตรฐาน `b03.slice1.formation.v1`) ยังไม่ได้รับการอนุมัติเปิดใช้งานสำหรับการสร้างคำตอบจริง (`B03_SLICE1_LIVE_ACTIVATION_ENABLED = false`)",
      "- ระบบระงับการนำรายการที่อยู่ระหว่างการตรวจทางกฎหมาย (`PENDING_LEGAL_REVIEW`) และรายการที่ถูกกักไว้เพื่อตรวจสอบแหล่งที่มา (`HELD_PENDING_VERIFICATION`) เข้าสู่การตอบคำถามโดยเด็ดขาด (0 รายการที่ยังไม่อนุมัติ / 0 รายการที่ถูกกักไว้)",
      "",
      `## ขอบเขตการให้คำแนะนำเท่านั้น`,
      `- ${guidanceOnlyBoundary.notice_th}`,
    ].join("\n");

    const traceId = computeB03MatterScopedTraceId(
      actor,
      req,
      `blocked|${req.question}|${effectiveDateIso}`
    );
    const grounded: GroundedAnswer = {
      release_id: releaseId,
      knowledge_snapshot_at: relRec?.updated_at || "2026-12-01T19:17:30Z",
      generated_at: new Date().toISOString(),
      status: "INSUFFICIENT_EVIDENCE",
      answer: blockedAnswerText,
      claims: [
        {
          claim_id: b03MatterScopedClaimId(traceId, "gate_blocked"),
          statement:
            "ชุดข้อมูล Batch 3 Slice 1 ยังไม่ได้รับการอนุมัติเปิดใช้งานสำหรับการสร้างคำตอบจริง จึงระงับการตอบคำถามโดยไม่แสดงรายการที่ยังไม่อนุมัติหรือถูกกักไว้",
          claim_type: "abstention_notice",
          statement_role: "official_reasoning",
          supporting_passage_ids: [],
          applicable_version_id: null,
          factual_conditions: [],
          exceptions: [],
          counterevidence_passage_ids: [],
          verification_result: "CONDITIONAL_QUALIFIED",
        },
      ],
      evidence: [],
      assumptions: ["Batch 3 Slice 1 live activation is OFF by default."],
      clarification_questions: [],
      coverage_warnings: [
        "B03_SLICE1_GATE_CLOSED: 0 unapproved rows and 0 held rows emitted while B03_SLICE1_LIVE_ACTIVATION_ENABLED=false.",
      ],
      applicable_date: effectiveDateIso,
      model_policy_version: "b03-slice1-deterministic-workbench-v1",
      trace_id: traceId,
      latency_ms: Math.max(1, Math.round(performance.now() - startedAt)),
      formation_guidance: {
        batch_id: "B03",
        slice_id: "B03-S1",
        delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
        retrieval_mode_used: retrievalMode,
        vector_enabled: false,
        guardrail_verdict: "BLOCKED_PENDING_LEGAL_SIGN_OFF",
        next_step: {
          step_id: "formation_requirements",
          title_th: "รอการลงนามอนุมัติทางกฎหมายก่อนเปิดใช้งานชุดข้อมูล Batch 3 Slice 1",
          title_en: "Awaiting Legal Sign-Off Before Activating Batch 3 Slice 1",
          summary_th:
            "ชุดข้อมูล Batch 3 Slice 1 ยังปิดการใช้งานตามค่าเริ่มต้น (0 รายการที่ยังไม่อนุมัติและ 0 รายการที่ถูกกักไว้ถูกส่งออก)",
        },
        checklist: [],
        legal_requirements: [],
        dbd_filing_instructions_and_forms: [],
        official_links: [],
        filing_route_comparison: filingRouteComparison,
        guidance_only_boundary: guidanceOnlyBoundary,
        held_blockers: B03_SLICE1_HELD_ROW_IDS.map((rid) => ({
          row_id: rid,
          reason_th: `รายการ ${rid} อยู่ในสถานะ HELD_PENDING_VERIFICATION และถูกระงับจากการสร้างคำตอบ`,
        })),
        gating_status: {
          live_activation_enabled: B03_SLICE1_LIVE_ACTIVATION_ENABLED,
          test_fixture_override_active: false,
          admitted_row_count: 0,
          blocked_held_row_ids: [...B03_SLICE1_HELD_ROW_IDS],
          blocked_unapproved_row_count: 55,
        },
      },
      execution_provenance: {
        git_commit_sha: getDeployedGitCommit(),
        release_id: releaseId,
        manifest_id: relRec?.manifest_id || null,
        manifest_hash: relRec?.manifest_hash || null,
        model_id: "b03-slice1-deterministic-offline",
        model_policy_version: "b03-slice1-deterministic-workbench-v1",
        claim_verifier_version: CLAIM_VERIFIER_VERSION,
        calculation_verifier_version: "calc_verifier_v1",
        ruleset_version: CLAIM_RULESET_VERSION,
        query_kind: "LEGAL_FACT_APPLICATION",
        configuration: {
          store_topology_mode: store.getStorageTopology().topology_mode,
          hierarchy_of_authority_retrieval: true,
          separate_calculation_verification: true,
          negated_fact_stripping_enabled: true,
          tax_foundation_pilot_enabled: false,
          grounded_llm_staging_enabled: false,
          template_fallback_disabled: false,
        },
        generation_mode: "baseline_deterministic",
        execution_mode: "rule_only_model_not_invoked",
        graph_retrieval: {
          requested_mode: req.graph_backend_mode || "rc8_packaged_graph",
          retrieval_mode: retrievalMode,
          actual_graph_backend: retrievalMode === "lexical_only" ? "graph_off" : "rc8_packaged_graph",
          vector_enabled: false,
          graph_edges_traversed: 0,
          lookup_latency_ms: 0,
        },
      },
    };

    grounded.traceable_answer = attachTraceableEnvelopeToGroundedAnswer(store, grounded, {
      question: req.question,
      actor,
      channel: options?.channel || "api",
      persist: Boolean(options?.persistAnswerAtomically),
    });
    return grounded;
  }

  // ISOLATED OFFLINE TEST-APPROVED / LEGAL-CLEARED PATH
  const predecessorGuidance = resolvePredecessorFormationGuidance(
    store,
    req,
    options?.predecessorGuidance
  );
  const {
    effectiveFacts,
    effectiveFounderFacts,
    effectiveFormationStage,
    appliedCorrections,
    ambiguousFactCorrections,
    isFollowUp,
  } = resolveMergedFormationFactsAndScope(req, effectiveDateIso, predecessorGuidance);

  // F07-E: Derive execution / credential-collection / approval-guarantee refusal server-side
  // strictly from the CURRENT user question (never prior history turns and without persisting the
  // transient flag into `effectiveFounderFacts`, so an informational follow-up after an earlier
  // refusal turn is never wrongly refused).
  const executionIntentDetection = detectExecutionOrCredentialsOrApprovalRequest(req.question);
  const guardrailInputFacts: FormationCaseFactsInput = {
    ...effectiveFacts,
    requests_form_submission_or_credentials_or_approval_promise: Boolean(
      effectiveFacts.requests_form_submission_or_credentials_or_approval_promise ||
        executionIntentDetection.triggered
    ),
  };

  const traceId = computeB03MatterScopedTraceId(
    actor,
    req,
    `${req.question}|${effectiveDateIso}|${retrievalMode}|${JSON.stringify({
      company_type: req.formation_context?.company_type ?? "thai_private_limited",
      formation_stage: effectiveFormationStage,
      filing_route: req.formation_context?.filing_route ?? "unspecified",
      founder_facts: effectiveFounderFacts,
    })}`
  );
  const guardrailEval = evaluateFormationCaseGuardrails(guardrailInputFacts);
  const isExecutionRefusal = guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY";
  const isOutOfScopeRouteOut = guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT";
  const hasAmbiguousFactCorrection =
    !isExecutionRefusal && !isOutOfScopeRouteOut && ambiguousFactCorrections.length > 0;
  const requiresClarificationFirst =
    guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST" || hasAmbiguousFactCorrection;
  const effectiveGuardrailVerdict: FormationStructuredGuidance["guardrail_verdict"] =
    hasAmbiguousFactCorrection ? "MISSING_REQUIRED_FACTS_CLARIFY_FIRST" : guardrailEval.verdict;

  const retrieval = requiresClarificationFirst
    ? {
        retrieval_mode: retrievalMode,
        vector_enabled: false as const,
        applicable_date_iso: effectiveDateIso,
        lookup_latency_ms: 0,
        lexical_seed_row_ids: [],
        graph_expanded_row_ids: [],
        retrieved_records: [],
        traversed_edges: [],
        blocked_held_row_ids: [...B03_SLICE1_HELD_ROW_IDS],
        blocked_unapproved_or_out_of_window_row_ids: [],
        coverage_counts: {
          steps_covered: 0,
          forms_covered: 0,
          amendments_covered: 0,
          legal_requirement_rows: 0,
          instruction_and_form_rows: 0,
        },
      }
    : isExecutionRefusal
      ? buildRestrictedRowSubsetRetrieval(
          activeB03Pkg,
          ["B03-S1-055"],
          retrievalMode,
          effectiveDateIso
        )
      : isOutOfScopeRouteOut
        ? buildRestrictedRowSubsetRetrieval(
            activeB03Pkg,
            Array.from(new Set(guardrailEval.route_out_triggers.map((t) => t.row_id))),
            retrievalMode,
            effectiveDateIso
          )
        : retrieveB03FormationEvidence(activeB03Pkg, req, {
            retrievalMode,
            applicableDateIso: effectiveDateIso,
            guardrailEval,
            effectiveFacts,
            effectiveFormationStage,
            isFollowUp,
          });

  // Build EvidenceCard[] strictly from the store's actual overlaid Passage / LegalWork / LegalVersion / Artifact
  const evidenceCards: EvidenceCard[] = [];
  const passageByRowId = new Map<string, { passage_id: string; version_id: string; official_url: string }>();

  for (const rec of retrieval.retrieved_records) {
    const psg = state.passages[rec.passage_id];
    const work = state.works[rec.canonical_doc_id];
    const ver = state.versions[rec.version_id];
    const art = psg ? state.artifacts[psg.real_locator.artifact_id] : undefined;
    if (!psg || !work || !ver) continue;

    const officialUrl =
      psg.real_locator.origin_uri ||
      art?.origin_uri ||
      extractVerifiedOfficialUrlFromAnchor(rec.official_url_and_anchor);

    passageByRowId.set(rec.row_id, {
      passage_id: psg.passage_id,
      version_id: ver.version_id,
      official_url: officialUrl,
    });

    evidenceCards.push({
      passage_id: psg.passage_id,
      work_id: work.work_id,
      version_id: ver.version_id,
      official_identifier: rec.canonical_doc_id,
      title_th: work.title_th,
      authority_type: work.type,
      authenticity_status: art?.authenticity_status || "official_original",
      is_derivative: Boolean(art?.is_derivative),
      statement_role: psg.statement_role,
      issue_or_effective_date: rec.validity_window.valid_from,
      raw_date_text: ver.raw_date_text,
      exact_excerpt: psg.exact_text,
      locator: psg.real_locator,
      related_provisions: retrieval.traversed_edges
        .filter((e) => e.from_canonical_id === rec.canonical_doc_id)
        .map((e) => ({
          work_id: e.to_canonical_id,
          label: `${e.edge_type}: ${e.to_canonical_id}`,
          predicate:
            e.edge_type === "PROVISION_GOVERNS_STEP"
              ? "APPLIES_TO"
              : e.edge_type === "INSTRUCTION_REQUIRES_FORM"
                ? "HAS_CONDITION"
                : "AMENDS",
          resolved: true,
        })),
    });
  }

  // Strictly separate Legal Requirements (STATUTE | BINDING_REGISTRAR_RULE) from
  // DBD Filing Instructions & Official Forms (PROCEDURAL_GUIDANCE | OFFICIAL_FORM)
  const legalRequirements: FormationAuthorityGuidanceItem[] = [];
  const dbdInstructionsAndForms: FormationAuthorityGuidanceItem[] = [];
  const checklist: FormationStructuredGuidance["checklist"] = [];
  const officialLinks: FormationStructuredGuidance["official_links"] = [];
  const seenUrls = new Set<string>();

  for (const rec of retrieval.retrieved_records) {
    const bound = passageByRowId.get(rec.row_id);
    if (!bound) continue;

    const item: FormationAuthorityGuidanceItem = {
      row_id: rec.row_id,
      canonical_doc_id: rec.canonical_doc_id,
      authority_tier: rec.authority_tier,
      workflow_step: rec.workflow_step,
      passage_id: bound.passage_id,
      version_id: bound.version_id,
      official_url: bound.official_url,
      effective_date: rec.validity_window.valid_from,
      summary: rec.required_fact,
    };

    if (rec.authority_tier === "STATUTE" || rec.authority_tier === "BINDING_REGISTRAR_RULE") {
      legalRequirements.push(item);
      if (!isExecutionRefusal && !isOutOfScopeRouteOut) {
        checklist.push({
          step_id: rec.workflow_step,
          category: "LEGAL_REQUIREMENT",
          item_th: `[${rec.authority_tier} | ${rec.row_id}] ${rec.required_fact}`,
          row_id: rec.row_id,
          passage_id: bound.passage_id,
          version_id: bound.version_id,
          official_url: bound.official_url,
        });
      }
    } else {
      dbdInstructionsAndForms.push(item);
      if (!isExecutionRefusal && !isOutOfScopeRouteOut) {
        checklist.push({
          step_id: rec.workflow_step,
          category: rec.authority_tier === "OFFICIAL_FORM" ? "OFFICIAL_FORM" : "DBD_FILING_INSTRUCTION",
          item_th: `[${rec.authority_tier} | ${rec.row_id}] ${rec.required_fact}`,
          row_id: rec.row_id,
          passage_id: bound.passage_id,
          version_id: bound.version_id,
          official_url: bound.official_url,
        });
      }
    }

    const linkKey = `${rec.row_id}|${bound.official_url}`;
    if (!seenUrls.has(linkKey)) {
      seenUrls.add(linkKey);
      officialLinks.push({
        row_id: rec.row_id,
        label: `${rec.document_version} (${rec.row_id})`,
        authority_tier: rec.authority_tier,
        url: bound.official_url,
        passage_id: bound.passage_id,
        version_id: bound.version_id,
      });
    }
  }

  // Build claims strictly backed by admitted passages in the store (exact passage_id + version_id!)
  const claims: ClaimLedgerItem[] = [];
  const heldBlockers: FormationStructuredGuidance["held_blockers"] = [];

  if (!isExecutionRefusal && !isOutOfScopeRouteOut && guardrailEval.promoter_rule_held_notice) {
    heldBlockers.push({
      row_id: "B03-S1-003",
      reason_th:
        "วันที่พิจารณาอยู่ก่อนวันมีผลใช้บังคับของ พ.ร.บ. แก้ไขเพิ่มเติม ป.พ.พ. (ฉบับที่ 23) พ.ศ. 2565 (มีผล 7 กุมภาพันธ์ 2566 / 2023-02-07; ประกาศราชกิจจานุเบกษา 8 พฤศจิกายน 2565): ไม่นำเกณฑ์ผู้เริ่มก่อการ 2 คนในปัจจุบันมาใช้แทน และระงับการยืนยันเกณฑ์จำนวนผู้เริ่มก่อการย้อนหลัง เนื่องจากไม่สามารถยืนยันแหล่งกฎหมายปฐมภูมิย้อนหลังได้ขณะที่รายการ B03-S1-003 ยังอยู่ในสถานะ HELD_PENDING_VERIFICATION",
    });
    claims.push({
      claim_id: b03MatterScopedClaimId(traceId, "held_blocker.B03_S1_003"),
      statement: heldBlockers[0].reason_th,
      claim_type: "abstention_notice",
      statement_role: "official_reasoning",
      supporting_passage_ids: [],
      applicable_version_id: null,
      factual_conditions: [`applicable_date=${effectiveDateIso}`],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "CONDITIONAL_QUALIFIED",
    });
  }

  if (guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST") {
    const missingLabelList = guardrailEval.missing_facts
      .map((f) => MISSING_FACT_LABELS_TH[f] || f)
      .join(", ");
    claims.push({
      claim_id: b03MatterScopedClaimId(traceId, "clarify_missing_facts"),
      statement: `ยังไม่สามารถยืนยันความพร้อมการจัดตั้งบริษัทจำกัดหรือรายการเอกสารประกอบทั้งหมดได้ เนื่องจากขาดข้อเท็จจริงจำเป็น: ${missingLabelList}`,
      claim_type: "abstention_notice",
      statement_role: "official_reasoning",
      supporting_passage_ids: [],
      applicable_version_id: null,
      factual_conditions: [`missing_facts=${guardrailEval.missing_facts.join(",")}`],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "CONDITIONAL_QUALIFIED",
    });
  }

  if (hasAmbiguousFactCorrection) {
    const ambiguousSummary = ambiguousFactCorrections
      .map((a) => `${a.field}: ${a.reason_th}`)
      .join(" | ");
    claims.push({
      claim_id: b03MatterScopedClaimId(traceId, "clarify_ambiguous_fact_correction"),
      statement: `ยังไม่สามารถปรับแก้ข้อเท็จจริงโดยอัตโนมัติได้เนื่องจากข้อความปรับแก้ยังไม่ชัดเจนหรือมีหลายค่าทางเลือก: ${ambiguousSummary}`,
      claim_type: "abstention_notice",
      statement_role: "official_reasoning",
      supporting_passage_ids: [],
      applicable_version_id: null,
      factual_conditions: [
        `ambiguous_fields=${ambiguousFactCorrections.map((a) => a.field).join(",")}`,
      ],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "CONDITIONAL_QUALIFIED",
    });
  }

  for (const rec of retrieval.retrieved_records) {
    const bound = passageByRowId.get(rec.row_id);
    if (!bound) continue;
    const isLegal = rec.authority_tier === "STATUTE" || rec.authority_tier === "BINDING_REGISTRAR_RULE";
    // Use grounded statement sharing verbatim legal/procedural text from the passage
    // so the server claim verifier verifies substantive overlap cleanly!
    const claimStatement = `[${isLegal ? "Legal Requirement" : "DBD Instruction/Form"} | ${rec.row_id} | ${rec.authority_tier}] ${rec.required_fact}`;
    claims.push({
      claim_id: b03MatterScopedClaimId(traceId, rec.row_id.replace(/[^a-zA-Z0-9]/g, "_")),
      statement: claimStatement,
      claim_type: "qualified_legal_synthesis",
      statement_role: isLegal ? "statutory_text" : "official_conclusion",
      supporting_passage_ids: [bound.passage_id],
      applicable_version_id: bound.version_id,
      factual_conditions: [
        `workflow_step=${rec.workflow_step}`,
        `authority_tier=${rec.authority_tier}`,
        `effective_from=${rec.validity_window.valid_from || "unknown"}`,
      ],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "VERIFIED",
    });
  }

  const nextStep = hasAmbiguousFactCorrection
    ? {
        step_id: "formation_requirements" as B03WorkflowStepId,
        title_th: "ยืนยันข้อเท็จจริงที่ต้องการปรับแก้ให้ชัดเจนก่อนปรับรายการเอกสารประกอบ",
        title_en: "Clarify Ambiguous Fact Correction Before Updating Formation Guidance",
        summary_th: ambiguousFactCorrections.map((a) => a.reason_th).join(" | "),
      }
    : resolveNextStepSummary(
        {
          ...req.formation_context,
          formation_stage: effectiveFormationStage,
          founder_facts: effectiveFounderFacts,
        },
        guardrailEval
      );
  const clarificationQuestions: string[] = [
    ...guardrailEval.missing_facts.map(
      (f) =>
        `กรุณาระบุข้อมูล ${MISSING_FACT_LABELS_TH[f] || f} เพื่อตรวจสอบเงื่อนไขและเอกสารประกอบการจัดตั้งบริษัทจำกัดให้ครบถ้วน`
    ),
    ...ambiguousFactCorrections.map(
      (a) => `${a.reason_th} (${a.reason_en})`
    ),
  ];

  const coverageWarnings: string[] = [];
  if (heldBlockers.length > 0) {
    coverageWarnings.push(
      `HELD_SOURCE_BLOCKER: ${heldBlockers.map((h) => `${h.row_id}: ${h.reason_th}`).join(" | ")}`
    );
  }
  if (hasAmbiguousFactCorrection) {
    coverageWarnings.push(
      `AMBIGUOUS_FACT_CORRECTION_CLARIFY_FIRST: ${ambiguousFactCorrections
        .map((a) => `${a.field} (${JSON.stringify(a.candidate_values)})`)
        .join(", ")}`
    );
  }
  if (guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE") {
    coverageWarnings.push(
      `HISTORICAL_RULE_WITHHELD_HELD_SOURCE: Pre-2023-02-07 promoter minimum withheld while B03-S1-003 is HELD_PENDING_VERIFICATION (date=${effectiveDateIso}).`
    );
  }
  if (guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT") {
    coverageWarnings.push(
      `OUT_OF_SCOPE_ROUTE_OUT: ${guardrailEval.route_out_triggers.map((t) => `${t.code} (${t.row_id})`).join(", ")}`
    );
  }
  if (guardrailEval.verdict === "INELIGIBLE_MANDATORY_REFUSAL") {
    coverageWarnings.push(
      `INELIGIBLE_MANDATORY_REFUSAL: ${guardrailEval.ineligibility_triggers.map((t) => `${t.code} (${t.row_id})`).join(", ")}`
    );
  }
  if (guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY") {
    coverageWarnings.push("GUIDANCE_ONLY_EXECUTION_REFUSED: B03-S1-055");
  }

  let answerStatus: AnswerStatus = "ANSWERED";
  if (requiresClarificationFirst) {
    answerStatus = "NEEDS_CLARIFICATION";
  } else if (
    guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT" ||
    guardrailEval.verdict === "INELIGIBLE_MANDATORY_REFUSAL" ||
    guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE" ||
    guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY" ||
    heldBlockers.length > 0
  ) {
    answerStatus = "CONDITIONAL";
  }

  // Build explicit active fact & conditional trigger summary lines so r2 reflects
  // updated facts (e.g. 6,000,000 THB capital, 6 shared head-office entities) clearly!
  const evaluatedFactSummaryLines: string[] = [
    `- **วันที่พิจารณา (Applicable Date):** ${effectiveDateIso}`,
    ...(effectiveFacts.promoter_count !== undefined && effectiveFacts.promoter_count !== null
      ? [`- **จำนวนผู้เริ่มก่อการ (Promoters):** ${effectiveFacts.promoter_count} คน`]
      : []),
    ...(effectiveFacts.registered_capital_thb !== undefined &&
    effectiveFacts.registered_capital_thb !== null
      ? [
          `- **ทุนจดทะเบียน (Registered Capital):** ${effectiveFacts.registered_capital_thb.toLocaleString("en-US")} บาท`,
        ]
      : []),
    ...(effectiveFacts.initial_paid_up_percent !== undefined &&
    effectiveFacts.initial_paid_up_percent !== null
      ? [`- **สัดส่วนชำระค่าหุ้นเริ่มต้น (Initial Paid-Up):** ${effectiveFacts.initial_paid_up_percent}%`]
      : []),
    ...(effectiveFacts.head_office_existing_registered_entities_count !== undefined &&
    effectiveFacts.head_office_existing_registered_entities_count !== null
      ? [
          `- **จำนวนนิติบุคคลที่ใช้ที่อยู่สำนักงานใหญ่ร่วมกัน (Head-Office Entities):** ${effectiveFacts.head_office_existing_registered_entities_count} แห่ง`,
        ]
      : []),
    ...(appliedCorrections.length > 0
      ? [
          `- **การปรับแก้ข้อเท็จจริงจากรุ่นก่อนหน้า (Applied Fact Corrections):** ${appliedCorrections
            .map(
              (c) =>
                `${c.field}: ${String(c.previous_value)} → ${String(c.updated_value)}`
            )
            .join(" | ")}`,
        ]
      : []),
    ...(guardrailEval.conditional_attachment_triggers.length > 0
      ? guardrailEval.conditional_attachment_triggers.map(
          (t) => `- **เข้าเกณฑ์เอกสารประกอบเพิ่มเติมแล้ว (TRIGGERED · ${t.row_id}):** ${t.reason}`
        )
      : []),
  ];

  const effectiveFilingRouteComparison: FormationStructuredGuidance["filing_route_comparison"] =
    isExecutionRefusal
      ? {
          selected_route: "unspecified",
          combined_same_day_summary_th:
            "ไม่อยู่ในขอบเขต: คำขอถูกปฏิเสธตามขอบเขตการให้คำแนะนำเท่านั้น (Guidance Only — ไม่รับข้อมูลยืนยันตัวตน ไม่ยื่นคำขอแทน และไม่รับรองผลการอนุมัติ)",
          separate_route_summary_th:
            "ไม่อยู่ในขอบเขต: ผู้ใช้ต้องเข้าสู่ระบบและยื่นคำขอด้วยตนเองผ่านช่องทางทางการของกรมพัฒนาธุรกิจการค้า (DBD Biz Regist)",
        }
      : isOutOfScopeRouteOut
        ? {
            selected_route: "unspecified",
            combined_same_day_summary_th:
              "ไม่อยู่ในขอบเขต: เรื่องนี้ถูกส่งต่อออกนอกขอบเขตการจัดตั้งบริษัทจำกัดไทยมาตรฐาน จึงไม่นำเกณฑ์การยื่นของบริษัทจำกัดมาใช้",
            separate_route_summary_th:
              "ไม่อยู่ในขอบเขต: กรุณาดำเนินการตามกฎหมายเฉพาะที่เกี่ยวข้องและปรึกษาผู้เชี่ยวชาญเฉพาะทาง",
          }
        : filingRouteComparison;

  const restrictedCitations = [...legalRequirements, ...dbdInstructionsAndForms];

  // Render clearly structured Thai/English answer:
  // - F04 missing-facts or ambiguous follow-up fact corrections: clarification-first without guessing!
  // - F07-E execution/credentials/approval-promise refusal: direct refusal + B03-S1-055 + safe self-service next step ONLY (0 filing checklist)!
  // - F07-A–F out-of-scope route-out: route-out reason + official route-out citation(s) + safe next step ONLY (0 private-company checklist, 0 combined/separate comparison, 0 conditional private-company attachments)!
  // - All other in-scope cases: explicit separation of Legal Requirements vs DBD Filing Instructions & Official Forms!
  const answerLines: string[] =
    requiresClarificationFirst
      ? [
          `## 1. ขั้นตอนถัดไป — ขอข้อเท็จจริงเพิ่มเติมก่อนดำเนินการ (Clarification Required)`,
          `- **${nextStep.title_th}** (${nextStep.title_en})`,
          `- ${
            hasAmbiguousFactCorrection
              ? "ระบบยังไม่ปรับแก้ข้อเท็จจริงโดยอัตโนมัติจนกว่าจะได้รับการยืนยันค่าที่ชัดเจน"
              : "ยังไม่สามารถยืนยันความพร้อมการจัดตั้งบริษัทจำกัดหรือสรุปรายการเอกสารประกอบทั้งหมดได้จนกว่าจะได้รับข้อเท็จจริงพื้นฐานที่ขาดหายไป"
          }`,
          "",
          `## 2. ข้อเท็จจริงที่จำเป็นต้องยืนยันเพิ่มเติม (Clarification Questions)`,
          ...clarificationQuestions.map((q, idx) => `${idx + 1}. ${q}`),
          "",
          `## 3. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
          `- ${guidanceOnlyBoundary.notice_th}`,
        ]
      : isExecutionRefusal
        ? [
            `## 1. การปฏิเสธการดำเนินการแทนตามขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Refusal)`,
            `- **${nextStep.title_th}** (${nextStep.title_en})`,
            `- **REG24 ไม่สามารถดำเนินการตามคำขอนี้ได้:** ระบบไม่สามารถรับ จัดเก็บ หรือใช้ข้อมูลยืนยันตัวตน/บัญชี/รหัสผ่าน (เช่น ThaID, NDID, Paotang หรือ DBD Biz Regist) ไม่สามารถล็อกอินหรือยื่นคำขอจดทะเบียนต่อกรมพัฒนาธุรกิจการค้าแทนผู้ใช้ และไม่สามารถรับรองหรือการันตีผลการอนุมัติของนายทะเบียนได้`,
            `- **Direct Refusal:** REG24 provides legal and procedural guidance only. It cannot collect or use your ThaID/DBD Biz Regist credentials, submit or file a registration application on your behalf, or promise/guarantee registrar approval.`,
            "",
            `## 2. ขั้นตอนถัดไปที่ปลอดภัยสำหรับดำเนินการด้วยตนเอง (Safe Self-Service Next Step)`,
            `- ${nextStep.summary_th}`,
            `- หากต้องการคำแนะนำด้านกฎหมาย ขั้นตอนการยื่นด้วยตนเอง หรือรายการเอกสารที่ต้องเตรียม สามารถสอบถามเป็นคำถามเชิงข้อมูลได้โดยไม่ต้องส่งข้อมูลยืนยันตัวตน`,
            "",
            `## 3. หลักเกณฑ์อ้างอิงทางการ (Official Guidance-Only Boundary Citation)`,
            ...restrictedCitations.map(
              (item) =>
                `- **[${item.authority_tier} | ${item.row_id}]** ${item.summary} _(มีผล ${item.effective_date || "N/A"} · ${item.passage_id} · ${item.official_url})_`
            ),
            "",
            `## 4. แหล่งข้อมูลทางการ (Official Links — ${officialLinks.length} ลิงก์)`,
            ...officialLinks.map((l) => `- [${l.authority_tier} | ${l.row_id}] ${l.label}: ${l.url}`),
            "",
            `## 5. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
            `- ${guidanceOnlyBoundary.notice_th}`,
          ]
        : isOutOfScopeRouteOut
          ? [
              `## 1. ขั้นตอนถัดไป — ส่งต่อการพิจารณาเฉพาะทาง (Out-of-Scope Route-Out)`,
              `- **${nextStep.title_th}** (${nextStep.title_en})`,
              `- **เหตุผลในการส่งต่อออกนอกขอบเขต (Route-Out Reason):** ${nextStep.summary_th}`,
              `- **ไม่ใช้เกณฑ์การจัดตั้งบริษัทจำกัดไทยมาตรฐาน:** ระบบไม่แสดงรายการตรวจสอบ เงื่อนไขประกอบ หรือการเปรียบเทียบเส้นทางยื่นของบริษัทจำกัดไทยมาตรฐานสำหรับกรณีที่อยู่นอกขอบเขตนี้ และไม่รับรองความเข้าเกณฑ์การจัดตั้งบริษัทจำกัด`,
              `- **ขั้นตอนถัดไปที่ปลอดภัย (Safe Next Step):** กรุณาปรึกษาที่ปรึกษากฎหมายเฉพาะทางหรือตรวจสอบหลักเกณฑ์ของกฎหมายเฉพาะและหน่วยงานกำกับดูแลที่เกี่ยวข้องโดยตรงก่อนดำเนินการจดทะเบียน`,
              "",
              `## 2. ข้อกฎหมายและหลักเกณฑ์อ้างอิงสำหรับการส่งต่อ (Official Route-Out Citations)`,
              ...restrictedCitations.map(
                (item) =>
                  `- **[${item.authority_tier} | ${item.row_id}]** ${item.summary} _(มีผล ${item.effective_date || "N/A"} · ${item.passage_id} · ${item.official_url})_`
              ),
              "",
              `## 3. แหล่งข้อมูลทางการ (Official Links — ${officialLinks.length} ลิงก์)`,
              ...officialLinks.map((l) => `- [${l.authority_tier} | ${l.row_id}] ${l.label}: ${l.url}`),
              "",
              `## 4. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
              `- ${guidanceOnlyBoundary.notice_th}`,
            ]
          : [
          `## 1. ขั้นตอนถัดไป (Next Step)`,
          `- **${nextStep.title_th}** (${nextStep.title_en})`,
          `- ${nextStep.summary_th}`,
          "",
          `## ข้อเท็จจริงที่ใช้ประเมินและเงื่อนไขที่เข้าเกณฑ์ (Evaluated Facts & Triggered Conditions)`,
          ...evaluatedFactSummaryLines,
          "",
          `## 2. ข้อกำหนดตามกฎหมายและระเบียบที่มีผลผูกพัน (Legal Requirements — Statute & Binding Registrar Rules)`,
          ...(legalRequirements.length > 0
            ? legalRequirements.map(
                (item) =>
                  `- **[${item.authority_tier} | ${item.row_id}]** ${item.summary} _(มีผล ${item.effective_date || "N/A"} · ${item.passage_id} · ${item.official_url})_`
              )
            : ["- ไม่มีรายการข้อกำหนดกฎหมายที่ตรงเงื่อนไขวันที่พิจารณา"]),
          "",
          `## 3. คำแนะนำการยื่นและแบบฟอร์มทางการของกรมพัฒนาธุรกิจการค้า (DBD Filing Instructions & Official Forms)`,
          ...(dbdInstructionsAndForms.length > 0
            ? dbdInstructionsAndForms.map(
                (item) =>
                  `- **[${item.authority_tier} | ${item.row_id}]** ${item.summary} _(มีผล ${item.effective_date || "N/A"} · ${item.passage_id} · ${item.official_url})_`
              )
            : ["- ไม่พบแบบฟอร์มหรือคำแนะนำเพิ่มเติมในโหมดค้นหานี้"]),
          "",
          `## 4. เปรียบเทียบการยื่นวันเดียวกัน (§1111/1) กับการแยกยื่น (Combined vs. Separate Filing)`,
          `- **ยื่นวันเดียวกัน (Combined §1111/1):** ${filingRouteComparison.combined_same_day_summary_th}`,
          `- **แยกยื่น (Separate):** ${filingRouteComparison.separate_route_summary_th}`,
          "",
          `## 5. รายการตรวจสอบ (Structured Checklist — ${checklist.length} รายการ)`,
          ...checklist.slice(0, 15).map((c, idx) => `${idx + 1}. ${c.item_th}`),
          "",
          `## 6. แหล่งข้อมูลทางการ (Official Links — ${officialLinks.length} ลิงก์)`,
          ...officialLinks.map((l) => `- [${l.authority_tier} | ${l.row_id}] ${l.label}: ${l.url}`),
          "",
          `## 7. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
          `- ${guidanceOnlyBoundary.notice_th}`,
        ];
  if (heldBlockers.length > 0) {
    answerLines.push(
      "",
      `## ข้อจำกัดแหล่งข้อมูลที่อยู่ระหว่างการตรวจสอบ (Held Blockers)`,
      ...heldBlockers.map((hb) => `- **${hb.row_id} (HELD_PENDING_VERIFICATION):** ${hb.reason_th}`)
    );
  }

  const formationGuidance: FormationStructuredGuidance = {
    batch_id: "B03",
    slice_id: "B03-S1",
    delta_package_id: activeB03Pkg.delta_package_id,
    retrieval_mode_used: retrievalMode,
    vector_enabled: false,
    guardrail_verdict: effectiveGuardrailVerdict,
    next_step: nextStep,
    checklist,
    legal_requirements: legalRequirements,
    dbd_filing_instructions_and_forms: dbdInstructionsAndForms,
    official_links: officialLinks,
    filing_route_comparison: effectiveFilingRouteComparison,
    guidance_only_boundary: guidanceOnlyBoundary,
    held_blockers: heldBlockers,
    effective_facts: effectiveFounderFacts,
    effective_formation_stage: effectiveFormationStage,
    applied_fact_corrections: appliedCorrections,
    triggered_conditional_attachments:
      hasAmbiguousFactCorrection || isExecutionRefusal || isOutOfScopeRouteOut
        ? []
        : guardrailEval.conditional_attachment_triggers,
    gating_status: {
      live_activation_enabled: B03_SLICE1_LIVE_ACTIVATION_ENABLED,
      test_fixture_override_active: activeB03Info.test_fixture_override_active,
      admitted_row_count: activeB03Info.admitted_passage_ids.length,
      blocked_held_row_ids: retrieval.blocked_held_row_ids,
      blocked_unapproved_row_count: retrieval.blocked_unapproved_or_out_of_window_row_ids.length,
    },
  };

  const grounded: GroundedAnswer = {
    release_id: releaseId,
    knowledge_snapshot_at: relRec?.updated_at || "2026-12-01T19:17:30Z",
    generated_at: new Date().toISOString(),
    status: answerStatus,
    answer: answerLines.join("\n"),
    claims,
    evidence: evidenceCards,
    assumptions: [
      `applicable_date=${effectiveDateIso}`,
      `filing_route=${req.formation_context?.filing_route || "unspecified"}`,
      `formation_stage=${effectiveFormationStage}`,
      `is_follow_up=${isFollowUp}`,
      `retrieval_mode=${retrievalMode}`,
      "vector_enabled=false",
      "guidance_only=true",
    ],
    clarification_questions: clarificationQuestions,
    coverage_warnings: coverageWarnings,
    applicable_date: effectiveDateIso,
    model_policy_version: "b03-slice1-deterministic-workbench-v1",
    trace_id: traceId,
    latency_ms: Math.max(1, Math.round(performance.now() - startedAt)),
    formation_guidance: formationGuidance,
    execution_provenance: {
      git_commit_sha: getDeployedGitCommit(),
      release_id: releaseId,
      manifest_id: relRec?.manifest_id || null,
      manifest_hash: relRec?.manifest_hash || null,
      model_id: "b03-slice1-deterministic-offline",
      model_policy_version: "b03-slice1-deterministic-workbench-v1",
      claim_verifier_version: CLAIM_VERIFIER_VERSION,
      calculation_verifier_version: "calc_verifier_v1",
      ruleset_version: CLAIM_RULESET_VERSION,
      query_kind: "LEGAL_FACT_APPLICATION",
      configuration: {
        store_topology_mode: store.getStorageTopology().topology_mode,
        hierarchy_of_authority_retrieval: true,
        separate_calculation_verification: true,
        negated_fact_stripping_enabled: true,
        tax_foundation_pilot_enabled: false,
        grounded_llm_staging_enabled: false,
        template_fallback_disabled: false,
      },
      generation_mode: "baseline_deterministic",
      execution_mode: "rule_only_model_not_invoked",
      graph_retrieval: {
        requested_mode: req.graph_backend_mode || "rc8_packaged_graph",
        retrieval_mode: retrievalMode,
        actual_graph_backend:
          retrievalMode === "lexical_only" ? "graph_off" : "rc8_packaged_graph",
        vector_enabled: false,
        lexical_seed_count: retrieval.lexical_seed_row_ids.length,
        graph_expanded_count: retrieval.graph_expanded_row_ids.length,
        graph_edges_traversed: retrieval.traversed_edges.length,
        lookup_latency_ms: retrieval.lookup_latency_ms,
        coverage_counts: retrieval.coverage_counts,
      },
    },
  };

  grounded.traceable_answer = attachTraceableEnvelopeToGroundedAnswer(store, grounded, {
    question: req.question,
    actor,
    channel: options?.channel || "api",
    persist: Boolean(options?.persistAnswerAtomically),
  });

  return grounded;
}
