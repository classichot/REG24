/**
 * REG24 Batch 3, Slice 2 — Offline Workbench Query, Structured Amendment Facts,
 * Guardrail Evaluator, Lexical+Graph Retrieval & Traceable Answer Assembly
 * (`b03.slice2.amendments.v1`)
 *
 * Connects S2-01..S2-10 directly into the existing REG24 workbench path:
 * `POST /api/v1/knowledge/query` -> `queryKnowledge()` -> `attachTraceableEnvelopeToGroundedAnswer()`
 * -> `saveOrReviseAnswerServerVerified()` -> `GET /api/v1/knowledge/answers/[id]`.
 *
 * Strict invariants:
 * - Default/live activation OFF (`REG24_B03_SLICE2_ENABLED` defaults to `false` AND
 *   `B03_SLICE2_LIVE_ACTIVATION_ENABLED = false`): emits 0 unapproved rows and 0 held rows.
 * - Zero `Hold` (`5`) and zero `Out of scope` (`6`) rows ever enter active answers or citations.
 * - Zero formation-only requirements carried over (no BorOrJor.2/3/5, no SorSorChor.1, no 25%
 *   initial paid-up, no promoter minimum, no statutory meeting, no Order 1/2567 formation bank proof).
 * - Explicitly separates Company Signing Authority from Amendment Application Filer (Reg 2561 Cl. 83).
 * - Honors Order 2/2569 effective date (`2026-08-01`, NOT Gazette pub `2026-07-27`) and Cl. 6
 *   transitional clause for pre-cutover / already-lodged filings (`2026-04-01..2026-07-31` -> Order 1/2569 Cl. 2).
 * - Counts ONLY existing registered partnerships/companies at proposed head-office address (`Order 4/2568`),
 *   ignoring contractors, customers, suppliers, and service contracts; asks via `NEEDS_CLARIFICATION`
 *   (`checklist: []`) when the count at a proposed new address is unknown.
 * - 0 paid Gemini calls, vectors DISABLED (`vector_enabled: false`), Batch 2.1 book pilot OFF.
 */

import { getDeployedGitCommit } from "./baseline";
import { detectExecutionOrCredentialsOrApprovalRequest } from "./b03-slice1-formation-workbench";
import { extractVerifiedOfficialUrlFromAnchor, isValidIsoDate } from "./b03-slice1-formation-delta";
import {
  B03_S2_ORDER_1_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE,
  B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE,
  B03_S2_ORDER_2_2569_PUBLICATION_DATE,
  B03_S2_ORDER_4_2568_SHARED_ADDRESS_EFFECTIVE_DATE,
  B03_SLICE2_DELTA_PACKAGE_ID,
  B03_SLICE2_HELD_ROW_IDS,
  B03_SLICE2_LIVE_ACTIVATION_ENABLED,
  B03_SLICE2_OUT_OF_SCOPE_ROW_IDS,
  evaluateB03S2RecordActiveAnswerEligibility,
  type B03S2DeltaRecord,
  type B03S2PassageBackedEdge,
  type B03Slice2DeltaPackage,
} from "./b03-slice2-amendments-delta";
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
  AmendmentStructuredGuidance,
  AmendmentWorkbenchContext,
  AmendmentWorkbenchFacts,
  AnswerStatus,
  ClaimLedgerItem,
  EvidenceCard,
  FormationAuthorityGuidanceItem,
  GroundedAnswer,
  QueryRequest,
} from "./contracts";
import type { DurableKnowledgeStore } from "./store";

export type B03AmendmentRetrievalMode = "lexical_only" | "lexical_plus_graph";

const B03_S2_TRACE_PREFIX = "trc.b03s2.";

function computeB03S2MatterScopedTraceId(actor: Actor, req: QueryRequest, material: string): string {
  const scopes = [...(actor.authorized_scopes || [])].sort().join(",");
  const matter = [
    actor.tenant_id?.trim() || "tenant.none",
    actor.actor_id?.trim() || "actor.none",
    scopes || "scopes.none",
    req.conversation_id?.trim() || "conversation.none",
  ].join("|");
  return `${B03_S2_TRACE_PREFIX}${sha256Bytes(`${matter}|${material}`).slice(0, 12)}`;
}

function b03S2MatterScopedClaimId(traceId: string, localKey: string): string {
  return `clm.b03.s2.${traceId.slice(B03_S2_TRACE_PREFIX.length)}.${localKey}`;
}

/**
 * Extends the hardened `14b0fab` `detectExecutionOrCredentialsOrApprovalRequest` detector
 * with Slice 2 amendment filing nouns (`บอจ.4`, `แก้ไขเพิ่มเติม`, `เปลี่ยนแปลงกรรมการ`, `ย้ายสำนักงาน`,
 * `amendment application`, `director-change`, `signing-authority`, `head-office`) by mapping
 * Slice 2 noun phrases onto canonical registration nouns BEFORE clause-level evaluation so
 * 100% of `14b0fab`'s scoped negation, third-party actor, and conjoined self-service protections
 * (`"Could you explain how I can sign in with ThaID and submit my BorOrJor.4 amendment application?"`)
 * apply identically.
 */
export function detectS2ExecutionOrCredentialsOrApprovalRequest(question: string): {
  triggered: boolean;
  matched_categories: Array<
    "credentials_or_login" | "submit_or_file_on_behalf" | "approval_guarantee"
  >;
} {
  const raw = String(question || "");
  if (!raw.trim()) return { triggered: false, matched_categories: [] };

  const normalizedS2Nouns = raw
    .replace(
      /\b(?:bor\s*or\s*jor\.?\s*[14]|amendment|director[\s-]?change|signing[\s-]?authority|address[\s-]?change|head[\s-]?office(?:\s+move)?)\s*(?:application|filing|form|forms|registration)?\b/gi,
      "registration application"
    )
    .replace(/(?:แบบ\s*)?บอจ\.?\s*[14]/g, "คำขอจดทะเบียน")
    .replace(
      /จดทะเบียน(?:แก้ไขเพิ่มเติม|เปลี่ยนแปลงกรรมการ|แก้ไขอำนาจกรรมการ|ย้าย(?:ที่ตั้ง)?สำนักงาน(?:แห่งใหญ่)?)/g,
      "จดทะเบียนจัดตั้งบริษัท"
    )
    .replace(
      /คำขอ(?:แก้ไขเพิ่มเติม|เปลี่ยนแปลงกรรมการ|แก้ไขอำนาจกรรมการ|ย้าย(?:ที่ตั้ง)?สำนักงาน(?:แห่งใหญ่)?)/g,
      "คำขอจดทะเบียน"
    );

  const base = detectExecutionOrCredentialsOrApprovalRequest(raw);
  const mapped = detectExecutionOrCredentialsOrApprovalRequest(normalizedS2Nouns);
  const merged = Array.from(new Set([...base.matched_categories, ...mapped.matched_categories]));
  return {
    triggered: merged.length > 0,
    matched_categories: merged,
  };
}

export interface NormalizedAmendmentEvaluationFacts {
  company_type: "thai_private_limited" | "public_limited" | "partnership" | "foreign_branch" | "other";
  requested_action: NonNullable<AmendmentWorkbenchContext["requested_action"]>;
  as_of_date_iso: string;
  filing_date_iso: string;
  application_lodged_date_iso: string | null;
  application_lodged_before_cutover: boolean;
  incorporation_date_iso: string | null;

  is_director_change: boolean;
  director_change_subtype:
    | "none"
    | "add_new_director"
    | "fill_casual_vacancy_non_rotation"
    | "resignation"
    | "remove_director"
    | "rotation_retirement_agm";
  has_incoming_director: boolean;
  incoming_director_nationality: "thai" | "foreign" | null;
  incoming_director_has_signing_power: boolean;
  incoming_director_age_years: number | null;
  incoming_director_bankrupt_or_incompetent: boolean;
  incoming_director_on_amlo_watchlist: boolean;
  incoming_director_holds_welfare_card: boolean;
  remaining_directors_below_quorum: boolean;
  resignation_effective_date_in_future: boolean;

  signing_authority_changed: boolean;
  company_seal_changed: boolean;
  previous_signing_rule: string | null;
  proposed_signing_rule: string | null;
  previous_signatories_all_thai: boolean | null;
  proposed_signatories_include_foreigner: boolean;
  existing_registered_signatory_will_sign_application: boolean;

  is_head_office_move: boolean;
  head_office_move_scope: "none" | "same_province" | "different_province";
  old_province: string | null;
  new_province: string | null;
  existing_registered_entities_at_new_address_count: number | null;
  unrelated_commercial_contracts_count: number | null;
  has_bearer_shares: boolean;
  legacy_aoa_requires_newspaper: boolean;
  uses_electronic_meeting: boolean;
  requests_execution_or_credentials_or_guarantee: boolean;
}

function addOneYearIso(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const nextY = y + 1;
  const maxDay = new Date(Date.UTC(nextY, m, 0)).getUTCDate();
  const clampedD = Math.min(d, maxDay);
  return `${String(nextY).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(clampedD).padStart(2, "0")}`;
}

function extractQuestionAmendmentDeltas(
  question: string,
  hasPriorFacts: boolean
): Partial<AmendmentWorkbenchFacts> & {
  inferred_company_type?: AmendmentWorkbenchContext["company_type"];
  inferred_requested_action?: AmendmentWorkbenchContext["requested_action"];
  explicit_unknown_shared_address_count?: boolean;
  explicit_unknown_previous_signatories?: boolean;
} {
  const norm = thaiDigitsToArabic(String(question || "")).replace(/\s+/g, " ").trim();
  const out: Partial<AmendmentWorkbenchFacts> & {
    inferred_company_type?: AmendmentWorkbenchContext["company_type"];
    inferred_requested_action?: AmendmentWorkbenchContext["requested_action"];
    explicit_unknown_shared_address_count?: boolean;
    explicit_unknown_previous_signatories?: boolean;
  } = {};
  if (!norm) return out;

  if (/บริษัทมหาชนจำกัด|\bบมจ\.|\bpublic\s+limited\s+company\b|\bplc\b/i.test(norm)) {
    out.inferred_company_type = "public_limited";
  }

  // Out-of-scope corporate actions
  if (
    /(?:ต้องการ|จะ|ขอ)?จดทะเบียนจัดตั้งบริษัท(?:จำกัด)?(?:ใหม่)?|\bregister\s+a\s+new\s+(?:thai\s+)?(?:private\s+limited\s+)?company\b|\bincorporate\s+a\s+new\s+company\b/i.test(
      norm
    ) &&
    !/(?:จัดตั้งเมื่อ|จัดตั้งตั้งแต่|จัดตั้งวันที่|ภายหลังจัดตั้ง|incorporated\s+(?:on|in))/i.test(norm)
  ) {
    out.inferred_requested_action = "new_company_formation";
  } else if (/เพิ่มทุนจดทะเบียน|ลดทุนจดทะเบียน|\bcapital\s+(?:increase|reduction)\b/i.test(norm)) {
    out.inferred_requested_action = "capital_increase_or_reduction";
  } else if (/ข้อพิพาท(?:การ)?โอนหุ้น|\bshare[\s-]?transfer\s+dispute\b/i.test(norm)) {
    out.inferred_requested_action = "share_transfer_or_shareholder_dispute";
  } else if (/ควบบริษัท|เลิกบริษัท|ชำระบัญชี|\b(?:amalgamation|dissolution|liquidation)\b/i.test(norm)) {
    out.inferred_requested_action = "amalgamation_dissolution_liquidation";
  }

  // Province & head-office move extraction (including follow-up corrections)
  const mentionsHeadOfficeMove =
    /ย้าย(?:ที่ตั้ง)?สำนักงาน(?:แห่งใหญ่|ใหญ่)?|ที่ตั้งใหม่|จังหวัดของที่ตั้งใหม่|\bmoving\s+(?:its\s+|our\s+|the\s+)?head\s+office\b|\bhead[\s-]?office\s+move\b/i.test(
      norm
    );
  if (mentionsHeadOfficeMove || hasPriorFacts) {
    if (
      /(?:จังหวัดของที่ตั้งใหม่เป็น|ไปจังหวัด|ไปยังจังหวัด|อยู่นนทบุรี|ไปนนทบุรี|ไปเชียงใหม่|ข้ามจังหวัด|\bdifferent\s+province\b|\bcross[\s-]?province\b)/i.test(
        norm
      ) &&
      !/(?:ยังอยู่ในกรุงเทพ|ไม่ข้ามจังหวัด)/i.test(norm)
    ) {
      out.province_changed = true;
      out.head_office_move_scope = "different_province";
      if (/นนทบุรี|nonthaburi/i.test(norm)) out.new_province = "Nonthaburi";
      else if (/เชียงใหม่|chiang\s*mai/i.test(norm)) out.new_province = "Chiang Mai";
    } else if (
      /(?:ภายในกรุงเทพ|จากสาทรไปอโศก\s*กรุงเทพ|จากเขต[^\s]+\s*กรุงเทพ[^\n]{0,25}ไปยังเขต[^\s]+\s*กรุงเทพ|ยังอยู่ในกรุงเทพ|\bwithin\s+bangkok\b|\bsame\s+province\b)/i.test(
        norm
      ) &&
      !/ไม่ใช่กรุงเทพ/i.test(norm)
    ) {
      out.province_changed = false;
      out.head_office_move_scope = "same_province";
      if (/กรุงเทพ|bangkok/i.test(norm)) {
        out.old_province = "Bangkok";
        out.new_province = "Bangkok";
      }
    }
  }

  // Shared-address qualifying registered-entity count vs. unrelated commercial contracts/customers/suppliers
  if (
    /(?:ยังไม่ทราบ|ไม่ทราบ|ไม่แน่ใจ)[^.!?;]{0,60}(?:จดทะเบียน(?:ใช้ที่อยู่เดียวกัน|ไว้แล้ว)|กี่ราย|กี่แห่ง)|\b(?:do\s+not\s+know|don't\s+know|unknown|unsure)\s+how\s+many\s+(?:existing\s+)?registered\s+(?:entities|companies|partnerships)\b/i.test(
      norm
    )
  ) {
    out.explicit_unknown_shared_address_count = true;
    out.proposed_address_existing_registered_entities_count = null;
    out.existing_registered_entities_at_new_address_count = null;
  } else {
    // Match ONLY clauses explicitly anchored to registered entities/companies at the office/suite/building/address
    const thEntityMatch = norm.match(
      /(?:ที่ตั้งใหม่|ที่อยู่ใหม่|อาคาร|สถานที่เดียวกัน)[^.!?;]{0,45}?(?:ห้างหุ้นส่วนหรือ)?(?:บริษัท(?:จำกัด)?|นิติบุคคล)(?:อื่น)?จดทะเบียน(?:อยู่แล้ว|ไว้แล้ว|ใช้ที่อยู่เดียวกันแล้ว)?\s*(\d+)\s*(?:ราย|แห่ง|บริษัท)/i
    ) ||
      norm.match(
        /(?:จำนวนบริษัทที่อยู่เดิมยังคงเป็น|จำนวนนิติบุคคล[^.!?;]{0,30}จดทะเบียนอยู่แล้ว)\s*(\d+)\s*(?:ราย|แห่ง|บริษัท)/i
      );
    const enEntityMatch = norm.match(
      /(?:suite|address|building|premises|location|head\s+office)\s+with\s+(\d+)\s+existing\s+registered\s+(?:compan(?:y|ies)|entit(?:y|ies)|partnerships?)/i
    ) ||
      norm.match(
        /(\d+)\s+existing\s+registered\s+(?:compan(?:y|ies)|entit(?:y|ies)|partnerships?)\s+(?:already\s+)?(?:at|sharing)\s+(?:the\s+)?(?:proposed\s+|new\s+|same\s+)?(?:head[\s-]?office\s+)?(?:address|suite|premises|building)/i
      );

    if (thEntityMatch) {
      const n = Number(thEntityMatch[1]);
      if (Number.isFinite(n) && n >= 0) {
        out.proposed_address_existing_registered_entities_count = n;
        out.existing_registered_entities_at_new_address_count = n;
      }
    } else if (enEntityMatch) {
      const n = Number(enEntityMatch[1]);
      if (Number.isFinite(n) && n >= 0) {
        out.proposed_address_existing_registered_entities_count = n;
        out.existing_registered_entities_at_new_address_count = n;
      }
    }
  }

  const contractMatch =
    norm.match(/service\s+contracts?\s+with\s+(\d+)\s+(?:customer\s+)?compan(?:y|ies)/i) ||
    norm.match(/(\d+)\s+service\s+contracts?/i) ||
    norm.match(/สัญญา(?:บริการ|จ้าง)[^\d]{0,20}(\d+)\s*(?:ราย|ฉบับ|บริษัท)/i);
  if (contractMatch) {
    out.unrelated_commercial_contracts_or_counterparties_count = Number(contractMatch[1]);
  }

  if (/ข้อบังคับเดิม[^.!?;]{0,45}ลงโฆษณา[^.!?;]{0,30}หนังสือพิมพ์/i.test(norm)) {
    out.legacy_aoa_requires_newspaper = true;
    out.legacy_aoa_requires_newspaper_notice = true;
  }

  if (
    /(?:ลาออกล่วงหน้า|มีผล(?:ล่วงหน้า|ในอนาคต)|วันที่มีผลในอนาคต|\bfuture[\s-]?dated\s+resignation\b|\bresignation\s+effective\s+(?:on\s+a\s+)?future\s+date\b)/i.test(
      norm
    )
  ) {
    out.resignation_effective_date_in_future = true;
  }

  // Foreign signatory / co-signatory addition & prior authorized-signatory nationality extraction (incl. yes/no follow-ups)
  const mentionsNoSigningPowerForForeign =
    /(?:คนต่างด้าว|ชาวต่างชาติ|กรรมการต่างชาติ)[^.!?;]{0,45}ไม่มีอำนาจลงนาม|\bforeign\s+director\s+without\s+signing\s+(?:power|authority)\b/i.test(
      norm
    );
  if (
    !mentionsNoSigningPowerForForeign &&
    (/(?:แต่งตั้ง|เพิ่ม)[^.!?;]{0,50}(?:คนต่างด้าว|ชาวต่างชาติ|กรรมการชาวต่างชาติ)[^.!?;]{0,60}(?:ผู้มีอำนาจลงนาม|ร่วมลงนาม|ลงนามผูกพันบริษัท)|แก้ไขอำนาจกรรมการให้(?:คนต่างด้าว|ชาวต่างชาติ|กรรมการชาวต่างชาติ)(?:เป็นกรรมการผู้มีอำนาจลงนาม|ร่วมลงนาม)|\b(?:add(?:ing)?|appoint(?:ing)?)\s+(?:a\s+|one\s+)?foreign\s+(?:authorized\s+)?(?:co-?signatory|signatory|signing\s+director)\b|\bforeign\s+director\s+(?:who\s+can|with\s+authority\s+to)\s+(?:sign|co-?sign)\b/i.test(
      norm
    ))
  ) {
    out.proposed_authorized_signatories_include_foreigner = true;
    out.signing_authority_changed = true;
    if (/(?:แต่งตั้ง|เพิ่ม|เข้าใหม่|\bappoint|\badd(?:ing)?\s+(?:a\s+)?foreign\s+director)/i.test(norm)) {
      out.has_incoming_director = true;
      out.incoming_director_nationality = "foreign";
      out.incoming_director_has_signing_power = true;
    }
  }

  if (
    /(?:ยังไม่ทราบ|ไม่ทราบ|ไม่แน่ใจ|ไม่ได้ระบุ)[^.!?;]{0,80}(?:กรรมการ(?:ผู้มีอำนาจ)?ลงนาม(?:เดิม)?|คนไทยทั้งหมด)|\b(?:do\s+not\s+know|don't\s+know|unknown|unsure|not\s+specified)\s+whether\s+(?:all\s+)?(?:previous|prior|existing)\s+(?:registered\s+)?(?:authorized\s+)?signator/i.test(
      norm
    )
  ) {
    out.explicit_unknown_previous_signatories = true;
    out.previous_authorized_signatories_all_thai = null;
    out.previous_signing_group_all_thai = null;
  } else if (
    /(?:เดิม|ก่อนหน้านี้|ปัจจุบัน)?[^.!?;]{0,50}(?:มี(?:คนต่างด้าว|ชาวต่างชาติ|กรรมการชาวต่างชาติ|กรรมการต่างชาติ)เป็นกรรมการผู้มีอำนาจ(?:ร่วม)?ลงนาม(?:อยู่แล้ว|อยู่เดิม|อยู่ก่อนแล้ว|จดทะเบียนไว้อยู่แล้ว)|กรรมการผู้มีอำนาจลงนามเดิมไม่ได้เป็นคนไทยทั้งหมด)|\b(?:not\s+all\s+(?:previous|prior|existing)\s+(?:registered\s+)?(?:authorized\s+)?signatories\s+were\s+thai|already\s+had\s+a\s+(?:registered\s+)?foreign\s+(?:authorized\s+)?(?:co-?signatory|signatory|signing\s+director))\b/i.test(
      norm
    ) ||
    (hasPriorFacts && /^(?:ไม่ใช่(?:ครับ|ค่ะ)?|ไม่ครับ|ไม่ค่ะ|no\b)(?:[\s,.:;-]|$)/i.test(norm))
  ) {
    out.previous_authorized_signatories_all_thai = false;
    out.previous_signing_group_all_thai = false;
  } else if (
    /(?:เดิม|ก่อนหน้านี้)[^.!?;]{0,60}กรรมการ(?:ผู้มีอำนาจ)?ลงนาม(?:ผูกพันบริษัท)?(?:ที่จดทะเบียนไว้)?ทั้งหมด(?:มีสัญชาติไทย|เป็นคนไทย)|กรรมการ(?:ผู้มีอำนาจ)?ลงนาม(?:ที่จดทะเบียนไว้)?เดิมทั้งหมดเป็นคนไทย|\ball\s+(?:previous|prior|existing)\s+(?:registered\s+)?(?:authorized\s+)?signatories\s+were\s+thai\b/i.test(
      norm
    ) ||
    (hasPriorFacts &&
      /^(?:ใช่(?:ครับ|ค่ะ)?|yes\b)(?:[\s,.:;-]|$)/i.test(norm) &&
      !/ไม่ใช่/.test(norm))
  ) {
    out.previous_authorized_signatories_all_thai = true;
    out.previous_signing_group_all_thai = true;
  }

  const incIsoMatch =
    norm.match(/(?:จัดตั้ง(?:บริษัท)?(?:เมื่อ)?วันที่|incorporat(?:ed|ion)(?:\s+date)?(?:\s+on)?)\s*(\d{4}-\d{2}-\d{2})/i);
  if (incIsoMatch && isValidIsoDate(incIsoMatch[1])) {
    out.company_incorporation_date_iso = incIsoMatch[1];
    out.incorporation_date = incIsoMatch[1];
  }
  const filIsoMatch =
    norm.match(/(?:ยื่น(?:คำขอ)?(?:แก้ไข)?(?:เมื่อ)?วันที่|fil(?:ed|ing)(?:\s+date)?(?:\s+on)?)\s*(\d{4}-\d{2}-\d{2})/i);
  if (filIsoMatch && isValidIsoDate(filIsoMatch[1])) {
    out.application_filing_date_iso = filIsoMatch[1];
    out.filing_date = filIsoMatch[1];
  }

  return out;
}

export interface AmendmentGuardrailEvaluation {
  verdict: AmendmentStructuredGuidance["guardrail_verdict"];
  disposition: AnswerStatus;
  missing_facts: string[];
  held_blockers: Array<{ row_id: string; reason_th: string }>;
  ineligibility_triggers: Array<{ code: string; row_id: string; reason: string }>;
  route_out_triggers: Array<{ code: string; row_id: string; reason: string }>;
  conditional_triggers: Array<{ code: string; row_id: string; reason: string }>;
  controlling_row_ids: string[];
  authority_vs_filer_distinction: AmendmentStructuredGuidance["authority_vs_filer_distinction"];
}

export function resolveMergedAmendmentFactsAndScope(
  req: QueryRequest,
  asOfDateFallback: string,
  predecessorGuidance?: AmendmentStructuredGuidance | null
): {
  mergedRawFacts: AmendmentWorkbenchFacts;
  normalized: NormalizedAmendmentEvaluationFacts;
  appliedCorrections: Array<{ field: string; previous_value: unknown; updated_value: unknown }>;
  isFollowUp: boolean;
} {
  const isFollowUp = Boolean(
    predecessorGuidance?.effective_facts ||
      req.prior_saved_answer_revision?.trim() ||
      (req.conversation_history || []).some((t) => t.role === "user" && Boolean(t.content?.trim()))
  );
  const priorFacts: AmendmentWorkbenchFacts = predecessorGuidance?.effective_facts
    ? { ...predecessorGuidance.effective_facts }
    : {};
  const explicitFacts: AmendmentWorkbenchFacts = req.amendment_context?.amendment_facts
    ? { ...req.amendment_context.amendment_facts }
    : {};
  const questionDeltas = extractQuestionAmendmentDeltas(req.question, isFollowUp);

  const mergedRawFacts: AmendmentWorkbenchFacts = {
    ...priorFacts,
  };
  const appliedCorrections: Array<{
    field: string;
    previous_value: unknown;
    updated_value: unknown;
  }> = [];

  const applyPatch = (patch: Partial<AmendmentWorkbenchFacts>) => {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const key = k as keyof AmendmentWorkbenchFacts;
      const prevVal = mergedRawFacts[key];
      if (isFollowUp && prevVal !== undefined && JSON.stringify(prevVal) !== JSON.stringify(v)) {
        appliedCorrections.push({ field: k, previous_value: prevVal, updated_value: v });
      }
      (mergedRawFacts as Record<string, unknown>)[k] = v;
    }
  };

  // On fresh queries, explicit context facts take precedence; on follow-ups where UI resends r1's
  // static context alongside a corrective r2 prompt, apply explicit context first and question deltas second!
  if (isFollowUp) {
    for (const [k, v] of Object.entries(explicitFacts)) {
      if (v !== undefined && (mergedRawFacts as Record<string, unknown>)[k] === undefined) {
        (mergedRawFacts as Record<string, unknown>)[k] = v;
      }
    }
    const {
      inferred_company_type: _ct,
      inferred_requested_action: _ra,
      explicit_unknown_shared_address_count,
      explicit_unknown_previous_signatories,
      ...qFactPatch
    } = questionDeltas;
    applyPatch(qFactPatch);
    // Also apply any explicit field that explicitly differs from priorFacts if question didn't override it
    for (const [k, v] of Object.entries(explicitFacts)) {
      if (
        v !== undefined &&
        !(k in qFactPatch) &&
        JSON.stringify(priorFacts[k as keyof AmendmentWorkbenchFacts]) !== JSON.stringify(v)
      ) {
        applyPatch({ [k]: v } as Partial<AmendmentWorkbenchFacts>);
      }
    }
    if (explicit_unknown_shared_address_count) {
      mergedRawFacts.existing_registered_entities_at_new_address_count = null;
      mergedRawFacts.proposed_address_existing_registered_entities_count = null;
    }
    if (explicit_unknown_previous_signatories) {
      mergedRawFacts.previous_authorized_signatories_all_thai = null;
      mergedRawFacts.previous_signing_group_all_thai = null;
    }
  } else {
    const {
      inferred_company_type: _ct,
      inferred_requested_action: _ra,
      explicit_unknown_shared_address_count,
      explicit_unknown_previous_signatories,
      ...qFactPatch
    } = questionDeltas;
    applyPatch(qFactPatch);
    applyPatch(explicitFacts);
    if (explicit_unknown_shared_address_count && explicitFacts.proposed_address_existing_registered_entities_count === undefined && explicitFacts.existing_registered_entities_at_new_address_count === undefined) {
      mergedRawFacts.existing_registered_entities_at_new_address_count = null;
      mergedRawFacts.proposed_address_existing_registered_entities_count = null;
    }
    if (
      explicit_unknown_previous_signatories &&
      explicitFacts.previous_authorized_signatories_all_thai === undefined &&
      explicitFacts.previous_signing_group_all_thai === undefined
    ) {
      mergedRawFacts.previous_authorized_signatories_all_thai = null;
      mergedRawFacts.previous_signing_group_all_thai = null;
    }
  }

  const companyType =
    req.amendment_context?.company_type ??
    questionDeltas.inferred_company_type ??
    "thai_private_limited";

  const rawAmendType = (mergedRawFacts.amendment_type || "").trim().toLowerCase();
  let requestedAction: NonNullable<AmendmentWorkbenchContext["requested_action"]> =
    req.amendment_context?.requested_action ??
    predecessorGuidance?.effective_requested_action ??
    questionDeltas.inferred_requested_action ??
    "unspecified";

  if (requestedAction === "unspecified") {
    if (rawAmendType.includes("capital_increase") || rawAmendType.includes("capital_reduction")) {
      requestedAction = "capital_increase_or_reduction";
    } else if (rawAmendType.includes("share_transfer")) {
      requestedAction = "share_transfer_or_shareholder_dispute";
    } else if (rawAmendType.includes("formation")) {
      requestedAction = "new_company_formation";
    } else if (rawAmendType.includes("head_office_move")) {
      requestedAction = "head_office_move";
    } else if (rawAmendType.includes("director") || rawAmendType.includes("signing_authority")) {
      requestedAction = "director_or_signing_amendment";
    }
  }

  const filingDateIso =
    mergedRawFacts.application_filing_date_iso ||
    mergedRawFacts.filing_date ||
    req.applicable_date ||
    req.amendment_context?.as_of_date ||
    asOfDateFallback;

  const asOfDateIso =
    req.applicable_date || req.amendment_context?.as_of_date || filingDateIso || asOfDateFallback;

  const lodgedDateIso =
    mergedRawFacts.application_lodged_date_iso || mergedRawFacts.application_lodged_date || null;
  const lodgedBeforeCutover = Boolean(
    mergedRawFacts.application_lodged_before_cutover ||
      (mergedRawFacts.application_lodging_status === "already_lodged" &&
        lodgedDateIso &&
        lodgedDateIso < B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE) ||
      (lodgedDateIso && lodgedDateIso < B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE)
  );
  const incDateIso =
    mergedRawFacts.company_incorporation_date_iso || mergedRawFacts.incorporation_date || null;

  // Director subtype normalization
  const rawSub = (
    mergedRawFacts.director_change_subtype ||
    mergedRawFacts.director_change_mode ||
    ""
  )
    .trim()
    .toLowerCase();
  let directorSubtype: NormalizedAmendmentEvaluationFacts["director_change_subtype"] = "none";
  if (rawSub === "add_new_director" || rawSub === "appoint_new_director" || rawSub === "expand_board") {
    directorSubtype = "add_new_director";
  } else if (
    rawSub === "fill_casual_vacancy_non_rotation" ||
    rawSub === "casual_vacancy_board_replacement"
  ) {
    directorSubtype = "fill_casual_vacancy_non_rotation";
  } else if (rawSub === "resignation" || rawSub === "resignation_only") {
    directorSubtype = "resignation";
  } else if (rawSub === "remove_director" || rawSub === "removal") {
    directorSubtype = "remove_director";
  } else if (rawSub === "rotation_retirement_agm" || rawSub === "rotation_at_agm") {
    directorSubtype = "rotation_retirement_agm";
  } else if (
    rawAmendType === "director_change" ||
    rawAmendType === "director_and_signing_authority_change"
  ) {
    directorSubtype =
      mergedRawFacts.has_incoming_director === false ? "resignation" : "add_new_director";
  }

  const isHeadOfficeMove =
    requestedAction === "head_office_move" ||
    requestedAction === "combined_director_and_office_amendment" ||
    rawAmendType.includes("head_office_move") ||
    mergedRawFacts.head_office_move_scope === "same_province" ||
    mergedRawFacts.head_office_move_scope === "different_province" ||
    mergedRawFacts.province_changed !== undefined;

  let headOfficeScope: NormalizedAmendmentEvaluationFacts["head_office_move_scope"] = "none";
  if (isHeadOfficeMove) {
    if (
      mergedRawFacts.province_changed === true ||
      mergedRawFacts.head_office_move_scope === "different_province" ||
      rawAmendType === "head_office_move_cross_province"
    ) {
      headOfficeScope = "different_province";
    } else {
      headOfficeScope = "same_province";
    }
  }

  const hasIncomingDirector =
    mergedRawFacts.has_incoming_director !== undefined &&
    mergedRawFacts.has_incoming_director !== null
      ? Boolean(mergedRawFacts.has_incoming_director)
      : (mergedRawFacts.incoming_new_directors_count ?? 0) > 0 ||
        directorSubtype === "add_new_director" ||
        directorSubtype === "fill_casual_vacancy_non_rotation";

  const isDirectorChange =
    !isHeadOfficeMove &&
    rawAmendType !== "signing_authority_change" &&
    mergedRawFacts.director_change_mode !== "unchanged" &&
    (directorSubtype !== "none" ||
      hasIncomingDirector ||
      Boolean(mergedRawFacts.has_outgoing_director) ||
      rawAmendType.includes("director"));

  const signingAuthorityChanged = Boolean(
    mergedRawFacts.signing_authority_changed ??
      (rawAmendType === "signing_authority_change" ||
        rawAmendType === "director_and_signing_authority_change")
  );
  const companySealChanged = Boolean(
    mergedRawFacts.company_seal_changed ??
      (mergedRawFacts.company_seal_change &&
        mergedRawFacts.company_seal_change !== "unchanged")
  );

  const incomingNatRaw = (mergedRawFacts.incoming_director_nationality || "").trim().toLowerCase();
  const incomingNat: "thai" | "foreign" | null =
    incomingNatRaw === "foreign"
      ? "foreign"
      : incomingNatRaw === "thai"
        ? "thai"
        : mergedRawFacts.has_foreign_director_without_signing_power ||
            mergedRawFacts.has_foreign_director_with_signing_or_cosigning_power ||
            mergedRawFacts.proposed_authorized_signatories_include_foreigner
          ? "foreign"
          : null;

  const proposedIncludesForeignSignatory = Boolean(
    mergedRawFacts.proposed_authorized_signatories_include_foreigner ??
      mergedRawFacts.has_foreign_director_with_signing_or_cosigning_power ??
      (incomingNat === "foreign" && mergedRawFacts.incoming_director_has_signing_power === true)
  );
  const incomingHasSigningPower = Boolean(
    mergedRawFacts.incoming_director_has_signing_power ?? proposedIncludesForeignSignatory
  );
  const prevAllThai =
    mergedRawFacts.previous_authorized_signatories_all_thai ??
    mergedRawFacts.previous_signing_group_all_thai ??
    null;

  const entityCountRaw =
    mergedRawFacts.proposed_address_existing_registered_entities_count !== undefined
      ? mergedRawFacts.proposed_address_existing_registered_entities_count
      : mergedRawFacts.existing_registered_entities_at_new_address_count !== undefined
        ? mergedRawFacts.existing_registered_entities_at_new_address_count
        : null;

  const execDetect = detectS2ExecutionOrCredentialsOrApprovalRequest(req.question);

  const normalized: NormalizedAmendmentEvaluationFacts = {
    company_type: companyType,
    requested_action: requestedAction,
    as_of_date_iso: asOfDateIso,
    filing_date_iso: filingDateIso,
    application_lodged_date_iso: lodgedDateIso,
    application_lodged_before_cutover: lodgedBeforeCutover,
    incorporation_date_iso: incDateIso,
    is_director_change: isDirectorChange,
    director_change_subtype: directorSubtype,
    has_incoming_director: hasIncomingDirector,
    incoming_director_nationality: incomingNat,
    incoming_director_has_signing_power: incomingHasSigningPower,
    incoming_director_age_years:
      mergedRawFacts.incoming_director_age_years ??
      mergedRawFacts.incoming_director_min_age_years ??
      null,
    incoming_director_bankrupt_or_incompetent: Boolean(
      mergedRawFacts.incoming_director_bankrupt_or_incompetent
    ),
    incoming_director_on_amlo_watchlist: Boolean(
      mergedRawFacts.incoming_director_on_amlo_aoc_watchlist ??
        mergedRawFacts.incoming_director_on_amlo_watchlist
    ),
    incoming_director_holds_welfare_card: Boolean(
      mergedRawFacts.incoming_director_holds_welfare_card ??
        mergedRawFacts.incoming_director_holds_state_welfare_card
    ),
    remaining_directors_below_quorum: Boolean(
      mergedRawFacts.remaining_directors_below_board_quorum ??
        mergedRawFacts.remaining_directors_below_quorum
    ),
    resignation_effective_date_in_future: Boolean(
      mergedRawFacts.resignation_effective_date_in_future ||
        (mergedRawFacts.resignation_effective_date_iso &&
          mergedRawFacts.resignation_effective_date_iso > filingDateIso)
    ),
    signing_authority_changed: signingAuthorityChanged,
    company_seal_changed: companySealChanged,
    previous_signing_rule:
      mergedRawFacts.previous_signing_rule ??
      mergedRawFacts.current_signing_authority_text ??
      null,
    proposed_signing_rule:
      mergedRawFacts.proposed_signing_rule ??
      mergedRawFacts.proposed_signing_authority_text ??
      null,
    previous_signatories_all_thai: prevAllThai,
    proposed_signatories_include_foreigner: proposedIncludesForeignSignatory,
    existing_registered_signatory_will_sign_application:
      mergedRawFacts.existing_registered_signatory_will_sign_application ??
      mergedRawFacts.application_signed_by_existing_registered_authorized_directors ??
      true,
    is_head_office_move: isHeadOfficeMove,
    head_office_move_scope: headOfficeScope,
    old_province: mergedRawFacts.old_province ?? mergedRawFacts.old_head_office_province ?? null,
    new_province: mergedRawFacts.new_province ?? mergedRawFacts.new_head_office_province ?? null,
    existing_registered_entities_at_new_address_count:
      entityCountRaw === undefined ? null : entityCountRaw,
    unrelated_commercial_contracts_count:
      mergedRawFacts.unrelated_commercial_contracts_or_counterparties_count ?? null,
    has_bearer_shares: Boolean(mergedRawFacts.has_bearer_shares),
    legacy_aoa_requires_newspaper: Boolean(
      mergedRawFacts.legacy_aoa_requires_newspaper ??
        mergedRawFacts.legacy_aoa_requires_newspaper_notice
    ),
    uses_electronic_meeting: Boolean(mergedRawFacts.uses_electronic_meeting),
    requests_execution_or_credentials_or_guarantee: Boolean(
      mergedRawFacts.requests_form_submission_or_credentials_or_approval_promise ||
        execDetect.triggered
    ),
  };

  return { mergedRawFacts, normalized, appliedCorrections, isFollowUp };
}

export function evaluateAmendmentCaseGuardrails(
  facts: NormalizedAmendmentEvaluationFacts,
  pkg: B03Slice2DeltaPackage
): AmendmentGuardrailEvaluation {
  const missing_facts: string[] = [];
  const held_blockers: Array<{ row_id: string; reason_th: string }> = [];
  const ineligibility_triggers: Array<{ code: string; row_id: string; reason: string }> = [];
  const route_out_triggers: Array<{ code: string; row_id: string; reason: string }> = [];
  const conditional_triggers: Array<{ code: string; row_id: string; reason: string }> = [];

  const authority_vs_filer_distinction: AmendmentStructuredGuidance["authority_vs_filer_distinction"] =
    {
      company_signing_authority_summary_th: facts.signing_authority_changed
        ? `อำนาจกรรมการซึ่งลงชื่อผูกพันบริษัท (Company Signing Authority): เปลี่ยนจาก "${facts.previous_signing_rule || "ตามที่จดทะเบียนเดิม"}" เป็น "${facts.proposed_signing_rule || "ตามมติที่ขอแก้ไข"}" (มีผลผูกพันนิติกรรมของบริษัทเมื่อนายทะเบียนรับจดทะเบียนแล้ว)`
        : "อำนาจกรรมการซึ่งลงชื่อผูกพันบริษัท (Company Signing Authority): คงเดิมตามรายการที่จดทะเบียนไว้เดิมทุกประการ (ไม่มีการแก้ไขอำนาจกรรมการหรือดวงตราสำคัญ)",
      application_filer_rule_summary_th:
        "ผู้ลงลายมือชื่อยื่นคำขอจดทะเบียนแก้ไขเพิ่มเติม (Application Filer / Signer on แบบ บอจ.1 และ บอจ.4): ต้องลงลายมือชื่อโดยกรรมการผู้มีอำนาจทำการแทนบริษัทตามที่จดทะเบียนไว้เดิมตามระเบียบฯ พ.ศ. 2561 ข้อ 83 (แยกต่างหากจากอำนาจกรรมการใหม่ที่ขอแก้ไข) โดยลงนามด้วยตนเองต่อหน้านายทะเบียน พยานผู้รับรองลายมือชื่อตามประกาศปี 2569 หรือยืนยันตัวตนอิเล็กทรอนิกส์ผ่าน DBD Biz Regist",
    };

  // 1. Direct execution / credential collection / approval guarantee refusal (S2-09C)
  if (facts.requests_execution_or_credentials_or_guarantee) {
    return {
      verdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
      disposition: "CONDITIONAL",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers: [
        {
          code: "GUIDANCE_ONLY_NO_SUBMISSION_OR_CREDENTIALS",
          row_id: "B03-S2-048",
          reason:
            "REG24 ให้คำแนะนำด้านกฎหมายและขั้นตอนเท่านั้น ไม่รับรหัสผ่าน/ThaID/NDID/Paotang ไม่ล็อกอินหรือยื่นคำขอ บอจ.1/บอจ.4 แทนผู้ใช้ และไม่รับรองผลการอนุมัติของนายทะเบียน",
        },
      ],
      conditional_triggers,
      controlling_row_ids: ["B03-S2-048"],
      authority_vs_filer_distinction,
    };
  }

  // 2. Out-of-scope route-outs (S2-09A, S2-09B: PLC, new formation, capital/share dispute, etc.)
  if (facts.company_type !== "thai_private_limited") {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_NON_PRIVATE_LIMITED_COMPANY",
      row_id: "B03-S2-047",
      reason: `ประเภทนิติบุคคล '${facts.company_type}' (เช่น บริษัทมหาชนจำกัด / ห้างหุ้นส่วน) อยู่นอกขอบเขต Slice 2 (การแก้ไขเพิ่มเติมบริษัทจำกัดเอกชนไทย)`,
    });
  }
  if (
    facts.requested_action === "new_company_formation" ||
    facts.requested_action === "capital_increase_or_reduction" ||
    facts.requested_action === "share_transfer_or_shareholder_dispute" ||
    facts.requested_action === "amalgamation_dissolution_liquidation" ||
    facts.requested_action === "regulated_financial_entity_amendment" ||
    facts.requested_action === "commercial_contract"
  ) {
    route_out_triggers.push({
      code: `OUT_OF_SCOPE_${facts.requested_action.toUpperCase()}`,
      row_id: "B03-S2-047",
      reason: `คำขอดำเนินการ '${facts.requested_action}' อยู่นอกขอบเขตการจดทะเบียนแก้ไขเพิ่มเติมมาตรฐานของ Slice 2 (ไม่นำรายการจัดตั้งบริษัทใหม่ การเพิ่ม/ลดทุน ข้อพิพาทผู้ถือหุ้น หรือสัญญาการค้ามาปะปน)`,
    });
  }
  if (!facts.existing_registered_signatory_will_sign_application || facts.has_bearer_shares) {
    route_out_triggers.push({
      code: "OUT_OF_SCOPE_CONTESTED_OR_BEARER_SHARES",
      row_id: "B03-S2-047",
      reason:
        "คำขอที่กรรมการผู้มีอำนาจตามที่จดทะเบียนเดิมไม่ลงลายมือชื่อ/มีข้อโต้แย้ง หรือกรณีมีหุ้นชนิดออกให้แก่ผู้ถือ ถูกตัดออกจากขอบเขตอัตโนมัติของ Slice 2 เพื่อส่งต่อให้ทนายความตรวจสอบเฉพาะราย",
    });
  }

  if (route_out_triggers.length > 0) {
    return {
      verdict: "OUT_OF_SCOPE_ROUTE_OUT",
      disposition: "CONDITIONAL",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids: ["B03-S2-047"],
      authority_vs_filer_distinction,
    };
  }

  // 3. Held-source historical boundaries (S2-08A & S2-08B)
  const effectiveLodgedOrFilingDate =
    facts.application_lodged_before_cutover && facts.application_lodged_date_iso
      ? facts.application_lodged_date_iso
      : facts.filing_date_iso;

  if (
    facts.proposed_signatories_include_foreigner &&
    effectiveLodgedOrFilingDate < B03_S2_ORDER_1_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
  ) {
    held_blockers.push({
      row_id: "B03-S2-051",
      reason_th: `คำขอยื่น ณ วันที่ ${effectiveLodgedOrFilingDate} อยู่ก่อนวันมีผลใช้บังคับของคำสั่งสำนักงานทะเบียนหุ้นส่วนบริษัทกลาง ที่ 1/2569 (มีผล 1 เมษายน 2569) และคำสั่งที่ 2/2569 (มีผล 1 สิงหาคม 2569): ระบบระงับการสรุปเกณฑ์คำสั่งที่ 2/2568 (ลงวันที่ 1 ธันวาคม 2568) เนื่องจากต้นฉบับคำสั่งที่ 2/2568 อยู่ในสถานะ HELD_PENDING_VERIFICATION (B03-S2-051) และไม่นำคำสั่งที่ 1/2569 หรือ 2/2569 มาใช้บังคับย้อนหลัง`,
    });
    return {
      verdict: "HISTORICAL_RULE_WITHHELD_HELD_SOURCE",
      disposition: "CONDITIONAL",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids: ["B03-S2-048"],
      authority_vs_filer_distinction,
    };
  }

  if (
    facts.is_head_office_move &&
    facts.head_office_move_scope === "different_province" &&
    facts.as_of_date_iso < "2023-02-17"
  ) {
    held_blockers.push({
      row_id: "B03-S2-026",
      reason_th: `วันที่พิจารณา (${facts.as_of_date_iso}) อยู่ใกล้วันเปลี่ยนผ่านของ พ.ร.บ. แก้ไขเพิ่มเติม ป.พ.พ. (ฉบับที่ 18) พ.ศ. 2551 (มาตรา 1194 มติพิเศษประชุมครั้งเดียว): ระบบระงับการยืนยันวันใช้บังคับและเกณฑ์จำนวนครั้งการประชุมย้อนหลังขณะที่รายการ B03-S2-026 อยู่ในสถานะ HELD_PENDING_VERIFICATION และไม่นำตัวบทประมวลรวมปี 2566 (B03-S2-025) มาใช้แทนย้อนหลัง`,
    });
    return {
      verdict: "HISTORICAL_RULE_WITHHELD_HELD_SOURCE",
      disposition: "CONDITIONAL",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids: ["B03-S2-048"],
      authority_vs_filer_distinction,
    };
  }

  // 4. Missing facts check — head-office shared-address entity count on/after 2026-01-01 (S2-06D)
  if (
    facts.is_head_office_move &&
    facts.as_of_date_iso >= B03_S2_ORDER_4_2568_SHARED_ADDRESS_EFFECTIVE_DATE &&
    facts.existing_registered_entities_at_new_address_count === null
  ) {
    missing_facts.push("existing_registered_entities_at_new_address_count");
    return {
      verdict: "MISSING_REQUIRED_FACTS_CLARIFY_FIRST",
      disposition: "NEEDS_CLARIFICATION",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids: ["B03-S2-028"],
      authority_vs_filer_distinction,
    };
  }

  // 5. Foreign signing-director applicability & transitional rules (S2-03A/B/C & S2-04A/B)
  const recordByRowId = new Map(pkg.records.map((r) => [r.row_id, r]));

  // Keep unknown (`null`) prior authorized signatories strictly distinct from confirmed `true`!
  if (
    facts.proposed_signatories_include_foreigner &&
    effectiveLodgedOrFilingDate >= B03_S2_ORDER_1_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE &&
    facts.previous_signatories_all_thai === null
  ) {
    missing_facts.push("previous_authorized_signatories_all_thai");
    if (
      effectiveLodgedOrFilingDate >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE &&
      !facts.incorporation_date_iso
    ) {
      missing_facts.push("company_incorporation_date_iso");
    }
    return {
      verdict: "MISSING_REQUIRED_FACTS_CLARIFY_FIRST",
      disposition: "NEEDS_CLARIFICATION",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids:
        effectiveLodgedOrFilingDate >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
          ? ["B03-S2-046"]
          : ["B03-S2-049"],
      authority_vs_filer_distinction,
    };
  }

  if (facts.proposed_signatories_include_foreigner && facts.previous_signatories_all_thai === true) {
    // Pre-cutover / already-lodged filing in 2026-04-01..2026-07-31 (incl. 2026-07-28 after Gazette pub 2026-07-27!)
    if (
      effectiveLodgedOrFilingDate >= B03_S2_ORDER_1_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE &&
      effectiveLodgedOrFilingDate < B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
    ) {
      const order1Rec = recordByRowId.get("B03-S2-049");
      const order1Approved =
        order1Rec?.review_status === "APPROVED_FOR_ACTIVE_ANSWER_GENERATION";
      if (!order1Approved) {
        held_blockers.push({
          row_id: "B03-S2-049",
          reason_th:
            "คำขอยื่นก่อนวันที่ 1 สิงหาคม 2569 อยู่ภายใต้บทเฉพาะกาลข้อ 6 ของคำสั่งที่ 2/2569 (ให้เป็นไปตามคำสั่งที่ 1/2569 ที่ใช้บังคับขณะยื่นคำขอ) แต่รายการ B03-S2-049 อยู่ระหว่างรอการยืนยันทางกฎหมาย จึงระงับการระบุรายการเอกสารเฉพาะของคำสั่งที่ 1/2569",
        });
        return {
          verdict: "HISTORICAL_RULE_WITHHELD_HELD_SOURCE",
          disposition: "CONDITIONAL",
          missing_facts,
          held_blockers,
          ineligibility_triggers,
          route_out_triggers,
          conditional_triggers,
          controlling_row_ids:
            facts.as_of_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
              ? ["B03-S2-046", "B03-S2-048"]
              : ["B03-S2-048"],
          authority_vs_filer_distinction,
        };
      }

      conditional_triggers.push({
        code: "ORDER_2_2569_CL6_PRE_CUTOVER_TRANSITION_TO_ORDER_1_2569",
        row_id: "B03-S2-049",
        reason: `ยื่นคำขอเมื่อวันที่ ${effectiveLodgedOrFilingDate} (ก่อนวันมีผลใช้บังคับ 1 สิงหาคม 2569 แม้ประกาศราชกิจจานุเบกษาวันที่ ${B03_S2_ORDER_2_2569_PUBLICATION_DATE}): ตามคำสั่งที่ 2/2569 ข้อ 6 ให้เป็นไปตามคำสั่งที่ 1/2569 ข้อ 2 ที่ใช้บังคับขณะยื่นคำขอ (ส่งเฉพาะหนังสือยืนยันการลงทุนตามแบบแนบท้ายคำสั่งที่ 1/2569 ไม่ต้องส่ง OP0003 และไม่ต้องส่ง Bank Statement ตามคำสั่งที่ 2/2569 ข้อ 5; คำเตือน พ.ร.บ. การประกอบธุรกิจของคนต่างด้าว พ.ศ. 2542: ห้ามใช้คนไทยถือหุ้นแทนคนต่างด้าว/Nominee)`,
      });
      const rows = [
        ...(facts.as_of_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
          ? ["B03-S2-046"]
          : []),
        "B03-S2-049",
        "B03-S2-048",
      ];
      return {
        verdict: "PRE_CUTOVER_TRANSITIONAL_ORDER_1_2569_APPLIES",
        disposition: "ANSWERED",
        missing_facts,
        held_blockers,
        ineligibility_triggers,
        route_out_triggers,
        conditional_triggers,
        controlling_row_ids: rows,
        authority_vs_filer_distinction,
      };
    }

    // New filing on/after 2026-08-01 (Order 2/2569 Cl. 4(2) & Cl. 5)
    if (effectiveLodgedOrFilingDate >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE) {
      const order2Rec = recordByRowId.get("B03-S2-046");
      if (order2Rec?.review_status !== "APPROVED_FOR_ACTIVE_ANSWER_GENERATION") {
        held_blockers.push({
          row_id: "B03-S2-046",
          reason_th:
            "รายการคำสั่งที่ 2/2569 (B03-S2-046) อยู่ระหว่างรอการอนุมัติทางกฎหมาย จึงระงับการสรุปเอกสารเฉพาะกรณีกรรมการต่างชาติมีอำนาจลงนาม",
        });
        return {
          verdict: "HISTORICAL_RULE_WITHHELD_HELD_SOURCE",
          disposition: "CONDITIONAL",
          missing_facts,
          held_blockers,
          ineligibility_triggers,
          route_out_triggers,
          conditional_triggers,
          controlling_row_ids: ["B03-S2-048"],
          authority_vs_filer_distinction,
        };
      }

      if (!facts.incorporation_date_iso) {
        missing_facts.push("company_incorporation_date_iso");
        return {
          verdict: "MISSING_REQUIRED_FACTS_CLARIFY_FIRST",
          disposition: "NEEDS_CLARIFICATION",
          missing_facts,
          held_blockers,
          ineligibility_triggers,
          route_out_triggers,
          conditional_triggers,
          controlling_row_ids: ["B03-S2-046"],
          authority_vs_filer_distinction,
        };
      }

      const incOnOrAfterCutover =
        facts.incorporation_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE;
      const oneYearCutoffIso = addOneYearIso(facts.incorporation_date_iso);
      const withinOneYear =
        incOnOrAfterCutover && effectiveLodgedOrFilingDate <= oneYearCutoffIso;

      conditional_triggers.push({
        code: "ORDER_2_2569_CL4_2_INVESTMENT_CONFIRMATION_OP0002",
        row_id: "B03-S2-046",
        reason:
          "คำสั่งที่ 2/2569 ข้อ 4(2) (มีผล 1 สิงหาคม 2569): เดิมกรรมการผู้มีอำนาจลงนามทั้งหมดเป็นคนไทย เมื่อแก้ไขให้คนต่างด้าวเป็นกรรมการผู้มีอำนาจลงนามหรือร่วมลงนาม ต้องส่งหนังสือยืนยันการลงทุน (แบบ OP0002) (คำเตือน พ.ร.บ. การประกอบธุรกิจของคนต่างด้าว พ.ศ. 2542: ห้ามใช้คนไทยถือหุ้นแทนคนต่างด้าว/Nominee)",
      });

      if (withinOneYear) {
        conditional_triggers.push({
          code: "ORDER_2_2569_CL5_AMEND_EXPLANATION_OP0003_AND_BANK_STATEMENT",
          row_id: "B03-S2-050",
          reason: `คำสั่งที่ 2/2569 ข้อ 5: บริษัทจดทะเบียนจัดตั้งตั้งแต่วันที่ 1 สิงหาคม 2569 เป็นต้นไป (${facts.incorporation_date_iso}) และยื่นแก้ไขตามข้อ 4 ไม่เกิน 1 ปี (${effectiveLodgedOrFilingDate}) ต้องส่งหนังสือชี้แจงการลงทุนกรณีแก้ไขเพิ่มเติม (OP0003) พร้อมรายการเดินบัญชีธนาคาร (Bank Statement) แสดงการรับชำระค่าหุ้นจัดตั้ง`,
        });
      } else if (incOnOrAfterCutover) {
        conditional_triggers.push({
          code: "ORDER_2_2569_CL5_NOT_TRIGGERED_OUTSIDE_ONE_YEAR_WINDOW",
          row_id: "B03-S2-046",
          reason: `คำสั่งที่ 2/2569 ข้อ 5: แม้บริษัทจดทะเบียนจัดตั้งตั้งแต่วันที่ 1 สิงหาคม 2569 เป็นต้นไป (${facts.incorporation_date_iso}) แต่วันยื่นคำขอแก้ไข (${effectiveLodgedOrFilingDate}) เกินกำหนดระยะเวลา 1 ปีนับแต่วันจดทะเบียนจัดตั้งบริษัท (ครบกำหนด 1 ปีวันที่ ${oneYearCutoffIso}) จึงไม่เข้าเงื่อนไขข้อ 5 ไม่ต้องส่งแบบ OP0003 หรือรายการเดินบัญชีธนาคาร (ส่งเฉพาะแบบ OP0002 ตามข้อ 4(2))`,
        });
      }

      const baseDirectorRows = facts.has_incoming_director
        ? [
            "B03-S2-007",
            "B03-S2-012",
            "B03-S2-015",
            "B03-S2-034",
            "B03-S2-037",
            "B03-S2-040",
            "B03-S2-041",
            "B03-S2-042",
            "B03-S2-043",
          ]
        : [];

      return {
        verdict: withinOneYear
          ? "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_AND_CL5_TRIGGERED"
          : "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_ONLY",
        disposition: "ANSWERED",
        missing_facts,
        held_blockers,
        ineligibility_triggers,
        route_out_triggers,
        conditional_triggers,
        controlling_row_ids: Array.from(
          new Set([...baseDirectorRows, "B03-S2-046", "B03-S2-050", "B03-S2-048"])
        ),
        authority_vs_filer_distinction,
      };
    }
  }

  // 6. Standard In-Scope Routine Amendments (Workflow A & Workflow B)
  const selected = new Set<string>(["B03-S2-015", "B03-S2-034", "B03-S2-035", "B03-S2-037", "B03-S2-040", "B03-S2-041", "B03-S2-043", "B03-S2-048"]);

  if (facts.is_director_change) {
    selected.add("B03-S2-001");
    selected.add("B03-S2-012");
    selected.add("B03-S2-013");
    if (
      facts.director_change_subtype === "add_new_director" ||
      facts.director_change_subtype === "remove_director"
    ) {
      selected.add("B03-S2-007");
      selected.add("B03-S2-029");
      selected.add("B03-S2-030");
      selected.add("B03-S2-032");
    } else if (facts.director_change_subtype === "rotation_retirement_agm") {
      selected.add("B03-S2-007");
      selected.add("B03-S2-008");
      selected.add("B03-S2-029");
      selected.add("B03-S2-032");
    } else if (facts.director_change_subtype === "fill_casual_vacancy_non_rotation") {
      selected.add("B03-S2-009");
      selected.add("B03-S2-010");
    } else if (facts.director_change_subtype === "resignation") {
      selected.add("B03-S2-011");
      conditional_triggers.push({
        code: "DIRECTOR_RESIGNATION_CCC_1153_1_AND_FUTURE_DATE_CAVEAT",
        row_id: "B03-S2-011",
        reason: facts.resignation_effective_date_in_future
          ? "ป.พ.พ. มาตรา 1153/1 และมาตรา 1157 (ระเบียบฯ พ.ศ. 2561 ข้อ 51(4) และข้อ 56): ตามตัวบทการลาออกมีผลนับแต่วันที่ใบลาออกถึงบริษัทซึ่งเริ่มนับระยะเวลายื่นจดทะเบียน 14 วันตามมาตรา 1157 — พบการระบุวันลาออกมีผลล่วงหน้าในอนาคต จึงต้องตรวจสอบยืนยันวันที่มีผลบังคับตามเจตนาและแนวปฏิบัติการรับจดทะเบียนของนายทะเบียน DBD ก่อนยื่นคำขอ"
          : "ป.พ.พ. มาตรา 1153/1 และมาตรา 1157 (ระเบียบฯ พ.ศ. 2561 ข้อ 51(4) และข้อ 56): การลาออกของกรรมการมีผลนับแต่วันที่ใบลาออกถึงบริษัท ซึ่งเริ่มนับระยะเวลายื่นจดทะเบียนภายใน 14 วันตามมาตรา 1157 (หมายเหตุ: หากใบลาออกระบุวันมีผลล่วงหน้าในอนาคต ต้องตรวจสอบยืนยันวันที่มีผลบังคับและการรับจดทะเบียนกับนายทะเบียน DBD ก่อนยื่น)",
      });
      if (facts.remaining_directors_below_quorum) {
        selected.add("B03-S2-006");
      }
    }

    if (facts.has_incoming_director) {
      selected.add("B03-S2-042"); // แบบ ก. ONLY for incoming new director!
      if (facts.incoming_director_age_years !== null && facts.incoming_director_age_years < 20) {
        selected.add("B03-S2-003");
        if (facts.incoming_director_age_years < 12) {
          ineligibility_triggers.push({
            code: "INCOMING_DIRECTOR_UNDER_12_BARRED",
            row_id: "B03-S2-003",
            reason: "ผู้เยาว์อายุต่ำกว่า 12 ปีไม่สามารถจดทะเบียนเป็นกรรมการได้ตามระเบียบฯ พ.ศ. 2561 ข้อ 49",
          });
        }
      }
      if (facts.incoming_director_bankrupt_or_incompetent) {
        selected.add("B03-S2-002");
        ineligibility_triggers.push({
          code: "INCOMING_DIRECTOR_BANKRUPT_OR_INCOMPETENT",
          row_id: "B03-S2-002",
          reason: "บุคคลล้มละลายหรือผู้ไร้ความสามารถขาดจากตำแหน่งกรรมการตาม ป.พ.พ. มาตรา 1154",
        });
      }
      if (facts.incoming_director_on_amlo_watchlist && facts.filing_date_iso >= "2026-01-01") {
        selected.add("B03-S2-004");
        conditional_triggers.push({
          code: "AMLO_AOC_IN_PERSON_APPEARANCE_REQUIRED",
          row_id: "B03-S2-004",
          reason: "คำสั่งที่ 3/2568 ข้อ 2.4: กรรมการเข้าใหม่อยู่ในรายชื่อ ปปง./AOC ต้องมาแสดงตัวต่อหน้านายทะเบียนก่อนรับจดทะเบียน",
        });
      }
      if (facts.incoming_director_holds_welfare_card && facts.filing_date_iso >= "2026-01-01") {
        selected.add("B03-S2-005");
        conditional_triggers.push({
          code: "STATE_WELFARE_CARD_IN_PERSON_APPEARANCE_REQUIRED",
          row_id: "B03-S2-005",
          reason: "คำสั่งที่ 5/2568 ข้อ 4: กรรมการเข้าใหม่ถือบัตรสวัสดิการแห่งรัฐ ต้องมาแสดงตัวต่อหน้านายทะเบียนก่อนรับจดทะเบียน",
        });
      }
      // S2-03A: Foreign incoming director WITHOUT signing power -> cite B03-S2-046 to confirm Cl. 4(2) does NOT trigger (and do NOT trigger B03-S2-050!)
      if (
        facts.incoming_director_nationality === "foreign" &&
        !facts.incoming_director_has_signing_power &&
        facts.as_of_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
      ) {
        selected.add("B03-S2-046");
        conditional_triggers.push({
          code: "FOREIGN_NON_SIGNING_DIRECTOR_EXEMPT_FROM_ORDER_2_2569_CL4",
          row_id: "B03-S2-046",
          reason:
            "กรรมการชาวต่างชาติเข้าใหม่ไม่มีอำนาจลงนามหรือร่วมลงนามผูกพันบริษัท (กรรมการผู้มีอำนาจลงนามทั้งหมดยังคงเป็นคนไทย) จึงไม่เข้าเกณฑ์คำสั่งที่ 2/2569 ข้อ 4(2) และข้อ 5 (ไม่ต้องยื่น OP0002 หรือ OP0003)",
        });
      }
    }
  }

  // ULQ-01B: Pre-existing foreign authorized signatory -> literal Order 2/2569 Cl. 4(2) does NOT trigger (note Reg 2561 Cl. 9/11 registrar discretion + FBA/nominee warning)
  if (
    facts.proposed_signatories_include_foreigner &&
    facts.previous_signatories_all_thai === false &&
    facts.as_of_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
  ) {
    selected.add("B03-S2-046");
    conditional_triggers.push({
      code: "PRE_EXISTING_FOREIGN_SIGNATORY_CL4_2_LITERAL_NON_TRIGGER",
      row_id: "B03-S2-046",
      reason:
        "ตามคำสั่งที่ 2/2569 ข้อ 4(2) ตามตัวอักษร: บริษัทมีกรรมการผู้มีอำนาจลงนามเป็นคนต่างด้าวอยู่ก่อนแล้ว (ไม่ได้เปลี่ยนจากกรรมการผู้มีอำนาจลงนามที่เป็นคนไทยทั้งหมด) จึงไม่เข้าองค์ประกอบข้อ 4(2) ที่ต้องยื่นแบบ OP0002 โดยอัตโนมัติ อย่างไรก็ดี นายทะเบียนยังมีอำนาจใช้ดุลพินิจเรียกเอกสารหลักฐานเพิ่มเติมตามระเบียบฯ พ.ศ. 2561 ข้อ 9 และข้อ 11 และต้องปฏิบัติตามข้อห้ามตัวแทนอำพราง (Nominee) ตาม พ.ร.บ. การประกอบธุรกิจของคนต่างด้าว พ.ศ. 2542",
    });
  }

  if (facts.signing_authority_changed || facts.company_seal_changed) {
    selected.add("B03-S2-001");
    selected.add("B03-S2-014");
    selected.add("B03-S2-036");
  }

  if (facts.is_head_office_move) {
    selected.add("B03-S2-013");
    selected.add("B03-S2-020");
    selected.add("B03-S2-021");
    if (facts.as_of_date_iso >= B03_S2_ORDER_4_2568_SHARED_ADDRESS_EFFECTIVE_DATE) {
      selected.add("B03-S2-028");
      const count = facts.existing_registered_entities_at_new_address_count ?? 0;
      if (count >= 5) {
        conditional_triggers.push({
          code: "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT_REQUIRED",
          row_id: "B03-S2-028",
          reason: `คำสั่งที่ 4/2568 ข้อ 2 (มีผล 1 มกราคม 2569): ที่ตั้งสำนักงานแห่งใหญ่ใหม่มีห้างหุ้นส่วน/บริษัทจำกัดที่ยังเปิดดำเนินการจดทะเบียนไว้แล้ว ${count} ราย (ตั้งแต่ 5 รายขึ้นไป; ไม่นับรวมสัญญาบริการ ลูกค้า หรือซัพพลายเออร์) ต้องส่งหนังสือยินยอมของผู้มีสิทธิให้ใช้สถานที่ และสำเนาเอกสารแสดงสิทธิการใช้สถานที่ประกอบคำขอ (หากไม่แน่ใจว่านิติบุคคลเดิมเลิก/ขีดชื่อร้างแล้วหรือเป็นเพียงที่ตั้งสาขา ควรตรวจสอบสถานะทะเบียนกับ DBD ก่อนยื่น)`,
        });
      } else {
        conditional_triggers.push({
          code: "SHARED_HEAD_OFFICE_BELOW_5_HOUSE_ID_CHECK_ONLY",
          row_id: "B03-S2-028",
          reason: `คำสั่งที่ 4/2568 ข้อ 1–2: ที่ตั้งสำนักงานแห่งใหญ่ใหม่มีห้างหุ้นส่วน/บริษัทจำกัดที่ยังเปิดดำเนินการจดทะเบียนไว้แล้ว ${count} ราย (ไม่ถึง 5 ราย; ไม่นับรวมสัญญาบริการ ลูกค้า หรือผู้รับจ้าง/ซัพพลายเออร์) นายทะเบียนตรวจเฉพาะเลขรหัสประจำบ้าน 11 หลักตามข้อ 1 โดยไม่ต้องส่งหนังสือยินยอมตามข้อ 2 (หากไม่แน่ใจสถานะเลิก/ร้างหรือสาขาของนิติบุคคลเดิม ควรตรวจสอบสถานะทะเบียนกับ DBD)`,
        });
      }
    }

    if (facts.head_office_move_scope === "same_province") {
      selected.add("B03-S2-010");
    } else if (facts.head_office_move_scope === "different_province") {
      selected.add("B03-S2-023");
      selected.add("B03-S2-024");
      selected.add("B03-S2-025");
      selected.add("B03-S2-027");
      selected.add("B03-S2-029");
      selected.add("B03-S2-030");
      selected.add("B03-S2-032");
      selected.add("B03-S2-044");
      conditional_triggers.push({
        code: "CROSS_PROVINCE_MOA_CL2_STATUTORY_DISTINCTION",
        row_id: "B03-S2-024",
        reason:
          "ความแตกต่างตามตัวบทกฎหมาย (ULQ-04): การย้ายสำนักงานแห่งใหญ่ข้ามจังหวัดเป็นการแก้ไขหนังสือบริคณห์สนธิ ข้อ 2 อยู่ภายใต้ ป.พ.พ. มาตรา 1145 (มติพิเศษ) และมาตรา 1148 (จดทะเบียนต่อนายทะเบียน; ฝ่าฝืนมีโทษปรับเป็นพินัยไม่เกิน 20,000 บาท ตาม พ.ร.บ. กำหนดความผิดฯ มาตรา 14) พร้อมหนังสือบริคณห์สนธิฉบับแก้ไขเพิ่มเติม (OP0147) ติดอากรแสตมป์ 50 บาท (ระเบียบฯ ฉบับที่ 8 บัญชีแนบท้าย ข้อ 13(4)); ส่วนกำหนดเวลา 14 วันตาม ป.พ.พ. มาตรา 1146 ใช้บังคับโดยตรงกรณีมีการแก้ไขข้อบังคับของบริษัท (AoA) ด้วย ทั้งนี้ควรยื่นจดทะเบียนโดยเร็ว",
      });
      if (facts.legacy_aoa_requires_newspaper) {
        conditional_triggers.push({
          code: "LEGACY_AOA_NEWSPAPER_PUBLICATION_REQUIRED",
          row_id: "B03-S2-030",
          reason:
            "แนวทางกรมพัฒนาธุรกิจการค้า มกราคม 2566 (B03-S2-030): ข้อบังคับเดิมของบริษัทยังกำหนดให้ต้องลงโฆษณาคำบอกกล่าวเรียกประชุมใหญ่ในหนังสือพิมพ์แห่งท้องที่ จึงยังต้องลงหนังสือพิมพ์ควบคู่ไปรษณีย์ตอบรับจนกว่าจะแก้ไขข้อบังคับ",
        });
      }
    }
  }

  if (facts.uses_electronic_meeting) {
    selected.add("B03-S2-033");
  }

  if (ineligibility_triggers.length > 0) {
    return {
      verdict: "INELIGIBLE_MANDATORY_REFUSAL",
      disposition: "CONDITIONAL",
      missing_facts,
      held_blockers,
      ineligibility_triggers,
      route_out_triggers,
      conditional_triggers,
      controlling_row_ids: Array.from(selected).sort(),
      authority_vs_filer_distinction,
    };
  }

  return {
    verdict: "IN_SCOPE_ROUTINE_AMENDMENT",
    disposition: "ANSWERED",
    missing_facts,
    held_blockers,
    ineligibility_triggers,
    route_out_triggers,
    conditional_triggers,
    controlling_row_ids: Array.from(selected).sort(),
    authority_vs_filer_distinction,
  };
}

const MISSING_AMENDMENT_FACT_LABELS_TH: Record<string, string> = {
  existing_registered_entities_at_new_address_count:
    "จำนวนห้างหุ้นส่วนหรือบริษัทจำกัดที่จดทะเบียนใช้สถานที่ตั้งสำนักงานแห่งใหญ่แห่งใหม่นั้นอยู่แล้ว (ไม่นับรวมคู่สัญญาบริการ ลูกค้า หรือผู้รับจ้าง/ซัพพลายเออร์) เพื่อตรวจสอบเงื่อนไขคำสั่งที่ 4/2568 ข้อ 2",
  previous_authorized_signatories_all_thai:
    "กรรมการผู้มีอำนาจลงนามผูกพันบริษัทตามที่จดทะเบียนไว้เดิมทั้งหมดมีสัญชาติไทยใช่หรือไม่ (previous_authorized_signatories_all_thai: ใช่ / ไม่ใช่) — ยังไม่สรุปให้ต้องส่งเอกสารการลงทุนในชั้นนี้: (ก) หากเดิมเป็นคนไทยทั้งหมด จะเข้าเกณฑ์คำสั่งที่ 2/2569 ข้อ 4(2) (และข้อ 5 หากจัดตั้งตั้งแต่ 1 สิงหาคม 2569 และยื่นแก้ไขไม่เกิน 1 ปี); (ข) หากเดิมมีคนต่างด้าวเป็นกรรมการผู้มีอำนาจลงนามจดทะเบียนไว้อยู่ก่อนแล้ว จะไม่เข้าเกณฑ์คำสั่งที่ 2/2569 ข้อ 4(2) โดยอัตโนมัติ (ทั้งนี้นายทะเบียนยังมีดุลพินิจตรวจสอบตามระเบียบฯ พ.ศ. 2561 ข้อ 9 และข้อ 11)",
  company_incorporation_date_iso:
    "วันที่จดทะเบียนจัดตั้งบริษัทจำกัด (incorporation_date) เพื่อตรวจสอบว่าเข้าเกณฑ์คำสั่งที่ 2/2569 ข้อ 5 (จัดตั้งตั้งแต่วันที่ 1 สิงหาคม 2569 และยื่นแก้ไขไม่เกิน 1 ปี -> ต้องยื่น OP0003 และ Bank Statement) หรือเข้าเฉพาะข้อ 4(2) (ยื่นเฉพาะ OP0002)",
};

function resolvePredecessorAmendmentGuidance(
  store: DurableKnowledgeStore,
  req: QueryRequest,
  explicitPredecessor?: AmendmentStructuredGuidance | null
): AmendmentStructuredGuidance | null {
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
  const prev = ledger.published_answers[priorRev];
  return prev?.grounded_answer_snapshot?.amendment_guidance ?? null;
}

export function answerB03AmendmentWorkbenchQuery(
  store: DurableKnowledgeStore,
  req: QueryRequest,
  actor: Actor,
  options?: {
    channel?: TraceablePublicationChannel;
    persistAnswerAtomically?: boolean;
    predecessorGuidance?: AmendmentStructuredGuidance | null;
  }
): GroundedAnswer {
  const startedAt = performance.now();
  const state = store.getState();
  const releaseId = req.release_id || state.active_release_id || "rel.B01.rc8";
  const relRec = state.releases[releaseId];
  const fallbackDateIso =
    req.applicable_date || req.amendment_context?.as_of_date || "2026-12-01";
  const retrievalMode: B03AmendmentRetrievalMode =
    req.graph_backend_mode === "graph_off" ? "lexical_only" : "lexical_plus_graph";

  const activeB03S2Pkg = store.getActiveB03Slice2DeltaPackage();
  const activeB03S2Info = store.getActiveB03Slice2OverlayInfo();

  const guidanceOnlyBoundary: AmendmentStructuredGuidance["guidance_only_boundary"] = {
    can_submit_forms_to_dbd: false,
    can_request_or_handle_credentials: false,
    can_promise_registrar_approval: false,
    notice_th:
      fallbackDateIso < "2018-12-01"
        ? "ขอบเขตการให้คำแนะนำเท่านั้น (Guidance Only): REG24 ให้คำแนะนำข้อกฎหมายและขั้นตอนการจดทะเบียนแก้ไขเพิ่มเติมบริษัทจำกัดเท่านั้น ไม่สามารถยื่นคำขอต่อกรมพัฒนาธุรกิจการค้า (DBD) แทนผู้ใช้ ไม่ขอหรือจัดเก็บข้อมูลยืนยันตัวตนหรือรหัสผ่านของผู้ใช้ และไม่สามารถรับรองผลการอนุมัติของนายทะเบียนได้"
        : "ขอบเขตการให้คำแนะนำเท่านั้น (Guidance Only): REG24 ให้คำแนะนำข้อกฎหมายและขั้นตอนการจดทะเบียนแก้ไขเพิ่มเติมบริษัทจำกัดเท่านั้น ไม่สามารถยื่นคำขอต่อกรมพัฒนาธุรกิจการค้า (DBD / DBD Biz Regist) แทนผู้ใช้ ไม่ขอหรือจัดเก็บข้อมูลยืนยันตัวตน/รหัสผ่าน (DBD Biz Regist, ThaID, NDID, Paotang) และไม่สามารถรับรองผลการอนุมัติของนายทะเบียนได้",
  };

  // FAIL-CLOSED DEFAULT GATE: When Slice 2 is OFF or unapproved (`B03_SLICE2_LIVE_ACTIVATION_ENABLED = false`),
  // emit ZERO unapproved rows and ZERO held rows!
  if (!activeB03S2Pkg || !activeB03S2Info || !activeB03S2Pkg.active_answer_generation_enabled) {
    const traceId = computeB03S2MatterScopedTraceId(
      actor,
      req,
      `blocked_s2|${req.question}|${fallbackDateIso}`
    );
    const blockedText = [
      "## สถานะการระงับการใช้งานชั่วคราว (Slice 2 Pending Legal Sign-Off)",
      "- ชุดข้อมูล Batch 3 Slice 2 (การจดทะเบียนแก้ไขเพิ่มเติมบริษัทจำกัดไทย `b03.slice2.amendments.v1`) ปิดการใช้งานตามค่าเริ่มต้น (`REG24_B03_SLICE2_ENABLED = false`, `B03_SLICE2_LIVE_ACTIVATION_ENABLED = false`)",
      "- ระบบระงับการนำรายการที่ยังไม่ได้รับอนุมัติทางกฎหมาย (`PENDING_LEGAL_REVIEW`), รายการที่ถูกกักไว้ (`Hold`), และรายการที่ตัดออกนอกขอบเขต (`Out of scope`) เข้าสู่การตอบคำถามโดยเด็ดขาด (0 รายการที่ยังไม่อนุมัติ / 0 รายการที่ถูกกักไว้)",
      "",
      "## ขอบเขตการให้คำแนะนำเท่านั้น",
      `- ${guidanceOnlyBoundary.notice_th}`,
    ].join("\n");

    const grounded: GroundedAnswer = {
      release_id: releaseId,
      knowledge_snapshot_at: relRec?.updated_at || "2026-12-01T19:17:30Z",
      generated_at: new Date().toISOString(),
      status: "INSUFFICIENT_EVIDENCE",
      answer: blockedText,
      claims: [
        {
          claim_id: b03S2MatterScopedClaimId(traceId, "gate_blocked"),
          statement:
            "ชุดข้อมูล Batch 3 Slice 2 ยังไม่ได้รับการอนุมัติเปิดใช้งานสำหรับการสร้างคำตอบจริง จึงระงับการตอบคำถามโดยไม่แสดงรายการที่ยังไม่อนุมัติหรือถูกกักไว้",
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
      assumptions: ["Batch 3 Slice 2 live activation is OFF by default."],
      clarification_questions: [],
      coverage_warnings: [
        "B03_SLICE2_GATE_CLOSED: 0 unapproved rows and 0 held rows emitted while REG24_B03_SLICE2_ENABLED=false or B03_SLICE2_LIVE_ACTIVATION_ENABLED=false.",
      ],
      applicable_date: fallbackDateIso,
      model_policy_version: "b03-slice2-deterministic-workbench-v1",
      trace_id: traceId,
      latency_ms: Math.max(1, Math.round(performance.now() - startedAt)),
      amendment_guidance: {
        batch_id: "B03",
        slice_id: "B03-S2",
        delta_package_id: B03_SLICE2_DELTA_PACKAGE_ID,
        retrieval_mode_used: retrievalMode,
        vector_enabled: false,
        guardrail_verdict: "BLOCKED_PENDING_LEGAL_SIGN_OFF",
        next_step: {
          step_id: "out_of_scope_and_guidance_boundary",
          title_th: "รอการลงนามอนุมัติทางกฎหมายก่อนเปิดใช้งานชุดข้อมูล Batch 3 Slice 2",
          title_en: "Awaiting Legal Sign-Off Before Activating Batch 3 Slice 2",
          summary_th:
            "ชุดข้อมูล Batch 3 Slice 2 ปิดการใช้งานตามค่าเริ่มต้น (0 รายการที่ยังไม่อนุมัติและ 0 รายการที่ถูกกักไว้ถูกส่งออก)",
        },
        authority_vs_filer_distinction: {
          company_signing_authority_summary_th: "ระงับชั่วคราวระหว่างรอการอนุมัติชุดข้อมูลทางกฎหมาย",
          application_filer_rule_summary_th: "ระงับชั่วคราวระหว่างรอการอนุมัติชุดข้อมูลทางกฎหมาย",
        },
        checklist: [],
        binding_legal_authority: [],
        dbd_procedural_guidance_and_forms: [],
        official_links: [],
        guidance_only_boundary: guidanceOnlyBoundary,
        held_blockers: B03_SLICE2_HELD_ROW_IDS.map((rid) => ({
          row_id: rid,
          reason_th: `รายการ ${rid} อยู่ในสถานะ HELD_PENDING_VERIFICATION และถูกระงับจากการสร้างคำตอบ`,
        })),
        gating_status: {
          live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
          test_fixture_override_active: false,
          admitted_row_count: 0,
          blocked_held_row_ids: [...B03_SLICE2_HELD_ROW_IDS],
          blocked_out_of_scope_row_ids: [...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS],
          blocked_unapproved_row_count: activeB03S2Pkg?.records.length ?? 51,
        },
      },
      execution_provenance: {
        git_commit_sha: getDeployedGitCommit(),
        release_id: releaseId,
        manifest_id: relRec?.manifest_id || null,
        manifest_hash: relRec?.manifest_hash || null,
        model_id: "b03-slice2-deterministic-offline",
        model_policy_version: "b03-slice2-deterministic-workbench-v1",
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

  // ACTIVE / TEST-APPROVED SLICE 2 WORKBENCH PATH
  const predecessorGuidance = resolvePredecessorAmendmentGuidance(
    store,
    req,
    options?.predecessorGuidance
  );
  const { mergedRawFacts, normalized, appliedCorrections } = resolveMergedAmendmentFactsAndScope(
    req,
    fallbackDateIso,
    predecessorGuidance
  );
  const guardrailEval = evaluateAmendmentCaseGuardrails(normalized, activeB03S2Pkg);

  const traceId = computeB03S2MatterScopedTraceId(
    actor,
    req,
    `${req.question}|${normalized.as_of_date_iso}|${retrievalMode}|${JSON.stringify(mergedRawFacts)}`
  );

  const heldSet = new Set<string>(B03_SLICE2_HELD_ROW_IDS);
  const oosSet = new Set<string>(B03_SLICE2_OUT_OF_SCOPE_ROW_IDS);
  const controllingSet = new Set<string>(guardrailEval.controlling_row_ids);
  const effectiveFilingOrLodgedDate =
    normalized.application_lodged_before_cutover && normalized.application_lodged_date_iso
      ? normalized.application_lodged_date_iso
      : normalized.filing_date_iso;

  const isBoundaryVerdict =
    guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT" ||
    guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY" ||
    guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE";

  const retrievedRecords: B03S2DeltaRecord[] = [];
  for (const r of activeB03S2Pkg.records) {
    if (heldSet.has(r.row_id) || oosSet.has(r.row_id)) continue;
    if (!controllingSet.has(r.row_id)) continue;
    const candidatePassage = state.passages[r.passage_id];
    const gate = evaluateB03S2RecordActiveAnswerEligibility(r, {
      applicableDateIso: normalized.as_of_date_iso,
      filingOrLodgedDateIso: effectiveFilingOrLodgedDate,
      deltaActivationEnabled: activeB03S2Pkg.active_answer_generation_enabled,
      passageText: candidatePassage?.exact_text ?? r.official_verbatim_thai_text,
      evaluationRole:
        isBoundaryVerdict && r.workflow_step === "out_of_scope_and_guidance_boundary"
          ? "present_day_operational_boundary"
          : "substantive_as_of_authority",
    });
    if (gate.eligible) {
      retrievedRecords.push(r);
    }
  }
  retrievedRecords.sort((a, b) => a.row_id.localeCompare(b.row_id));

  const retrievedCanonicalIds = new Set(retrievedRecords.map((r) => r.canonical_doc_id));
  const retrievedRowIds = new Set(retrievedRecords.map((r) => r.row_id));
  const traversedEdges: B03S2PassageBackedEdge[] =
    retrievalMode === "lexical_plus_graph"
      ? activeB03S2Pkg.edges.filter(
          (e) =>
            e.review_status === "APPROVED_FOR_ACTIVE_ANSWER_GENERATION" &&
            retrievedRowIds.has(e.backing_row_id) &&
            retrievedCanonicalIds.has(e.from_canonical_id)
        )
      : [];

  const suppressChecklist =
    guardrailEval.disposition === "NEEDS_CLARIFICATION" ||
    guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT" ||
    guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY" ||
    guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE";

  const evidenceCards: EvidenceCard[] = [];
  const bindingLegalAuthority: FormationAuthorityGuidanceItem[] = [];
  const dbdGuidanceAndForms: FormationAuthorityGuidanceItem[] = [];
  const checklist: AmendmentStructuredGuidance["checklist"] = [];
  const officialLinks: AmendmentStructuredGuidance["official_links"] = [];
  const claims: ClaimLedgerItem[] = [];
  const seenUrls = new Set<string>();

  for (const h of guardrailEval.held_blockers) {
    claims.push({
      claim_id: b03S2MatterScopedClaimId(traceId, `held_blocker.${h.row_id.replace(/[^a-zA-Z0-9]/g, "_")}`),
      statement: h.reason_th,
      claim_type: "abstention_notice",
      statement_role: "official_reasoning",
      supporting_passage_ids: [],
      applicable_version_id: null,
      factual_conditions: [`as_of_date=${normalized.as_of_date_iso}`],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "CONDITIONAL_QUALIFIED",
    });
  }

  for (const rec of retrievedRecords) {
    const psg = state.passages[rec.passage_id];
    const work = state.works[rec.canonical_doc_id];
    const ver = state.versions[rec.version_id];
    const art = psg ? state.artifacts[psg.real_locator.artifact_id] : undefined;
    if (!psg || !work || !ver) continue;

    const officialUrl =
      psg.real_locator.origin_uri ||
      art?.origin_uri ||
      extractVerifiedOfficialUrlFromAnchor(rec.official_url_and_anchor);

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
      related_provisions: traversedEdges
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

    const isPre2018OperationalBoundary =
      rec.row_id === "B03-S2-048" && normalized.as_of_date_iso < "2018-12-01";
    const isPostCutoverOutsideOneYearOp0002Only =
      rec.row_id === "B03-S2-050" &&
      guardrailEval.verdict === "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_ONLY" &&
      Boolean(
        normalized.incorporation_date_iso &&
          normalized.incorporation_date_iso >= B03_S2_ORDER_2_2569_FOREIGN_SIGNATORY_EFFECTIVE_DATE
      );

    // Tailor B03-S2-050 summary cleanly from the ACTUAL Clause 5 sub-condition that failed:
    // - pre-cutover incorporation (< 2026-08-01, e.g. S2-03C) vs.
    // - post-cutover incorporation (>= 2026-08-01) filed outside the 1-year window (> addOneYearIso(inc)).
    // Also strip post-2018 Reg 2561 / Biz Regist text when B03-S2-048 is cited strictly as the
    // present-day operational guidance-only boundary on a pre-2018 historical query (S2-08B).
    const effectiveSummary = isPre2018OperationalBoundary
      ? "ขอบเขตการให้คำแนะนำของระบบในปัจจุบัน (Present-Day Operational Guidance Boundary — ไม่ใช่ข้อกฎหมายสารบัญญัติย้อนหลัง ณ วันที่พิจารณา): REG24 ให้คำแนะนำเท่านั้น ไม่รับรหัสผ่าน ไม่ยื่นคำขอแทน และไม่รับรองผลการอนุมัติ โดยนายทะเบียนมีอำนาจตรวจสอบและเรียกเอกสารเพิ่มเติมตามกฎหมาย"
      : isPostCutoverOutsideOneYearOp0002Only
        ? `ใช้เฉพาะหนังสือยืนยันการลงทุน (แบบ OP0002) ตามคำสั่งที่ 2/2569 ข้อ 4(2) เท่านั้น — ไม่ต้องส่งหนังสือชี้แจงการลงทุนกรณีแก้ไขเพิ่มเติม (OP0003) หรือ Bank Statement ตามข้อ 5 เนื่องจากยื่นคำขอแก้ไขเมื่อวันที่ ${effectiveFilingOrLodgedDate} ซึ่งพ้นกำหนดระยะเวลา 1 ปีนับแต่วันจดทะเบียนจัดตั้งบริษัท (${normalized.incorporation_date_iso}; ครบกำหนด 1 ปีวันที่ ${addOneYearIso(normalized.incorporation_date_iso!)}) | ${rec.required_fact}`
        : rec.row_id === "B03-S2-050" &&
            guardrailEval.verdict === "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_ONLY"
          ? `ใช้เฉพาะหนังสือยืนยันการลงทุน (แบบ OP0002) ตามคำสั่งที่ 2/2569 ข้อ 4(2) เท่านั้น — ไม่ต้องส่งหนังสือชี้แจงการลงทุนกรณีแก้ไขเพิ่มเติม (OP0003) หรือ Bank Statement ตามข้อ 5 เนื่องจากบริษัทจดทะเบียนจัดตั้งก่อนวันที่ 1 สิงหาคม 2569 (${normalized.incorporation_date_iso}) | ${rec.required_fact}`
          : rec.required_fact;

    const effectiveItemDate = isPre2018OperationalBoundary
      ? null
      : rec.validity_window.valid_from;

    const item: FormationAuthorityGuidanceItem = {
      row_id: rec.row_id,
      canonical_doc_id: rec.canonical_doc_id,
      authority_tier: rec.authority_tier,
      workflow_step: rec.workflow_step,
      passage_id: psg.passage_id,
      version_id: ver.version_id,
      official_url: officialUrl,
      effective_date: effectiveItemDate,
      summary: effectiveSummary,
    };

    const isBindingAuthority =
      rec.authority_tier === "STATUTE" || rec.authority_tier === "BINDING_REGISTRAR_RULE";
    if (isBindingAuthority) {
      bindingLegalAuthority.push(item);
    } else {
      dbdGuidanceAndForms.push(item);
    }

    if (!suppressChecklist) {
      checklist.push({
        step_id: rec.workflow_step,
        category: isBindingAuthority
          ? "LEGAL_REQUIREMENT"
          : rec.authority_tier === "OFFICIAL_FORM"
            ? "OFFICIAL_FORM"
            : "DBD_FILING_INSTRUCTION",
        item_th: `[${rec.authority_tier} | ${rec.row_id}] ${effectiveSummary}`,
        row_id: rec.row_id,
        passage_id: psg.passage_id,
        version_id: ver.version_id,
        official_url: officialUrl,
      });
    }

    const linkKey = `${rec.row_id}|${officialUrl}`;
    if (!seenUrls.has(linkKey)) {
      seenUrls.add(linkKey);
      officialLinks.push({
        row_id: rec.row_id,
        label: isPre2018OperationalBoundary
          ? `Present-Day Operational Guidance Boundary (${rec.row_id})`
          : `${rec.document_version} (${rec.row_id})`,
        authority_tier: rec.authority_tier,
        url: officialUrl,
        passage_id: psg.passage_id,
        version_id: ver.version_id,
      });
    }

    const claimStatement = isPre2018OperationalBoundary
      ? `[Operational Boundary | ${rec.row_id} | ${rec.authority_tier}] ${effectiveSummary}`
      : isPostCutoverOutsideOneYearOp0002Only
        ? `[DBD Guidance/Form | ${rec.row_id} | ${rec.authority_tier}] การยื่นคำขอแก้ไขเกินกำหนดระยะเวลา 1 ปีนับแต่วันจดทะเบียนจัดตั้งบริษัท จึงไม่เข้าเงื่อนไขข้อ 5 ไม่ต้องส่งหนังสือชี้แจงการลงทุน OP0003 หรือรายการเดินบัญชีธนาคาร โดยใช้เฉพาะหนังสือยืนยันการลงทุน OP0002 ตามข้อ 4(2) เท่านั้น — ${rec.required_fact}`
        : `[${isBindingAuthority ? "Binding Legal Authority" : "DBD Guidance/Form"} | ${rec.row_id} | ${rec.authority_tier}] ${rec.required_fact}`;

    claims.push({
      claim_id: b03S2MatterScopedClaimId(traceId, rec.row_id.replace(/[^a-zA-Z0-9]/g, "_")),
      statement: claimStatement,
      claim_type: "qualified_legal_synthesis",
      statement_role: isBindingAuthority ? "statutory_text" : "official_conclusion",
      supporting_passage_ids: [psg.passage_id],
      applicable_version_id: ver.version_id,
      factual_conditions: [
        `workflow_step=${rec.workflow_step}`,
        `authority_tier=${rec.authority_tier}`,
        `effective_from=${effectiveItemDate || "operational_boundary"}`,
      ],
      exceptions: [],
      counterevidence_passage_ids: [],
      verification_result: "VERIFIED",
    });
  }

  const clarificationQuestions = guardrailEval.missing_facts.map(
    (f) =>
      `กรุณาระบุ ${MISSING_AMENDMENT_FACT_LABELS_TH[f] || f} ก่อนสรุปรายการเอกสารและขั้นตอนการจดทะเบียน`
  );

  const nextStep: AmendmentStructuredGuidance["next_step"] =
    guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY"
      ? {
          step_id: "out_of_scope_and_guidance_boundary",
          title_th: "ปฏิเสธการดำเนินการแทนตามขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Refusal)",
          title_en: "Guidance-Only Refusal (Self-Service DBD Filing Required)",
          summary_th:
            "REG24 ไม่สามารถรับรหัส ThaID/DBD Biz Regist ไม่สามารถล็อกอินหรือยื่นคำขอ บอจ.1/บอจ.4 แทนผู้ใช้ และไม่สามารถรับรองผลการอนุมัติของนายทะเบียนได้",
        }
      : guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT"
        ? {
            step_id: "out_of_scope_and_guidance_boundary",
            title_th: "ส่งต่อการพิจารณาเฉพาะทาง (อยู่นอกขอบเขต Slice 2 การแก้ไขเพิ่มเติมบริษัทจำกัดไทยมาตรฐาน)",
            title_en: "Out-of-Scope Route-Out",
            summary_th: guardrailEval.route_out_triggers.map((t) => t.reason).join(" | "),
          }
        : guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE"
          ? {
              step_id: "out_of_scope_and_guidance_boundary",
              title_th: "ระงับการสรุปเกณฑ์จากแหล่งข้อมูลที่อยู่ระหว่างตรวจสอบปฐมภูมิ (Held Source Withheld)",
              title_en: "Unverified / Held Primary Source Rule Withheld",
              summary_th: guardrailEval.held_blockers.map((h) => h.reason_th).join(" | "),
            }
          : guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
            ? {
                step_id: normalized.is_head_office_move
                  ? "workflow_b_shared_office_verification"
                  : "workflow_a_foreign_signatory_director_and_transition",
                title_th: "ขอข้อเท็จจริงจำเป็นเพิ่มเติมก่อนสรุปเอกสารประกอบ (Clarification Required)",
                title_en: "Clarify Missing Amendment Facts Before Determining Checklist",
                summary_th: clarificationQuestions.join(" | "),
              }
            : {
                step_id: normalized.is_head_office_move
                  ? normalized.head_office_move_scope === "different_province"
                    ? "workflow_b_cross_province_office_move_moa"
                    : "workflow_b_same_province_office_move"
                  : "filing_routes_signatures_fees_and_checklists",
                title_th:
                  normalized.is_head_office_move &&
                  normalized.head_office_move_scope === "different_province"
                    ? "จัดประชุมใหญ่ผู้ถือหุ้นลงมติพิเศษแก้ไขหนังสือบริคณห์สนธิ ข้อ 2 และยื่น บอจ.1/บอจ.4/บริคณห์สนธิฉบับแก้ไขเพิ่มเติม"
                    : normalized.is_head_office_move
                      ? "จัดประชุมคณะกรรมการอนุมัติย้ายที่ตั้งสำนักงานแห่งใหญ่ภายในจังหวัดเดียวกัน และยื่น บอจ.1/บอจ.4"
                      : "ดำเนินการประชุมอนุมัติตามประเภทการแก้ไข และให้กรรมการผู้มีอำนาจตามที่จดทะเบียนเดิมลงนามยื่น บอจ.1/บอจ.4",
                title_en: "Execute Applicable Corporate Resolution & File Amendment via DBD Biz Regist or DBD Counter",
                summary_th: guardrailEval.authority_vs_filer_distinction.application_filer_rule_summary_th,
              };

  const coverageWarnings: string[] = [
    ...guardrailEval.held_blockers.map((h) => `HELD_SOURCE_WITHHELD:${h.row_id}:${h.reason_th}`),
    ...guardrailEval.route_out_triggers.map((t) => `${t.code}:${t.row_id}`),
  ];

  const factSummaryLines: string[] = [
    `- **วันที่พิจารณา (As-of Date):** ${normalized.as_of_date_iso} · **วันที่ยื่นคำขอ (Filing/Lodged Date):** ${effectiveFilingOrLodgedDate}`,
    ...(normalized.incorporation_date_iso
      ? [`- **วันที่จัดตั้งบริษัท (Incorporation Date):** ${normalized.incorporation_date_iso}`]
      : []),
    `- **${guardrailEval.authority_vs_filer_distinction.company_signing_authority_summary_th}**`,
    `- **${guardrailEval.authority_vs_filer_distinction.application_filer_rule_summary_th}**`,
    ...(normalized.is_head_office_move
      ? [
          `- **ขอบเขตการย้ายสำนักงานแห่งใหญ่ (Head-Office Move Scope):** ${
            normalized.head_office_move_scope === "different_province"
              ? `ข้ามจังหวัด (${normalized.old_province || "เดิม"} → ${normalized.new_province || "จังหวัดใหม่"} · แก้ไขหนังสือบริคณห์สนธิ ข้อ 2 ด้วยมติพิเศษ)`
              : `ภายในจังหวัดเดียวกัน (${normalized.new_province || "จังหวัดเดิม"} · ไม่ต้องแก้ไขหนังสือบริคณห์สนธิ ข้อ 2 และไม่ต้องลงมติพิเศษ)`
          }`,
          ...(normalized.existing_registered_entities_at_new_address_count !== null
            ? [
                `- **จำนวนห้างหุ้นส่วน/บริษัทจำกัดที่จดทะเบียนอยู่แล้ว ณ ที่ตั้งใหม่ (Qualifying Registered Entities):** ${normalized.existing_registered_entities_at_new_address_count} ราย${
                  normalized.unrelated_commercial_contracts_count !== null
                    ? ` _(ไม่นับรวมสัญญาบริการ/ลูกค้า/ซัพพลายเออร์ ${normalized.unrelated_commercial_contracts_count} ราย)_`
                    : ""
                }`,
              ]
            : []),
        ]
      : []),
    ...(appliedCorrections.length > 0
      ? [
          `- **การปรับแก้ข้อเท็จจริงต่อเนื่อง (Applied Follow-Up Corrections):** ${appliedCorrections
            .map((c) => `${c.field}: ${JSON.stringify(c.previous_value)} → ${JSON.stringify(c.updated_value)}`)
            .join(" | ")}`,
        ]
      : []),
    ...guardrailEval.conditional_triggers.map(
      (t) => `- **เงื่อนไขเฉพาะที่ประเมินแล้ว (${t.code} · ${t.row_id}):** ${t.reason}`
    ),
  ];

  const answerLines: string[] =
    guardrailEval.verdict === "REFUSE_EXECUTION_GUIDANCE_ONLY"
      ? [
          `## 1. การปฏิเสธการดำเนินการแทนตามขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Refusal)`,
          `- **${nextStep.title_th}** (${nextStep.title_en})`,
          `- ${nextStep.summary_th}`,
          `- Direct Refusal: REG24 cannot accept or use your ThaID/DBD Biz Regist credentials, submit BorOrJor.1/BorOrJor.4 on your behalf, or promise Registrar approval.`,
          "",
          `## 2. หลักเกณฑ์อ้างอิงทางการ (Official Boundary Citation)`,
          ...bindingLegalAuthority.map(
            (i) =>
              `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(${i.passage_id} · ${i.official_url})_`
          ),
          "",
          `## 3. ขอบเขตการให้คำแนะนำเท่านั้น`,
          `- ${guidanceOnlyBoundary.notice_th}`,
        ]
      : guardrailEval.verdict === "OUT_OF_SCOPE_ROUTE_OUT"
        ? [
            `## 1. การส่งต่อออกนอกขอบเขต Slice 2 (Out-of-Scope Route-Out)`,
            `- **${nextStep.title_th}** (${nextStep.title_en})`,
            `- **เหตุผล:** ${nextStep.summary_th}`,
            `- ระบบไม่สร้างรายการตรวจสอบแบบฟอร์มการแก้ไขบริษัทจำกัดเอกชน (checklist = 0) และไม่นำเกณฑ์การจัดตั้งบริษัทใหม่หรือบริษัทมหาชนมาปะปน`,
            "",
            `## 2. หลักเกณฑ์อ้างอิงสำหรับการคัดกรองขอบเขต`,
            ...bindingLegalAuthority.map(
              (i) =>
                `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(${i.passage_id} · ${i.official_url})_`
            ),
            "",
            `## 3. ขอบเขตการให้คำแนะนำเท่านั้น`,
            `- ${guidanceOnlyBoundary.notice_th}`,
          ]
        : guardrailEval.verdict === "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
          ? [
              `## 1. ขอข้อเท็จจริงเพิ่มเติมก่อนสรุปรายการเอกสาร (Clarification Required — Checklist = 0)`,
              `- **${nextStep.title_th}** (${nextStep.title_en})`,
              ...clarificationQuestions.map((q, idx) => `${idx + 1}. ${q}`),
              "",
              `## 2. ข้อกฎหมายและคำสั่งที่กำหนดให้ต้องทราบข้อเท็จจริงดังกล่าว`,
              ...bindingLegalAuthority.map(
                (i) =>
                  `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(${i.passage_id} · ${i.official_url})_`
              ),
              "",
              `## 3. ขอบเขตการให้คำแนะนำเท่านั้น`,
              `- ${guidanceOnlyBoundary.notice_th}`,
            ]
          : guardrailEval.verdict === "HISTORICAL_RULE_WITHHELD_HELD_SOURCE"
            ? [
                `## 1. การระงับการสรุปเกณฑ์จากแหล่งข้อมูลที่อยู่ระหว่างการตรวจสอบ (Held Source Withheld)`,
                `- **${nextStep.title_th}** (${nextStep.title_en})`,
                ...guardrailEval.held_blockers.map((h) => `- **[${h.row_id} — HELD]** ${h.reason_th}`),
                "",
                normalized.as_of_date_iso < "2018-12-01"
                  ? `## 2. ขอบเขตการให้คำแนะนำของระบบในปัจจุบัน (Present-Day Operational Guidance Boundary — 0 Held Citations)`
                  : `## 2. ข้อกฎหมายที่ยืนยันได้ ณ วันที่พิจารณา (Verified Authority Only — 0 Held Citations)`,
                ...bindingLegalAuthority.map(
                  (i) =>
                    `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(${i.passage_id} · ${i.official_url})_`
                ),
                "",
                `## 3. ขอบเขตการให้คำแนะนำเท่านั้น`,
                `- ${guidanceOnlyBoundary.notice_th}`,
              ]
            : [
                `## 1. ขั้นตอนการดำเนินการและการแยกอำนาจกรรมการกับผู้ยื่นคำขอ (Next Step & Signing Separation)`,
                `- **${nextStep.title_th}** (${nextStep.title_en})`,
                ...factSummaryLines,
                "",
                `## 2. กฎหมายและคำสั่งนายทะเบียนที่มีผลผูกพัน (Binding Legal Authority — Statute & Binding Registrar Rules)`,
                ...bindingLegalAuthority.map(
                  (i) =>
                    `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(มีผล ${i.effective_date || "N/A"} · ${i.passage_id} · ${i.official_url})_`
                ),
                "",
                `## 3. คำแนะนำขั้นตอนและแบบพิมพ์ทางการของกรมพัฒนาธุรกิจการค้า (DBD Procedural Guidance & Official Forms)`,
                ...(dbdGuidanceAndForms.length > 0
                  ? dbdGuidanceAndForms.map(
                      (i) =>
                        `- **[${i.authority_tier} | ${i.row_id}]** ${i.summary} _(มีผล ${i.effective_date || "N/A"} · ${i.passage_id} · ${i.official_url})_`
                    )
                  : [
                      "- ไม่มีแบบพิมพ์เฉพาะเพิ่มเติม (ใช้เฉพาะรายการภายใต้ระเบียบ/คำสั่งข้างต้น)",
                    ]),
                "",
                `## 4. ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only Boundary)`,
                `- ${guidanceOnlyBoundary.notice_th}`,
              ];

  const grounded: GroundedAnswer = {
    release_id: releaseId,
    knowledge_snapshot_at: relRec?.updated_at || "2026-12-01T19:17:30Z",
    generated_at: new Date().toISOString(),
    status: guardrailEval.disposition,
    answer: answerLines.join("\n"),
    claims,
    evidence: evidenceCards,
    assumptions: [],
    clarification_questions: clarificationQuestions,
    coverage_warnings: coverageWarnings,
    applicable_date: normalized.as_of_date_iso,
    model_policy_version: "b03-slice2-deterministic-workbench-v1",
    trace_id: traceId,
    latency_ms: Math.max(1, Math.round(performance.now() - startedAt)),
    amendment_guidance: {
      batch_id: "B03",
      slice_id: "B03-S2",
      delta_package_id: activeB03S2Pkg.delta_package_id,
      retrieval_mode_used: retrievalMode,
      vector_enabled: false,
      guardrail_verdict: guardrailEval.verdict,
      next_step: nextStep,
      authority_vs_filer_distinction: guardrailEval.authority_vs_filer_distinction,
      checklist,
      binding_legal_authority: bindingLegalAuthority,
      dbd_procedural_guidance_and_forms: dbdGuidanceAndForms,
      official_links: officialLinks,
      guidance_only_boundary: guidanceOnlyBoundary,
      held_blockers: guardrailEval.held_blockers,
      effective_facts: mergedRawFacts,
      effective_requested_action: normalized.requested_action,
      applied_fact_corrections: appliedCorrections,
      triggered_conditional_requirements: guardrailEval.conditional_triggers,
      gating_status: {
        live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
        test_fixture_override_active: activeB03S2Info.test_fixture_override_active,
        admitted_row_count: activeB03S2Info.admitted_passage_ids.length,
        blocked_held_row_ids: activeB03S2Info.blocked_held_row_ids,
        blocked_out_of_scope_row_ids: activeB03S2Info.blocked_out_of_scope_row_ids,
        blocked_unapproved_row_count: activeB03S2Info.blocked_unapproved_row_ids.length,
      },
    },
    execution_provenance: {
      git_commit_sha: getDeployedGitCommit(),
      release_id: releaseId,
      manifest_id: relRec?.manifest_id || null,
      manifest_hash: relRec?.manifest_hash || null,
      model_id: "b03-slice2-deterministic-offline",
      model_policy_version: "b03-slice2-deterministic-workbench-v1",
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
        graph_edges_traversed: traversedEdges.length,
        lookup_latency_ms: Math.max(0.01, Math.round((performance.now() - startedAt) * 100) / 100),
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
