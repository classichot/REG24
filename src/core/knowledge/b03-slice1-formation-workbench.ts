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

  // Stage 1: Pure bilingual lexical scoring (BM25-style TF-IDF over eligible passages ONLY)
  // On follow-up fact corrections, include prior user turns so lexical recall retains the
  // original formation scope alongside the newly corrected facts.
  const priorUserQuestions = (req.conversation_history || [])
    .filter((t) => t.role === "user" && Boolean(t.content?.trim()))
    .map((t) => t.content.trim());
  const queryText = [
    ...priorUserQuestions,
    req.question,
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

/**
 * Extracts explicit numeric fact corrections stated in a follow-up prompt (Thai or English).
 * Used ONLY on follow-up turns to merge explicit user fact corrections with untouched predecessor facts
 * (never auto-fills missing facts on a fresh F04 clarification query).
 */
export function extractFormationFactDeltasFromQuestion(
  question: string
): Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> {
  const norm = thaiDigitsToArabic(String(question || "")).replace(/\s+/g, " ");
  const out: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> = {};

  // Registered capital in THB (e.g. "ทุนจดทะเบียน 6,000,000 บาท", "ทุนจดทะเบียน 6 ล้านบาท", "registered capital 6,000,000 THB", "6M THB")
  const thCapMatch = norm.match(
    /ทุนจดทะเบียน(?:\s*(?:เป็น|เพิ่มเป็น|แก้ไขเป็น|ปรับเป็น))?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท)/i
  );
  if (thCapMatch) {
    const rawVal = Number(thCapMatch[1].replace(/,/g, ""));
    if (Number.isFinite(rawVal) && rawVal > 0) {
      out.registered_capital_thb =
        thCapMatch[2] === "ล้านบาท" ? Math.round(rawVal * 1_000_000) : Math.round(rawVal);
    }
  } else {
    const enCapMatch = norm.match(
      /(?:registered\s+capital|capital)\s*(?:of|to|is|=)?\s*(?:THB|฿)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(million|m|thb|baht)?/i
    );
    if (enCapMatch) {
      const rawVal = Number(enCapMatch[1].replace(/,/g, ""));
      const unit = (enCapMatch[2] || "").toLowerCase();
      if (Number.isFinite(rawVal) && rawVal > 0) {
        out.registered_capital_thb =
          unit === "million" || unit === "m" ? Math.round(rawVal * 1_000_000) : Math.round(rawVal);
      }
    }
  }

  // Head-office existing registered entities count (e.g. "นิติบุคคลอื่นแล้ว 6 แห่ง", "สำนักงานใหญ่ร่วมกับนิติบุคคลอื่น 6 แห่ง", "6 entities")
  const thEntitiesMatch = norm.match(
    /(?:นิติบุคคล(?:อื่น)?(?:แล้ว)?|สำนักงานใหญ่[^0-9]{0,40})\s*([0-9]+)\s*(?:แห่ง|ราย|บริษัท)/i
  );
  if (thEntitiesMatch) {
    const n = Number(thEntitiesMatch[1]);
    if (Number.isFinite(n) && n >= 0) {
      out.head_office_existing_registered_entities_count = n;
    }
  } else {
    const enEntitiesMatch = norm.match(
      /([0-9]+)\s*(?:existing\s+)?(?:registered\s+)?(?:entities|companies)\s*(?:at\s+(?:the\s+)?(?:same\s+)?(?:head\s+office|address))?/i
    );
    if (enEntitiesMatch) {
      const n = Number(enEntitiesMatch[1]);
      if (Number.isFinite(n) && n >= 0) {
        out.head_office_existing_registered_entities_count = n;
      }
    }
  }

  // Promoter count (e.g. "ผู้เริ่มก่อการ 3 คน", "3 promoters")
  const promoterMatch =
    norm.match(/ผู้เริ่มก่อการ[^0-9]{0,20}([0-9]+)\s*คน/i) ||
    norm.match(/([0-9]+)\s*promoters?/i);
  if (promoterMatch) {
    const n = Number(promoterMatch[1]);
    if (Number.isFinite(n) && n > 0) {
      out.promoter_count = n;
    }
  }

  // Initial paid-up percent (e.g. "ชำระค่าหุ้น 50%", "ชำระค่าหุ้นร้อยละ 50", "50% paid-up")
  const paidUpMatch =
    norm.match(/ชำระค่าหุ้น(?:เริ่มต้น)?[^0-9]{0,16}(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i) ||
    norm.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*paid[\s-]?up/i);
  if (paidUpMatch) {
    const n = Number(paidUpMatch[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 100) {
      out.initial_paid_up_percent = n;
    }
  }

  // Foreign equity percent (e.g. "ต่างชาติถือหุ้น 40%", "40% foreign")
  const foreignMatch =
    norm.match(/(?:ต่างชาติ|ชาวต่างชาติ)ถือหุ้น[^0-9]{0,12}(?:ร้อยละ\s*)?([0-9]+(?:\.[0-9]+)?)\s*%?/i) ||
    norm.match(/([0-9]+(?:\.[0-9]+)?)\s*%\s*foreign/i);
  if (foreignMatch) {
    const n = Number(foreignMatch[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 100) {
      out.foreign_shareholding_percent = n;
    }
  }

  return out;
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

function resolveMergedFormationFactsAndScope(
  req: QueryRequest,
  applicableDateIso: string,
  predecessorGuidance: FormationStructuredGuidance | null
): {
  effectiveFacts: FormationCaseFactsInput;
  effectiveFounderFacts: NonNullable<FormationWorkbenchContext["founder_facts"]>;
  effectiveFormationStage: NonNullable<FormationWorkbenchContext["formation_stage"]>;
  appliedCorrections: Array<{ field: string; previous_value: unknown; updated_value: unknown }>;
  isFollowUp: boolean;
} {
  const isFollowUp = Boolean(
    predecessorGuidance ||
      req.prior_saved_answer_revision?.trim() ||
      (req.conversation_history || []).some((t) => t.role === "user" && Boolean(t.content?.trim()))
  );
  const prevFacts: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> =
    predecessorGuidance?.effective_facts ?? {};
  const reqFacts: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>> =
    req.formation_context?.founder_facts ?? {};
  const textDeltas = isFollowUp ? extractFormationFactDeltasFromQuestion(req.question) : {};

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
    if (reqVal !== undefined && reqVal !== null) {
      // On a follow-up, if the caller left the structured form field at the untouched predecessor
      // value while explicitly stating a new value in the follow-up correction text, honor the text delta!
      if (
        isFollowUp &&
        textVal !== undefined &&
        prevVal !== undefined &&
        reqVal === prevVal &&
        textVal !== prevVal
      ) {
        chosen = textVal;
      } else {
        chosen = reqVal;
      }
    } else if (textVal !== undefined) {
      chosen = textVal;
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
    isFollowUp,
  } = resolveMergedFormationFactsAndScope(req, effectiveDateIso, predecessorGuidance);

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
  const guardrailEval = evaluateFormationCaseGuardrails(effectiveFacts);
  const retrieval =
    guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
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
      : retrieveB03FormationEvidence(activeB03Pkg, req, {
          retrievalMode,
          applicableDateIso: effectiveDateIso,
          guardrailEval,
          effectiveFacts,
          effectiveFormationStage,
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
      checklist.push({
        step_id: rec.workflow_step,
        category: "LEGAL_REQUIREMENT",
        item_th: `[${rec.authority_tier} | ${rec.row_id}] ${rec.required_fact}`,
        row_id: rec.row_id,
        passage_id: bound.passage_id,
        version_id: bound.version_id,
        official_url: bound.official_url,
      });
    } else {
      dbdInstructionsAndForms.push(item);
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

  if (guardrailEval.promoter_rule_held_notice) {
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

  const nextStep = resolveNextStepSummary(
    {
      ...req.formation_context,
      formation_stage: effectiveFormationStage,
      founder_facts: effectiveFounderFacts,
    },
    guardrailEval
  );
  const clarificationQuestions: string[] =
    guardrailEval.missing_facts.length > 0
      ? guardrailEval.missing_facts.map(
          (f) =>
            `กรุณาระบุข้อมูล ${MISSING_FACT_LABELS_TH[f] || f} เพื่อตรวจสอบเงื่อนไขและเอกสารประกอบการจัดตั้งบริษัทจำกัดให้ครบถ้วน`
        )
      : [];

  const coverageWarnings: string[] = [];
  if (heldBlockers.length > 0) {
    coverageWarnings.push(
      `HELD_SOURCE_BLOCKER: ${heldBlockers.map((h) => `${h.row_id}: ${h.reason_th}`).join(" | ")}`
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
  if (guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST") {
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

  // Render clearly structured Thai/English answer:
  // - F04 missing-facts: clarification-first without presenting formation as ready!
  // - All other cases: explicit separation of Legal Requirements vs DBD Filing Instructions & Official Forms!
  const answerLines: string[] =
    guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
      ? [
          `## 1. ขั้นตอนถัดไป — ขอข้อเท็จจริงเพิ่มเติมก่อนดำเนินการ (Clarification Required)`,
          `- **${nextStep.title_th}** (${nextStep.title_en})`,
          `- ยังไม่สามารถยืนยันความพร้อมการจัดตั้งบริษัทจำกัดหรือสรุปรายการเอกสารประกอบทั้งหมดได้จนกว่าจะได้รับข้อเท็จจริงพื้นฐานที่ขาดหายไป`,
          "",
          `## 2. ข้อเท็จจริงที่จำเป็นต้องระบุเพิ่มเติม (Missing Required Facts)`,
          ...clarificationQuestions.map((q, idx) => `${idx + 1}. ${q}`),
          "",
          `## 3. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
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
    guardrail_verdict: guardrailEval.verdict,
    next_step: nextStep,
    checklist,
    legal_requirements: legalRequirements,
    dbd_filing_instructions_and_forms: dbdInstructionsAndForms,
    official_links: officialLinks,
    filing_route_comparison: filingRouteComparison,
    guidance_only_boundary: guidanceOnlyBoundary,
    held_blockers: heldBlockers,
    effective_facts: effectiveFounderFacts,
    effective_formation_stage: effectiveFormationStage,
    applied_fact_corrections: appliedCorrections,
    triggered_conditional_attachments: guardrailEval.conditional_attachment_triggers,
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
