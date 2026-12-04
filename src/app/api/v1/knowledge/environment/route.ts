import { NextResponse } from "next/server";
import { sha256Bytes } from "../../../../../core/knowledge/identity";
import {
  computeBatchTraceabilityInventoryCounts,
  hydratePostgresSourcesIntoStore,
  verifyPinnedReleaseCorpusIntegrity,
} from "../../../../../core/knowledge/claim-traceability-engine";
import { resolveActiveCitationDbTransport } from "../../../../../core/knowledge/citation-postgres-store";
import {
  resolveConfiguredProviderAndModel,
  resolveThinkingLevelForModel,
} from "../../../../../core/knowledge/grounded-llm-drafter";
import {
  knowledgeApiErrorResponse,
  resolveServerActor,
} from "../../../../../core/knowledge/http-auth";
import {
  inspectReleaseProjectionDiagnostics,
  isStrictSingleReleasePreviewMode,
  runTokenizerParityProbe,
} from "../../../../../core/knowledge/projections";
import { isDefaultGroundedLlmStagingEnabled } from "../../../../../core/knowledge/query";
import {
  B03_SLICE1_CLEARANCE_REF,
  B03_SLICE1_HELD_ROW_IDS,
  B03_SLICE1_OBSOLETE_GUARD_ROW_IDS,
  isB03Slice1RuntimeEnabled,
} from "../../../../../core/knowledge/b03-slice1-formation-delta";
import {
  B03_SLICE2_CLEARANCE_REF,
  B03_SLICE2_HELD_ROW_IDS,
  B03_SLICE2_LIVE_ACTIVATION_ENABLED,
  B03_SLICE2_OUT_OF_SCOPE_ROW_IDS,
  isB03Slice2RuntimeEnabled,
} from "../../../../../core/knowledge/b03-slice2-amendments-delta";
import { getDefaultKnowledgeStore } from "../../../../../core/knowledge/store";
import { inspectAuthenticatedReviewerReadOnly } from "../../../../../core/knowledge/trial-gate";

export async function GET(req: Request) {
  try {
    const actor = resolveServerActor(req);
    const store = getDefaultKnowledgeStore();
    // Hydrate PG overlay BEFORE computing release corpus counts & verifiable fingerprint so cold and warm
    // serverless containers execute identically and matter-scoped attachments stay strictly isolated!
    await hydratePostgresSourcesIntoStore(store, actor);
    const state = store.getState();
    const activeDeltaOverlay = store.getActiveDeltaOverlayInfo();
    const activeB03Overlay = store.getActiveB03Slice1OverlayInfo();
    const activeB03S2Overlay = store.getActiveB03Slice2OverlayInfo();
    const topology = store.getStorageTopology();

    // Honor explicit pinned release ID (`REG24_PINNED_RELEASE_ID` or `state.active_release_id`) — NO silent UAT fallback when pinned!
    const pinnedEnvRelease = (process.env.REG24_PINNED_RELEASE_ID || "").trim() || null;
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

    const activeReleaseId = pinnedEnvRelease || state.active_release_id || fallbackCandidateRel || "rel.B01.rc6";
    const relRec = state.releases[activeReleaseId];
    const corpusIntegrity = verifyPinnedReleaseCorpusIntegrity(store, activeReleaseId, {
      enforceFailClosed: isStrictSingleReleasePreviewMode(),
    });
    const counts = computeBatchTraceabilityInventoryCounts(store, "B01", activeReleaseId);
    const reqUrl = new URL(req.url);
    const includeTokenizerProbe = reqUrl.searchParams.get("probe_tokenizer") === "1";
    const projectionDiagnostics = inspectReleaseProjectionDiagnostics(store, activeReleaseId);
    const tokenizerParityProbe = includeTokenizerProbe
      ? runTokenizerParityProbe(store, activeReleaseId)
      : undefined;
    const dbActive = Boolean(resolveActiveCitationDbTransport());
    const dbIsolationMeta = (() => {
      const rawUrl = (
        process.env.DATABASE_URL ||
        process.env.POSTGRES_URL ||
        process.env.NEON_DATABASE_URL ||
        ""
      ).trim();
      if (!rawUrl) {
        return {
          configured: false,
          endpoint_host: null,
          database_name: null,
          endpoint_fingerprint_sha256: null,
        };
      }
      try {
        const parsed = new URL(rawUrl);
        const endpointHost = parsed.hostname.toLowerCase();
        const dbName = parsed.pathname.replace(/^\/+/, "") || "neondb";
        return {
          configured: true,
          endpoint_host: endpointHost,
          database_name: dbName,
          endpoint_fingerprint_sha256: sha256Bytes(`${endpointHost}/${dbName}`),
        };
      } catch {
        return {
          configured: true,
          endpoint_host: null,
          database_name: null,
          endpoint_fingerprint_sha256: null,
        };
      }
    })();
    const groundedEnabled = isDefaultGroundedLlmStagingEnabled();
    const authenticatedReviewer = await inspectAuthenticatedReviewerReadOnly(req);
    const llmConfig = resolveConfiguredProviderAndModel();
    const envThinking = (process.env.REG24_GROUNDED_LLM_THINKING_LEVEL || "").trim().toLowerCase();
    const thinkingResolved = resolveThinkingLevelForModel(
      llmConfig.requestedModel,
      envThinking === "minimal" || envThinking === "low" || envThinking === "medium" || envThinking === "high"
        ? envThinking
        : null
    );

    const responseHeaders: Record<string, string> = { "Cache-Control": "private, no-store" };
    const explicitHeaderInvite = req.headers.get("x-reg24-trial-invite")?.trim() || "";
    const isHttps = reqUrl.protocol === "https:" || process.env.VERCEL === "1";
    if (explicitHeaderInvite && authenticatedReviewer.verified) {
      responseHeaders["Set-Cookie"] =
        `reg24_trial_session=${encodeURIComponent(explicitHeaderInvite)}; Path=/api/v1/knowledge; HttpOnly; SameSite=Lax; Max-Age=43200${isHttps ? "; Secure" : ""}`;
    } else if (explicitHeaderInvite && !authenticatedReviewer.verified) {
      responseHeaders["Set-Cookie"] =
        `reg24_trial_session=; Path=/api/v1/knowledge; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
    }

    return NextResponse.json(
      {
        ok: true,
        authenticated_reviewer: authenticatedReviewer,
        environment: {
          vercel_env: process.env.VERCEL_ENV || "local_or_staging",
          environment_scope: process.env.REG24_TRIAL_ENV_SCOPE || "staging",
          git_branch:
            process.env.VERCEL_GIT_COMMIT_REF || "feat/b01-thai-legal-index-retrieval-rc10.3",
          git_commit_sha: process.env.VERCEL_GIT_COMMIT_SHA || relRec?.code_commit || "local",
          deployment_id: process.env.VERCEL_DEPLOYMENT_ID || null,
          deployment_url: process.env.VERCEL_URL || null,
          runtime_platform: process.platform,
          runtime_arch: process.arch,
          node_version: process.version,
          strict_single_release_preview: isStrictSingleReleasePreviewMode(),
          release_override_rejected_on_preview: isStrictSingleReleasePreviewMode(),
          silent_retrieval_fallback_disabled: isStrictSingleReleasePreviewMode(),
          preview_url_vs_release_clarification:
            "Vercel preview URL slugs/aliases (e.g. a custom alias or deployment subdomain created during RC3) are routing labels on Vercel and are not renamed when new commits or data manifests are pushed; the authoritative runtime corpus version is `data_version.release_id` + `data_version.manifest_hash`.",
          invite_only_trial_gate_enabled: process.env.REG24_TRIAL_INVITE_ONLY === "1",
          shared_neon_postgres_connected: dbActive,
          neon_project_id_configured: Boolean(process.env.NEON_PROJECT_ID),
          database_isolation: dbIsolationMeta,
          graph_runtime: (() => {
            const rawBackend = (process.env.REG24_GRAPH_RUNTIME_BACKEND || "").trim();
            const rawUri = (process.env.REG24_NEO4J_READONLY_URI || "").trim();
            const hostMatch = /:\/\/([^:/]+)/.exec(rawUri);
            const targetInstanceId = hostMatch ? hostMatch[1].split(".")[0] : null;
            const configuredBackend =
              rawBackend === "graph_off" ||
              rawBackend === "rc8_packaged_graph" ||
              rawBackend === "live_neo4j_aura"
                ? rawBackend
                : "rc8_packaged_graph";
            return {
              configured_backend: configuredBackend,
              graph_mode: activeDeltaOverlay
                ? configuredBackend === "rc8_packaged_graph"
                  ? activeDeltaOverlay.graph_mode
                  : `${configuredBackend}+${activeDeltaOverlay.delta_package_id}`
                : configuredBackend,
              live_graph_cutover_enabled: false,
              activated_proposed_relationships: [],
              silent_fallback_disabled: true,
              neo4j_readonly_configured: Boolean(
                rawUri &&
                  (process.env.REG24_NEO4J_READONLY_USERNAME || "").trim() &&
                  (process.env.REG24_NEO4J_READONLY_PASSWORD || "").trim()
              ),
              neo4j_target_instance_id: targetInstanceId,
              neo4j_database_name: (process.env.REG24_NEO4J_READONLY_DATABASE || "neo4j").trim(),
              neo4j_readonly_username:
                (process.env.REG24_NEO4J_READONLY_USERNAME || "").trim() || null,
            };
          })(),
          pinned_release_enforced: Boolean(pinnedEnvRelease || state.active_release_id),
        },
        data_version: {
          batch_id: "B01",
          release_id: activeReleaseId,
          release_state: relRec?.state || "READY_FOR_UAT",
          manifest_id: relRec?.manifest_id || null,
          manifest_hash: relRec?.manifest_hash || null,
          frozen_rc8_corpus_fingerprint_sha256:
            corpusIntegrity.frozen_rc8_corpus_fingerprint_sha256 ??
            corpusIntegrity.eligible_corpus_fingerprint_sha256,
          eligible_corpus_fingerprint_sha256: corpusIntegrity.eligible_corpus_fingerprint_sha256,
          documents_fingerprint_sha256: corpusIntegrity.documents_fingerprint_sha256,
          passages_fingerprint_sha256: corpusIntegrity.passages_fingerprint_sha256,
          corpus_fingerprint_verified: corpusIntegrity.ok,
          delta_overlay: activeDeltaOverlay
            ? {
                enabled: true,
                delta_package_id: activeDeltaOverlay.delta_package_id,
                delta_manifest_sha256: activeDeltaOverlay.delta_manifest_sha256,
                delta_package_sha256: activeDeltaOverlay.delta_package_sha256,
                base_release_id: activeDeltaOverlay.base_release_id,
                base_manifest_hash: activeDeltaOverlay.base_manifest_hash,
                graph_mode: activeDeltaOverlay.graph_mode,
                live_graph_cutover_enabled: activeDeltaOverlay.live_graph_cutover_enabled,
                approved_work_ids: activeDeltaOverlay.approved_work_ids,
                approved_version_ids: activeDeltaOverlay.approved_version_ids,
                excluded_work_ids: activeDeltaOverlay.excluded_work_ids,
                activated_graph_relationships: activeDeltaOverlay.activated_graph_relationships,
                delta_passage_count: activeDeltaOverlay.delta_passage_count,
                decision_ref: activeDeltaOverlay.decision_ref,
              }
            : {
                enabled: false,
                delta_package_id: null,
                delta_manifest_sha256: null,
              },
          b03_slice1_overlay: activeB03Overlay
            ? {
                enabled: true,
                env_flag: "REG24_B03_SLICE1_ENABLED",
                env_flag_active: isB03Slice1RuntimeEnabled(),
                delta_package_id: activeB03Overlay.delta_package_id,
                package_fingerprint_sha256: activeB03Overlay.package_fingerprint_sha256,
                clearance_ref: B03_SLICE1_CLEARANCE_REF,
                admitted_active_rows: activeB03Overlay.admitted_passage_ids.length,
                obsolete_guard_row_ids: [...B03_SLICE1_OBSOLETE_GUARD_ROW_IDS],
                blocked_held_row_ids: activeB03Overlay.blocked_held_row_ids,
                llm_calls_per_formation_query: 0,
                vector_enabled: false,
              }
            : {
                enabled: false,
                env_flag: "REG24_B03_SLICE1_ENABLED",
                env_flag_active: isB03Slice1RuntimeEnabled(),
                delta_package_id: null,
                clearance_ref: B03_SLICE1_CLEARANCE_REF,
                admitted_active_rows: 0,
                obsolete_guard_row_ids: [...B03_SLICE1_OBSOLETE_GUARD_ROW_IDS],
                blocked_held_row_ids: [...B03_SLICE1_HELD_ROW_IDS],
                llm_calls_per_formation_query: 0,
                vector_enabled: false,
              },
          b03_slice2_overlay: activeB03S2Overlay
            ? {
                enabled: true,
                env_flag: "REG24_B03_SLICE2_ENABLED",
                env_flag_active: isB03Slice2RuntimeEnabled(),
                live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
                delta_package_id: activeB03S2Overlay.delta_package_id,
                package_fingerprint_sha256: activeB03S2Overlay.package_fingerprint_sha256,
                clearance_ref: B03_SLICE2_CLEARANCE_REF,
                admitted_active_rows: activeB03S2Overlay.admitted_passage_ids.length,
                reused_shared_b03_work_ids: activeB03S2Overlay.reused_shared_b03_work_ids,
                blocked_held_row_ids: activeB03S2Overlay.blocked_held_row_ids,
                blocked_out_of_scope_row_ids: activeB03S2Overlay.blocked_out_of_scope_row_ids,
                llm_calls_per_amendment_query: 0,
                vector_enabled: false,
              }
            : {
                enabled: false,
                env_flag: "REG24_B03_SLICE2_ENABLED",
                env_flag_active: isB03Slice2RuntimeEnabled(),
                live_activation_enabled: B03_SLICE2_LIVE_ACTIVATION_ENABLED,
                delta_package_id: null,
                clearance_ref: B03_SLICE2_CLEARANCE_REF,
                admitted_active_rows: 0,
                reused_shared_b03_work_ids: [],
                blocked_held_row_ids: [...B03_SLICE2_HELD_ROW_IDS],
                blocked_out_of_scope_row_ids: [...B03_SLICE2_OUT_OF_SCOPE_ROW_IDS],
                llm_calls_per_amendment_query: 0,
                vector_enabled: false,
              },
          supersedes_release_id: relRec?.supersession_lineage?.supersedes_release_id || null,
          rollback_target_release_id: relRec?.rollback_target_release_id || null,
          store_topology_mode: topology.topology_mode,
          eligible_official_documents: counts.documents.eligible,
          eligible_evidence_passages: counts.passages.eligible,
          isolated_matter_attachments: {
            documents_in_runtime_overlay: corpusIntegrity.isolated_matter_attachment_documents,
            passages_in_runtime_overlay: corpusIntegrity.isolated_matter_attachment_passages,
            isolated_from_release_corpus: true,
            cross_matter_implicit_retrieval_blocked: true,
          },
          updated_at: relRec?.updated_at || null,
        },
        projections: projectionDiagnostics,
        ...(tokenizerParityProbe ? { tokenizer_parity_probe: tokenizerParityProbe } : {}),
        model_and_verifiers: {
          generation_mode: groundedEnabled ? "llm_grounded" : "baseline_deterministic",
          model_id: groundedEnabled
            ? `${llmConfig.provider}:${llmConfig.requestedModel}`
            : "reg24-deterministic-legal-graphrag-v2.0",
          thinking_level: groundedEnabled ? thinkingResolved.thinking_level : null,
          silent_fallback_disabled: groundedEnabled,
          model_policy_version: groundedEnabled
            ? "reg24-grounded-llm-legal-application-v1.1"
            : "reg24-grounded-legal-v2.0",
          claim_verifier_version: "reg24-claim-verifier-v2.1",
          calculation_verifier_version: "reg24-tax-calc-verifier-v1.0",
          ruleset_version: "th-official-traceability-2026.11.2",
        },
      },
      {
        status: 200,
        headers: responseHeaders,
      }
    );
  } catch (err) {
    return knowledgeApiErrorResponse(err);
  }
}
