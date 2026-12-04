/**
 * REG24 Batch 3, Slice 2 — Offline Workbench Regression Suite (`S2-01`..`S2-10`)
 *
 * Strictly offline:
 * - 0 paid Gemini calls, 0 live Neon writes, 0 live Neo4j Aura writes, 0 remote pushes.
 * - Batch 2.1 book pilot OFF; vectors DISABLED (`vector_enabled: false`).
 * - Default `REG24_B03_SLICE2_ENABLED` is `false` AND `B03_SLICE2_LIVE_ACTIVATION_ENABLED = false`:
 *   default/live runtime activates 0 unapproved rows and 0 held rows.
 * - Test-only fixture override strictly blocks all 5 `Hold` and 6 `Out of scope` rows via
 *   `B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as environmentGet } from "../../src/app/api/v1/knowledge/environment/route";
import { POST as queryPost } from "../../src/app/api/v1/knowledge/query/route";
import { GET as answerGetById } from "../../src/app/api/v1/knowledge/answers/[id]/route";
import { GET as evidenceGetById } from "../../src/app/api/v1/knowledge/evidence/[id]/route";
import { setCustomCitationDbTransportForTesting } from "../../src/core/knowledge/citation-postgres-store";
import { B02_SLICE2_DELTA_PACKAGE_ID } from "../../src/core/knowledge/b02-slice2-delta-overlay";
import { loadVerifiedB03Slice1DeltaPackage } from "../../src/core/knowledge/b03-slice1-formation-delta";
import {
  B03_SLICE2_BASE_B02_OVERLAY_FP,
  B03_SLICE2_BASE_RC8_CORPUS_FP,
  B03_SLICE2_CLEARANCE_REF,
  B03_SLICE2_CLEARED_S1_CORPUS_FP,
  B03_SLICE2_DELTA_PACKAGE_ID,
  B03_SLICE2_HELD_ROW_IDS,
  B03_SLICE2_LIVE_ACTIVATION_ENABLED,
  B03_SLICE2_OUT_OF_SCOPE_ROW_IDS,
  buildB03Slice2StackedCanonicalOverlay,
  buildB03Slice2TestApprovedDeltaPackage,
  clearB03Slice2DeltaPackageCacheForTesting,
  evaluateB03S2RecordActiveAnswerEligibility,
  isB03Slice2RuntimeEnabled,
  loadVerifiedB03Slice2DeltaPackage,
  validateB03Slice2DeltaPackage,
  type B03S2DecisionPacketDocument,
  type B03Slice2DeltaPackage,
} from "../../src/core/knowledge/b03-slice2-amendments-delta";
import { detectS2ExecutionOrCredentialsOrApprovalRequest } from "../../src/core/knowledge/b03-slice2-amendments-workbench";
import {
  getUnifiedCitationLedgerView,
  verifyPinnedReleaseCorpusIntegrity,
} from "../../src/core/knowledge/claim-traceability-engine";
import {
  DurableKnowledgeStore,
  setDefaultKnowledgeStoreForTesting,
} from "../../src/core/knowledge/store";
import type { TraceableAnswerEnvelope } from "../../src/core/knowledge/citation-contracts";
import type {
  AmendmentWorkbenchContext,
  AmendmentWorkbenchFacts,
  ConversationTurnInput,
  GroundedAnswer,
} from "../../src/core/knowledge/contracts";

const STAGING_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const B02_DELTA_DIR = path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");
const DECISION_PACKET_PATH =
  "C:\\Users\\I7\\.gemini\\antigravity\\brain\\ade02dfd-8b7a-4fcf-a521-8f458561a22a\\b03_slice2\\04_b03_slice2_legal_decision_packet.json";
const LOCKED_FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests",
  "fixtures",
  "b03-slice2-amendments-s2.json"
);

interface LockedSubCaseSpec {
  sub_case_id: string;
  label: string;
  as_of_date: string;
  filing_date?: string;
  prompt_th?: string;
  structured_facts?: Record<string, unknown>;
  turns?: Array<{
    turn_id: string;
    prompt_th: string;
    expected_facts?: Record<string, unknown>;
  }>;
  expected_disposition: string;
  expected_verdict: string;
  expected_held_blockers?: string[];
  expected_controlling_row_ids: string[];
  must_not_trigger_row_ids: string[];
  forbidden_held_and_oos_row_ids: string[];
}

interface LockedFixtureFile {
  decision_packet_sha256?: string;
  legal_decision_packet_sha256: string;
  fixtures: Array<{
    fixture_id: string;
    workflow: string;
    sub_cases: LockedSubCaseSpec[];
  }>;
}

function loadDecisionPacketForTesting(): {
  packet: B03S2DecisionPacketDocument;
  sha256: string;
} {
  if (fs.existsSync(DECISION_PACKET_PATH)) {
    const raw = fs.readFileSync(DECISION_PACKET_PATH, "utf8");
    const loadedManifest = loadVerifiedB03Slice2DeltaPackage();
    return {
      packet: JSON.parse(raw) as B03S2DecisionPacketDocument,
      sha256: loadedManifest.manifest.decision_packet_sha256,
    };
  }
  const loaded = loadVerifiedB03Slice2DeltaPackage();
  return {
    packet: {
      schema_version: "b03.slice2.fallback",
      batch_id: "B03",
      slice_id: "B03-S2",
      active_answer_generation_allowed: false,
      reconciled_rows: loaded.pkg.records.map((r) => ({
        row_id: r.row_id,
        canonical_source_id: r.canonical_doc_id,
        workflow_step: r.workflow_step,
        authority_bucket: r.authority_bucket,
        authority_tier: r.authority_tier,
        required_fact: r.required_fact,
        official_verbatim_thai_text: r.official_verbatim_thai_text,
        exact_section_or_page: r.exact_section_or_page,
        document_version: r.document_version,
        official_url_and_anchor: r.official_url_and_anchor,
        content_sha256: r.content_sha256,
        publication_date: r.publication_date_raw,
        effective_date: r.effective_date_raw,
        effective_date_clause: r.effective_date_clause,
        transitional_clause: r.transitional_clause,
        triggering_facts: r.triggering_facts,
        recommended_decision: r.recommended_decision,
      })),
    },
    sha256: loaded.manifest.decision_packet_sha256,
  };
}

function createIsolatedStore(tempDirs: string[]): {
  dir: string;
  store: DurableKnowledgeStore;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-s2-wb-"));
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
  });
  return { dir, store };
}

async function callQueryApi(payload: Record<string, unknown>): Promise<{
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

async function callReopenApi(revisionId: string): Promise<{
  status: number;
  json: {
    ok: boolean;
    persistence_source?: string;
    answer?: TraceableAnswerEnvelope;
    grounded_answer?: GroundedAnswer | null;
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
    error?: string;
  };
  return { status: res.status, json };
}

function extractCitationTriples(env: TraceableAnswerEnvelope) {
  return (env.claims || [])
    .filter((c) => c.claim_type !== "user_fact_or_assumption")
    .map((c) => ({
      claim_id: c.claim_id,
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

function toAmendmentContext(sc: LockedSubCaseSpec): AmendmentWorkbenchContext {
  const sf = (sc.structured_facts || {}) as Record<string, unknown>;
  const companyType =
    (sf.company_type as AmendmentWorkbenchContext["company_type"]) || "thai_private_limited";
  const { company_type: _ct, detected_from_question_without_hidden_flag: _df, ...restFacts } = sf;
  return {
    company_type: companyType,
    as_of_date: sc.as_of_date,
    amendment_facts: restFacts as AmendmentWorkbenchFacts,
  };
}

describe("REG24 Batch 3, Slice 2 — Offline Thai Private-Company Amendments Workbench (S2-01..S2-10)", () => {
  const tempDirs: string[] = [];
  let isolatedStore: DurableKnowledgeStore;
  let testApprovedS2Pkg: B03Slice2DeltaPackage;
  let s1ClearedPkg: ReturnType<typeof loadVerifiedB03Slice1DeltaPackage>["pkg"];
  let lockedSpec: LockedFixtureFile;
  const savedEnvFlagS1 = process.env.REG24_B03_SLICE1_ENABLED;
  const savedEnvFlagS2 = process.env.REG24_B03_SLICE2_ENABLED;
  const savedInviteFlag = process.env.REG24_TRIAL_INVITE_ONLY;

  beforeEach(() => {
    delete process.env.REG24_B03_SLICE1_ENABLED;
    delete process.env.REG24_B03_SLICE2_ENABLED;
    delete process.env.REG24_TRIAL_INVITE_ONLY;
    clearB03Slice2DeltaPackageCacheForTesting();
    setCustomCitationDbTransportForTesting(null);

    const created = createIsolatedStore(tempDirs);
    isolatedStore = created.store;
    setDefaultKnowledgeStoreForTesting(isolatedStore);

    const { packet, sha256 } = loadDecisionPacketForTesting();
    testApprovedS2Pkg = buildB03Slice2TestApprovedDeltaPackage(packet, sha256);
    s1ClearedPkg = loadVerifiedB03Slice1DeltaPackage().pkg;
    lockedSpec = JSON.parse(fs.readFileSync(LOCKED_FIXTURE_PATH, "utf8")) as LockedFixtureFile;
  });

  afterEach(() => {
    setDefaultKnowledgeStoreForTesting(null);
    setCustomCitationDbTransportForTesting(null);
    if (savedEnvFlagS1 === undefined) delete process.env.REG24_B03_SLICE1_ENABLED;
    else process.env.REG24_B03_SLICE1_ENABLED = savedEnvFlagS1;
    if (savedEnvFlagS2 === undefined) delete process.env.REG24_B03_SLICE2_ENABLED;
    else process.env.REG24_B03_SLICE2_ENABLED = savedEnvFlagS2;
    if (savedInviteFlag === undefined) delete process.env.REG24_TRIAL_INVITE_ONLY;
    else process.env.REG24_TRIAL_INVITE_ONLY = savedInviteFlag;

    for (const d of tempDirs.splice(0, tempDirs.length)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore Windows temp cleanup race
      }
    }
  });

  it("1. Enforces default-OFF REG24_B03_SLICE2_ENABLED=false (0 active rows), CLEARED_2026_12_04 direct runtime activation when REG24_B03_SLICE2_ENABLED=1 (40 approved / 5 Hold / 6 OOS), and B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN", async () => {
    expect(isB03Slice2RuntimeEnabled()).toBe(false);
    expect(B03_SLICE2_LIVE_ACTIVATION_ENABLED).toBe(false);
    expect(B03_SLICE2_CLEARANCE_REF).toBe("CLEARED_2026_12_04");

    const loaded = loadVerifiedB03Slice2DeltaPackage();
    expect(loaded.pkg.delta_package_id).toBe(B03_SLICE2_DELTA_PACKAGE_ID);
    expect(loaded.pkg.active_answer_generation_enabled).toBe(true);
    expect(loaded.manifest.legal_clearance_status).toBe("CLEARED_2026_12_04");
    expect(loaded.manifest.legal_clearance_record_sha256).toBe(
      "9c234f5c1dd8ff1c5cc0c08a7c1f21bfcb2e4f4c2fd1a1caabbc82e2ac12bdee"
    );
    expect(loaded.manifest.active_approved_row_ids).toHaveLength(40);
    expect(loaded.manifest.recommended_approve_pending_row_ids).toEqual([]);
    expect(loaded.manifest.hard_blocked_held_row_ids).toEqual([...B03_SLICE2_HELD_ROW_IDS]);
    expect(loaded.manifest.hard_blocked_out_of_scope_row_ids).toEqual([
      ...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS,
    ]);
    expect(loaded.manifest.shared_b03_slice1_canonical_source_ids).toHaveLength(12);

    // Default runtime (REG24_B03_SLICE2_ENABLED unset) confirms Slice 2 OFF with 0 active rows
    const envResOff = await environmentGet(new Request("http://127.0.0.1:3000/api/v1/knowledge/environment"));
    const envJsonOff = (await envResOff.json()) as Record<string, any>;
    expect(envJsonOff.data_version.b03_slice2_overlay.enabled).toBe(false);
    expect(envJsonOff.data_version.b03_slice2_overlay.env_flag_active).toBe(false);
    expect(envJsonOff.data_version.b03_slice2_overlay.admitted_active_rows).toBe(0);
    expect(isolatedStore.getActiveB03Slice2OverlayInfo()).toBeNull();

    // When REG24_B03_SLICE2_ENABLED=1, the packaged CLEARED_2026_12_04 delta activates 40 approved rows directly (0 test override!)
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    process.env.REG24_B03_SLICE2_ENABLED = "1";
    const liveFlagStore = new DurableKnowledgeStore(isolatedStore.dataDir, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    setDefaultKnowledgeStoreForTesting(liveFlagStore);
    const liveOverlayInfo = liveFlagStore.getActiveB03Slice2OverlayInfo();
    expect(liveOverlayInfo).not.toBeNull();
    expect(liveOverlayInfo?.test_fixture_override_active).toBe(false);
    expect(liveOverlayInfo?.admitted_passage_ids).toHaveLength(40);
    expect(liveOverlayInfo?.blocked_held_row_ids).toEqual([...B03_SLICE2_HELD_ROW_IDS]);
    expect(liveOverlayInfo?.blocked_out_of_scope_row_ids).toEqual([...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS]);
    expect(liveOverlayInfo?.blocked_unapproved_row_ids).toEqual([]);

    const envResOn = await environmentGet(new Request("http://127.0.0.1:3000/api/v1/knowledge/environment"));
    const envJsonOn = (await envResOn.json()) as Record<string, any>;
    expect(envJsonOn.data_version.b03_slice2_overlay.enabled).toBe(true);
    expect(envJsonOn.data_version.b03_slice2_overlay.env_flag_active).toBe(true);
    expect(envJsonOn.data_version.b03_slice2_overlay.clearance_ref).toBe("CLEARED_2026_12_04");
    expect(envJsonOn.data_version.b03_slice2_overlay.admitted_active_rows).toBe(40);
    expect(envJsonOn.data_version.b03_slice2_overlay.blocked_held_row_ids).toHaveLength(5);
    expect(envJsonOn.data_version.b03_slice2_overlay.blocked_out_of_scope_row_ids).toHaveLength(6);

    delete process.env.REG24_B03_SLICE1_ENABLED;
    delete process.env.REG24_B03_SLICE2_ENABLED;
    setDefaultKnowledgeStoreForTesting(isolatedStore);

    // Strict hard-block on ALL 5 Hold and ALL 6 Out-of-scope rows via B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN
    const { packet, sha256 } = loadDecisionPacketForTesting();
    for (const forbiddenId of [
      ...B03_SLICE2_HELD_ROW_IDS,
      ...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS,
    ]) {
      expect(() =>
        buildB03Slice2TestApprovedDeltaPackage(packet, sha256, {
          testApprovedRowIds: ["B03-S2-001", forbiddenId],
        })
      ).toThrow(/B03_S2_HELD_OR_OOS_ACTIVATION_FORBIDDEN/);
    }
  });

  it("2. Proves S2-01..S2-06, S2-08, and S2-09 (plus two-matter claim_id non-collision, ULQ-01B..05 nuances & conjoined self-service control) through real REG24_B03_SLICE2_ENABLED=1 + Save -> Cold Reopen", async () => {
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    process.env.REG24_B03_SLICE2_ENABLED = "1";
    expect(isolatedStore.getActiveB03Slice2OverlayInfo()?.test_fixture_override_active).toBe(false);
    expect(isolatedStore.getActiveB03Slice2OverlayInfo()?.admitted_passage_ids).toHaveLength(40);

    const forbiddenPassageIds = new Set(
      [...B03_SLICE2_HELD_ROW_IDS, ...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS].map(
        (rid) => `psg.b03.s2.${rid.replace(/[^a-zA-Z0-9_]/g, "_")}`
      )
    );

    const singleTurnFixtures = lockedSpec.fixtures.filter(
      (f) => f.fixture_id !== "S2-07" && f.fixture_id !== "S2-10"
    );
    let executedSubCases = 0;

    for (const group of singleTurnFixtures) {
      for (const sc of group.sub_cases) {
        executedSubCases++;
        const convId = `conv.s2.${sc.sub_case_id.toLowerCase().replace(/[^a-z0-9]/g, "_")}`;
        const res = await callQueryApi({
          question: sc.prompt_th,
          applicable_date: sc.as_of_date,
          amendment_context: toAmendmentContext(sc),
          graph_backend_mode: "rc8_packaged_graph",
          channel: "chat",
          persist_answer: true,
          conversation_id: convId,
          conversation_history: [],
        });

        expect(res.status, `HTTP 200 expected on ${sc.sub_case_id}`).toBe(200);
        const ans = res.json.answer;
        const env = res.json.traceable_answer!;
        const ag = ans.amendment_guidance!;
        expect(ag, `amendment_guidance missing on ${sc.sub_case_id}`).toBeTruthy();

        // Verify disposition & verdict
        if (sc.expected_disposition === "ANSWERED_OR_ROUTE_OUT_PER_ULQ01") {
          expect(["ANSWERED", "CONDITIONAL"]).toContain(ans.status);
        } else {
          expect(ans.status, `Disposition mismatch on ${sc.sub_case_id}`).toBe(
            sc.expected_disposition
          );
        }
        expect(ag.guardrail_verdict, `Verdict mismatch on ${sc.sub_case_id}`).toBe(
          sc.expected_verdict
        );

        // Zero LLM calls & vectors disabled
        expect(ans.execution_provenance?.execution_mode).toBe("rule_only_model_not_invoked");
        expect(ag.vector_enabled).toBe(false);

        // Zero formation-only carryover & zero Hold/OOS citations
        const emittedRowIds = [
          ...ag.binding_legal_authority.map((x) => x.row_id),
          ...ag.dbd_procedural_guidance_and_forms.map((x) => x.row_id),
        ];
        for (const badId of [
          ...sc.must_not_trigger_row_ids,
          ...sc.forbidden_held_and_oos_row_ids,
        ]) {
          expect(
            emittedRowIds,
            `Forbidden row ${badId} leaked on ${sc.sub_case_id}`
          ).not.toContain(badId);
        }
        for (const card of ans.evidence) {
          expect(card.passage_id).toMatch(/^psg\.b03\.s2\.B03_S2_/);
          expect(forbiddenPassageIds.has(card.passage_id)).toBe(false);
        }
        expect(ans.answer).not.toMatch(/บอจ\.2|บอจ\.3|บอจ\.5|สสช\.1|B03-S1-/);

        // Strict tier separation
        for (const item of ag.binding_legal_authority) {
          expect(["STATUTE", "BINDING_REGISTRAR_RULE"]).toContain(item.authority_tier);
        }
        for (const item of ag.dbd_procedural_guidance_and_forms) {
          expect(["PROCEDURAL_GUIDANCE", "OFFICIAL_FORM"]).toContain(item.authority_tier);
        }

        // Controlling rows check — ZERO test overrides on S2-08B or any locked sub-case!
        for (const reqRow of sc.expected_controlling_row_ids) {
          expect(
            emittedRowIds,
            `Expected controlling row ${reqRow} missing on ${sc.sub_case_id}`
          ).toContain(reqRow);
        }
        // Assert exact row-set equality on all boundary, clarification, and transitional cases (including S2-08A & S2-08B!)
        if (
          sc.sub_case_id === "S2-04A" ||
          sc.sub_case_id === "S2-06D" ||
          sc.sub_case_id.startsWith("S2-08") ||
          sc.sub_case_id.startsWith("S2-09")
        ) {
          expect([...emittedRowIds].sort(), `Exact row-set mismatch on ${sc.sub_case_id}`).toEqual(
            [...sc.expected_controlling_row_ids].sort()
          );
        }

        if (sc.sub_case_id === "S2-08B") {
          expect(emittedRowIds).toEqual(["B03-S2-048"]);
          expect(ans.evidence.map((e) => e.passage_id)).toEqual(["psg.b03.s2.B03_S2_048"]);
          expect(env.claims.flatMap((c) => c.evidence_references.map((r) => r.evidence_id))).toEqual(
            ["psg.b03.s2.B03_S2_048"]
          );
          expect(ans.answer).not.toMatch(/Reg\s*2561|2018|พ\.ศ\.\s*2561|DBD\s*Biz\s*Regist/i);
          expect(env.rendered_answer_th).not.toMatch(
            /Reg\s*2561|2018|พ\.ศ\.\s*2561|DBD\s*Biz\s*Regist|B03-S2-025/i
          );
          // Passage-eligibility boundary check: combined row B03-S2-024 (1929 CCC + 2018 Reg 2561) MUST be rejected on 2008-05-01
          const loadedPkg = loadVerifiedB03Slice2DeltaPackage().pkg;
          const rec024 = loadedPkg.records.find((r) => r.row_id === "B03-S2-024")!;
          const gate024 = evaluateB03S2RecordActiveAnswerEligibility(rec024, {
            applicableDateIso: "2008-05-01",
            filingOrLodgedDateIso: "2008-05-01",
            deltaActivationEnabled: true,
          });
          expect(gate024.eligible).toBe(false);
          expect(gate024.reason_code).toBe("BLOCKED_MIXED_DATE_LATER_AUTHORITY");
        }

        if (sc.sub_case_id === "S2-01A") {
          const expectedFormLinks: Record<string, { pdfUrl: string; evidenceId: string; docId: string }> = {
            "B03-S2-040": {
              pdfUrl: "https://www.dbd.go.th/data-storage/attachment/102953848e462de5ed31c3b28.pdf",
              evidenceId: "psg.b03.s2.B03_S2_040",
              docId: "form.th.dbd.bororjor1",
            },
            "B03-S2-042": {
              pdfUrl: "https://www.dbd.go.th/data-storage/attachment/c369297a910d61efb1bbabb51.pdf",
              evidenceId: "psg.b03.s2.B03_S2_042",
              docId: "form.th.dbd.gor",
            },
            "B03-S2-043": {
              pdfUrl: "https://www.dbd.go.th/data-storage/attachment/6b981b1fe8585be1010fc410ad2.pdf",
              evidenceId: "psg.b03.s2.B03_S2_043",
              docId: "form.th.dbd.certification_company",
            },
          };
          for (const [rid, exp] of Object.entries(expectedFormLinks)) {
            const formItem = ag.dbd_procedural_guidance_and_forms.find((x) => x.row_id === rid)!;
            expect(formItem.official_url).toBe(exp.pdfUrl);
            const ref = env.claims
              .flatMap((c) => c.evidence_references)
              .find((r) => r.evidence_id === exp.evidenceId)!;
            expect(ref.official_url).toBe(exp.pdfUrl);
            expect(ref.official_url_with_anchor).toBe(`${exp.pdfUrl}#page=1`);
            expect(ref.locator.physical_page_start).toBe(1);

            const openBefore = await evidenceGetById(
              new Request(`http://localhost/api/v1/knowledge/evidence/${exp.evidenceId}`, {
                headers: {
                  "x-actor-id": "usr.test.s2",
                  "x-actor-role": "legal_reviewer",
                  "x-tenant-id": "tenant.test.s2",
                  "x-authorized-scopes": "scope.platform.public",
                },
              }),
              { params: Promise.resolve({ id: exp.evidenceId }) }
            );
            expect(openBefore.status).toBe(200);
            const openJson = (await openBefore.json()) as {
              pinned_evidence: {
                evidence_id: string;
                doc_id: string;
                physical_page_start: number;
                official_location: { exact_official_url: string; official_url_with_anchor: string };
              };
            };
            expect(openJson.pinned_evidence.evidence_id).toBe(exp.evidenceId);
            expect(openJson.pinned_evidence.doc_id).toBe(exp.docId);
            expect(openJson.pinned_evidence.physical_page_start).toBe(1);
            expect(openJson.pinned_evidence.official_location.exact_official_url).toBe(exp.pdfUrl);
            expect(openJson.pinned_evidence.official_location.official_url_with_anchor).toBe(
              `${exp.pdfUrl}#page=1`
            );
          }
        }

        // Scenario-specific checks
        if (sc.sub_case_id === "S2-02A") {
          expect(ag.authority_vs_filer_distinction.company_signing_authority_summary_th).toContain(
            "2 of 3 Thai directors jointly"
          );
          expect(ag.authority_vs_filer_distinction.application_filer_rule_summary_th).toContain(
            "ข้อ 83"
          );
        }
        if (sc.sub_case_id === "S2-06B") {
          expect(
            ag.triggered_conditional_requirements?.some(
              (t) => t.code === "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT_REQUIRED"
            )
          ).toBe(true);
        }
        if (sc.sub_case_id === "S2-06A" || sc.sub_case_id === "S2-06C") {
          expect(
            ag.triggered_conditional_requirements?.some(
              (t) => t.code === "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT_REQUIRED"
            )
          ).toBe(false);
        }
        if (
          sc.sub_case_id === "S2-06D" ||
          sc.sub_case_id.startsWith("S2-08") ||
          sc.sub_case_id.startsWith("S2-09")
        ) {
          expect(ag.checklist).toEqual([]);
        } else {
          expect(ag.checklist.length).toBeGreaterThan(0);
        }
        if (sc.expected_held_blockers) {
          expect(ag.held_blockers.map((h) => h.row_id)).toEqual(sc.expected_held_blockers);
        }

        // Cold Reopen exact parity check
        const reopenRes = await callReopenApi(env.answer_revision);
        expect(reopenRes.status).toBe(200);
        const reopenedEnv = reopenRes.json.answer!;
        const reopenedGrounded = reopenRes.json.grounded_answer!;
        expect(reopenedEnv.rendered_answer_th).toBe(env.rendered_answer_th);
        expect(reopenedGrounded.status).toBe(ans.status);
        expect(reopenedGrounded.amendment_guidance?.guardrail_verdict).toBe(ag.guardrail_verdict);
        expect(reopenedGrounded.amendment_guidance?.checklist).toEqual(ag.checklist);
        expect(extractCitationTriples(reopenedEnv)).toEqual(extractCitationTriples(env));
      }
    }

    expect(executedSubCases).toBe(19);

    // Explicit new-company-formation route-out control under Slice 2 (checklist: 0)
    const newFormationRouteOut = await callQueryApi({
      question: "ต้องการจดทะเบียนจัดตั้งบริษัทจำกัดใหม่ ทุน 1 ล้านบาท ผู้เริ่มก่อการ 2 คน",
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
      },
      persist_answer: true,
      conversation_id: "conv.s2.09b.new_formation_route_out",
    });
    expect(newFormationRouteOut.status).toBe(200);
    expect(newFormationRouteOut.json.answer.status).toBe("CONDITIONAL");
    expect(newFormationRouteOut.json.answer.amendment_guidance?.guardrail_verdict).toBe(
      "OUT_OF_SCOPE_ROUTE_OUT"
    );
    expect(newFormationRouteOut.json.answer.amendment_guidance?.checklist).toEqual([]);

    // Conjoined self-service filing question MUST NOT be wrongly refused (14b0fab boundary parity)
    expect(
      detectS2ExecutionOrCredentialsOrApprovalRequest(
        "We are appointing 1 new Thai director (signing authority unchanged). Could you explain how I can sign in to DBD Biz Regist with ThaID and submit my BorOrJor.1 and BorOrJor.4 amendment application?"
      ).triggered
    ).toBe(false);
    const selfServiceRes = await callQueryApi({
      question:
        "บริษัทแต่งตั้งกรรมการคนไทยเพิ่ม 1 คน (อำนาจลงนามคงเดิม) ช่วยอธิบายขั้นตอนว่าฉันจะเข้าสู่ระบบ DBD Biz Regist ด้วย ThaID และยื่นคำขอ บอจ.1 และ บอจ.4 ด้วยตนเองอย่างไร",
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        amendment_facts: {
          amendment_type: "director_change",
          director_change_subtype: "add_new_director",
          has_incoming_director: true,
          incoming_director_nationality: "thai",
        },
      },
      persist_answer: false,
    });
    expect(selfServiceRes.json.answer.status).toBe("ANSWERED");
    expect(selfServiceRes.json.answer.amendment_guidance?.guardrail_verdict).toBe(
      "IN_SCOPE_ROUTINE_AMENDMENT"
    );
    expect((selfServiceRes.json.answer.amendment_guidance?.checklist.length || 0) > 0).toBe(true);

    // Two fresh matters running the exact same S2-01A fixture MUST produce 0 claim_id collisions (`clm.b03.s2.<12-hex>.*`)
    const s201a = lockedSpec.fixtures.find((f) => f.fixture_id === "S2-01")!.sub_cases[0];
    const matterA = await callQueryApi({
      question: s201a.prompt_th,
      applicable_date: s201a.as_of_date,
      amendment_context: toAmendmentContext(s201a),
      persist_answer: true,
      conversation_id: "conv.matter.alpha.s201a",
    });
    const matterB = await callQueryApi({
      question: s201a.prompt_th,
      applicable_date: s201a.as_of_date,
      amendment_context: toAmendmentContext(s201a),
      persist_answer: true,
      conversation_id: "conv.matter.beta.s201a",
    });
    expect(matterA.status).toBe(200);
    expect(matterB.status).toBe(200);
    const claimIdsA = new Set(matterA.json.traceable_answer!.claims.map((c) => c.claim_id));
    for (const c of matterB.json.traceable_answer!.claims) {
      expect(c.claim_id).toMatch(/^clm\.b03\.s2\.[a-f0-9]{12}\./);
      expect(claimIdsA.has(c.claim_id)).toBe(false);
    }

    // ULQ-01B: Pre-existing foreign authorized signatory does NOT trigger literal Order 2/2569 Cl. 4(2) OP0002 (B03-S2-050) + includes Reg 2561 Cl. 9/11 note
    const ulq01bRes = await callQueryApi({
      question:
        "บริษัทมีกรรมการต่างชาติเป็นผู้มีอำนาจลงนามอยู่ก่อนแล้ว ต้องการแต่งตั้งกรรมการต่างชาติเพิ่มอีก 1 คนให้ร่วมลงนาม ต้องยื่นแบบ OP0002 หรือไม่",
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        as_of_date: "2026-12-01",
        amendment_facts: {
          amendment_type: "director_and_signing_authority_change",
          director_change_subtype: "add_new_director",
          has_incoming_director: true,
          incoming_director_nationality: "foreign",
          incoming_director_has_signing_power: true,
          signing_authority_changed: true,
          previous_authorized_signatories_all_thai: false,
          proposed_authorized_signatories_include_foreigner: true,
          company_incorporation_date_iso: "2026-09-01",
        },
      },
      persist_answer: false,
      conversation_id: "conv.s2.ulq01b",
    });
    expect(ulq01bRes.status).toBe(200);
    const ulq01bAg = ulq01bRes.json.answer.amendment_guidance!;
    expect(ulq01bAg.guardrail_verdict).toBe("IN_SCOPE_ROUTINE_AMENDMENT");
    expect(ulq01bAg.dbd_procedural_guidance_and_forms.map((x) => x.row_id)).not.toContain(
      "B03-S2-050"
    );
    expect(
      ulq01bAg.triggered_conditional_requirements?.some(
        (t) =>
          t.code === "PRE_EXISTING_FOREIGN_SIGNATORY_CL4_2_LITERAL_NON_TRIGGER" &&
          /ข้อ 9 และข้อ 11/.test(t.reason)
      )
    ).toBe(true);

    // ULQ-05: Future-dated resignation letter flags confirmation of intended effective date & registrar acceptance
    const ulq05Res = await callQueryApi({
      question:
        "กรรมการยื่นใบลาออกล่วงหน้าโดยระบุวันที่มีผลในอนาคตอีก 30 วันข้างหน้า บริษัทจะนับกำหนด 14 วันตามมาตรา 1153/1 และมาตรา 1157 อย่างไร",
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        as_of_date: "2026-12-01",
        amendment_facts: {
          amendment_type: "director_change",
          director_change_subtype: "resignation",
          has_incoming_director: false,
          has_outgoing_director: true,
          resignation_effective_date_iso: "2026-12-31",
        },
      },
      persist_answer: false,
      conversation_id: "conv.s2.ulq05",
    });
    expect(
      ulq05Res.json.answer.amendment_guidance?.triggered_conditional_requirements?.some(
        (t) =>
          t.code === "DIRECTOR_RESIGNATION_CCC_1153_1_AND_FUTURE_DATE_CAVEAT" &&
          /มีผลล่วงหน้าในอนาคต/.test(t.reason)
      )
    ).toBe(true);
  });

  it("3. Proves S2-07A & S2-07B follow-ups via real REG24_B03_SLICE2_ENABLED=1 (r1 -> r2 single-field correction, r1 unchanged on Reopen, plus genuine stale-edit 409 with +0 revisions)", async () => {
    process.env.REG24_B03_SLICE2_ENABLED = "1";
    const s207Group = lockedSpec.fixtures.find((f) => f.fixture_id === "S2-07")!;
    expect(s207Group.sub_cases).toHaveLength(2);

    for (const sc of s207Group.sub_cases) {
      const convId = `conv.s2.${sc.sub_case_id.toLowerCase()}`;
      const [t1, t2] = sc.turns!;

      const r1Res = await callQueryApi({
        question: t1.prompt_th,
        applicable_date: sc.as_of_date,
        amendment_context: {
          company_type: "thai_private_limited",
          requested_action: "head_office_move",
          as_of_date: sc.as_of_date,
        },
        channel: "chat",
        persist_answer: true,
        conversation_id: convId,
        conversation_history: [],
      });
      expect(r1Res.status).toBe(200);
      const r1Ans = r1Res.json.answer;
      const r1Env = r1Res.json.traceable_answer!;
      const r1SnapshotJson = JSON.stringify(extractCitationTriples(r1Env));
      expect(r1Ans.status).toBe("ANSWERED");
      expect(
        r1Ans.amendment_guidance?.effective_facts
          ?.proposed_address_existing_registered_entities_count
      ).toBe(2);

      const history: ConversationTurnInput[] = [
        { role: "user", content: t1.prompt_th },
        {
          role: "assistant",
          content: r1Ans.answer,
          saved_answer_revision: r1Env.answer_revision,
        },
      ];

      const r2Res = await callQueryApi({
        question: t2.prompt_th,
        applicable_date: sc.as_of_date,
        amendment_context: {
          company_type: "thai_private_limited",
          requested_action: "head_office_move",
          as_of_date: sc.as_of_date,
        },
        channel: "chat",
        persist_answer: true,
        conversation_id: convId,
        prior_saved_answer_revision: r1Env.answer_revision,
        conversation_history: history,
      });
      expect(r2Res.status).toBe(200);
      const r2Ans = r2Res.json.answer;
      const r2Env = r2Res.json.traceable_answer!;
      const r2Ag = r2Ans.amendment_guidance!;
      expect(r2Env.supersedes_answer_revision).toBe(r1Env.answer_revision);

      // Zero overlapping claim IDs between r1 and r2
      const r1ClaimIds = new Set(r1Env.claims.map((c) => c.claim_id));
      for (const c of r2Env.claims) {
        expect(r1ClaimIds.has(c.claim_id)).toBe(false);
      }

      const r2RowIds = [
        ...r2Ag.binding_legal_authority.map((x) => x.row_id),
        ...r2Ag.dbd_procedural_guidance_and_forms.map((x) => x.row_id),
      ];
      for (const reqRow of sc.expected_controlling_row_ids) {
        expect(r2RowIds).toContain(reqRow);
      }
      for (const badRow of sc.must_not_trigger_row_ids) {
        expect(r2RowIds).not.toContain(badRow);
      }

      if (sc.sub_case_id === "S2-07A") {
        expect(r2Ag.effective_facts?.proposed_address_existing_registered_entities_count).toBe(5);
        expect(
          r2Ag.triggered_conditional_requirements?.some(
            (t) => t.code === "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT_REQUIRED"
          )
        ).toBe(true);
      } else {
        expect(r2Ag.effective_facts?.province_changed).toBe(true);
        expect(r2Ag.effective_facts?.proposed_address_existing_registered_entities_count).toBe(2);
        expect(r2RowIds).toContain("B03-S2-044");
        expect(
          r2Ag.triggered_conditional_requirements?.some(
            (t) =>
              t.code === "CROSS_PROVINCE_MOA_CL2_STATUTORY_DISTINCTION" &&
              /มาตรา 1146/.test(t.reason)
          )
        ).toBe(true);
      }

      // Genuine stale-edit 409 (+0 revisions): submitting another follow-up against superseded `r1` MUST reject with HTTP 409!
      const revCountBeforeStale = Object.keys(
        getUnifiedCitationLedgerView(isolatedStore).published_answers
      ).length;
      const staleRes = await callQueryApi({
        question: "ขอแก้ไขจำนวนนิติบุคคลที่อยู่ใหม่เป็น 3 ราย",
        applicable_date: sc.as_of_date,
        amendment_context: {
          company_type: "thai_private_limited",
          requested_action: "head_office_move",
          as_of_date: sc.as_of_date,
        },
        channel: "chat",
        persist_answer: true,
        conversation_id: convId,
        prior_saved_answer_revision: r1Env.answer_revision,
        conversation_history: history,
      });
      expect(staleRes.status).toBe(409);
      const revCountAfterStale = Object.keys(
        getUnifiedCitationLedgerView(isolatedStore).published_answers
      ).length;
      expect(revCountAfterStale).toBe(revCountBeforeStale);

      // Cold Reopen of BOTH r1 (proving r1 stayed 100% unchanged!) and r2
      const r1Reopen = await callReopenApi(r1Env.answer_revision);
      expect(r1Reopen.status).toBe(200);
      expect(JSON.stringify(extractCitationTriples(r1Reopen.json.answer!))).toBe(r1SnapshotJson);
      expect(
        r1Reopen.json.grounded_answer?.amendment_guidance?.effective_facts
          ?.proposed_address_existing_registered_entities_count
      ).toBe(2);

      const r2Reopen = await callReopenApi(r2Env.answer_revision);
      expect(r2Reopen.status).toBe(200);
      expect(extractCitationTriples(r2Reopen.json.answer!)).toEqual(
        extractCitationTriples(r2Env)
      );
    }
  });

  it("4. Proves S2-10: repeat-import 0 duplicates (12 shared S1 canonical IDs reused) and REG24_B03_SLICE2_ENABLED=0 restores exact 14b0fab corpus fingerprints + Slice 1 F01 + Batch 1–2 VAT Save/Reopen", async () => {
    // 1) Stacked S1 + S2 overlay: 12 shared canonical IDs in manifest (11 active approved works in state + 1 mutually HELD B03-S1-042 / B03-S2-038 never admitted!), 0 duplicates on repeat apply
    const loadedClearedS2 = loadVerifiedB03Slice2DeltaPackage().pkg;
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    const s1OnlyState = isolatedStore.getState();
    const existingOwners = new Map(
      Object.values(s1OnlyState.works).map((w) => [w.work_id, w.owner_batch_id])
    );
    const validation = validateB03Slice2DeltaPackage(loadedClearedS2, existingOwners);
    expect(validation.valid).toBe(true);
    expect(validation.summary.b01_b02_collisions).toBe(0);
    expect(validation.summary.shared_b03_slice1_work_ids).toHaveLength(11);
    expect(s1OnlyState.works["prov.th.rc.stamp_schedule_moa_aoa_xref"]).toBeUndefined();

    const pass1 = buildB03Slice2StackedCanonicalOverlay(s1OnlyState, loadedClearedS2);
    expect(pass1.info.reused_shared_b03_work_ids).toHaveLength(11);
    expect(pass1.state.works["prov.th.rc.stamp_schedule_moa_aoa_xref"]).toBeUndefined();
    expect(pass1.info.duplicates_detected).toBe(0);

    const pass2 = buildB03Slice2StackedCanonicalOverlay(pass1.state, loadedClearedS2);
    expect(pass2.info.added_works).toBe(0);
    expect(pass2.info.added_passages).toBe(0);
    expect(pass2.info.added_assertions).toBe(0);
    expect(pass2.info.skipped_existing_passages).toBe(40);
    expect(pass2.info.duplicates_detected).toBe(0);
    expect(Object.keys(pass2.state.works).length).toBe(Object.keys(pass1.state.works).length);
    expect(Object.keys(pass2.state.passages).length).toBe(Object.keys(pass1.state.passages).length);
    expect(Object.keys(pass2.state.assertions).length).toBe(
      Object.keys(pass1.state.assertions).length
    );

    // Activate S2 via real env flag, persist an S2 answer, then set REG24_B03_SLICE2_ENABLED=0 -> exact 14b0fab S1 corpus FP restored!
    process.env.REG24_B03_SLICE2_ENABLED = "1";
    const s2Saved = await callQueryApi({
      question:
        "บริษัทย้ายสำนักงานแห่งใหญ่จากเขตวัฒนา กรุงเทพมหานคร ไปยังเขตปทุมวัน กรุงเทพมหานคร (ที่ตั้งใหม่มีนิติบุคคลจดทะเบียนอยู่แล้ว 2 แห่ง)",
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "head_office_move",
        as_of_date: "2026-12-01",
      },
      persist_answer: true,
      conversation_id: "conv.s2.10.before_flag_off",
    });
    expect(s2Saved.status).toBe(200);

    // Turn Slice 2 OFF (`REG24_B03_SLICE2_ENABLED=0`) while Slice 1 stays ON -> exact `de10f6e3...` 14b0fab baseline FP!
    process.env.REG24_B03_SLICE2_ENABLED = "0";
    const fpWithS1On = verifyPinnedReleaseCorpusIntegrity(isolatedStore, "rel.B01.rc8");
    expect(fpWithS1On.ok).toBe(true);
    expect(fpWithS1On.frozen_rc8_corpus_fingerprint_sha256).toBe(B03_SLICE2_BASE_RC8_CORPUS_FP);
    expect(fpWithS1On.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE2_CLEARED_S1_CORPUS_FP);

    // Representative Slice 1 F01 case with Slice 2 OFF
    const s1F01Res = await callQueryApi({
      question:
        "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน",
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
      persist_answer: true,
      conversation_id: "conv.s2.10.s1_f01_control",
    });
    expect(s1F01Res.status).toBe(200);
    expect(s1F01Res.json.answer.status).toBe("ANSWERED");
    expect(s1F01Res.json.answer.formation_guidance?.guardrail_verdict).toBe(
      "IN_SCOPE_STANDARD_FORMATION"
    );
    expect(s1F01Res.json.answer.amendment_guidance).toBeUndefined();
    const s1F01Reopen = await callReopenApi(s1F01Res.json.traceable_answer!.answer_revision);
    expect(s1F01Reopen.status).toBe(200);
    expect(extractCitationTriples(s1F01Reopen.json.answer!)).toEqual(
      extractCitationTriples(s1F01Res.json.traceable_answer!)
    );

    // Turn BOTH Slice 1 and Slice 2 OFF -> exact `d5004203...` B01+B02 corpus FP + VAT control!
    process.env.REG24_B03_SLICE1_ENABLED = "0";
    const fpBothOff = verifyPinnedReleaseCorpusIntegrity(isolatedStore, "rel.B01.rc8");
    expect(fpBothOff.ok).toBe(true);
    expect(fpBothOff.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE2_BASE_B02_OVERLAY_FP);

    const vatControlRes = await callQueryApi({
      question:
        "บริษัทจดทะเบียนภาษีมูลค่าเพิ่มขายสินค้าในประเทศไทย มูลค่า 1,000,000 บาท และส่งมอบสินค้าพร้อมออกใบกำกับภาษีเมื่อวันที่ 1 ตุลาคม 2569 ต้องเสียภาษีมูลค่าเพิ่มอัตราร้อยละเท่าใด ตามบทบัญญัติและพระราชกฤษฎีกาฉบับใด",
      applicable_date: "2026-10-01",
      answer_generation_mode: "baseline_deterministic",
      persist_answer: true,
      conversation_id: "conv.s2.10.b1_b2_vat_control",
    });
    expect(vatControlRes.status).toBe(200);
    expect(vatControlRes.json.answer.status).toBe("ANSWERED");
    expect(vatControlRes.json.answer.execution_provenance?.execution_mode).toBe(
      "rule_only_model_not_invoked"
    );
    expect(
      vatControlRes.json.answer.execution_provenance?.configuration?.tax_foundation_pilot_enabled
    ).toBe(false);
    expect(vatControlRes.json.traceable_answer!.rendered_answer_th).toMatch(/ร้อยละ 7/);
    const vatRefs = vatControlRes.json.traceable_answer!.claims[0].evidence_references;
    expect(vatRefs[0].doc_id).toBe("prov.th.rc.80");
    expect(vatRefs[0].version_id).toBe("ver.th.rc.80.v1");
    expect(vatRefs[1].doc_id).toBe("subreg.th.rc.royal_decree.807");
    expect(vatRefs[1].version_id).toBe("ver.th.rc.royal_decree.807.v3");
    for (const ev of vatControlRes.json.answer.evidence) {
      expect(ev.passage_id).not.toMatch(/^psg\.b03\./);
    }
    const vatReopen = await callReopenApi(vatControlRes.json.traceable_answer!.answer_revision);
    expect(vatReopen.status).toBe(200);
    expect(extractCitationTriples(vatReopen.json.answer!)).toEqual(
      extractCitationTriples(vatControlRes.json.traceable_answer!)
    );
  });

  it("5. Verifies both foreign-signatory edge cases via normal amendment path + Save -> Cold Reopen (unknown prior signatories -> yes/no controls; post-cutover outside-1-year OP0002-only reason)", async () => {
    process.env.REG24_B03_SLICE2_ENABLED = "1";

    // --- Edge Case 3A: Unknown prior signatories (previous_authorized_signatories_all_thai omitted / null) ---
    const r1UnknownPrompt =
      "บริษัทจดทะเบียนจัดตั้งเมื่อวันที่ 1 กันยายน 2569 ต่อมาวันที่ 1 ธันวาคม 2569 ต้องการแต่งตั้งกรรมการชาวต่างชาติเข้าใหม่ 1 คน และแก้ไขอำนาจกรรมการให้ร่วมลงนามผูกพันบริษัท (ยังไม่ได้ระบุว่ากรรมการผู้มีอำนาจลงนามเดิมเป็นคนไทยทั้งหมดหรือไม่) ต้องยื่นเอกสารอะไรบ้าง";

    // Control branch 1: unknown r1 -> yes r2
    const r1UnknownYes = await callQueryApi({
      question: r1UnknownPrompt,
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        as_of_date: "2026-12-01",
        amendment_facts: {
          amendment_type: "director_and_signing_authority_change",
          director_change_subtype: "add_new_director",
          has_incoming_director: true,
          incoming_director_nationality: "foreign",
          incoming_director_has_signing_power: true,
          signing_authority_changed: true,
          proposed_authorized_signatories_include_foreigner: true,
          company_incorporation_date_iso: "2026-09-01",
          application_filing_date_iso: "2026-12-01",
        },
      },
      persist_answer: true,
      conversation_id: "conv.s2.edge3a.yes_branch",
    });
    expect(r1UnknownYes.status).toBe(200);
    expect(r1UnknownYes.json.answer.status).toBe("NEEDS_CLARIFICATION");
    expect(r1UnknownYes.json.answer.amendment_guidance?.guardrail_verdict).toBe(
      "MISSING_REQUIRED_FACTS_CLARIFY_FIRST"
    );
    expect(r1UnknownYes.json.answer.amendment_guidance?.checklist).toEqual([]);
    expect(
      r1UnknownYes.json.answer.amendment_guidance?.dbd_procedural_guidance_and_forms.map(
        (x) => x.row_id
      )
    ).not.toContain("B03-S2-050");
    expect(r1UnknownYes.json.answer.clarification_questions[0]).toContain(
      "previous_authorized_signatories_all_thai"
    );

    const r1RevYes = r1UnknownYes.json.traceable_answer!.answer_revision;
    const r2Yes = await callQueryApi({
      question: "ใช่ เดิมกรรมการผู้มีอำนาจลงนามที่จดทะเบียนไว้ทั้งหมดเป็นคนไทย",
      applicable_date: "2026-12-01",
      prior_saved_answer_revision: r1RevYes,
      conversation_history: [
        { role: "user", content: r1UnknownPrompt },
        {
          role: "assistant",
          content: r1UnknownYes.json.answer.answer,
          saved_answer_revision: r1RevYes,
        },
      ],
      persist_answer: true,
      conversation_id: "conv.s2.edge3a.yes_branch",
    });
    expect(r2Yes.status).toBe(200);
    expect(r2Yes.json.answer.status).toBe("ANSWERED");
    expect(r2Yes.json.answer.amendment_guidance?.guardrail_verdict).toBe(
      "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_AND_CL5_TRIGGERED"
    );
    expect(
      r2Yes.json.answer.amendment_guidance?.dbd_procedural_guidance_and_forms.map((x) => x.row_id)
    ).toContain("B03-S2-050");
    expect(r2Yes.json.traceable_answer!.supersedes_answer_revision).toBe(r1RevYes);

    // Confirm saved r1 reopens unchanged and saved r2 reopens with exact parity
    const reopenR1AfterYes = await callReopenApi(r1RevYes);
    expect(reopenR1AfterYes.json.grounded_answer?.status).toBe("NEEDS_CLARIFICATION");
    expect(reopenR1AfterYes.json.grounded_answer?.amendment_guidance?.checklist).toEqual([]);
    const reopenR2Yes = await callReopenApi(r2Yes.json.traceable_answer!.answer_revision);
    expect(reopenR2Yes.json.answer?.rendered_answer_th).toBe(
      r2Yes.json.traceable_answer!.rendered_answer_th
    );
    expect(reopenR2Yes.json.grounded_answer?.amendment_guidance?.guardrail_verdict).toBe(
      "FOREIGN_SIGNATORY_ORDER_2_2569_CL4_AND_CL5_TRIGGERED"
    );

    // Control branch 2: unknown r1 -> no r2 (separate conversation)
    const r1UnknownNo = await callQueryApi({
      question: r1UnknownPrompt,
      applicable_date: "2026-12-01",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        as_of_date: "2026-12-01",
        amendment_facts: {
          amendment_type: "director_and_signing_authority_change",
          director_change_subtype: "add_new_director",
          has_incoming_director: true,
          incoming_director_nationality: "foreign",
          incoming_director_has_signing_power: true,
          signing_authority_changed: true,
          proposed_authorized_signatories_include_foreigner: true,
          company_incorporation_date_iso: "2026-09-01",
          application_filing_date_iso: "2026-12-01",
        },
      },
      persist_answer: true,
      conversation_id: "conv.s2.edge3a.no_branch",
    });
    const r1RevNo = r1UnknownNo.json.traceable_answer!.answer_revision;
    const r2No = await callQueryApi({
      question:
        "ไม่ใช่ เดิมบริษัทมีชาวต่างชาติเป็นกรรมการผู้มีอำนาจลงนามจดทะเบียนไว้อยู่ก่อนแล้ว",
      applicable_date: "2026-12-01",
      prior_saved_answer_revision: r1RevNo,
      conversation_history: [
        { role: "user", content: r1UnknownPrompt },
        {
          role: "assistant",
          content: r1UnknownNo.json.answer.answer,
          saved_answer_revision: r1RevNo,
        },
      ],
      persist_answer: true,
      conversation_id: "conv.s2.edge3a.no_branch",
    });
    expect(r2No.status).toBe(200);
    expect(r2No.json.answer.status).toBe("ANSWERED");
    expect(r2No.json.answer.amendment_guidance?.guardrail_verdict).toBe(
      "IN_SCOPE_ROUTINE_AMENDMENT"
    );
    expect(
      r2No.json.answer.amendment_guidance?.dbd_procedural_guidance_and_forms.map((x) => x.row_id)
    ).not.toContain("B03-S2-050");
    expect(
      r2No.json.answer.amendment_guidance?.triggered_conditional_requirements?.some(
        (t) => t.code === "PRE_EXISTING_FOREIGN_SIGNATORY_CL4_2_LITERAL_NON_TRIGGER"
      )
    ).toBe(true);
    const reopenR2No = await callReopenApi(r2No.json.traceable_answer!.answer_revision);
    expect(reopenR2No.json.answer?.rendered_answer_th).toBe(
      r2No.json.traceable_answer!.rendered_answer_th
    );

    // --- Edge Case 3B: Incorporation 2026-09-01, Filing 2027-09-02 (outside 1-year window -> OP0002 only with outside-1-year reason!) ---
    const edge3bRes = await callQueryApi({
      question:
        "บริษัทจดทะเบียนจัดตั้งเมื่อวันที่ 1 กันยายน 2569 เดิมกรรมการผู้มีอำนาจลงนามทั้งหมดเป็นคนไทย ต่อมายื่นคำขอแต่งตั้งกรรมการชาวต่างชาติเข้าใหม่และแก้ไขอำนาจกรรมการให้ร่วมลงนามเมื่อวันที่ 2 กันยายน 2570 ต้องยื่นแบบ OP0002 และ OP0003 หรือไม่ เพราะเหตุใด",
      applicable_date: "2027-09-02",
      amendment_context: {
        company_type: "thai_private_limited",
        requested_action: "director_or_signing_amendment",
        as_of_date: "2027-09-02",
        amendment_facts: {
          amendment_type: "director_and_signing_authority_change",
          director_change_subtype: "add_new_director",
          has_incoming_director: true,
          incoming_director_nationality: "foreign",
          incoming_director_has_signing_power: true,
          signing_authority_changed: true,
          previous_authorized_signatories_all_thai: true,
          proposed_authorized_signatories_include_foreigner: true,
          company_incorporation_date_iso: "2026-09-01",
          application_filing_date_iso: "2027-09-02",
          existing_registered_signatory_will_sign_application: true,
        },
      },
      persist_answer: true,
      conversation_id: "conv.s2.edge3b.outside_one_year",
    });
    expect(edge3bRes.status).toBe(200);
    const edge3bAns = edge3bRes.json.answer;
    const edge3bEnv = edge3bRes.json.traceable_answer!;
    const edge3bAg = edge3bAns.amendment_guidance!;
    expect(edge3bAg.guardrail_verdict).toBe("FOREIGN_SIGNATORY_ORDER_2_2569_CL4_ONLY");
    expect(
      edge3bAg.triggered_conditional_requirements?.some(
        (t) => t.code === "ORDER_2_2569_CL5_NOT_TRIGGERED_OUTSIDE_ONE_YEAR_WINDOW"
      )
    ).toBe(true);
    const item050 = edge3bAg.checklist.find((c) => c.row_id === "B03-S2-050")!;
    expect(item050.item_th).toMatch(/พ้นกำหนดระยะเวลา 1 ปี|เกินกำหนดระยะเวลา 1 ปี/);
    expect(item050.item_th).toContain("2027-09-01");
    expect(item050.item_th).not.toContain("จัดตั้งก่อนวันที่ 1 สิงหาคม 2569");
    expect(edge3bAns.answer).not.toContain("จัดตั้งก่อนวันที่ 1 สิงหาคม 2569");
    expect(edge3bEnv.rendered_answer_th).toMatch(/เกินกำหนดระยะเวลา 1 ปี/);
    expect(edge3bEnv.rendered_answer_th).not.toContain("จัดตั้งก่อนวันที่ 1 สิงหาคม 2569");

    const edge3bReopen = await callReopenApi(edge3bEnv.answer_revision);
    expect(edge3bReopen.status).toBe(200);
    expect(edge3bReopen.json.answer?.rendered_answer_th).toBe(edge3bEnv.rendered_answer_th);
    expect(edge3bReopen.json.grounded_answer?.amendment_guidance?.checklist).toEqual(
      edge3bAg.checklist
    );
  });
});
