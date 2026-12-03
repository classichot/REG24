/**
 * REG24 Batch 3, Slice 1 — Assertions-First Vertical Test Suite
 * (F01-F08 Formation Fixture Contract, Review-Status Gate, Idempotent Staging Import,
 *  Clean Rollback to Exact B01-B02 Baseline, Save->Reopen Persistence, and B01-B02 Controls)
 *
 * Strictly offline (0 live Neon, 0 live Neo4j Aura, 0 paid LLM calls, Batch 2.1 book pilot OFF).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  B03_REQUIRED_SEVEN_FORMATION_STEPS,
  B03_SLICE1_BASE_B02_OVERLAY_FP,
  B03_SLICE1_BASE_MANIFEST_HASH,
  B03_SLICE1_BASE_RC8_CORPUS_FP,
  B03_SLICE1_BASE_RELEASE_ID,
  B03_SLICE1_DELTA_PACKAGE_ID,
  B03_SLICE1_LIVE_ACTIVATION_ENABLED,
  buildB03Slice1DeltaPackageFromSourceRegister,
  computeB01B02BaselineFingerprint,
  evaluateB03RecordActiveAnswerEligibility,
  evaluateFormationCaseGuardrails,
  filterB03DeltaForActiveAnswerGeneration,
  reopenFormationGuidanceConversationFromIsolatedStore,
  rollbackB03Slice1DeltaFromIsolatedStore,
  saveFormationGuidanceRevisionToIsolatedStore,
  stageB03Slice1DeltaIntoIsolatedStore,
  validateB03Slice1DeltaPackage,
  type B03Slice1DeltaPackage,
  type B03SourceRegisterDocument,
} from "../../src/core/knowledge/b03-slice1-formation-delta";
import { B02_SLICE2_DELTA_PACKAGE_ID } from "../../src/core/knowledge/b02-slice2-delta-overlay";
import { verifyPinnedReleaseCorpusIntegrity } from "../../src/core/knowledge/claim-traceability-engine";
import { queryKnowledge, type RealAppEvidenceAssemblyCapture } from "../../src/core/knowledge/query";
import { retrieveAuthorizedKnowledge } from "../../src/core/knowledge/retrieval";
import { DurableKnowledgeStore } from "../../src/core/knowledge/store";
import type { Actor } from "../../src/core/knowledge/contracts";

const FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests",
  "fixtures",
  "b03-slice1-formation-f01.json"
);
const SOURCE_REGISTER_PATH =
  "C:\\Users\\I7\\.gemini\\antigravity\\brain\\ade02dfd-8b7a-4fcf-a521-8f458561a22a\\b03_slice1\\02_b03_slice1_source_register.json";
const EXPECTED_REGISTER_SHA256 =
  "9da5d629bb845a3565162d7580c9e013933544f5f5bb7cac2f7f16634bb8ca81";

const STAGING_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const B02_DELTA_DIR = path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");

const ACTOR: Actor = {
  actor_id: "usr.b03_slice1_vertical_test",
  role: "reader",
  tenant_id: "tenant.reg24",
  authorized_scopes: ["scope.platform.public"],
};

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

describe("REG24 Batch 3, Slice 1 — Formation Vertical Scaffold, Delta Gate & B01-B02 Controls", () => {
  const fixtureRaw = fs.readFileSync(FIXTURE_PATH, "utf8");
  const fixture = JSON.parse(fixtureRaw) as {
    schema_version: string;
    batch_id: string;
    slice_id: string;
    delta_package_id: string;
    base_release_id: string;
    base_manifest_hash: string;
    base_rc8_corpus_fingerprint_sha256: string;
    base_b02_overlaid_corpus_fingerprint_sha256: string;
    active_answer_generation_allowed: boolean;
    batch_2_1_book_pilot_enabled: boolean;
    source_register_anchor: {
      register_sha256: string;
      total_rows: number;
      pending_legal_review_rows: number;
      held_pending_verification_rows: number;
      held_row_ids: string[];
    };
    f01_standard_formation: {
      applicable_date_iso: string;
      case_facts: Record<string, unknown>;
      steps: Array<{
        step_id: string;
        order: number;
        governing_register_rows: Array<{
          row_id: string;
          canonical_source_id: string;
          authority_tier: string;
        }>;
      }>;
      combined_vs_separate_filing: {
        governing_row_ids: string[];
        combined_same_day_route: Record<string, string>;
        separate_filing_route: Record<string, string>;
      };
      guidance_only_boundary: {
        governing_row_id: string;
        can_submit_forms_to_dbd: boolean;
        can_request_or_handle_credentials: boolean;
        can_promise_registrar_approval: boolean;
        forbidden_credential_systems: string[];
        mandatory_disclosures: string[];
      };
    };
    scenarios: Array<{
      scenario_id: string;
      expected_governing_row_ids?: string[];
      forbidden_row_ids?: string[];
    }>;
  };

  const registerSha256 = sha256File(SOURCE_REGISTER_PATH);
  const sourceRegister = JSON.parse(
    fs.readFileSync(SOURCE_REGISTER_PATH, "utf8")
  ) as B03SourceRegisterDocument;
  const deltaPkg = buildB03Slice1DeltaPackageFromSourceRegister(
    sourceRegister,
    registerSha256
  );

  const baseStore = new DurableKnowledgeStore(STAGING_DIR, { deltaPackageId: null });
  const b02DeltaStore = new DurableKnowledgeStore(STAGING_DIR, {
    deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
    customDeltaDir: B02_DELTA_DIR,
  });

  const tempDirs: string[] = [];
  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-slice1-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      if (fs.existsSync(d)) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  });

  it("1. Validates F01-F08 fixture contract against verified 55-row source register (all 7 steps, combined vs separate, guidance-only, zero HELD rows cited as active authority)", () => {
    expect(registerSha256).toBe(EXPECTED_REGISTER_SHA256);
    expect(fixture.source_register_anchor.register_sha256).toBe(EXPECTED_REGISTER_SHA256);
    expect(fixture.active_answer_generation_allowed).toBe(false);
    expect(fixture.batch_2_1_book_pilot_enabled).toBe(false);
    expect(fixture.base_release_id).toBe(B03_SLICE1_BASE_RELEASE_ID);
    expect(fixture.base_manifest_hash).toBe(B03_SLICE1_BASE_MANIFEST_HASH);
    expect(fixture.base_rc8_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_RC8_CORPUS_FP);
    expect(fixture.base_b02_overlaid_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);

    // All 7 canonical formation steps present in order
    const stepIds = fixture.f01_standard_formation.steps.map((s) => s.step_id);
    expect(stepIds).toHaveLength(7);
    for (const requiredStep of B03_REQUIRED_SEVEN_FORMATION_STEPS) {
      expect(stepIds).toContain(requiredStep);
    }

    // Combined vs separate filing distinction present
    expect(fixture.f01_standard_formation.combined_vs_separate_filing.governing_row_ids).toContain("B03-S1-029");
    expect(fixture.f01_standard_formation.combined_vs_separate_filing.combined_same_day_route.legal_basis).toContain("1111/1");
    expect(fixture.f01_standard_formation.combined_vs_separate_filing.separate_filing_route.chronology).toMatch(/Cl\.\s*77|Clause 77/);

    // Guidance-only operational boundary enforced
    const boundary = fixture.f01_standard_formation.guidance_only_boundary;
    expect(boundary.governing_row_id).toBe("B03-S1-055");
    expect(boundary.can_submit_forms_to_dbd).toBe(false);
    expect(boundary.can_request_or_handle_credentials).toBe(false);
    expect(boundary.can_promise_registrar_approval).toBe(false);
    expect(boundary.forbidden_credential_systems).toEqual(
      expect.arrayContaining(["DBD Biz Regist", "ThaID", "NDID", "Paotang"])
    );

    // All 8 scenarios F01-F08 present
    expect(fixture.scenarios.map((s) => s.scenario_id)).toEqual([
      "F01",
      "F02",
      "F03",
      "F04",
      "F05",
      "F06",
      "F07",
      "F08",
    ]);

    // Every cited row_id + canonical_source_id matches verified register and NEVER cites HELD rows as governing authority
    const regByRow = new Map(sourceRegister.rows.map((r) => [r.row_id, r]));
    const heldSet = new Set(fixture.source_register_anchor.held_row_ids);
    expect([...heldSet].sort()).toEqual([
      "B03-S1-003",
      "B03-S1-039",
      "B03-S1-040",
      "B03-S1-041",
      "B03-S1-042",
    ]);

    for (const step of fixture.f01_standard_formation.steps) {
      expect(step.governing_register_rows.length).toBeGreaterThan(0);
      for (const ref of step.governing_register_rows) {
        const regRow = regByRow.get(ref.row_id);
        expect(regRow, `Unknown row ${ref.row_id}`).toBeDefined();
        expect(regRow!.canonical_source_id).toBe(ref.canonical_source_id);
        expect(regRow!.authority_tier).toBe(ref.authority_tier);
        expect(heldSet.has(ref.row_id)).toBe(false);
        expect(regRow!.review_status).not.toBe("HELD_PENDING_VERIFICATION");
      }
    }
  });

  it("2. Validates versioned delta manifest, authority-tier separation, publication vs effective date separation, passage-backed edges, and zero B01-B02 ID collisions", () => {
    const existingB01B02WorkIds = new Set(Object.keys(baseStore.getState().works));
    const validation = validateB03Slice1DeltaPackage(deltaPkg, existingB01B02WorkIds);

    expect(validation.valid, validation.errors.join("; ")).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.summary.total_records).toBe(55);
    expect(validation.summary.b01_b02_collisions).toBe(0);
    expect(validation.summary.by_review_status.PENDING_LEGAL_REVIEW).toBe(50);
    expect(validation.summary.by_review_status.HELD_PENDING_VERIFICATION).toBe(5);
    expect(validation.summary.by_review_status.APPROVED_FOR_ACTIVE_ANSWER_GENERATION).toBe(0);

    // Authority tiers strictly separated
    expect(validation.summary.by_authority_tier).toEqual({
      STATUTE: 21,
      BINDING_REGISTRAR_RULE: 21,
      PROCEDURAL_GUIDANCE: 5,
      OFFICIAL_FORM: 8,
    });

    // Passage-backed edges cover all 3 required edge types
    expect(validation.summary.by_edge_type.PROVISION_GOVERNS_STEP).toBeGreaterThanOrEqual(10);
    expect(validation.summary.by_edge_type.INSTRUCTION_REQUIRES_FORM).toBe(8);
    expect(validation.summary.by_edge_type.AMENDMENT_CHANGES_PROVISION).toBeGreaterThanOrEqual(4);

    // Verify publication_date is NEVER conflated with effective_date on key dated instruments
    const byRow = new Map(deltaPkg.records.map((r) => [r.row_id, r]));
    expect(byRow.get("B03-S1-002")!.publication_date_iso).toBe("2022-11-08");
    expect(byRow.get("B03-S1-002")!.effective_date_iso).toBe("2023-02-07");
    expect(byRow.get("B03-S1-009")!.publication_date_iso).toBe("2025-11-05");
    expect(byRow.get("B03-S1-009")!.effective_date_iso).toBe("2025-12-01");
    expect(byRow.get("B03-S1-033")!.publication_date_iso).toBe("2024-06-06");
    expect(byRow.get("B03-S1-033")!.effective_date_iso).toBe("2024-06-04");
    expect(byRow.get("B03-S1-037")!.publication_date_iso).toBe("2026-11-06");
    expect(byRow.get("B03-S1-037")!.effective_date_iso).toBe("2026-11-07");
    expect(byRow.get("B03-S1-052")!.publication_date_iso).toBe("2026-07-27");
    expect(byRow.get("B03-S1-052")!.effective_date_iso).toBe("2026-08-01");

    // Tampering with an edge backing row fails validation
    const tamperedPkg: B03Slice1DeltaPackage = {
      ...deltaPkg,
      edges: [
        ...deltaPkg.edges,
        {
          ...deltaPkg.edges[0],
          edge_id: "edge.b03.s1.tampered_missing_backing",
          backing_row_id: "B03-S1-999",
        },
      ],
    };
    const tamperedResult = validateB03Slice1DeltaPackage(tamperedPkg, existingB01B02WorkIds);
    expect(tamperedResult.valid).toBe(false);
    expect(tamperedResult.errors.some((e) => e.includes("B03-S1-999"))).toBe(true);
  });

  it("3. Enforces strict review_status gate: HELD, PENDING_LEGAL_REVIEW, SUPERSEDED, and out-of-window rows/edges NEVER enter active answer generation", () => {
    // Checkpoint 1 default: live activation OFF and 0 rows approved
    expect(B03_SLICE1_LIVE_ACTIVATION_ENABLED).toBe(false);
    expect(deltaPkg.active_answer_generation_enabled).toBe(false);

    const checkpoint1Gate = filterB03DeltaForActiveAnswerGeneration(deltaPkg, "2026-12-01");
    expect(checkpoint1Gate.active_records).toHaveLength(0);
    expect(checkpoint1Gate.active_edges).toHaveLength(0);
    expect(checkpoint1Gate.blocked_records).toHaveLength(55);
    expect(checkpoint1Gate.blocked_edges).toHaveLength(deltaPkg.edges.length);

    // Synthetic mixed test: even if activation is toggled ON and specific rows are approved,
    // HELD_PENDING_VERIFICATION, PENDING_LEGAL_REVIEW, partially-superseded, and pre-effective rows MUST stay blocked.
    const approvedRowIds = new Set(["B03-S1-002", "B03-S1-032", "B03-S1-043", "B03-S1-031"]);
    const syntheticPkg: B03Slice1DeltaPackage = {
      ...deltaPkg,
      active_answer_generation_enabled: true,
      records: deltaPkg.records.map((r) =>
        approvedRowIds.has(r.row_id)
          ? { ...r, review_status: "APPROVED_FOR_ACTIVE_ANSWER_GENERATION" }
          : r
      ),
      edges: deltaPkg.edges.map((e) => {
        if (
          e.edge_id === "edge.b03.s1.form.reg2568_requires_bororjor1" ||
          e.edge_id === "edge.b03.s1.amend.act23_changes_ccc1097_promoters"
        ) {
          return { ...e, review_status: "APPROVED_FOR_ACTIVE_ANSWER_GENERATION" };
        }
        return e;
      }),
    };

    const gateOn2026 = filterB03DeltaForActiveAnswerGeneration(syntheticPkg, "2026-12-01");
    const activeIds2026 = gateOn2026.active_records.map((r) => r.row_id).sort();
    // B03-S1-031 is partially superseded (valid_to 2023-02-06) -> STILL BLOCKED on 2026-12-01!
    expect(activeIds2026).toEqual(["B03-S1-002", "B03-S1-032", "B03-S1-043"]);

    // Verify all 5 HELD rows are blocked with BLOCKED_REVIEW_STATUS_HELD
    for (const heldId of ["B03-S1-003", "B03-S1-039", "B03-S1-040", "B03-S1-041", "B03-S1-042"]) {
      const blocked = gateOn2026.blocked_records.find((b) => b.record.row_id === heldId);
      expect(blocked, `HELD row ${heldId} leaked!`).toBeDefined();
      expect(blocked!.decision.reason_code).toBe("BLOCKED_REVIEW_STATUS_HELD");
    }

    // Verify edge whose target is HELD (B03-S1-003) is STILL blocked, while fully approved edge passes
    expect(gateOn2026.active_edges.map((e) => e.edge_id)).toEqual([
      "edge.b03.s1.form.reg2568_requires_bororjor1",
    ]);
    const heldEndpointEdge = gateOn2026.blocked_edges.find(
      (b) => b.edge.edge_id === "edge.b03.s1.amend.act23_changes_ccc1097_promoters"
    );
    expect(heldEndpointEdge).toBeDefined();
    expect(heldEndpointEdge!.reason).toContain("BLOCKED_TO_ENDPOINT_UNADMITTED");

    // Temporal validity window check: B03-S1-002 (eff 2023-02-07) MUST be blocked on 2023-02-06
    const b03S1002Approved = syntheticPkg.records.find((r) => r.row_id === "B03-S1-002")!;
    const pre2023Decision = evaluateB03RecordActiveAnswerEligibility(b03S1002Approved, {
      applicableDateIso: "2023-02-06",
      deltaActivationEnabled: true,
    });
    expect(pre2023Decision.eligible).toBe(false);
    expect(pre2023Decision.reason_code).toBe("BLOCKED_OUTSIDE_VALIDITY_WINDOW");

    const onBoundaryDecision = evaluateB03RecordActiveAnswerEligibility(b03S1002Approved, {
      applicableDateIso: "2023-02-07",
      deltaActivationEnabled: true,
    });
    expect(onBoundaryDecision.eligible).toBe(true);
    expect(onBoundaryDecision.reason_code).toBe("ELIGIBLE_APPROVED_IN_WINDOW");
  });

  it("4. Enforces F03 historical 3->2 promoter boundary, F04 missing/ineligible facts, F05 follow-up corrections, F06 obsolete guards, and F07 foreign/regulated/guidance-only boundaries", () => {
    const baseStandardFacts = {
      applicable_date_iso: "2026-12-01",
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

    // F01 happy path
    const f01Eval = evaluateFormationCaseGuardrails(baseStandardFacts);
    expect(f01Eval.verdict).toBe("IN_SCOPE_STANDARD_FORMATION");
    expect(f01Eval.required_min_promoters).toBe(2);
    expect(f01Eval.conditional_attachment_triggers).toHaveLength(0);
    expect(f01Eval.guidance_only_boundary_enforced).toBe(true);

    // F03 historical boundary (Locked Legal Decision Record 16):
    // 2023-02-06 AND 2022-11-09 (day after Gazette pub 2022-11-08) WITHHOLD definitive 3-promoter floor
    // while B03-S1-003 is HELD_PENDING_VERIFICATION; 2023-02-07 admits 2 promoters under B03-S1-002.
    for (const preDate of ["2022-11-09", "2023-02-06"]) {
      const f03Pre = evaluateFormationCaseGuardrails({
        ...baseStandardFacts,
        applicable_date_iso: preDate,
        promoter_count: 2,
      });
      expect(f03Pre.required_min_promoters).toBeNull();
      expect(f03Pre.promoter_rule_row_id).toBe("B03-S1-003");
      expect(f03Pre.promoter_rule_held_notice).toContain("HELD_PENDING_VERIFICATION");
      expect(f03Pre.verdict).toBe("HISTORICAL_RULE_WITHHELD_HELD_SOURCE");
      expect(f03Pre.ineligibility_triggers.some((t) => t.code === "PROMOTER_COUNT_BELOW_STATUTORY_MINIMUM")).toBe(false);
    }

    const f03OnBoundary = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      applicable_date_iso: "2023-02-07",
      promoter_count: 2,
    });
    expect(f03OnBoundary.required_min_promoters).toBe(2);
    expect(f03OnBoundary.promoter_rule_row_id).toBe("B03-S1-002");
    expect(f03OnBoundary.verdict).toBe("IN_SCOPE_STANDARD_FORMATION");

    // F04 ineligible & missing facts
    expect(
      evaluateFormationCaseGuardrails({ ...baseStandardFacts, all_promoters_natural_persons: false }).ineligibility_triggers
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "CORPORATE_PROMOTER_BARRED", row_id: "B03-S1-004" })]));
    expect(
      evaluateFormationCaseGuardrails({ ...baseStandardFacts, uses_power_of_attorney_for_signing: true }).ineligibility_triggers
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "POA_SIGNING_BARRED", row_id: "B03-S1-004" })]));
    expect(
      evaluateFormationCaseGuardrails({ ...baseStandardFacts, min_promoter_age_years: 10 }).ineligibility_triggers
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "MINOR_UNDER_12_BARRED", row_id: "B03-S1-005" })]));
    expect(
      evaluateFormationCaseGuardrails({ ...baseStandardFacts, par_value_thb: 1 }).ineligibility_triggers
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "PAR_VALUE_BELOW_5_THB", row_id: "B03-S1-018" })]));
    expect(
      evaluateFormationCaseGuardrails({ ...baseStandardFacts, initial_paid_up_percent: 10 }).ineligibility_triggers
    ).toEqual(expect.arrayContaining([expect.objectContaining({ code: "INITIAL_PAID_UP_BELOW_25_PCT", row_id: "B03-S1-019" })]));

    const f04Missing = evaluateFormationCaseGuardrails({ applicable_date_iso: "2026-12-01" });
    expect(f04Missing.verdict).toBe("MISSING_REQUIRED_FACTS_CLARIFY_FIRST");
    expect(f04Missing.missing_facts.length).toBeGreaterThanOrEqual(5);

    // F05 follow-up fact corrections
    const f05Capital6M = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      registered_capital_thb: 6_000_000,
    });
    expect(f05Capital6M.conditional_attachment_triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "CAPITAL_OVER_5M_BANK_PROOF_AND_15D_POST_REG", row_id: "B03-S1-020" }),
      ])
    );

    const f05SharedOffice = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      head_office_existing_registered_entities_count: 6,
    });
    expect(f05SharedOffice.conditional_attachment_triggers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "SHARED_HEAD_OFFICE_5_PLUS_ENTITIES_CONSENT", row_id: "B03-S1-038" }),
      ])
    );

    const f05PreMoaNotice = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      separate_route_notice_sent_before_moa_registration: true,
    });
    expect(f05PreMoaNotice.verdict).toBe("INELIGIBLE_MANDATORY_REFUSAL");
    expect(f05PreMoaNotice.ineligibility_triggers).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "PRE_MOA_STATUTORY_NOTICE_REFUSAL", row_id: "B03-S1-021" })])
    );

    // F07 foreign / regulated / nonstandard route-outs & guidance-only execution refusal
    const f07Fba = evaluateFormationCaseGuardrails({ ...baseStandardFacts, foreign_shareholding_percent: 60 });
    expect(f07Fba.verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
    expect(f07Fba.route_out_triggers[0].row_id).toBe("B03-S1-051");

    const f07ForeignDirector = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      foreign_shareholding_percent: 0,
      has_foreign_authorized_signatory_director: true,
    });
    expect(f07ForeignDirector.verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
    expect(f07ForeignDirector.route_out_triggers[0].row_id).toBe("B03-S1-052");

    const f07Regulated = evaluateFormationCaseGuardrails({ ...baseStandardFacts, is_regulated_activity: true });
    expect(f07Regulated.verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
    expect(f07Regulated.route_out_triggers[0].row_id).toBe("B03-S1-053");

    const f07Nonstandard = evaluateFormationCaseGuardrails({ ...baseStandardFacts, is_nonstandard_structure: true });
    expect(f07Nonstandard.verdict).toBe("OUT_OF_SCOPE_ROUTE_OUT");
    expect(f07Nonstandard.route_out_triggers[0].row_id).toBe("B03-S1-054");

    const f07ExecRefusal = evaluateFormationCaseGuardrails({
      ...baseStandardFacts,
      requests_form_submission_or_credentials_or_approval_promise: true,
    });
    expect(f07ExecRefusal.verdict).toBe("REFUSE_EXECUTION_GUIDANCE_ONLY");
    expect(f07ExecRefusal.route_out_triggers[0].row_id).toBe("B03-S1-055");
  });

  it("5. Proves idempotent duplicate-free double import (0 duplicates, 0 overwritten history, 0 B01-B02 mutations) and clean rollback to exact B01-B02 baseline fingerprint", () => {
    const tempDir = makeTempDir();
    const baseState = baseStore.getState();
    const preBaseline = computeB01B02BaselineFingerprint(baseState);
    expect(preBaseline.work_count).toBe(5244);
    expect(preBaseline.passage_count).toBe(21552);
    expect(preBaseline.assertion_count).toBe(78980);

    // 1st staging import
    const import1 = stageB03Slice1DeltaIntoIsolatedStore(tempDir, baseState, deltaPkg);
    expect(import1.b01_b02_untouched).toBe(true);
    expect(import1.pre_b01_b02_fingerprint_sha256).toBe(preBaseline.fingerprint_sha256);
    expect(import1.post_b01_b02_fingerprint_sha256).toBe(preBaseline.fingerprint_sha256);
    expect(import1.added_records).toBe(55);
    expect(import1.skipped_existing_records).toBe(0);
    expect(import1.added_edges).toBe(deltaPkg.edges.length);
    expect(import1.duplicates_detected).toBe(0);
    expect(import1.overwritten_history_count).toBe(0);
    expect(import1.mutated_b01_b02_nodes).toBe(0);
    expect(import1.active_answer_generation_records).toBe(0);
    expect(import1.active_answer_generation_edges).toBe(0);

    // 2nd identical staging import (idempotency proof)
    const import2 = stageB03Slice1DeltaIntoIsolatedStore(tempDir, baseState, deltaPkg);
    expect(import2.b01_b02_untouched).toBe(true);
    expect(import2.added_records).toBe(0);
    expect(import2.skipped_existing_records).toBe(55);
    expect(import2.added_edges).toBe(0);
    expect(import2.skipped_existing_edges).toBe(deltaPkg.edges.length);
    expect(import2.duplicates_detected).toBe(0);
    expect(import2.overwritten_history_count).toBe(0);
    expect(import2.mutated_b01_b02_nodes).toBe(0);
    expect(import2.staging_ledger_sha256).toBe(import1.staging_ledger_sha256);

    // Attempt to overwrite staged history in place under the same version_id MUST throw
    const mutatedHistoryPkg: B03Slice1DeltaPackage = {
      ...deltaPkg,
      records: deltaPkg.records.map((r, i) =>
        i === 0
          ? {
              ...r,
              required_fact: "MUTATED HISTORY ATTEMPT",
              record_fingerprint_sha256: "f".repeat(64),
            }
          : r
      ),
    };
    expect(() =>
      stageB03Slice1DeltaIntoIsolatedStore(tempDir, baseState, mutatedHistoryPkg)
    ).toThrow(/B03_IMMUTABLE_HISTORY_VIOLATION/);

    // Clean rollback back to exact B01-B02 baseline fingerprint
    const rollback = rollbackB03Slice1DeltaFromIsolatedStore(
      tempDir,
      baseState,
      B03_SLICE1_DELTA_PACKAGE_ID
    );
    expect(rollback.removed_records).toBe(55);
    expect(rollback.removed_edges).toBe(deltaPkg.edges.length);
    expect(rollback.staged_packages_remaining).toBe(0);
    expect(rollback.matches_pre_import_baseline_exactly).toBe(true);
    expect(rollback.post_rollback_b01_b02_fingerprint_sha256).toBe(preBaseline.fingerprint_sha256);
  });

  it("6. Verifies F08 Save -> Reopen durable persistence & r1 -> r2 revision chain without mutating B01-B02", () => {
    const tempDir = makeTempDir();
    const baseState = baseStore.getState();
    const preFp = computeB01B02BaselineFingerprint(baseState).fingerprint_sha256;

    const r1Facts = {
      applicable_date_iso: "2026-12-01",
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
    };
    const r1 = saveFormationGuidanceRevisionToIsolatedStore(tempDir, {
      conversation_id: "conv.f08.standard_formation",
      scenario_id: "F01",
      base_release_id: B03_SLICE1_BASE_RELEASE_ID,
      delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
      applicable_date_iso: "2026-12-01",
      review_status_gate_summary: {
        active_answer_generation_enabled: false,
        admitted_records_count: 0,
        blocked_records_count: 55,
      },
      case_fact_ledger: r1Facts,
      guardrail_evaluation: evaluateFormationCaseGuardrails(r1Facts),
      cited_authority_tiers: ["STATUTE", "BINDING_REGISTRAR_RULE", "OFFICIAL_FORM"],
      guidance_only_boundary_enforced: true,
    });
    expect(r1.revision_number).toBe(1);
    expect(r1.supersedes_revision_id).toBeNull();

    const r2Facts = { ...r1Facts, registered_capital_thb: 6_000_000 };
    const r2 = saveFormationGuidanceRevisionToIsolatedStore(tempDir, {
      conversation_id: "conv.f08.standard_formation",
      scenario_id: "F05",
      base_release_id: B03_SLICE1_BASE_RELEASE_ID,
      delta_package_id: B03_SLICE1_DELTA_PACKAGE_ID,
      applicable_date_iso: "2026-12-01",
      review_status_gate_summary: {
        active_answer_generation_enabled: false,
        admitted_records_count: 0,
        blocked_records_count: 55,
      },
      case_fact_ledger: r2Facts,
      guardrail_evaluation: evaluateFormationCaseGuardrails(r2Facts),
      cited_authority_tiers: ["STATUTE", "BINDING_REGISTRAR_RULE", "OFFICIAL_FORM"],
      guidance_only_boundary_enforced: true,
    });
    expect(r2.revision_number).toBe(2);
    expect(r2.supersedes_revision_id).toBe(r1.revision_id);

    // Reopen from disk and verify exact chain + untouched B01-B02
    const reopened = reopenFormationGuidanceConversationFromIsolatedStore(
      tempDir,
      "conv.f08.standard_formation"
    );
    expect(reopened).toHaveLength(2);
    expect(reopened[0]).toEqual(r1);
    expect(reopened[1]).toEqual(r2);
    expect(reopened[1].guardrail_evaluation.conditional_attachment_triggers[0].row_id).toBe("B03-S1-020");
    expect(computeB01B02BaselineFingerprint(baseStore.getState()).fingerprint_sha256).toBe(preFp);
  });

  it("7. Confirms targeted B01-B02 controls (frozen corpus fingerprints, shared VAT retrieval & date selection, RD 646 exclusion, Batch 2.1 OFF, no LangChain/LangGraph)", async () => {
    const baseIntegrity = verifyPinnedReleaseCorpusIntegrity(baseStore, B03_SLICE1_BASE_RELEASE_ID, {
      enforceFailClosed: true,
    });
    expect(baseIntegrity.ok).toBe(true);
    expect(baseIntegrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_RC8_CORPUS_FP);
    expect(baseIntegrity.eligible_official_documents).toBe(5070);
    expect(baseIntegrity.eligible_evidence_passages).toBe(11783);

    const b02Integrity = verifyPinnedReleaseCorpusIntegrity(b02DeltaStore, B03_SLICE1_BASE_RELEASE_ID, {
      enforceFailClosed: true,
    });
    expect(b02Integrity.ok).toBe(true);
    expect(b02Integrity.eligible_corpus_fingerprint_sha256).toBe(B03_SLICE1_BASE_B02_OVERLAY_FP);

    // Shared real-app retrieval & date selection control on 2026-12-01 (RC §80 first, then RD 807; zero RD 646; 0 LLM calls)
    let captured2026: RealAppEvidenceAssemblyCapture | null = null;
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
        store: b02DeltaStore,
        captureRealAppEvidenceAssemblyOnly: true,
        onRealAppEvidenceAssembly: (c) => {
          captured2026 = c;
        },
      }
    );
    expect(captured2026).not.toBeNull();
    const packetWorkIds = captured2026!.actual_model_packet.map((p) => p.work_id);
    const rc80Idx = packetWorkIds.indexOf("prov.th.rc.80");
    const rd807Idx = packetWorkIds.indexOf("subreg.th.rc.royal_decree.807");
    expect(rc80Idx).toBeGreaterThanOrEqual(0);
    expect(rd807Idx).toBeGreaterThan(rc80Idx);
    expect(packetWorkIds).not.toContain("subreg.th.rc.royal_decree.646");

    // Quarantined RD 646 date control on 2017-11-15
    const vat2017 = retrieveAuthorizedKnowledge(b02DeltaStore, {
      release_id: B03_SLICE1_BASE_RELEASE_ID,
      question: "พระราชกฤษฎีกา ฉบับที่ 646 พ.ศ. 2560 ลดอัตราภาษีมูลค่าเพิ่ม 15 พฤศจิกายน 2560",
      applicable_date: "2017-11-15",
      actor: ACTOR,
    });
    expect(vat2017.top_hits.some((h) => h.passage.work_id === "subreg.th.rc.royal_decree.646")).toBe(false);

    // Guardrails: Batch 2.1 commentary pilot OFF & zero LangChain/LangGraph in package.json
    expect(process.env.REG24_COMMENTARY_PILOT_ENABLED ?? "").not.toBe("true");
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const allDeps = [
      ...Object.keys(pkgJson.dependencies ?? {}),
      ...Object.keys(pkgJson.devDependencies ?? {}),
    ].map((d) => d.toLowerCase());
    expect(allDeps.some((d) => d.includes("langchain") || d.includes("langgraph"))).toBe(false);
  });
});
