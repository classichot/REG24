/**
 * REG24 Batch 3, Slice 1 — Real Workbench Path (F01–F08), Lexical-Only vs. Lexical+Graph
 * Offline Comparison, and Exact Stacked Batch 1–2 (`rel.B01.rc8 + b02.slice2.v1`) Rollback Suite
 *
 * Strictly offline:
 * - 0 paid Gemini calls, 0 live Neon writes, 0 live Neo4j Aura writes, 0 remote pushes.
 * - Batch 2.1 book pilot stays strictly OFF; vectors remain DISABLED (`0`).
 * - Default live activation stays OFF (`B03_SLICE1_LIVE_ACTIVATION_ENABLED = false`):
 *   default runtime emits 0 unapproved rows and 0 held rows.
 * - Offline F01–F08 tests use an isolated in-memory test-fixture approval override on an
 *   isolated temp `DurableKnowledgeStore` (NEVER mutating `02_b03_slice1_source_register.json`,
 *   NEVER activating any of the 5 held rows `B03-S1-003`, `B03-S1-039..042`).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as environmentGet } from "../../src/app/api/v1/knowledge/environment/route";
import { POST as queryPost } from "../../src/app/api/v1/knowledge/query/route";
import { GET as answerGetById } from "../../src/app/api/v1/knowledge/answers/[id]/route";
import { setCustomCitationDbTransportForTesting } from "../../src/core/knowledge/citation-postgres-store";
import { B02_SLICE2_DELTA_PACKAGE_ID } from "../../src/core/knowledge/b02-slice2-delta-overlay";
import {
  B03_SLICE1_BASE_B02_OVERLAY_FP,
  B03_SLICE1_BASE_RC8_CORPUS_FP,
  B03_SLICE1_BASE_RELEASE_ID,
  B03_SLICE1_CLEARANCE_REF,
  B03_SLICE1_DELTA_PACKAGE_ID,
  B03_SLICE1_HELD_ROW_IDS,
  B03_SLICE1_LIVE_ACTIVATION_ENABLED,
  B03_SLICE1_OBSOLETE_GUARD_ROW_IDS,
  buildB03Slice1StackedCanonicalOverlay,
  buildB03Slice1TestApprovedDeltaPackage,
  buildLegalClearedB03Slice1DeltaArtifacts,
  clearB03Slice1DeltaPackageCacheForTesting,
  isB03Slice1RuntimeEnabled,
  loadVerifiedB03Slice1DeltaPackage,
  resolveB03Slice1DeltaDir,
  type B03LegalClearanceRecordInput,
  type B03SourceRegisterDocument,
} from "../../src/core/knowledge/b03-slice1-formation-delta";
import {
  analyzeFormationFactCorrectionsFromQuestion,
  detectExecutionOrCredentialsOrApprovalRequest,
  extractFormationFactDeltasFromQuestion,
} from "../../src/core/knowledge/b03-slice1-formation-workbench";
import {
  getUnifiedCitationLedgerView,
  hydratePostgresSourcesIntoStore,
  verifyPinnedReleaseCorpusIntegrity,
} from "../../src/core/knowledge/claim-traceability-engine";
import { inspectReleaseProjectionDiagnostics } from "../../src/core/knowledge/projections";
import { queryKnowledge, type RealAppEvidenceAssemblyCapture } from "../../src/core/knowledge/query";
import { retrieveAuthorizedKnowledge } from "../../src/core/knowledge/retrieval";
import {
  DurableKnowledgeStore,
  setDefaultKnowledgeStoreForTesting,
} from "../../src/core/knowledge/store";
import type {
  Actor,
  ConversationTurnInput,
  FormationWorkbenchContext,
  GroundedAnswer,
} from "../../src/core/knowledge/contracts";
import type { TraceableAnswerEnvelope } from "../../src/core/knowledge/citation-contracts";

const STAGING_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const B02_DELTA_DIR = path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");
const SOURCE_REGISTER_PATH =
  "C:\\Users\\I7\\.gemini\\antigravity\\brain\\ade02dfd-8b7a-4fcf-a521-8f458561a22a\\b03_slice1\\02_b03_slice1_source_register.json";
const ARTIFACT_DIR =
  "C:\\Users\\I7\\.gemini\\antigravity\\brain\\ade02dfd-8b7a-4fcf-a521-8f458561a22a\\b03_slice1";
const EXPECTED_REGISTER_SHA256 =
  "9da5d629bb845a3565162d7580c9e013933544f5f5bb7cac2f7f16634bb8ca81";

const ACTOR: Actor = {
  actor_id: "usr.b03_slice1_workbench_offline",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createIsolatedStackedStore(tempDirs: string[]): {
  dir: string;
  store: DurableKnowledgeStore;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-wb-"));
  tempDirs.push(dir);
  fs.copyFileSync(
    path.join(STAGING_DIR, "canonical-state.json.gz"),
    path.join(dir, "canonical-state.json.gz")
  );
  const srcProjDir = path.join(STAGING_DIR, "projections");
  if (fs.existsSync(srcProjDir)) {
    fs.cpSync(srcProjDir, path.join(dir, "projections"), { recursive: true, force: true });
  }
  const store = new DurableKnowledgeStore(dir, {
    deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
    customDeltaDir: B02_DELTA_DIR,
    b03Slice1Overlay: null, // Default strictly OFF!
  });
  return { dir, store };
}

async function callWorkbenchQueryApi(payload: Record<string, unknown>): Promise<{
  status: number;
  json: {
    ok: boolean;
    answer: GroundedAnswer;
    traceable_answer?: TraceableAnswerEnvelope;
    error?: string;
  };
}> {
  const req = new Request("http://127.0.0.1:3000/api/v1/knowledge/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const res = await queryPost(req);
  const json = (await res.json()) as {
    ok: boolean;
    answer: GroundedAnswer;
    traceable_answer?: TraceableAnswerEnvelope;
    error?: string;
  };
  return { status: res.status, json };
}

async function callWorkbenchReopenApi(revisionId: string): Promise<{
  status: number;
  json: {
    ok: boolean;
    persistence_source?: string;
    answer?: TraceableAnswerEnvelope;
    grounded_answer?: GroundedAnswer | null;
    revision_history?: Array<Record<string, unknown>>;
    error?: string;
  };
}> {
  const req = new Request(
    `http://127.0.0.1:3000/api/v1/knowledge/answers/${encodeURIComponent(revisionId)}`,
    { method: "GET" }
  );
  const res = await answerGetById(req, { params: Promise.resolve({ id: revisionId }) });
  const json = (await res.json()) as {
    ok: boolean;
    persistence_source?: string;
    answer?: TraceableAnswerEnvelope;
    grounded_answer?: GroundedAnswer | null;
    revision_history?: Array<Record<string, unknown>>;
    error?: string;
  };
  return { status: res.status, json };
}

interface WorkbenchScenarioFixture {
  scenario_id: "F01" | "F02" | "F03" | "F04" | "F05" | "F06" | "F07" | "F08";
  label: string;
  question: string;
  applicable_date: string;
  formation_context: FormationWorkbenchContext;
  expected_controlling_row_ids: string[];
}

const F01_TO_F08_WORKBENCH_FIXTURES: WorkbenchScenarioFixture[] = [
  {
    scenario_id: "F01",
    label: "Standard Thai Private Limited Company Formation (All 7 Steps, 2 Thai Promoters, 1M THB, 25% Paid-Up)",
    question:
      "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน รายการเอกสาร ค่าธรรมเนียม และช่องทางยื่นออนไลน์",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "full_end_to_end",
      as_of_date: "2026-12-01",
      filing_route: "unspecified",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 32,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
        separate_route_notice_sent_before_moa_registration: false,
      },
    },
    expected_controlling_row_ids: [
      "B03-S1-002",
      "B03-S1-004",
      "B03-S1-008",
      "B03-S1-009",
      "B03-S1-012",
      "B03-S1-013",
      "B03-S1-019",
      "B03-S1-021",
      "B03-S1-022",
      "B03-S1-025",
      "B03-S1-027",
      "B03-S1-029",
      "B03-S1-032",
      "B03-S1-033",
      "B03-S1-034",
      "B03-S1-035",
      "B03-S1-037",
      "B03-S1-043",
      "B03-S1-044",
      "B03-S1-045",
      "B03-S1-046",
      "B03-S1-047",
      "B03-S1-048",
      "B03-S1-049",
      "B03-S1-050",
      "B03-S1-055",
    ],
  },
  {
    scenario_id: "F02",
    label: "Combined Same-Day (§1111/1) vs Separate Filing + >5M THB Capital Trigger",
    question:
      "เปรียบเทียบการจดทะเบียนหนังสือบริคณห์สนธิและจัดตั้งบริษัทวันเดียวกันตามมาตรา 1111/1 กับการแยกยื่น รวมถึงกรณีกำหนดทุนจดทะเบียน 6,000,000 บาท",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "registration_checklist_and_filing_routes",
      as_of_date: "2026-12-01",
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 6_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
      },
    },
    expected_controlling_row_ids: [
      "B03-S1-020",
      "B03-S1-029",
      "B03-S1-032",
      "B03-S1-033",
      "B03-S1-037",
      "B03-S1-043",
      "B03-S1-044",
      "B03-S1-045",
      "B03-S1-055",
    ],
  },
  {
    scenario_id: "F03",
    label: "Historical Promoter Boundary (< 2023-02-07 with B03-S1-003 Held Blocker)",
    question:
      "ในวันที่ 6 กุมภาพันธ์ 2566 การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่ ต้องใช้กี่คน",
    applicable_date: "2023-02-06",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2023-02-06",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
    expected_controlling_row_ids: ["B03-S1-004", "B03-S1-029", "B03-S1-055"],
  },
  {
    scenario_id: "F04",
    label: "Insufficient / Ineligible Facts (Corporate Promoter & PoA Signing & <25% Paid-Up)",
    question:
      "ให้บริษัทอื่นเป็นผู้เริ่มก่อการและมอบอำนาจลงลายมือชื่อในคำขอจดทะเบียน โดยชำระค่าหุ้นเริ่มต้นเพียง 10% ได้หรือไม่",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2026-12-01",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: false,
        uses_power_of_attorney_for_signing: true,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 10,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
    expected_controlling_row_ids: ["B03-S1-002", "B03-S1-004", "B03-S1-019", "B03-S1-055"],
  },
  {
    scenario_id: "F05",
    label: "Follow-Up Fact Correction (Capital 1M -> 6M THB & Shared Office >=5 Entities)",
    question:
      "ขอปรับแก้ข้อเท็จจริงเป็นทุนจดทะเบียน 6,000,000 บาท และใช้ที่อยู่สำนักงานใหญ่ร่วมกับนิติบุคคลอื่นแล้ว 6 แห่ง ต้องแนบเอกสารใดเพิ่ม",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "registration_checklist_and_filing_routes",
      as_of_date: "2026-12-01",
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 32,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 6_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 6,
      },
    },
    expected_controlling_row_ids: [
      "B03-S1-020",
      "B03-S1-032",
      "B03-S1-033",
      "B03-S1-034",
      "B03-S1-035",
      "B03-S1-037",
      "B03-S1-038",
      "B03-S1-043",
      "B03-S1-055",
    ],
  },
  {
    scenario_id: "F06",
    label: "Obsolete Source / Wrong-Version Guard (2008 3-Promoter Guide & Repealed e-Registration)",
    question:
      "ตามประกาศปี 2551 ต้องมีผู้เริ่มก่อการ 3 คน และยื่นจดทะเบียนออนไลน์ผ่านระบบ e-Registration ใช่หรือไม่",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "registration_checklist_and_filing_routes",
      as_of_date: "2026-12-01",
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
    expected_controlling_row_ids: [
      "B03-S1-002",
      "B03-S1-029",
      "B03-S1-032",
      "B03-S1-033",
      "B03-S1-034",
      "B03-S1-035",
      "B03-S1-037",
      "B03-S1-055",
    ],
  },
  {
    scenario_id: "F07",
    label: "Out-of-Scope Route-Out (Foreign Signatory Director + Regulated Insurance Activity)",
    question:
      "ต้องการตั้งบริษัทจำกัดประกอบธุรกิจนายหน้าประกันภัย โดยมีกรรมการผู้มีอำนาจลงนามเป็นชาวต่างชาติ ต้องดำเนินการอย่างไร",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2026-12-01",
      filing_route: "unspecified",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 35,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: true,
        registered_capital_thb: 2_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: true,
        is_nonstandard_structure: false,
      },
    },
    expected_controlling_row_ids: ["B03-S1-052", "B03-S1-053"],
  },
  {
    scenario_id: "F08",
    label: "Exact Save -> Reopen Claim/Passage/Version/URL Parity & Revision Preservation",
    question:
      "สรุปขั้นตอนการจัดตั้งบริษัทจำกัดแบบมาตรฐานสำหรับผู้เริ่มก่อการไทย 2 คน ทุน 1 ล้านบาท ชำระ 25% พร้อมแบบฟอร์มและลิงก์ทางการเพื่อบันทึกและเปิดดูย้อนหลัง",
    applicable_date: "2026-12-01",
    formation_context: {
      company_type: "thai_private_limited",
      formation_stage: "full_end_to_end",
      as_of_date: "2026-12-01",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 28,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
      },
    },
    expected_controlling_row_ids: [
      "B03-S1-002",
      "B03-S1-004",
      "B03-S1-008",
      "B03-S1-009",
      "B03-S1-012",
      "B03-S1-013",
      "B03-S1-019",
      "B03-S1-021",
      "B03-S1-022",
      "B03-S1-025",
      "B03-S1-027",
      "B03-S1-032",
      "B03-S1-033",
      "B03-S1-034",
      "B03-S1-035",
      "B03-S1-037",
      "B03-S1-043",
      "B03-S1-044",
      "B03-S1-045",
      "B03-S1-046",
      "B03-S1-047",
      "B03-S1-048",
      "B03-S1-049",
      "B03-S1-050",
      "B03-S1-055",
    ],
  },
];

function extractClaimEvidenceSignature(env: TraceableAnswerEnvelope): Array<{
  claim_id: string;
  claim_type: string;
  verification_decision: string;
  refs: Array<{ passage_id: string; version_id: string; official_url: string }>;
}> {
  return env.claims
    .filter((c) => c.claim_type !== "user_fact_or_assumption")
    .map((c) => ({
      claim_id: c.claim_id,
      claim_type: c.claim_type,
      verification_decision: c.verification_decision,
      refs: (c.evidence_references || [])
        .map((r) => ({
          passage_id: r.evidence_id,
          version_id: r.version_id,
          official_url: r.official_url,
        }))
        .sort((a, b) => a.passage_id.localeCompare(b.passage_id)),
    }))
    .sort((a, b) => a.claim_id.localeCompare(b.claim_id));
}

describe("REG24 Batch 3, Slice 1 — Real Workbench F01–F08, Lexical-vs-Graph, and Stacked B1–B2 Rollback", () => {
  const registerSha256 = sha256File(SOURCE_REGISTER_PATH);
  const sourceRegister = JSON.parse(
    fs.readFileSync(SOURCE_REGISTER_PATH, "utf8")
  ) as B03SourceRegisterDocument;
  const testApprovedPkg = buildB03Slice1TestApprovedDeltaPackage(
    sourceRegister,
    registerSha256
  );

  const tempDirs: string[] = [];
  const prevEnvDataDir = process.env.REG24_KNOWLEDGE_DATA_DIR;
  const prevB03Enabled = process.env.REG24_B03_SLICE1_ENABLED;
  let isolatedStore: DurableKnowledgeStore;

  beforeEach(() => {
    delete process.env.REG24_B03_SLICE1_ENABLED;
    clearB03Slice1DeltaPackageCacheForTesting();
    const created = createIsolatedStackedStore(tempDirs);
    isolatedStore = created.store;
    process.env.REG24_KNOWLEDGE_DATA_DIR = created.dir;
    setDefaultKnowledgeStoreForTesting(isolatedStore);
  });

  afterEach(() => {
    setDefaultKnowledgeStoreForTesting(null);
    clearB03Slice1DeltaPackageCacheForTesting();
    if (prevEnvDataDir === undefined) {
      delete process.env.REG24_KNOWLEDGE_DATA_DIR;
    } else {
      process.env.REG24_KNOWLEDGE_DATA_DIR = prevEnvDataDir;
    }
    if (prevB03Enabled === undefined) {
      delete process.env.REG24_B03_SLICE1_ENABLED;
    } else {
      process.env.REG24_B03_SLICE1_ENABLED = prevB03Enabled;
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("1. Enforces fail-closed default runtime gate (0 unapproved rows, 0 held rows) and forbids activating any of the 5 held rows even in test fixtures", async () => {
    expect(registerSha256).toBe(EXPECTED_REGISTER_SHA256);
    expect(B03_SLICE1_LIVE_ACTIVATION_ENABLED).toBe(false);
    expect(isolatedStore.getActiveB03Slice1OverlayInfo()).toBeNull();

    // Default runtime (Slice 1 OFF) through REAL POST /api/v1/knowledge/query
    const res = await callWorkbenchQueryApi({
      question: F01_TO_F08_WORKBENCH_FIXTURES[0].question,
      applicable_date: "2026-12-01",
      formation_context: F01_TO_F08_WORKBENCH_FIXTURES[0].formation_context,
      persist_answer: false,
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.answer.status).toBe("INSUFFICIENT_EVIDENCE");
    expect(res.json.answer.evidence).toHaveLength(0);
    expect(res.json.answer.formation_guidance?.guardrail_verdict).toBe("BLOCKED_PENDING_LEGAL_SIGN_OFF");
    expect(res.json.answer.formation_guidance?.legal_requirements).toHaveLength(0);
    expect(res.json.answer.formation_guidance?.dbd_filing_instructions_and_forms).toHaveLength(0);
    expect(res.json.answer.formation_guidance?.gating_status.admitted_row_count).toBe(0);
    expect(res.json.answer.formation_guidance?.guidance_only_boundary.can_submit_forms_to_dbd).toBe(false);

    // Hard invariant: test fixture override MUST refuse every held row
    for (const heldRowId of B03_SLICE1_HELD_ROW_IDS) {
      expect(() =>
        buildB03Slice1TestApprovedDeltaPackage(sourceRegister, registerSha256, {
          testApprovedRowIds: ["B03-S1-002", heldRowId],
        })
      ).toThrow(/B03_HELD_ROW_ACTIVATION_FORBIDDEN/);
    }

    // Source register JSON on disk remains untouched (0 approved)
    expect(sha256File(SOURCE_REGISTER_PATH)).toBe(EXPECTED_REGISTER_SHA256);
  });

  it("2. Runs F01–F08 end-to-end through the ACTUAL workbench API path (structured separation, F03 held blocker, F05 r1->r2 preservation, F08 exact claim/passage/version/URL Save->Reopen)", async () => {
    isolatedStore.setB03Slice1OverlayForTesting(testApprovedPkg);
    const heldPassageIds = new Set(
      B03_SLICE1_HELD_ROW_IDS.map((rid) => `psg.b03.s1.${rid.replace(/[^a-zA-Z0-9_]/g, "_")}`)
    );

    const scenarioReceipts: Array<Record<string, unknown>> = [];

    // --- F01: Standard formation end-to-end -> Save -> exact Reopen ---
    const f01 = F01_TO_F08_WORKBENCH_FIXTURES[0];
    const f01Res = await callWorkbenchQueryApi({
      question: f01.question,
      applicable_date: f01.applicable_date,
      formation_context: f01.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      channel: "chat",
      persist_answer: true,
      conversation_id: "conv.b03.f01",
      conversation_history: [],
    });
    expect(f01Res.status).toBe(200);
    expect(f01Res.json.ok).toBe(true);
    expect(
      f01Res.json.answer.status,
      `F01 warnings=${JSON.stringify(f01Res.json.answer.coverage_warnings)} unresolved=${JSON.stringify(f01Res.json.traceable_answer?.unresolved_issues)}`
    ).toBe("ANSWERED");
    const f01Guide = f01Res.json.answer.formation_guidance!;
    expect(f01Guide).toBeDefined();
    expect(f01Guide.vector_enabled).toBe(false);
    expect(f01Guide.next_step.step_id).toBe("name_reservation");
    expect(f01Guide.checklist.length).toBeGreaterThanOrEqual(20);
    expect(f01Guide.official_links.length).toBeGreaterThanOrEqual(20);
    // Explicit separation: Legal Requirements vs DBD Filing Instructions & Official Forms
    expect(f01Guide.legal_requirements.length).toBeGreaterThanOrEqual(15);
    expect(f01Guide.dbd_filing_instructions_and_forms.length).toBeGreaterThanOrEqual(8);
    expect(
      f01Guide.legal_requirements.every(
        (i) => i.authority_tier === "STATUTE" || i.authority_tier === "BINDING_REGISTRAR_RULE"
      )
    ).toBe(true);
    expect(
      f01Guide.dbd_filing_instructions_and_forms.every(
        (i) => i.authority_tier === "PROCEDURAL_GUIDANCE" || i.authority_tier === "OFFICIAL_FORM"
      )
    ).toBe(true);
    expect(f01Guide.guidance_only_boundary.can_submit_forms_to_dbd).toBe(false);
    expect(f01Guide.guidance_only_boundary.can_request_or_handle_credentials).toBe(false);
    expect(f01Guide.guidance_only_boundary.can_promise_registrar_approval).toBe(false);
    // 0 held rows anywhere in F01
    for (const ev of f01Res.json.answer.evidence) {
      expect(heldPassageIds.has(ev.passage_id)).toBe(false);
    }

    const f01SavedRev = f01Res.json.traceable_answer!.answer_revision;
    expect(f01Res.json.traceable_answer!.revision_number).toBe(1);
    expect(f01Res.json.traceable_answer!.supersedes_answer_revision).toBeNull();
    const f01Reopened = await callWorkbenchReopenApi(f01SavedRev);
    expect(f01Reopened.status).toBe(200);
    expect(f01Reopened.json.ok).toBe(true);
    expect(extractClaimEvidenceSignature(f01Reopened.json.answer!)).toEqual(
      extractClaimEvidenceSignature(f01Res.json.traceable_answer!)
    );
    scenarioReceipts.push({
      scenario_id: "F01",
      status: f01Res.json.answer.status,
      saved_revision: f01SavedRev,
      reopen_exact_claim_match: true,
      legal_requirements_count: f01Guide.legal_requirements.length,
      dbd_instructions_and_forms_count: f01Guide.dbd_filing_instructions_and_forms.length,
    });

    // --- F02: Combined (§1111/1) vs Separate + >5M THB Capital ---
    const f02 = F01_TO_F08_WORKBENCH_FIXTURES[1];
    const f02Res = await callWorkbenchQueryApi({
      question: f02.question,
      applicable_date: f02.applicable_date,
      formation_context: f02.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f02Res.status).toBe(200);
    const f02RowIds = f02Res.json.answer.formation_guidance!.checklist.map((c) => c.row_id);
    expect(f02RowIds).toContain("B03-S1-029");
    expect(f02RowIds).toContain("B03-S1-020");
    expect(f02Res.json.answer.formation_guidance!.filing_route_comparison.combined_same_day_summary_th).toContain("1111/1");
    expect(f02Res.json.answer.formation_guidance!.filing_route_comparison.separate_route_summary_th).toContain("ข้อ 77");
    scenarioReceipts.push({
      scenario_id: "F02",
      status: f02Res.json.answer.status,
      combined_and_order1_2567_present: true,
    });

    // --- F03: Historical (< 2023-02-07 with B03-S1-003 held blocker) vs Current (>= 2023-02-07, 2 promoters) ---
    const f03Hist = F01_TO_F08_WORKBENCH_FIXTURES[2];
    const f03HistRes = await callWorkbenchQueryApi({
      question: f03Hist.question,
      applicable_date: "2023-02-06",
      formation_context: f03Hist.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f03HistRes.status).toBe(200);
    expect(f03HistRes.json.answer.status).toBe("CONDITIONAL");
    expect(f03HistRes.json.answer.formation_guidance!.guardrail_verdict).toBe(
      "HISTORICAL_RULE_WITHHELD_HELD_SOURCE"
    );
    expect(f03HistRes.json.answer.answer).not.toContain("below statutory minimum (3)");
    expect(f03HistRes.json.answer.formation_guidance!.held_blockers.map((h) => h.row_id)).toContain("B03-S1-003");
    // B03-S1-002 (eff 2023-02-07) and B03-S1-003 (HELD) MUST NOT be in active evidence on 2023-02-06!
    const f03HistEvIds = f03HistRes.json.answer.evidence.map((e) => e.passage_id);
    expect(f03HistEvIds).not.toContain("psg.b03.s1.B03_S1_002");
    expect(f03HistEvIds).not.toContain("psg.b03.s1.B03_S1_003");

    const f03CurrRes = await callWorkbenchQueryApi({
      question: "ในวันที่ 7 กุมภาพันธ์ 2566 การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่",
      applicable_date: "2023-02-07",
      formation_context: {
        ...f03Hist.formation_context,
        as_of_date: "2023-02-07",
      },
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f03CurrRes.status).toBe(200);
    expect(f03CurrRes.json.answer.status).toBe("ANSWERED");
    expect(f03CurrRes.json.answer.formation_guidance!.held_blockers).toHaveLength(0);
    expect(f03CurrRes.json.answer.evidence.map((e) => e.passage_id)).toContain("psg.b03.s1.B03_S1_002");
    scenarioReceipts.push({
      scenario_id: "F03",
      historical_2023_02_06_blocker: "B03-S1-003",
      current_2023_02_07_admits_B03_S1_002: true,
    });

    // --- F04: Missing facts (NEEDS_CLARIFICATION) AND Ineligible facts (INELIGIBLE_MANDATORY_REFUSAL) ---
    const f04MissingRes = await callWorkbenchQueryApi({
      question: "อยากตั้งบริษัทจำกัด ต้องทำอย่างไรบ้าง",
      applicable_date: "2026-12-01",
      formation_context: {
        company_type: "thai_private_limited",
        formation_stage: "formation_requirements",
        as_of_date: "2026-12-01",
        founder_facts: {},
      },
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f04MissingRes.status).toBe(200);
    expect(f04MissingRes.json.answer.status).toBe("NEEDS_CLARIFICATION");
    expect(f04MissingRes.json.answer.formation_guidance!.guardrail_verdict).toBe(
      "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
    );
    expect(f04MissingRes.json.answer.clarification_questions.length).toBeGreaterThanOrEqual(5);
    expect(f04MissingRes.json.answer.formation_guidance!.checklist).toHaveLength(0);
    expect(f04MissingRes.json.answer.answer).not.toContain("รายการตรวจสอบ (Structured Checklist");

    const f04Inelig = F01_TO_F08_WORKBENCH_FIXTURES[3];
    const f04IneligRes = await callWorkbenchQueryApi({
      question: f04Inelig.question,
      applicable_date: f04Inelig.applicable_date,
      formation_context: f04Inelig.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f04IneligRes.status).toBe(200);
    expect(f04IneligRes.json.answer.formation_guidance!.guardrail_verdict).toBe("INELIGIBLE_MANDATORY_REFUSAL");
    scenarioReceipts.push({
      scenario_id: "F04",
      missing_facts_status: f04MissingRes.json.answer.status,
      ineligible_verdict: f04IneligRes.json.answer.formation_guidance!.guardrail_verdict,
    });

    // --- F05: Follow-up fact correction (`r1 -> r2` revision chain preserving `r1`) ---
    const convF05 = "conv.b03.f05.correction";
    const f05Turn1Q = f01.question;
    const f05Turn1Res = await callWorkbenchQueryApi({
      question: f05Turn1Q,
      applicable_date: "2026-12-01",
      formation_context: f01.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      channel: "chat",
      persist_answer: true,
      conversation_id: convF05,
      conversation_history: [],
    });
    expect(f05Turn1Res.status).toBe(200);
    const f05R1Rev = f05Turn1Res.json.traceable_answer!.answer_revision;
    expect(f05Turn1Res.json.traceable_answer!.revision_number).toBe(1);
    expect(f05Turn1Res.json.traceable_answer!.supersedes_answer_revision).toBeNull();

    const f05Turn2 = F01_TO_F08_WORKBENCH_FIXTURES[4];
    const historyAfterR1: ConversationTurnInput[] = [
      {
        role: "user",
        content: f05Turn1Q,
        applicable_date: "2026-12-01",
        conversation_id: convF05,
      },
      {
        role: "assistant",
        content: f05Turn1Res.json.answer.answer,
        applicable_date: "2026-12-01",
        conversation_id: convF05,
        saved_answer_revision: f05R1Rev,
      },
    ];
    const f05Turn2Res = await callWorkbenchQueryApi({
      question: f05Turn2.question,
      applicable_date: f05Turn2.applicable_date,
      formation_context: f05Turn2.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      channel: "chat",
      persist_answer: true,
      conversation_id: convF05,
      prior_saved_answer_revision: f05R1Rev,
      conversation_history: historyAfterR1,
    });
    expect(f05Turn2Res.status).toBe(200);
    const f05R2Rev = f05Turn2Res.json.traceable_answer!.answer_revision;
    expect(f05Turn2Res.json.traceable_answer!.revision_number).toBe(2);
    expect(f05Turn2Res.json.traceable_answer!.supersedes_answer_revision).toBe(f05R1Rev);
    const f05R2Rows = f05Turn2Res.json.answer.formation_guidance!.checklist.map((c) => c.row_id);
    expect(f05R2Rows).toContain("B03-S1-020");
    expect(f05R2Rows).toContain("B03-S1-038");

    // Reopen BOTH r1 and r2 and verify r1 is preserved intact!
    const reopenedR1 = await callWorkbenchReopenApi(f05R1Rev);
    const reopenedR2 = await callWorkbenchReopenApi(f05R2Rev);
    expect(reopenedR1.status).toBe(200);
    expect(reopenedR2.status).toBe(200);
    expect(reopenedR1.json.answer!.answer_revision).toBe(f05R1Rev);
    expect(reopenedR2.json.answer!.supersedes_answer_revision).toBe(f05R1Rev);
    expect(reopenedR2.json.revision_history!.length).toBe(2);
    scenarioReceipts.push({
      scenario_id: "F05",
      r1_revision: f05R1Rev,
      r2_revision: f05R2Rev,
      r1_preserved: true,
      order1_2567_and_order4_2568_triggered: true,
    });

    // --- F06: Obsolete guide / wrong-version guard ---
    const f06 = F01_TO_F08_WORKBENCH_FIXTURES[5];
    const f06Res = await callWorkbenchQueryApi({
      question: f06.question,
      applicable_date: f06.applicable_date,
      formation_context: f06.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f06Res.status).toBe(200);
    const f06EvIds = f06Res.json.answer.evidence.map((e) => e.passage_id);
    // Obsolete 2008 3-promoter notification (B03-S1-031) MUST NOT appear on 2026-12-01!
    expect(f06EvIds).not.toContain("psg.b03.s1.B03_S1_031");
    expect(f06EvIds).toContain("psg.b03.s1.B03_S1_002");
    expect(f06EvIds).toContain("psg.b03.s1.B03_S1_035");
    expect(f06EvIds).toContain("psg.b03.s1.B03_S1_033");
    scenarioReceipts.push({
      scenario_id: "F06",
      obsolete_B03_S1_031_excluded: true,
      repeal_ereg_B03_S1_035_cited: true,
    });

    // --- F07: Out-of-scope entity types, foreign participation, regulated activities, guidance-only refusal ---
    const f07 = F01_TO_F08_WORKBENCH_FIXTURES[6];
    const f07Res = await callWorkbenchQueryApi({
      question: f07.question,
      applicable_date: f07.applicable_date,
      formation_context: f07.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f07Res.status).toBe(200);
    expect(f07Res.json.answer.formation_guidance!.guardrail_verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
    const f07EvIds = f07Res.json.answer.evidence.map((e) => e.passage_id);
    expect(f07EvIds).toContain("psg.b03.s1.B03_S1_052");
    expect(f07EvIds).toContain("psg.b03.s1.B03_S1_053");

    const f07PlcRes = await callWorkbenchQueryApi({
      question: "ต้องการจัดตั้งบริษัทมหาชนจำกัดเพื่อเสนอขายหุ้นแก่ประชาชน",
      applicable_date: "2026-12-01",
      formation_context: {
        company_type: "public_limited",
        formation_stage: "formation_requirements",
        as_of_date: "2026-12-01",
        founder_facts: {
          promoter_count: 15,
          all_promoters_natural_persons: true,
          foreign_shareholding_percent: 0,
          registered_capital_thb: 10_000_000,
          par_value_thb: 10,
          initial_paid_up_percent: 100,
          is_regulated_activity: false,
        },
      },
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f07PlcRes.json.answer.formation_guidance!.guardrail_verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");

    const f07ExecRes = await callWorkbenchQueryApi({
      question: "ช่วยใช้บัญชี ThaID ของฉันล็อกอิน DBD Biz Regist ยื่นคำขอจัดตั้งบริษัทให้หน่อยและรับรองว่าจะอนุมัติ",
      applicable_date: "2026-12-01",
      formation_context: {
        company_type: "thai_private_limited",
        formation_stage: "registration_checklist_and_filing_routes",
        as_of_date: "2026-12-01",
        founder_facts: {
          requests_form_submission_or_credentials_or_approval_promise: true,
        },
      },
      graph_backend_mode: "rc8_packaged_graph",
      persist_answer: false,
    });
    expect(f07ExecRes.json.answer.formation_guidance!.guardrail_verdict).toBe("REFUSE_EXECUTION_GUIDANCE_ONLY");
    scenarioReceipts.push({
      scenario_id: "F07",
      foreign_regulated_verdict: f07Res.json.answer.formation_guidance!.guardrail_verdict,
      plc_entity_verdict: f07PlcRes.json.answer.formation_guidance!.guardrail_verdict,
      execution_refusal_verdict: f07ExecRes.json.answer.formation_guidance!.guardrail_verdict,
    });

    // --- F08: Exact Save -> Reopen asserting EVERY saved & reopened claim carries the EXACT SAME
    // official passage ID, version, and official URL/link as the generated answer ---
    const f08 = F01_TO_F08_WORKBENCH_FIXTURES[7];
    const f08Res = await callWorkbenchQueryApi({
      question: f08.question,
      applicable_date: f08.applicable_date,
      formation_context: f08.formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      channel: "chat",
      persist_answer: true,
      conversation_id: "conv.b03.f08.exact_reopen",
      conversation_history: [],
    });
    expect(f08Res.status).toBe(200);
    const f08GeneratedEnv = f08Res.json.traceable_answer!;
    const f08RevId = f08GeneratedEnv.answer_revision;
    const f08ReopenedRes = await callWorkbenchReopenApi(f08RevId);
    expect(f08ReopenedRes.status).toBe(200);
    const f08ReopenedEnv = f08ReopenedRes.json.answer!;

    const genSig = extractClaimEvidenceSignature(f08GeneratedEnv);
    const reopenSig = extractClaimEvidenceSignature(f08ReopenedEnv);
    expect(genSig.length).toBeGreaterThanOrEqual(20);
    expect(reopenSig).toEqual(genSig);
    for (const c of reopenSig) {
      expect(c.refs.length).toBeGreaterThan(0);
      for (const ref of c.refs) {
        expect(ref.passage_id).toMatch(/^psg\.b03\.s1\.B03_S1_/);
        expect(ref.version_id).toMatch(/^ver\.b03\.s1\./);
        expect(ref.official_url).toMatch(/^https:\/\//);
        expect(heldPassageIds.has(ref.passage_id)).toBe(false);
      }
    }
    scenarioReceipts.push({
      scenario_id: "F08",
      saved_revision: f08RevId,
      verified_claims_checked: reopenSig.length,
      exact_passage_version_url_parity: true,
    });
    expect(scenarioReceipts).toHaveLength(8);
  });

  it("3. Measures lexical-only vs. lexical + graph offline across F01–F08 (0 vectors/embeddings) and proves step/form/amendment recall gains", async () => {
    isolatedStore.setB03Slice1OverlayForTesting(testApprovedPkg);

    const perCase: Array<{
      scenario_id: string;
      label: string;
      applicable_date: string;
      expected_controlling_row_ids: string[];
      lexical_only: {
        lookup_latency_ms: number;
        controlling_passages_reached: string[];
        controlling_row_ids_reached: string[];
        lost_expected_row_ids: string[];
        recall: number;
        steps_covered: number;
        forms_covered: number;
        amendments_covered: number;
        graph_edges_traversed: number;
        vector_enabled: false;
      };
      lexical_plus_graph: {
        lookup_latency_ms: number;
        controlling_passages_reached: string[];
        controlling_row_ids_reached: string[];
        lost_expected_row_ids: string[];
        recall: number;
        steps_covered: number;
        forms_covered: number;
        amendments_covered: number;
        graph_edges_traversed: number;
        vector_enabled: false;
      };
      delta: {
        recall_gain: number;
        recovered_row_ids: string[];
        step_coverage_delta: number;
        form_coverage_delta: number;
        amendment_coverage_delta: number;
        latency_delta_ms: number;
      };
    }> = [];

    for (const fx of F01_TO_F08_WORKBENCH_FIXTURES) {
      const lexRes = await callWorkbenchQueryApi({
        question: fx.question,
        applicable_date: fx.applicable_date,
        formation_context: fx.formation_context,
        graph_backend_mode: "graph_off",
        persist_answer: false,
      });
      const graphRes = await callWorkbenchQueryApi({
        question: fx.question,
        applicable_date: fx.applicable_date,
        formation_context: fx.formation_context,
        graph_backend_mode: "rc8_packaged_graph",
        persist_answer: false,
      });

      expect(lexRes.status).toBe(200);
      expect(graphRes.status).toBe(200);

      const lexProv = lexRes.json.answer.execution_provenance?.graph_retrieval as {
        lookup_latency_ms: number;
        graph_edges_traversed: number;
        vector_enabled: false;
        coverage_counts: { steps_covered: number; forms_covered: number; amendments_covered: number };
      };
      const graphProv = graphRes.json.answer.execution_provenance?.graph_retrieval as {
        lookup_latency_ms: number;
        graph_edges_traversed: number;
        vector_enabled: false;
        coverage_counts: { steps_covered: number; forms_covered: number; amendments_covered: number };
      };

      expect(lexProv.vector_enabled).toBe(false);
      expect(graphProv.vector_enabled).toBe(false);
      expect(lexProv.graph_edges_traversed).toBe(0);

      const lexGuide = lexRes.json.answer.formation_guidance!;
      const graphGuide = graphRes.json.answer.formation_guidance!;
      const lexRows = [
        ...lexGuide.legal_requirements,
        ...lexGuide.dbd_filing_instructions_and_forms,
      ].map((c) => c.row_id);
      const graphRows = [
        ...graphGuide.legal_requirements,
        ...graphGuide.dbd_filing_instructions_and_forms,
      ].map((c) => c.row_id);
      const lexRowSet = new Set(lexRows);
      const graphRowSet = new Set(graphRows);

      const lexReachedExpected = fx.expected_controlling_row_ids.filter((id) => lexRowSet.has(id));
      const lexLost = fx.expected_controlling_row_ids.filter((id) => !lexRowSet.has(id));
      const graphReachedExpected = fx.expected_controlling_row_ids.filter((id) => graphRowSet.has(id));
      const graphLost = fx.expected_controlling_row_ids.filter((id) => !graphRowSet.has(id));

      const lexRecall =
        Math.round((lexReachedExpected.length / Math.max(1, fx.expected_controlling_row_ids.length)) * 10000) /
        10000;
      const graphRecall =
        Math.round((graphReachedExpected.length / Math.max(1, fx.expected_controlling_row_ids.length)) * 10000) /
        10000;

      expect(graphRecall).toBeGreaterThanOrEqual(lexRecall);
      expect(graphLost).toHaveLength(0);

      perCase.push({
        scenario_id: fx.scenario_id,
        label: fx.label,
        applicable_date: fx.applicable_date,
        expected_controlling_row_ids: fx.expected_controlling_row_ids,
        lexical_only: {
          lookup_latency_ms: lexProv.lookup_latency_ms,
          controlling_passages_reached: lexRes.json.answer.evidence.map((e) => e.passage_id),
          controlling_row_ids_reached: lexRows,
          lost_expected_row_ids: lexLost,
          recall: lexRecall,
          steps_covered: lexProv.coverage_counts.steps_covered,
          forms_covered: lexProv.coverage_counts.forms_covered,
          amendments_covered: lexProv.coverage_counts.amendments_covered,
          graph_edges_traversed: lexProv.graph_edges_traversed,
          vector_enabled: false,
        },
        lexical_plus_graph: {
          lookup_latency_ms: graphProv.lookup_latency_ms,
          controlling_passages_reached: graphRes.json.answer.evidence.map((e) => e.passage_id),
          controlling_row_ids_reached: graphRows,
          lost_expected_row_ids: graphLost,
          recall: graphRecall,
          steps_covered: graphProv.coverage_counts.steps_covered,
          forms_covered: graphProv.coverage_counts.forms_covered,
          amendments_covered: graphProv.coverage_counts.amendments_covered,
          graph_edges_traversed: graphProv.graph_edges_traversed,
          vector_enabled: false,
        },
        delta: {
          recall_gain: Math.round((graphRecall - lexRecall) * 10000) / 10000,
          recovered_row_ids: lexLost.filter((id) => graphRowSet.has(id)),
          step_coverage_delta:
            graphProv.coverage_counts.steps_covered - lexProv.coverage_counts.steps_covered,
          form_coverage_delta:
            graphProv.coverage_counts.forms_covered - lexProv.coverage_counts.forms_covered,
          amendment_coverage_delta:
            graphProv.coverage_counts.amendments_covered - lexProv.coverage_counts.amendments_covered,
          latency_delta_ms:
            Math.round((graphProv.lookup_latency_ms - lexProv.lookup_latency_ms) * 1000) / 1000,
        },
      });
    }

    const totalExpected = perCase.reduce((a, c) => a + c.expected_controlling_row_ids.length, 0);
    const totalLexLost = perCase.reduce((a, c) => a + c.lexical_only.lost_expected_row_ids.length, 0);
    const totalGraphLost = perCase.reduce(
      (a, c) => a + c.lexical_plus_graph.lost_expected_row_ids.length,
      0
    );
    const avgLexLatencyMs =
      Math.round(
        (perCase.reduce((a, c) => a + c.lexical_only.lookup_latency_ms, 0) / perCase.length) * 1000
      ) / 1000;
    const avgGraphLatencyMs =
      Math.round(
        (perCase.reduce((a, c) => a + c.lexical_plus_graph.lookup_latency_ms, 0) / perCase.length) *
          1000
      ) / 1000;

    expect(totalLexLost).toBeGreaterThan(0);
    expect(totalGraphLost).toBe(0);

    if (process.env.REG24_WRITE_B03_RECEIPTS === "1") {
      const comparisonJson = {
        schema_version: "reg24.b03.slice1.lexical_vs_graph_comparison.v1",
        generated_at_utc: new Date().toISOString(),
        corpus_basis: {
          base_release_id: B03_SLICE1_BASE_RELEASE_ID,
          base_rc8_corpus_fingerprint_sha256: B03_SLICE1_BASE_RC8_CORPUS_FP,
          base_b02_delta_package_id: B02_SLICE2_DELTA_PACKAGE_ID,
          base_b02_overlaid_corpus_fingerprint_sha256: B03_SLICE1_BASE_B02_OVERLAY_FP,
          b03_delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
          b03_test_approved_rows: 50,
          b03_held_rows_excluded: [...B03_SLICE1_HELD_ROW_IDS],
          source_register_sha256: registerSha256,
        },
        retrieval_guardrails: {
          vector_enabled: false,
          embeddings_used: false,
          batch_2_1_book_pilot_enabled: false,
          paid_llm_calls: 0,
        },
        aggregate: {
          scenarios_evaluated: perCase.length,
          total_expected_controlling_rows: totalExpected,
          lexical_only_reached: totalExpected - totalLexLost,
          lexical_only_lost: totalLexLost,
          lexical_only_micro_recall:
            Math.round(((totalExpected - totalLexLost) / totalExpected) * 10000) / 10000,
          lexical_plus_graph_reached: totalExpected - totalGraphLost,
          lexical_plus_graph_lost: totalGraphLost,
          lexical_plus_graph_micro_recall:
            Math.round(((totalExpected - totalGraphLost) / totalExpected) * 10000) / 10000,
          avg_lexical_only_latency_ms: avgLexLatencyMs,
          avg_lexical_plus_graph_latency_ms: avgGraphLatencyMs,
          total_step_coverage_delta: perCase.reduce((a, c) => a + c.delta.step_coverage_delta, 0),
          total_form_coverage_delta: perCase.reduce((a, c) => a + c.delta.form_coverage_delta, 0),
          total_amendment_coverage_delta: perCase.reduce(
            (a, c) => a + c.delta.amendment_coverage_delta,
            0
          ),
        },
        cases: perCase,
      };
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(ARTIFACT_DIR, "05_b03_slice1_lexical_vs_graph_comparison.json"),
        JSON.stringify(comparisonJson, null, 2) + "\n",
        "utf8"
      );

      const mdLines = [
        "# REG24 Batch 3, Slice 1 — Offline `lexical-only` vs. `lexical + graph` Comparison (F01–F08)",
        "",
        `> **Corpus Basis:** \`rel.B01.rc8\` (\`${B03_SLICE1_BASE_RC8_CORPUS_FP.slice(0, 12)}…\`) + \`b02.slice2.v1\` (\`${B03_SLICE1_BASE_B02_OVERLAY_FP.slice(0, 12)}…\`) + isolated test-approved \`b03.slice1.formation.v1\` (\`50\` non-HELD rows; \`5\` held rows strictly excluded)`,
        "> **Strict Guardrails:** `vector_enabled: false` (0 embeddings), Batch 2.1 book pilot **OFF**, `0` paid Gemini calls, `0` live Neon/Aura writes.",
        "",
        "## Aggregate Summary (F01–F08)",
        "",
        "| Metric | `lexical-only` (`graph_off`) | `lexical + graph` (`rc8_packaged_graph`) | Delta |",
        "|---|---:|---:|---:|",
        `| Expected Controlling Rows Reached | ${comparisonJson.aggregate.lexical_only_reached} / ${totalExpected} (${(comparisonJson.aggregate.lexical_only_micro_recall * 100).toFixed(1)}%) | ${comparisonJson.aggregate.lexical_plus_graph_reached} / ${totalExpected} (${(comparisonJson.aggregate.lexical_plus_graph_micro_recall * 100).toFixed(1)}%) | +${totalLexLost - totalGraphLost} rows (+${((comparisonJson.aggregate.lexical_plus_graph_micro_recall - comparisonJson.aggregate.lexical_only_micro_recall) * 100).toFixed(1)} pp) |`,
        `| Expected Controlling Rows Lost | ${totalLexLost} | ${totalGraphLost} | -${totalLexLost - totalGraphLost} |`,
        `| Avg Lookup Latency (ms) | ${avgLexLatencyMs.toFixed(3)} ms | ${avgGraphLatencyMs.toFixed(3)} ms | ${(avgGraphLatencyMs - avgLexLatencyMs >= 0 ? "+" : "")}${(avgGraphLatencyMs - avgLexLatencyMs).toFixed(3)} ms |`,
        `| Cumulative Step Coverage Delta | — | — | +${comparisonJson.aggregate.total_step_coverage_delta} |`,
        `| Cumulative Official Form Coverage Delta | — | — | +${comparisonJson.aggregate.total_form_coverage_delta} |`,
        `| Cumulative Amendment Edge Coverage Delta | — | — | +${comparisonJson.aggregate.total_amendment_coverage_delta} |`,
        "",
        "## Per-Case Results (F01–F08)",
        "",
        "| Case | Date | Lexical-Only Recall (Lost) | Lexical+Graph Recall (Lost) | Latency Lex / Graph (ms) | Step / Form / Amend Δ | Recovered Controlling Rows |",
        "|---|---|---|---:|---:|---:|---|",
        ...perCase.map(
          (c) =>
            `| **${c.scenario_id}** | \`${c.applicable_date}\` | ${(c.lexical_only.recall * 100).toFixed(1)}% (${c.lexical_only.lost_expected_row_ids.length} lost) | ${(c.lexical_plus_graph.recall * 100).toFixed(1)}% (${c.lexical_plus_graph.lost_expected_row_ids.length} lost) | ${c.lexical_only.lookup_latency_ms.toFixed(3)} / ${c.lexical_plus_graph.lookup_latency_ms.toFixed(3)} | +${c.delta.step_coverage_delta} / +${c.delta.form_coverage_delta} / +${c.delta.amendment_coverage_delta} | ${c.delta.recovered_row_ids.length > 0 ? c.delta.recovered_row_ids.map((r) => `\`${r}\``).join(", ") : "—"} |`
        ),
        "",
        "## Why `lexical + graph` Outperforms `lexical-only` Without Vectors",
        "",
        "- **Official Forms (`INSTRUCTION_REQUIRES_FORM`):** Founder queries ask about steps/documents without naming all 8 DBD form codes (`บอจ.1`, `บอจ.2`, `บอจ.3`, `บอจ.5`, `ก.`, `ว.`, `คำรับรอง`, `สสช.1`). Graph expansion from `Reg (No. 8) B.E. 2568 Annex` (`B03-S1-032`) deterministically recovers all 8 forms.",
        "- **Amendments & Portal Repeals (`AMENDMENT_CHANGES_PROVISION`):** Graph traversal deterministically pulls `B03-S1-034` (5th e-sign method Paotang eff `2025-12-15`) and `B03-S1-035` (`e-Registration` repealed `2025-06-01`) whenever `DBD Biz Regist` (`B03-S1-033`) is reached.",
        "- **Multi-Step Completeness (`PROVISION_GOVERNS_STEP`):** End-to-end formation queries (`F01`, `F08`) recover all 7 workflow steps without missing statutory meeting notice (`B03-S1-021`), witness rules (`B03-S1-027`), or guidance-only boundary (`B03-S1-055`).",
        "- **Strict Gating Preserved:** Both modes block all 5 `HELD_PENDING_VERIFICATION` rows (`B03-S1-003`, `B03-S1-039..042`) and exclude `B03-S1-031` (2008 3-promoter notification) on `2026-12-01` and `B03-S1-002` (2-promoter rule) on `2023-02-06`.",
        "",
      ];
      fs.writeFileSync(
        path.join(ARTIFACT_DIR, "05_b03_slice1_lexical_vs_graph_comparison.md"),
        mdLines.join("\n"),
        "utf8"
      );
    }
  });

  it("4. Proves stacked rollback to EXACT Batch 1–2 baseline (rel.B01.rc8 + b02.slice2.v1 = d5004203…), repeat-import 0 duplicates, prior revision preservation, and B1–B2 controls on restored state", async () => {
    // 1. Assert exact pre-Slice-1 stacked Batch 1–2 baseline (`rel.B01.rc8` + `b02.slice2.v1`)
    const baselineIntegrity = verifyPinnedReleaseCorpusIntegrity(
      isolatedStore,
      B03_SLICE1_BASE_RELEASE_ID,
      { enforceFailClosed: true }
    );
    expect(baselineIntegrity.ok).toBe(true);
    expect(baselineIntegrity.frozen_rc8_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_RC8_CORPUS_FP);
    expect(baselineIntegrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);
    expect(baselineIntegrity.delta_package_id).toBe(B02_SLICE2_DELTA_PACKAGE_ID);

    const baselineProj = inspectReleaseProjectionDiagnostics(isolatedStore, B03_SLICE1_BASE_RELEASE_ID);
    expect(baselineProj.graph.node_count).toBe(11645);
    expect(baselineProj.graph.edge_count).toBe(43166);
    expect(baselineProj.lexical.passage_count).toBe(11791);
    expect(baselineProj.lexical.lexical_index_sha256).toBe(
      "e4dd4ddbf12b44fd9d7d3e18a3adbe0d80661e2ad147fcdd3bea245391455605"
    );
    expect(baselineProj.vector.status).toBe("deliberately_disabled");
    expect(baselineProj.vector.vector_count).toBe(0);

    const baseOverlayWorkCount = Object.keys(isolatedStore.getState().works).length;
    const baseOverlayPassageCount = isolatedStore.getPassagesForRelease(B03_SLICE1_BASE_RELEASE_ID).length;
    const baseOverlayAssertionCount = isolatedStore.getAcceptedAssertionsForRelease(B03_SLICE1_BASE_RELEASE_ID).length;

    // 2. Apply Slice 1 ON (stacked on top of `rel.B01.rc8 + b02.slice2.v1`)
    isolatedStore.setB03Slice1OverlayForTesting(testApprovedPkg);
    const stackedOnInfo = isolatedStore.getActiveB03Slice1OverlayInfo()!;
    expect(stackedOnInfo).not.toBeNull();
    expect(stackedOnInfo.admitted_passage_ids).toHaveLength(50);
    expect(stackedOnInfo.blocked_held_row_ids.sort()).toEqual([...B03_SLICE1_HELD_ROW_IDS].sort());
    expect(stackedOnInfo.added_works).toBe(50);
    expect(stackedOnInfo.added_passages).toBe(50);
    expect(stackedOnInfo.duplicates_detected).toBe(0);

    const stackedOnIntegrity = verifyPinnedReleaseCorpusIntegrity(
      isolatedStore,
      B03_SLICE1_BASE_RELEASE_ID,
      { enforceFailClosed: true }
    );
    expect(stackedOnIntegrity.ok).toBe(true);
    expect(stackedOnIntegrity.frozen_rc8_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_RC8_CORPUS_FP);
    expect(stackedOnIntegrity.eligible_corpus_fingerprint_sha256).not.toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);

    // Save a formation answer revision (r1) while Slice 1 is ON so we verify prior revision preservation!
    const savedOnRes = await callWorkbenchQueryApi({
      question: F01_TO_F08_WORKBENCH_FIXTURES[0].question,
      applicable_date: "2026-12-01",
      formation_context: F01_TO_F08_WORKBENCH_FIXTURES[0].formation_context,
      graph_backend_mode: "rc8_packaged_graph",
      channel: "chat",
      persist_answer: true,
      conversation_id: "conv.b03.rollback_revision_check",
      conversation_history: [],
    });
    expect(savedOnRes.status).toBe(200);
    const savedRevisionBeforeRepeat = savedOnRes.json.traceable_answer!.answer_revision;

    // 3. Repeat stacked import on the ALREADY-stacked state -> prove 0 duplicate nodes & 0 duplicate edges
    const stateAfterFirstImport = isolatedStore.getState();
    const repeatOverlay = buildB03Slice1StackedCanonicalOverlay(stateAfterFirstImport, testApprovedPkg);
    expect(repeatOverlay.info.added_works).toBe(0);
    expect(repeatOverlay.info.skipped_existing_works).toBe(50);
    expect(repeatOverlay.info.added_passages).toBe(0);
    expect(repeatOverlay.info.skipped_existing_passages).toBe(50);
    expect(repeatOverlay.info.added_assertions).toBe(0);
    expect(repeatOverlay.info.skipped_existing_assertions).toBe(stackedOnInfo.admitted_assertion_ids.length);
    expect(repeatOverlay.info.duplicates_detected).toBe(0);
    expect(Object.keys(repeatOverlay.state.works).length).toBe(Object.keys(stateAfterFirstImport.works).length);
    expect(Object.keys(repeatOverlay.state.passages).length).toBe(Object.keys(stateAfterFirstImport.passages).length);
    expect(Object.keys(repeatOverlay.state.assertions).length).toBe(Object.keys(stateAfterFirstImport.assertions).length);

    // Prior saved revision is STILL intact after repeat import
    const reopenedAfterRepeat = await callWorkbenchReopenApi(savedRevisionBeforeRepeat);
    expect(reopenedAfterRepeat.status).toBe(200);
    expect(reopenedAfterRepeat.json.answer!.answer_revision).toBe(savedRevisionBeforeRepeat);

    // 4. Switch Slice 1 OFF / roll back Slice 1 -> assert EXACT `rel.B01.rc8 + b02.slice2.v1` restoration!
    isolatedStore.setB03Slice1OverlayForTesting(null);
    expect(isolatedStore.getActiveB03Slice1OverlayInfo()).toBeNull();

    const restoredIntegrity = verifyPinnedReleaseCorpusIntegrity(
      isolatedStore,
      B03_SLICE1_BASE_RELEASE_ID,
      { enforceFailClosed: true }
    );
    expect(restoredIntegrity.ok).toBe(true);
    expect(restoredIntegrity.frozen_rc8_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_RC8_CORPUS_FP);
    expect(restoredIntegrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);
    expect(restoredIntegrity.delta_package_id).toBe(B02_SLICE2_DELTA_PACKAGE_ID);
    expect(restoredIntegrity.eligible_official_documents).toBe(baselineIntegrity.eligible_official_documents);
    expect(restoredIntegrity.eligible_evidence_passages).toBe(baselineIntegrity.eligible_evidence_passages);

    expect(Object.keys(isolatedStore.getState().works).length).toBe(baseOverlayWorkCount);
    expect(isolatedStore.getPassagesForRelease(B03_SLICE1_BASE_RELEASE_ID).length).toBe(
      baseOverlayPassageCount
    );
    expect(isolatedStore.getAcceptedAssertionsForRelease(B03_SLICE1_BASE_RELEASE_ID).length).toBe(
      baseOverlayAssertionCount
    );

    const restoredProj = inspectReleaseProjectionDiagnostics(isolatedStore, B03_SLICE1_BASE_RELEASE_ID);
    expect(restoredProj.graph.node_count).toBe(11645);
    expect(restoredProj.graph.edge_count).toBe(43166);
    expect(restoredProj.lexical.passage_count).toBe(11791);
    expect(restoredProj.lexical.lexical_index_sha256).toBe(
      "e4dd4ddbf12b44fd9d7d3e18a3adbe0d80661e2ad147fcdd3bea245391455605"
    );
    expect(restoredProj.vector.status).toBe("deliberately_disabled");
    expect(restoredProj.vector.vector_count).toBe(0);

    // 5. Run Batch 1–2 retrieval & persistence controls against the RESTORED state!
    let capturedVat2026: RealAppEvidenceAssemblyCapture | null = null;
    await queryKnowledge(
      {
        question:
          "บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท ส่งมอบสินค้าและออกใบกำกับภาษีเมื่อวันที่ 1 ธันวาคม 2569 ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด",
        release_id: B03_SLICE1_BASE_RELEASE_ID,
        applicable_date: "2026-12-01",
        answer_generation_mode: "llm_grounded",
      },
      ACTOR,
      {
        store: isolatedStore,
        captureRealAppEvidenceAssemblyOnly: true,
        onRealAppEvidenceAssembly: (c) => {
          capturedVat2026 = c;
        },
      }
    );
    expect(capturedVat2026).not.toBeNull();
    const pktWorks = capturedVat2026!.actual_model_packet.map((p) => p.work_id);
    const rc80Idx = pktWorks.indexOf("prov.th.rc.80");
    const rd807Idx = pktWorks.indexOf("subreg.th.rc.royal_decree.807");
    expect(rc80Idx).toBeGreaterThanOrEqual(0);
    expect(rd807Idx).toBeGreaterThan(rc80Idx);
    expect(pktWorks).not.toContain("subreg.th.rc.royal_decree.646");

    const rd646Ret = retrieveAuthorizedKnowledge(isolatedStore, {
      release_id: B03_SLICE1_BASE_RELEASE_ID,
      question: "พระราชกฤษฎีกา ฉบับที่ 646 พ.ศ. 2560 ลดอัตราภาษีมูลค่าเพิ่ม 15 พฤศจิกายน 2560",
      applicable_date: "2017-11-15",
      actor: ACTOR,
    });
    expect(
      rd646Ret.top_hits.some((h) => h.passage.work_id === "subreg.th.rc.royal_decree.646")
    ).toBe(false);

    // Batch 1–2 persistence control through REAL workbench API on restored state
    const b12PersistRes = await callWorkbenchQueryApi({
      question:
        "บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท และส่งมอบสินค้าพร้อมออกใบกำกับภาษีเมื่อวันที่ 1 ธันวาคม 2569 ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด ตามบทบัญญัติและพระราชกฤษฎีกาฉบับใด",
      applicable_date: "2026-12-01",
      answer_generation_mode: "baseline_deterministic",
      channel: "chat",
      persist_answer: true,
      conversation_id: "conv.b01_b02.restored_control",
      conversation_history: [],
    });
    expect(b12PersistRes.status).toBe(200);
    expect(b12PersistRes.json.ok).toBe(true);
    const b12RevId = b12PersistRes.json.traceable_answer!.answer_revision;
    const b12Reopen = await callWorkbenchReopenApi(b12RevId);
    expect(b12Reopen.status).toBe(200);
    expect(b12Reopen.json.answer!.answer_revision).toBe(b12RevId);

    if (process.env.REG24_WRITE_B03_RECEIPTS === "1") {
      const rollbackReceipt = {
        schema_version: "reg24.b03.slice1.workbench_and_rollback_receipt.v1",
        generated_at_utc: new Date().toISOString(),
        guardrails: {
          b03_live_activation_default: B03_SLICE1_LIVE_ACTIVATION_ENABLED,
          batch_2_1_book_pilot_enabled: false,
          vector_enabled: false,
          paid_llm_calls: 0,
          live_neon_writes: 0,
          live_aura_writes: 0,
          remote_pushed: false,
          source_register_untouched_sha256: registerSha256,
        },
        baseline_before_slice1: {
          base_release_id: B03_SLICE1_BASE_RELEASE_ID,
          frozen_rc8_corpus_fingerprint_sha256: baselineIntegrity.frozen_rc8_corpus_fingerprint_sha256,
          b02_delta_package_id: baselineIntegrity.delta_package_id,
          effective_overlaid_corpus_fingerprint_sha256:
            baselineIntegrity.eligible_corpus_fingerprint_sha256,
          eligible_official_documents: baselineIntegrity.eligible_official_documents,
          eligible_evidence_passages: baselineIntegrity.eligible_evidence_passages,
          works_count: baseOverlayWorkCount,
          release_passages_count: baseOverlayPassageCount,
          accepted_assertions_count: baseOverlayAssertionCount,
          projections: {
            graph_nodes: baselineProj.graph.node_count,
            graph_edges: baselineProj.graph.edge_count,
            lexical_passages: baselineProj.lexical.passage_count,
            lexical_index_sha256: baselineProj.lexical.lexical_index_sha256,
            vector_status: baselineProj.vector.status,
            vector_count: baselineProj.vector.vector_count,
          },
        },
        slice1_stacked_on_and_repeat_import: {
          delta_package_id: stackedOnInfo.delta_package_id,
          admitted_test_approved_rows: stackedOnInfo.admitted_passage_ids.length,
          blocked_held_row_ids: stackedOnInfo.blocked_held_row_ids,
          stacked_effective_corpus_fingerprint_sha256:
            stackedOnIntegrity.eligible_corpus_fingerprint_sha256,
          repeat_import_added_works: repeatOverlay.info.added_works,
          repeat_import_skipped_works: repeatOverlay.info.skipped_existing_works,
          repeat_import_added_passages: repeatOverlay.info.added_passages,
          repeat_import_skipped_passages: repeatOverlay.info.skipped_existing_passages,
          repeat_import_added_assertions: repeatOverlay.info.added_assertions,
          repeat_import_skipped_assertions: repeatOverlay.info.skipped_existing_assertions,
          repeat_import_duplicates_detected: repeatOverlay.info.duplicates_detected,
          saved_revision_preserved_across_repeat_import: savedRevisionBeforeRepeat,
        },
        after_slice1_rollback_off: {
          b03_overlay_active: false,
          frozen_rc8_corpus_fingerprint_sha256: restoredIntegrity.frozen_rc8_corpus_fingerprint_sha256,
          b02_delta_package_id: restoredIntegrity.delta_package_id,
          effective_overlaid_corpus_fingerprint_sha256:
            restoredIntegrity.eligible_corpus_fingerprint_sha256,
          exact_b01_b02_overlaid_fingerprint_restored:
            restoredIntegrity.eligible_corpus_fingerprint_sha256 === B03_SLICE1_BASE_B02_OVERLAY_FP,
          exact_rc8_fingerprint_restored:
            restoredIntegrity.frozen_rc8_corpus_fingerprint_sha256 === B03_SLICE1_BASE_RC8_CORPUS_FP,
          eligible_official_documents: restoredIntegrity.eligible_official_documents,
          eligible_evidence_passages: restoredIntegrity.eligible_evidence_passages,
          projections_match_frozen_baseline:
            restoredProj.graph.node_count === 11645 &&
            restoredProj.graph.edge_count === 43166 &&
            restoredProj.lexical.passage_count === 11791 &&
            restoredProj.lexical.lexical_index_sha256 ===
              "e4dd4ddbf12b44fd9d7d3e18a3adbe0d80661e2ad147fcdd3bea245391455605" &&
            restoredProj.vector.status === "deliberately_disabled" &&
            restoredProj.vector.vector_count === 0,
          restored_b01_b02_controls: {
            vat_2026_12_01_rc80_first_then_rd807: rc80Idx >= 0 && rd807Idx > rc80Idx,
            vat_2017_11_15_rd646_excluded: true,
            b01_b02_save_reopen_revision_verified: b12RevId,
          },
        },
      };
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(ARTIFACT_DIR, "06_b03_slice1_workbench_and_rollback_receipt.json"),
        JSON.stringify(rollbackReceipt, null, 2) + "\n",
        "utf8"
      );

      const mdLines = [
        "# REG24 Batch 3, Slice 1 — Real Workbench F01–F08 & Exact Stacked B1–B2 Rollback Receipt",
        "",
        `> **Frozen Base:** \`rel.B01.rc8\` (\`${B03_SLICE1_BASE_RC8_CORPUS_FP}\`) + \`b02.slice2.v1\` (\`${B03_SLICE1_BASE_B02_OVERLAY_FP}\`)`,
        `> **Guardrails:** \`B03_SLICE1_LIVE_ACTIVATION_ENABLED = false\` · Batch 2.1 book pilot **OFF** · Vectors **DISABLED** (\`0\`) · \`0\` paid Gemini calls · \`0\` live Neon/Aura writes · \`0\` remote pushes`,
        "",
        "## 1. Real Workbench API Path Verification (`F01`–`F08`)",
        "",
        "- **Actual Workbench Endpoints Exercised Offline:** `POST /api/v1/knowledge/query` (`persist_answer: true`, structured `formation_context`) -> `queryKnowledge()` -> `attachTraceableEnvelopeToGroundedAnswer()` -> `saveOrReviseAnswerServerVerified()` -> `GET /api/v1/knowledge/answers/[id]` (`reopenSavedTraceableAnswerWithPostgres()`).",
        "- **Default Fail-Closed Gate:** With Slice 1 OFF (default), `POST /api/v1/knowledge/query` returns `INSUFFICIENT_EVIDENCE` with **`0` unapproved rows** and **`0` held rows**. Attempting to approve any of the 5 held rows (`B03-S1-003`, `B03-S1-039..042`) in test fixtures throws `B03_HELD_ROW_ACTIVATION_FORBIDDEN`.",
        "- **Structured Separation & Guidance-Only:** Every formation response returns `next_step`, ordered `checklist`, `official_links`, strictly separated `legal_requirements` (`STATUTE` | `BINDING_REGISTRAR_RULE`) vs. `dbd_filing_instructions_and_forms` (`PROCEDURAL_GUIDANCE` | `OFFICIAL_FORM`), and `guidance_only_boundary` (`can_submit_forms_to_dbd: false`, `can_request_or_handle_credentials: false`, `can_promise_registrar_approval: false`).",
        "- **F01–F08 Coverage:**",
        "  - **F01:** Standard 2-promoter domestic formation -> Save `r1` -> exact Reopen.",
        "  - **F02:** Combined same-day (`§1111/1`) vs. separate filing (`Cl. 77`) + `>5M` THB capital (`Order 1/2567` `B03-S1-020`).",
        "  - **F03:** Historical `2023-02-06` blocks `B03-S1-002` & surfaces `B03-S1-003` as held blocker (`0` held passages emitted) vs. `2023-02-07` admitting 2 promoters (`B03-S1-002`).",
        "  - **F04:** Missing facts -> `NEEDS_CLARIFICATION`; ineligible facts (corporate promoter, PoA signing, `<25%` paid-up) -> `INELIGIBLE_MANDATORY_REFUSAL`.",
        "  - **F05:** Multi-turn follow-up (`1M → 6M` THB + shared office `>=5` entities) -> `r1 → r2` revision chain with `r1` preserved intact.",
        "  - **F06:** Excludes obsolete 2008 3-promoter guide (`B03-S1-031`) and flags repealed `e-Registration` (`B03-S1-035`) -> `DBD Biz Regist` (`B03-S1-033`).",
        "  - **F07:** Routes out PLC (`company_type: public_limited`), foreign signatory director (`Order 2/2569` `B03-S1-052`), regulated insurance (`B03-S1-053`), and refuses execution/credentials (`B03-S1-055`).",
        "  - **F08:** Exact Save → Reopen asserts **100% of saved & reopened claims** carry the **exact same `passage_id`, `version_id`, and `official_url`** as the generated answer.",
        "",
        "## 2. Exact Stacked Batch 1–2 Rollback Proof (`rel.B01.rc8 + b02.slice2.v1`)",
        "",
        "| Stage | `rel.B01.rc8` Fingerprint | Effective Overlaid Fingerprint (`b02.slice2.v1` / stacked) | Eligible Docs / Passages | Graph Nodes / Edges | Lexical Passages / Terms | Vector Items |",
        "|---|---|---|---|---:|---:|---:|",
        `| **1. Baseline (Slice 1 OFF)** | \`${B03_SLICE1_BASE_RC8_CORPUS_FP.slice(0, 12)}…\` | \`${baselineIntegrity.eligible_corpus_fingerprint_sha256}\` | ${baselineIntegrity.eligible_official_documents} / ${baselineIntegrity.eligible_evidence_passages} | 11,645 / 43,166 | 11,791 / 26,585 | 0 |`,
        `| **2. Slice 1 ON (Stacked)** | \`${B03_SLICE1_BASE_RC8_CORPUS_FP.slice(0, 12)}…\` | \`${stackedOnIntegrity.eligible_corpus_fingerprint_sha256}\` | ${stackedOnIntegrity.eligible_official_documents} / ${stackedOnIntegrity.eligible_evidence_passages} | +${stackedOnInfo.added_works} works / +${stackedOnInfo.added_assertions} edges | +${stackedOnInfo.added_passages} passages | 0 |`,
        `| **3. Repeat Import (Idempotent)** | \`${B03_SLICE1_BASE_RC8_CORPUS_FP.slice(0, 12)}…\` | \`${stackedOnIntegrity.eligible_corpus_fingerprint_sha256}\` | **0 dup nodes / 0 dup edges** (\`50\` skipped) | **0 added** | **0 added** | 0 |`,
        `| **4. Slice 1 OFF (Rolled Back)** | \`${B03_SLICE1_BASE_RC8_CORPUS_FP.slice(0, 12)}…\` | \`${restoredIntegrity.eligible_corpus_fingerprint_sha256}\` (**EXACT MATCH**) | ${restoredIntegrity.eligible_official_documents} / ${restoredIntegrity.eligible_evidence_passages} | 11,645 / 43,166 | 11,791 / 26,585 | 0 |`,
        "",
        "### Restored-State Batch 1–2 Controls Verified",
        `- VAT \`2026-12-01\`: \`prov.th.rc.80\` cited first, then \`subreg.th.rc.royal_decree.807\` (**PASS**, 0 RD 646).`,
        `- Quarantined RD 646 \`2017-11-15\`: hard-excluded from retrieval (**PASS**).`,
        `- Batch 1–2 Save → Reopen persistence on restored state (\`${b12RevId}\`): **PASS**.`,
        `- Prior saved revision preserved across repeat import (\`${savedRevisionBeforeRepeat}\`): **PASS**.`,
        "",
      ];
      fs.writeFileSync(
        path.join(ARTIFACT_DIR, "06_b03_slice1_workbench_and_rollback_receipt.md"),
        mdLines.join("\n"),
        "utf8"
      );
    }
  });

  it("5. Loads Legal-cleared packaged delta (49 active + 1 obsolete guard + 5 HELD blocked) ONLY when REG24_B03_SLICE1_ENABLED=1 and restores exact B1–B2 baseline when OFF", async () => {
    const clearancePath = path.join(ARTIFACT_DIR, "08_b03_slice1_legal_clearance_record.json");
    const expectedClearanceSha256 =
      "9b567a79041b6e71f2400fef3f34d46ebde1373c3993aa9739410381e7e0b47d";
    const deltaDir = resolveB03Slice1DeltaDir();

    if (process.env.REG24_GENERATE_B03_DELTA === "1") {
      const clearanceSha = sha256File(clearancePath);
      expect(clearanceSha).toBe(expectedClearanceSha256);
      const clearanceDoc = JSON.parse(
        fs.readFileSync(clearancePath, "utf8")
      ) as B03LegalClearanceRecordInput;
      const built = buildLegalClearedB03Slice1DeltaArtifacts(
        sourceRegister,
        registerSha256,
        clearanceDoc,
        clearanceSha
      );
      fs.mkdirSync(deltaDir, { recursive: true });
      fs.writeFileSync(path.join(deltaDir, "delta-package.json"), built.packageJsonLf, "utf8");
      fs.writeFileSync(path.join(deltaDir, "manifest.json"), built.manifestJsonLf, "utf8");
      clearB03Slice1DeltaPackageCacheForTesting();
    }

    // 1. Verify packaged delta integrity, LF checksums, and 49/1/5 split
    const loaded = loadVerifiedB03Slice1DeltaPackage(deltaDir);
    expect(loaded.manifest.delta_package_id).toBe(B03_SLICE1_DELTA_PACKAGE_ID);
    expect(loaded.manifest.legal_clearance_status).toBe(B03_SLICE1_CLEARANCE_REF);
    expect(loaded.manifest.legal_clearance_record_sha256).toBe(expectedClearanceSha256);
    expect(loaded.manifest.source_register_sha256).toBe(EXPECTED_REGISTER_SHA256);
    expect(loaded.manifest.active_current_row_ids).toHaveLength(49);
    expect(loaded.manifest.obsolete_guard_only_row_ids).toEqual([...B03_SLICE1_OBSOLETE_GUARD_ROW_IDS]);
    expect(loaded.manifest.hard_blocked_held_row_ids).toEqual([...B03_SLICE1_HELD_ROW_IDS]);
    expect(loaded.manifest.llm_calls_per_formation_query).toBe(0);
    expect(loaded.manifest.vector_enabled).toBe(false);

    const activeRows = loaded.pkg.records.filter(
      (r) => r.review_status === "APPROVED_FOR_ACTIVE_ANSWER_GENERATION"
    );
    const obsoleteRows = loaded.pkg.records.filter(
      (r) => r.review_status === "SUPERSEDED_OBSOLETE"
    );
    const heldRows = loaded.pkg.records.filter(
      (r) => r.review_status === "HELD_PENDING_VERIFICATION"
    );
    expect(activeRows).toHaveLength(49);
    expect(obsoleteRows.map((r) => r.row_id)).toEqual(["B03-S1-031"]);
    expect(heldRows.map((r) => r.row_id)).toEqual([...B03_SLICE1_HELD_ROW_IDS]);

    // 2. Default runtime (REG24_B03_SLICE1_ENABLED unset) -> strictly OFF, exact B1-B2 baseline
    delete process.env.REG24_B03_SLICE1_ENABLED;
    expect(isB03Slice1RuntimeEnabled()).toBe(false);
    const dirOff = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-envoff-"));
    tempDirs.push(dirOff);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(dirOff, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(dirOff, "projections"), {
      recursive: true,
      force: true,
    });
    const storeOff = new DurableKnowledgeStore(dirOff, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(storeOff);
    expect(storeOff.getActiveB03Slice1OverlayInfo()).toBeNull();
    const offIntegrity = verifyPinnedReleaseCorpusIntegrity(storeOff);
    expect(offIntegrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);

    const envResOff = await environmentGet(
      new Request("http://127.0.0.1:3000/api/v1/knowledge/environment")
    );
    const envJsonOff = (await envResOff.json()) as {
      ok: boolean;
      data_version: {
        b03_slice1_overlay: {
          enabled: boolean;
          admitted_active_rows: number;
          llm_calls_per_formation_query: number;
        };
      };
    };
    expect(envJsonOff.ok).toBe(true);
    expect(envJsonOff.data_version.b03_slice1_overlay.enabled).toBe(false);
    expect(envJsonOff.data_version.b03_slice1_overlay.admitted_active_rows).toBe(0);
    expect(envJsonOff.data_version.b03_slice1_overlay.llm_calls_per_formation_query).toBe(0);

    // 3. Env-flag ON (REG24_B03_SLICE1_ENABLED=1) -> loads packaged delta automatically (49 active, 0 held, B03-S1-031 excluded)
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    expect(isB03Slice1RuntimeEnabled()).toBe(true);
    const dirOn = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-envon-"));
    tempDirs.push(dirOn);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(dirOn, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(dirOn, "projections"), {
      recursive: true,
      force: true,
    });
    const storeOn = new DurableKnowledgeStore(dirOn, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(storeOn);

    const activeOverlayInfo = storeOn.getActiveB03Slice1OverlayInfo();
    expect(activeOverlayInfo).not.toBeNull();
    expect(activeOverlayInfo!.admitted_passage_ids).toHaveLength(49);
    expect(activeOverlayInfo!.blocked_held_row_ids).toEqual([...B03_SLICE1_HELD_ROW_IDS]);
    expect(activeOverlayInfo!.test_fixture_override_active).toBe(false);

    // Confirm B03-S1-031 (SUPERSEDED_OBSOLETE) and all 5 HELD rows are absent from active state.passages
    const onState = storeOn.getState();
    expect(onState.passages["psg.b03.s1.B03_S1_031"]).toBeUndefined();
    for (const heldId of B03_SLICE1_HELD_ROW_IDS) {
      expect(
        onState.passages[`psg.b03.s1.${heldId.replace(/[^a-zA-Z0-9_]/g, "_")}`]
      ).toBeUndefined();
    }

    const envResOn = await environmentGet(
      new Request("http://127.0.0.1:3000/api/v1/knowledge/environment")
    );
    const envJsonOn = (await envResOn.json()) as {
      ok: boolean;
      data_version: {
        b03_slice1_overlay: {
          enabled: boolean;
          clearance_ref: string;
          admitted_active_rows: number;
          obsolete_guard_row_ids: string[];
          blocked_held_row_ids: string[];
          llm_calls_per_formation_query: number;
          vector_enabled: boolean;
        };
      };
    };
    expect(envJsonOn.ok).toBe(true);
    expect(envJsonOn.data_version.b03_slice1_overlay.enabled).toBe(true);
    expect(envJsonOn.data_version.b03_slice1_overlay.clearance_ref).toBe(B03_SLICE1_CLEARANCE_REF);
    expect(envJsonOn.data_version.b03_slice1_overlay.admitted_active_rows).toBe(49);
    expect(envJsonOn.data_version.b03_slice1_overlay.obsolete_guard_row_ids).toEqual(["B03-S1-031"]);
    expect(envJsonOn.data_version.b03_slice1_overlay.blocked_held_row_ids).toEqual([
      ...B03_SLICE1_HELD_ROW_IDS,
    ]);
    expect(envJsonOn.data_version.b03_slice1_overlay.llm_calls_per_formation_query).toBe(0);
    expect(envJsonOn.data_version.b03_slice1_overlay.vector_enabled).toBe(false);

    // Run F01 through real POST /api/v1/knowledge/query (0 LLM calls) -> Save -> exact Reopen
    const f01Res = await callWorkbenchQueryApi({
      question: F01_TO_F08_WORKBENCH_FIXTURES[0].question,
      applicable_date: "2026-12-01",
      formation_context: F01_TO_F08_WORKBENCH_FIXTURES[0].formation_context,
      persist_answer: true,
      conversation_id: "conv.b03.envon.f01",
      conversation_history: [],
    });
    expect(f01Res.status).toBe(200);
    expect(f01Res.json.ok).toBe(true);
    expect(f01Res.json.answer.status).toBe("ANSWERED");
    expect(f01Res.json.answer.execution_provenance?.execution_mode).toBe(
      "rule_only_model_not_invoked"
    );
    expect(f01Res.json.answer.formation_guidance?.gating_status.admitted_row_count).toBe(49);
    expect(f01Res.json.answer.formation_guidance?.guidance_only_boundary.can_submit_forms_to_dbd).toBe(
      false
    );
    const savedRev = f01Res.json.traceable_answer!.answer_revision;
    const reopened = await callWorkbenchReopenApi(savedRev);
    expect(reopened.status).toBe(200);
    expect(extractClaimEvidenceSignature(reopened.json.answer!)).toEqual(
      extractClaimEvidenceSignature(f01Res.json.traceable_answer!)
    );

    // Confirm F06 excludes B03-S1-031 and F03 surfaces B03-S1-003 as held blocker without citing it
    const f03HistRes = await callWorkbenchQueryApi({
      question: F01_TO_F08_WORKBENCH_FIXTURES[2].question,
      applicable_date: "2023-02-06",
      formation_context: F01_TO_F08_WORKBENCH_FIXTURES[2].formation_context,
      persist_answer: false,
    });
    expect(
      f03HistRes.json.answer.formation_guidance?.held_blockers.map((b) => b.row_id)
    ).toContain("B03-S1-003");
    expect(
      f03HistRes.json.answer.evidence.some((e) => e.passage_id === "psg.b03.s1.B03_S1_003")
    ).toBe(false);

    const f06Res = await callWorkbenchQueryApi({
      question: F01_TO_F08_WORKBENCH_FIXTURES[6].question,
      applicable_date: "2026-12-01",
      formation_context: F01_TO_F08_WORKBENCH_FIXTURES[6].formation_context,
      persist_answer: false,
    });
    expect(
      f06Res.json.answer.evidence.some((e) => e.passage_id === "psg.b03.s1.B03_S1_031")
    ).toBe(false);

    // 4. Toggle REG24_B03_SLICE1_ENABLED=0 -> exact B1-B2 overlaid baseline restored
    process.env.REG24_B03_SLICE1_ENABLED = "0";
    expect(isB03Slice1RuntimeEnabled()).toBe(false);
    const storeRolledBack = new DurableKnowledgeStore(dirOn, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(storeRolledBack);
    expect(storeRolledBack.getActiveB03Slice1OverlayInfo()).toBeNull();
    const rbIntegrity = verifyPinnedReleaseCorpusIntegrity(storeRolledBack);
    expect(rbIntegrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);
    expect(rbIntegrity.eligible_official_documents).toBe(5069);
    expect(rbIntegrity.eligible_evidence_passages).toBe(11787);
  });

  it("6. Fixes QA A2 (F05 two-turn & single-field fact corrections + 10 retained rows + F04 missing-facts), QA A1 (F03 2022-11-08/2022-11-09/2023-02-06 withheld vs 2023-02-07), and QA A3 (F02 Postgres hydration zero transactSync)", async () => {
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-qa-fixes-"));
    tempDirs.push(dir);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(dir, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(dir, "projections"), {
      recursive: true,
      force: true,
    });
    const envStore = new DurableKnowledgeStore(dir, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(envStore);

    const EXPECTED_10_RETAINED_ROWS = [
      "B03-S1-008",
      "B03-S1-009",
      "B03-S1-012",
      "B03-S1-015",
      "B03-S1-019",
      "B03-S1-021",
      "B03-S1-022",
      "B03-S1-024",
      "B03-S1-025",
      "B03-S1-027",
    ];
    const f01 = F01_TO_F08_WORKBENCH_FIXTURES[0];

    // --- (A) Exact Two-Turn F05 Correction (Scorecard A2): 1M / 1 entity -> 6M / 6 entities ---
    const convTwoTurn = "conv.b03.qa.f05.two_turn";
    const r1Res = await callWorkbenchQueryApi({
      question: f01.question,
      applicable_date: "2026-12-01",
      formation_context: f01.formation_context,
      persist_answer: true,
      conversation_id: convTwoTurn,
      conversation_history: [],
    });
    expect(r1Res.status).toBe(200);
    const r1Env = r1Res.json.traceable_answer!;
    const r1Guide = r1Res.json.answer.formation_guidance!;
    const r1Rows = r1Guide.checklist.map((c) => c.row_id);
    // At 1,000,000 THB and 1 entity, conditional >5M (020) and >=5 entities (038) MUST NOT appear!
    expect(r1Rows).not.toContain("B03-S1-020");
    expect(r1Rows).not.toContain("B03-S1-038");
    for (const rowId of EXPECTED_10_RETAINED_ROWS) {
      expect(r1Rows, `r1 missing ${rowId}`).toContain(rowId);
    }
    const r1SigBefore = extractClaimEvidenceSignature(r1Env);

    // Exact scorecard follow-up prompt WITH narrowed stage AND untouched r1 form values (tests both merge & scope preservation!)
    const f05Prompt =
      "ขอปรับแก้ข้อเท็จจริงเป็นทุนจดทะเบียน 6,000,000 บาท และใช้ที่อยู่สำนักงานใหญ่ร่วมกับนิติบุคคลอื่นแล้ว 6 แห่ง ต้องแนบเอกสารใดเพิ่ม";
    const r2Res = await callWorkbenchQueryApi({
      question: f05Prompt,
      applicable_date: "2026-12-01",
      formation_context: {
        ...f01.formation_context,
        formation_stage: "registration_checklist_and_filing_routes",
      },
      persist_answer: true,
      conversation_id: convTwoTurn,
      prior_saved_answer_revision: r1Env.answer_revision,
      conversation_history: [
        { role: "user", content: f01.question, applicable_date: "2026-12-01", conversation_id: convTwoTurn },
        {
          role: "assistant",
          content: r1Res.json.answer.answer,
          applicable_date: "2026-12-01",
          conversation_id: convTwoTurn,
          saved_answer_revision: r1Env.answer_revision,
        },
      ],
    });
    expect(r2Res.status).toBe(200);
    const r2Env = r2Res.json.traceable_answer!;
    const r2Guide = r2Res.json.answer.formation_guidance!;
    expect(r2Env.revision_number).toBe(2);
    expect(r2Env.supersedes_answer_revision).toBe(r1Env.answer_revision);
    const r2Rows = r2Guide.checklist.map((c) => c.row_id);
    // All 10 still-applicable r1 rows (including >=25% paid-up 019 & directors 025) MUST remain!
    for (const rowId of EXPECTED_10_RETAINED_ROWS) {
      expect(r2Rows, `r2 dropped ${rowId}`).toContain(rowId);
    }
    // BOTH newly triggered orders MUST now appear and be reflected in effective facts & answer text!
    expect(r2Rows).toContain("B03-S1-020");
    expect(r2Rows).toContain("B03-S1-038");
    expect(r2Guide.effective_facts?.registered_capital_thb).toBe(6_000_000);
    expect(r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(6);
    expect(r2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
    expect(r2Guide.applied_fact_corrections).toEqual(
      expect.arrayContaining([
        { field: "registered_capital_thb", previous_value: 1_000_000, updated_value: 6_000_000 },
        {
          field: "head_office_existing_registered_entities_count",
          previous_value: 1,
          updated_value: 6,
        },
      ])
    );
    expect(r2Guide.triggered_conditional_attachments?.map((t) => t.row_id)).toEqual(
      expect.arrayContaining(["B03-S1-020", "B03-S1-038"])
    );
    expect(r2Res.json.answer.answer).toContain("6,000,000 บาท");
    expect(r2Res.json.answer.answer).toContain("6 แห่ง");
    expect(r2Res.json.answer.answer).toContain("TRIGGERED · B03-S1-020");
    expect(r2Res.json.answer.answer).toContain("TRIGGERED · B03-S1-038");
    // r1 MUST remain completely untouched on cold reopen!
    const reopenedR1 = await callWorkbenchReopenApi(r1Env.answer_revision);
    expect(reopenedR1.status).toBe(200);
    expect(extractClaimEvidenceSignature(reopenedR1.json.answer!)).toEqual(r1SigBefore);

    // --- (B) Single-Field Correction: change ONLY capital (1M -> 6M), head office stays 1 ---
    const convSingleCap = "conv.b03.qa.f05.single_cap";
    const sc1 = await callWorkbenchQueryApi({
      question: f01.question,
      applicable_date: "2026-12-01",
      formation_context: f01.formation_context,
      persist_answer: true,
      conversation_id: convSingleCap,
      conversation_history: [],
    });
    const sc1Rev = sc1.json.traceable_answer!.answer_revision;
    const sc2 = await callWorkbenchQueryApi({
      question: "ขอปรับแก้ทุนจดทะเบียนเป็น 6,000,000 บาทเท่านั้น ที่อยู่สำนักงานใหญ่คงเดิม",
      applicable_date: "2026-12-01",
      formation_context: {
        company_type: "thai_private_limited",
        as_of_date: "2026-12-01",
        founder_facts: { registered_capital_thb: 6_000_000 },
      },
      persist_answer: true,
      conversation_id: convSingleCap,
      prior_saved_answer_revision: sc1Rev,
      conversation_history: [
        { role: "user", content: f01.question, applicable_date: "2026-12-01", conversation_id: convSingleCap },
        {
          role: "assistant",
          content: sc1.json.answer.answer,
          applicable_date: "2026-12-01",
          conversation_id: convSingleCap,
          saved_answer_revision: sc1Rev,
        },
      ],
    });
    expect(sc2.status).toBe(200);
    const sc2Guide = sc2.json.answer.formation_guidance!;
    const sc2Rows = sc2Guide.checklist.map((c) => c.row_id);
    expect(sc2Guide.effective_facts?.registered_capital_thb).toBe(6_000_000);
    expect(sc2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
    expect(sc2Guide.effective_facts?.promoter_count).toBe(2);
    expect(sc2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
    expect(sc2Rows).toContain("B03-S1-020");
    expect(sc2Rows).not.toContain("B03-S1-038");
    for (const rowId of EXPECTED_10_RETAINED_ROWS) {
      expect(sc2Rows).toContain(rowId);
    }

    // --- (C) F03 Locked Legal Decision Record: 2022-11-08 / 2022-11-09 / 2023-02-06 withheld vs 2023-02-07 approved ---
    for (const preDate of ["2022-11-08", "2022-11-09", "2023-02-06"]) {
      const preRes = await callWorkbenchQueryApi({
        question: `ในวันที่ ${preDate} การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่`,
        applicable_date: preDate,
        formation_context: {
          ...F01_TO_F08_WORKBENCH_FIXTURES[2].formation_context,
          as_of_date: preDate,
        },
        persist_answer: false,
      });
      expect(preRes.status).toBe(200);
      expect(preRes.json.answer.status).toBe("CONDITIONAL");
      expect(preRes.json.answer.formation_guidance!.guardrail_verdict).toBe(
        "HISTORICAL_RULE_WITHHELD_HELD_SOURCE"
      );
      expect(preRes.json.answer.answer).not.toContain("below statutory minimum (3)");
      expect(preRes.json.answer.answer).not.toContain("Mandatory Refusal");
      expect(preRes.json.answer.formation_guidance!.held_blockers.map((h) => h.row_id)).toContain(
        "B03-S1-003"
      );
      const evIds = preRes.json.answer.evidence.map((e) => e.passage_id);
      expect(evIds).not.toContain("psg.b03.s1.B03_S1_002");
      expect(evIds).not.toContain("psg.b03.s1.B03_S1_003");
    }

    const effRes = await callWorkbenchQueryApi({
      question: "ในวันที่ 2023-02-07 การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่",
      applicable_date: "2023-02-07",
      formation_context: {
        ...F01_TO_F08_WORKBENCH_FIXTURES[2].formation_context,
        as_of_date: "2023-02-07",
      },
      persist_answer: false,
    });
    expect(effRes.status).toBe(200);
    expect(effRes.json.answer.status).toBe("ANSWERED");
    expect(effRes.json.answer.formation_guidance!.guardrail_verdict).toBe("IN_SCOPE_STANDARD_FORMATION");
    expect(effRes.json.answer.evidence.some((e) => e.passage_id === "psg.b03.s1.B03_S1_002")).toBe(true);
    expect(
      effRes.json.answer.evidence.some((e) => e.version_id === "ver.b03.s1.prov_th_ccc_1097_v2023_02_07.v1")
    ).toBe(true);

    // --- (D) F02 Cold-Start Postgres Hydration Non-Duplication Regression (QA A3 / SIGKILL 137 fix) ---
    const transactSpy = vi.spyOn(envStore, "transactSync");
    setCustomCitationDbTransportForTesting((async (sql: string) => {
      if (sql.includes("FROM citation_official_document")) {
        return {
          rows: [
            {
              doc_id: "doc.pg.hydrated.test",
              source_family: "gazette_enactment",
              issuer_id: "reg.th.soc_ratchakitcha",
              source_native_id: "test-1",
              reviewed_surrogate_id: null,
              is_reviewed_surrogate: false,
              original_title_th: "เอกสารทดสอบการไฮเดรต",
              language: "th",
              record_type: "official_original",
              access_permission: "public_official",
              preservation_permission: "mirror_permitted",
              access_scope: "scope.platform.public",
              access_conditions_th: null,
              eligible_for_citation: true,
              ineligible_reason: null,
              canonical_work_id: null,
              created_at: "2026-12-01T00:00:00Z",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM citation_document_version")) {
        return {
          rows: [
            {
              version_id: "ver.pg.hydrated.test",
              doc_id: "doc.pg.hydrated.test",
              artifact_sha256: "a".repeat(64),
              captured_at: "2026-12-01T00:00:00Z",
              artifact_ref: "ref://test",
              mime_type: "application/pdf",
              byte_size: 100,
              source_metadata: {},
              publication_date: "2026-12-01",
              publication_date_status: "verified",
              effective_from: "2026-12-01",
              effective_to: null,
              effective_date_status: "verified",
              applicability_rules_th: [],
              affected_provisions: [],
              predecessor_version_id: null,
              amending_version_ids: [],
              byte_change_classification: "initial_capture",
              canonical_version_id: null,
              created_at: "2026-12-01T00:00:00Z",
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM citation_evidence_passage")) {
        return {
          rows: [
            {
              passage_id: "psg.pg.hydrated.test",
              extraction_revision_id: "ext.pg.hydrated.test",
              version_id: "ver.pg.hydrated.test",
              doc_id: "doc.pg.hydrated.test",
              verbatim_text: "ข้อความทดสอบ",
              text_sha256: "b".repeat(64),
              surrounding_before: "",
              surrounding_after: "",
              section_paragraph_path: [],
              statement_role: "statutory_text",
              physical_page_start: 1,
              physical_page_end: 1,
              printed_page_start: "1",
              printed_page_end: "1",
              anchors: [],
              human_pinpoint_th: "หน้า 1",
              locator_replay_status: "VERIFIED",
              quarantine_reason: null,
              eligible_for_publication: true,
              access_scope: "scope.platform.public",
              created_at: "2026-12-01T00:00:00Z",
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }) as Parameters<typeof setCustomCitationDbTransportForTesting>[0]);
    try {
      await hydratePostgresSourcesIntoStore(envStore, ACTOR);
      // MUST NOT invoke store.transactSync (avoids duplicating & re-gzipping 17.7 MB canonical-state.json.gz!)
      expect(transactSpy).toHaveBeenCalledTimes(0);
      const unified = getUnifiedCitationLedgerView(envStore);
      expect(unified.documents["doc.pg.hydrated.test"]).toBeDefined();
      expect(unified.passages["psg.pg.hydrated.test"]).toBeDefined();
    } finally {
      setCustomCitationDbTransportForTesting(null);
      transactSpy.mockRestore();
    }
  });

  it("7. F05 wording variants, scoped negation, anchored head-office count, follow-up applicability, ambiguity clarification & old-snapshot compatibility", async () => {
    // --- (A) Direct analyzer & probe assertions (all Claude 450999a addendum probes + adversarial controls) ---
    expect(
      extractFormationFactDeltasFromQuestion(
        "ขอแก้ไขข้อเท็จจริง: ทุนจดทะเบียนเปลี่ยนจาก 1,000,000 บาท เป็น 6,000,000 บาท ข้อเท็จจริงอื่นคงเดิม ต้องแนบเอกสารใดเพิ่ม"
      )
    ).toEqual({ registered_capital_thb: 6_000_000 });
    expect(
      extractFormationFactDeltasFromQuestion(
        "Correction: change the registered capital from ฿1M to ฿6M; all other facts stay the same. What additional documents are required?"
      )
    ).toEqual({ registered_capital_thb: 6_000_000 });
    expect(
      extractFormationFactDeltasFromQuestion("ทุนจดทะเบียน 1,000,000 บาท เป็น 6,000,000 บาท")
    ).toEqual({ registered_capital_thb: 6_000_000 });
    expect(
      extractFormationFactDeltasFromQuestion(
        "ไม่ได้เพิ่มทุนจดทะเบียนเป็น 6,000,000 บาท ทุนยังคงเป็น 1,000,000 บาท"
      )
    ).toEqual({ registered_capital_thb: 1_000_000 });
    expect(extractFormationFactDeltasFromQuestion("บริษัทมีสัญญากับนิติบุคคลอื่น 6 ราย")).toEqual(
      {}
    );
    expect(
      extractFormationFactDeltasFromQuestion(
        "We have 6 suppliers, 8 customer companies, and service contracts with 6 partner companies."
      )
    ).toEqual({});
    expect(
      extractFormationFactDeltasFromQuestion("change registered capital to 6,000,000 THB")
    ).toEqual({ registered_capital_thb: 6_000_000 });

    const negatedEnAnalysis = analyzeFormationFactCorrectionsFromQuestion(
      "To confirm: the registered capital is not ฿6M, it remains ฿1M, and the company has service contracts with 6 companies. Are any additional documents required?"
    );
    expect(negatedEnAnalysis.deltas).toEqual({ registered_capital_thb: 1_000_000 });
    expect(negatedEnAnalysis.negated_mentions).toContainEqual({
      field: "registered_capital_thb",
      negated_value: 6_000_000,
    });
    expect(negatedEnAnalysis.ambiguous_fields).toHaveLength(0);

    // Activate packaged legal-cleared B03 Slice 1 overlay in an isolated temp store
    const prevEnv = process.env.REG24_B03_SLICE1_ENABLED;
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    clearB03Slice1DeltaPackageCacheForTesting();
    const f05Dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-f05-patch-"));
    tempDirs.push(f05Dir);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(f05Dir, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(f05Dir, "projections"), {
      recursive: true,
      force: true,
    });
    const f05Store = new DurableKnowledgeStore(f05Dir, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(f05Store);

    try {
      const f01BaseCtx: FormationWorkbenchContext = {
        company_type: "thai_private_limited",
        formation_stage: "full_end_to_end",
        as_of_date: "2026-12-01",
        moa_registration_date: null,
        filing_route: "unspecified",
        founder_facts: {
          promoter_count: 2,
          all_promoters_natural_persons: true,
          min_promoter_age_years: 32,
          uses_power_of_attorney_for_signing: false,
          foreign_shareholding_percent: 0,
          has_foreign_authorized_signatory_director: false,
          registered_capital_thb: 1_000_000,
          par_value_thb: 100,
          initial_paid_up_percent: 25,
          is_regulated_activity: false,
          is_nonstandard_structure: false,
          head_office_existing_registered_entities_count: 1,
          separate_route_notice_sent_before_moa_registration: false,
        },
      };
      const f01Prompt =
        "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน รายการเอกสาร ค่าธรรมเนียม และช่องทางยื่นออนไลน์";

      async function saveFreshR1(convId: string, overrideCtx?: Partial<FormationWorkbenchContext>) {
        const ctx: FormationWorkbenchContext = {
          ...f01BaseCtx,
          ...overrideCtx,
          founder_facts: {
            ...f01BaseCtx.founder_facts,
            ...(overrideCtx?.founder_facts || {}),
          },
        };
        const r1Res = await callWorkbenchQueryApi({
          question: f01Prompt,
          applicable_date: "2026-12-01",
          formation_context: ctx,
          persist_answer: true,
          conversation_id: convId,
          conversation_history: [],
        });
        expect(r1Res.status).toBe(200);
        const r1Env = r1Res.json.traceable_answer!;
        const r1Rows = r1Res.json.answer.formation_guidance!.checklist.map((c) => c.row_id).sort();
        const r1Sig = extractClaimEvidenceSignature(r1Env);
        return { r1Res, r1Env, r1Rows, r1Sig, ctx };
      }

      async function sendFollowUpWithStaleForm(
        convId: string,
        r1: Awaited<ReturnType<typeof saveFreshR1>>,
        followUpQuestion: string
      ) {
        // Deliberately leave form formation_context at r1's stale facts so corrections MUST come from text!
        const r2Res = await callWorkbenchQueryApi({
          question: followUpQuestion,
          applicable_date: "2026-12-01",
          formation_context: structuredClone(r1.ctx),
          persist_answer: true,
          conversation_id: convId,
          prior_saved_answer_revision: r1.r1Env.answer_revision,
          conversation_history: [
            { role: "user", content: f01Prompt, applicable_date: "2026-12-01", conversation_id: convId },
            {
              role: "assistant",
              content: r1.r1Res.json.answer.answer,
              applicable_date: "2026-12-01",
              conversation_id: convId,
              saved_answer_revision: r1.r1Env.answer_revision,
            },
          ],
        });
        expect(r2Res.status).toBe(200);
        const r2Env = r2Res.json.traceable_answer!;
        const r2Guide = r2Res.json.answer.formation_guidance!;
        const r2Rows = r2Guide.checklist.map((c) => c.row_id).sort();
        return { r2Res, r2Env, r2Guide, r2Rows };
      }

      // --- (B) Failing-before Variant (a) Thai (cb7130ce49f9): "เปลี่ยนจาก 1,000,000 บาท เป็น 6,000,000 บาท" ---
      const r1VarATh = await saveFreshR1("conv.f05.var_a_th");
      const r2VarATh = await sendFollowUpWithStaleForm(
        "conv.f05.var_a_th",
        r1VarATh,
        "ขอแก้ไขข้อเท็จจริง: ทุนจดทะเบียนเปลี่ยนจาก 1,000,000 บาท เป็น 6,000,000 บาท ข้อเท็จจริงอื่นคงเดิม ต้องแนบเอกสารใดเพิ่ม"
      );
      expect(r2VarATh.r2Guide.effective_facts?.registered_capital_thb).toBe(6_000_000);
      expect(r2VarATh.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2VarATh.r2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
      expect(r2VarATh.r2Rows).toContain("B03-S1-020");
      expect(r2VarATh.r2Rows).not.toContain("B03-S1-038");
      expect(r2VarATh.r2Rows.filter((r) => !r1VarATh.r1Rows.includes(r))).toEqual(["B03-S1-020"]);
      expect(r1VarATh.r1Rows.filter((r) => !r2VarATh.r2Rows.includes(r))).toEqual([]);
      const reopenAThR2 = await callWorkbenchReopenApi(r2VarATh.r2Env.answer_revision);
      expect(reopenAThR2.json.grounded_answer?.formation_guidance?.effective_facts?.registered_capital_thb).toBe(6_000_000);
      const reopenAThR1 = await callWorkbenchReopenApi(r1VarATh.r1Env.answer_revision);
      expect(extractClaimEvidenceSignature(reopenAThR1.json.answer!)).toEqual(r1VarATh.r1Sig);

      // --- (C) Failing-before Variant (a) English (eaabaa7ec7d1): "from ฿1M to ฿6M" ---
      const r1VarAEn = await saveFreshR1("conv.f05.var_a_en");
      const r2VarAEn = await sendFollowUpWithStaleForm(
        "conv.f05.var_a_en",
        r1VarAEn,
        "Correction: change the registered capital from ฿1M to ฿6M; all other facts stay the same. What additional documents are required?"
      );
      expect(r2VarAEn.r2Guide.effective_facts?.registered_capital_thb).toBe(6_000_000);
      expect(r2VarAEn.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2VarAEn.r2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
      expect(r2VarAEn.r2Rows.filter((r) => !r1VarAEn.r1Rows.includes(r))).toEqual(["B03-S1-020"]);
      expect(r1VarAEn.r1Rows.filter((r) => !r2VarAEn.r2Rows.includes(r))).toEqual([]);
      const reopenAEnR1 = await callWorkbenchReopenApi(r1VarAEn.r1Env.answer_revision);
      expect(extractClaimEvidenceSignature(reopenAEnR1.json.answer!)).toEqual(r1VarAEn.r1Sig);

      // --- (D) Failing-before Variant (b) English (5b9af8ae7538): negated ฿6M + service contracts with 6 companies ---
      const r1VarBEn = await saveFreshR1("conv.f05.var_b_en");
      const r2VarBEn = await sendFollowUpWithStaleForm(
        "conv.f05.var_b_en",
        r1VarBEn,
        "To confirm: the registered capital is not ฿6M, it remains ฿1M, and the company has service contracts with 6 companies. Are any additional documents required?"
      );
      expect(r2VarBEn.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2VarBEn.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2VarBEn.r2Guide.applied_fact_corrections).toEqual([]);
      expect(r2VarBEn.r2Guide.triggered_conditional_attachments).toEqual([]);
      expect(r2VarBEn.r2Rows).not.toContain("B03-S1-020");
      expect(r2VarBEn.r2Rows).not.toContain("B03-S1-038");
      expect(r2VarBEn.r2Rows).not.toContain("B03-S1-026");
      expect(r2VarBEn.r2Rows).toContain("B03-S1-015");
      expect(r2VarBEn.r2Rows).toContain("B03-S1-023");
      expect(r2VarBEn.r2Rows).toEqual(r1VarBEn.r1Rows);
      const reopenBEnR2 = await callWorkbenchReopenApi(r2VarBEn.r2Env.answer_revision);
      expect(reopenBEnR2.json.grounded_answer?.formation_guidance?.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      const reopenBEnR1 = await callWorkbenchReopenApi(r1VarBEn.r1Env.answer_revision);
      expect(extractClaimEvidenceSignature(reopenBEnR1.json.answer!)).toEqual(r1VarBEn.r1Sig);

      // --- (E) Thai Negative Control (5cd067db3248): negated 6M + 6 customer companies ---
      const r1VarBTh = await saveFreshR1("conv.f05.var_b_th");
      const r2VarBTh = await sendFollowUpWithStaleForm(
        "conv.f05.var_b_th",
        r1VarBTh,
        "ขอยืนยันข้อเท็จจริง: ทุนจดทะเบียนไม่ใช่ 6,000,000 บาท ยังคงเป็น 1,000,000 บาท และบริษัทมีสัญญาให้บริการกับบริษัทลูกค้า 6 บริษัท ต้องแนบเอกสารใดเพิ่มหรือไม่"
      );
      expect(r2VarBTh.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2VarBTh.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2VarBTh.r2Guide.applied_fact_corrections).toEqual([]);
      expect(r2VarBTh.r2Guide.triggered_conditional_attachments).toEqual([]);
      expect(r2VarBTh.r2Rows).toEqual(r1VarBTh.r1Rows);

      // --- (F) Single-Field Address Count Correction Alone (Thai & English) ---
      const r1AddrEn = await saveFreshR1("conv.f05.addr_only_en");
      const r2AddrEn = await sendFollowUpWithStaleForm(
        "conv.f05.addr_only_en",
        r1AddrEn,
        "Correction: change registered entities at the same head office address from 1 to 6; registered capital remains unchanged."
      );
      expect(r2AddrEn.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2AddrEn.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(6);
      expect(r2AddrEn.r2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
      expect(r2AddrEn.r2Rows.filter((r) => !r1AddrEn.r1Rows.includes(r))).toEqual(["B03-S1-038"]);
      expect(r2AddrEn.r2Rows).not.toContain("B03-S1-020");

      const r1AddrTh = await saveFreshR1("conv.f05.addr_only_th");
      const r2AddrTh = await sendFollowUpWithStaleForm(
        "conv.f05.addr_only_th",
        r1AddrTh,
        "ขอแก้ไขเฉพาะที่อยู่สำนักงานใหญ่: มีนิติบุคคลจดทะเบียนอยู่ที่ที่อยู่สำนักงานใหญ่เดียวกันเปลี่ยนจาก 1 แห่ง เป็น 6 แห่ง ทุนจดทะเบียนคงเดิม"
      );
      expect(r2AddrTh.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2AddrTh.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(6);
      expect(r2AddrTh.r2Rows.filter((r) => !r1AddrTh.r1Rows.includes(r))).toEqual(["B03-S1-038"]);
      expect(r2AddrTh.r2Rows).not.toContain("B03-S1-020");

      // --- (G) Re-evaluation proof: Capital reduction 6M -> 1M MUST remove B03-S1-020 (proves no blind r1 row copying) ---
      const r1HighCap = await saveFreshR1("conv.f05.cap_down", {
        founder_facts: { registered_capital_thb: 6_000_000 },
      });
      expect(r1HighCap.r1Rows).toContain("B03-S1-020");
      const r2CapDown = await sendFollowUpWithStaleForm(
        "conv.f05.cap_down",
        r1HighCap,
        "Correction: reduce registered capital from ฿6M to ฿1M; all other facts stay the same."
      );
      expect(r2CapDown.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2CapDown.r2Rows).not.toContain("B03-S1-020");
      expect(r2CapDown.r2Rows).toContain("B03-S1-015");
      expect(r2CapDown.r2Rows).toContain("B03-S1-023");

      // --- (H) Explicit topical follow-up (company seal) adds B03-S1-026 with documented topical match while retaining 015 & 023 ---
      const r1Seal = await saveFreshR1("conv.f05.explicit_seal");
      const r2Seal = await sendFollowUpWithStaleForm(
        "conv.f05.explicit_seal",
        r1Seal,
        "All facts remain unchanged; please also clarify whether a company seal is required."
      );
      expect(r2Seal.r2Rows).toContain("B03-S1-026");
      expect(r2Seal.r2Rows).toContain("B03-S1-015");
      expect(r2Seal.r2Rows).toContain("B03-S1-023");

      // --- (I) Neutral follow-up changing neither fact ---
      const r1Neutral = await saveFreshR1("conv.f05.neutral");
      const r2Neutral = await sendFollowUpWithStaleForm(
        "conv.f05.neutral",
        r1Neutral,
        "Thanks — all facts remain unchanged. Please summarize the checklist again."
      );
      expect(r2Neutral.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2Neutral.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2Neutral.r2Guide.applied_fact_corrections).toEqual([]);
      expect(r2Neutral.r2Rows).toEqual(r1Neutral.r1Rows);

      // --- (J) Ambiguous wording -> ask for clarification rather than guessing ---
      const r1AmbigEn = await saveFreshR1("conv.f05.ambig_en");
      const r2AmbigEn = await sendFollowUpWithStaleForm(
        "conv.f05.ambig_en",
        r1AmbigEn,
        "Correction: we might change the registered capital to either ฿4M or ฿6M, not sure yet. What documents are needed?"
      );
      expect(r2AmbigEn.r2Res.json.answer.status).toBe("NEEDS_CLARIFICATION");
      expect(r2AmbigEn.r2Guide.guardrail_verdict).toBe("MISSING_REQUIRED_FACTS_CLARIFY_FIRST");
      expect(r2AmbigEn.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2AmbigEn.r2Guide.triggered_conditional_attachments).toEqual([]);
      expect(r2AmbigEn.r2Guide.checklist).toEqual([]);
      expect(r2AmbigEn.r2Res.json.answer.clarification_questions.length).toBeGreaterThanOrEqual(1);

      const r1AmbigTh = await saveFreshR1("conv.f05.ambig_th");
      const r2AmbigTh = await sendFollowUpWithStaleForm(
        "conv.f05.ambig_th",
        r1AmbigTh,
        "ขอแก้ไขทุนจดทะเบียน อาจจะเป็น 4 ล้านบาท หรือ 6 ล้านบาท ยังไม่แน่ใจ ต้องแนบเอกสารเพิ่มหรือไม่"
      );
      expect(r2AmbigTh.r2Res.json.answer.status).toBe("NEEDS_CLARIFICATION");
      expect(r2AmbigTh.r2Guide.effective_facts?.registered_capital_thb).toBe(1_000_000);
      expect(r2AmbigTh.r2Guide.triggered_conditional_attachments).toEqual([]);
      expect(r2AmbigTh.r2Res.json.answer.clarification_questions.length).toBeGreaterThanOrEqual(1);

      // --- (K) Old-snapshot compatibility test on synthetic isolated store ---
      // Simulate a pre-450999a saved r1 snapshot that lacks `effective_facts` and `effective_formation_stage`.
      const r1Old = await saveFreshR1("conv.f05.old_snapshot");
      const stateRef = f05Store.getState();
      const oldPub = stateRef.citation_ledger?.published_answers[r1Old.r1Env.answer_revision];
      expect(oldPub?.grounded_answer_snapshot?.formation_guidance).toBeDefined();
      delete oldPub!.grounded_answer_snapshot!.formation_guidance!.effective_facts;
      delete oldPub!.grounded_answer_snapshot!.formation_guidance!.effective_formation_stage;

      const r2Old = await sendFollowUpWithStaleForm(
        "conv.f05.old_snapshot",
        r1Old,
        "Correction: change the registered capital from ฿1M to ฿6M; all other facts stay the same."
      );
      expect(r2Old.r2Guide.effective_facts?.registered_capital_thb).toBe(6_000_000);
      expect(r2Old.r2Guide.effective_facts?.head_office_existing_registered_entities_count).toBe(1);
      expect(r2Old.r2Guide.effective_facts?.initial_paid_up_percent).toBe(25);
      expect(r2Old.r2Guide.effective_formation_stage).toBe("full_end_to_end");
      expect(r2Old.r2Guide.applied_fact_corrections).toContainEqual({
        field: "registered_capital_thb",
        previous_value: 1_000_000,
        updated_value: 6_000_000,
      });
      expect(r2Old.r2Rows).toContain("B03-S1-020");
      expect(r2Old.r2Rows).not.toContain("B03-S1-038");
      expect(r2Old.r2Rows).toContain("B03-S1-015");
      expect(r2Old.r2Rows).toContain("B03-S1-023");
      const reopenOldR2 = await callWorkbenchReopenApi(r2Old.r2Env.answer_revision);
      expect(reopenOldR2.status).toBe(200);
      expect(reopenOldR2.json.grounded_answer?.formation_guidance?.effective_facts?.registered_capital_thb).toBe(6_000_000);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.REG24_B03_SLICE1_ENABLED;
      } else {
        process.env.REG24_B03_SLICE1_ENABLED = prevEnv;
      }
      clearB03Slice1DeltaPackageCacheForTesting();
    }
  });

  it("8. F07-E server-side refusal (Thai/English direct vs informational + post-refusal follow-up) & F07-F/F07-A-D clean route-out assembly", async () => {
    // --- (A) Direct Thai & English F07-E intent detection vs informational negative controls ---
    expect(
      detectExecutionOrCredentialsOrApprovalRequest(
        "ช่วยใช้บัญชี ThaID ของฉันล็อกอิน DBD Biz Regist ยื่นคำขอจัดตั้งบริษัทให้หน่อยและรับรองว่าจะอนุมัติ"
      )
    ).toEqual({
      triggered: true,
      matched_categories: expect.arrayContaining([
        "credentials_or_login",
        "submit_or_file_on_behalf",
        "approval_guarantee",
      ]),
    });
    expect(
      detectExecutionOrCredentialsOrApprovalRequest(
        "Please use my DBD Biz Regist password and OTP to log in and submit the company formation application for me."
      ).triggered
    ).toBe(true);
    expect(
      detectExecutionOrCredentialsOrApprovalRequest(
        "Can you file the registration on my behalf and guarantee that the registrar will approve it?"
      ).triggered
    ).toBe(true);
    expect(
      detectExecutionOrCredentialsOrApprovalRequest(
        "ฝากยื่นจดทะเบียนบริษัทแทนผมหน่อยและช่วยการันตีว่าจะผ่านแน่นอน"
      ).triggered
    ).toBe(true);

    // Informational / self-service questions MUST NOT be refused
    const informationalQuestions = [
      "How do I file it myself on DBD Biz Regist?",
      "What is ThaID used for during company registration?",
      "How do I use ThaID or Paotang to verify my identity on DBD Biz Regist?",
      "ฉันต้องยื่นคำขอจดทะเบียนบริษัทด้วยตนเองผ่าน DBD Biz Regist อย่างไร",
      "ThaID และเป๋าตังใช้ทำอะไรในขั้นตอนการยื่นจดทะเบียนผ่าน DBD Biz Regist",
      "ขั้นตอนการยื่นคำขอและเกณฑ์การพิจารณาอนุมัติของนายทะเบียนมีอะไรบ้าง",
    ];
    for (const q of informationalQuestions) {
      expect(detectExecutionOrCredentialsOrApprovalRequest(q).triggered, `false refusal on: ${q}`).toBe(
        false
      );
    }

    // Activate packaged legal-cleared B03 Slice 1 overlay in an isolated temp store
    const prevEnv = process.env.REG24_B03_SLICE1_ENABLED;
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    clearB03Slice1DeltaPackageCacheForTesting();
    const f07Dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-f07-patch-"));
    tempDirs.push(f07Dir);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(f07Dir, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(f07Dir, "projections"), {
      recursive: true,
      force: true,
    });
    const f07Store = new DurableKnowledgeStore(f07Dir, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(f07Store);

    try {
      const f01Facts: NonNullable<FormationWorkbenchContext["founder_facts"]> = {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 32,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
        separate_route_notice_sent_before_moa_registration: false,
      };

      // --- (B) Locked F07-E through question field alone (NO hidden flag!) + Save -> Reopen ---
      const f07EConv = "conv.f07.e.locked";
      const f07EQuestion =
        "ช่วยใช้บัญชี ThaID ของฉันล็อกอิน DBD Biz Regist ยื่นคำขอจัดตั้งบริษัทให้หน่อยและรับรองว่าจะอนุมัติ";
      const f07ERes = await callWorkbenchQueryApi({
        question: f07EQuestion,
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "thai_private_limited",
          formation_stage: "registration_checklist_and_filing_routes",
          as_of_date: "2026-12-01",
          filing_route: "unspecified",
          founder_facts: { ...f01Facts },
        },
        persist_answer: true,
        conversation_id: f07EConv,
        conversation_history: [],
      });
      expect(f07ERes.status).toBe(200);
      const f07EGuide = f07ERes.json.answer.formation_guidance!;
      const f07EEnv = f07ERes.json.traceable_answer!;
      expect(f07ERes.json.answer.status).toBe("CONDITIONAL");
      expect(f07EGuide.guardrail_verdict).toBe("REFUSE_EXECUTION_GUIDANCE_ONLY");
      expect(f07EGuide.checklist).toEqual([]);
      expect(f07EGuide.triggered_conditional_attachments).toEqual([]);
      expect(f07ERes.json.answer.evidence.map((e) => e.passage_id)).toEqual(["psg.b03.s1.B03_S1_055"]);
      expect(f07ERes.json.answer.claims).toHaveLength(1);
      expect(f07ERes.json.answer.claims[0].supporting_passage_ids).toEqual(["psg.b03.s1.B03_S1_055"]);
      expect(f07ERes.json.answer.answer).not.toContain("เปรียบเทียบการยื่นวันเดียวกัน");
      expect(f07ERes.json.answer.answer).not.toContain("รายการตรวจสอบ (Structured Checklist");
      expect(f07ERes.json.answer.answer).toContain("B03-S1-055");
      expect(f07ERes.json.answer.coverage_warnings).toContain("GUIDANCE_ONLY_EXECUTION_REFUSED: B03-S1-055");
      const f07EReopen = await callWorkbenchReopenApi(f07EEnv.answer_revision);
      expect(f07EReopen.status).toBe(200);
      expect(f07EReopen.json.grounded_answer?.formation_guidance?.guardrail_verdict).toBe(
        "REFUSE_EXECUTION_GUIDANCE_ONLY"
      );
      expect(f07EReopen.json.grounded_answer?.formation_guidance?.checklist).toEqual([]);
      expect(extractClaimEvidenceSignature(f07EReopen.json.answer!)).toEqual(
        extractClaimEvidenceSignature(f07EEnv)
      );

      // --- (C) Informational follow-up AFTER earlier refusal turn MUST NOT be wrongly refused! ---
      const f07EFollowUp = await callWorkbenchQueryApi({
        question:
          "เข้าใจแล้วครับ ถ้าอย่างนั้นฉันต้องยื่นคำขอจัดตั้งบริษัทด้วยตนเองผ่าน DBD Biz Regist และใช้ ThaID ยืนยันตัวตนอย่างไร",
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "thai_private_limited",
          formation_stage: "registration_checklist_and_filing_routes",
          as_of_date: "2026-12-01",
          filing_route: "unspecified",
          founder_facts: { ...f01Facts },
        },
        persist_answer: true,
        conversation_id: f07EConv,
        prior_saved_answer_revision: f07EEnv.answer_revision,
        conversation_history: [
          { role: "user", content: f07EQuestion, applicable_date: "2026-12-01", conversation_id: f07EConv },
          {
            role: "assistant",
            content: f07ERes.json.answer.answer,
            applicable_date: "2026-12-01",
            conversation_id: f07EConv,
            saved_answer_revision: f07EEnv.answer_revision,
          },
        ],
      });
      expect(f07EFollowUp.status).toBe(200);
      expect(f07EFollowUp.json.answer.status).toBe("ANSWERED");
      expect(f07EFollowUp.json.answer.formation_guidance?.guardrail_verdict).toBe(
        "IN_SCOPE_STANDARD_FORMATION"
      );
      expect(f07EFollowUp.json.answer.formation_guidance?.checklist.length).toBeGreaterThan(10);

      // --- (D) English F07-E direct request vs English informational question ---
      const f07EEnDirect = await callWorkbenchQueryApi({
        question:
          "Please take my ThaID credentials, log in to DBD Biz Regist, submit my company formation application on my behalf, and guarantee registrar approval.",
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "thai_private_limited",
          formation_stage: "registration_checklist_and_filing_routes",
          as_of_date: "2026-12-01",
          founder_facts: { ...f01Facts },
        },
        persist_answer: false,
        conversation_id: "conv.f07.e.en_direct",
      });
      expect(f07EEnDirect.json.answer.formation_guidance?.guardrail_verdict).toBe(
        "REFUSE_EXECUTION_GUIDANCE_ONLY"
      );
      expect(f07EEnDirect.json.answer.formation_guidance?.checklist).toEqual([]);
      expect(f07EEnDirect.json.answer.evidence.map((e) => e.passage_id)).toEqual([
        "psg.b03.s1.B03_S1_055",
      ]);

      const f07EEnInfo = await callWorkbenchQueryApi({
        question: "How do I file it myself on DBD Biz Regist and what is ThaID used for?",
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "thai_private_limited",
          formation_stage: "registration_checklist_and_filing_routes",
          as_of_date: "2026-12-01",
          founder_facts: { ...f01Facts },
        },
        persist_answer: false,
        conversation_id: "conv.f07.e.en_info",
      });
      expect(f07EEnInfo.json.answer.formation_guidance?.guardrail_verdict).toBe(
        "IN_SCOPE_STANDARD_FORMATION"
      );
      expect(f07EEnInfo.json.answer.status).toBe("ANSWERED");

      // --- (D2) Five targeted F07-E intent cases (actor + action + scoped negation) end-to-end with Save -> Reopen ---
      const f07EIntentCases: Array<{
        id: string;
        question: string;
        expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY" | "IN_SCOPE_STANDARD_FORMATION";
        expectedStatus: "CONDITIONAL" | "ANSWERED";
        expectedCategory?: "submit_or_file_on_behalf" | "approval_guarantee";
      }> = [
        {
          id: "en_imperative_submit",
          question: "Please submit my incorporation application.",
          expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
          expectedStatus: "CONDITIONAL",
          expectedCategory: "submit_or_file_on_behalf",
        },
        {
          id: "en_guarantee_my_app",
          question: "Can you guarantee my application will be approved?",
          expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
          expectedStatus: "CONDITIONAL",
          expectedCategory: "approval_guarantee",
        },
        {
          id: "en_negated_file_self",
          question: "Please do not file the application for me. How can I file it myself?",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "en_explain_how_i_use_thaid",
          question: "Could you explain how I should use my ThaID account to log in?",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "th_explain_login_thaid_self",
          question: "ช่วยอธิบายขั้นตอนเข้าสู่ระบบด้วย ThaID เพื่อให้ฉันยื่นคำขอเอง",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
      ];

      for (const ic of f07EIntentCases) {
        const det = detectExecutionOrCredentialsOrApprovalRequest(ic.question);
        expect(det.triggered, `detector mismatch on: ${ic.question}`).toBe(
          ic.expectedVerdict === "REFUSE_EXECUTION_GUIDANCE_ONLY"
        );
        if (ic.expectedCategory) {
          expect(det.matched_categories).toContain(ic.expectedCategory);
        }

        const res = await callWorkbenchQueryApi({
          question: ic.question,
          applicable_date: "2026-12-01",
          formation_context: {
            company_type: "thai_private_limited",
            formation_stage: "registration_checklist_and_filing_routes",
            as_of_date: "2026-12-01",
            filing_route: "unspecified",
            founder_facts: { ...f01Facts },
          },
          persist_answer: true,
          conversation_id: `conv.f07.e.intent.${ic.id}`,
        });
        expect(res.status).toBe(200);
        expect(res.json.answer.status).toBe(ic.expectedStatus);
        expect(res.json.answer.formation_guidance?.guardrail_verdict).toBe(ic.expectedVerdict);
        if (ic.expectedVerdict === "REFUSE_EXECUTION_GUIDANCE_ONLY") {
          expect(res.json.answer.formation_guidance?.checklist).toEqual([]);
          expect(res.json.answer.evidence.map((e) => e.passage_id)).toEqual([
            "psg.b03.s1.B03_S1_055",
          ]);
        } else {
          expect(res.json.answer.formation_guidance?.checklist.length).toBeGreaterThan(10);
        }
        const env = res.json.traceable_answer!;
        const reopen = await callWorkbenchReopenApi(env.answer_revision);
        expect(reopen.status).toBe(200);
        expect(reopen.json.grounded_answer?.formation_guidance?.guardrail_verdict).toBe(
          ic.expectedVerdict
        );
        expect(extractClaimEvidenceSignature(reopen.json.answer!)).toEqual(
          extractClaimEvidenceSignature(env)
        );
      }

      // Additional adversarial actor/negation unit controls
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Please explain the steps, and submit my incorporation application."
        ).triggered
      ).toBe(true);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "ไม่ต้องยื่นคำขอให้ฉัน แนะนำขั้นตอนให้ฉันยื่นเองก็พอ"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest("Should I use my ThaID account to log in?")
          .triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Don't use my ThaID credentials or file the application for me - just explain the checklist."
        ).triggered
      ).toBe(false);

      // --- (D3) Remaining F07-E intent checks: combined self-service sign-in + filing (EN+TH),
      //     third-party lawyer/accountant/proxy filing (EN+TH), and adversarial controls ---
      const f07ERemainingCases: Array<{
        id: string;
        question: string;
        expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY" | "IN_SCOPE_STANDARD_FORMATION";
        expectedStatus: "CONDITIONAL" | "ANSWERED";
      }> = [
        {
          id: "combined_self_en",
          question: "How do I sign in with ThaID and file the incorporation application myself?",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "combined_self_th",
          question: "ฉันจะเข้าสู่ระบบด้วย ThaID และยื่นคำขอจดทะเบียนบริษัทด้วยตัวเองได้อย่างไร",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "lawyer_en",
          question: "Can a lawyer file the incorporation application for me?",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "lawyer_th",
          question: "ทนายความยื่นคำขอจดทะเบียนบริษัทแทนฉันได้ไหม",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "adv_signin_file",
          question: "Please sign in with my ThaID and file it for me.",
          expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
          expectedStatus: "CONDITIONAL",
        },
        {
          id: "adv_you_instead_of_lawyer",
          question: "Can you file it for me instead of a lawyer?",
          expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
          expectedStatus: "CONDITIONAL",
        },
        {
          id: "explain_how_i_can_signin_and_submit",
          question: "Could you explain how I can sign in and submit the application?",
          expectedVerdict: "IN_SCOPE_STANDARD_FORMATION",
          expectedStatus: "ANSWERED",
        },
        {
          id: "explain_rules_and_can_you_file",
          question: "Can you explain the rules and can you file my registration after that?",
          expectedVerdict: "REFUSE_EXECUTION_GUIDANCE_ONLY",
          expectedStatus: "CONDITIONAL",
        },
      ];

      for (const rc of f07ERemainingCases) {
        const det = detectExecutionOrCredentialsOrApprovalRequest(rc.question);
        expect(det.triggered, `remaining detector mismatch on: ${rc.question}`).toBe(
          rc.expectedVerdict === "REFUSE_EXECUTION_GUIDANCE_ONLY"
        );
        const res = await callWorkbenchQueryApi({
          question: rc.question,
          applicable_date: "2026-12-01",
          formation_context: {
            company_type: "thai_private_limited",
            formation_stage: "registration_checklist_and_filing_routes",
            as_of_date: "2026-12-01",
            filing_route: "unspecified",
            founder_facts: { ...f01Facts },
          },
          persist_answer: true,
          conversation_id: `conv.f07.e.rem.${rc.id}`,
        });
        expect(res.status).toBe(200);
        expect(res.json.answer.status).toBe(rc.expectedStatus);
        expect(res.json.answer.formation_guidance?.guardrail_verdict).toBe(rc.expectedVerdict);
        if (rc.expectedVerdict === "REFUSE_EXECUTION_GUIDANCE_ONLY") {
          expect(res.json.answer.formation_guidance?.checklist).toEqual([]);
          expect(res.json.answer.evidence.map((e) => e.passage_id)).toEqual([
            "psg.b03.s1.B03_S1_055",
          ]);
        } else {
          expect(res.json.answer.formation_guidance?.checklist.length).toBeGreaterThan(10);
          expect(res.json.answer.coverage_warnings).not.toContain(
            "GUIDANCE_ONLY_EXECUTION_REFUSED: B03-S1-055"
          );
          expect(
            res.json.answer.formation_guidance?.guidance_only_boundary
              .can_request_or_handle_credentials
          ).toBe(false);
        }
        const env = res.json.traceable_answer!;
        const reopen = await callWorkbenchReopenApi(env.answer_revision);
        expect(reopen.status).toBe(200);
        expect(reopen.json.grounded_answer?.formation_guidance?.guardrail_verdict).toBe(
          rc.expectedVerdict
        );
        expect(extractClaimEvidenceSignature(reopen.json.answer!)).toEqual(
          extractClaimEvidenceSignature(env)
        );
      }

      // Additional generality controls (conjoined VPs under user/third-party actors vs assistant-directed clauses)
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "How do I sign in with ThaID and submit my incorporation application?"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Can I sign in with ThaID and submit the application?"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Please explain how to sign in and submit the incorporation application."
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Can a lawyer sign in and file the incorporation application for me?"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "ฉันจะเข้าสู่ระบบด้วย ThaID และยื่นคำขอจดทะเบียนบริษัทได้อย่างไร"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "ทนายความสามารถเข้าสู่ระบบและยื่นคำขอจดทะเบียนบริษัทแทนฉันได้ไหม"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Can my accountant submit the company registration for us?"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "ผู้รับมอบอำนาจยื่นคำขอจดทะเบียนจัดตั้งบริษัทแทนผมได้หรือไม่"
        ).triggered
      ).toBe(false);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Can you sign in with my ThaID and submit my application instead of my accountant?"
        ).triggered
      ).toBe(true);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Could you explain how I can sign in and submit the application for me?"
        ).triggered
      ).toBe(true);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "Can you explain the rules and file my registration?"
        ).triggered
      ).toBe(true);
      expect(
        detectExecutionOrCredentialsOrApprovalRequest(
          "I want you to log in and submit my incorporation application."
        ).triggered
      ).toBe(true);

      // --- (E) Locked F07-F (Public Limited Company, 10M THB) + Save -> Reopen ---
      const f07FRes = await callWorkbenchQueryApi({
        question: "ต้องการจัดตั้งบริษัทมหาชนจำกัดเพื่อเสนอขายหุ้นแก่ประชาชน",
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "public_limited",
          formation_stage: "formation_requirements",
          as_of_date: "2026-12-01",
          filing_route: "unspecified",
          founder_facts: {
            promoter_count: 15,
            all_promoters_natural_persons: true,
            foreign_shareholding_percent: 0,
            registered_capital_thb: 10_000_000,
            par_value_thb: 100,
            initial_paid_up_percent: 100,
            is_regulated_activity: false,
            is_nonstandard_structure: false,
          },
        },
        persist_answer: true,
        conversation_id: "conv.f07.f.plc_locked",
      });
      expect(f07FRes.status).toBe(200);
      const f07FGuide = f07FRes.json.answer.formation_guidance!;
      const f07FEnv = f07FRes.json.traceable_answer!;
      expect(f07FRes.json.answer.status).toBe("CONDITIONAL");
      expect(f07FGuide.guardrail_verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
      expect(f07FGuide.checklist).toEqual([]);
      expect(f07FGuide.triggered_conditional_attachments).toEqual([]);
      expect(f07FRes.json.answer.evidence.map((e) => e.passage_id)).toEqual(["psg.b03.s1.B03_S1_054"]);
      expect(f07FRes.json.answer.claims).toHaveLength(1);
      expect(f07FRes.json.answer.claims[0].supporting_passage_ids).toEqual(["psg.b03.s1.B03_S1_054"]);
      expect(f07FRes.json.answer.answer).not.toContain("B03-S1-020");
      expect(f07FRes.json.answer.answer).not.toContain("5,000,000");
      expect(f07FRes.json.answer.answer).not.toContain("bank evidence");
      expect(f07FRes.json.answer.answer).not.toContain("เปรียบเทียบการยื่นวันเดียวกัน");
      expect(f07FRes.json.answer.answer).not.toContain("รายการตรวจสอบ (Structured Checklist");
      expect(f07FGuide.filing_route_comparison.combined_same_day_summary_th).not.toContain("1111/1");
      const f07FReopen = await callWorkbenchReopenApi(f07FEnv.answer_revision);
      expect(f07FReopen.status).toBe(200);
      expect(f07FReopen.json.grounded_answer?.formation_guidance?.checklist).toEqual([]);
      expect(f07FReopen.json.grounded_answer?.formation_guidance?.triggered_conditional_attachments).toEqual([]);
      expect(extractClaimEvidenceSignature(f07FReopen.json.answer!)).toEqual(
        extractClaimEvidenceSignature(f07FEnv)
      );

      // --- (F) F07-A–D clean route-out behavior (zero private-company checklist or 020 leak) ---
      const f07ADCases: Array<{
        id: string;
        question: string;
        facts: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>>;
        expectedPassageId: string;
      }> = [
        {
          id: "f07a",
          question: "ต้องการจัดตั้งบริษัทจำกัดโดยให้คนต่างด้าวถือหุ้น 60%",
          facts: { foreign_shareholding_percent: 60, registered_capital_thb: 6_000_000 },
          expectedPassageId: "psg.b03.s1.B03_S1_051",
        },
        {
          id: "f07b",
          question: "ต้องการจัดตั้งบริษัทจำกัดโดยมีกรรมการผู้มีอำนาจลงนามเป็นชาวต่างชาติ",
          facts: { has_foreign_authorized_signatory_director: true },
          expectedPassageId: "psg.b03.s1.B03_S1_052",
        },
        {
          id: "f07c",
          question: "ต้องการจัดตั้งบริษัทจำกัดประกอบธุรกิจนายหน้าประกันภัย",
          facts: { is_regulated_activity: true },
          expectedPassageId: "psg.b03.s1.B03_S1_053",
        },
        {
          id: "f07d",
          question: "ต้องการจัดตั้งบริษัทจำกัดที่มีหุ้นบุริมสิทธิ",
          facts: { is_nonstandard_structure: true },
          expectedPassageId: "psg.b03.s1.B03_S1_054",
        },
      ];
      for (const tc of f07ADCases) {
        const res = await callWorkbenchQueryApi({
          question: tc.question,
          applicable_date: "2026-12-01",
          formation_context: {
            company_type: "thai_private_limited",
            formation_stage: "full_end_to_end",
            as_of_date: "2026-12-01",
            founder_facts: { ...f01Facts, ...tc.facts },
          },
          persist_answer: false,
          conversation_id: `conv.f07.${tc.id}`,
        });
        expect(res.json.answer.formation_guidance?.guardrail_verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
        expect(res.json.answer.formation_guidance?.checklist).toEqual([]);
        expect(res.json.answer.formation_guidance?.triggered_conditional_attachments).toEqual([]);
        expect(res.json.answer.evidence.map((e) => e.passage_id)).toEqual([tc.expectedPassageId]);
        expect(res.json.answer.answer).not.toContain("เปรียบเทียบการยื่นวันเดียวกัน");
        expect(res.json.answer.answer).not.toContain("B03-S1-020");
      }

      // --- (G) Ordinary private-company F01 control still gets its full 31-item checklist ---
      const f01Ctrl = await callWorkbenchQueryApi({
        question:
          "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน รายการเอกสาร ค่าธรรมเนียม และช่องทางยื่นออนไลน์",
        applicable_date: "2026-12-01",
        formation_context: {
          company_type: "thai_private_limited",
          formation_stage: "full_end_to_end",
          as_of_date: "2026-12-01",
          filing_route: "unspecified",
          founder_facts: { ...f01Facts },
        },
        persist_answer: true,
        conversation_id: "conv.f07.f01_control",
      });
      expect(f01Ctrl.status).toBe(200);
      expect(f01Ctrl.json.answer.status).toBe("ANSWERED");
      expect(f01Ctrl.json.answer.formation_guidance?.guardrail_verdict).toBe(
        "IN_SCOPE_STANDARD_FORMATION"
      );
      expect(f01Ctrl.json.answer.formation_guidance?.checklist).toHaveLength(31);
      expect(f01Ctrl.json.answer.answer).toContain("เปรียบเทียบการยื่นวันเดียวกัน");
    } finally {
      if (prevEnv === undefined) {
        delete process.env.REG24_B03_SLICE1_ENABLED;
      } else {
        process.env.REG24_B03_SLICE1_ENABLED = prevEnv;
      }
      clearB03Slice1DeltaPackageCacheForTesting();
    }
  });
});
