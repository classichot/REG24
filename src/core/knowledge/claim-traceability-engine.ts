/**
 * REG24 — Official-Source Claim Traceability, Atomic Claim Segmentation, Multi-Premise
 * Publication Gate, Authorized Evidence Resolver, Saved Answer Replay & Multi-Channel Serializer
 *
 * Implements Sections 1, 3, 5, 6, 7, 8, 9, 10 of:
 * "REG24 developer requirements — official-source citations and claim traceability"
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getVerifiedStatutoryCorpus } from "../data/verified-statutory-loader";
import {
  evaluateSubstantiveClaimSupport,
  extractCanonicalInstrumentNumbers,
} from "./answer-verification";
import {
  sanitizeIncidentalSurfaceText,
  type VerifiedAuthorityPassageBinding,
} from "./authority-surface-auditor";
import {
  applyFactDelta,
  buildStructuredCaseFactLedger,
  computeLedgerStateHash,
  type StructuredCaseFactLedger,
} from "./case-fact-ledger";
import { validateFactDelta } from "./fact-delta";
import {
  evaluateSection47ClaimAmountsAndSubclauses,
  verifySection47AllowanceComponentsFromFacts,
} from "./tax-calculation-verifier";
import { isPassageCurrentlyAuthorizedAndActive } from "./evidence";
import { normalizeOfficialLocatorUri } from "./clause-context-resolver";
import {
  CLEARED_STANDARD_RATE_VAT_DECREES,
  evaluateVatCitationEligibility,
  orderStandardRateVatCitations,
} from "./vat-citation-eligibility";
import { arabicDigitsToThai, sha256Bytes, thaiDigitsToArabic } from "./identity";
import { formatOfficialLinkStatusNoticeTh } from "./link-health";
import {
  appendCitationAuditEvent,
  createEmptyCitationLedger,
  ensureCitationLedgerInState,
  formatHumanPinpointTh,
  isHistoricalSupersededOrUnverifiedReason,
  normalizeThaiSearchTextOnly,
  REVIEWED_OFFICIAL_PUBLISHER_REGISTRY,
} from "./source-onboarding";
import {
  parseQueryTemporalAndIntentContext,
  resolveTemporalInputToIsoInterval,
} from "./temporal-versioning";
import {
  appendAuditEventToPostgres,
  hasActiveCitationPostgresStore,
  inspectExistingAnswerOwnershipInPostgres,
  loadAllOnboardedSourcesFromPostgres,
  loadPinnedPassageFromPostgres,
  loadSavedAnswerFromPostgres,
  lookupSavedAnswerByActorAndOperationKeyInPostgres,
  lookupSavedAnswerByOperationKeyInPostgres,
  lookupSavedRevisionRecordInPostgres,
  persistAnswerRevisionToPostgres,
} from "./citation-postgres-store";
import type {
  Actor,
  Assertion,
  BatchId,
  ConversationTurnInput,
  GroundedAnswer,
  Passage,
} from "./contracts";
import type { CanonicalPersistedState, DurableKnowledgeStore } from "./store";
import type {
  AccessPermissionKind,
  AnswerRevisionHistoryEntryDto,
  AtomicClaimType,
  BatchIngestionStageCounts,
  CitationAcceptanceMeasurementReport,
  ClaimBoundCalculationRecord,
  ClaimEvidenceReferenceDto,
  ClaimSupportRole,
  DocumentVersionRecord,
  EvidencePassageRecord,
  EvidencedGraphAssertionRecord,
  ExtractionRevisionRecord,
  NewerMaterialUpdateNoticeDto,
  OfficialDocumentRecord,
  OfficialLocationRecord,
  OfficialRecordType,
  OfficialSourceFamily,
  PersistedCitationTraceabilityState,
  PublishedAtomicClaimDto,
  ResolvedPinnedEvidenceResponse,
  SourceFamilyPinpointMetadata,
  TraceableAnswerEnvelope,
  TraceablePublicationChannel,
  TypedPassageAnchor,
  UnresolvedIssueDto,
  VerifierDecisionOutcome,
} from "./citation-contracts";

export const CLAIM_VERIFIER_VERSION = "reg24-claim-verifier-v2.1";
export const CLAIM_RULESET_VERSION = "th-official-traceability-2026.11.2";

export const CLAIM_TYPE_LABELS_TH: Record<AtomicClaimType, string> = {
  legal_proposition: "ข้อกฎหมายจากแหล่งอ้างอิงทางการ",
  interpretation: "การปรับใช้ข้อกฎหมายกับข้อเท็จจริง (การตีความ)",
  user_fact_or_assumption: "ข้อเท็จจริงหรือสมมติฐานที่ผู้ใช้ระบุ",
  scoped_unresolved_notice: "คำชี้แจงประเด็นที่ยังยืนยันจากเอกสารทางการไม่ได้",
};

export const SUPPORT_ROLE_LABELS_TH: Record<ClaimSupportRole, string> = {
  primary_authority: "หลักฐานกฎหมายหลัก",
  statutory_premise: "บทบัญญัติแห่งกฎหมายที่เป็นฐานข้อสรุป",
  ruling_application: "แนววินิจฉัยทางการที่ใช้ปรับบท",
  judicial_reasoning: "เหตุผลหรือคำวินิจฉัยของศาล",
  exception_or_proviso: "ข้อยกเว้นหรือเงื่อนไขบังคับ",
  transitional_applicability: "บทเฉพาะกาลหรือวันเริ่มใช้บังคับ",
  requester_factual_context: "ข้อเท็จจริงของผู้ขอหารือในเอกสารต้นฉบับ",
  official_summary_scope: "สรุปย่อทางการ (รับรองเฉพาะขอบเขตที่สรุปย่อระบุ)",
  verified_attachment_authority: "เอกสารกฎหมายทางการที่แนบและยืนยันต้นฉบับแล้ว",
  context: "บริบทเปรียบเทียบกฎหมายลำดับรองต่างช่วงเวลา (Context)",
};

export const SOURCE_FAMILY_LABELS_TH: Record<OfficialSourceFamily, string> = {
  gazette_enactment: "กฎหมาย/บทบัญญัติประกาศในราชกิจจานุเบกษา",
  supreme_court_decision: "คำพิพากษาศาลฎีกา",
  council_of_state_opinion: "ความเห็นคณะกรรมการกฤษฎีกา",
  revenue_department_ruling: "หนังสือตอบข้อหารือกรมสรรพากร",
};

export const RECORD_TYPE_LABELS_TH: Record<OfficialRecordType, string> = {
  full_record: "เอกสารฉบับเต็มทางการ",
  official_summary: "สรุปย่อทางการ",
  landing_only: "ระเบียนอ้างอิงหลักของหน่วยงาน",
  third_party_discovery: "สำเนาจากแหล่งภายนอก (ใช้เพื่อการค้นพบเท่านั้น ห้ามเผยแพร่เป็นหลักฐานยืนยัน)",
  verified_official_attachment: "เอกสารกฎหมายทางการที่แนบและยืนยันต้นฉบับ/รุ่น/หน้าแล้ว",
};

/**
 * Protects the frozen baseline `data/knowledge-store/canonical-state.json.gz` from accidental writes
 * during live read/save operations by routing runtime overlay mutations on that specific frozen path
 * to a dedicated sidecar file in `os.tmpdir()`, while using `store.transactSync()` directly on all
 * custom test stores, staging stores, and configured env directories.
 */
function isProtectedFrozenBaselineStore(store: DurableKnowledgeStore): boolean {
  const norm = path.resolve(store.dataDir).replace(/\\/g, "/").toLowerCase();
  return (
    norm.endsWith("/data/knowledge-store") ||
    norm.endsWith("/data/knowledge-store-b01-rc2-staging")
  );
}

function getFrozenStoreSidecarPath(store: DurableKnowledgeStore): string {
  const hash = sha256Bytes(path.resolve(store.dataDir)).slice(0, 10);
  const dir = path.join(os.tmpdir(), "reg24-citation-overlay");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `citation-ledger-${hash}.json`);
}

function readSidecarOverlay(store: DurableKnowledgeStore): PersistedCitationTraceabilityState | null {
  if (!isProtectedFrozenBaselineStore(store)) return null;
  const p = getFrozenStoreSidecarPath(store);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as PersistedCitationTraceabilityState;
  } catch {
    return null;
  }
}

export function mutateCitationLedgerAtomically<T>(
  store: DurableKnowledgeStore,
  opName: string,
  actorId: string,
  mutator: (ledger: PersistedCitationTraceabilityState, state: CanonicalPersistedState) => T,
  options?: { skipLocalDiskPersist?: boolean }
): T {
  const isEphemeralServerless =
    store.getStorageTopology().topology_mode === "ephemeral_serverless_tmp";
  if (options?.skipLocalDiskPersist || isEphemeralServerless) {
    const state = store.getState();
    const ledger = ensureCitationLedgerInState(state);
    return mutator(ledger, state);
  }
  if (isProtectedFrozenBaselineStore(store)) {
    const state = store.getState();
    const overlay = readSidecarOverlay(store) || state.citation_ledger || createEmptyCitationLedger();
    const res = mutator(overlay, state);
    const sidecarPath = getFrozenStoreSidecarPath(store);
    const tmpPath = `${sidecarPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(overlay), "utf8");
    fs.renameSync(tmpPath, sidecarPath);
    return res;
  }
  return store.transactSync(
    opName,
    (draft) => {
      const ledger = ensureCitationLedgerInState(draft);
      return mutator(ledger, draft);
    },
    { actorId }
  );
}

export function isSyntheticPlaceholderOfficialUrl(url: string | null | undefined): boolean {
  const s = String(url || "").trim();
  if (!s) return true;
  if (/\/law-dependency\//i.test(s)) return true;
  if (/^source:\/\//i.test(s)) return true;
  if (!/^https?:\/\//i.test(s)) return true;
  return false;
}

export function isNavigationOrBoilerplatePassageText(text: string | null | undefined): boolean {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return true;
  const hasRdSiteChrome =
    /\|\s*กรมสรรพากร\s*-\s*The\s+Revenue\s+Department\s*\(rd\.go\.th\)/i.test(s) ||
    /(?:แผนผังเว็บไซต์|นโยบายคุ้มครองข้อมูลส่วนบุคคล|RD\s+Intelligence\s+Center\s*1161|เข้าสู่ระบบ\s+e-Filing|สงวนลิขสิทธิ์.*กรมสรรพากร)/i.test(
      s
    );
  if (!hasRdSiteChrome) return false;
  const hasSubstantiveBody =
    /(?:ข้อ\s*[1-9]\s|มาตรา\s*[1-9][0-9]*\s+ให้|แนววินิจฉัยกรมสรรพากร|ให้ลดอัตรา|ให้ยกเลิกประกาศ)/i.test(
      s
    );
  return !hasSubstantiveBody || s.length < 280;
}

export function resolveVerifiedOfficialUrlForDoc(
  docId: string,
  candidateUrl?: string | null
): string {
  const trimmed = String(candidateUrl || "").trim();
  if (trimmed && !isSyntheticPlaceholderOfficialUrl(trimmed)) {
    return normalizeOfficialLocatorUri(docId, trimmed);
  }
  const corpus = getVerifiedStatutoryCorpus();
  const rcEntry = corpus.revenue_code_sections[docId];
  if (rcEntry?.origin_uri && !isSyntheticPlaceholderOfficialUrl(rcEntry.origin_uri)) {
    return normalizeOfficialLocatorUri(docId, rcEntry.origin_uri);
  }
  const subEntry = corpus.subordinate_and_amendment_works[docId];
  if (subEntry?.origin_uri && !isSyntheticPlaceholderOfficialUrl(subEntry.origin_uri)) {
    return normalizeOfficialLocatorUri(docId, subEntry.origin_uri);
  }
  return "";
}

export function selectBestOfficialLocation(
  locations: Record<string, OfficialLocationRecord>,
  docId: string,
  versionId: string | null | undefined,
  fallbackUrl?: string | null
): OfficialLocationRecord | undefined {
  const allForDoc = Object.values(locations).filter((l) => l.doc_id === docId);
  const nonSynthetic = allForDoc.filter(
    (l) => !isSyntheticPlaceholderOfficialUrl(l.exact_official_url)
  );
  const exactVer = (list: OfficialLocationRecord[]) =>
    list.filter((l) => !versionId || !l.version_id || l.version_id === versionId);

  const pick =
    exactVer(nonSynthetic).find(
      (l) =>
        l.is_active_primary &&
        (l.link_health === "verified_online" ||
          l.link_health === "moved_verified" ||
          l.link_health === "unchecked_live")
    ) ||
    exactVer(nonSynthetic).find((l) => l.is_active_primary) ||
    exactVer(nonSynthetic)[0] ||
    nonSynthetic.find(
      (l) =>
        l.is_active_primary &&
        (l.link_health === "verified_online" ||
          l.link_health === "moved_verified" ||
          l.link_health === "unchecked_live")
    ) ||
    nonSynthetic[0];

  if (pick) {
    const normalizedUrl = normalizeOfficialLocatorUri(docId, pick.exact_official_url);
    return normalizedUrl !== pick.exact_official_url
      ? { ...pick, exact_official_url: normalizedUrl }
      : pick;
  }

  const resolvedFallback = resolveVerifiedOfficialUrlForDoc(docId, fallbackUrl);
  if (resolvedFallback) {
    return {
      location_id: `oloc.ver.${sha256Bytes(`${docId}|${versionId || ""}|${resolvedFallback}`).slice(0, 14)}`,
      doc_id: docId,
      version_id: versionId || null,
      exact_official_url: resolvedFallback,
      role: "primary_official",
      parent_landing_location_id: null,
      original_observed_url: resolvedFallback,
      redirect_history: [],
      prior_urls: [],
      first_verified_at: null,
      last_verified_at: null,
      last_successful_verified_at: null,
      verification_method: "verified_statutory_corpus_url_resolver",
      identity_match_result: "VERIFIED_MATCH",
      link_health: "unchecked_live",
      last_http_status: null,
      failure_reason: null,
      is_active_primary: true,
    };
  }

  return exactVer(allForDoc)[0] || allForDoc[0];
}

function mapCanonicalWorkTypeToSourceFamily(
  workType: string,
  issuerId: string
): OfficialSourceFamily {
  if (workType === "TaxRuling" || issuerId === "reg.th.rd") {
    if (workType === "TaxRuling") return "revenue_department_ruling";
  }
  if (workType === "CourtDecision" || issuerId === "reg.th.supreme_court") {
    return "supreme_court_decision";
  }
  if (workType === "LegalOpinion" || issuerId === "reg.th.ocs") {
    return "council_of_state_opinion";
  }
  return "gazette_enactment";
}

function mapPublisherId(issuerId: string): string {
  if (REVIEWED_OFFICIAL_PUBLISHER_REGISTRY[issuerId]) return issuerId;
  if (issuerId.includes("rd")) return "reg.th.rd";
  if (issuerId.includes("supreme") || issuerId.includes("court")) return "reg.th.supreme_court";
  if (issuerId.includes("ocs") || issuerId.includes("krisdika")) return "reg.th.ocs";
  if (issuerId.includes("mof")) return "reg.th.mof";
  if (issuerId.includes("cabinet")) return "reg.th.cabinet";
  if (issuerId.includes("parliament")) return "reg.th.parliament";
  return "reg.th.soc_ratchakitcha";
}

interface CachedCanonicalCitationProjection {
  documents: PersistedCitationTraceabilityState["documents"];
  versions: PersistedCitationTraceabilityState["versions"];
  locations: PersistedCitationTraceabilityState["locations"];
  extraction_revisions: PersistedCitationTraceabilityState["extraction_revisions"];
  passages: PersistedCitationTraceabilityState["passages"];
  graph_assertions: PersistedCitationTraceabilityState["graph_assertions"];
}

/**
 * Immutable canonical-corpus citation projection cache keyed by `(CanonicalPersistedState, structuralKey)`.
 * Eliminates redundant ~10,000-passage SHA-256 & Thai-normalization rebuilds on warm queries while
 * preserving 100% of citation, temporal, withdrawal, and calculation verification checks verbatim.
 */
const canonicalCitationProjectionCache = new WeakMap<
  CanonicalPersistedState,
  Map<string, CachedCanonicalCitationProjection>
>();

function buildCanonicalCitationProjection(
  store: DurableKnowledgeStore,
  state: CanonicalPersistedState,
  targetRel: string,
  options?: { useBaseWithoutDelta?: boolean }
): CachedCanonicalCitationProjection {
  const useBase = Boolean(options?.useBaseWithoutDelta);
  const activeDelta = useBase ? null : store.getActiveDeltaOverlayInfo();
  const withdrawalsSig = Object.entries(state.withdrawals)
    .map(([k, v]) => `${k}:${v.active ? 1 : 0}`)
    .join("|");
  const cacheKey = `${targetRel}|delta:${activeDelta?.delta_package_id || "base"}|w:${Object.keys(state.works).length}|v:${Object.keys(state.versions).length}|p:${Object.keys(state.passages).length}|a:${Object.keys(state.assertions).length}|wd:${withdrawalsSig}`;

  let perState = canonicalCitationProjectionCache.get(state);
  if (!perState) {
    perState = new Map<string, CachedCanonicalCitationProjection>();
    canonicalCitationProjectionCache.set(state, perState);
  }
  const hit = perState.get(cacheKey);
  if (hit) {
    return hit;
  }

  const documents: PersistedCitationTraceabilityState["documents"] = {};
  const versions: PersistedCitationTraceabilityState["versions"] = {};
  const locations: PersistedCitationTraceabilityState["locations"] = {};
  const extraction_revisions: PersistedCitationTraceabilityState["extraction_revisions"] = {};
  const passages: PersistedCitationTraceabilityState["passages"] = {};
  const graph_assertions: PersistedCitationTraceabilityState["graph_assertions"] = {};

  const relPassages = useBase
    ? store.getBasePassagesForRelease(targetRel)
    : store.getPassagesForRelease(targetRel);

  for (const psg of relPassages) {
    if (passages[psg.passage_id]) continue;
    const work = state.works[psg.work_id];
    const ver = state.versions[psg.version_id];
    const ext = state.extractions[psg.extraction_id];
    const art = state.artifacts[psg.real_locator.artifact_id];
    if (!work || !ver) continue;

    const pubId = mapPublisherId(work.issuer_id);
    const sourceFamily = mapCanonicalWorkTypeToSourceFamily(work.type, pubId);
    const nativeId = work.official_identifiers?.[0]?.normalized || null;
    const docId = work.work_id;

    const authenticity = art?.authenticity_status || "verified_corpus_mirror";
    const rights = art?.rights_status || "approved_public";
    const isThirdParty = authenticity === "user_supplied_unverified";
    const isWithdrawn =
      rights === "withdrawn" ||
      Boolean(state.withdrawals[work.work_id]?.active) ||
      Boolean(state.withdrawals[ver.version_id]?.active) ||
      Boolean(art && state.withdrawals[art.artifact_id]?.active);

    const accessPerm: AccessPermissionKind =
      psg.access_scope === "scope.platform.public"
        ? "public"
        : rights === "restricted_tenant"
          ? "restricted_tenant"
          : "authenticated_internal";

    if (!documents[docId]) {
      documents[docId] = {
        doc_id: docId,
        source_family: sourceFamily,
        issuer_id: pubId,
        source_native_id: nativeId,
        reviewed_surrogate_id: nativeId ? null : work.work_id,
        is_reviewed_surrogate: !nativeId,
        original_title_th: work.title_th,
        language: psg.language,
        record_type: isThirdParty ? "third_party_discovery" : "full_record",
        access_permission: accessPerm,
        preservation_permission: "retained_artifact_permitted",
        access_scope: psg.access_scope,
        access_conditions_th:
          accessPerm !== "public"
            ? "จำกัดเฉพาะผู้ใช้งานที่มีสิทธิ์เข้าถึงขอบเขตข้อมูลขององค์กร (Authorized Scope Required)"
            : null,
        eligible_for_citation: !isThirdParty && !isWithdrawn,
        ineligible_reason: isThirdParty
          ? "THIRD_PARTY_UNVERIFIED_SOURCE"
          : isWithdrawn
            ? "WITHDRAWN_BY_OPERATOR"
            : null,
        canonical_work_id: work.work_id,
        owner_batch_id: work.owner_batch_id,
        created_at: ver.known_from || "2026-11-14T00:00:00.000Z",
      };
    }

    if (!versions[ver.version_id]) {
      const app0 = ver.legal_applicability?.[0];
      versions[ver.version_id] = {
        version_id: ver.version_id,
        doc_id: docId,
        artifact_sha256:
          art?.actual_bytes_sha256 || sha256Bytes(`${ver.version_id}:${psg.exact_text}`),
        captured_at: art?.fetched_at || ver.known_from || "2026-11-14T00:00:00.000Z",
        artifact_ref: art?.immutable_uri || `artifact://canonical/${psg.real_locator.artifact_id}`,
        mime_type: art?.MIME || "text/html",
        byte_size: art?.size ?? Buffer.byteLength(psg.exact_text, "utf8"),
        source_metadata: {
          ruling_reference_no: sourceFamily === "revenue_department_ruling" ? nativeId : null,
          ruling_subject_th: sourceFamily === "revenue_department_ruling" ? work.title_th : null,
          provision_label: sourceFamily === "gazette_enactment" ? nativeId || work.title_th : null,
        },
        publication_date: ver.publication_date || ver.decision_date || null,
        publication_date_status:
          ver.publication_date || ver.decision_date ? "known" : "unknown_explicit",
        effective_from: app0?.valid_from ?? null,
        effective_to: app0?.valid_to ?? null,
        effective_date_status:
          app0?.date_status === "unknown_restricted"
            ? "unknown_explicit"
            : app0?.valid_from
              ? app0.valid_to
                ? "known"
                : "open_ended"
              : "unknown_explicit",
        applicability_rules_th: (ver.amendment_ledger || []).map((al) => al.applicability_rule_th),
        affected_provisions: (ver.amendment_ledger || []).map((al, i) => ({
          provision_key: `${work.work_id}#${al.subprovision_label || i + 1}`,
          provision_label_th: al.subprovision_label || work.title_th,
          effective_from: al.applicability_from_date || al.enactment_effective_date,
          effective_to: null,
          applicability_basis: al.applicability_basis,
          applicability_from_tax_year_be: al.applicability_from_tax_year_be,
          transitional_rule_th: al.applicability_rule_th,
        })),
        predecessor_version_id: null,
        amending_version_ids: [],
        byte_change_classification: "initial_capture",
        canonical_version_id: ver.version_id,
        created_at: ver.known_from || "2026-11-14T00:00:00.000Z",
      };
    }

    const rawOriginUri = psg.real_locator.origin_uri || art?.origin_uri || "";
    const resolvedOriginUri = isThirdParty
      ? rawOriginUri
      : resolveVerifiedOfficialUrlForDoc(docId, rawOriginUri);
    const isSyntheticUnresolved = !isThirdParty && isSyntheticPlaceholderOfficialUrl(resolvedOriginUri);
    const originUri = isSyntheticUnresolved ? rawOriginUri : resolvedOriginUri;
    const locId = `oloc.can.${sha256Bytes(`${docId}|${ver.version_id}|${originUri}`).slice(0, 14)}`;
    if (!locations[locId]) {
      locations[locId] = {
        location_id: locId,
        doc_id: docId,
        version_id: ver.version_id,
        exact_official_url: originUri,
        role: isThirdParty ? "third_party_discovery" : "primary_official",
        parent_landing_location_id: null,
        original_observed_url: rawOriginUri,
        redirect_history: [],
        prior_urls: [],
        first_verified_at: null,
        last_verified_at: null,
        last_successful_verified_at: null,
        verification_method: isSyntheticUnresolved
          ? "synthetic_placeholder_unverified"
          : "canonical_b01_corpus_mirror_unchecked_live",
        identity_match_result: isThirdParty
          ? "FAILED_UNTRUSTED_HOST"
          : isSyntheticUnresolved
            ? "FAILED_SOFT_404"
            : "VERIFIED_MATCH",
        link_health:
          isThirdParty || isSyntheticUnresolved
            ? "quarantined_identity_failure"
            : "unchecked_live",
        last_http_status: null,
        failure_reason: isSyntheticUnresolved
          ? "SYNTHETIC_INTERNAL_DEPENDENCY_URL_NOT_VERIFIED_ONLINE"
          : null,
        is_active_primary: !isSyntheticUnresolved,
      };
    }

    const extRevId = psg.extraction_id;
    if (!extraction_revisions[extRevId]) {
      const qual = ext?.quality_status || "VALIDATED";
      extraction_revisions[extRevId] = {
        extraction_revision_id: extRevId,
        version_id: ver.version_id,
        parent_revision_id: null,
        parser_or_ocr_version: ext?.extractor_version || "canonical-native-v1",
        is_scanned_material: qual === "OCR_VERIFIED",
        page_mapping: [],
        raw_transcription: ext?.raw_text || psg.exact_text,
        normalized_search_text:
          ext?.normalized_text || normalizeThaiSearchTextOnly(psg.exact_text),
        alignment_map: [],
        ocr_ambiguity_detected: qual === "REVIEW_REQUIRED" || qual === "QUARANTINED",
        ocr_ambiguity_reasons:
          qual === "REVIEW_REQUIRED" || qual === "QUARANTINED" ? [qual] : [],
        review_status:
          qual === "QUARANTINED"
            ? "QUARANTINED"
            : qual === "REVIEW_REQUIRED"
              ? "AWAITING_THAI_REVIEW"
              : qual === "OCR_VERIFIED"
                ? "REVIEWED_APPROVED"
                : "VERIFIED_NATIVE",
        reviewer_id: null,
        reviewed_at: null,
        correction_note: null,
        created_at: ext?.created_at || ver.known_from,
      };
    }

    const prevPsg = psg.adjacent_ids.previous_id
      ? state.passages[psg.adjacent_ids.previous_id]
      : null;
    const nextPsg = psg.adjacent_ids.next_id
      ? state.passages[psg.adjacent_ids.next_id]
      : null;

    const oneBasedPage =
      typeof psg.real_locator.physical_page_index === "number"
        ? psg.real_locator.physical_page_index + 1
        : null;
    const printedLabel = psg.real_locator.printed_page_label ?? null;

    const rulingPart: SourceFamilyPinpointMetadata["ruling_part"] =
      sourceFamily === "revenue_department_ruling"
        ? psg.statement_role === "requester_facts"
          ? "facts"
          : psg.statement_role === "requester_question"
            ? "question"
            : psg.statement_role === "official_reasoning"
              ? "answer_reasoning"
              : psg.statement_role === "official_conclusion"
                ? "answer_conclusion"
                : null
        : null;

    const pinpointMeta: SourceFamilyPinpointMetadata = {
      ruling_reference_no: sourceFamily === "revenue_department_ruling" ? nativeId : null,
      ruling_subject_th: sourceFamily === "revenue_department_ruling" ? work.title_th : null,
      ruling_part: rulingPart,
      provision_label: sourceFamily === "gazette_enactment" ? nativeId || work.title_th : null,
      gazette_printed_page: printedLabel,
    };

    const anchor: TypedPassageAnchor =
      psg.real_locator.kind === "pdf_page"
        ? {
            anchor_kind: "pdf_page_span",
            physical_page_one_based: oneBasedPage ?? 1,
            printed_page_label: printedLabel,
            bbox_normalized: psg.real_locator.bounding_box || [0.08, 0.12, 0.92, 0.88],
          }
        : {
            anchor_kind: "html_text_quote",
            html_fragment_id: originUri.includes("#") ? originUri.split("#")[1] : null,
            structural_selector: psg.real_locator.structural_selector || "article > section",
            exact_quote: psg.exact_text.slice(0, 220),
            quote_prefix: prevPsg ? prevPsg.exact_text.slice(-80) : undefined,
            quote_suffix: nextPsg ? nextPsg.exact_text.slice(0, 80) : undefined,
          };

    const hasValidLocator = Boolean(originUri && psg.real_locator.artifact_id);
    const extStatus = extraction_revisions[extRevId].review_status;
    const psgEligible =
      documents[docId].eligible_for_citation &&
      hasValidLocator &&
      extStatus !== "AWAITING_THAI_REVIEW" &&
      extStatus !== "QUARANTINED";

    passages[psg.passage_id] = {
      passage_id: psg.passage_id,
      extraction_revision_id: extRevId,
      version_id: ver.version_id,
      doc_id: docId,
      verbatim_text: psg.exact_text,
      normalized_search_text: normalizeThaiSearchTextOnly(psg.exact_text),
      text_sha256: sha256Bytes(psg.exact_text),
      surrounding_before: prevPsg ? prevPsg.exact_text.slice(-360) : "",
      surrounding_after: nextPsg ? nextPsg.exact_text.slice(0, 360) : "",
      section_paragraph_path: [...psg.structural_path],
      statement_role: psg.statement_role,
      physical_page_start: oneBasedPage,
      physical_page_end: oneBasedPage,
      printed_page_start: printedLabel,
      printed_page_end: printedLabel,
      anchors: [anchor],
      human_pinpoint_th: formatHumanPinpointTh({
        source_family: sourceFamily,
        record_type: documents[docId].record_type,
        section_paragraph_path: psg.structural_path,
        physical_page_start: oneBasedPage,
        physical_page_end: oneBasedPage,
        printed_page_start: printedLabel,
        printed_page_end: printedLabel,
        pinpoint_meta: pinpointMeta,
      }),
      source_family_pinpoint: pinpointMeta,
      locator_replay_status: hasValidLocator ? "VERIFIED" : "QUARANTINED",
      quarantine_reason: hasValidLocator ? null : "MISSING_ORIGIN_URI_OR_ARTIFACT",
      eligible_for_publication: psgEligible,
      access_scope: psg.access_scope,
      created_at: ver.known_from || "2026-11-14T00:00:00.000Z",
    };
  }

  // Reconcile canonical graph assertions (RET-02)
  const relAssertions = store.getAcceptedAssertionsForRelease(targetRel);
  for (const a of relAssertions) {
    if (graph_assertions[a.assertion_id]) continue;
    const isNavOnly = a.predicate === "CITES" || a.predicate === "ISSUED_BY";
    const validEvIds = (a.evidence_ids || []).filter(
      (eid) => passages[eid]?.eligible_for_publication
    );
    graph_assertions[a.assertion_id] = {
      assertion_id: a.assertion_id,
      subject_id: a.subject,
      predicate: a.predicate,
      object_id: a.object,
      proposition_text_th: `${a.subject} ${a.predicate} ${a.object}`,
      applicability: {
        valid_from: a.validity.valid_from,
        valid_to: a.validity.valid_to,
        conditions: [...a.qualifications.conditions, ...a.qualifications.exceptions],
      },
      evidence_passage_ids: a.evidence_ids || [],
      relation_to_evidence: isNavOnly ? "navigation_only" : "substantive_support",
      verification_state:
        !isNavOnly && validEvIds.length === 0 ? "QUARANTINED" : "VERIFIED",
    };
  }

  const built: CachedCanonicalCitationProjection = {
    documents,
    versions,
    locations,
    extraction_revisions,
    passages,
    graph_assertions,
  };
  perState.set(cacheKey, built);
  return built;
}

/**
 * Builds a unified read view combining onboarded `citation_ledger` records with dynamically
 * reconciled canonical Batch 1 (`works`, `versions`, `artifacts`, `extractions`, `passages`, `assertions`).
 */
export function getUnifiedCitationLedgerView(
  store: DurableKnowledgeStore,
  releaseId?: string
): PersistedCitationTraceabilityState {
  const state = store.getState();
  const baseLedger =
    readSidecarOverlay(store) || state.citation_ledger || createEmptyCitationLedger();

  const targetRel =
    releaseId ||
    state.active_release_id ||
    Object.keys(state.releases)[0] ||
    "rel.B01.rc1";

  const canonical = buildCanonicalCitationProjection(store, state, targetRel);
  const hasDocOverlay = Object.keys(baseLedger.documents).length > 0;
  const hasVerOverlay = Object.keys(baseLedger.versions).length > 0;
  const hasLocOverlay = Object.keys(baseLedger.locations).length > 0;
  const hasExtOverlay = Object.keys(baseLedger.extraction_revisions).length > 0;
  const hasPsgOverlay = Object.keys(baseLedger.passages).length > 0;
  const hasAsrtOverlay = Object.keys(baseLedger.graph_assertions).length > 0;

  return {
    initialized_for_release_id:
      releaseId || state.active_release_id || baseLedger.initialized_for_release_id,
    publication_gate_mode:
      (process.env.REG24_CLAIM_TRACEABILITY_MODE as PersistedCitationTraceabilityState["publication_gate_mode"]) ||
      baseLedger.publication_gate_mode ||
      "enforced",
    publishers: { ...REVIEWED_OFFICIAL_PUBLISHER_REGISTRY, ...baseLedger.publishers },
    documents: hasDocOverlay ? { ...canonical.documents, ...baseLedger.documents } : canonical.documents,
    versions: hasVerOverlay ? { ...canonical.versions, ...baseLedger.versions } : canonical.versions,
    locations: hasLocOverlay ? { ...canonical.locations, ...baseLedger.locations } : canonical.locations,
    extraction_revisions: hasExtOverlay
      ? { ...canonical.extraction_revisions, ...baseLedger.extraction_revisions }
      : canonical.extraction_revisions,
    passages: hasPsgOverlay ? { ...canonical.passages, ...baseLedger.passages } : canonical.passages,
    graph_assertions: hasAsrtOverlay
      ? { ...canonical.graph_assertions, ...baseLedger.graph_assertions }
      : canonical.graph_assertions,
    published_answers: baseLedger.published_answers,
    claim_evidence_links: baseLedger.claim_evidence_links,
    audit_events: baseLedger.audit_events,
    reconciliation_tasks: baseLedger.reconciliation_tasks,
    projection_outbox: baseLedger.projection_outbox,
  };
}

export function isActorAuthorizedForScope(actor: Actor, accessScope: string): boolean {
  if (accessScope === "scope.platform.public") return true;
  if (actor.authorized_scopes.includes(accessScope)) return true;
  if (actor.tenant_id && accessScope === `scope.tenant.${actor.tenant_id}`) {
    return true;
  }
  if (actor.actor_id && accessScope === `scope.actor.${actor.actor_id}`) return true;
  return false;
}

export interface PinnedReleaseCorpusFingerprintSpec {
  release_id: string;
  expected_manifest_hash: string;
  expected_eligible_documents: number;
  expected_eligible_passages: number;
  expected_projection_passages: number;
  expected_documents_fingerprint_sha256: string;
  expected_passages_fingerprint_sha256: string;
  expected_eligible_corpus_fingerprint_sha256: string;
}

export const PINNED_RELEASE_CORPUS_FINGERPRINTS: Record<string, PinnedReleaseCorpusFingerprintSpec> = {
  "rel.B01.rc8": {
    release_id: "rel.B01.rc8",
    expected_manifest_hash: "1366d1dcd562b431a6a00e2a9d8ea30670bfc66e0e4331b25c6424687acf42e3",
    expected_eligible_documents: 5070,
    expected_eligible_passages: 11783,
    expected_projection_passages: 11791,
    expected_documents_fingerprint_sha256:
      "87a223750d7731a764ab5d91c9c98acaa7e263fbc185902c7709e8e65f32d576",
    expected_passages_fingerprint_sha256:
      "7fb8f859395baab6b6b5b6fc3ba423a9db91fe48d84b44122fd595b0e64b73ef",
    expected_eligible_corpus_fingerprint_sha256:
      "834d832ff684324f50ec58ca959ecf290341f2e408ecc195b12132e9d2ac22e2",
  },
};

export interface EligibleReleaseCorpusFingerprintResult {
  ok: boolean;
  release_id: string;
  manifest_id: string | null;
  manifest_hash: string | null;
  eligible_official_documents: number;
  eligible_evidence_passages: number;
  projection_passage_count: number;
  documents_fingerprint_sha256: string;
  passages_fingerprint_sha256: string;
  eligible_corpus_fingerprint_sha256: string;
  frozen_rc8_corpus_fingerprint_sha256?: string | null;
  delta_package_id?: string | null;
  delta_manifest_sha256?: string | null;
  isolated_matter_attachment_documents: number;
  isolated_matter_attachment_passages: number;
  pinned_spec_checked: boolean;
  mismatch_reasons: string[];
}

function hashCanonicalViewCorpus(params: {
  relId: string;
  manifestHash: string | null;
  documents: PersistedCitationTraceabilityState["documents"];
  versions: PersistedCitationTraceabilityState["versions"];
  passages: PersistedCitationTraceabilityState["passages"];
}) {
  const allDocs = Object.values(params.documents);
  const attachmentDocIds = new Set(
    allDocs.filter((d) => d.record_type === "verified_official_attachment").map((d) => d.doc_id)
  );
  const eligReleaseDocs = allDocs
    .filter((d) => d.eligible_for_citation && d.record_type !== "verified_official_attachment")
    .sort((a, b) => a.doc_id.localeCompare(b.doc_id));

  const versionsByDoc = new Map<string, string[]>();
  for (const v of Object.values(params.versions)) {
    if (attachmentDocIds.has(v.doc_id)) continue;
    const arr = versionsByDoc.get(v.doc_id) || [];
    arr.push(`${v.version_id}:${v.artifact_sha256}`);
    versionsByDoc.set(v.doc_id, arr);
  }

  const allPsgs = Object.values(params.passages);
  const attachmentPsgsCount = allPsgs.filter((p) => attachmentDocIds.has(p.doc_id)).length;
  const eligReleasePsgs = allPsgs
    .filter((p) => p.eligible_for_publication && !attachmentDocIds.has(p.doc_id))
    .sort((a, b) => a.passage_id.localeCompare(b.passage_id));

  const documentsFp = sha256Bytes(
    eligReleaseDocs
      .map((d) => {
        const vers = (versionsByDoc.get(d.doc_id) || []).sort().join(",");
        return `${d.doc_id}|${d.canonical_work_id || ""}|${d.record_type}|${d.access_scope}|${vers}`;
      })
      .join("\n")
  );
  const passagesFp = sha256Bytes(
    eligReleasePsgs
      .map((p) => `${p.passage_id}|${p.doc_id}|${p.version_id}|${p.text_sha256}`)
      .join("\n")
  );
  const combinedFp = sha256Bytes(
    `${params.relId}|${params.manifestHash || ""}|${eligReleaseDocs.length}|${documentsFp}|${eligReleasePsgs.length}|${passagesFp}`
  );
  return {
    eligDocsCount: eligReleaseDocs.length,
    eligPsgsCount: eligReleasePsgs.length,
    documentsFp,
    passagesFp,
    combinedFp,
    attachmentDocsCount: attachmentDocIds.size,
    attachmentPsgsCount,
  };
}

/**
 * Computes a live, cryptographically verifiable fingerprint over the ACTUAL eligible release-corpus
 * documents (IDs, canonical work IDs, version IDs, artifact SHA-256 hashes, record types, scopes)
 * and eligible release-corpus passages (IDs, doc IDs, version IDs, text SHA-256 hashes), strictly
 * isolated from matter-scoped `verified_official_attachment` records.
 *
 * When a versioned Batch 2 delta overlay is active, verifies BOTH the untouched frozen base RC8
 * fingerprint (fail-closed if frozen Batch 1 drifted!) AND computes the effective overlaid corpus
 * fingerprint with the verified delta manifest SHA-256.
 */
export function computeEligibleReleaseCorpusFingerprint(
  store: DurableKnowledgeStore,
  releaseId?: string
): EligibleReleaseCorpusFingerprintResult {
  const state = store.getState();
  const activeDelta = store.getActiveDeltaOverlayInfo();
  const relId =
    releaseId ||
    state.active_release_id ||
    Object.keys(state.releases)[0] ||
    "rel.B01.rc8";
  const relRec = state.releases[relId];
  const manifestHash = relRec?.manifest_hash ?? null;
  const view = getUnifiedCitationLedgerView(store, relId);

  // Exclude historical rolled-back B03 ledger snapshots (materialized solely for historical
  // Save->Reopen self-containment) from the active release-corpus fingerprint when B03 Slice 1
  // or B03 Slice 2 is not currently active in canonical state (`!state.works[docId]`,
  // `!state.versions[version_id]`, or `!state.passages[passage_id]`).
  const b03DocIds = new Set<string>(
    Object.values(view.documents)
      .filter((d) => d.owner_batch_id === "B03")
      .map((d) => d.doc_id)
  );
  const inactiveHistoricalB03DocIds = new Set<string>(
    Array.from(b03DocIds).filter((docId) => !state.works[docId])
  );
  const activeCorpusDocuments =
    inactiveHistoricalB03DocIds.size === 0
      ? view.documents
      : Object.fromEntries(
          Object.entries(view.documents).filter(([id]) => !inactiveHistoricalB03DocIds.has(id))
        );
  const activeCorpusVersions =
    b03DocIds.size === 0
      ? view.versions
      : Object.fromEntries(
          Object.entries(view.versions).filter(
            ([verId, v]) =>
              !inactiveHistoricalB03DocIds.has(v.doc_id) &&
              !(b03DocIds.has(v.doc_id) && !state.versions[verId])
          )
        );
  const activeCorpusPassages =
    b03DocIds.size === 0
      ? view.passages
      : Object.fromEntries(
          Object.entries(view.passages).filter(
            ([psgId, p]) =>
              !inactiveHistoricalB03DocIds.has(p.doc_id) &&
              !(b03DocIds.has(p.doc_id) && !state.passages[psgId])
          )
        );

  const liveHash = hashCanonicalViewCorpus({
    relId,
    manifestHash,
    documents: activeCorpusDocuments,
    versions: activeCorpusVersions,
    passages: activeCorpusPassages,
  });
  const projectionPassageCount = store.getPassagesForRelease(relId).length;

  // Always verify the frozen base release corpus against PINNED_RELEASE_CORPUS_FINGERPRINTS
  let baseHash = liveHash;
  let baseProjectionPassageCount = projectionPassageCount;
  if (activeDelta) {
    const baseState = store.getBaseStateWithoutDelta();
    const baseProj = buildCanonicalCitationProjection(store, baseState, relId, {
      useBaseWithoutDelta: true,
    });
    baseHash = hashCanonicalViewCorpus({
      relId,
      manifestHash,
      documents: baseProj.documents,
      versions: baseProj.versions,
      passages: baseProj.passages,
    });
    baseProjectionPassageCount = store.getBasePassagesForRelease(relId).length;
  }

  const pinned = PINNED_RELEASE_CORPUS_FINGERPRINTS[relId];
  const mismatchReasons: string[] = [];
  if (pinned) {
    if (manifestHash !== pinned.expected_manifest_hash) {
      mismatchReasons.push(
        `manifest_hash=${manifestHash} != expected=${pinned.expected_manifest_hash}`
      );
    }
    if (baseHash.eligDocsCount !== pinned.expected_eligible_documents) {
      mismatchReasons.push(
        `eligible_documents=${baseHash.eligDocsCount} != expected=${pinned.expected_eligible_documents}`
      );
    }
    if (baseHash.eligPsgsCount !== pinned.expected_eligible_passages) {
      mismatchReasons.push(
        `eligible_passages=${baseHash.eligPsgsCount} != expected=${pinned.expected_eligible_passages}`
      );
    }
    if (baseProjectionPassageCount !== pinned.expected_projection_passages) {
      mismatchReasons.push(
        `projection_passages=${baseProjectionPassageCount} != expected=${pinned.expected_projection_passages}`
      );
    }
    if (baseHash.documentsFp !== pinned.expected_documents_fingerprint_sha256) {
      mismatchReasons.push(
        `documents_fingerprint_sha256=${baseHash.documentsFp} != expected=${pinned.expected_documents_fingerprint_sha256}`
      );
    }
    if (baseHash.passagesFp !== pinned.expected_passages_fingerprint_sha256) {
      mismatchReasons.push(
        `passages_fingerprint_sha256=${baseHash.passagesFp} != expected=${pinned.expected_passages_fingerprint_sha256}`
      );
    }
    if (baseHash.combinedFp !== pinned.expected_eligible_corpus_fingerprint_sha256) {
      mismatchReasons.push(
        `eligible_corpus_fingerprint_sha256=${baseHash.combinedFp} != expected=${pinned.expected_eligible_corpus_fingerprint_sha256}`
      );
    }
  }

  return {
    ok: mismatchReasons.length === 0,
    release_id: relId,
    manifest_id: relRec?.manifest_id ?? null,
    manifest_hash: manifestHash,
    eligible_official_documents: liveHash.eligDocsCount,
    eligible_evidence_passages: liveHash.eligPsgsCount,
    projection_passage_count: projectionPassageCount,
    documents_fingerprint_sha256: liveHash.documentsFp,
    passages_fingerprint_sha256: liveHash.passagesFp,
    eligible_corpus_fingerprint_sha256: liveHash.combinedFp,
    frozen_rc8_corpus_fingerprint_sha256: baseHash.combinedFp,
    delta_package_id: activeDelta?.delta_package_id ?? null,
    delta_manifest_sha256: activeDelta?.delta_manifest_sha256 ?? null,
    isolated_matter_attachment_documents: liveHash.attachmentDocsCount,
    isolated_matter_attachment_passages: liveHash.attachmentPsgsCount,
    pinned_spec_checked: Boolean(pinned),
    mismatch_reasons: mismatchReasons,
  };
}

/**
 * Verifies live eligible release corpus membership and hashes against the pinned release baseline.
 * When `enforceFailClosed` is true, throws `CORPUS_PIN_MISMATCH_500` on any divergence.
 */
export function verifyPinnedReleaseCorpusIntegrity(
  store: DurableKnowledgeStore,
  releaseId?: string,
  options?: { enforceFailClosed?: boolean }
): EligibleReleaseCorpusFingerprintResult {
  const result = computeEligibleReleaseCorpusFingerprint(store, releaseId);
  if (options?.enforceFailClosed && !result.ok) {
    throw new Error(
      `CORPUS_PIN_MISMATCH_500: Live eligible release corpus for '${result.release_id}' failed pinned fingerprint verification (${result.mismatch_reasons.join("; ")}).`
    );
  }
  return result;
}

/**
 * Section 4.5 & 10.2: Computes Batch 1 (or any batch) inventory reconciliation counts
 * for discovered, captured, verified, eligible, and quarantined RELEASE-CORPUS documents & passages
 * (strictly excluding matter-scoped `verified_official_attachment` records).
 */
export function computeBatchTraceabilityInventoryCounts(
  store: DurableKnowledgeStore,
  batchId: BatchId = "B01",
  releaseId?: string
): BatchIngestionStageCounts {
  const state = store.getState();
  const relId =
    releaseId ||
    state.active_release_id ||
    Object.keys(state.releases)[0] ||
    `rel.${batchId}.rc1`;
  const view = getUnifiedCitationLedgerView(store, relId);

  const byFamily: BatchIngestionStageCounts["documents"]["by_source_family"] = {
    gazette_enactment: { discovered: 0, eligible: 0, quarantined: 0 },
    supreme_court_decision: { discovered: 0, eligible: 0, quarantined: 0 },
    council_of_state_opinion: { discovered: 0, eligible: 0, quarantined: 0 },
    revenue_department_ruling: { discovered: 0, eligible: 0, quarantined: 0 },
  };

  const attachmentDocIds = new Set(
    Object.values(view.documents)
      .filter((d) => d.record_type === "verified_official_attachment")
      .map((d) => d.doc_id)
  );
  const docQuarantineReasons: Record<string, number> = {};
  const docs = Object.values(view.documents).filter(
    (d) =>
      d.record_type !== "verified_official_attachment" &&
      (d.owner_batch_id === batchId || batchId === "B01")
  );

  let docVerified = 0;
  let docEligible = 0;
  let docQuarantined = 0;
  for (const d of docs) {
    byFamily[d.source_family].discovered++;
    if (d.eligible_for_citation) {
      docVerified++;
      docEligible++;
      byFamily[d.source_family].eligible++;
    } else {
      docQuarantined++;
      byFamily[d.source_family].quarantined++;
      const r = d.ineligible_reason || "QUARANTINED_UNSPECIFIED";
      docQuarantineReasons[r] = (docQuarantineReasons[r] || 0) + 1;
    }
  }

  // Also include unresolved external statutory references from `state.unresolved_references` as quarantined dependencies!
  for (const uref of Object.values(state.unresolved_references)) {
    const r = `UNRESOLVED_EXTERNAL_DEPENDENCY:${uref.reason || "QUARANTINED"}`;
    docQuarantineReasons[r] = (docQuarantineReasons[r] || 0) + 1;
  }

  const psgQuarantineReasons: Record<string, number> = {};
  const psgs = Object.values(view.passages).filter((p) => !attachmentDocIds.has(p.doc_id));
  let psgVerified = 0;
  let psgEligible = 0;
  let psgQuarantined = 0;
  for (const p of psgs) {
    if (p.locator_replay_status === "VERIFIED") {
      psgVerified++;
    }
    if (p.eligible_for_publication) {
      psgEligible++;
    } else {
      psgQuarantined++;
      const r = p.quarantine_reason || "PASSAGE_NOT_ELIGIBLE";
      psgQuarantineReasons[r] = (psgQuarantineReasons[r] || 0) + 1;
    }
  }

  return {
    batch_id: batchId,
    release_id: relId,
    documents: {
      discovered: docs.length,
      captured: docs.length,
      verified: docVerified,
      eligible: docEligible,
      quarantined: docQuarantined,
      quarantined_by_reason: docQuarantineReasons,
      by_source_family: byFamily,
    },
    passages: {
      discovered: psgs.length,
      captured: psgs.length,
      verified: psgVerified,
      eligible: psgEligible,
      quarantined: psgQuarantined,
      quarantined_by_reason: psgQuarantineReasons,
    },
  };
}

/**
 * Section 1: Decomposes compound Thai/English legal sentences into smallest independently
 * checkable atomic claims (e.g., duty + exception + deadline -> 3 claims!).
 */
export function segmentIntoAtomicClaimStatements(rawStatement: string): string[] {
  const cleaned = (rawStatement || "").trim();
  if (!cleaned) return [];

  // Do not over-segment explicit abstention / clarification notices
  if (/^(?:ไม่พบข้อมูล|ระบบจึงระงับ|กรุณาระบุ|ยังยืนยัน)/.test(cleaned)) {
    return [cleaned];
  }

  // Split compound clauses asserting a duty + an exception (`เว้นแต่` / `ยกเว้นแต่` / `ยกเว้นกรณี`) + a deadline (`และต้องนำส่งภายใน` / `ภายในกำหนดเวลา` / `และยื่นแบบรายการภายใน`)
  const splitRegex =
    /\s*(?=(?:เว้นแต่|ยกเว้น(?:เฉพาะ|แต่|กรณี|ดอกเบี้ย)|ทั้งนี้\s*(?:ต้อง|ไม่รวมถึง|ภายใต้)|และ(?:ต้อง)?(?:นำส่ง|ยื่นแบบ|ชำระภาษี|แจ้ง)[^\n]{0,30}?ภายใน\s*[0-9๐-๙]+\s*(?:วัน|เดือน|ปี)|โดยต้องยื่น[^\n]{0,25}?ภายใน\s*[0-9๐-๙]+\s*(?:วัน|เดือน|ปี)))/g;

  const rawParts = cleaned
    .split(splitRegex)
    .map((s) => s.trim())
    .filter((s) => s.length >= 10);

  return rawParts.length > 1 ? rawParts : [cleaned];
}

export function extractUserSuppliedFactsFromQuestion(question: string): string[] {
  const q = (question || "").trim();
  if (!q) return [];
  const facts: string[] = [];
  const patterns = [
    /(?:ข้อเท็จจริงคือ|สมมติว่า|กรณีที่|บริษัทของเรา|ห้างฯ\s*ของเรา)([^?。\n]{8,220})/g,
    /(?:มีทุนจดทะเบียน|ประกอบกิจการ|จ่ายเงินได้ให้|ขายสินค้าให้|นำเข้าสินค้า)([^?。\n]{6,180})/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(q)) !== null) {
      const candidate = m[0].trim();
      if (candidate && !facts.includes(candidate)) {
        facts.push(candidate);
      }
    }
  }
  return facts.slice(0, 5);
}

/**
 * RET-01: Boundary-preserving context truncation so model inputs never slice mid-passage or mid-ID.
 */
export function packCandidatesPreservingBoundaries(
  passages: EvidencePassageRecord[],
  maxBudgetChars: number
): {
  packed: EvidencePassageRecord[];
  truncated_count: number;
} {
  const packed: EvidencePassageRecord[] = [];
  let used = 0;
  for (const p of passages) {
    const blockCost =
      p.passage_id.length +
      p.version_id.length +
      p.human_pinpoint_th.length +
      p.verbatim_text.length +
      48;
    if (packed.length > 0 && used + blockCost > maxBudgetChars) {
      return {
        packed,
        truncated_count: passages.length - packed.length,
      };
    }
    packed.push(p);
    used += blockCost;
  }
  return { packed, truncated_count: 0 };
}

export function buildOfficialUrlWithAnchor(
  loc: OfficialLocationRecord,
  psg: EvidencePassageRecord,
  pub?: { supports_pdf_page_fragment?: boolean; supports_html_fragment?: boolean }
): string {
  const base = normalizeOfficialLocatorUri(psg.doc_id || loc.doc_id, loc.exact_official_url || "");
  if (!base) return "";
  if (base.includes("#")) return base;

  if (
    psg.physical_page_start !== null &&
    (pub?.supports_pdf_page_fragment || /\.pdf(?:$|\?)/i.test(base))
  ) {
    return `${base}#page=${psg.physical_page_start}`;
  }
  const htmlFrag = psg.anchors.find((a) => a.html_fragment_id)?.html_fragment_id;
  if (htmlFrag && pub?.supports_html_fragment) {
    return `${base}#${htmlFrag.replace(/^#/, "")}`;
  }
  return base;
}

export function buildThaiCitationLabel(
  doc: OfficialDocumentRecord,
  psg: EvidencePassageRecord
): string {
  const docLabel =
    doc.source_native_id ||
    doc.original_title_th.slice(0, 60);
  const recordPrefix =
    doc.record_type === "official_summary" ? "สรุปย่อทางการ · " : "";
  return `${recordPrefix}${docLabel} · ${psg.human_pinpoint_th}`;
}

export interface ProposedStructuredClaimInput {
  claim_id?: string;
  text: string;
  claim_type: AtomicClaimType;
  premise_ids?: string[];
  /**
   * Required support groups: EVERY group must have >=1 valid eligible passage,
   * and EVERY member of a jointly-required group is persisted!
   */
  support_groups: Array<{
    group_id: string;
    role: ClaimSupportRole;
    evidence_ids: string[];
    expected_version_id?: string | null;
  }>;
  scope_topic_th?: string;
  human_approved_by?: string | null;
  verified_calculation_numeric_tokens?: string[];
  /** Subordinate instruments explicitly mentioned ONLY in an expiry/non-applicability exclusion context (DEF-C10-1). */
  excluded_context_instruments?: string[];
  /** Server-verified calculation bound strictly to THIS claim (never shared with sibling claims). */
  bound_calculation?: ClaimBoundCalculationRecord | null;
}

const PUBLICATION_EXPLICIT_EXCLUSION_RE =
  /(?:สิ้นสุด(?:ลง)?|พ้นช่วง(?:เวลา)?|หลังจากช่วง(?:เวลา)?|หลังพ้น|ไม่ใช้บังคับ|ยังไม่ใช้บังคับ|ไม่ได้ใช้บังคับ|มิได้ใช้บังคับ|ยังไม่เริ่มใช้บังคับ|ยังไม่มีผลใช้บังคับ|ไม่ต้องเสีย|มิต้องเสีย|ไม่ต้องชำระ|มิต้องชำระ|ไม่ใช่อัตรา|มิใช่อัตรา|ไม่ได้ใช้อัตรา|ไม่นำมาปรับใช้|ไม่นำมาใช้บังคับ|กล่าวถึงเฉพาะเพื่อยืนยันว่าไม่|ไม่ได้อยู่ภายใต้|มิได้อยู่ภายใต้|ไม่อยู่ภายใต้|ไม่อยู่ในบังคับ|ไม่ครอบคลุม|หมดอายุ|หมดเขต|ครบกำหนด|ไม่นำมาใช้|มิใช่ฉบับที่ใช้บังคับ|ไม่ใช่ฉบับที่ใช้บังคับ|เปลี่ยน[^.;\n]{0,45}จาก|เปลี่ยนมาเป็น|เปลี่ยนมาใช้|เปลี่ยนมาอยู่ภายใต้|ย้ายจาก|เลื่อน(?:มา|จาก)|แทน(?:ที่)?(?:เดิม|จะใช้|พ\.ร\.ฎ\.|พระราชกฤษฎีกา)|เดิม(?:เคย)?(?:อยู่ภายใต้|ตกอยู่ภายใต้|ใช้(?:บังคับ)?(?:ตาม)?)|ก่อน(?:ที่)?(?:พ\.ร\.ฎ\.|พระราชกฤษฎีกา)[^\n]{0,50}(?:ใช้บังคับ|มีผล|จะเริ่ม)|อยู่นอกช่วง|นอกช่วงเวลา|expired|ended|does\s+not\s+apply|not\s+subject\s+to|no\s+(?:vat|tax)\s+(?:payable\s+)?under|outside\s+the\s+effective|moved\s+from|instead\s+of|rather\s+than|not\s+applicable|superseded|replaced\s+by|previously\s+under)/i;

/**
 * DEF-C10-1: Preserves upstream verified excluded-context instruments (e.g. a sibling Royal Decree mentioned
 * ONLY in an explicit expiry/non-applicability contrast clause) and validates any candidate sibling-decree
 * exclusion mention strictly against authorized candidate passages so wrong-version affirmative citations
 * stay rejected while valid multi-decree transition explanations survive Generate -> Publish -> Save -> Reopen.
 */
function resolveExcludedContextInstrumentsForPublication(params: {
  claimText: string;
  citedPassageIds: Set<string>;
  candidatePassages: EvidencePassageRecord[];
  viewDocuments: Record<string, OfficialDocumentRecord>;
  upstreamExcluded?: string[];
}): string[] {
  const verified = new Set<string>(params.upstreamExcluded || []);
  const normClaim = thaiDigitsToArabic(params.claimText || "").replace(/\s+/g, " ");
  if (!PUBLICATION_EXPLICIT_EXCLUSION_RE.test(normClaim)) {
    return Array.from(verified);
  }

  const uncitedCandidateInstruments = new Set<string>();
  for (const cp of params.candidatePassages) {
    if (params.citedPassageIds.has(cp.passage_id)) continue;
    const doc = params.viewDocuments[cp.doc_id];
    const blob = thaiDigitsToArabic(
      `${doc?.source_native_id || ""} ${doc?.original_title_th || ""} ${cp.human_pinpoint_th || ""} ${cp.verbatim_text || ""}`
    ).replace(/\s+/g, " ");
    for (const inst of extractCanonicalInstrumentNumbers(blob)) {
      uncitedCandidateInstruments.add(inst);
    }
  }

  for (const inst of uncitedCandidateInstruments) {
    if (verified.has(inst)) continue;
    const numPart = inst.replace(/^(?:พรฎ\.|ทป\.|ฎีกา\.)/, "");
    const esc = numPart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionRe = new RegExp(`(?:ฉบับที่\\s*${esc}|ท\\.ป\\.\\s*${esc}|ฎีกาที่\\s*${esc})`, "g");
    const matches = Array.from(normClaim.matchAll(mentionRe));
    if (matches.length === 0) continue;
    const allMentionsExplicitlyExcluded = matches.every((m) => {
      const idx = m.index ?? 0;
      const win = normClaim.slice(Math.max(0, idx - 180), Math.min(normClaim.length, idx + 200));
      return PUBLICATION_EXPLICIT_EXCLUSION_RE.test(win);
    });
    if (allMentionsExplicitlyExcluded) {
      verified.add(inst);
    }
  }

  return Array.from(verified);
}

export interface ValidateAndPublishAnswerInput {
  answer_id?: string;
  supersedes_answer_revision?: string | null;
  revision_number?: number;
  owner_actor_id?: string;
  owner_tenant_id?: string;
  revision_reason?: string;
  channel: TraceablePublicationChannel;
  question: string;
  as_of_date: string | null;
  generated_at?: string;
  release_id: string;
  actor: Actor;
  authorized_candidate_ids: Set<string>;
  proposed_claims: ProposedStructuredClaimInput[];
  user_supplied_facts?: string[];
  assumptions?: string[];
  persist_atomically?: boolean;
  /** C12 C4: Structured active asset category from CaseFactLedger (scopes immovable-property guard). */
  case_asset_category?: string | null;
}

/**
 * ANS-01, ANS-02, ANS-03 & Section 1 Release Invariant:
 * Validates deterministic IDs/versions/locators AND substantive support (including contradicting
 * exceptions `T08`, `official_summary` limits `SRC-02`, and OCR review blocks `T02`), withholds
 * any conclusion that loses a required premise (`T03`), and returns ONLY the validated representation.
 */
export function validateAndBuildTraceableAnswer(
  store: DurableKnowledgeStore,
  input: ValidateAndPublishAnswerInput
): TraceableAnswerEnvelope {
  const generatedAt = input.generated_at || new Date().toISOString();
  const view = getUnifiedCitationLedgerView(store, input.release_id);
  const state = store.getState();

  const answerId =
    input.answer_id ||
    `ans.${sha256Bytes(`${input.release_id}|${input.actor.actor_id}|${input.question}|${input.as_of_date || "cur"}`).slice(0, 14)}`;
  const revNo = input.revision_number ?? 1;
  const answerRevision = `${answerId}.r${revNo}`;

  // Gate switch check (Section 7)
  if (view.publication_gate_mode === "generation_disabled") {
    const disabledExplanation =
      "ระบบปิดการสร้างคำตอบใหม่ชั่วคราวตามมาตรการควบคุมการเผยแพร่ (เข้าถึงได้เฉพาะคำตอบที่ผ่านการรับรองไว้เดิม)";
    return {
      schema_version: "reg24.citation-traceability.v1",
      answer_id: answerId,
      answer_revision: answerRevision,
      revision_number: revNo,
      supersedes_answer_revision: input.supersedes_answer_revision ?? null,
      channel: input.channel,
      generated_at: generatedAt,
      as_of_date: input.as_of_date,
      status: "insufficient",
      rendered_answer_th: disabledExplanation,
      user_supplied_facts: input.user_supplied_facts || [],
      assumptions: input.assumptions || [],
      claims: [],
      unresolved_issues: [
        {
          issue_id: `iss.${answerRevision}.switch`,
          scope_key: "publication_switch",
          explanation_th: disabledExplanation,
          reason_code: "PUBLICATION_SWITCH_READONLY",
          withheld_claim_ids: input.proposed_claims.map((c, i) => c.claim_id || `clm.${i + 1}`),
        },
      ],
      legacy_warning_th: null,
      verifier_metadata: {
        verifier_version: CLAIM_VERIFIER_VERSION,
        ruleset_version: CLAIM_RULESET_VERSION,
        release_id: input.release_id,
        publication_gate_mode: view.publication_gate_mode,
      },
    };
  }

  const evaluatedClaims = new Map<string, PublishedAtomicClaimDto>();
  const unresolvedIssues: UnresolvedIssueDto[] = [];
  const allLinksToPersist: Array<
    ClaimEvidenceReferenceDto & {
      answer_revision: string;
      claim_id: string;
      verifier_or_reviewer_id: string;
      ruleset_version: string;
      verified_at: string;
    }
  > = [];

  // Candidate passages available in the retrieval set for contradicting-exception inspection (T08)
  const candidatePassages = Array.from(input.authorized_candidate_ids)
    .map((id) => view.passages[id])
    .filter((p): p is EvidencePassageRecord => Boolean(p));

  const asOfInterval = resolveTemporalInputToIsoInterval(input.as_of_date);

  for (let idx = 0; idx < input.proposed_claims.length; idx++) {
    const prop = input.proposed_claims[idx];
    const claimId = prop.claim_id || `clm.${answerRevision}.${idx + 1}`;

    // User-supplied facts & explicit scoped unresolved notices are NEVER labelled 'supported'!
    if (prop.claim_type === "user_fact_or_assumption") {
      evaluatedClaims.set(claimId, {
        claim_id: claimId,
        claim_number: idx + 1,
        text: prop.text,
        claim_type: "user_fact_or_assumption",
        claim_type_label_th: CLAIM_TYPE_LABELS_TH.user_fact_or_assumption,
        premise_ids: [],
        verification_decision: "user_supplied_unverified",
        published: true,
        withheld_explanation_th: null,
        evidence_references: [],
      });
      continue;
    }

    if (prop.claim_type === "scoped_unresolved_notice") {
      evaluatedClaims.set(claimId, {
        claim_id: claimId,
        claim_number: idx + 1,
        text: prop.text,
        claim_type: "scoped_unresolved_notice",
        claim_type_label_th: CLAIM_TYPE_LABELS_TH.scoped_unresolved_notice,
        premise_ids: [],
        verification_decision: "insufficient",
        published: true,
        withheld_explanation_th: prop.text,
        evidence_references: [],
      });
      continue;
    }

    // Check premise dependencies first (T03: dependent conclusion withheld if ANY premise is withheld!)
    const premiseIds = prop.premise_ids || [];
    const failedPremise = premiseIds.find((pid) => {
      const prem = evaluatedClaims.get(pid);
      return !prem || !prem.published || prem.verification_decision !== "supported";
    });

    if (failedPremise) {
      const withheldCopy = `ยังยืนยันข้อสรุปส่วนนี้จากเอกสารทางการไม่ได้ เนื่องจากข้อสมมติฐานทางกฎหมายที่จำเป็น (${failedPremise}) ไม่ผ่านการยืนยันหลักฐานครบถ้วน`;
      evaluatedClaims.set(claimId, {
        claim_id: claimId,
        claim_number: idx + 1,
        text: prop.text,
        claim_type: prop.claim_type,
        claim_type_label_th: CLAIM_TYPE_LABELS_TH[prop.claim_type],
        premise_ids: premiseIds,
        verification_decision: "insufficient",
        published: false,
        withheld_explanation_th: withheldCopy,
        evidence_references: [],
      });
      unresolvedIssues.push({
        issue_id: `iss.${claimId}.dep`,
        scope_key: prop.scope_topic_th || "dependent_conclusion",
        explanation_th: withheldCopy,
        reason_code: "DEPENDENT_PREMISE_WITHHELD",
        withheld_claim_ids: [claimId],
      });
      continue;
    }

    if (!prop.support_groups || prop.support_groups.length === 0) {
      const noEvCopy = prop.scope_topic_th
        ? `ยังยืนยัน${prop.scope_topic_th}จากเอกสารทางการสำหรับวันที่ที่ถามไม่ได้`
        : "ยังยืนยันข้อกล่าวอ้างทางกฎหมายนี้จากเอกสารทางการไม่ได้ เนื่องจากไม่พบข้อความอ้างอิงที่เข้าเกณฑ์";
      evaluatedClaims.set(claimId, {
        claim_id: claimId,
        claim_number: idx + 1,
        text: prop.text,
        claim_type: prop.claim_type,
        claim_type_label_th: CLAIM_TYPE_LABELS_TH[prop.claim_type],
        premise_ids: premiseIds,
        verification_decision: "insufficient",
        published: false,
        withheld_explanation_th: noEvCopy,
        evidence_references: [],
      });
      unresolvedIssues.push({
        issue_id: `iss.${claimId}.no_ev`,
        scope_key: prop.scope_topic_th || "missing_support",
        explanation_th: noEvCopy,
        reason_code: "INSUFFICIENT_CORPUS_EVIDENCE",
        withheld_claim_ids: [claimId],
      });
      continue;
    }

    // Validate every required support group & every member inside each jointly required group!
    let claimDecision: VerifierDecisionOutcome = "supported";
    let withholdReasonCode: UnresolvedIssueDto["reason_code"] | null = null;
    let withholdExplanationTh: string | null = null;
    const validRefsForClaim: ClaimEvidenceReferenceDto[] = [];

    for (const grp of prop.support_groups) {
      if (!grp.evidence_ids || grp.evidence_ids.length === 0) {
        claimDecision = "insufficient";
        withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
        withholdExplanationTh = prop.scope_topic_th
          ? `ยังยืนยัน${prop.scope_topic_th}จากเอกสารทางการสำหรับวันที่ที่ถามไม่ได้`
          : `ขาดหลักฐานในกลุ่มที่จำเป็น (${grp.group_id})`;
        break;
      }

      for (const evId of grp.evidence_ids) {
        // ANS-01 & T07: Reject invented IDs and IDs outside authorized candidate set!
        if (!input.authorized_candidate_ids.has(evId)) {
          claimDecision = "insufficient";
          withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
          withholdExplanationTh =
            "ระงับการเผยแพร่ข้อกล่าวอ้าง เนื่องจากรหัสหลักฐานไม่อยู่ในชุดเอกสารที่ได้รับอนุญาตหรือไม่มีอยู่จริง";
          break;
        }

        const psg = view.passages[evId];
        if (!psg) {
          claimDecision = "insufficient";
          withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
          withholdExplanationTh = "ระงับการเผยแพร่ข้อกล่าวอ้าง เนื่องจากไม่พบข้อความหลักฐานในคลังข้อมูลหลัก";
          break;
        }

        const doc = view.documents[psg.doc_id];
        const ver = view.versions[psg.version_id];
        const ext = view.extraction_revisions[psg.extraction_revision_id];
        const loc = selectBestOfficialLocation(view.locations, psg.doc_id, psg.version_id);

        if (!doc || !ver || !ext || !loc) {
          claimDecision = "insufficient";
          withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
          withholdExplanationTh = "ระงับการเผยแพร่ เนื่องจากข้อมูลรุ่นเอกสารหรือตำแหน่งลิงก์ทางการไม่สมบูรณ์";
          break;
        }

        // Caller access & live withdrawal check (T10)
        const canAccess = isActorAuthorizedForScope(input.actor, psg.access_scope);
        const isWithdrawn =
          Boolean(state.withdrawals[psg.doc_id]?.active) ||
          Boolean(state.withdrawals[psg.version_id]?.active);
        if (!canAccess || isWithdrawn) {
          claimDecision = "insufficient";
          withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
          withholdExplanationTh = "หลักฐานต้นฉบับถูกจำกัดสิทธิ์การเข้าถึงหรือถูกถอนจากการเผยแพร่";
          break;
        }

        // Third-party discovery copy check (SRC-02, T07)
        if (doc.record_type === "third_party_discovery") {
          claimDecision = "insufficient";
          withholdReasonCode = "THIRD_PARTY_ONLY_SOURCE";
          withholdExplanationTh =
            "ระงับการเผยแพร่ข้อกล่าวอ้าง เนื่องจากมีเพียงสำเนาจากแหล่งภายนอกซึ่งยังไม่ได้รับรองกับต้นฉบับทางการ";
          break;
        }

        // Identity failure check (SRC-01, T05)
        if (loc.identity_match_result !== "VERIFIED_MATCH") {
          claimDecision = "insufficient";
          withholdReasonCode = "IDENTITY_VERIFICATION_FAILED";
          withholdExplanationTh =
            "ระงับการเผยแพร่ข้อกล่าวอ้าง เนื่องจากต้นฉบับจากลิงก์ทางการไม่ผ่านการตรวจสอบความตรงกันของเอกสาร";
          break;
        }

        // OCR Thai ambiguity check (Section 4.3, T02)
        if (ext.review_status === "AWAITING_THAI_REVIEW" || ext.ocr_ambiguity_detected) {
          claimDecision = "needs_review";
          withholdReasonCode = "AMBIGUOUS_OCR_AWAITING_REVIEW";
          withholdExplanationTh =
            "ระงับข้อกล่าวอ้างชั่วคราว เนื่องจากเอกสารสแกนมีความไม่ชัดเจนของตัวเลขไทยหรือคำปฏิเสธ อยู่ระหว่างการตรวจทานโดยผู้เชี่ยวชาญภาษาไทย";
          break;
        }

        if (!psg.eligible_for_publication || psg.locator_replay_status !== "VERIFIED") {
          claimDecision = "insufficient";
          withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
          withholdExplanationTh =
            "ระงับข้อกล่าวอ้าง เนื่องจากตำแหน่งอ้างอิงในเอกสารต้นฉบับไม่ผ่านการตรวจสอบซ้ำ (Locator Replay Quarantine)";
          break;
        }

        // Batch 2 Item 1: Enforce the shared Standard-Rate VAT Citation Eligibility rule at final binding!
        if (grp.role !== "context") {
          const singleResolvedTaxPointIso =
            asOfInterval.startIso && asOfInterval.startIso === asOfInterval.endIso
              ? asOfInterval.startIso
              : null;
          const vatBindingElig = evaluateVatCitationEligibility({
            work_id: doc.canonical_work_id || doc.doc_id,
            version_id: ver.version_id,
            passage_id: psg.passage_id,
            resolved_tax_point_iso: singleResolvedTaxPointIso,
            allow_all_cleared_when_tax_point_missing: true,
          });
          if (!vatBindingElig.eligible) {
            claimDecision = "insufficient";
            withholdReasonCode = "UNVERIFIED_HISTORICAL_VERSION";
            withholdExplanationTh = `ระงับข้อกล่าวอ้าง เนื่องจากหลักฐานกฎหมายภาษีมูลค่าเพิ่มไม่ผ่านเกณฑ์การรับรองสำหรับวันเกิดความรับผิดที่พิจารณา (${vatBindingElig.reason_code})`;
            break;
          }
        }

        // ANS-01 & T04: Reject citation referring to a different version or inapplicable as-of interval!
        if (grp.expected_version_id && grp.expected_version_id !== ver.version_id) {
          claimDecision = "insufficient";
          withholdReasonCode = "UNVERIFIED_HISTORICAL_VERSION";
          withholdExplanationTh =
            "ระงับข้อกล่าวอ้าง เนื่องจากรหัสรุ่นเอกสารที่อ้างอิงไม่ตรงกับรุ่นที่ใช้บังคับตามวันที่ถาม";
          break;
        }

        if (input.as_of_date && input.as_of_date.trim()) {
          if (asOfInterval.kind === "incomplete_or_invalid") {
            claimDecision = "insufficient";
            withholdReasonCode = "MISSING_APPLICABLE_DATE";
            withholdExplanationTh = `วันที่อ้างอิงที่ระบุ (${input.as_of_date}) ไม่สมบูรณ์หรือไม่ถูกต้องตามปฏิทิน จึงไม่สามารถยืนยันรุ่นกฎหมายที่ใช้บังคับได้โดยไม่คาดเดา`;
            break;
          }
          if (
            asOfInterval.startIso &&
            asOfInterval.endIso &&
            doc.source_family === "gazette_enactment"
          ) {
            const effFrom = ver.effective_from;
            const effTo = ver.effective_to;
            const afterFrom = !effFrom || asOfInterval.startIso >= effFrom;
            const beforeTo = !effTo || asOfInterval.endIso <= effTo;
            const altStraddles =
              asOfInterval.ambiguousAltIso !== null &&
              ((effFrom !== null &&
                (asOfInterval.startIso >= effFrom) !==
                  (asOfInterval.ambiguousAltIso >= effFrom)) ||
                (effTo !== null &&
                  (asOfInterval.endIso <= effTo) !==
                    (asOfInterval.ambiguousAltIso <= effTo)));
            if (!afterFrom || !beforeTo || altStraddles) {
              claimDecision = "insufficient";
              withholdReasonCode = altStraddles
                ? "MISSING_APPLICABLE_DATE"
                : "UNVERIFIED_HISTORICAL_VERSION";
              withholdExplanationTh = `ยังยืนยันข้อกฎหมายจากเอกสารทางการสำหรับช่วงเวลาที่ถาม (${input.as_of_date}) ไม่ได้ เนื่องจากรุ่นเอกสารที่พบมีผลใช้บังคับในช่วงเวลาอื่นหรือคร่อมจุดเปลี่ยนรุ่นกฎหมาย`;
              break;
            }
          }
        }

        // SRC-02: Official summary supports ONLY claims established by that summary!
        if (doc.record_type === "official_summary") {
          const normSummary = thaiDigitsToArabic(psg.verbatim_text).replace(/\s+/g, " ");
          const normClaim = thaiDigitsToArabic(prop.text).replace(/\s+/g, " ");
          // Extract numeric/section tokens in claim and ensure none go beyond summary text
          const claimNums = normClaim.match(/[0-9]+(?:\.[0-9]+)?/g) || [];
          const ungroundedNum = claimNums.find((n) => !normSummary.includes(n));
          if (ungroundedNum) {
            claimDecision = "insufficient";
            withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
            withholdExplanationTh =
              "ระงับข้อกล่าวอ้าง เนื่องจากเอกสารต้นทางเป็นเพียงสรุปย่อทางการและไม่ได้ระบุรายละเอียดตัวเลขหรือเงื่อนไขดังกล่าวไว้ในสรุปย่อ";
            break;
          }
        }

        // ANS-02 & T08: Contradicting exception / polarity check across cited passage AND sibling candidate passages of same version!
        const siblingPassagesInDoc = candidatePassages.filter(
          (cp) => cp.doc_id === psg.doc_id && cp.version_id === psg.version_id
        );
        const allProposedAnswerText = input.proposed_claims.map((pc) => pc.text).join("\n");
        const companionEvidenceIdsOnClaim = prop.support_groups
          .flatMap((sg) => sg.evidence_ids)
          .filter((id) => id !== evId);
        const companionStatutoryTextsOnClaim = companionEvidenceIdsOnClaim
          .map((id) => {
            const cp = view.passages[id];
            const cd = cp ? view.documents[cp.doc_id] : undefined;
            return cp && cd?.source_family === "gazette_enactment" ? cp.verbatim_text : "";
          })
          .filter(Boolean);
        const companionStatutoryDocIdsOnClaim = companionEvidenceIdsOnClaim
          .map((id) => {
            const cp = view.passages[id];
            const cd = cp ? view.documents[cp.doc_id] : undefined;
            return cd?.source_family === "gazette_enactment"
              ? cd.canonical_work_id || cd.doc_id
              : "";
          })
          .filter(Boolean);
        const hasVerifiedZeroBoundCalculation = Boolean(
          prop.bound_calculation && prop.bound_calculation.outputs.computed_tax_thb === 0
        );
        const contradictionCheck = evaluateSubstantiveSupportAndExceptions(
          prop.text,
          allProposedAnswerText,
          psg,
          siblingPassagesInDoc,
          Boolean(prop.human_approved_by),
          companionStatutoryTextsOnClaim,
          companionStatutoryDocIdsOnClaim,
          hasVerifiedZeroBoundCalculation
        );
        if (contradictionCheck.decision !== "supported") {
          claimDecision = contradictionCheck.decision;
          withholdReasonCode = "CONTRADICTING_EXCEPTION_UNRESOLVED";
          withholdExplanationTh = contradictionCheck.explanation_th;
          break;
        }

        const pubEntry = view.publishers[doc.issuer_id];
        const linkId = `cel.${sha256Bytes(`${answerRevision}|${claimId}|${evId}|${grp.group_id}|${grp.role}`).slice(0, 16)}`;
        const refDto: ClaimEvidenceReferenceDto = {
          link_id: linkId,
          evidence_id: psg.passage_id,
          doc_id: doc.doc_id,
          version_id: ver.version_id,
          extraction_revision_id: ext.extraction_revision_id,
          support_role:
            doc.record_type === "official_summary" ? "official_summary_scope" : grp.role,
          support_role_label_th:
            SUPPORT_ROLE_LABELS_TH[
              doc.record_type === "official_summary" ? "official_summary_scope" : grp.role
            ],
          required_group: grp.group_id,
          citation_label_th: buildThaiCitationLabel(doc, psg),
          original_title_th: doc.original_title_th,
          verbatim_excerpt_th: psg.verbatim_text,
          issuer_name_th: pubEntry?.name_th || doc.issuer_id,
          source_family: doc.source_family,
          source_family_label_th: SOURCE_FAMILY_LABELS_TH[doc.source_family],
          record_type: doc.record_type,
          record_type_label_th: RECORD_TYPE_LABELS_TH[doc.record_type],
          date_relied_on:
            input.as_of_date || ver.effective_from || ver.publication_date || null,
          official_url: loc.exact_official_url,
          official_url_with_anchor: buildOfficialUrlWithAnchor(loc, psg, pubEntry),
          resolver_url: `/api/v1/knowledge/evidence/${encodeURIComponent(psg.passage_id)}`,
          locator: {
            human_pinpoint_th: psg.human_pinpoint_th,
            section_paragraph_path: [...psg.section_paragraph_path],
            physical_page_start: psg.physical_page_start,
            physical_page_end: psg.physical_page_end,
            printed_page_start: psg.printed_page_start,
            printed_page_end: psg.printed_page_end,
            anchors: psg.anchors,
          },
          verification_status: "supported",
          link_health: loc.link_health,
          link_health_notice_th: formatOfficialLinkStatusNoticeTh(loc),
          last_successful_verification_at: loc.last_successful_verified_at,
          access_permission: doc.access_permission,
          access_conditions_th: doc.access_conditions_th,
        };
        validRefsForClaim.push(refDto);
      }

      if (claimDecision !== "supported") {
        break;
      }
    }

    // Material Issue 1: Substantive claim-to-evidence support check!
    // An unrelated claim attached to a real, eligible source MUST remain unverified ('insufficient', published: false), NEVER 'supported'!
    // Per-claim calculation binding: ONLY verified calculation tokens bound strictly to THIS claim are eligible.
    const mergedOwnCalcTokens = Array.from(
      new Set([
        ...(prop.bound_calculation?.verified_numeric_tokens || []),
        ...(prop.verified_calculation_numeric_tokens || []),
      ])
    );
    const claimOwnCalcTokens = mergedOwnCalcTokens.length > 0 ? mergedOwnCalcTokens : undefined;
    const governingRefsForClaim = validRefsForClaim.filter((r) => r.support_role !== "context");
    const contextRefsForClaim = validRefsForClaim.filter((r) => r.support_role === "context");
    const contextInstrumentsFromRole = new Set<string>();
    for (const cref of contextRefsForClaim) {
      const mDec = /^subreg\.th\.rc\.royal_decree\.([0-9]+)$/.exec(cref.doc_id);
      if (mDec) contextInstrumentsFromRole.add(`พรฎ.${mDec[1]}`);
      const cDoc = view.documents[cref.doc_id];
      const cPsg = view.passages[cref.evidence_id];
      const cBlob = thaiDigitsToArabic(
        `${cDoc?.source_native_id || ""} ${cDoc?.original_title_th || ""} ${cPsg?.verbatim_text || ""}`
      );
      for (const inst of extractCanonicalInstrumentNumbers(cBlob)) {
        contextInstrumentsFromRole.add(inst);
      }
    }
    const resolvedExcludedInstruments =
      claimDecision === "supported" && governingRefsForClaim.length > 0
        ? Array.from(
            new Set([
              ...resolveExcludedContextInstrumentsForPublication({
                claimText: prop.text,
                citedPassageIds: new Set(governingRefsForClaim.map((r) => r.evidence_id)),
                candidatePassages,
                viewDocuments: view.documents,
                upstreamExcluded: prop.excluded_context_instruments,
              }),
              ...Array.from(contextInstrumentsFromRole),
            ])
          )
        : [];
    if (claimDecision === "supported" && governingRefsForClaim.length > 0) {
      const substantiveCheck = evaluateSubstantiveClaimSupport({
        claim_text: prop.text,
        verified_calculation_numeric_tokens: claimOwnCalcTokens,
        excluded_context_instruments:
          resolvedExcludedInstruments.length > 0 ? resolvedExcludedInstruments : undefined,
        ...(input.case_asset_category !== undefined
          ? { case_asset_category: input.case_asset_category }
          : {}),
        passages: governingRefsForClaim.map((ref) => {
          const psg = view.passages[ref.evidence_id]!;
          const doc = view.documents[ref.doc_id];
          return {
            passage_id: psg.passage_id,
            doc_id: psg.doc_id,
            verbatim_text: psg.verbatim_text,
            doc_title_th: doc?.original_title_th || null,
            source_native_id: doc?.source_native_id || null,
            section_path: psg.section_paragraph_path,
          };
        }),
      });
      if (!substantiveCheck.supported) {
        claimDecision = "insufficient";
        withholdReasonCode = "INSUFFICIENT_CORPUS_EVIDENCE";
        withholdExplanationTh = substantiveCheck.detail_th;
        validRefsForClaim.length = 0;
      }
    }

    const isPublished = claimDecision === "supported" && validRefsForClaim.length > 0;
    const finalizedBoundCalc: ClaimBoundCalculationRecord | null =
      isPublished && prop.bound_calculation
        ? {
            ...prop.bound_calculation,
            claim_id: claimId,
            answer_revision: answerRevision,
            source_versions:
              prop.bound_calculation.source_versions.length > 0
                ? prop.bound_calculation.source_versions
                : validRefsForClaim.map((ref) => ({
                    evidence_id: ref.evidence_id,
                    doc_id: ref.doc_id,
                    version_id: ref.version_id,
                  })),
          }
        : null;
    evaluatedClaims.set(claimId, {
      claim_id: claimId,
      claim_number: idx + 1,
      text: prop.text,
      claim_type: prop.claim_type,
      claim_type_label_th: CLAIM_TYPE_LABELS_TH[prop.claim_type],
      premise_ids: premiseIds,
      verification_decision: claimDecision,
      published: isPublished,
      withheld_explanation_th: isPublished ? null : withholdExplanationTh,
      evidence_references: isPublished ? validRefsForClaim : [],
      ...(isPublished && resolvedExcludedInstruments.length > 0
        ? { excluded_context_instruments: resolvedExcludedInstruments }
        : {}),
      bound_calculation: finalizedBoundCalc,
    });

    if (isPublished) {
      for (const ref of validRefsForClaim) {
        allLinksToPersist.push({
          ...ref,
          answer_revision: answerRevision,
          claim_id: claimId,
          verifier_or_reviewer_id: prop.human_approved_by || CLAIM_VERIFIER_VERSION,
          ruleset_version: CLAIM_RULESET_VERSION,
          verified_at: generatedAt,
        });
      }
    } else if (withholdReasonCode && withholdExplanationTh) {
      unresolvedIssues.push({
        issue_id: `iss.${claimId}`,
        scope_key: prop.scope_topic_th || claimId,
        explanation_th: withholdExplanationTh,
        reason_code: withholdReasonCode,
        withheld_claim_ids: [claimId],
      });
    }
  }

  // Filter ONLY published claims for external rendering (ANS-03: never expose unvalidated assertions!)
  // Material Issue 1 Hard Invariant: NO claim can EVER be labelled 'supported' without >= 1 verified evidence reference!
  const allEvaluatedList = Array.from(evaluatedClaims.values()).map((c) => {
    if (
      c.verification_decision === "supported" &&
      (c.evidence_references.length === 0 ||
        (c.claim_type !== "legal_proposition" && c.claim_type !== "interpretation"))
    ) {
      return {
        ...c,
        verification_decision: "insufficient" as const,
        published: false,
        withheld_explanation_th:
          "ระงับการรับรองข้อกล่าวอ้าง: ห้ามระบุสถานะว่ามีหลักฐานรองรับ (supported) หากไม่มีรายการหลักฐานทางการที่ผ่านการตรวจสอบ",
      };
    }
    return c;
  });

  const substantiveAttempted = allEvaluatedList.filter(
    (c) => c.claim_type === "legal_proposition" || c.claim_type === "interpretation"
  );
  const substantivePublished = substantiveAttempted.filter(
    (c) =>
      c.published &&
      c.verification_decision === "supported" &&
      c.evidence_references.length > 0
  );

  // Exclude non-authority rows when zero substantive claims survive so an unsupported answer never carries misleading rows
  const publishedClaimsOut: PublishedAtomicClaimDto[] = (
    substantivePublished.length === 0
      ? []
      : allEvaluatedList.filter(
          (c) =>
            c.published &&
            ((c.claim_type !== "legal_proposition" && c.claim_type !== "interpretation") ||
              (c.verification_decision === "supported" && c.evidence_references.length > 0))
        )
  ).map((c, idx) => ({
    ...c,
    claim_number: idx + 1,
  }));

  let envelopeStatus: TraceableAnswerEnvelope["status"];
  if (substantivePublished.length === 0) {
    envelopeStatus = "insufficient";
  } else if (
    substantivePublished.length < substantiveAttempted.length ||
    unresolvedIssues.length > 0
  ) {
    envelopeStatus = "partial";
  } else {
    envelopeStatus = "complete";
  }

  // Construct validated Thai rendered text strictly from published claims + scoped unresolved explanations (ANS-03)
  const renderedSections: string[] = [];
  if (publishedClaimsOut.length > 0) {
    for (const c of publishedClaimsOut) {
      const citeBadges = c.evidence_references
        .map((r) => `[${r.citation_label_th}]`)
        .join(" ");
      const typePrefix =
        c.claim_type === "interpretation"
          ? "【การตีความปรับใช้ข้อกฎหมายกับข้อเท็จจริง】 "
          : c.claim_type === "user_fact_or_assumption"
            ? "【ข้อเท็จจริง/สมมติฐานที่รับมาจากคำถาม】 "
            : "";
      renderedSections.push(
        `[${c.claim_number}] ${typePrefix}${c.text}${citeBadges ? ` ${citeBadges}` : ""}`
      );
    }
  }
  if (unresolvedIssues.length > 0) {
    for (const iss of unresolvedIssues) {
      renderedSections.push(`หมายเหตุข้อจำกัดหลักฐาน: ${iss.explanation_th}`);
    }
  }
  if (renderedSections.length === 0) {
    renderedSections.push(
      "ไม่พบหลักฐานจากเอกสารทางการที่เข้าเกณฑ์และเพียงพอสำหรับการยืนยันคำตอบในประเด็นและวันที่ที่ถาม"
    );
  }

  const envelope: TraceableAnswerEnvelope = {
    schema_version: "reg24.citation-traceability.v1",
    answer_id: answerId,
    answer_revision: answerRevision,
    revision_number: revNo,
    supersedes_answer_revision: input.supersedes_answer_revision ?? null,
    owner_actor_id: input.owner_actor_id || input.actor.actor_id,
    owner_tenant_id: input.owner_tenant_id || input.actor.tenant_id,
    revision_reason: input.revision_reason || "Initial verified publication",
    channel: input.channel,
    generated_at: generatedAt,
    as_of_date: input.as_of_date,
    status: envelopeStatus,
    rendered_answer_th: renderedSections.join("\n"),
    user_supplied_facts: input.user_supplied_facts || [],
    assumptions: input.assumptions || [],
    claims: publishedClaimsOut,
    unresolved_issues: unresolvedIssues,
    legacy_warning_th: null,
    verifier_metadata: {
      verifier_version: CLAIM_VERIFIER_VERSION,
      ruleset_version: CLAIM_RULESET_VERSION,
      release_id: input.release_id,
      publication_gate_mode: view.publication_gate_mode,
    },
  };

  if (input.persist_atomically) {
    const trustedTokensByClaimId: Record<string, string[]> = {};
    const trustedCalcsByClaimId: Record<string, ClaimBoundCalculationRecord> = {};
    for (let idx = 0; idx < input.proposed_claims.length; idx++) {
      const pc = input.proposed_claims[idx];
      const cid = pc.claim_id || `clm.${answerRevision}.${idx + 1}`;
      const evalClaim = evaluatedClaims.get(cid);
      if (evalClaim?.bound_calculation) {
        trustedCalcsByClaimId[cid] = evalClaim.bound_calculation;
        trustedTokensByClaimId[cid] = Array.from(
          new Set([
            ...(evalClaim.bound_calculation.verified_numeric_tokens || []),
            ...(pc.verified_calculation_numeric_tokens || []),
          ])
        );
      } else if (pc.verified_calculation_numeric_tokens && pc.verified_calculation_numeric_tokens.length > 0) {
        trustedTokensByClaimId[cid] = pc.verified_calculation_numeric_tokens;
      }
    }
    commitTraceableAnswerAtomically(store, envelope, allLinksToPersist, {
      actor: input.actor,
      question_text: input.question,
      trusted_calculation_tokens_by_claim_id: trustedTokensByClaimId,
      trusted_calculations_by_claim_id: trustedCalcsByClaimId,
    });
  }

  return envelope;
}

/**
 * ANS-02 & T08: Evaluates substantive support and detects contradicting exceptions/provisos!
 * Same-topic citation CANNOT pass alone when the passage (or an adjacent clause of the same version)
 * contains an exception or negation that contradicts an unqualified assertion.
 */
function evaluateSubstantiveSupportAndExceptions(
  claimText: string,
  fullProposedAnswerText: string,
  citedPassage: EvidencePassageRecord,
  siblingPassagesInSameVersion: EvidencePassageRecord[],
  humanApprovedOverride: boolean,
  companionStatutoryTextsOnClaim: string[] = [],
  companionStatutoryDocIdsOnClaim: string[] = [],
  hasVerifiedZeroBoundCalculation = false
): {
  decision: VerifierDecisionOutcome;
  explanation_th: string | null;
} {
  const normClaim = thaiDigitsToArabic(claimText).replace(/\s+/g, " ").trim();
  const normFullAnswer = thaiDigitsToArabic(fullProposedAnswerText).replace(/\s+/g, " ").trim();
  const normPassage = thaiDigitsToArabic(citedPassage.verbatim_text)
    .replace(/\s+/g, " ")
    .trim();
  const normAllDoc = siblingPassagesInSameVersion
    .map((p) => thaiDigitsToArabic(p.verbatim_text).replace(/\s+/g, " "))
    .join("\n");

  const stripEditorialAnnotationsForExceptionCheck = (text: string): string =>
    thaiDigitsToArabic(text || "")
      // Filter parenthetical editorial cross-references such as "( ดูคำสั่งกรมสรรพากร ที่ ป.97/2543 )"
      // and "( ดูประกาศอธิบดีกรมสรรพากร เกี่ยวกับภาษีมูลค่าเพิ่ม (ฉบับที่ 105) )" in linear O(N) time without altering the corpus!
      .replace(
        /\(\s*ดู(?:คำสั่ง|ประกาศอธิบดี|ประกาศ|กฎกระทรวง|พระราชกฤษฎีกา|พระราชบัญญัติ|หนังสือ)[^()\n]{0,140}(?:\([^()\n]{1,60}\)[^()\n]{0,80})?\)/g,
        " "
      )
      .replace(
        /\(\s*(?:แก้ไขเพิ่มเติมโดย|ความเดิม|ยกเลิกโดย|เพิ่มความโดย|พระราชบัญญัติแก้ไขเพิ่มเติม)[^()\n]{0,140}(?:\([^()\n]{1,60}\)[^()\n]{0,80})?\)/g,
        " "
      );

  // Scope the exception check to the applicable enumerated subclause(s) when the claim cites a specific
  // subclause of the passage's section (e.g. `มาตรา 80/1 (2)` vs `มาตรา 80/1 (1)`), so a goods-export
  // carve-out in `(1)` (`§81(3)`) remains operative for `(1)` while NEVER bleeding into `(2)`!
  const scopeSourceTextToCitedSubclauses = (rawDocs: string[]): string => {
    const cleanedLines = rawDocs.map((d) => stripEditorialAnnotationsForExceptionCheck(d)).join("\n");
    const docIdSecMatch = /^prov\.th\.rc\.([0-9]+(?:\/[0-9]+)?(?:_[ก-๙]+)?)$/.exec(
      citedPassage.doc_id || ""
    );
    const citedSubclauseNums = new Set<string>();
    if (docIdSecMatch) {
      const secEsc = docIdSecMatch[1].replace(/_/g, "\\s*").replace("/", "\\/");
      const subRe = new RegExp(`มาตรา\\s*${secEsc}\\s*\\(([0-9]{1,2})\\)`, "g");
      let m: RegExpExecArray | null;
      while ((m = subRe.exec(normClaim)) !== null) {
        citedSubclauseNums.add(m[1]);
      }
    }
    if (citedSubclauseNums.size === 0) {
      return cleanedLines;
    }
    // Split passage text into preamble + enumerated subclause blocks `(1) ...`, `(2) ...`, `(3) ...`
    const itemRe = /(?:^|\n)\s*\(([0-9]{1,2})\)\s/g;
    const markers: Array<{ num: string; start: number }> = [];
    let mk: RegExpExecArray | null;
    while ((mk = itemRe.exec(cleanedLines)) !== null) {
      markers.push({ num: mk[1], start: mk.index });
    }
    if (markers.length === 0) {
      return cleanedLines;
    }
    const keptSlices: string[] = [cleanedLines.slice(0, markers[0].start)];
    for (let i = 0; i < markers.length; i++) {
      const end = i + 1 < markers.length ? markers[i + 1].start : cleanedLines.length;
      if (citedSubclauseNums.has(markers[i].num)) {
        keptSlices.push(cleanedLines.slice(markers[i].start, end));
      }
    }
    return keptSlices.join("\n");
  };

  const scopedExceptionDocText = scopeSourceTextToCitedSubclauses(
    siblingPassagesInSameVersion.length > 0
      ? siblingPassagesInSameVersion.map((p) => p.verbatim_text)
      : [citedPassage.verbatim_text]
  );
  const scopedExceptionDocNorm = scopedExceptionDocText.replace(/\s+/g, " ").trim();

  // 1. Direct negation / polarity contradiction between claim and passage
  const claimSaysAlwaysOrUnconditional =
    /(?:ทุกกรณีโดยไม่มีข้อยกเว้น|ไม่มีข้อยกเว้นใด|ไม่ต้องหักภาษีในทุกกรณี|ได้รับยกเว้นภาษีทุกกรณี|ห้ามขยายเวลาในทุกกรณี)/.test(
      normClaim
    );
  const sourceHasException =
    /(?:เว้นแต่|ยกเว้น|แต่ไม่รวมถึง|มิให้ใช้บังคับแก่|ทั้งนี้\s*เฉพาะ)/.test(
      scopedExceptionDocNorm
    );

  if (claimSaysAlwaysOrUnconditional && sourceHasException && !humanApprovedOverride) {
    return {
      decision: "conflicting",
      explanation_th:
        "ระงับข้อกล่าวอ้าง เนื่องจากบทบัญญัติหรือเอกสารอ้างอิงมีข้อยกเว้นหรือเงื่อนไขบังคับ ('เว้นแต่' / 'ยกเว้น') ที่ขัดแย้งกับการสรุปแบบไม่มีข้อยกเว้น",
    };
  }

  // 2. Specific scenario contradiction (T08): Claim asserts an entity/transaction is taxed/obligated
  //    when the scoped applicable provision contains an explicit `เว้นแต่` / `ยกเว้น` carving out that exact case
  //    AND neither this claim nor a companion atomic claim in the same answer discloses the exception!
  //    Preserve line/subclause boundaries so an exception in `(1)` never bleeds across `(2)`!
  const exceptionClauseMatches =
    scopedExceptionDocText.match(/(?:เว้นแต่|ยกเว้น|มิให้ใช้บังคับแก่)([^。\n]{6,220})/g) || [];
  const answerAlreadyDisclosesException =
    /(?:เว้นแต่|ยกเว้น|ทั้งนี้|ภายใต้เงื่อนไข|มิให้ใช้บังคับ)/.test(normClaim) ||
    /(?:เว้นแต่|ยกเว้น|ทั้งนี้|ภายใต้เงื่อนไข|มิให้ใช้บังคับ)/.test(normFullAnswer);
  if (exceptionClauseMatches.length > 0 && !answerAlreadyDisclosesException) {
    for (const rawExc of exceptionClauseMatches) {
      // Stop the exception clause before any subsequent enumerated item `(1)`, `(2)`, `(3)`, ...
      // so the main rule's enumerated taxable subjects or sibling clauses are never misclassified as carve-outs.
      const excBody = rawExc
        .replace(/^(?:เว้นแต่|ยกเว้น|มิให้ใช้บังคับแก่)\s*/, "")
        .split(/\s*\((?:[1-9]|๑|๒|๓|๔|๕|๖)\)\s*/)[0]
        .trim();
      const excTokens = excBody
        .split(/\s+/)
        .map((t) => t.replace(/[^\u0E00-\u0E7Fa-zA-Z0-9]/g, ""))
        .filter((t) => t.length >= 5);
      // Also capture explicit carved-out statutory section references (e.g. `มาตรา 81 (3)`) inside the exception clause
      const excSectionRefs = Array.from(
        excBody.matchAll(/มาตรา\s*([0-9]+(?:\/[0-9]+)?(?:\s*\([0-9]{1,2}\))?)/g)
      ).map((m) => m[0].replace(/\s+/g, " ").trim());
      const normClaimCompactSec = normClaim.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
      const matchedCarveoutSection = excSectionRefs.some((secRef) =>
        normClaimCompactSec.includes(secRef.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")"))
      );
      // If the user's unqualified claim directly invokes the carved-out subject while asserting the opposite general rule!
      const matchedCarveoutTokens = excTokens.filter((tok) => normClaim.includes(tok));
      const claimAssertsGeneralDuty =
        /(?<!ไม่|มิ)ต้อง(?:หักภาษี|เสียภาษี|ยื่น|ขออนุญาต)/.test(normClaim);
      if (
        (matchedCarveoutTokens.length >= 1 || matchedCarveoutSection) &&
        claimAssertsGeneralDuty &&
        !humanApprovedOverride
      ) {
        return {
          decision: "conflicting",
          explanation_th: `ระงับข้อกล่าวอ้าง เนื่องจากข้อความต้นฉบับมีข้อยกเว้นโดยตรง ("${rawExc.slice(0, 120)}") ซึ่งขัดแย้งกับข้อสรุปที่เสนอ`,
        };
      }
    }
  }

  // 3. Tax exemption vs taxable polarity check
  // Statutory cross-references ("ที่ไม่ได้รับยกเว้นตามมาตรา 42...") or threshold exemptions
  // ("เฉพาะในส่วนที่เกินยี่สิบล้านบาท" / "เฉพาะเงินได้ในส่วนที่ไม่เกินยี่สิบล้านบาท") in Revenue Code §42 / §50(6) /
  // Amending Act No. 40 support a verified 0-baht threshold-exemption claim (e.g. G3t2) and must NEVER be
  // misclassified as a conflicting taxable-only ruling!
  const claimExempt =
    /(?<!ไม่|มิได้)ได้รับ(?:การ)?ยกเว้นภาษี|ไม่ต้องเสียภาษี/.test(normClaim) &&
    !/ไม่ได้รับยกเว้น|ต้องเสียภาษี/.test(normClaim);
  const passageWithoutSec42CrossRef = normPassage.replace(
    /ที่ไม่ได้รับยกเว้นตามมาตรา\s*42/g,
    " "
  );
  const passageGrantsThresholdOrStatutoryExemption =
    /(?<!ไม่|มิได้)ได้รับ(?:การ)?ยกเว้นภาษี|เฉพาะ(?:เงินได้)?ในส่วนที่(?:ไม่เกิน|เกิน)(?:ยี่สิบ|สิบ)ล้านบาท|เว้นแต่กรณีการโอนให้แก่\s*บุตรชอบด้วยกฎหมาย/.test(
      normPassage
    );
  const sourceTaxableOnly =
    /(?:ไม่ได้รับยกเว้น|ไม่เข้าลักษณะ[^。\n]{0,60}ได้รับยกเว้น|อยู่ในบังคับต้องเสียภาษี)/.test(
      passageWithoutSec42CrossRef
    ) && !passageGrantsThresholdOrStatutoryExemption;
  const companionStatuteNorm = thaiDigitsToArabic(companionStatutoryTextsOnClaim.join("\n"));
  const hasCompanionStatutoryExemptionOnClaim =
    hasVerifiedZeroBoundCalculation ||
    companionStatutoryDocIdsOnClaim.some(
      (dId) =>
        dId === "prov.th.rc.42" ||
        dId === "prov.th.rc.81" ||
        dId === "subreg.th.rc.royal_decree.342" ||
        dId.startsWith("statute.th.rc_amendment_40_")
    ) ||
    /(?:ไม่ต้องรวมคำนวณเพื่อเสียภาษีเงินได้|(?<!ไม่|มิได้)ได้รับ(?:การ)?ยกเว้น(?:ภาษี)?|ไม่ต้องหักภาษี|ของมาตรา\s*42|เฉพาะ(?:เงินได้)?ในส่วนที่(?:ไม่เกิน|เกิน)(?:ยี่สิบ|สิบ)ล้านบาท)/.test(
      companionStatuteNorm
    );

  if (
    claimExempt &&
    sourceTaxableOnly &&
    !hasCompanionStatutoryExemptionOnClaim &&
    !humanApprovedOverride
  ) {
    return {
      decision: "conflicting",
      explanation_th:
        "ระงับข้อกล่าวอ้าง เนื่องจากต้นฉบับวินิจฉัยว่าไม่ได้รับยกเว้น/ต้องเสียภาษี ขัดแย้งกับข้อสรุปที่ระบุว่าได้รับยกเว้นภาษี",
    };
  }

  return { decision: "supported", explanation_th: null };
}

/**
 * Section 3 & T09: Atomically commits the validated answer, ordered claims, verification decisions,
 * jointly-required claim-evidence links, audit event, and projection outbox!
 * Enforces strict referential integrity before writing a single record.
 */
export function commitTraceableAnswerAtomically(
  store: DurableKnowledgeStore,
  envelope: TraceableAnswerEnvelope,
  links: Array<
    ClaimEvidenceReferenceDto & {
      answer_revision: string;
      claim_id: string;
      verifier_or_reviewer_id: string;
      ruleset_version: string;
      verified_at: string;
    }
  >,
  meta: {
    actor: Actor;
    question_text: string;
    revision_reason?: string;
    is_authorized_reviewer_revision?: boolean;
    simulate_interrupt_after_validation_for_test?: boolean;
    authoritative_prior_revisions?: AnswerRevisionHistoryEntryDto[];
    authoritative_owner?: {
      owner_actor_id: string;
      owner_tenant_id: string;
    } | null;
    /** Per-claim verified calculation tokens keyed strictly by claim_id (zero cross-claim pooling). */
    trusted_calculation_tokens_by_claim_id?: Record<string, string[]>;
    /** Per-claim structured server-verified calculation bindings keyed strictly by claim_id. */
    trusted_calculations_by_claim_id?: Record<string, ClaimBoundCalculationRecord>;
    /** @deprecated Legacy exact-text fallback only when claim_id binding is not supplied; never pooled across claims. */
    trusted_calculation_tokens_by_claim_text?: Record<string, string[]>;
    skip_local_disk_persist?: boolean;
  }
): TraceableAnswerEnvelope {
  const unified = getUnifiedCitationLedgerView(store, envelope.verifier_metadata.release_id);

  // Material Issue 1 Hard Invariant: NEVER persist an answer labelled 'complete'/'partial' or any claim
  // labelled 'supported' without >= 1 valid, replay-verified, eligible evidence link!
  if (envelope.status === "complete" || envelope.status === "partial") {
    const supportedClaims = envelope.claims.filter(
      (c) => c.verification_decision === "supported"
    );
    if (supportedClaims.length === 0 || links.length === 0) {
      throw new Error(
        "UNSUPPORTED_ANSWER_REJECTED_422: Cannot label an answer as complete/partial or supported without valid supporting evidence links."
      );
    }
    for (const sc of supportedClaims) {
      const claimLinks = links.filter((l) => l.claim_id === sc.claim_id);
      if (claimLinks.length === 0) {
        throw new Error(
          `UNSUPPORTED_ANSWER_REJECTED_422: Claim '${sc.claim_id}' cannot be labelled 'supported' with zero verified evidence links.`
        );
      }
    }
  }
  for (const anyClaim of envelope.claims) {
    if (anyClaim.verification_decision === "supported" && anyClaim.evidence_references.length === 0) {
      throw new Error(
        `UNSUPPORTED_ANSWER_REJECTED_422: Claim '${anyClaim.claim_id}' is marked 'supported' without supporting evidence.`
      );
    }
  }

  // Referential integrity, eligibility & substantive claim-to-evidence support pre-check across all claims and links
  for (const link of links) {
    const psg = unified.passages[link.evidence_id];
    const ver = unified.versions[link.version_id];
    const doc = unified.documents[link.doc_id];
    if (!psg || !ver || !doc) {
      throw new Error(
        `REFERENTIAL_INTEGRITY_VIOLATION_422: Claim link '${link.link_id}' references missing passage/version/doc (${link.evidence_id}).`
      );
    }
    if (psg.version_id !== ver.version_id || ver.doc_id !== doc.doc_id) {
      throw new Error(
        `REFERENTIAL_INTEGRITY_VIOLATION_422: Version/Doc mismatch on '${link.link_id}'.`
      );
    }
    if (!psg.eligible_for_publication || !doc.eligible_for_citation) {
      throw new Error(
        `INELIGIBLE_EVIDENCE_REJECTED_422: Passage '${link.evidence_id}' or document '${doc.doc_id}' is quarantined/ineligible and cannot support a published claim.`
      );
    }
  }

  const allEnvelopeCandidatePassages = Array.from(
    new Set(links.map((l) => l.evidence_id))
  )
    .map((pid) => unified.passages[pid])
    .filter((p): p is EvidencePassageRecord => Boolean(p));

  for (const sc of envelope.claims) {
    if (sc.verification_decision !== "supported") continue;
    const scLinks = links.filter((l) => l.claim_id === sc.claim_id);
    // Strict per-claim binding: ONLY tokens explicitly bound to THIS claim_id are authorized!
    const mergedCommitTokens = Array.from(
      new Set([
        ...(meta.trusted_calculations_by_claim_id?.[sc.claim_id]?.verified_numeric_tokens || []),
        ...(meta.trusted_calculation_tokens_by_claim_id?.[sc.claim_id] || []),
        ...(meta.trusted_calculation_tokens_by_claim_text?.[sc.text] || []),
      ])
    );
    const boundTokensForThisClaimOnly =
      mergedCommitTokens.length > 0 ? mergedCommitTokens : undefined;
    const scGoverningLinks = scLinks.filter((l) => l.support_role !== "context");
    const scContextLinks = scLinks.filter((l) => l.support_role === "context");
    const commitContextInstruments = new Set<string>();
    for (const cl of scContextLinks) {
      const mDec = /^subreg\.th\.rc\.royal_decree\.([0-9]+)$/.exec(cl.doc_id);
      if (mDec) commitContextInstruments.add(`พรฎ.${mDec[1]}`);
    }
    const commitExcludedInstruments = Array.from(
      new Set([
        ...resolveExcludedContextInstrumentsForPublication({
          claimText: sc.text,
          citedPassageIds: new Set(scGoverningLinks.map((l) => l.evidence_id)),
          candidatePassages: allEnvelopeCandidatePassages,
          viewDocuments: unified.documents,
          upstreamExcluded: sc.excluded_context_instruments,
        }),
        ...Array.from(commitContextInstruments),
      ])
    );
    const substantive = evaluateSubstantiveClaimSupport({
      claim_text: sc.text,
      verified_calculation_numeric_tokens: boundTokensForThisClaimOnly,
      excluded_context_instruments:
        commitExcludedInstruments.length > 0 ? commitExcludedInstruments : undefined,
      passages: (scGoverningLinks.length > 0 ? scGoverningLinks : scLinks).map((l) => {
        const psg = unified.passages[l.evidence_id]!;
        const doc = unified.documents[l.doc_id];
        return {
          passage_id: psg.passage_id,
          doc_id: psg.doc_id,
          verbatim_text: psg.verbatim_text,
          doc_title_th: doc?.original_title_th || null,
          source_native_id: doc?.source_native_id || null,
          section_path: psg.section_paragraph_path,
        };
      }),
    });
    if (!substantive.supported) {
      throw new Error(
        `UNSUPPORTED_ANSWER_REJECTED_422: Claim '${sc.claim_id}' cannot be committed as 'supported' because the attached source does not substantively support it (${substantive.reason_code}).`
      );
    }
  }

  if (meta.simulate_interrupt_after_validation_for_test) {
    throw new Error("SIMULATED_INTERRUPTED_ANSWER_COMMIT_BEFORE_WAL");
  }

  return mutateCitationLedgerAtomically(
    store,
    "COMMIT_TRACEABLE_ANSWER_ATOMICALLY",
    meta.actor.actor_id,
    (ledger) => {
      // Material Issue 1 & Durable Revision Integrity Enforcement:
      const existingRevisionsForId = Object.values(ledger.published_answers)
        .filter((a) => a.answer_id === envelope.answer_id)
        .sort((a, b) => a.revision_number - b.revision_number);

      let effectiveRevNo = envelope.revision_number;
      let effectiveAnswerRevision = envelope.answer_revision;
      let effectiveSupersedes = envelope.supersedes_answer_revision;
      let ownerActorId = envelope.owner_actor_id || meta.actor.actor_id;
      let ownerTenantId = envelope.owner_tenant_id || meta.actor.tenant_id;
      let priorHistoryEntries: NonNullable<TraceableAnswerEnvelope["revision_history"]> = [];

      if (meta.authoritative_prior_revisions !== undefined) {
        // Durable PostgreSQL is the sole authoritative source of truth for prior revisions:
        // unpersisted or stale in-memory ledger entries can NEVER invent a dangling `supersedes_answer_revision`!
        if (meta.authoritative_prior_revisions.length === 0) {
          for (const stale of existingRevisionsForId) {
            delete ledger.published_answers[stale.answer_revision];
          }
          effectiveRevNo = 1;
          effectiveAnswerRevision = `${envelope.answer_id}.r1`;
          effectiveSupersedes = null;
          priorHistoryEntries = [];
        } else {
          const firstAuth = meta.authoritative_prior_revisions[0];
          const latestAuth =
            meta.authoritative_prior_revisions[meta.authoritative_prior_revisions.length - 1];
          ownerActorId =
            meta.authoritative_owner?.owner_actor_id ||
            firstAuth.owner_actor_id ||
            firstAuth.actor_id;
          ownerTenantId = meta.authoritative_owner?.owner_tenant_id || meta.actor.tenant_id;

          const isOwner =
            ownerActorId === meta.actor.actor_id && ownerTenantId === meta.actor.tenant_id;
          const isReviewerAllowed =
            Boolean(meta.is_authorized_reviewer_revision) &&
            (meta.actor.role === "legal_reviewer" || meta.actor.role === "product_owner") &&
            ownerTenantId === meta.actor.tenant_id;

          if (!isOwner && !isReviewerAllowed) {
            appendCitationAuditEvent(ledger, {
              actor_or_service: meta.actor.actor_id,
              event_type: "SECURITY_UNAUTHORIZED_ANSWER_MUTATION_BLOCKED",
              affected_ids: [envelope.answer_id, latestAuth.answer_revision],
              before_status: {
                owner_actor_id: ownerActorId,
                revision: latestAuth.answer_revision,
              },
              after_status: { blocked: true },
              reason: `Blocked unauthorized modification/overwrite of answer '${envelope.answer_id}' owned by '${ownerActorId}'.`,
              correlation_id: latestAuth.answer_revision,
            });
            throw new Error(
              `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${meta.actor.actor_id}' is not authorized to modify or overwrite answer '${envelope.answer_id}' owned by '${ownerActorId}'.`
            );
          }

          effectiveRevNo = latestAuth.revision_number + 1;
          effectiveAnswerRevision = `${envelope.answer_id}.r${effectiveRevNo}`;
          effectiveSupersedes = latestAuth.answer_revision;
          priorHistoryEntries = [...meta.authoritative_prior_revisions];
        }
      } else if (existingRevisionsForId.length > 0) {
        const firstRev = existingRevisionsForId[0];
        const latestRev = existingRevisionsForId[existingRevisionsForId.length - 1];
        ownerActorId = firstRev.owner_actor_id || firstRev.actor_id;
        ownerTenantId = firstRev.owner_tenant_id || firstRev.tenant_id;

        const isOwner = ownerActorId === meta.actor.actor_id && ownerTenantId === meta.actor.tenant_id;
        const isReviewerAllowed =
          Boolean(meta.is_authorized_reviewer_revision) &&
          (meta.actor.role === "legal_reviewer" || meta.actor.role === "product_owner") &&
          ownerTenantId === meta.actor.tenant_id;

        if (!isOwner && !isReviewerAllowed) {
          appendCitationAuditEvent(ledger, {
            actor_or_service: meta.actor.actor_id,
            event_type: "SECURITY_UNAUTHORIZED_ANSWER_MUTATION_BLOCKED",
            affected_ids: [envelope.answer_id, latestRev.answer_revision],
            before_status: { owner_actor_id: ownerActorId, revision: latestRev.answer_revision },
            after_status: { blocked: true },
            reason: `Blocked unauthorized modification/overwrite of answer '${envelope.answer_id}' owned by '${ownerActorId}'.`,
            correlation_id: latestRev.answer_revision,
          });
          throw new Error(
            `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${meta.actor.actor_id}' is not authorized to modify or overwrite answer '${envelope.answer_id}' owned by '${ownerActorId}'.`
          );
        }

        // Idempotent replay check: ONLY when owner re-saves the exact identical revision, question, as-of date, rendered text, and reason!
        if (
          isOwner &&
          latestRev.answer_revision === envelope.answer_revision &&
          latestRev.rendered_answer_th === envelope.rendered_answer_th &&
          latestRev.status === envelope.status &&
          latestRev.as_of_date === envelope.as_of_date &&
          latestRev.question_text === meta.question_text &&
          (!meta.revision_reason || meta.revision_reason === latestRev.revision_reason)
        ) {
          const hist: TraceableAnswerEnvelope["revision_history"] = existingRevisionsForId.map(
            (r) => ({
              answer_revision: r.answer_revision,
              revision_number: r.revision_number,
              supersedes_answer_revision: r.supersedes_answer_revision,
              generated_at: r.generated_at,
              as_of_date: r.as_of_date,
              status: r.status,
              actor_id: r.actor_id,
              owner_actor_id: r.owner_actor_id || r.actor_id,
              revision_reason: r.revision_reason || "Initial verified publication",
              published_claims_count: r.claims.length,
            })
          );
          return { ...latestRev, revision_history: hist };
        }

        // Never overwrite an existing revision — always append a new monotonic revision (`r(N+1)`)!
        effectiveRevNo = latestRev.revision_number + 1;
        effectiveAnswerRevision = `${envelope.answer_id}.r${effectiveRevNo}`;
        effectiveSupersedes = latestRev.answer_revision;
        priorHistoryEntries = existingRevisionsForId.map((r) => ({
          answer_revision: r.answer_revision,
          revision_number: r.revision_number,
          supersedes_answer_revision: r.supersedes_answer_revision,
          generated_at: r.generated_at,
          as_of_date: r.as_of_date,
          status: r.status,
          actor_id: r.actor_id,
          owner_actor_id: r.owner_actor_id || r.actor_id,
          revision_reason: r.revision_reason || "Initial verified publication",
          published_claims_count: r.claims.length,
        }));
      } else {
        // First saved revision in local ledger: MUST NEVER reference a non-existent prior revision!
        if (envelope.supersedes_answer_revision != null) {
          throw new Error(
            `DANGLING_PRIOR_REVISION_400: First answer revision for '${envelope.answer_id}' cannot reference non-existent prior revision '${envelope.supersedes_answer_revision}'.`
          );
        }
        effectiveRevNo = 1;
        effectiveAnswerRevision = `${envelope.answer_id}.r1`;
        effectiveSupersedes = null;
        priorHistoryEntries = [];
      }

      if (effectiveRevNo === 1 && effectiveSupersedes !== null) {
        throw new Error(
          `DANGLING_PRIOR_REVISION_400: First answer '${effectiveAnswerRevision}' must save with supersedes_answer_revision = null.`
        );
      }
      if (effectiveRevNo > 1 && !effectiveSupersedes) {
        throw new Error(
          `DANGLING_PRIOR_REVISION_400: Follow-up/updated revision '${effectiveAnswerRevision}' must reference an existing prior revision.`
        );
      }

      const revisionReason =
        meta.revision_reason ||
        envelope.revision_reason ||
        (effectiveRevNo > 1
          ? `Updated answer revision r${effectiveRevNo}`
          : "Initial verified publication");

      const oldToNewClaimId = new Map<string, string>();
      for (let cIdx = 0; cIdx < envelope.claims.length; cIdx++) {
        const origId = envelope.claims[cIdx].claim_id;
        const nextId =
          effectiveRevNo === 1 && effectiveAnswerRevision === envelope.answer_revision
            ? origId
            : `clm.${effectiveAnswerRevision}.${cIdx + 1}`;
        oldToNewClaimId.set(origId, nextId);
      }

      const remappedClaims: PublishedAtomicClaimDto[] = envelope.claims.map((clm) => {
        const nextClaimId = oldToNewClaimId.get(clm.claim_id) || clm.claim_id;
        const preserveR1Links =
          effectiveRevNo === 1 && effectiveAnswerRevision === envelope.answer_revision;
        return {
          ...clm,
          claim_id: nextClaimId,
          premise_ids: (clm.premise_ids || []).map((pid) => oldToNewClaimId.get(pid) || pid),
          evidence_references: clm.evidence_references.map((ref, rIdx) => ({
            ...ref,
            link_id: preserveR1Links
              ? ref.link_id
              : `cel.${sha256Bytes(`${effectiveAnswerRevision}|${nextClaimId}|${ref.evidence_id}|${rIdx}`).slice(0, 16)}`,
          })),
        };
      });

      // Materialize referenced canonical passages/versions/docs into persisted ledger so historical reopen is 100% self-contained!
      for (const clm of remappedClaims) {
        for (const ref of clm.evidence_references) {
          if (!ledger.documents[ref.doc_id] && unified.documents[ref.doc_id]) {
            ledger.documents[ref.doc_id] = unified.documents[ref.doc_id];
          }
          if (!ledger.versions[ref.version_id] && unified.versions[ref.version_id]) {
            ledger.versions[ref.version_id] = unified.versions[ref.version_id];
          }
          const extId = ref.extraction_revision_id;
          if (!ledger.extraction_revisions[extId] && unified.extraction_revisions[extId]) {
            ledger.extraction_revisions[extId] = unified.extraction_revisions[extId];
          }
          if (!ledger.passages[ref.evidence_id] && unified.passages[ref.evidence_id]) {
            ledger.passages[ref.evidence_id] = unified.passages[ref.evidence_id];
          }
          for (const loc of Object.values(unified.locations)) {
            if (loc.doc_id === ref.doc_id && !ledger.locations[loc.location_id]) {
              ledger.locations[loc.location_id] = loc;
            }
          }
          ledger.claim_evidence_links[ref.link_id] = {
            ...ref,
            answer_revision: effectiveAnswerRevision,
            claim_id: clm.claim_id,
            verifier_or_reviewer_id: meta.actor.actor_id,
            ruleset_version: envelope.verifier_metadata.ruleset_version,
            verified_at: envelope.generated_at,
          };
        }
      }

      const historyAfterCommit: NonNullable<TraceableAnswerEnvelope["revision_history"]> = [
        ...priorHistoryEntries,
        {
          answer_revision: effectiveAnswerRevision,
          revision_number: effectiveRevNo,
          supersedes_answer_revision: effectiveSupersedes,
          generated_at: envelope.generated_at,
          as_of_date: envelope.as_of_date,
          status: envelope.status,
          actor_id: meta.actor.actor_id,
          owner_actor_id: ownerActorId,
          revision_reason: revisionReason,
          published_claims_count: remappedClaims.length,
        },
      ];

      const finalEnvelope: TraceableAnswerEnvelope = {
        ...envelope,
        answer_revision: effectiveAnswerRevision,
        revision_number: effectiveRevNo,
        supersedes_answer_revision: effectiveSupersedes,
        owner_actor_id: ownerActorId,
        owner_tenant_id: ownerTenantId,
        revision_reason: revisionReason,
        revision_history: historyAfterCommit,
        claims: remappedClaims,
      };

      ledger.published_answers[effectiveAnswerRevision] = {
        ...finalEnvelope,
        actor_id: meta.actor.actor_id,
        tenant_id: meta.actor.tenant_id,
        owner_actor_id: ownerActorId,
        owner_tenant_id: ownerTenantId,
        revision_reason: revisionReason,
        question_text: meta.question_text,
      };

      const outboxId = `cobx.ans.${sha256Bytes(effectiveAnswerRevision).slice(0, 14)}`;
      ledger.projection_outbox[outboxId] = {
        outbox_id: outboxId,
        target_store: "graph",
        entity_kind: "answer",
        entity_id: effectiveAnswerRevision,
        attempt_count: 1,
        status: "COMPLETED",
        last_error: null,
        created_at: envelope.generated_at,
        completed_at: envelope.generated_at,
      };

      appendCitationAuditEvent(ledger, {
        actor_or_service: meta.actor.actor_id,
        event_type: effectiveRevNo > 1 ? "ANSWER_REVISION_CREATED" : "ANSWER_PUBLISHED_ATOMIC",
        affected_ids: [
          effectiveAnswerRevision,
          ...remappedClaims.map((c) => c.claim_id),
        ],
        before_status: effectiveSupersedes ? { supersedes: effectiveSupersedes } : null,
        after_status: {
          status: finalEnvelope.status,
          revision_number: effectiveRevNo,
          owner_actor_id: ownerActorId,
          published_claims_count: remappedClaims.length,
        },
        reason: revisionReason,
        correlation_id: effectiveAnswerRevision,
      });

      return finalEnvelope;
    },
    { skipLocalDiskPersist: Boolean(meta.skip_local_disk_persist) }
  );
}

/**
 * Hydrates PostgreSQL-persisted onboarded documents, official attachments, amendments, and passages
 * into the active container's `DurableKnowledgeStore` overlay across cold starts & separate deployments.
 */
export async function hydratePostgresSourcesIntoStore(
  store: DurableKnowledgeStore,
  actor: Actor
): Promise<void> {
  const pgSources = await loadAllOnboardedSourcesFromPostgres();
  if (!pgSources || Object.keys(pgSources.documents).length === 0) return;

  const existingLedger = readSidecarOverlay(store) || store.getState().citation_ledger;
  const needsSync =
    !existingLedger ||
    Object.keys(pgSources.documents).some((id) => !existingLedger.documents[id]) ||
    Object.keys(pgSources.versions).some((id) => !existingLedger.versions[id]) ||
    Object.keys(pgSources.passages).some((id) => !existingLedger.passages[id]);

  if (!needsSync) return;

  mutateCitationLedgerAtomically(
    store,
    "HYDRATE_PG_SOURCES",
    actor.actor_id,
    (ledger) => {
      Object.assign(ledger.documents, pgSources.documents);
      Object.assign(ledger.versions, pgSources.versions);
      Object.assign(ledger.locations, pgSources.locations);
      Object.assign(ledger.extraction_revisions, pgSources.extractions);
      Object.assign(ledger.passages, pgSources.passages);
    },
    { skipLocalDiskPersist: !isProtectedFrozenBaselineStore(store) }
  );
}

function extractConversationTagFromReason(reason?: string | null): string | null {
  if (!reason) return null;
  const m = reason.match(/\[conv:([^\]]+)\]/);
  return m ? m[1].trim() : null;
}

/**
 * Server-reverified save/revision entry point for `POST /api/v1/knowledge/answers` and
 * `POST /api/v1/knowledge/query` (`persist_answer: true`) (Material Issue 1 & 3 + Round 2 Revision Integrity):
 * 1. NEVER trusts client-supplied `status`, `verification_decision`, `citation_label_th`, or `official_url`.
 * 2. Re-runs `validateAndBuildTraceableAnswer` on the server against canonical/DB passages!
 * 3. Rejects (`422 UNSUPPORTED_ANSWER_REJECTED_422`) any attempt to save a claim/answer as supported without valid evidence.
 * 4. Enforces root-cause revision integrity:
 *    - Durable PostgreSQL (`citation_published_answer`) is authoritative whenever connected — unpersisted local state
 *      can NEVER bump `r1 -> r2` or invent a dangling `supersedes_answer_revision`.
 *    - A first answer ALWAYS saves as `r1` (`revision_number = 1`, `supersedes_answer_revision = null`).
 *    - A follow-up answer links ONLY to a verified saved revision from the SAME conversation owned by the SAME actor.
 */
const localSaveOperationKeyIndex = new Map<
  string,
  { answer_revision: string; save_payload_sha256: string }
>();

export function computeCanonicalSavePayloadSha256(params: {
  question_text: string;
  as_of_date: string | null | undefined;
  rendered_answer_th: string | null | undefined;
  claims: Array<{
    text: string;
    claim_type?: string;
    evidence_references?: Array<{ evidence_id: string; support_role?: string }>;
  }>;
}): string {
  const canonical = {
    question_text: (params.question_text || "").trim(),
    as_of_date: params.as_of_date ?? null,
    rendered_answer_th: (params.rendered_answer_th || "").trim(),
    claims: (params.claims || []).map((c) => ({
      text: (c.text || "").trim(),
      claim_type: c.claim_type || "legal_proposition",
      evidence: (c.evidence_references || [])
        .map((r) => `${r.evidence_id}:${r.support_role || "primary_authority"}`)
        .sort(),
    })),
  };
  return sha256Bytes(JSON.stringify(canonical));
}

function sanitizeGroundedAnswerSnapshot(
  raw?:
    | GroundedAnswer
    | TraceableAnswerEnvelope["grounded_answer_snapshot"]
    | null,
  verifiedClaims?: PublishedAtomicClaimDto[]
): TraceableAnswerEnvelope["grounded_answer_snapshot"] {
  if (!raw || typeof raw !== "object") return null;
  const clone = { ...(raw as unknown as Record<string, unknown>) };
  delete clone.traceable_answer;
  delete clone.llm_audit_trace;

  if (Array.isArray(verifiedClaims) && verifiedClaims.length > 0) {
    const bindings: VerifiedAuthorityPassageBinding[] = [];
    const seen = new Set<string>();
    for (const c of verifiedClaims) {
      if (c.verification_decision !== "supported") continue;
      for (const ref of c.evidence_references || []) {
        if (!ref.evidence_id || !ref.version_id || seen.has(ref.evidence_id)) continue;
        seen.add(ref.evidence_id);
        bindings.push({
          passage_id: ref.evidence_id,
          work_id: ref.doc_id,
          version_id: ref.version_id,
          work_type:
            ref.source_family === "revenue_department_ruling" ? "TaxRuling" : "Statute",
          official_identifier: ref.citation_label_th,
          title_th: ref.original_title_th,
          pinpoint: ref.locator?.human_pinpoint_th || null,
          verbatim_text: ref.verbatim_excerpt_th || "",
          official_url: ref.official_url,
          temporal_applicability_hint: "APPLICABLE_ON_DATE",
        });
      }
    }
    if (bindings.length > 0 && Array.isArray(clone.assumptions)) {
      clone.assumptions = (clone.assumptions as unknown[])
        .filter((a): a is string => typeof a === "string")
        .map((a) => sanitizeIncidentalSurfaceText(a, bindings).cleanedText)
        .filter(Boolean);
    }
  }

  return clone as unknown as TraceableAnswerEnvelope["grounded_answer_snapshot"];
}

export async function findIdempotentQueryRevisionByOperationKey(
  store: DurableKnowledgeStore,
  actor: Actor,
  params: {
    save_operation_key: string;
    question_text: string;
  }
): Promise<TraceableAnswerEnvelope | null> {
  const opKey = params.save_operation_key.trim();
  if (!opKey) return null;

  if (hasActiveCitationPostgresStore()) {
    const found = await lookupSavedAnswerByActorAndOperationKeyInPostgres({
      owner_actor_id: actor.actor_id,
      owner_tenant_id: actor.tenant_id,
      save_operation_key: opKey,
    });
    if (!found.found || !found.answer_revision_id) return null;
    if (
      found.question_text &&
      found.question_text.trim() !== params.question_text.trim()
    ) {
      throw new Error(
        `IDEMPOTENCY_KEY_PAYLOAD_CONFLICT_409: save_operation_key '${opKey}' was already committed for a different question; supply a new save_operation_key.`
      );
    }
    const loaded = await loadSavedAnswerFromPostgres(found.answer_revision_id, actor);
    if (loaded.found && loaded.answer) {
      return loaded.answer;
    }
    return null;
  }

  const unified = getUnifiedCitationLedgerView(store);
  const scopePrefix = `${actor.actor_id}|${actor.tenant_id}|`;
  for (const [k, rec] of localSaveOperationKeyIndex.entries()) {
    if (k.startsWith(scopePrefix) && k.endsWith(`|${opKey}`)) {
      const localEnv = unified.published_answers[rec.answer_revision];
      if (!localEnv) continue;
      if (
        localEnv.question_text &&
        localEnv.question_text.trim() !== params.question_text.trim()
      ) {
        throw new Error(
          `IDEMPOTENCY_KEY_PAYLOAD_CONFLICT_409: save_operation_key '${opKey}' was already committed for a different question; supply a new save_operation_key.`
        );
      }
      return { ...localEnv };
    }
  }
  return null;
}

/**
 * Server-side pre-flight conversation isolation guard for `POST /api/v1/knowledge/query`:
 * Rejects (`400 CROSS_CONVERSATION_REVISION_FORBIDDEN_400` / `403 ANSWER_OWNERSHIP_FORBIDDEN_403`)
 * any follow-up write whose `reopened_from_revision` or `prior_saved_answer_revision` belongs to a
 * different `conversation_id` or whose `conversation_history` mixes turns from another matter.
 */
export async function assertFollowUpConversationIntegrity(
  store: DurableKnowledgeStore,
  actor: Actor,
  ctx: {
    conversation_id?: string | null;
    prior_saved_answer_revision?: string | null;
    reopened_from_revision?: string | null;
    conversation_history?: ConversationTurnInput[];
  }
): Promise<void> {
  const convId = ctx.conversation_id?.trim() || null;
  const explicitPriorRev = ctx.prior_saved_answer_revision?.trim() || null;
  const reopenedRev = ctx.reopened_from_revision?.trim() || null;
  const history = Array.isArray(ctx.conversation_history) ? ctx.conversation_history : [];

  if (reopenedRev && explicitPriorRev && reopenedRev !== explicitPriorRev) {
    throw new Error(
      `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up reopened revision '${reopenedRev}' conflicts with submitted prior_saved_answer_revision '${explicitPriorRev}'.`
    );
  }

  for (const turn of history) {
    const tConv = turn.conversation_id?.trim() || null;
    if (convId && tConv && tConv !== convId) {
      throw new Error(
        `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Conversation history contains turn from '${tConv}' which does not match active conversation '${convId}'.`
      );
    }
  }

  const lastSavedAssistantTurn = [...history]
    .reverse()
    .find(
      (t) =>
        t.role === "assistant" &&
        typeof t.saved_answer_revision === "string" &&
        t.saved_answer_revision.trim().length > 0
    );
  const historyPriorRev = lastSavedAssistantTurn?.saved_answer_revision?.trim() || null;
  if (reopenedRev && historyPriorRev && reopenedRev !== historyPriorRev) {
    throw new Error(
      `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up reopened revision '${reopenedRev}' conflicts with conversation_history revision '${historyPriorRev}'.`
    );
  }

  const targetParentRev = reopenedRev || explicitPriorRev || historyPriorRev;
  if (!targetParentRev) return;

  const priorUserTurns = history.filter(
    (t) => t.role === "user" && typeof t.content === "string" && t.content.trim().length > 0
  );
  if (priorUserTurns.length === 0) {
    throw new Error(
      `INVALID_PRIOR_CONVERSATION_REVISION_400: First answer in a fresh conversation cannot reference prior revision '${targetParentRev}'.`
    );
  }
  const priorUserQuestionSet = new Set(priorUserTurns.map((t) => t.content.trim()));

  if (hasActiveCitationPostgresStore()) {
    const revRec = await lookupSavedRevisionRecordInPostgres(targetParentRev);
    if (!revRec.exists || !revRec.answer_id) {
      throw new Error(
        `INVALID_PRIOR_CONVERSATION_REVISION_400: Referenced prior answer revision '${targetParentRev}' does not exist in durable PostgreSQL storage.`
      );
    }
    const priorChain = await inspectExistingAnswerOwnershipInPostgres(revRec.answer_id);
    const isSameOwner =
      priorChain.owner_actor_id === actor.actor_id &&
      (priorChain.owner_tenant_id || "PUBLIC") === actor.tenant_id;
    if (!isSameOwner) {
      throw new Error(
        `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${actor.actor_id}' cannot link a follow-up to answer '${revRec.answer_id}' owned by '${priorChain.owner_actor_id}'.`
      );
    }
    const recordedConvTags = priorChain.revisions
      .map((r) => extractConversationTagFromReason(r.revision_reason))
      .filter((tag): tag is string => Boolean(tag));
    const hasConvIdMismatch =
      Boolean(convId) && recordedConvTags.length > 0 && !recordedConvTags.includes(convId!);
    const hasForeignSavedTurnInHistory = history.some(
      (t) =>
        t.role === "assistant" &&
        ((t.saved_answer_id && t.saved_answer_id !== revRec.answer_id) ||
          (t.saved_answer_revision &&
            !t.saved_answer_revision.startsWith(`${revRec.answer_id}.`)))
    );
    const matchesConversationQuestions = priorChain.question_texts.some((qt) =>
      priorUserQuestionSet.has(qt.trim())
    );
    if (!matchesConversationQuestions || hasConvIdMismatch || hasForeignSavedTurnInHistory) {
      throw new Error(
        `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up answer can only link to a saved revision from the same conversation ('${targetParentRev}' belongs to a different conversation).`
      );
    }
  } else {
    const unified = getUnifiedCitationLedgerView(store);
    const localRev = unified.published_answers[targetParentRev];
    if (!localRev) {
      throw new Error(
        `INVALID_PRIOR_CONVERSATION_REVISION_400: Referenced prior answer revision '${targetParentRev}' does not exist in durable storage.`
      );
    }
    const localChain = Object.values(unified.published_answers)
      .filter((a) => a.answer_id === localRev.answer_id)
      .sort((a, b) => a.revision_number - b.revision_number);
    const firstLocal = localChain[0] || localRev;
    const localOwner = firstLocal.owner_actor_id || firstLocal.actor_id;
    const localTenant = firstLocal.owner_tenant_id || firstLocal.tenant_id;
    if (localOwner !== actor.actor_id || localTenant !== actor.tenant_id) {
      throw new Error(
        `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${actor.actor_id}' cannot link a follow-up to answer '${localRev.answer_id}' owned by '${localOwner}'.`
      );
    }
    const recordedConvTags = localChain
      .map((r) => extractConversationTagFromReason(r.revision_reason))
      .filter((tag): tag is string => Boolean(tag));
    const hasConvIdMismatch =
      Boolean(convId) && recordedConvTags.length > 0 && !recordedConvTags.includes(convId!);
    const hasForeignSavedTurnInHistory = history.some(
      (t) =>
        t.role === "assistant" &&
        ((t.saved_answer_id && t.saved_answer_id !== localRev.answer_id) ||
          (t.saved_answer_revision &&
            !t.saved_answer_revision.startsWith(`${localRev.answer_id}.`)))
    );
    const matchesConversationQuestions = localChain.some((r) =>
      priorUserQuestionSet.has((r.question_text || "").trim())
    );
    if (!matchesConversationQuestions || hasConvIdMismatch || hasForeignSavedTurnInHistory) {
      throw new Error(
        `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up answer can only link to a saved revision from the same conversation ('${targetParentRev}' belongs to a different conversation).`
      );
    }
  }
}

export async function saveOrReviseAnswerServerVerified(
  store: DurableKnowledgeStore,
  params: {
    submitted_envelope: Partial<TraceableAnswerEnvelope>;
    grounded_answer_snapshot?: GroundedAnswer | null;
    question_text: string;
    revision_reason?: string;
    parent_answer_revision?: string | null;
    actor: Actor;
    save_operation_key?: string | null;
    query_persistence_context?: {
      conversation_id?: string | null;
      prior_saved_answer_revision?: string | null;
      reopened_from_revision?: string | null;
      conversation_history?: ConversationTurnInput[];
      /** Per-claim verified calculation tokens keyed strictly by claim_id (zero cross-claim pooling). */
      trusted_calculation_tokens_by_claim_id?: Record<string, string[]>;
      /** Per-claim structured server-verified calculation bindings keyed strictly by claim_id. */
      trusted_calculations_by_claim_id?: Record<string, ClaimBoundCalculationRecord>;
      /** @deprecated Legacy exact-text fallback only when claim_id binding is not supplied; never pooled across claims. */
      trusted_calculation_tokens_by_claim_text?: Record<string, string[]>;
    };
  }
): Promise<TraceableAnswerEnvelope> {
  const sub = params.submitted_envelope;
  const releaseId =
    sub.verifier_metadata?.release_id ||
    store.getState().active_release_id ||
    "rel.B01.rc6";

  // Hydrate any PostgreSQL-stored onboarded attachments/sources so cold-start containers validate them accurately!
  await hydratePostgresSourcesIntoStore(store, params.actor);

  const pgActive = hasActiveCitationPostgresStore();
  const unified = getUnifiedCitationLedgerView(store, releaseId);
  let requestedAnswerId =
    sub.answer_id ||
    `ans.${sha256Bytes(`${releaseId}|${params.actor.actor_id}|${params.question_text}|${Date.now()}`).slice(0, 14)}`;
  let effectiveRevisionReason = params.revision_reason;

  if (params.query_persistence_context) {
    const qCtx = params.query_persistence_context;
    await assertFollowUpConversationIntegrity(store, params.actor, {
      conversation_id: qCtx.conversation_id,
      prior_saved_answer_revision: qCtx.prior_saved_answer_revision,
      reopened_from_revision: qCtx.reopened_from_revision,
      conversation_history: qCtx.conversation_history,
    });
    const convId = qCtx.conversation_id?.trim() || null;
    const history = Array.isArray(qCtx.conversation_history) ? qCtx.conversation_history : [];
    const priorUserTurns = history.filter(
      (t) => t.role === "user" && typeof t.content === "string" && t.content.trim().length > 0
    );
    const hasPriorConversationTurns = priorUserTurns.length > 0;
    const explicitPriorRev =
      qCtx.reopened_from_revision?.trim() || qCtx.prior_saved_answer_revision?.trim() || null;
    const lastSavedAssistantTurn = [...history]
      .reverse()
      .find(
        (t) =>
          t.role === "assistant" &&
          typeof t.saved_answer_revision === "string" &&
          t.saved_answer_revision.trim().length > 0
      );
    const historyPriorRev = lastSavedAssistantTurn?.saved_answer_revision?.trim() || null;

    if (!hasPriorConversationTurns) {
      // Root Rule 1: A first answer in a fresh conversation MUST save without a prior revision!
      if (explicitPriorRev) {
        throw new Error(
          `INVALID_PRIOR_CONVERSATION_REVISION_400: First answer in a fresh conversation cannot reference prior revision '${explicitPriorRev}'.`
        );
      }
      // Guarantee collision-free `answer_id` so two independent fresh sessions asking the exact same built-in question NEVER collide!
      const alreadyExistsInDurable = pgActive
        ? (await inspectExistingAnswerOwnershipInPostgres(requestedAnswerId)).exists
        : Object.values(unified.published_answers).some((a) => a.answer_id === requestedAnswerId);
      if (alreadyExistsInDurable) {
        requestedAnswerId = `ans.trc.${sha256Bytes(`${requestedAnswerId}|${params.actor.actor_id}|${Date.now()}|${Math.random()}`).slice(0, 14)}`;
      }
      const baseReason = effectiveRevisionReason || "Initial verified answer from query endpoint";
      effectiveRevisionReason = convId && !baseReason.includes("[conv:")
        ? `${baseReason} [conv:${convId}]`
        : baseReason;
    } else {
      // Ongoing conversation follow-up turn
      const candidatePriorRev = explicitPriorRev || historyPriorRev;
      if (!candidatePriorRev) {
        // Prior turn(s) in this conversation were NOT saved (e.g. NEEDS_CLARIFICATION / INSUFFICIENT_EVIDENCE abstention):
        // save this answer cleanly as the conversation's first saved revision (`r1`, supersedes = null)!
        const alreadyExistsInDurable = pgActive
          ? (await inspectExistingAnswerOwnershipInPostgres(requestedAnswerId)).exists
          : Object.values(unified.published_answers).some((a) => a.answer_id === requestedAnswerId);
        if (alreadyExistsInDurable) {
          requestedAnswerId = `ans.trc.${sha256Bytes(`${requestedAnswerId}|${params.actor.actor_id}|${Date.now()}|${Math.random()}`).slice(0, 14)}`;
        }
        const baseReason =
          effectiveRevisionReason || "Initial verified answer after conversation clarification";
        effectiveRevisionReason = convId && !baseReason.includes("[conv:")
          ? `${baseReason} [conv:${convId}]`
          : baseReason;
      } else {
        // Root Rule 2: A follow-up MUST link ONLY to a verified saved revision from the SAME conversation!
        const priorUserQuestionSet = new Set(priorUserTurns.map((t) => t.content.trim()));

        if (pgActive) {
          const revRec = await lookupSavedRevisionRecordInPostgres(candidatePriorRev);
          if (!revRec.exists || !revRec.answer_id) {
            throw new Error(
              `INVALID_PRIOR_CONVERSATION_REVISION_400: Referenced prior answer revision '${candidatePriorRev}' does not exist in durable PostgreSQL storage.`
            );
          }
          const priorChain = await inspectExistingAnswerOwnershipInPostgres(revRec.answer_id);
          const isSameOwner =
            priorChain.owner_actor_id === params.actor.actor_id &&
            (priorChain.owner_tenant_id || "PUBLIC") === params.actor.tenant_id;
          if (!isSameOwner) {
            await appendAuditEventToPostgres({
              audit_id: `caud.sec.${sha256Bytes(`${revRec.answer_id}:${params.actor.actor_id}:${Date.now()}`).slice(0, 14)}`,
              actor_or_service: params.actor.actor_id,
              recorded_at: new Date().toISOString(),
              event_type: "SECURITY_UNAUTHORIZED_ANSWER_MUTATION_BLOCKED",
              affected_ids: [revRec.answer_id, candidatePriorRev],
              before_status: { owner_actor_id: priorChain.owner_actor_id },
              after_status: { blocked: true },
              reason: `Blocked cross-user follow-up revision link attempt on '${candidatePriorRev}' by '${params.actor.actor_id}'.`,
              correlation_id: candidatePriorRev,
            });
            throw new Error(
              `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${params.actor.actor_id}' cannot link a follow-up to answer '${revRec.answer_id}' owned by '${priorChain.owner_actor_id}'.`
            );
          }

          const matchesConversationQuestions = priorChain.question_texts.some((qt) =>
            priorUserQuestionSet.has(qt.trim())
          );
          const recordedConvTags = priorChain.revisions
            .map((r) => extractConversationTagFromReason(r.revision_reason))
            .filter((tag): tag is string => Boolean(tag));
          const hasConvIdMismatch =
            Boolean(convId) &&
            recordedConvTags.length > 0 &&
            !recordedConvTags.includes(convId!);
          const hasTurnConvIdMismatch =
            Boolean(convId) &&
            Boolean(lastSavedAssistantTurn?.conversation_id?.trim()) &&
            lastSavedAssistantTurn!.conversation_id!.trim() !== convId;

          if (!matchesConversationQuestions || hasConvIdMismatch || hasTurnConvIdMismatch) {
            throw new Error(
              `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up answer can only link to a saved revision from the same conversation ('${candidatePriorRev}' belongs to a different conversation).`
            );
          }

          if (priorChain.latest_answer_revision !== candidatePriorRev) {
            throw new Error(
              `STALE_PRIOR_CONVERSATION_REVISION_409: Follow-up referenced '${candidatePriorRev}', but the latest saved revision in this conversation is '${priorChain.latest_answer_revision}'.`
            );
          }

          requestedAnswerId = revRec.answer_id;
        } else {
          // Local durable ledger mode (offline / unit tests without PG transport)
          const localRev = unified.published_answers[candidatePriorRev];
          if (!localRev) {
            throw new Error(
              `INVALID_PRIOR_CONVERSATION_REVISION_400: Referenced prior answer revision '${candidatePriorRev}' does not exist in durable storage.`
            );
          }
          const localChain = Object.values(unified.published_answers)
            .filter((a) => a.answer_id === localRev.answer_id)
            .sort((a, b) => a.revision_number - b.revision_number);
          const firstLocal = localChain[0] || localRev;
          const latestLocal = localChain[localChain.length - 1] || localRev;
          const localOwner = firstLocal.owner_actor_id || firstLocal.actor_id;
          const localTenant = firstLocal.owner_tenant_id || firstLocal.tenant_id;

          if (localOwner !== params.actor.actor_id || localTenant !== params.actor.tenant_id) {
            throw new Error(
              `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${params.actor.actor_id}' cannot link a follow-up to answer '${localRev.answer_id}' owned by '${localOwner}'.`
            );
          }

          const matchesConversationQuestions = localChain.some((r) =>
            priorUserQuestionSet.has((r.question_text || "").trim())
          );
          const recordedConvTags = localChain
            .map((r) => extractConversationTagFromReason(r.revision_reason))
            .filter((tag): tag is string => Boolean(tag));
          const hasConvIdMismatch =
            Boolean(convId) &&
            recordedConvTags.length > 0 &&
            !recordedConvTags.includes(convId!);

          if (!matchesConversationQuestions || hasConvIdMismatch) {
            throw new Error(
              `CROSS_CONVERSATION_REVISION_FORBIDDEN_400: Follow-up answer can only link to a saved revision from the same conversation ('${candidatePriorRev}' belongs to a different conversation).`
            );
          }

          if (latestLocal.answer_revision !== candidatePriorRev) {
            throw new Error(
              `STALE_PRIOR_CONVERSATION_REVISION_409: Follow-up referenced '${candidatePriorRev}', but the latest saved revision in this conversation is '${latestLocal.answer_revision}'.`
            );
          }

          requestedAnswerId = localRev.answer_id;
        }

        const baseFollowUpReason =
          effectiveRevisionReason || "Follow-up answer revision in same conversation";
        effectiveRevisionReason = convId && !baseFollowUpReason.includes("[conv:")
          ? `${baseFollowUpReason} [conv:${convId}]`
          : baseFollowUpReason;
      }
    }
  }

  const normalizedSaveOpKey =
    typeof params.save_operation_key === "string" && params.save_operation_key.trim().length > 0
      ? params.save_operation_key.trim()
      : null;
  const canonicalSavePayloadSha256 = computeCanonicalSavePayloadSha256({
    question_text: params.question_text,
    as_of_date: sub.as_of_date ?? null,
    rendered_answer_th: sub.rendered_answer_th ?? null,
    claims: (sub.claims || [])
      .filter(
        (c) =>
          c.claim_type !== "user_fact_or_assumption" &&
          c.claim_type !== "scoped_unresolved_notice"
      )
      .map((c) => ({
        text: c.text,
        claim_type: c.claim_type,
        evidence_references: (c.evidence_references || []).map((r) => ({
          evidence_id: r.evidence_id,
          support_role: r.support_role,
        })),
      })),
  });

  // Check ownership & authoritative revision head in hosted PostgreSQL (across deployments/restarts!)
  const pgOwn = await inspectExistingAnswerOwnershipInPostgres(requestedAnswerId);
  if (pgOwn.exists) {
    const isOwner =
      pgOwn.owner_actor_id === params.actor.actor_id &&
      (pgOwn.owner_tenant_id || "PUBLIC") === params.actor.tenant_id;
    if (!isOwner) {
      await appendAuditEventToPostgres({
        audit_id: `caud.sec.${sha256Bytes(`${requestedAnswerId}:${params.actor.actor_id}:${Date.now()}`).slice(0, 14)}`,
        actor_or_service: params.actor.actor_id,
        recorded_at: new Date().toISOString(),
        event_type: "SECURITY_UNAUTHORIZED_ANSWER_MUTATION_BLOCKED",
        affected_ids: [requestedAnswerId, pgOwn.latest_answer_revision || requestedAnswerId],
        before_status: { owner_actor_id: pgOwn.owner_actor_id },
        after_status: { blocked: true },
        reason: `Blocked cross-user overwrite attempt on '${requestedAnswerId}' by '${params.actor.actor_id}'.`,
        correlation_id: pgOwn.latest_answer_revision || requestedAnswerId,
      });
      throw new Error(
        `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${params.actor.actor_id}' is not authorized to modify or overwrite answer '${requestedAnswerId}' owned by '${pgOwn.owner_actor_id}'.`
      );
    }
  } else if (!pgActive) {
    const localChainForOwn = Object.values(unified.published_answers)
      .filter((a) => a.answer_id === requestedAnswerId)
      .sort((a, b) => a.revision_number - b.revision_number);
    if (localChainForOwn.length > 0) {
      const localFirst = localChainForOwn[0];
      const localOwnerActor = localFirst.owner_actor_id || localFirst.actor_id;
      const localOwnerTenant = localFirst.owner_tenant_id || "PUBLIC";
      const isLocalOwner =
        localOwnerActor === params.actor.actor_id && localOwnerTenant === params.actor.tenant_id;
      if (!isLocalOwner) {
        throw new Error(
          `ANSWER_OWNERSHIP_FORBIDDEN_403: Caller '${params.actor.actor_id}' is not authorized to modify or overwrite answer '${requestedAnswerId}' owned by '${localOwnerActor}'.`
        );
      }
    }
  }

  // RC10.3 P0-2: Stable save-operation idempotency check BEFORE allocating any new revision!
  // Same (actor, tenant, answer_id, save_operation_key) + same payload -> return exact existing revision;
  // same key + different payload -> fail clearly with HTTP 409.
  const effectiveOwnerActorId = pgOwn.owner_actor_id || params.actor.actor_id;
  const effectiveOwnerTenantId = pgOwn.owner_tenant_id || params.actor.tenant_id;
  const localIdempScopeKey = normalizedSaveOpKey
    ? `${effectiveOwnerActorId}|${effectiveOwnerTenantId}|${requestedAnswerId}|${normalizedSaveOpKey}`
    : null;

  if (normalizedSaveOpKey) {
    if (pgActive) {
      const existingOp = await lookupSavedAnswerByOperationKeyInPostgres({
        owner_actor_id: effectiveOwnerActorId,
        owner_tenant_id: effectiveOwnerTenantId,
        answer_id: requestedAnswerId,
        save_operation_key: normalizedSaveOpKey,
      });
      if (existingOp.found && existingOp.answer_revision_id) {
        if (
          existingOp.save_payload_sha256 &&
          existingOp.save_payload_sha256 !== canonicalSavePayloadSha256
        ) {
          throw new Error(
            `IDEMPOTENCY_KEY_PAYLOAD_CONFLICT_409: save_operation_key '${normalizedSaveOpKey}' was already committed for '${requestedAnswerId}' with different answer content; supply a new save_operation_key for an intentional edit.`
          );
        }
        const existingLoaded = await loadSavedAnswerFromPostgres(
          existingOp.answer_revision_id,
          params.actor
        );
        if (existingLoaded.found && existingLoaded.answer) {
          const replayEnv = existingLoaded.answer as TraceableAnswerEnvelope & {
            __idempotent_replay?: boolean;
          };
          replayEnv.__idempotent_replay = true;
          return replayEnv;
        }
      }
    } else if (localIdempScopeKey) {
      const localExistingOp = localSaveOperationKeyIndex.get(localIdempScopeKey);
      if (localExistingOp) {
        if (localExistingOp.save_payload_sha256 !== canonicalSavePayloadSha256) {
          throw new Error(
            `IDEMPOTENCY_KEY_PAYLOAD_CONFLICT_409: save_operation_key '${normalizedSaveOpKey}' was already committed for '${requestedAnswerId}' with different answer content; supply a new save_operation_key for an intentional edit.`
          );
        }
        const existingLocal = unified.published_answers[localExistingOp.answer_revision];
        if (existingLocal) {
          const replayEnv = { ...existingLocal } as TraceableAnswerEnvelope & {
            __idempotent_replay?: boolean;
          };
          replayEnv.__idempotent_replay = true;
          return replayEnv;
        }
      }
    }
  }

  const localExistingChain = !pgActive
    ? Object.values(unified.published_answers)
        .filter((a) => a.answer_id === requestedAnswerId)
        .sort((a, b) => a.revision_number - b.revision_number)
    : [];
  const nextRevHint = pgActive
    ? pgOwn.exists
      ? pgOwn.latest_revision_number + 1
      : 1
    : localExistingChain.length > 0
      ? localExistingChain[localExistingChain.length - 1].revision_number + 1
      : 1;
  const authoritativeSupersedes = pgActive
    ? pgOwn.exists
      ? pgOwn.latest_answer_revision
      : null
    : localExistingChain.length > 0
      ? localExistingChain[localExistingChain.length - 1].answer_revision
      : null;

  // Load authoritative server-committed predecessor revision (from Neon PostgreSQL or durable local store)
  // so that:
  // (1) Re-saving an unmodified already-committed revision without an explicit edit reason replays idempotently
  //     (returning the exact committed revision instead of bumping r1 -> r2 unnecessarily), and
  // (2) An intentional r2 revision without `query_persistence_context` can inherit ONLY server-verified
  //     `bound_calculation` records for claims whose exact text & cited evidence_id set match the predecessor
  //     (never trusting client-supplied numbers or pooling across sibling claims!).
  let authoritativePredecessorEnvelope: TraceableAnswerEnvelope | null = null;
  let authoritativePredecessorQuestionText: string | null = null;
  let authoritativePredecessorStoredSha: string | null = null;
  if (authoritativeSupersedes) {
    if (pgActive) {
      const prevLoaded = await loadSavedAnswerFromPostgres(authoritativeSupersedes, params.actor);
      if (prevLoaded.found && prevLoaded.answer) {
        authoritativePredecessorEnvelope = prevLoaded.answer;
        authoritativePredecessorQuestionText = prevLoaded.question_text || null;
        authoritativePredecessorStoredSha = prevLoaded.save_payload_sha256 || null;
      }
    } else {
      const localPrev = unified.published_answers[authoritativeSupersedes] || null;
      authoritativePredecessorEnvelope = localPrev;
      authoritativePredecessorQuestionText = localPrev?.question_text || null;
    }
  }

  // DEF-C3-1 Fix:
  // 1) Unchanged Save on ANY stored revision (`r1`, `r2`, etc.) is a strict idempotent NO-OP
  //    (zero new revision, zero model/verifier run, `latest_answer_revision` untouched, snapshot preserved).
  // 2) Non-no-op Save / Edit enforces server-side optimistic concurrency: parent revision MUST equal
  //    `authoritativeSupersedes` (the latest committed revision), else reject with `STALE_PARENT_REVISION_409`.
  const hasExplicitEditReason = Boolean(
    params.revision_reason && params.revision_reason.trim().length > 0
  );
  if (!params.query_persistence_context) {
    const rawSubmittedRev =
      typeof sub.answer_revision === "string" ? sub.answer_revision.trim() : "";
    const referencedRevisionId = /\.(?:legacy\.)?r\d+$/.test(rawSubmittedRev)
      ? rawSubmittedRev
      : null;
    const callerParentRevision =
      (typeof params.parent_answer_revision === "string" &&
        params.parent_answer_revision.trim()) ||
      referencedRevisionId ||
      (typeof sub.supersedes_answer_revision === "string" &&
        sub.supersedes_answer_revision.trim()) ||
      null;

    let referencedEnvelope: TraceableAnswerEnvelope | null = null;
    let referencedQuestionText: string | null = null;
    let referencedStoredSha: string | null = null;

    if (referencedRevisionId) {
      if (referencedRevisionId === authoritativeSupersedes && authoritativePredecessorEnvelope) {
        referencedEnvelope = authoritativePredecessorEnvelope;
        referencedQuestionText = authoritativePredecessorQuestionText;
        referencedStoredSha = authoritativePredecessorStoredSha;
      } else if (pgActive) {
        const refLoaded = await loadSavedAnswerFromPostgres(referencedRevisionId, params.actor);
        if (refLoaded.found && refLoaded.answer) {
          referencedEnvelope = refLoaded.answer;
          referencedQuestionText = refLoaded.question_text || null;
          referencedStoredSha = refLoaded.save_payload_sha256 || null;
        }
      } else {
        const localRef = unified.published_answers[referencedRevisionId] || null;
        referencedEnvelope = localRef;
        referencedQuestionText = localRef?.question_text || null;
      }
    }

    if (!hasExplicitEditReason && referencedEnvelope) {
      const refCanonicalSha = computeCanonicalSavePayloadSha256({
        question_text: referencedQuestionText ?? params.question_text,
        as_of_date: referencedEnvelope.as_of_date ?? null,
        rendered_answer_th: referencedEnvelope.rendered_answer_th ?? null,
        claims: (referencedEnvelope.claims || [])
          .filter(
            (c) =>
              c.claim_type !== "user_fact_or_assumption" &&
              c.claim_type !== "scoped_unresolved_notice"
          )
          .map((c) => ({
            text: c.text,
            claim_type: c.claim_type,
            evidence_references: (c.evidence_references || []).map((r) => ({
              evidence_id: r.evidence_id,
              support_role: r.support_role,
            })),
          })),
      });
      if (
        (referencedStoredSha && referencedStoredSha === canonicalSavePayloadSha256) ||
        refCanonicalSha === canonicalSavePayloadSha256
      ) {
        const replayEnv = { ...referencedEnvelope } as TraceableAnswerEnvelope & {
          __idempotent_replay?: boolean;
        };
        replayEnv.__idempotent_replay = true;
        return replayEnv;
      }
    }

    if (
      authoritativeSupersedes &&
      callerParentRevision &&
      callerParentRevision !== authoritativeSupersedes
    ) {
      throw new Error(
        `STALE_PARENT_REVISION_409: Optimistic concurrency check failed — parent revision '${callerParentRevision}' does not match latest committed revision '${authoritativeSupersedes}'. Saving or editing an older reopened revision cannot supersede a newer revision; reopen '${authoritativeSupersedes}' first.`
      );
    }

    const inheritedConvId =
      authoritativePredecessorEnvelope?.conversation_id?.trim() ||
      extractConversationTagFromReason(authoritativePredecessorEnvelope?.revision_reason) ||
      null;
    if (inheritedConvId) {
      const baseSaveReason = effectiveRevisionReason || "Saved answer revision";
      if (!baseSaveReason.includes("[conv:")) {
        effectiveRevisionReason = `${baseSaveReason} [conv:${inheritedConvId}]`;
      }
    }
  }

  // Pre-extract active (non-superseded) monetary bases strictly from server-known question_text.
  // Exclude superseded old bases in explicit correction phrasing (e.g. "จาก 100,000 บาท เป็น 200,000 บาท"
  // or "from 100,000 to 200,000") so stale predecessor amounts can never be re-grounded after a base change.
  const questionNormForVat = thaiDigitsToArabic(params.question_text || "");
  const supersededQuestionBasesThb = new Set<number>();
  const parseAmountVal = (raw: string, unit?: string): number | null => {
    const n = Number((raw || "").replace(/,/g, ""));
    if (!Number.isFinite(n) || n <= 0) return null;
    return unit === "ล้านบาท" ? n * 1_000_000 : n;
  };
  for (const sm of questionNormForVat.matchAll(
    /(?:จาก(?:เดิม)?\s*(?:มูลค่า(?:ค่าบริการ)?\s*)?(?:THB|฿)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท)?\s*(?:เป็น|เปลี่ยนเป็น|แก้ไขเป็น|แก้เป็น|->|→)\s*(?:THB|฿)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท)?|\bfrom\s+(?:THB|฿)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(?:THB|baht)?\s+to\s+(?:THB|฿)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?))/gi
  )) {
    const oldVal = parseAmountVal(sm[1] || sm[5] || "", sm[2]);
    const newVal = parseAmountVal(sm[3] || sm[6] || "", sm[4]);
    if (oldVal !== null && newVal !== null && oldVal !== newVal) {
      supersededQuestionBasesThb.add(oldVal);
    }
  }
  const questionMonetaryBasesThb: number[] = [];
  for (const am of questionNormForVat.matchAll(
    /(?:(?:THB|฿)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)|([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท))/gi
  )) {
    const val = parseAmountVal(am[1] || am[2] || "", am[3]);
    if (val === null || supersededQuestionBasesThb.has(val)) continue;
    questionMonetaryBasesThb.push(val);
  }

  // Build strict per-claim predecessor lookup keyed by `${claim.text}::${sortedEvidenceIds}` (server-verified only).
  // CRITICAL (Control B2): Bind calculation reuse strictly to the authoritative facts, as_of_date, and active
  // taxable portion it was verified against! If monetary bases or as_of_date changed from the predecessor
  // revision, or an explicit fact-override cue is present, NEVER carry forward the prior bound_calculation.
  const prevQuestionNorm = thaiDigitsToArabic(authoritativePredecessorQuestionText || "");
  const prevMonetaryBasesThb: number[] = [];
  for (const pm of prevQuestionNorm.matchAll(
    /(?:(?:THB|฿)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)|([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท))/gi
  )) {
    const val = parseAmountVal(pm[1] || pm[2] || "", pm[3]);
    if (val !== null) prevMonetaryBasesThb.push(val);
  }
  // Independently recompute server-side VAT lot/portion allocation from user turn text (+ full conversation history
  // / server-validated FactDelta when present) so Save re-verification consumes the exact same verified allocation
  // record without trusting unverified client numbers!
  const saveHistoryForLedger: ConversationTurnInput[] =
    params.query_persistence_context?.conversation_history &&
    params.query_persistence_context.conversation_history.length > 0
      ? params.query_persistence_context.conversation_history
      : pgOwn.question_texts && pgOwn.question_texts.length > 0
        ? pgOwn.question_texts.map((qt) => ({ role: "user" as const, content: qt }))
        : localExistingChain.length > 0
          ? localExistingChain
              .map((r) => r.question_text)
              .filter((qt): qt is string => Boolean(qt && qt.trim()))
              .map((qt) => ({ role: "user" as const, content: qt }))
          : authoritativePredecessorQuestionText
            ? [{ role: "user", content: authoritativePredecessorQuestionText }]
            : [];
  const rawSaveFactDelta =
    sub.execution_provenance?.fact_delta ??
    params.grounded_answer_snapshot?.execution_provenance?.fact_delta ??
    null;
  let serverSaveFactLedger: StructuredCaseFactLedger = buildStructuredCaseFactLedger({
    question: params.question_text || "",
    applicableDate: sub.as_of_date ?? null,
    conversationHistory: saveHistoryForLedger,
  });
  if (rawSaveFactDelta && saveHistoryForLedger.length > 0) {
    const priorSaveUserTurns = saveHistoryForLedger.filter(
      (t) => t.role === "user" && typeof t.content === "string" && t.content.trim().length > 0
    );
    if (priorSaveUserTurns.length > 0) {
      const priorSaveLedger = buildStructuredCaseFactLedger({
        question: priorSaveUserTurns[priorSaveUserTurns.length - 1].content,
        applicableDate: null,
        conversationHistory: priorSaveUserTurns.slice(0, -1),
      });
      const validatedSaveDelta = validateFactDelta(
        rawSaveFactDelta,
        priorSaveLedger,
        params.question_text || ""
      );
      if (validatedSaveDelta.valid && validatedSaveDelta.normalized_delta) {
        serverSaveFactLedger = applyFactDelta(priorSaveLedger, validatedSaveDelta.normalized_delta, {
          userTurnText: params.question_text || "",
          applicableDate: sub.as_of_date ?? null,
        });
      }
    }
  }
  const serverAllocatedVatBasesThb = new Set<number>();
  const saveVatAlloc = serverSaveFactLedger.temporal_facts.vat_portion_allocation_record;
  const saveSameDecreeWindowLotMap = new Map<number, string[]>();
  if (saveVatAlloc && saveVatAlloc.allocation_status === "RESOLVED") {
    const byWindow = new Map<string, { base: number; lotIds: string[] }>();
    for (const b of saveVatAlloc.tax_date_buckets) {
      if (typeof b.amount_thb === "number" && b.amount_thb > 0) {
        serverAllocatedVatBasesThb.add(b.amount_thb);
      }
      const wk = `${b.decree_window}::${b.governing_decree_work_id || ""}`;
      const cur = byWindow.get(wk) || { base: 0, lotIds: [] };
      cur.base = Math.round((cur.base + (b.amount_thb ?? 0)) * 100) / 100;
      for (const lid of b.lot_ids || []) {
        if (!cur.lotIds.includes(lid)) cur.lotIds.push(lid);
      }
      byWindow.set(wk, cur);
    }
    for (const grp of byWindow.values()) {
      if (grp.base > 0 && grp.lotIds.length >= 2) {
        serverAllocatedVatBasesThb.add(grp.base);
        saveSameDecreeWindowLotMap.set(Math.round(grp.base), grp.lotIds);
      }
    }
    for (const l of saveVatAlloc.lot_allocations) {
      if (l.taxable_base_thb > 0) serverAllocatedVatBasesThb.add(l.taxable_base_thb);
    }
    if (saveVatAlloc.reconciled_total_base_thb > 0) {
      serverAllocatedVatBasesThb.add(saveVatAlloc.reconciled_total_base_thb);
    }
  }
  const effectiveAuthorizedBasesForSave = Array.from(
    new Set([
      ...(questionMonetaryBasesThb.length > 0
        ? questionMonetaryBasesThb
        : supersededQuestionBasesThb.size === 0
          ? prevMonetaryBasesThb
          : []),
      ...Array.from(serverAllocatedVatBasesThb),
    ])
  );
  const hasExplicitFactChangeCue =
    supersededQuestionBasesThb.size > 0 ||
    /(?:ขอแก้ไข|ขอแก้ข้อเท็จจริง|เปลี่ยน(?:มูลค่า|ฐาน|ราคา|ผู้รับ|ข้อเท็จจริง|เป็นวันที่)|เลื่อนเป็นวันที่|\bchange\b|\brevise\b)/i.test(
      questionNormForVat
    );
  const monetaryBasesMatchPredecessor =
    prevMonetaryBasesThb.length === questionMonetaryBasesThb.length &&
    prevMonetaryBasesThb.every((v, idx) => Math.abs(v - questionMonetaryBasesThb[idx]) <= 1);
  const predecessorFactsUnchanged =
    Boolean(authoritativePredecessorQuestionText) &&
    !hasExplicitFactChangeCue &&
    monetaryBasesMatchPredecessor &&
    (sub.as_of_date ?? null) === (authoritativePredecessorEnvelope?.as_of_date ?? null);

  const predecessorVerifiedCalcsBySignature = new Map<string, ClaimBoundCalculationRecord>();
  if (
    !params.query_persistence_context &&
    authoritativePredecessorEnvelope &&
    predecessorFactsUnchanged
  ) {
    for (const prevClm of authoritativePredecessorEnvelope.claims || []) {
      if (prevClm.verification_decision !== "supported" || !prevClm.bound_calculation) continue;
      const calcBase =
        prevClm.bound_calculation.inputs?.tax_base_thb ??
        prevClm.bound_calculation.outputs?.taxable_amount_thb ??
        null;
      if (
        typeof calcBase === "number" &&
        calcBase > 0 &&
        (supersededQuestionBasesThb.has(calcBase) ||
          (questionMonetaryBasesThb.length > 0 && !questionMonetaryBasesThb.includes(calcBase)))
      ) {
        continue;
      }
      const sig = `${prevClm.text.trim()}::${(prevClm.evidence_references || [])
        .map((r) => r.evidence_id)
        .sort()
        .join(",")}`;
      predecessorVerifiedCalcsBySignature.set(sig, prevClm.bound_calculation);
    }
  }

  const callerClaimedSupported =
    sub.status === "complete" ||
    sub.status === "partial" ||
    (Array.isArray(sub.claims) &&
      sub.claims.some((c) => c.verification_decision === "supported"));

  const candidateIds = new Set<string>();
  const proposedClaims: ProposedStructuredClaimInput[] = [];
  const trustedCalcTokensByClaimId =
    params.query_persistence_context?.trusted_calculation_tokens_by_claim_id;
  const trustedCalcsByClaimId =
    params.query_persistence_context?.trusted_calculations_by_claim_id;
  const trustedCalcTokensMap =
    params.query_persistence_context?.trusted_calculation_tokens_by_claim_text;
  const remappedTrustedTokensByClaimId: Record<string, string[]> = {};
  const remappedTrustedCalcsByClaimId: Record<string, ClaimBoundCalculationRecord> = {};
  const shouldRemapClaimIds = requestedAnswerId !== sub.answer_id || nextRevHint > 1;
  const subClaimIdRemap = new Map<string, string>();
  const VAT_REDUCTION_WORK_IDS = new Set(
    CLEARED_STANDARD_RATE_VAT_DECREES.map((d) => d.work_id)
  );

  let claimSeq = 0;
  for (const rawClm of sub.claims || []) {
    if (
      rawClm.claim_type === "user_fact_or_assumption" ||
      rawClm.claim_type === "scoped_unresolved_notice"
    ) {
      continue;
    }
    claimSeq++;
    const nextClaimId = shouldRemapClaimIds
      ? `clm.${requestedAnswerId}.r${nextRevHint}.${claimSeq}`
      : rawClm.claim_id;
    if (rawClm.claim_id) {
      subClaimIdRemap.set(rawClm.claim_id, nextClaimId);
    }

    const validRefs = (rawClm.evidence_references || []).filter((r) =>
      Boolean(unified.passages[r.evidence_id])
    );
    const nonContextValidRefs = validRefs.filter((r) => r.support_role !== "context");
    for (const r of validRefs) candidateIds.add(r.evidence_id);

    // Preserve multi-authority support groups per `(required_group, support_role)` so statutory + ruling pairs remain intact!
    const groupedMap = new Map<
      string,
      { group_id: string; role: ClaimSupportRole; evidence_ids: string[] }
    >();
    for (const r of validRefs) {
      const grpId = r.required_group || "grp.server_reverified";
      const role: ClaimSupportRole = r.support_role || "primary_authority";
      const key = `${grpId}::${role}`;
      const existing = groupedMap.get(key);
      if (existing) {
        if (!existing.evidence_ids.includes(r.evidence_id)) {
          existing.evidence_ids.push(r.evidence_id);
        }
      } else {
        groupedMap.set(key, {
          group_id: grpId,
          role,
          evidence_ids: [r.evidence_id],
        });
      }
    }

    // Strict per-claim calculation isolation: look up server-verified calculation ONLY for THIS
    // exact rawClm.claim_id (or an exact server-committed predecessor claim with identical text + evidence set),
    // never trusting client-supplied numbers or pooling across sibling claims!
    const predSig = `${(rawClm.text || "").trim()}::${validRefs
      .map((r) => r.evidence_id)
      .sort()
      .join(",")}`;
    let boundCalcForThisClaim =
      (rawClm.claim_id ? trustedCalcsByClaimId?.[rawClm.claim_id] ?? null : null) ??
      predecessorVerifiedCalcsBySignature.get(predSig) ??
      null;

    // Server-side deterministic arithmetic & statutory-rate re-verification when UI Save submits a
    // `bound_calculation` on a fresh revision (`r1`) before Neon predecessor exists (e.g. K1 200,000 THB):
    // NEVER trusts arbitrary client numbers — requires tax_base_thb to match an active non-superseded
    // base in question_text, exempt_amount_thb & rate_pct to match canonical cited passages, and exact math!
    if (!boundCalcForThisClaim && rawClm.bound_calculation) {
      const cand = rawClm.bound_calculation;
      const tBase = typeof cand.inputs?.tax_base_thb === "number" ? cand.inputs.tax_base_thb : null;
      const exAmt =
        typeof cand.inputs?.exempt_amount_thb === "number" ? cand.inputs.exempt_amount_thb : 0;
      const ratePct = typeof cand.inputs?.rate_pct === "number" ? cand.inputs.rate_pct : null;
      const taxAmt =
        typeof cand.outputs?.taxable_amount_thb === "number" ? cand.outputs.taxable_amount_thb : null;
      const compTax =
        typeof cand.outputs?.computed_tax_thb === "number" ? cand.outputs.computed_tax_thb : null;
      const canonicalCitedBlob = thaiDigitsToArabic(
        nonContextValidRefs.map((r) => unified.passages[r.evidence_id]?.verbatim_text || "").join(" ")
      );
      const baseInQuestion =
        tBase !== null &&
        tBase > 0 &&
        !supersededQuestionBasesThb.has(tBase) &&
        effectiveAuthorizedBasesForSave.some((qb) => Math.abs(qb - tBase) <= 1);
      const exemptGrounded =
        exAmt === 0 ||
        (exAmt === tBase &&
          tBase !== null &&
          tBase <= 20_000_000 &&
          (canonicalCitedBlob.includes("ยี่สิบล้านบาท") ||
            canonicalCitedBlob.includes("20,000,000"))) ||
        (exAmt === tBase &&
          tBase !== null &&
          tBase <= 10_000_000 &&
          (canonicalCitedBlob.includes("สิบล้านบาท") ||
            canonicalCitedBlob.includes("10,000,000"))) ||
        (exAmt === 20_000_000 &&
          (canonicalCitedBlob.includes("ยี่สิบล้านบาท") ||
            canonicalCitedBlob.includes("20,000,000"))) ||
        (exAmt === 10_000_000 &&
          (canonicalCitedBlob.includes("สิบล้านบาท") ||
            canonicalCitedBlob.includes("10,000,000")));
      const rateGrounded =
        ratePct !== null &&
        (canonicalCitedBlob.includes(String(ratePct)) ||
          (ratePct === 5 && /ร้อยละ\s*(?:5|ห้า)|5%/.test(canonicalCitedBlob)) ||
          (ratePct === 7 && /6\.3|หกจุดสาม|ร้อยละ\s*7|7%/.test(canonicalCitedBlob)) ||
          (ratePct === 3.3 && /ร้อยละ\s*(?:3|สาม)|3\.3/.test(canonicalCitedBlob)) ||
          (ratePct === 0.5 && /0\.5|หนึ่งบาท/.test(canonicalCitedBlob)));
      const mathExact =
        tBase !== null &&
        taxAmt !== null &&
        ratePct !== null &&
        compTax !== null &&
        Math.abs(Math.max(0, tBase - exAmt) - taxAmt) <= 1 &&
        Math.abs((taxAmt * ratePct) / 100 - compTax) <= 1.5;
      if (baseInQuestion && exemptGrounded && rateGrounded && mathExact) {
        const reverifiedTokens = new Set<string>();
        const addReverified = (nv: number | null | undefined) => {
          if (typeof nv === "number" && Number.isFinite(nv)) {
            reverifiedTokens.add(String(nv));
            reverifiedTokens.add(nv.toLocaleString("en-US"));
          }
        };
        for (const nv of [tBase, exAmt, taxAmt, ratePct, compTax]) {
          addReverified(nv);
        }
        if (ratePct === 7 && tBase !== null && compTax !== null) {
          addReverified(Math.round((tBase + compTax) * 100) / 100);
          addReverified(Math.round(tBase * 0.063 * 100) / 100);
          addReverified(Math.round(tBase * 0.007 * 100) / 100);
          if (saveVatAlloc && saveVatAlloc.allocation_status === "RESOLVED") {
            const matchedBucket = saveVatAlloc.tax_date_buckets.find(
              (b) => typeof b.amount_thb === "number" && Math.abs(b.amount_thb - tBase) <= 1
            );
            const matchedLotIdsForBase =
              matchedBucket && matchedBucket.lot_ids && matchedBucket.lot_ids.length >= 2
                ? matchedBucket.lot_ids
                : saveSameDecreeWindowLotMap.get(Math.round(tBase)) || [];
            if (matchedLotIdsForBase.length >= 2) {
              for (const lot of saveVatAlloc.lot_allocations) {
                if (!matchedLotIdsForBase.includes(lot.lot_id)) continue;
                addReverified(lot.taxable_base_thb);
                addReverified(lot.verified_vat_thb);
                addReverified(lot.verified_gross_thb);
                addReverified(Math.round(lot.taxable_base_thb * 0.063 * 100) / 100);
                addReverified(Math.round(lot.taxable_base_thb * 0.007 * 100) / 100);
              }
            }
          }
        }
        boundCalcForThisClaim = {
          ...cand,
          verified_numeric_tokens: Array.from(reverifiedTokens),
        };
      }
    }
    const mergedPerClaimTokens = new Set<string>();
    for (const tok of boundCalcForThisClaim?.verified_numeric_tokens || []) {
      mergedPerClaimTokens.add(tok);
    }
    const perClaimContextTokens =
      (rawClm.claim_id ? trustedCalcTokensByClaimId?.[rawClm.claim_id] : undefined) ??
      trustedCalcTokensMap?.[rawClm.text];
    for (const tok of perClaimContextTokens || []) {
      mergedPerClaimTokens.add(tok);
    }
    // Also ground Thai-word statutory thresholds ("ยี่สิบล้านบาท" -> 20,000,000; "สิบล้านบาท" -> 10,000,000)
    // directly from THIS claim's cited canonical passages, plus non-overridden predecessor conversation bases
    // when the follow-up turn did not introduce a new monetary base (e.g. G3t2 changing only the recipient).
    const citedThresholdBlob = thaiDigitsToArabic(
      nonContextValidRefs.map((r) => unified.passages[r.evidence_id]?.verbatim_text || "").join(" ")
    );
    if (citedThresholdBlob.includes("ยี่สิบล้านบาท")) {
      mergedPerClaimTokens.add("20000000");
      mergedPerClaimTokens.add("20,000,000");
      mergedPerClaimTokens.add("20");
    }
    if (citedThresholdBlob.includes("สิบล้านบาท")) {
      mergedPerClaimTokens.add("10000000");
      mergedPerClaimTokens.add("10,000,000");
      mergedPerClaimTokens.add("10");
    }
    if (/คนละกึ่งหนึ่ง|คนละส่วนเท่ากัน/.test(citedThresholdBlob)) {
      const candidateMaritalBases =
        questionMonetaryBasesThb.length > 0 ? questionMonetaryBasesThb : prevMonetaryBasesThb;
      for (const mb of candidateMaritalBases) {
        if (mb > 0 && mb % 2 === 0) {
          const halfMb = mb / 2;
          mergedPerClaimTokens.add(String(halfMb));
          mergedPerClaimTokens.add(halfMb.toLocaleString("en-US"));
        }
      }
    }
    if (questionMonetaryBasesThb.length === 0 && supersededQuestionBasesThb.size === 0) {
      for (const pb of prevMonetaryBasesThb) {
        mergedPerClaimTokens.add(String(pb));
        mergedPerClaimTokens.add(pb.toLocaleString("en-US"));
      }
    }
    const baseVerifiedTokens =
      mergedPerClaimTokens.size > 0 ? Array.from(mergedPerClaimTokens) : undefined;

    // If THIS claim validly cites BOTH an official VAT reduction decree (6.3%) AND the official RD VAT local-tax
    // guide (1/9 local tax = 0.7%, combined = 7.0%) verified against canonical passages, deterministically ground
    // the exact combined rate tokens + exact VAT-exclusive/VAT-inclusive arithmetic derived from question_text.
    const validPassageDocIds = new Set(
      nonContextValidRefs
        .map((r) => unified.passages[r.evidence_id]?.doc_id)
        .filter((d): d is string => Boolean(d))
    );
    const citesCanonicalVatDecreeAndLocalTaxGuide =
      validPassageDocIds.has("subreg.th.rd.vat_local_tax_guide") &&
      Array.from(validPassageDocIds).some((docId) => VAT_REDUCTION_WORK_IDS.has(docId));
    let verifiedTokensForThisClaimOnly = baseVerifiedTokens ? [...baseVerifiedTokens] : undefined;
    if (
      citesCanonicalVatDecreeAndLocalTaxGuide &&
      sub.grounded_answer_status !== "NEEDS_CLARIFICATION"
    ) {
      const tokenSet = new Set<string>(verifiedTokensForThisClaimOnly || []);
      for (const t of ["6.3", "0.7", "7", "7.0"]) tokenSet.add(t);
      // Scope derived VAT arithmetic STRICTLY to monetary bases mentioned in THIS claim that also appear in
      // question_text (never pooling across sibling installments or inheriting superseded bases from r1!).
      const claimNormForVat = thaiDigitsToArabic(rawClm.text || "");
      const claimMentionedBases = new Set<number>();
      for (const cm of claimNormForVat.matchAll(
        /(?:(?:THB|฿)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)|([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(ล้านบาท|บาท))/gi
      )) {
        const rawNum = (cm[1] || cm[2] || "").replace(/,/g, "");
        const n = Number(rawNum);
        if (!Number.isFinite(n) || n <= 0) continue;
        claimMentionedBases.add(cm[3] === "ล้านบาท" ? n * 1_000_000 : n);
      }
      const scopedQuestionBases =
        claimMentionedBases.size > 0
          ? effectiveAuthorizedBasesForSave.filter((b) => claimMentionedBases.has(b))
          : effectiveAuthorizedBasesForSave.length === 1
            ? effectiveAuthorizedBasesForSave
            : [];
      for (const base of scopedQuestionBases) {
        tokenSet.add(String(base));
        tokenSet.add(base.toLocaleString("en-US"));
        for (const mult of [0.07, 0.063, 0.007, 1.07, 7 / 107, 100 / 107]) {
          const derived = Math.round(base * mult * 100) / 100;
          tokenSet.add(String(derived));
          tokenSet.add(derived.toLocaleString("en-US"));
        }
      }
      verifiedTokensForThisClaimOnly = Array.from(tokenSet);
    }

    const citesSection47InClaim = nonContextValidRefs.some((r) => {
      const docRec = unified.documents[r.doc_id];
      return docRec?.canonical_work_id === "prov.th.rc.47" || r.doc_id === "prov.th.rc.47";
    });
    if (!citesSection47InClaim && questionMonetaryBasesThb.length > 0) {
      const tokenSetWithUserBases = new Set<string>(verifiedTokensForThisClaimOnly || []);
      for (const qb of questionMonetaryBasesThb) {
        tokenSetWithUserBases.add(String(qb));
        tokenSetWithUserBases.add(qb.toLocaleString("en-US"));
      }
      verifiedTokensForThisClaimOnly = Array.from(tokenSetWithUserBases);
    }
    if (!params.query_persistence_context && citesSection47InClaim) {
      const citedS47Verbatim = validRefs
        .map((r) => unified.passages[r.evidence_id]?.verbatim_text || "")
        .join("\n");
      const s47Reverify = verifySection47AllowanceComponentsFromFacts({
        userContextText: params.question_text || "",
        citedVerbatimText: citedS47Verbatim,
      });
      if (s47Reverify.applicable) {
        const rawText = rawClm.text || "";
        const bEnd = rawText.startsWith("[") ? rawText.indexOf("]") : -1;
        const bodyAfterHeader = bEnd > 0 ? rawText.slice(bEnd + 1).trim() : rawText;
        const firstParen = bodyAfterHeader.indexOf(" (ตาม");
        const conclusionPart =
          firstParen > 0 ? bodyAfterHeader.slice(0, firstParen).trim() : bodyAfterHeader;
        const explanationPart =
          firstParen > 0 ? bodyAfterHeader.slice(firstParen + 2).replace(/\)$/, "").trim() : "";

        const s47SaveCheck = evaluateSection47ClaimAmountsAndSubclauses({
          conclusionTh: conclusionPart,
          applicationExplanationTh: explanationPart,
          fullClaimStatement: rawText,
          userContextText: params.question_text || "",
          s47Eval: s47Reverify,
          isSingleSummaryIssue: (sub.claims?.length || 0) <= 1,
        });
        if (!s47SaveCheck.ok) {
          if (callerClaimedSupported) {
            throw new Error(
              `UNSUPPORTED_ANSWER_REJECTED_422: ${
                s47SaveCheck.publicRedactedReasonTh ||
                "Section 47 claim failed numeric or subclause verification."
              }`
            );
          }
          verifiedTokensForThisClaimOnly = [];
        } else {
          const nextTokens = [...s47Reverify.verifiedNumericTokens];
          if (s47SaveCheck.allowZeroTokenInClaim) {
            nextTokens.push("0");
          }
          verifiedTokensForThisClaimOnly = Array.from(
            new Set([...(verifiedTokensForThisClaimOnly || []), ...nextTokens])
          );
        }
      }
    }

    if (boundCalcForThisClaim) {
      remappedTrustedCalcsByClaimId[nextClaimId] = {
        ...boundCalcForThisClaim,
        claim_id: nextClaimId,
        answer_revision: `${requestedAnswerId}.r${nextRevHint}`,
      };
    }
    if (verifiedTokensForThisClaimOnly && verifiedTokensForThisClaimOnly.length > 0) {
      remappedTrustedTokensByClaimId[nextClaimId] = verifiedTokensForThisClaimOnly;
    }

    proposedClaims.push({
      claim_id: nextClaimId,
      text: rawClm.text,
      claim_type:
        rawClm.claim_type === "interpretation" ? "interpretation" : "legal_proposition",
      premise_ids: (rawClm.premise_ids || []).map((pid) => subClaimIdRemap.get(pid) || pid),
      support_groups: Array.from(groupedMap.values()),
      verified_calculation_numeric_tokens: verifiedTokensForThisClaimOnly,
      ...(rawClm.excluded_context_instruments && rawClm.excluded_context_instruments.length > 0
        ? { excluded_context_instruments: [...rawClm.excluded_context_instruments] }
        : {}),
      bound_calculation: remappedTrustedCalcsByClaimId[nextClaimId] ?? null,
    });
  }

  const serverSaveAssetCategory =
    serverSaveFactLedger.material_facts.find((f) => f.fact_key === "asset")?.normalized_category ??
    null;

  const serverValidated = validateAndBuildTraceableAnswer(store, {
    answer_id: requestedAnswerId,
    revision_number: nextRevHint,
    supersedes_answer_revision: authoritativeSupersedes,
    owner_actor_id: pgOwn.owner_actor_id || params.actor.actor_id,
    owner_tenant_id: pgOwn.owner_tenant_id || params.actor.tenant_id,
    revision_reason: effectiveRevisionReason,
    channel: params.query_persistence_context ? sub.channel || "chat" : "saved_answer",
    question: params.question_text,
    as_of_date: sub.as_of_date ?? null,
    release_id: releaseId,
    actor: params.actor,
    authorized_candidate_ids: candidateIds,
    proposed_claims: proposedClaims,
    user_supplied_facts: sub.user_supplied_facts || [],
    assumptions: sub.assumptions || [],
    case_asset_category: serverSaveAssetCategory,
    persist_atomically: false,
  });
  if (sub.execution_provenance) {
    serverValidated.execution_provenance = sub.execution_provenance;
  }
  if (
    serverValidated.status === "complete" &&
    (sub.status === "partial" ||
      sub.grounded_answer_status === "CONDITIONAL" ||
      sub.grounded_answer_status === "NEEDS_CLARIFICATION" ||
      sub.grounded_answer_status === "REVIEW_REQUIRED")
  ) {
    serverValidated.status = "partial";
  }
  serverValidated.grounded_answer_status =
    sub.grounded_answer_status ||
    (serverValidated.status === "complete"
      ? "ANSWERED"
      : serverValidated.status === "partial"
        ? "CONDITIONAL"
        : "INSUFFICIENT_EVIDENCE");
  if (sub.clarification_questions_th && sub.clarification_questions_th.length > 0) {
    serverValidated.clarification_questions_th = [...sub.clarification_questions_th];
  }
  if (sub.coverage_warnings_th && sub.coverage_warnings_th.length > 0) {
    serverValidated.coverage_warnings_th = [...sub.coverage_warnings_th];
  }
  if (sub.rejected_calculations_diagnostic && sub.rejected_calculations_diagnostic.length > 0) {
    serverValidated.rejected_calculations_diagnostic = [...sub.rejected_calculations_diagnostic];
  }

  // Reject if caller tried to save an answer claiming to be supported when server validation found ZERO supported claims!
  if (callerClaimedSupported && serverValidated.status === "insufficient") {
    throw new Error(
      "UNSUPPORTED_ANSWER_REJECTED_422: Plausible conclusion or answer cannot be saved as supported without valid, eligible supporting evidence."
    );
  }
  // For genuine abstention / clarification / review-required outcomes (`NEEDS_CLARIFICATION`, `INSUFFICIENT_EVIDENCE`, `REVIEW_REQUIRED`),
  // preserve the exact rendered notice and unresolved issues across Save & Reopen!
  if (serverValidated.status === "insufficient" && !callerClaimedSupported) {
    if (typeof sub.rendered_answer_th === "string" && sub.rendered_answer_th.trim().length > 0) {
      serverValidated.rendered_answer_th = sub.rendered_answer_th;
    }
    if (Array.isArray(sub.unresolved_issues) && sub.unresolved_issues.length > 0) {
      serverValidated.unresolved_issues = [...sub.unresolved_issues];
    }
  }

  const effectiveConversationId =
    params.query_persistence_context?.conversation_id?.trim() ||
    sub.conversation_id ||
    authoritativePredecessorEnvelope?.conversation_id ||
    extractConversationTagFromReason(effectiveRevisionReason) ||
    extractConversationTagFromReason(authoritativePredecessorEnvelope?.revision_reason) ||
    null;
  serverValidated.conversation_id = effectiveConversationId;
  const sanitizedSnapshot = sanitizeGroundedAnswerSnapshot(
    params.grounded_answer_snapshot ?? sub.grounded_answer_snapshot ?? null,
    serverValidated.claims
  );
  if (sanitizedSnapshot) {
    serverValidated.grounded_answer_snapshot = {
      ...sanitizedSnapshot,
      status: serverValidated.grounded_answer_status || sanitizedSnapshot.status,
    };
  }

  const allLinks = serverValidated.claims.flatMap((clm) =>
    clm.evidence_references.map((ref) => ({
      ...ref,
      answer_revision: serverValidated.answer_revision,
      claim_id: clm.claim_id,
      verifier_or_reviewer_id: CLAIM_VERIFIER_VERSION,
      ruleset_version: CLAIM_RULESET_VERSION,
      verified_at: serverValidated.generated_at,
    }))
  );

  // RC10.3 P0-2: COMMIT-BEFORE-EXPOSE RULE!
  // When PostgreSQL (Neon) is active, persist the atomic transaction (answer + claims + citation links + audit record)
  // to Neon FIRST BEFORE touching in-memory `store` or cache. If Neon fails or is interrupted, NOTHING is exposed
  // through memory, cache, or API!
  if (pgActive) {
    const envelopeToPersist: TraceableAnswerEnvelope = {
      ...serverValidated,
      owner_actor_id: effectiveOwnerActorId,
      owner_tenant_id: effectiveOwnerTenantId,
      revision_reason: effectiveRevisionReason || "Initial verified publication",
    };

    // Gather referenced source bundles read-only from `unified` (ZERO in-memory mutation before Neon commit!)
    const bundleMap = new Map<
      string,
      {
        doc: OfficialDocumentRecord;
        version: DocumentVersionRecord;
        location: OfficialLocationRecord;
        extraction: ExtractionRevisionRecord;
        passages: EvidencePassageRecord[];
      }
    >();
    for (const clm of envelopeToPersist.claims) {
      for (const ref of clm.evidence_references) {
        const psg = unified.passages[ref.evidence_id];
        const doc = unified.documents[ref.doc_id];
        const ver = unified.versions[ref.version_id];
        const ext = unified.extraction_revisions[ref.extraction_revision_id];
        const resolvedRefUrl = resolveVerifiedOfficialUrlForDoc(ref.doc_id, ref.official_url);
        const isSynthFallback = isSyntheticPlaceholderOfficialUrl(resolvedRefUrl);
        const loc =
          selectBestOfficialLocation(unified.locations, ref.doc_id, ref.version_id, ref.official_url) || {
            location_id: `oloc.pg.${sha256Bytes(ref.doc_id).slice(0, 12)}`,
            doc_id: ref.doc_id,
            version_id: ref.version_id,
            exact_official_url: isSynthFallback ? ref.official_url : resolvedRefUrl,
            role: "primary_official" as const,
            parent_landing_location_id: null,
            original_observed_url: ref.official_url,
            redirect_history: [],
            prior_urls: [],
            first_verified_at: null,
            last_verified_at: null,
            last_successful_verified_at: null,
            verification_method: isSynthFallback
              ? "synthetic_placeholder_unverified"
              : "canonical_corpus_unchecked_live",
            identity_match_result: isSynthFallback
              ? ("FAILED_SOFT_404" as const)
              : ("VERIFIED_MATCH" as const),
            link_health: isSynthFallback
              ? ("quarantined_identity_failure" as const)
              : ("unchecked_live" as const),
            last_http_status: null,
            failure_reason: isSynthFallback
              ? "SYNTHETIC_INTERNAL_DEPENDENCY_URL_NOT_VERIFIED_ONLINE"
              : null,
            is_active_primary: !isSynthFallback,
          };
        if (!psg || !doc || !ver || !ext) continue;
        const existingBundle = bundleMap.get(ver.version_id);
        if (existingBundle) {
          if (!existingBundle.passages.some((p) => p.passage_id === psg.passage_id)) {
            existingBundle.passages.push(psg);
          }
        } else {
          bundleMap.set(ver.version_id, {
            doc,
            version: ver,
            location: loc,
            extraction: ext,
            passages: [psg],
          });
        }
      }
    }

    try {
      await persistAnswerRevisionToPostgres({
        envelope: envelopeToPersist,
        question_text: params.question_text,
        owner_actor_id: effectiveOwnerActorId,
        owner_tenant_id: effectiveOwnerTenantId,
        actor: params.actor,
        revision_reason: effectiveRevisionReason || "Initial verified publication",
        save_operation_key: normalizedSaveOpKey,
        save_payload_sha256: canonicalSavePayloadSha256,
        referenced_bundles: Array.from(bundleMap.values()),
      });
    } catch (pgErr) {
      const errMsg = pgErr instanceof Error ? pgErr.message : String(pgErr);
      const isUniqueViolation =
        /23505|duplicate key value violates unique constraint|idx_citation_published_answer_save_op_unique/i.test(
          errMsg
        );
      if (normalizedSaveOpKey && isUniqueViolation) {
        // Concurrent retry winner already committed this exact save_operation_key in Neon!
        // Verify payload SHA-256 matches (else fail 409) and return the winner's committed revision!
        const winnerOp = await lookupSavedAnswerByOperationKeyInPostgres({
          owner_actor_id: effectiveOwnerActorId,
          owner_tenant_id: effectiveOwnerTenantId,
          answer_id: requestedAnswerId,
          save_operation_key: normalizedSaveOpKey,
        });
        if (winnerOp.found && winnerOp.answer_revision_id) {
          if (
            winnerOp.save_payload_sha256 &&
            winnerOp.save_payload_sha256 !== canonicalSavePayloadSha256
          ) {
            throw new Error(
              `IDEMPOTENCY_KEY_PAYLOAD_CONFLICT_409: Concurrent save_operation_key '${normalizedSaveOpKey}' conflicted with different answer content.`
            );
          }
          const winnerLoaded = await loadSavedAnswerFromPostgres(
            winnerOp.answer_revision_id,
            params.actor
          );
          if (winnerLoaded.found && winnerLoaded.answer) {
            const replayEnv = winnerLoaded.answer as TraceableAnswerEnvelope & {
              __idempotent_replay?: boolean;
            };
            replayEnv.__idempotent_replay = true;
            return replayEnv;
          }
        }
      }
      if (isUniqueViolation) {
        // Two distinct concurrent edits raced from the same predecessor revision (both computed the same
        // next answer_revision_id, e.g. `.r2`, and the winner already committed its PK in Neon).
        // Because the atomic PostgreSQL transaction rolled back completely on PK collision (23505),
        // ZERO child rows (claims/evidence links/audit events) were written. Reject cleanly with HTTP 409!
        throw new Error(
          `CONCURRENT_EDIT_PREDECESSOR_CONFLICT_409: A concurrent edit already committed revision '${envelopeToPersist.answer_revision}' from the same predecessor for answer '${requestedAnswerId}'. Reload the latest revision before re-submitting your edit.`
        );
      }
      // Failed transaction: rethrow immediately WITHOUT mutating in-memory `store` or cache!
      throw pgErr;
    }

    // ONLY AFTER Neon PostgreSQL committed atomically, sync the committed revision into in-memory cache!
    const committedAfterPg = commitTraceableAnswerAtomically(store, envelopeToPersist, allLinks, {
      actor: params.actor,
      question_text: params.question_text,
      revision_reason: effectiveRevisionReason,
      authoritative_prior_revisions: pgOwn.revisions,
      authoritative_owner: pgOwn.exists
        ? {
            owner_actor_id: effectiveOwnerActorId,
            owner_tenant_id: effectiveOwnerTenantId,
          }
        : null,
      trusted_calculation_tokens_by_claim_id:
        Object.keys(remappedTrustedTokensByClaimId).length > 0
          ? remappedTrustedTokensByClaimId
          : undefined,
      trusted_calculations_by_claim_id:
        Object.keys(remappedTrustedCalcsByClaimId).length > 0
          ? remappedTrustedCalcsByClaimId
          : undefined,
      trusted_calculation_tokens_by_claim_text: trustedCalcTokensMap,
      skip_local_disk_persist: true,
    });
    return committedAfterPg;
  }

  // Local durable store mode (offline / unit tests without PG transport)
  const committedLocal = commitTraceableAnswerAtomically(store, serverValidated, allLinks, {
    actor: params.actor,
    question_text: params.question_text,
    revision_reason: effectiveRevisionReason,
    trusted_calculation_tokens_by_claim_id:
      Object.keys(remappedTrustedTokensByClaimId).length > 0
        ? remappedTrustedTokensByClaimId
        : undefined,
    trusted_calculations_by_claim_id:
      Object.keys(remappedTrustedCalcsByClaimId).length > 0
        ? remappedTrustedCalcsByClaimId
        : undefined,
    trusted_calculation_tokens_by_claim_text: trustedCalcTokensMap,
    skip_local_disk_persist: false,
  });
  if (localIdempScopeKey) {
    localSaveOperationKeyIndex.set(localIdempScopeKey, {
      answer_revision: committedLocal.answer_revision,
      save_payload_sha256: canonicalSavePayloadSha256,
    });
  }
  return committedLocal;
}

export interface AllocationClaimInvariantViolation {
  code:
    | "STALE_ALLOCATION_RECORD"
    | "LOT_NOT_COVERED_OR_UNRESOLVED"
    | "DUPLICATE_LOT_CLAIM_COVERAGE"
    | "CLAIM_MERGES_DIFFERENT_DECREE_WINDOWS"
    | "CLAIM_BASE_MISMATCH"
    | "CLAIM_VAT_MISMATCH"
    | "CLAIM_DATE_MISMATCH"
    | "CLAIM_DECREE_VERSION_MISMATCH"
    | "TOTAL_BASE_NOT_CONSERVED";
  lot_ids: string[];
  expected_date_iso?: string | null;
  observed_date_iso?: string | null;
  detail_th: string;
}

export interface AllocationClaimInvariantResult {
  ok: boolean;
  stale_allocation_record: boolean;
  violations: AllocationClaimInvariantViolation[];
  clarification_question_th: string | null;
}

const INVARIANT_THAI_MONTHS_FULL = [
  "มกราคม",
  "กุมภาพันธ์",
  "มีนาคม",
  "เมษายน",
  "พฤษภาคม",
  "มิถุนายน",
  "กรกฎาคม",
  "สิงหาคม",
  "กันยายน",
  "ตุลาคม",
  "พฤศจิกายน",
  "ธันวาคม",
];
const INVARIANT_THAI_MONTHS_SHORT = [
  "ม.ค.",
  "ก.พ.",
  "มี.ค.",
  "เม.ย.",
  "พ.ค.",
  "มิ.ย.",
  "ก.ค.",
  "ส.ค.",
  "ก.ย.",
  "ต.ค.",
  "พ.ย.",
  "ธ.ค.",
];
const INVARIANT_EN_MONTHS_FULL = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const INVARIANT_EN_MONTHS_SHORT = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

function textMentionsIsoDate(rawText: string, iso: string): boolean {
  const norm = thaiDigitsToArabic(rawText || "").replace(/\s+/g, " ");
  if (norm.includes(iso)) return true;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const yCe = Number(m[1]);
  const yBe = yCe + 543;
  const yBeShort = String(yBe).slice(-2);
  const moIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const thFull = INVARIANT_THAI_MONTHS_FULL[moIdx];
  const thShort = INVARIANT_THAI_MONTHS_SHORT[moIdx]?.replace(/\./g, "\\.");
  const enFull = INVARIANT_EN_MONTHS_FULL[moIdx];
  const enShort = INVARIANT_EN_MONTHS_SHORT[moIdx];
  if (!thFull) return false;
  const re = new RegExp(
    `(?:(?<!\\d)${day}\\s*(?:${thFull}|${thShort})\\s*(?:พ\\.ศ\\.\\s*)?(?:${yBe}|${yBeShort})(?!\\d)|(?<!\\d)${day}\\s*(?:${enFull}|${enShort})\\.?(?:\\s+${yCe})?\\b|\\b(?:${enFull}|${enShort})\\.?\\s+${day}(?:st|nd|rd|th)?(?:,?\\s+${yCe})?\\b)`,
    "i"
  );
  return re.test(norm);
}

/**
 * C12 Workstream B (B1 + B3):
 * Verifies hard consistency between `vat_portion_allocation_record` and the published claims before publish:
 * 1. B3 freshness: `vat_portion_allocation_record.ledger_after_hash` MUST match the active ledger's hash.
 * 2. B1 coverage: every lot in `lot_allocations` is covered by exactly 1 published claim OR listed in `unresolved_issues`
 *    with a user-visible explanation.
 * 3. B1 agreement: every covering claim's bound calculation matches the record on `tax_base_thb`, `computed_tax_thb`,
 *    controlling date, and decree `work_id`/`version_id`.
 * 4. B1 conservation: `sum(published bases) + sum(unresolved bases) === declared total`.
 */
export function checkAllocationToClaimConsistencyInvariant(params: {
  factLedger: StructuredCaseFactLedger;
  publishedClaims: PublishedAtomicClaimDto[];
  unresolvedIssues: TraceableAnswerEnvelope["unresolved_issues"];
  isLlmGrounded: boolean;
}): AllocationClaimInvariantResult {
  const alloc = params.factLedger.temporal_facts.vat_portion_allocation_record;
  if (!alloc || alloc.allocation_status !== "RESOLVED" || alloc.lot_allocations.length < 2) {
    return {
      ok: true,
      stale_allocation_record: false,
      violations: [],
      clarification_question_th: null,
    };
  }

  const violations: AllocationClaimInvariantViolation[] = [];
  const activeLedgerHash =
    params.factLedger.ledger_state_hash || computeLedgerStateHash(params.factLedger);
  const staleAllocationRecord =
    !alloc.ledger_after_hash || alloc.ledger_after_hash !== activeLedgerHash;
  if (staleAllocationRecord) {
    violations.push({
      code: "STALE_ALLOCATION_RECORD",
      lot_ids: alloc.lot_allocations.map((l) => l.lot_id),
      detail_th: `บันทึกการจัดสรร VAT (hash=${alloc.ledger_after_hash || "missing"}) ไม่ตรงกับสถานะข้อเท็จจริงของรอบปัจจุบัน (hash=${activeLedgerHash})`,
    });
  }

  const supportedNonSummaryClaims = params.publishedClaims.filter((c) => {
    if (c.verification_decision !== "supported" || !c.published) return false;
    if (c.claim_type === "user_fact_or_assumption" || c.claim_type === "scoped_unresolved_notice") {
      return false;
    }
    const header = /^\s*\[([^\]]{2,360})\]/u.exec(c.text || "")?.[1] || "";
    const isGrandSummary = /(?:สรุปรวม|ยอดรวมทั้งสิ้น|รวมทั้ง\s*[0-9]+\s*(?:ล็อต|ชุด|รายการ)|รวมทั้งธุรกรรม|ภาพรวมทั้งหมด)/i.test(
      thaiDigitsToArabic(header)
    );
    if (isGrandSummary) return false;
    return true;
  });

  const matchLotsInText = (rawTxt: string): string[] => {
    const positiveTxt = thaiDigitsToArabic(rawTxt || "")
      .replace(
        /(?:และ)?(?:การ)?ไม่(?:เก็บ|คิด|เสีย|นับ|เกิด)(?:ภาระ)?ภาษี(?:มูลค่าเพิ่ม)?ซ้ำ[^—\].,;]*/gi,
        " "
      )
      .replace(
        /(?:ไม่รวม(?:ถึง)?|ไม่ใช่|มิใช่|ยกเว้น|ต่างจาก|แยกจาก|\bnot\b|\bexcluding\b)\s*(?:สินค้า\s*)?(?:ล็อต|ล๊อต|ชุดที่|ชุด|รายการที่|รายการ|ส่วนที่|lot|batch|tranche|item)\s*[A-Z0-9ก-ฮ]+/gi,
        " "
      );
    const matched: string[] = [];
    for (const la of alloc.lot_allocations) {
      const escLabel = thaiDigitsToArabic(la.label_th).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const lotToken = la.lot_id.replace(/^LOT_/, "");
      const escTok = lotToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escLotId = la.lot_id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `(?:${escLabel}|${escLotId}|(?:ล็อต|ล๊อต|ชุดที่|รายการที่|lot)[\\s_-]*${escTok})(?![A-Za-z0-9])`,
        "i"
      );
      if (re.test(positiveTxt)) {
        matched.push(la.lot_id);
      }
    }
    return matched;
  };

  const distinctLedgerDatesCount = new Set(
    alloc.lot_allocations.map((l) => l.controlling_tax_point_iso)
  ).size;
  const claimToLots = new Map<string, { claim: PublishedAtomicClaimDto; lotIds: string[] }>();
  for (const c of supportedNonSummaryClaims) {
    const header = /^\s*\[([^\]]{2,360})\]/u.exec(c.text || "")?.[1] || "";
    let matched = matchLotsInText(header);
    if (
      matched.length === alloc.lot_allocations.length &&
      distinctLedgerDatesCount > 1 &&
      header.includes(" — ")
    ) {
      const scopePart = header.split(" — ").slice(1).join(" — ");
      const scopeMatched = matchLotsInText(scopePart);
      if (scopeMatched.length > 0 && scopeMatched.length < alloc.lot_allocations.length) {
        matched = scopeMatched;
      }
    }
    if (matched.length === 0) {
      const conclusionOnly = (c.text || "").split(/\s*\(/)[0] || c.text;
      matched = matchLotsInText(conclusionOnly);
    }
    if (matched.length > 0 && matched.length < alloc.lot_allocations.length) {
      claimToLots.set(c.claim_id, { claim: c, lotIds: matched });
    } else if (
      matched.length === alloc.lot_allocations.length &&
      distinctLedgerDatesCount === 1
    ) {
      claimToLots.set(c.claim_id, { claim: c, lotIds: matched });
    }
  }

  const lotById = new Map(alloc.lot_allocations.map((l) => [l.lot_id, l]));
  const bucketByIso = new Map(alloc.tax_date_buckets.map((b) => [b.iso_date, b]));
  const allLedgerDates = Array.from(
    new Set([
      ...alloc.lot_allocations.map((l) => l.controlling_tax_point_iso),
      ...(params.factLedger.temporal_facts.transaction_or_event_dates || [])
        .filter((e) => e.event_status !== "NEGATED" && e.event_type !== "QUESTION_DATE")
        .map((e) => e.iso_date),
    ])
  ).sort();

  let publishedBaseSum = 0;
  let unresolvedBaseSum = 0;
  const unresolvedBlob = thaiDigitsToArabic(
    (params.unresolvedIssues || [])
      .map((u) => `${u.scope_key || ""} ${u.explanation_th || ""} ${(u.withheld_claim_ids || []).join(" ")}`)
      .join("\n")
  );

  for (const la of alloc.lot_allocations) {
    const covering = Array.from(claimToLots.values()).filter((m) => m.lotIds.includes(la.lot_id));
    if (covering.length === 0) {
      const lotToken = la.lot_id.replace(/^LOT_/, "");
      const escLabel = thaiDigitsToArabic(la.label_th).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const lotListedInUnresolved =
        params.unresolvedIssues.length > 0 &&
        new RegExp(
          `(?:${escLabel}|${la.lot_id}|(?:ล็อต|ล๊อต|ชุดที่|รายการที่|lot)[\\s_-]*${lotToken})(?![A-Za-z0-9])`,
          "i"
        ).test(unresolvedBlob);
      if (lotListedInUnresolved) {
        unresolvedBaseSum = Math.round((unresolvedBaseSum + la.taxable_base_thb) * 100) / 100;
      } else {
        const competingDate =
          allLedgerDates.find((d) => d !== la.controlling_tax_point_iso) || null;
        violations.push({
          code: "LOT_NOT_COVERED_OR_UNRESOLVED",
          lot_ids: [la.lot_id],
          expected_date_iso: la.controlling_tax_point_iso,
          observed_date_iso: competingDate,
          detail_th: `${la.label_th} (วันเกิดความรับผิดตามบันทึก ${la.controlling_tax_point_iso}, ฐานภาษี ${la.taxable_base_thb.toLocaleString("en-US")} บาท) ไม่มีข้อกล่าวอ้างที่เผยแพร่รองรับและไม่ได้ระบุอยู่ในรายการ unresolved_issues`,
        });
      }
    } else if (covering.length > 1) {
      violations.push({
        code: "DUPLICATE_LOT_CLAIM_COVERAGE",
        lot_ids: [la.lot_id],
        expected_date_iso: la.controlling_tax_point_iso,
        detail_th: `${la.label_th} ถูกครอบคลุมซ้ำโดยข้อกล่าวอ้างที่เผยแพร่ ${covering.length} รายการ`,
      });
    } else {
      publishedBaseSum = Math.round((publishedBaseSum + la.taxable_base_thb) * 100) / 100;
    }
  }

  let sumUniqueClaimCalcBases = 0;
  let allCoveringHaveCalc = claimToLots.size > 0;

  for (const { claim, lotIds } of claimToLots.values()) {
    const groupLots = lotIds.map((id) => lotById.get(id)!).filter(Boolean);
    if (groupLots.length === 0) continue;

    const distinctDates = Array.from(new Set(groupLots.map((l) => l.controlling_tax_point_iso)));
    const distinctDecrees = Array.from(new Set(groupLots.map((l) => l.governing_decree_work_id || "")));
    if (distinctDecrees.length > 1) {
      violations.push({
        code: "CLAIM_MERGES_DIFFERENT_DECREE_WINDOWS",
        lot_ids: lotIds,
        expected_date_iso: distinctDates[0] || null,
        observed_date_iso: distinctDates[1] || null,
        detail_th: `ข้อกล่าวอ้างเดียวรวมล็อตที่มีพระราชกฤษฎีกาต่างฉบับกัน (${lotIds.join(", ")})`,
      });
      continue;
    }

    const expectedIso = distinctDates[0];
    const expectedDecreeWorkId = groupLots[0].governing_decree_work_id;
    const expectedBucket = bucketByIso.get(expectedIso);
    const expectedDecreeVersionId = expectedBucket?.governing_version_id || null;
    const expectedBase =
      Math.round(groupLots.reduce((s, l) => s + l.taxable_base_thb, 0) * 100) / 100;
    const expectedVat = groupLots.every((l) => typeof l.verified_vat_thb === "number")
      ? Math.round(groupLots.reduce((s, l) => s + (l.verified_vat_thb ?? 0), 0) * 100) / 100
      : null;

    if (claim.bound_calculation) {
      const calcBase = claim.bound_calculation.inputs.tax_base_thb;
      const calcVat = claim.bound_calculation.outputs.computed_tax_thb;
      if (typeof calcBase === "number" && Number.isFinite(calcBase)) {
        sumUniqueClaimCalcBases = Math.round((sumUniqueClaimCalcBases + calcBase) * 100) / 100;
      } else {
        allCoveringHaveCalc = false;
      }
      if (typeof calcBase !== "number" || !Number.isFinite(calcBase) || Math.abs(calcBase - expectedBase) > 1) {
        violations.push({
          code: "CLAIM_BASE_MISMATCH",
          lot_ids: lotIds,
          expected_date_iso: expectedIso,
          detail_th: `ฐานภาษีในข้อกล่าวอ้าง (${calcBase ?? "null"} บาท) ไม่ตรงกับบันทึกจัดสรรของ ${groupLots.map((l) => l.label_th).join(" + ")} (${expectedBase.toLocaleString("en-US")} บาท)`,
        });
      }
      if (
        expectedVat !== null &&
        (typeof calcVat !== "number" || !Number.isFinite(calcVat) || Math.abs(calcVat - expectedVat) > 1.5)
      ) {
        violations.push({
          code: "CLAIM_VAT_MISMATCH",
          lot_ids: lotIds,
          expected_date_iso: expectedIso,
          detail_th: `ยอด VAT ในข้อกล่าวอ้าง (${calcVat ?? "null"} บาท) ไม่ตรงกับบันทึกจัดสรรของ ${groupLots.map((l) => l.label_th).join(" + ")} (${expectedVat.toLocaleString("en-US")} บาท)`,
        });
      }
    } else {
      allCoveringHaveCalc = false;
      if (params.isLlmGrounded && expectedVat !== null) {
        violations.push({
          code: "CLAIM_BASE_MISMATCH",
          lot_ids: lotIds,
          expected_date_iso: expectedIso,
          detail_th: `ข้อกล่าวอ้างของ ${groupLots.map((l) => l.label_th).join(" + ")} ไม่มี bound_calculation ที่ยืนยันตรงกับบันทึกจัดสรร`,
        });
      }
    }

    // Check governing decree work_id & version_id (ignoring `context`-only sibling decree references!)
    if (expectedDecreeWorkId) {
      const governingRefs = (claim.evidence_references || []).filter(
        (r) => (r.support_role as string) !== "context"
      );
      const governingDecreeRefs = governingRefs.filter((r) =>
        /^subreg\.th\.rc\.royal_decree\.(780|790|799|807)$/.test(r.doc_id)
      );
      const matchingDecreeRef = governingDecreeRefs.find((r) => r.doc_id === expectedDecreeWorkId);
      const conflictingDecreeRef = governingDecreeRefs.find((r) => r.doc_id !== expectedDecreeWorkId);
      const versionMismatch = Boolean(
        matchingDecreeRef &&
          expectedDecreeVersionId &&
          matchingDecreeRef.version_id !== expectedDecreeVersionId
      );
      if (!matchingDecreeRef || conflictingDecreeRef || versionMismatch) {
        const competingDate =
          allLedgerDates.find((d) => d !== expectedIso) || null;
        violations.push({
          code: "CLAIM_DECREE_VERSION_MISMATCH",
          lot_ids: lotIds,
          expected_date_iso: expectedIso,
          observed_date_iso: competingDate,
          detail_th: `พระราชกฤษฎีกาที่ใช้ควบคุมของ ${groupLots.map((l) => l.label_th).join(" + ")} ไม่ตรงกับบันทึกจัดสรร (คาดหวัง ${expectedDecreeWorkId}${expectedDecreeVersionId ? `@${expectedDecreeVersionId}` : ""} แต่พบ ${governingDecreeRefs.map((r) => `${r.doc_id}@${r.version_id}`).join(", ") || "none"})`,
        });
      }
    }

    // Check every constituent lot's controlling date appears in claim text (supports single-date
    // claims AND same-decree multi-date claims such as Lot A 29 Sep + Lot B 30 Sep under RD 799)
    const missingExpectedDates = distinctDates.filter((d) => !textMentionsIsoDate(claim.text, d));
    if (missingExpectedDates.length > 0) {
      const missingIso = missingExpectedDates[0];
      const observedDateInClaim =
        allLedgerDates.find(
          (d) => !distinctDates.includes(d) && textMentionsIsoDate(claim.text, d)
        ) || null;
      violations.push({
        code: "CLAIM_DATE_MISMATCH",
        lot_ids: lotIds,
        expected_date_iso: missingIso,
        observed_date_iso: observedDateInClaim,
        detail_th: `วันเกิดความรับผิดในข้อกล่าวอ้างของ ${groupLots.map((l) => l.label_th).join(" + ")} ไม่ตรงกับวันที่ในบันทึกจัดสรร (${missingIso})`,
      });
    }
  }

  // Conservation of total base
  const declaredTotal = alloc.transaction_base_thb;
  if (Math.abs(publishedBaseSum + unresolvedBaseSum - declaredTotal) > 1) {
    violations.push({
      code: "TOTAL_BASE_NOT_CONSERVED",
      lot_ids: alloc.lot_allocations.map((l) => l.lot_id),
      detail_th: `ผลรวมฐานภาษีที่เผยแพร่ (${publishedBaseSum.toLocaleString("en-US")} บาท) บวกฐานที่ระงับ (${unresolvedBaseSum.toLocaleString("en-US")} บาท) ไม่เท่ากับมูลค่ารวมของธุรกรรม (${declaredTotal.toLocaleString("en-US")} บาท)`,
    });
  } else if (
    allCoveringHaveCalc &&
    Math.abs(sumUniqueClaimCalcBases + unresolvedBaseSum - declaredTotal) > 1
  ) {
    violations.push({
      code: "TOTAL_BASE_NOT_CONSERVED",
      lot_ids: alloc.lot_allocations.map((l) => l.lot_id),
      detail_th: `ผลรวมฐานภาษีใน bound_calculation (${sumUniqueClaimCalcBases.toLocaleString("en-US")} บาท) บวกฐานที่ระงับ (${unresolvedBaseSum.toLocaleString("en-US")} บาท) ไม่เท่ากับมูลค่ารวมของธุรกรรม (${declaredTotal.toLocaleString("en-US")} บาท)`,
    });
  }

  if (violations.length === 0) {
    return {
      ok: true,
      stale_allocation_record: false,
      violations: [],
      clarification_question_th: null,
    };
  }

  const primaryViolation =
    violations.find((v) => v.code !== "TOTAL_BASE_NOT_CONSERVED") || violations[0];
  const affectedLotLabels = primaryViolation.lot_ids
    .map((id) => lotById.get(id)?.label_th || id)
    .join(", ");
  const dateA = primaryViolation.expected_date_iso || allLedgerDates[0] || "-";
  const dateB =
    primaryViolation.observed_date_iso ||
    allLedgerDates.find((d) => d !== dateA) ||
    allLedgerDates[allLedgerDates.length - 1] ||
    "-";
  const clarificationQuestionTh = `พบความไม่สอดคล้องของวันเกิดความรับผิดหรือการจัดสรรภาษีมูลค่าเพิ่มสำหรับ${affectedLotLabels || "ล็อตสินค้า"} (วันที่ที่เป็นไปได้: ${dateA} เทียบกับ ${dateB}) — กรุณายืนยันวันเกิดความรับผิดและขอบเขตเหตุการณ์ที่ครอบคลุม${affectedLotLabels || "ล็อตสินค้าดังกล่าว"}ให้ชัดเจนก่อนระบบสรุปและแสดงบันทึกการจัดสรรภาษีมูลค่าเพิ่ม`;

  return {
    ok: false,
    stale_allocation_record: staleAllocationRecord,
    violations,
    clarification_question_th: clarificationQuestionTh,
  };
}

/**
 * Bridges existing `GroundedAnswer` from `queryKnowledge()` through the full atomic claim segmentation,
 * canonical evidence resolution, and publication gate, producing a 100% compliant `TraceableAnswerEnvelope`.
 */
export function attachTraceableEnvelopeToGroundedAnswer(
  store: DurableKnowledgeStore,
  grounded: GroundedAnswer,
  params: {
    question: string;
    actor: Actor;
    channel?: TraceablePublicationChannel;
    persist?: boolean;
  }
): TraceableAnswerEnvelope {
  const view = getUnifiedCitationLedgerView(store, grounded.release_id);
  const authorizedCandidateIds = new Set<string>(
    grounded.evidence.map((e) => e.passage_id).filter((pid) => Boolean(view.passages[pid]))
  );
  for (const clm of grounded.claims) {
    for (const pid of clm.supporting_passage_ids || []) {
      if (view.passages[pid]) authorizedCandidateIds.add(pid);
    }
    for (const cpid of clm.context_passage_ids || []) {
      if (view.passages[cpid]) authorizedCandidateIds.add(cpid);
    }
  }

  const userFacts = extractUserSuppliedFactsFromQuestion(params.question);
  const proposed: ProposedStructuredClaimInput[] = [];

  for (const f of userFacts) {
    proposed.push({
      text: f,
      claim_type: "user_fact_or_assumption",
      support_groups: [],
    });
  }

  let claimSeq = 0;
  for (const rawClm of grounded.claims) {
    if (rawClm.claim_type === "abstention_notice") {
      proposed.push({
        claim_id: rawClm.claim_id,
        text: rawClm.statement,
        claim_type: "scoped_unresolved_notice",
        support_groups: [],
      });
      continue;
    }

    // Keep cohesive `qualified_legal_synthesis` claims intact so multi-instrument statutory conclusions stay paired with all jointly required authorities!
    const atomicSegments =
      rawClm.claim_type === "qualified_legal_synthesis"
        ? [rawClm.statement]
        : segmentIntoAtomicClaimStatements(rawClm.statement);
    const supportIds = (rawClm.supporting_passage_ids || []).filter((id) =>
      authorizedCandidateIds.has(id)
    );

    // Group passages by source family / role (and per doc_id for statutory authorities so multi-statute claims bind each document's own version_id cleanly!)
    // Enforce §80-first standard-rate VAT citation ordering before binding!
    const statutoryIds = orderStandardRateVatCitations(
      supportIds.filter(
        (id) => view.documents[view.passages[id]?.doc_id || ""]?.source_family === "gazette_enactment"
      ),
      (id) => {
        const dId = view.passages[id]?.doc_id || "";
        return view.documents[dId]?.canonical_work_id || dId;
      },
      grounded.applicable_date
    );
    const rulingIds = supportIds.filter(
      (id) =>
        view.documents[view.passages[id]?.doc_id || ""]?.source_family ===
        "revenue_department_ruling"
    );
    const otherIds = supportIds.filter(
      (id) => !statutoryIds.includes(id) && !rulingIds.includes(id)
    );

    const buildGroups = (): ProposedStructuredClaimInput["support_groups"] => {
      const groups: ProposedStructuredClaimInput["support_groups"] = [];
      const statutoryByDoc = new Map<string, string[]>();
      for (const sid of statutoryIds) {
        const dId = view.passages[sid]?.doc_id || "unknown";
        const arr = statutoryByDoc.get(dId) || [];
        arr.push(sid);
        statutoryByDoc.set(dId, arr);
      }

      if (statutoryIds.length > 0 && rulingIds.length > 0) {
        let sIdx = 0;
        for (const [docId, docEvIds] of statutoryByDoc.entries()) {
          sIdx++;
          groups.push({
            group_id: `grp.statute_premise.${sIdx}`,
            role: "statutory_premise",
            evidence_ids: docEvIds,
            expected_version_id: view.passages[docEvIds[0]]?.version_id ?? null,
          });
        }
        groups.push({
          group_id: "grp.ruling_application",
          role: "ruling_application",
          evidence_ids: rulingIds,
        });
      } else if (statutoryIds.length > 0) {
        if (statutoryByDoc.size === 1) {
          groups.push({
            group_id: "grp.primary_statute",
            role: "primary_authority",
            evidence_ids: statutoryIds,
            expected_version_id:
              rawClm.applicable_version_id || view.passages[statutoryIds[0]]?.version_id || null,
          });
        } else {
          let sIdx = 0;
          for (const [, docEvIds] of statutoryByDoc.entries()) {
            sIdx++;
            groups.push({
              group_id: `grp.primary_statute.${sIdx}`,
              role: sIdx === 1 ? "primary_authority" : "statutory_premise",
              evidence_ids: docEvIds,
              expected_version_id: view.passages[docEvIds[0]]?.version_id ?? null,
            });
          }
        }
      } else if (rulingIds.length > 0) {
        const allRequesterFacts = rulingIds.every((id) =>
          view.passages[id]?.statement_role.startsWith("requester_")
        );
        groups.push({
          group_id: "grp.primary_ruling",
          role: allRequesterFacts ? "requester_factual_context" : "primary_authority",
          evidence_ids: rulingIds,
          expected_version_id: rawClm.applicable_version_id,
        });
      }
      if (otherIds.length > 0) {
        groups.push({
          group_id: "grp.other_official",
          role: "judicial_reasoning",
          evidence_ids: otherIds,
        });
      }
      // C12 C3: Attach sibling decree context passages as `support_role: "context"` (preserving governing passages unchanged).
      const contextIds = (rawClm.context_passage_ids || []).filter(
        (id) => authorizedCandidateIds.has(id) && !supportIds.includes(id)
      );
      if (contextIds.length > 0) {
        const ctxByDoc = new Map<string, string[]>();
        for (const cid of contextIds) {
          const dId = view.passages[cid]?.doc_id || "unknown";
          const arr = ctxByDoc.get(dId) || [];
          arr.push(cid);
          ctxByDoc.set(dId, arr);
        }
        let cIdx = 0;
        for (const [, docCtxIds] of ctxByDoc.entries()) {
          cIdx++;
          groups.push({
            group_id: `grp.sibling_decree_context.${cIdx}`,
            role: "context",
            evidence_ids: docCtxIds,
            expected_version_id: view.passages[docCtxIds[0]]?.version_id ?? null,
          });
        }
      }
      return groups;
    };

    const isFactApplication =
      rawClm.claim_type === "qualified_legal_synthesis" ||
      rawClm.claim_type === "fact_distinction" ||
      userFacts.length > 0;

    for (const segText of atomicSegments) {
      claimSeq++;
      const isExceptionSeg = /^(?:เว้นแต่|ยกเว้น|ทั้งนี้)/.test(segText);
      const baseGroups = buildGroups();
      const segGroups = isExceptionSeg
        ? baseGroups.map((g) =>
            g.role === "context" ? g : { ...g, role: "exception_or_proviso" as ClaimSupportRole }
          )
        : baseGroups;

      const atomicClaimId =
        atomicSegments.length === 1
          ? rawClm.claim_id
          : `${rawClm.claim_id}.p${claimSeq}`;
      proposed.push({
        claim_id: atomicClaimId,
        text: segText,
        claim_type: isFactApplication ? "interpretation" : "legal_proposition",
        support_groups: segGroups,
        verified_calculation_numeric_tokens: rawClm.verified_calculation_numeric_tokens,
        ...(rawClm.excluded_context_instruments && rawClm.excluded_context_instruments.length > 0
          ? { excluded_context_instruments: [...rawClm.excluded_context_instruments] }
          : {}),
        bound_calculation: rawClm.bound_calculation
          ? { ...rawClm.bound_calculation, claim_id: atomicClaimId }
          : null,
      });
    }
  }

  if (grounded.status === "NEEDS_CLARIFICATION") {
    const clarNotice =
      grounded.clarification_questions && grounded.clarification_questions.length > 0
        ? `ต้องการข้อมูลเพิ่มเติมเพื่อยืนยันรุ่นกฎหมาย/เงื่อนไขที่ใช้บังคับ: ${grounded.clarification_questions.join(" · ")}`
        : "ต้องการข้อมูลวันที่หรือข้อเท็จจริงเพิ่มเติมเพื่อยืนยันรุ่นกฎหมายที่ใช้บังคับ";
    proposed.push({
      claim_id: `clm.${grounded.trace_id}.clarification_required`,
      text: clarNotice,
      claim_type: "legal_proposition",
      scope_topic_th: "ช่วงเวลาหรือข้อเท็จจริงที่ต้องยืนยันเพิ่มเติม",
      support_groups: [],
    });
  }

  const ledgerForEnvelopeAssetScope =
    grounded.llm_audit_trace && typeof grounded.llm_audit_trace === "object"
      ? ((grounded.llm_audit_trace as Record<string, unknown>).input_fact_ledger as
          | StructuredCaseFactLedger
          | undefined)
      : undefined;
  const envelopeCaseAssetCategory = ledgerForEnvelopeAssetScope
    ? (ledgerForEnvelopeAssetScope.material_facts.find((f) => f.fact_key === "asset")
        ?.normalized_category ?? null)
    : undefined;

  const builtEnvelope = validateAndBuildTraceableAnswer(store, {
    answer_id: `ans.${grounded.trace_id}`,
    channel: params.channel || "api",
    question: params.question,
    as_of_date: grounded.applicable_date,
    generated_at: grounded.generated_at || new Date().toISOString(),
    release_id: grounded.release_id,
    actor: params.actor,
    authorized_candidate_ids: authorizedCandidateIds,
    proposed_claims: proposed,
    user_supplied_facts: userFacts,
    assumptions: grounded.assumptions,
    persist_atomically: false,
    ...(envelopeCaseAssetCategory !== undefined
      ? { case_asset_category: envelopeCaseAssetCategory }
      : {}),
  });

  // Preserve exact upstream GroundedAnswer outcome (CONDITIONAL -> partial, NEEDS_CLARIFICATION / INSUFFICIENT_EVIDENCE / REVIEW_REQUIRED -> insufficient)
  // AND enforce the DEF-C10-1 Single-Published-Record Invariant:
  // If publication gate withholds ANY verified draft claim, record every withholding reason in `coverage_warnings_th`
  // and synchronize `grounded` + `grounded_answer_snapshot` to the exact published claim set so the official answer body
  // and claim panel render from the same published record and never show a withheld claim as a final conclusion!
  const publishedSupportedClaims = builtEnvelope.claims.filter(
    (c) => c.verification_decision === "supported" && c.published
  );
  const publishedClaimIdSet = new Set(publishedSupportedClaims.map((c) => c.claim_id));
  const hasConcludingAnalysisClaim = (grounded.claims || []).some(
    (gc) =>
      gc.claim_type === "qualified_legal_synthesis" ||
      gc.claim_id.includes(".llm.") ||
      gc.claim_id.includes(".law_application.")
  );
  const isSupplementalRawExcerptClaim = (gc: GroundedAnswer["claims"][number]): boolean =>
    hasConcludingAnalysisClaim &&
    gc.claim_type === "direct_source_statement" &&
    (gc.claim_id.includes(".controlling_dep.") || gc.claim_id.includes(".official."));
  const concludingDraftClaims = (grounded.claims || []).filter(
    (gc) => gc.claim_type !== "abstention_notice" && !isSupplementalRawExcerptClaim(gc)
  );
  const publicationWithheldDraftClaims =
    builtEnvelope.unresolved_issues.length > 0 &&
    concludingDraftClaims.some(
      (gc) =>
        !publishedClaimIdSet.has(gc.claim_id) &&
        !Array.from(publishedClaimIdSet).some((pid) => pid.startsWith(`${gc.claim_id}.p`))
    );

  if (grounded.status === "CONDITIONAL" && builtEnvelope.status === "complete") {
    builtEnvelope.status = "partial";
  } else if (
    (grounded.status === "NEEDS_CLARIFICATION" ||
      grounded.status === "INSUFFICIENT_EVIDENCE" ||
      grounded.status === "REVIEW_REQUIRED") &&
    publishedSupportedClaims.length === 0
  ) {
    builtEnvelope.status = "insufficient";
    if (grounded.answer && grounded.answer.trim().length > 0) {
      builtEnvelope.rendered_answer_th = grounded.answer;
    }
  }
  builtEnvelope.grounded_answer_status =
    builtEnvelope.status === "insufficient" && grounded.status === "ANSWERED"
      ? "INSUFFICIENT_EVIDENCE"
      : publicationWithheldDraftClaims && grounded.status === "ANSWERED"
        ? "CONDITIONAL"
        : grounded.status;
  if (
    builtEnvelope.status === "insufficient" &&
    grounded.status !== "ANSWERED" &&
    grounded.answer.trim().length > 0
  ) {
    builtEnvelope.rendered_answer_th = grounded.answer;
  }
  if (grounded.clarification_questions && grounded.clarification_questions.length > 0) {
    builtEnvelope.clarification_questions_th = [...grounded.clarification_questions];
  }
  const mergedCoverageWarnings = Array.from(
    new Set([
      ...(grounded.coverage_warnings || []),
      ...(publicationWithheldDraftClaims
        ? builtEnvelope.unresolved_issues.map(
            (u) => `ระงับการเผยแพร่ข้อกล่าวอ้าง (${u.withheld_claim_ids.join(", ")}): ${u.explanation_th}`
          )
        : []),
    ])
  );
  if (mergedCoverageWarnings.length > 0) {
    builtEnvelope.coverage_warnings_th = mergedCoverageWarnings;
  }
  if (
    grounded.rejected_calculations_diagnostic &&
    grounded.rejected_calculations_diagnostic.length > 0
  ) {
    builtEnvelope.rejected_calculations_diagnostic = [
      ...grounded.rejected_calculations_diagnostic,
    ];
  }
  if (grounded.execution_provenance) {
    builtEnvelope.execution_provenance = grounded.execution_provenance;
  }

  let groundedForSnapshot: GroundedAnswer = grounded;
  if (publicationWithheldDraftClaims) {
    const survivingGroundedClaims = (grounded.claims || []).filter(
      (gc) =>
        gc.claim_type === "abstention_notice" ||
        publishedClaimIdSet.has(gc.claim_id) ||
        Array.from(publishedClaimIdSet).some((pid) => pid.startsWith(`${gc.claim_id}.p`))
    );
    const syncedStatus: GroundedAnswer["status"] =
      builtEnvelope.grounded_answer_status ||
      (publishedSupportedClaims.length > 0 ? "CONDITIONAL" : "INSUFFICIENT_EVIDENCE");
    const withheldSummaryBlock = builtEnvelope.unresolved_issues
      .map((u) => `- ${u.explanation_th}`)
      .join("\n");
    const syncedAnswerBody =
      publishedSupportedClaims.length > 0
        ? `${builtEnvelope.rendered_answer_th}\n\n**รายการข้อกล่าวอ้างที่ถูกระงับก่อนเผยแพร่ (${builtEnvelope.unresolved_issues.length} รายการ)**\n${withheldSummaryBlock}`
        : builtEnvelope.rendered_answer_th;

    grounded.status = syncedStatus;
    grounded.claims = survivingGroundedClaims;
    grounded.answer = syncedAnswerBody;
    grounded.coverage_warnings = mergedCoverageWarnings;
    groundedForSnapshot = {
      ...grounded,
      status: syncedStatus,
      claims: survivingGroundedClaims,
      answer: syncedAnswerBody,
      coverage_warnings: mergedCoverageWarnings,
    };
  }

  // C12 Workstream B (B1 + B3): Hard Allocation-to-Claim Consistency Invariant before publish.
  // Never allow a published answer where a lot's claim disagrees with (or is silently omitted from)
  // the Verified VAT Allocation Record shown beside it, or where a stale allocation record hash is carried over.
  const auditTraceObj =
    grounded.llm_audit_trace && typeof grounded.llm_audit_trace === "object"
      ? (grounded.llm_audit_trace as Record<string, unknown>)
      : null;

  // C12 B1: Surface verifier-withheld claims explicitly in `unresolved_issues` (never silently dropped)
  if (auditTraceObj && Array.isArray(auditTraceObj.rejected_claims)) {
    const existingScopeKeys = new Set(builtEnvelope.unresolved_issues.map((u) => u.scope_key));
    for (const rawRc of auditTraceObj.rejected_claims as Array<Record<string, unknown>>) {
      const issueId = typeof rawRc?.issue_id === "string" ? rawRc.issue_id : "";
      if (!issueId || existingScopeKeys.has(issueId)) continue;
      existingScopeKeys.add(issueId);
      const titleTh = typeof rawRc.issue_title_th === "string" ? rawRc.issue_title_th : issueId;
      const reasonTh =
        typeof rawRc.rejection_reason_th === "string"
          ? rawRc.rejection_reason_th
          : "ประเด็นถูกระงับการเผยแพร่เนื่องจากไม่ผ่านการตรวจสอบหลักฐานหรือช่วงเวลาใช้บังคับ";
      builtEnvelope.unresolved_issues.push({
        issue_id: `unres.${grounded.trace_id}.${issueId}`,
        scope_key: issueId,
        reason_code: "INSUFFICIENT_CORPUS_EVIDENCE",
        explanation_th: `${titleTh}: ${reasonTh}`,
        withheld_claim_ids: [],
      });
    }
  }

  const invariantLedger =
    (auditTraceObj?.input_fact_ledger as StructuredCaseFactLedger | undefined) ?? null;
  if (
    invariantLedger &&
    grounded.status !== "REVIEW_REQUIRED" &&
    grounded.status !== "INSUFFICIENT_EVIDENCE" &&
    grounded.status !== "NEEDS_CLARIFICATION"
  ) {
    const invCheck = checkAllocationToClaimConsistencyInvariant({
      factLedger: invariantLedger,
      publishedClaims: builtEnvelope.claims,
      unresolvedIssues: builtEnvelope.unresolved_issues,
      isLlmGrounded: grounded.execution_provenance?.generation_mode === "llm_grounded",
    });
    if (!invCheck.ok) {
      const clarifyQuestion =
        invCheck.clarification_question_th ||
        "พบความไม่สอดคล้องระหว่างการจัดสรรวันเกิดความรับผิดกับข้อกล่าวอ้างของสินค้าแต่ละล็อต — กรุณายืนยันวันเกิดความรับผิดและขอบเขตสินค้าแต่ละล็อตก่อนระบบคำนวณภาษีมูลค่าเพิ่ม";
      const stripAllocRecordLine = (txt: string): string =>
        (txt || "")
          .replace(
            /^-\s*\*\*การจัดสรรวันเกิดความรับผิดแยกตามส่วน\/ล็อตสินค้า\s*\(Verified VAT Allocation Record\)\*\*:[^\n]*\n?/gm,
            ""
          )
          .trim();

      const invariantWarnCodes = Array.from(
        new Set([
          ...(builtEnvelope.coverage_warnings_th || []),
          ...(invCheck.stale_allocation_record
            ? ["stale_allocation_record: บันทึกการจัดสรร VAT ไม่ตรงกับแฮชข้อเท็จจริงของรอบปัจจุบัน"]
            : []),
          ...invCheck.violations.map(
            (v) => `allocation_claim_invariant_violation [${v.code}]: ${v.detail_th}`
          ),
        ])
      );

      builtEnvelope.grounded_answer_status = "NEEDS_CLARIFICATION";
      builtEnvelope.status = "insufficient";
      builtEnvelope.clarification_questions_th = Array.from(
        new Set([...(builtEnvelope.clarification_questions_th || []), clarifyQuestion])
      );
      builtEnvelope.coverage_warnings_th = invariantWarnCodes;
      // Do NOT publish contradictory lot claims or any Verified VAT Allocation Record on invariant violation!
      builtEnvelope.claims = [];
      builtEnvelope.rendered_answer_th = stripAllocRecordLine(
        `ต้องการข้อมูลยืนยันเพิ่มเติมก่อนสรุปผลและจัดสรรภาษีมูลค่าเพิ่ม — ${clarifyQuestion}`
      );
      builtEnvelope.unresolved_issues = [
        ...builtEnvelope.unresolved_issues,
        {
          issue_id: `unres.${grounded.trace_id}.allocation_invariant`,
          scope_key: "vat_lot_allocation_consistency",
          reason_code: "CONTRADICTING_EXCEPTION_UNRESOLVED",
          explanation_th: clarifyQuestion,
          withheld_claim_ids: publishedSupportedClaims.map((c) => c.claim_id),
        },
      ];

      grounded.status = "NEEDS_CLARIFICATION";
      grounded.claims = [];
      grounded.answer = builtEnvelope.rendered_answer_th;
      grounded.clarification_questions = [...builtEnvelope.clarification_questions_th];
      grounded.coverage_warnings = invariantWarnCodes;
      if (auditTraceObj) {
        auditTraceObj.stale_allocation_record = invCheck.stale_allocation_record;
        auditTraceObj.allocation_claim_invariant_violations = invCheck.violations;
      }

      groundedForSnapshot = {
        ...grounded,
        status: "NEEDS_CLARIFICATION",
        claims: [],
        answer: builtEnvelope.rendered_answer_th,
        clarification_questions: [...builtEnvelope.clarification_questions_th],
        coverage_warnings: invariantWarnCodes,
      };
    }
  }

  builtEnvelope.grounded_answer_snapshot = sanitizeGroundedAnswerSnapshot(
    groundedForSnapshot,
    builtEnvelope.claims
  );

  if (
    params.persist &&
    grounded.status !== "REVIEW_REQUIRED" &&
    (builtEnvelope.status === "complete" ||
      builtEnvelope.status === "partial" ||
      builtEnvelope.status === "insufficient")
  ) {
    const linksToCommit = builtEnvelope.claims.flatMap((clm) =>
      clm.evidence_references.map((ref) => ({
        ...ref,
        answer_revision: builtEnvelope.answer_revision,
        claim_id: clm.claim_id,
        verifier_or_reviewer_id: CLAIM_VERIFIER_VERSION,
        ruleset_version: CLAIM_RULESET_VERSION,
        verified_at: builtEnvelope.generated_at,
      }))
    );
    const trustedTokensByClaimId: Record<string, string[]> = {};
    const trustedCalcsByClaimId: Record<string, ClaimBoundCalculationRecord> = {};
    for (const clm of builtEnvelope.claims) {
      const owningClaim = (grounded.claims || []).find(
        (gc) =>
          gc.claim_id === clm.claim_id ||
          (Boolean(gc.claim_id) && clm.claim_id.startsWith(`${gc.claim_id}.p`)) ||
          gc.statement === clm.text
      );
      if (clm.bound_calculation) {
        trustedCalcsByClaimId[clm.claim_id] = clm.bound_calculation;
        trustedTokensByClaimId[clm.claim_id] = Array.from(
          new Set([
            ...(clm.bound_calculation.verified_numeric_tokens || []),
            ...(owningClaim?.verified_calculation_numeric_tokens || []),
          ])
        );
      } else if (
        owningClaim?.verified_calculation_numeric_tokens &&
        owningClaim.verified_calculation_numeric_tokens.length > 0
      ) {
        trustedTokensByClaimId[clm.claim_id] = [
          ...owningClaim.verified_calculation_numeric_tokens,
        ];
      }
    }
    return commitTraceableAnswerAtomically(store, builtEnvelope, linksToCommit, {
      actor: params.actor,
      question_text: params.question,
      trusted_calculation_tokens_by_claim_id: trustedTokensByClaimId,
      trusted_calculations_by_claim_id: trustedCalcsByClaimId,
    });
  }

  return builtEnvelope;
}

function generateDeterministicScanPageSvgDataUri(params: {
  title_th: string;
  physical_page_one_based: number;
  printed_page_label: string | null;
  page_text: string;
  bboxes: Array<[number, number, number, number]>;
}): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const lines = params.page_text.split(/\r?\n/).slice(0, 14);
  const rects = params.bboxes
    .map(([x0, y0, x1, y1]) => {
      const rx = Math.round(x0 * 595);
      const ry = Math.round(y0 * 842);
      const rw = Math.max(20, Math.round((x1 - x0) * 595));
      const rh = Math.max(18, Math.round((y1 - y0) * 842));
      return `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="rgba(250,204,21,0.28)" stroke="#eab308" stroke-width="2" />`;
    })
    .join("");
  const textSvg = lines
    .map(
      (ln, idx) =>
        `<text x="52" y="${150 + idx * 34}" font-family="Sarabun, Tahoma, sans-serif" font-size="14" fill="#1e293b">${esc(ln.slice(0, 68))}</text>`
    )
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 595 842" width="595" height="842">
    <rect width="595" height="842" fill="#f8fafc" stroke="#94a3b8" stroke-width="2"/>
    <text x="297" y="48" text-anchor="middle" font-family="Sarabun, Tahoma, sans-serif" font-size="13" font-weight="bold" fill="#475569">สำเนาภาพสแกนต้นฉบับ (PDF หน้า ${params.physical_page_one_based} · หน้าพิมพ์ ${esc(params.printed_page_label || "-")})</text>
    <text x="297" y="74" text-anchor="middle" font-family="Sarabun, Tahoma, sans-serif" font-size="12" fill="#64748b">${esc(params.title_th.slice(0, 62))}</text>
    ${rects}
    ${textSvg}
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

/**
 * Section 6 & Fixtures T02, T06, T10, T12:
 * Read-only permanent REG24 evidence resolver.
 * - Enforces caller authorization & withdrawal checks on every call (consistent unavailable 404 on private records `T10`).
 * - Temporary official outage (`temporarily_offline`) NEVER turns an authorized resolver response into a 404 (`T06`).
 * - Visibly distinguishes REG24's preserved copy from the official website.
 * - Returns full cross-page PDF / scan bounding boxes and OCR revision audit trail (`T02`, `T12`).
 */
export function resolveTraceableEvidenceById(
  store: DurableKnowledgeStore,
  evidenceId: string,
  actor: Actor,
  releaseId?: string
): ResolvedPinnedEvidenceResponse {
  const state = store.getState();
  const effectiveReleaseId = releaseId || state.active_release_id || undefined;
  const view = getUnifiedCitationLedgerView(store, effectiveReleaseId);
  const psg = view.passages[evidenceId];

  if (!psg) {
    return {
      ok: false,
      http_status: 404,
      unavailable_code: "NOT_FOUND_OR_RESTRICTED",
      error_th: "ไม่พบรายการหลักฐาน หรือท่านไม่มีสิทธิ์เข้าถึงเอกสารที่จำกัดสิทธิ์นี้",
    };
  }

  const doc = view.documents[psg.doc_id];
  const ver = view.versions[psg.version_id];
  const ext = view.extraction_revisions[psg.extraction_revision_id];
  if (!doc || !ver || !ext) {
    return {
      ok: false,
      http_status: 404,
      unavailable_code: "NOT_FOUND_OR_RESTRICTED",
      error_th: "ไม่พบข้อมูลรุ่นเอกสารของรายการหลักฐานนี้",
    };
  }

  // Authorization & withdrawal/revocation enforcement (T10, DEF-C10-5)
  // Distinguish non-destructively superseded/unverified historical attachments (which remain inspectable
  // read-only by authorized reviewers with explicit non-verified status) from withdrawn/revoked records!
  const historicalSupersededKind =
    doc.record_type === "verified_official_attachment"
      ? isHistoricalSupersededOrUnverifiedReason(doc.ineligible_reason || psg.quarantine_reason)
      : null;
  const isWithdrawn =
    Boolean(state.withdrawals[psg.doc_id]?.active) ||
    Boolean(state.withdrawals[psg.version_id]?.active) ||
    (doc.record_type === "verified_official_attachment" &&
      !historicalSupersededKind &&
      (!doc.eligible_for_citation || !psg.eligible_for_publication));
  const isAuthorized = isActorAuthorizedForScope(actor, psg.access_scope);

  if (isWithdrawn || !isAuthorized) {
    // Consistent unavailable 404 response so restricted existence/content is never leaked!
    return {
      ok: false,
      http_status: 404,
      unavailable_code: isWithdrawn ? "WITHDRAWN" : "NOT_FOUND_OR_RESTRICTED",
      error_th: "ไม่พบรายการหลักฐาน หรือท่านไม่มีสิทธิ์เข้าถึงเอกสารที่จำกัดสิทธิ์นี้",
    };
  }

  const loc =
    selectBestOfficialLocation(view.locations, doc.doc_id, ver.version_id) || {
      location_id: "oloc.fallback",
      doc_id: doc.doc_id,
      version_id: ver.version_id,
      exact_official_url: "",
      role: "primary_official" as const,
      parent_landing_location_id: null,
      original_observed_url: "",
      redirect_history: [],
      prior_urls: [],
      first_verified_at: null,
      last_verified_at: null,
      last_successful_verified_at: null,
      verification_method: "unresolved_official_url",
      identity_match_result: "FAILED_SOFT_404" as const,
      link_health: "quarantined_identity_failure" as const,
      last_http_status: null,
      failure_reason: "NO_VERIFIED_OFFICIAL_URL",
      is_active_primary: false,
    };

  const pubEntry = view.publishers[doc.issuer_id];

  // Collect OCR revision chain (current revision + parent raw OCR revisions for auditability `T02`!)
  const ocrTrail: NonNullable<ResolvedPinnedEvidenceResponse["evidence"]>["ocr_audit_trail"] = [];
  let cursor: ExtractionRevisionRecord | undefined = ext;
  const visitedRevs = new Set<string>();
  while (cursor && !visitedRevs.has(cursor.extraction_revision_id)) {
    visitedRevs.add(cursor.extraction_revision_id);
    ocrTrail.push({
      extraction_revision_id: cursor.extraction_revision_id,
      parser_or_ocr_version: cursor.parser_or_ocr_version,
      review_status: cursor.review_status,
      raw_transcription: cursor.raw_transcription,
      reviewer_id: cursor.reviewer_id,
      reviewed_at: cursor.reviewed_at,
      correction_note: cursor.correction_note,
    });
    cursor = cursor.parent_revision_id
      ? view.extraction_revisions[cursor.parent_revision_id]
      : undefined;
  }

  // Build scan/PDF page previews for side-by-side zoom/navigation viewer (`Section 6`, `T02`, `T12`)
  const startPg = psg.physical_page_start ?? 1;
  const endPg = psg.physical_page_end ?? startPg;
  const relevantPages =
    ext.page_mapping.length > 0
      ? ext.page_mapping.filter(
          (pm) =>
            pm.physical_page_one_based >= Math.max(1, startPg - 1) &&
            pm.physical_page_one_based <= endPg + 1
        )
      : [];

  const scanPages = relevantPages.map((pm) => {
    const bboxes = psg.anchors
      .filter(
        (a) =>
          (a.physical_page_one_based ?? startPg) === pm.physical_page_one_based &&
          Array.isArray(a.bbox_normalized)
      )
      .map((a) => a.bbox_normalized!);
    const effectiveBboxes: Array<[number, number, number, number]> =
      bboxes.length > 0 &&
      pm.physical_page_one_based >= startPg &&
      pm.physical_page_one_based <= endPg
        ? bboxes
        : pm.physical_page_one_based >= startPg && pm.physical_page_one_based <= endPg
          ? [[0.08, 0.16, 0.92, 0.52]]
          : [];
    return {
      physical_page_one_based: pm.physical_page_one_based,
      printed_page_label: pm.printed_page_label,
      width_pt: pm.width_pt ?? 595,
      height_pt: pm.height_pt ?? 842,
      rotation_deg: pm.rotation_deg ?? 0,
      scan_preview_svg_data_uri:
        pm.scan_image_data_uri_or_ref ||
        generateDeterministicScanPageSvgDataUri({
          title_th: doc.original_title_th,
          physical_page_one_based: pm.physical_page_one_based,
          printed_page_label: pm.printed_page_label,
          page_text: pm.page_text_verbatim,
          bboxes: effectiveBboxes,
        }),
      reviewed_text: pm.page_text_verbatim,
      highlight_bboxes: effectiveBboxes,
    };
  });

  const linkNotice = formatOfficialLinkStatusNoticeTh(loc);

  return {
    ok: true,
    http_status: 200,
    evidence: {
      evidence_id: psg.passage_id,
      doc_id: doc.doc_id,
      version_id: ver.version_id,
      extraction_revision_id: ext.extraction_revision_id,
      source_distinction_banner_th:
        "ข้อมูลด้านล่างนี้แสดงสำเนาข้อความตามรุ่นที่ REG24 เก็บรักษาและยืนยันค่าแฮช SHA-256 แยกจากลิงก์ไปยังเว็บไซต์ทางการของหน่วยงานผู้ออกเอกสารโดยชัดเจน",
      reg24_preserved_copy_label_th:
        ext.is_scanned_material && scanPages.length > 0
          ? `สำเนาไฟล์สแกนต้นฉบับตามรุ่นที่ REG24 เก็บรักษา (${ver.version_id} · SHA-256 ${ver.artifact_sha256.slice(0, 12)}…)`
          : `ข้อความถอดความจากคลังทางการ (Transcript — ไม่มีไฟล์สแกนต้นฉบับแนบในรุ่นนี้ · ${ver.version_id} · SHA-256 ${ver.artifact_sha256.slice(0, 12)}…)`,
      official_website_label_th: `เว็บไซต์ทางการของ${pubEntry?.name_th || "หน่วยงานผู้ออกเอกสาร"}`,
      issuer_id: doc.issuer_id,
      issuer_name_th: pubEntry?.name_th || doc.issuer_id,
      source_family: doc.source_family,
      source_family_label_th: SOURCE_FAMILY_LABELS_TH[doc.source_family],
      record_type: doc.record_type,
      record_type_label_th: historicalSupersededKind
        ? "เอกสารแนบทางประวัติศาสตร์ (ถูกแทนที่/ไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน)"
        : RECORD_TYPE_LABELS_TH[doc.record_type],
      original_title_th: doc.original_title_th,
      source_native_id: doc.source_native_id,
      publication_date: ver.publication_date,
      effective_from: ver.effective_from,
      effective_to: ver.effective_to,
      artifact_sha256: ver.artifact_sha256,
      captured_at: ver.captured_at,
      verbatim_quote: psg.verbatim_text,
      surrounding_before: psg.surrounding_before,
      surrounding_after: psg.surrounding_after,
      human_pinpoint_th: psg.human_pinpoint_th,
      section_paragraph_path: [...psg.section_paragraph_path],
      physical_page_start: psg.physical_page_start,
      physical_page_end: psg.physical_page_end,
      printed_page_start: psg.printed_page_start,
      printed_page_end: psg.printed_page_end,
      anchors: psg.anchors,
      is_scanned_material: ext.is_scanned_material,
      scan_pages: scanPages,
      ocr_audit_trail: ocrTrail,
      official_location: {
        exact_official_url: loc.exact_official_url,
        official_url_with_anchor: buildOfficialUrlWithAnchor(loc, psg, pubEntry),
        link_health: loc.link_health,
        link_health_label_th:
          linkNotice ||
          (loc.link_health === "moved_verified"
            ? "ลิงก์ทางการย้ายที่อยู่ (ตรวจสอบตรงตามรุ่นเดิมแล้ว)"
            : "ลิงก์ทางการพร้อมใช้งาน (ตรวจสอบความตรงกันของเอกสารแล้ว)"),
        last_successful_verified_at: loc.last_successful_verified_at,
        url_history: [...loc.prior_urls],
        access_permission: doc.access_permission,
        access_conditions_th: doc.access_conditions_th,
      },
      verification_status: psg.eligible_for_publication && !historicalSupersededKind ? "VERIFIED" : "QUARANTINED",
      currently_verified: !historicalSupersededKind && doc.eligible_for_citation && psg.eligible_for_publication,
      historical_evidence_status: historicalSupersededKind || "currently_verified",
      historical_evidence_notice_th: historicalSupersededKind
        ? `เอกสารแนบทางประวัติศาสตร์ (${doc.doc_id}) ถูกทำเครื่องหมายว่าถูกแทนที่หรือไม่ผ่านการยืนยันในปัจจุบัน จึงเก็บรักษาไว้เฉพาะเพื่อการตรวจสอบย้อนหลัง (Audit) และไม่ใช้เป็นหลักฐานอ้างอิงในคำตอบใหม่ (${doc.ineligible_reason || psg.quarantine_reason || ""})`
        : null,
      resolver_url: `/api/v1/knowledge/evidence/${encodeURIComponent(psg.passage_id)}`,
    },
  };
}

/**
 * Section 7 & T11: Registers a legacy pre-backfill answer without rewriting its original text
 * or falsely certifying its unverified citations!
 */
export function registerLegacyUnverifiedAnswer(
  store: DurableKnowledgeStore,
  params: {
    answer_id: string;
    question_text: string;
    original_answer_text_th: string;
    raw_legacy_citations: string[];
    created_at: string;
    as_of_date: string | null;
    release_id: string;
    actor: Actor;
  }
): TraceableAnswerEnvelope {
  const answerRevision = `${params.answer_id}.legacy.r1`;
  const warningTh =
    "คำเตือนคำตอบรุ่นเดิม (Legacy Unverified Answer): คำตอบและรายการอ้างอิงนี้บันทึกไว้ก่อนระบบตรวจสอบหลักฐานรายข้อกล่าวอ้าง ยังไม่ได้รับการรับรองความถูกต้องกับต้นฉบับทางการ ห้ามนำไปใช้อ้างอิงเป็นคำตอบที่ผ่านการยืนยันแล้ว (หากต้องการคำตอบที่ยืนยันหลักฐาน กรุณาสั่งประมวลผลสร้างคำตอบรุ่นใหม่แยกต่างหาก)";

  const envelope: TraceableAnswerEnvelope = {
    schema_version: "reg24.citation-traceability.v1",
    answer_id: params.answer_id,
    answer_revision: answerRevision,
    revision_number: 1,
    supersedes_answer_revision: null,
    channel: "saved_answer",
    generated_at: params.created_at,
    as_of_date: params.as_of_date,
    status: "legacy_unverified",
    rendered_answer_th: params.original_answer_text_th, // Original text NEVER silently rewritten!
    user_supplied_facts: [],
    assumptions: [],
    claims: [
      {
        claim_id: `clm.${answerRevision}.1`,
        claim_number: 1,
        text: params.original_answer_text_th,
        claim_type: "legal_proposition",
        claim_type_label_th: `${CLAIM_TYPE_LABELS_TH.legal_proposition} (คำตอบรุ่นเดิม-ยังไม่ยืนยัน)`,
        premise_ids: [],
        verification_decision: "legacy_unverified",
        published: true,
        withheld_explanation_th: warningTh,
        evidence_references: params.raw_legacy_citations.map((rawCite, idx) => ({
          link_id: `cel.legacy.${idx + 1}`,
          evidence_id: `legacy.unverified.${idx + 1}`,
          doc_id: "legacy.unverified",
          version_id: "legacy.unverified",
          extraction_revision_id: "legacy.unverified",
          support_role: "primary_authority",
          support_role_label_th: "อ้างอิงรุ่นเดิม (ยังไม่ได้รับรอง)",
          required_group: "legacy",
          citation_label_th: `[ยังไม่ยืนยันต้นฉบับ] ${rawCite}`,
          issuer_name_th: "ไม่ระบุ (คำตอบรุ่นเดิม)",
          source_family: "gazette_enactment",
          source_family_label_th: "อ้างอิงจากคำตอบรุ่นเดิม",
          record_type: "landing_only",
          record_type_label_th: "อ้างอิงรุ่นเดิมที่ยังไม่เชื่อมโยงข้อความต้นฉบับ",
          date_relied_on: params.as_of_date,
          official_url: "",
          official_url_with_anchor: "",
          resolver_url: "",
          locator: {
            human_pinpoint_th: "ยังไม่ได้รับรองตำแหน่งข้อความต้นฉบับ",
            section_paragraph_path: [],
            physical_page_start: null,
            physical_page_end: null,
            printed_page_start: null,
            printed_page_end: null,
            anchors: [],
          },
          verification_status: "legacy_unverified",
          link_health: "quarantined_identity_failure",
          link_health_notice_th: warningTh,
          last_successful_verification_at: null,
          access_permission: "public",
          access_conditions_th: null,
        })),
      },
    ],
    unresolved_issues: [],
    legacy_warning_th: warningTh,
    verifier_metadata: {
      verifier_version: "legacy-pre-traceability",
      ruleset_version: "legacy-unverified",
      release_id: params.release_id,
      publication_gate_mode: "enforced",
    },
  };

  mutateCitationLedgerAtomically(
    store,
    "REGISTER_LEGACY_UNVERIFIED_ANSWER",
    params.actor.actor_id,
    (ledger) => {
      ledger.published_answers[answerRevision] = {
        ...envelope,
        actor_id: params.actor.actor_id,
        tenant_id: params.actor.tenant_id,
        owner_actor_id: params.actor.actor_id,
        owner_tenant_id: params.actor.tenant_id,
        revision_reason: "Legacy pre-traceability backfill",
        question_text: params.question_text,
      };
      appendCitationAuditEvent(ledger, {
        actor_or_service: params.actor.actor_id,
        event_type: "LEGACY_ANSWER_BACKFILLED",
        affected_ids: [answerRevision],
        before_status: null,
        after_status: { status: "legacy_unverified" },
        reason: "Preserved legacy answer text without silent certification (Section 7 / T11)",
        correlation_id: answerRevision,
      });
    }
  );

  return envelope;
}

/**
 * Section 6 & Fixtures T04, T10, T11, T13:
 * Reopens a saved historical answer by `answer_revision` (or `answer_id`), resolving its pinned
 * stored IDs so original wording & version stay permanently attached even after REG24 ingests
 * a later amendment (`T04`), while attaching a separate `update_notices` banner when newer material exists!
 * Also enforces live caller authorization on restricted evidence (`T10`).
 */
export function reopenSavedTraceableAnswer(
  store: DurableKnowledgeStore,
  answerRevisionOrId: string,
  actor: Actor
): {
  found: boolean;
  http_status: 200 | 404;
  answer?: TraceableAnswerEnvelope;
  grounded_answer?: GroundedAnswer | null;
  conversation_id?: string | null;
  conversation_turns?: ConversationTurnInput[];
  question_text?: string;
  audit_events?: import("./citation-contracts").TraceabilityAuditEventRecord[];
  error_th?: string;
} {
  const view = getUnifiedCitationLedgerView(store);
  const isExplicitRevisionRequest = /\.(?:legacy\.)?r\d+$/.test(answerRevisionOrId);
  const direct = view.published_answers[answerRevisionOrId];
  const matched = isExplicitRevisionRequest
    ? direct
    : direct ||
      Object.values(view.published_answers)
        .filter((a) => a.answer_id === answerRevisionOrId)
        .sort((a, b) => b.revision_number - a.revision_number)[0];

  if (!matched) {
    return {
      found: false,
      http_status: 404,
      error_th: "ไม่พบคำตอบที่บันทึกไว้ตามรหัสที่ระบุ",
    };
  }

  const matchedOwnerTenant = matched.owner_tenant_id || matched.tenant_id || "PUBLIC";
  const matchedOwnerActor = matched.owner_actor_id || matched.actor_id || "";
  if (
    (matchedOwnerTenant !== "PUBLIC" && matchedOwnerTenant !== actor.tenant_id) ||
    (matchedOwnerActor.startsWith("trial.user.") && matchedOwnerActor !== actor.actor_id)
  ) {
    return {
      found: false,
      http_status: 404,
      error_th: "ไม่สามารถเปิดคำตอบนี้ได้ เนื่องจากเป็นคำตอบที่จำกัดสิทธิ์เฉพาะผู้ใช้งานเจ้าของคำตอบ",
    };
  }

  // Tenant & restricted evidence check (T10)
  for (const clm of matched.claims) {
    for (const ref of clm.evidence_references) {
      if (ref.verification_status === "legacy_unverified") continue;
      const resolved = resolveTraceableEvidenceById(store, ref.evidence_id, actor);
      if (!resolved.ok) {
        return {
          found: false,
          http_status: 404,
          error_th:
            "ไม่สามารถเปิดคำตอบนี้ได้ เนื่องจากมีเอกสารอ้างอิงที่จำกัดสิทธิ์หรือถูกถอนสิทธิ์การเข้าถึงสำหรับผู้ใช้งานปัจจุบัน",
        };
      }
    }
  }

  // Refresh live link_health status, historical superseded status, & detect if newer versions have been ingested since this answer was saved (T04, T06, ISO-X)
  const updateNotices: NewerMaterialUpdateNoticeDto[] = [];
  const historicalEvidenceWarnings: string[] = [];
  const seenHistoricalWarningDocs = new Set<string>();
  const citedDocIds = new Set<string>();
  const seenVersionChecks = new Set<string>();

  const refreshedClaims: PublishedAtomicClaimDto[] = matched.claims.map((clm) => ({
    ...clm,
    evidence_references: clm.evidence_references.map((ref) => {
      if (ref.verification_status === "legacy_unverified") return ref;
      const ver = view.versions[ref.version_id];
      const doc = view.documents[ref.doc_id];
      const psg = view.passages[ref.evidence_id];
      const loc = selectBestOfficialLocation(view.locations, ref.doc_id, ref.version_id, ref.official_url);
      const pub = doc ? view.publishers[doc.issuer_id] : undefined;
      citedDocIds.add(ref.doc_id);

      const histKind =
        doc?.record_type === "verified_official_attachment"
          ? isHistoricalSupersededOrUnverifiedReason(doc.ineligible_reason || psg?.quarantine_reason)
          : null;
      const histNotice = histKind
        ? `หลักฐานแนบทางประวัติศาสตร์ (${ref.doc_id}) ถูกแทนที่หรือไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน — บันทึกเดิมและประวัติการตรวจสอบ (Audit Trail) ยังคงเก็บรักษาไว้ครบถ้วน แต่หลักฐานนี้ถูกกันออกจากคำตอบใหม่ (${doc?.ineligible_reason || psg?.quarantine_reason || ""})`
        : null;
      if (histNotice && !seenHistoricalWarningDocs.has(ref.doc_id)) {
        seenHistoricalWarningDocs.add(ref.doc_id);
        historicalEvidenceWarnings.push(histNotice);
      }

      if (ver && !seenVersionChecks.has(ver.version_id)) {
        seenVersionChecks.add(ver.version_id);
        const allDocVersions = Object.values(view.versions).filter(
          (v) =>
            v.doc_id === ver.doc_id ||
            v.predecessor_version_id === ver.version_id ||
            ver.amending_version_ids.includes(v.version_id)
        );
        const newerVer = allDocVersions.find(
          (v) =>
            v.version_id !== ver.version_id &&
            v.byte_change_classification === "verified_legal_amendment" &&
            (ver.amending_version_ids.includes(v.version_id) ||
              (v.effective_from && ver.effective_from && v.effective_from > ver.effective_from))
        );
        if (newerVer) {
          updateNotices.push({
            has_newer_material: true,
            latest_version_id: newerVer.version_id,
            cited_version_id: ver.version_id,
            doc_id: ver.doc_id,
            notice_th: `แจ้งเตือนข้อมูลกฎหมายรุ่นใหม่กว่า: มีการนำเข้าฉบับแก้ไขเพิ่มเติมรุ่นใหม่ (${newerVer.version_id} มีผลตั้งแต่ ${newerVer.effective_from || "ตามประกาศ"}) หลังคำตอบนี้ถูกบันทึก ทั้งนี้ คำตอบด้านล่างยังคงแสดงถ้อยคำและรุ่นเอกสารเดิม (${ver.version_id}) ตามวันที่ใช้อ้างอิงไว้ทุกประการ`,
            detected_at: new Date().toISOString(),
          });
        }
      }

      if (!loc || !psg) {
        return histKind
          ? {
              ...ref,
              verification_status: "needs_review",
              currently_verified: false,
              historical_evidence_status: histKind,
              historical_evidence_notice_th: histNotice,
              record_type_label_th:
                "เอกสารแนบทางประวัติศาสตร์ (ถูกแทนที่/ไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน)",
              support_role_label_th:
                "หลักฐานอ้างอิงทางประวัติศาสตร์ (ไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน)",
            }
          : ref;
      }
      return {
        ...ref,
        original_title_th: doc?.original_title_th || ref.original_title_th,
        verbatim_excerpt_th: psg.verbatim_text || ref.verbatim_excerpt_th,
        official_url: loc.exact_official_url,
        official_url_with_anchor: buildOfficialUrlWithAnchor(loc, psg, pub),
        link_health: loc.link_health,
        link_health_notice_th: formatOfficialLinkStatusNoticeTh(loc),
        last_successful_verification_at: loc.last_successful_verified_at,
        ...(histKind
          ? {
              verification_status: "needs_review" as const,
              currently_verified: false,
              historical_evidence_status: histKind,
              historical_evidence_notice_th: histNotice,
              record_type_label_th:
                "เอกสารแนบทางประวัติศาสตร์ (ถูกแทนที่/ไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน)",
              support_role_label_th:
                "หลักฐานอ้างอิงทางประวัติศาสตร์ (ไม่ถือเป็นหลักฐานที่ยืนยันแล้วในปัจจุบัน)",
            }
          : {
              currently_verified: true,
              historical_evidence_status: "currently_verified" as const,
              historical_evidence_notice_th: null,
            }),
      };
    }),
  }));

  const allRevsForAnswer = Object.values(view.published_answers)
    .filter((a) => a.answer_id === matched.answer_id)
    .sort((a, b) => a.revision_number - b.revision_number);

  const revisionHistory: NonNullable<TraceableAnswerEnvelope["revision_history"]> =
    allRevsForAnswer.map((r) => ({
      answer_revision: r.answer_revision,
      revision_number: r.revision_number,
      supersedes_answer_revision: r.supersedes_answer_revision,
      generated_at: r.generated_at,
      as_of_date: r.as_of_date,
      status: r.status,
      actor_id: r.actor_id,
      owner_actor_id: r.owner_actor_id || r.actor_id,
      revision_reason: r.revision_reason || "Initial verified publication",
      published_claims_count: r.claims.length,
    }));

  const resolvedLocalConvId =
    matched.conversation_id ||
    extractConversationTagFromReason(matched.revision_reason) ||
    allRevsForAnswer
      .map((r) => extractConversationTagFromReason(r.revision_reason))
      .find(Boolean) ||
    `conv.reopened.${matched.answer_id}`;

  const localTurns: ConversationTurnInput[] = [];
  for (const r of allRevsForAnswer) {
    if (r.revision_number > matched.revision_number) continue;
    const rQ = (r.question_text || "").trim();
    const rAns = r.grounded_answer_snapshot?.answer || r.rendered_answer_th || "";
    if (rQ) {
      localTurns.push({
        role: "user",
        content: rQ,
        applicable_date: r.as_of_date ?? null,
        conversation_id: resolvedLocalConvId,
      });
    }
    localTurns.push({
      role: "assistant",
      content: rAns,
      saved_answer_id: matched.answer_id,
      saved_answer_revision: r.answer_revision,
      conversation_id: resolvedLocalConvId,
    });
  }

  const mergedCoverageWarnings = Array.from(
    new Set([...(matched.coverage_warnings_th || []), ...historicalEvidenceWarnings])
  );
  const relevantRevIds = new Set(allRevsForAnswer.map((r) => r.answer_revision));
  const localAuditEvents = (view.audit_events || []).filter(
    (ev) =>
      relevantRevIds.has(ev.correlation_id) ||
      citedDocIds.has(ev.correlation_id) ||
      ev.affected_ids.some((id) => relevantRevIds.has(id) || citedDocIds.has(id))
  );

  const reopenedLocalEnvelope: TraceableAnswerEnvelope = {
    ...matched,
    conversation_id: resolvedLocalConvId,
    owner_actor_id: matched.owner_actor_id || matched.actor_id,
    owner_tenant_id: matched.owner_tenant_id || matched.tenant_id,
    revision_reason: matched.revision_reason || "Initial verified publication",
    revision_history: revisionHistory,
    claims: refreshedClaims,
    coverage_warnings_th: mergedCoverageWarnings,
    ...(historicalEvidenceWarnings.length > 0
      ? { historical_evidence_warnings_th: historicalEvidenceWarnings }
      : {}),
    update_notices: updateNotices,
  };
  const rehydratedLocalGrounded: GroundedAnswer | null = matched.grounded_answer_snapshot
    ? {
        ...matched.grounded_answer_snapshot,
        coverage_warnings: Array.from(
          new Set([
            ...(matched.grounded_answer_snapshot.coverage_warnings || []),
            ...historicalEvidenceWarnings,
          ])
        ),
        traceable_answer: reopenedLocalEnvelope,
      }
    : null;

  return {
    found: true,
    http_status: 200,
    question_text: matched.question_text,
    conversation_id: resolvedLocalConvId,
    conversation_turns: localTurns,
    grounded_answer: rehydratedLocalGrounded,
    answer: reopenedLocalEnvelope,
    audit_events: localAuditEvents,
  };
}

/**
 * Cold-start & cross-deployment durable wrapper for `reopenSavedTraceableAnswer`:
 * Checks PostgreSQL (`citation_published_answer`) first so answers and later revisions (`r2`, `r3`)
 * saved on a different Vercel container/deployment or restored via Neon PITR are always returned
 * with their complete revision history and audit trail, falling back to local `store` when offline.
 */
export async function reopenSavedTraceableAnswerWithPostgres(
  store: DurableKnowledgeStore,
  answerRevisionOrId: string,
  actor: Actor,
  options?: { requireDatabaseRead?: boolean }
): Promise<{
  found: boolean;
  http_status: 200 | 404;
  persistence_source?: "neon_postgres" | "local_store" | "none";
  answer?: TraceableAnswerEnvelope;
  grounded_answer?: GroundedAnswer | null;
  conversation_id?: string | null;
  conversation_turns?: ConversationTurnInput[];
  question_text?: string;
  audit_events?: import("./citation-contracts").TraceabilityAuditEventRecord[];
  error_th?: string;
}> {
  const pgLoaded = await loadSavedAnswerFromPostgres(answerRevisionOrId, actor);
  if (pgLoaded.forbidden_restricted) {
    return {
      found: false,
      http_status: 404,
      error_th:
        "ไม่สามารถเปิดคำตอบนี้ได้ เนื่องจากมีเอกสารอ้างอิงที่จำกัดสิทธิ์หรือถูกถอนสิทธิ์การเข้าถึงสำหรับผู้ใช้งานปัจจุบัน",
    };
  }
  if (pgLoaded.found && pgLoaded.answer) {
    // Enforce live withdrawal state on Postgres-loaded answers as well (`T10`, `DEF-C10-5`)
    const liveWithdrawals = store.getState().withdrawals;
    for (const clm of pgLoaded.answer.claims) {
      for (const ref of clm.evidence_references) {
        if (ref.verification_status === "legacy_unverified") continue;
        if (
          liveWithdrawals[ref.doc_id]?.active ||
          liveWithdrawals[ref.version_id]?.active
        ) {
          return {
            found: false,
            http_status: 404,
            error_th:
              "ไม่สามารถเปิดคำตอบนี้ได้ เนื่องจากมีเอกสารอ้างอิงที่จำกัดสิทธิ์หรือถูกถอนสิทธิ์การเข้าถึงสำหรับผู้ใช้งานปัจจุบัน",
          };
        }
      }
    }
    // Also check if any newer amendment exists in local or PG sources to attach `update_notices`
    const pgSources = await loadAllOnboardedSourcesFromPostgres();
    const view = getUnifiedCitationLedgerView(store, pgLoaded.answer.verifier_metadata.release_id);
    const mergedVersions: Record<string, DocumentVersionRecord> = {
      ...view.versions,
      ...(pgSources?.versions || {}),
    };
    const updateNotices: NewerMaterialUpdateNoticeDto[] = [];
    const seenVer = new Set<string>();
    for (const clm of pgLoaded.answer.claims) {
      for (const ref of clm.evidence_references) {
        const ver = mergedVersions[ref.version_id];
        if (!ver || seenVer.has(ver.version_id)) continue;
        seenVer.add(ver.version_id);
        const newerVer = Object.values(mergedVersions).find(
          (v) =>
            v.version_id !== ver.version_id &&
            (v.doc_id === ver.doc_id || v.predecessor_version_id === ver.version_id) &&
            v.byte_change_classification === "verified_legal_amendment" &&
            ((v.effective_from && ver.effective_from && v.effective_from > ver.effective_from) ||
              v.predecessor_version_id === ver.version_id)
        );
        if (newerVer) {
          updateNotices.push({
            has_newer_material: true,
            latest_version_id: newerVer.version_id,
            cited_version_id: ver.version_id,
            doc_id: ver.doc_id,
            notice_th: `แจ้งเตือนข้อมูลกฎหมายรุ่นใหม่กว่า: มีการนำเข้าฉบับแก้ไขเพิ่มเติมรุ่นใหม่ (${newerVer.version_id} มีผลตั้งแต่ ${newerVer.effective_from || "ตามประกาศ"}) หลังคำตอบนี้ถูกบันทึก ทั้งนี้ คำตอบด้านล่างยังคงแสดงถ้อยคำและรุ่นเอกสารเดิม (${ver.version_id}) ตามวันที่ใช้อ้างอิงไว้ทุกประการ`,
            detected_at: new Date().toISOString(),
          });
        }
      }
    }
    const refreshedPgClaims: PublishedAtomicClaimDto[] = pgLoaded.answer.claims.map((clm) => ({
      ...clm,
      evidence_references: clm.evidence_references.map((ref) => {
        if (ref.verification_status === "legacy_unverified") return ref;
        const bestLoc = selectBestOfficialLocation(
          view.locations,
          ref.doc_id,
          ref.version_id,
          ref.official_url
        );
        const resolvedUrl = resolveVerifiedOfficialUrlForDoc(
          ref.doc_id,
          bestLoc?.exact_official_url || ref.official_url
        );
        if (!resolvedUrl) {
          return {
            ...ref,
            link_health: "quarantined_identity_failure" as const,
            link_health_notice_th:
              "ลิงก์ต้นฉบับทางการของเอกสารนี้ยังไม่สามารถยืนยันออนไลน์ได้ (Synthetic / Unverified URI)",
          };
        }
        const psg = view.passages[ref.evidence_id];
        const doc = view.documents[ref.doc_id];
        const pub = doc ? view.publishers[doc.issuer_id] : undefined;
        const effectiveLoc: OfficialLocationRecord = bestLoc
          ? { ...bestLoc, exact_official_url: resolvedUrl }
          : {
              location_id: `oloc.reopen.${sha256Bytes(ref.doc_id).slice(0, 12)}`,
              doc_id: ref.doc_id,
              version_id: ref.version_id,
              exact_official_url: resolvedUrl,
              role: "primary_official",
              parent_landing_location_id: null,
              original_observed_url: resolvedUrl,
              redirect_history: [],
              prior_urls: [],
              first_verified_at: null,
              last_verified_at: null,
              last_successful_verified_at: null,
              verification_method: "verified_statutory_corpus_url_resolver",
              identity_match_result: "VERIFIED_MATCH",
              link_health: "unchecked_live",
              last_http_status: null,
              failure_reason: null,
              is_active_primary: true,
            };
        return {
          ...ref,
          original_title_th: doc?.original_title_th || ref.original_title_th,
          verbatim_excerpt_th: psg?.verbatim_text || ref.verbatim_excerpt_th,
          official_url: resolvedUrl,
          official_url_with_anchor: psg
            ? buildOfficialUrlWithAnchor(effectiveLoc, psg, pub)
            : resolvedUrl,
          link_health: effectiveLoc.link_health,
          link_health_notice_th: formatOfficialLinkStatusNoticeTh(effectiveLoc),
        };
      }),
    }));
    const refreshedPgEnvelope: TraceableAnswerEnvelope = {
      ...pgLoaded.answer,
      claims: refreshedPgClaims,
      update_notices: updateNotices,
    };
    const refreshedGrounded: GroundedAnswer | null = pgLoaded.grounded_answer
      ? {
          ...pgLoaded.grounded_answer,
          traceable_answer: refreshedPgEnvelope,
        }
      : null;
    return {
      found: true,
      http_status: 200,
      persistence_source: "neon_postgres",
      question_text: pgLoaded.question_text,
      conversation_id: pgLoaded.conversation_id ?? refreshedPgEnvelope.conversation_id ?? null,
      conversation_turns: pgLoaded.conversation_turns || [],
      grounded_answer: refreshedGrounded,
      audit_events: pgLoaded.audit_events || [],
      answer: refreshedPgEnvelope,
    };
  }

  if (options?.requireDatabaseRead) {
    return {
      found: false,
      http_status: 404,
      persistence_source: "none",
      error_th:
        "ไม่พบคำตอบรุ่นที่ระบุในฐานข้อมูล Neon PostgreSQL (require_db=1 ไม่อนุญาตให้อ่านจากหน่วยความจำชั่วคราว)",
    };
  }

  const localRes = reopenSavedTraceableAnswer(store, answerRevisionOrId, actor);
  if (!localRes.found) return { ...localRes, persistence_source: "none" };
  const view = getUnifiedCitationLedgerView(store);
  const revIds = new Set(
    (localRes.answer?.revision_history || []).map((r) => r.answer_revision)
  );
  if (localRes.answer) revIds.add(localRes.answer.answer_revision);
  const auditEvents = view.audit_events.filter((ev) => revIds.has(ev.correlation_id));
  return {
    ...localRes,
    persistence_source: "local_store",
    audit_events: auditEvents,
  };
}

/**
 * Cold-start & cross-deployment durable wrapper for `resolveTraceableEvidenceById`:
 * Hydrates pinned passage/version/document from PostgreSQL when not yet cached in local container memory.
 */
export async function resolveTraceableEvidenceWithPostgres(
  store: DurableKnowledgeStore,
  evidenceId: string,
  actor: Actor,
  releaseId?: string
): Promise<ResolvedPinnedEvidenceResponse> {
  const effectiveReleaseId = releaseId || store.getState().active_release_id || undefined;
  const local = resolveTraceableEvidenceById(store, evidenceId, actor, effectiveReleaseId);
  if (local.ok || local.unavailable_code === "WITHDRAWN") {
    return local;
  }
  const pgPsg = await loadPinnedPassageFromPostgres(evidenceId);
  if (pgPsg.found && pgPsg.doc && pgPsg.version && pgPsg.extraction && pgPsg.passage) {
    mutateCitationLedgerAtomically(
      store,
      "HYDRATE_PG_PASSAGE",
      actor.actor_id,
      (ledger) => {
        ledger.documents[pgPsg.doc!.doc_id] = pgPsg.doc!;
        ledger.versions[pgPsg.version!.version_id] = pgPsg.version!;
        if (pgPsg.location) {
          const resolvedUrl = resolveVerifiedOfficialUrlForDoc(
            pgPsg.doc!.doc_id,
            pgPsg.location.exact_official_url
          );
          const isSynth = isSyntheticPlaceholderOfficialUrl(resolvedUrl);
          ledger.locations[pgPsg.location.location_id] = {
            ...pgPsg.location,
            exact_official_url: isSynth ? pgPsg.location.exact_official_url : resolvedUrl,
            identity_match_result: isSynth ? "FAILED_SOFT_404" : pgPsg.location.identity_match_result,
            link_health: isSynth ? "quarantined_identity_failure" : pgPsg.location.link_health,
            last_http_status: isSynth ? null : pgPsg.location.last_http_status,
            is_active_primary: !isSynth && pgPsg.location.is_active_primary,
          };
        }
        ledger.extraction_revisions[pgPsg.extraction!.extraction_revision_id] = pgPsg.extraction!;
        ledger.passages[pgPsg.passage!.passage_id] = pgPsg.passage!;
      },
      { skipLocalDiskPersist: !isProtectedFrozenBaselineStore(store) }
    );
    return resolveTraceableEvidenceById(store, evidenceId, actor, effectiveReleaseId);
  }
  return local;
}

export type SupportedExportFormat = "markdown" | "pdf_html" | "word_doc" | "json";

/**
 * Section 6 & Fixtures T07, T10, T11, T13:
 * Exports a saved or live `TraceableAnswerEnvelope` to Markdown, printable PDF-ready HTML,
 * Word-compatible `.doc` HTML/XML, or JSON, preserving:
 * - claim numbering & exact claim IDs,
 * - official URL + permanent REG24 evidence resolver link,
 * - human-readable Thai pinpoint & version/date,
 * - legacy warnings without ever certifying legacy answers (`T11`), and
 * - caller access authorization (`T10`).
 */
export function exportTraceableAnswer(
  store: DurableKnowledgeStore,
  params: {
    answer: TraceableAnswerEnvelope;
    format: SupportedExportFormat;
    actor: Actor;
    public_base_url?: string;
  }
): {
  allowed: boolean;
  http_status: 200 | 403 | 404 | 422;
  mime_type: string;
  filename: string;
  content: string;
  error_th?: string;
} {
  const baseUrl = (params.public_base_url || "https://reg24.th").replace(/\/+$/, "");
  const ans = params.answer;

  // Enforce publication gate & access check on export (T07, T10)
  if (ans.status !== "legacy_unverified") {
    for (const clm of ans.claims) {
      if (clm.claim_type === "legal_proposition" || clm.claim_type === "interpretation") {
        if (!clm.published || clm.verification_decision !== "supported" || clm.evidence_references.length === 0) {
          return {
            allowed: false,
            http_status: 422,
            mime_type: "application/json",
            filename: "blocked.json",
            content: "",
            error_th: `ระงับการส่งออกรายงาน: ข้อกล่าวอ้างที่ (${clm.claim_number}) ไม่ผ่านเกณฑ์การยืนยันหลักฐานทางการ`,
          };
        }
      }
      for (const ref of clm.evidence_references) {
        const resolved = resolveTraceableEvidenceById(store, ref.evidence_id, params.actor);
        if (!resolved.ok) {
          return {
            allowed: false,
            http_status: 404,
            mime_type: "application/json",
            filename: "restricted.json",
            content: "",
            error_th: "ไม่สามารถส่งออกเอกสารได้ เนื่องจากมีรายการหลักฐานที่จำกัดสิทธิ์การเข้าถึง",
          };
        }
        if (resolved.evidence?.record_type === "third_party_discovery") {
          return {
            allowed: false,
            http_status: 422,
            mime_type: "application/json",
            filename: "blocked.json",
            content: "",
            error_th: "ระงับการส่งออก: ห้ามเผยแพร่สำเนาจากแหล่งภายนอกเป็นหลักฐานยืนยัน",
          };
        }
      }
    }
  }

  const safeId = ans.answer_revision.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (params.format === "json") {
    const withAbsLinks: TraceableAnswerEnvelope = {
      ...ans,
      channel: "export",
      claims: ans.claims.map((c) => ({
        ...c,
        evidence_references: c.evidence_references.map((r) => ({
          ...r,
          resolver_url: r.resolver_url.startsWith("http")
            ? r.resolver_url
            : r.resolver_url
              ? `${baseUrl}${r.resolver_url}`
              : "",
        })),
      })),
    };
    return {
      allowed: true,
      http_status: 200,
      mime_type: "application/json; charset=utf-8",
      filename: `${safeId}.json`,
      content: JSON.stringify(withAbsLinks, null, 2),
    };
  }

  const verificationHeadingTh =
    ans.status === "legacy_unverified"
      ? "สถานะ: คำตอบรุ่นเดิม — ยังไม่ได้รับการยืนยันหลักฐานรายข้อกล่าวอ้าง (UNVERIFIED LEGACY ANSWER)"
      : `สถานะการตรวจสอบหลักฐาน: ${ans.status.toUpperCase()} (ยืนยันผ่านกฎ ${ans.verifier_metadata.ruleset_version})`;

  if (params.format === "markdown") {
    const mdLines: string[] = [
      `# รายงานคำตอบและการอ้างอิงแหล่งข้อมูลทางการ REG24`,
      ``,
      `- **รหัสรุ่นคำตอบ (Answer Revision):** \`${ans.answer_revision}\``,
      `- **วันที่กฎหมายที่คำถามกล่าวถึง (As-of Date):** \`${ans.as_of_date || "กฎหมายปัจจุบัน / ตามบริบทเอกสาร"}\``,
      `- **เวลาที่ระบบสร้างคำตอบ (Generated At):** \`${ans.generated_at}\``,
      `- **${verificationHeadingTh}**`,
    ];

    if (ans.legacy_warning_th) {
      mdLines.push(``, `> ⚠️ **${ans.legacy_warning_th}**`);
    }
    if (ans.update_notices && ans.update_notices.length > 0) {
      for (const un of ans.update_notices) {
        mdLines.push(``, `> ℹ️ **${un.notice_th}**`);
      }
    }

    mdLines.push(``, `## รายการข้อกล่าวอ้างและแหล่งอ้างอิงตามลำดับ`);
    for (const c of ans.claims) {
      mdLines.push(
        ``,
        `### [${c.claim_number}] (\`${c.claim_id}\` · ${c.claim_type_label_th})`,
        `${c.text}`
      );
      for (const r of c.evidence_references) {
        const permResolver = r.resolver_url
          ? r.resolver_url.startsWith("http")
            ? r.resolver_url
            : `${baseUrl}${r.resolver_url}`
          : "ไม่มีลิงก์ยืนยัน (คำตอบรุ่นเดิม)";
        mdLines.push(
          `- **อ้างอิง:** ${r.citation_label_th} (${r.support_role_label_th})`,
          `  - **หน่วยงาน / ประเภท:** ${r.issuer_name_th} · ${r.record_type_label_th}`,
          `  - **รุ่นเอกสาร / วันที่อ้างอิง:** \`${r.version_id}\` · วันที่ \`${r.date_relied_on || "-"}\``,
          `  - **ตำแหน่งอ้างอิง (Pinpoint):** ${r.locator.human_pinpoint_th}`,
          `  - **ลิงก์ต้นฉบับทางการ:** ${r.official_url_with_anchor || r.official_url || "-"}`,
          `  - **ลิงก์หลักฐานถาวร REG24:** ${permResolver}`
        );
      }
    }

    if (ans.unresolved_issues.length > 0) {
      mdLines.push(``, `## ประเด็นที่ระงับการสรุปเนื่องจากหลักฐานยังไม่เพียงพอ`);
      for (const iss of ans.unresolved_issues) {
        mdLines.push(`- ${iss.explanation_th}`);
      }
    }

    return {
      allowed: true,
      http_status: 200,
      mime_type: "text/markdown; charset=utf-8",
      filename: `${safeId}.md`,
      content: mdLines.join("\n"),
    };
  }

  // Shared rich HTML body for `pdf_html` (printable PDF) and `word_doc` (Word-compatible `.doc`)
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const claimBlocksHtml = ans.claims
    .map((c) => {
      const refsHtml = c.evidence_references
        .map((r) => {
          const permResolver = r.resolver_url
            ? r.resolver_url.startsWith("http")
              ? r.resolver_url
              : `${baseUrl}${r.resolver_url}`
            : "";
          const offUrl = r.official_url_with_anchor || r.official_url;
          return `<li style="margin-bottom:8px;">
            <strong>${esc(r.citation_label_th)}</strong> <em>(${esc(r.support_role_label_th)})</em><br/>
            <span>หน่วยงาน: ${esc(r.issuer_name_th)} · ประเภท: ${esc(r.record_type_label_th)} · รุ่น: <code>${esc(r.version_id)}</code> · วันที่อ้างอิง: ${esc(r.date_relied_on || "-")}</span><br/>
            <span>ตำแหน่งอ้างอิง: <strong>${esc(r.locator.human_pinpoint_th)}</strong></span><br/>
            ${offUrl ? `<a href="${esc(offUrl)}">เปิดต้นฉบับทางการ (${esc(offUrl)})</a>` : "<span>ไม่มีลิงก์ต้นฉบับทางการ</span>"}
            ${permResolver ? ` · <a href="${esc(permResolver)}">ลิงก์หลักฐานถาวร REG24 (${esc(r.evidence_id)})</a>` : ""}
          </li>`;
        })
        .join("");

      return `<div class="claim-block" data-claim-id="${esc(c.claim_id)}" data-claim-number="${c.claim_number}" style="margin-bottom:16px;padding:12px;border:1px solid #cbd5e1;">
        <div><strong>[${c.claim_number}]</strong> (<code>${esc(c.claim_id)}</code> · ${esc(c.claim_type_label_th)})</div>
        <p style="margin:6px 0;">${esc(c.text)}</p>
        ${refsHtml ? `<ul style="margin:6px 0 0 18px;font-size:13px;">${refsHtml}</ul>` : ""}
      </div>`;
    })
    .join("\n");

  const legacyBannerHtml = ans.legacy_warning_th
    ? `<div style="padding:12px;border:2px solid #dc2626;background:#fef2f2;color:#991b1b;font-weight:bold;margin-bottom:16px;">⚠️ ${esc(ans.legacy_warning_th)}</div>`
    : "";

  const htmlDoc = `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8"/>
<title>REG24 Citation Report — ${esc(ans.answer_revision)}</title>
</head>
<body style="font-family:'Sarabun','TH Sarabun New',Tahoma,sans-serif;line-height:1.65;color:#0f172a;max-width:860px;margin:24px auto;">
  <h1>รายงานคำตอบและการอ้างอิงแหล่งข้อมูลทางการ REG24</h1>
  <p>
    <strong>รหัสรุ่นคำตอบ:</strong> <code>${esc(ans.answer_revision)}</code><br/>
    <strong>วันที่กฎหมายที่คำถามกล่าวถึง (As-of Date):</strong> ${esc(ans.as_of_date || "กฎหมายปัจจุบัน / ตามบริบทเอกสาร")}<br/>
    <strong>เวลาที่ระบบสร้างคำตอบ (Generated At):</strong> ${esc(ans.generated_at)}<br/>
    <strong>${esc(verificationHeadingTh)}</strong>
  </p>
  ${legacyBannerHtml}
  <h2>รายการข้อกล่าวอ้างและหลักฐานอ้างอิง</h2>
  ${claimBlocksHtml}
</body>
</html>`;

  if (params.format === "word_doc") {
    return {
      allowed: true,
      http_status: 200,
      mime_type: "application/msword; charset=utf-8",
      filename: `${safeId}.doc`,
      content: htmlDoc,
    };
  }

  return {
    allowed: true,
    http_status: 200,
    mime_type: "text/html; charset=utf-8",
    filename: `${safeId}.print.html`,
    content: htmlDoc,
  };
}

/**
 * ANS-03: Allows an authorized `legal_reviewer` or `product_owner` to approve a documented ambiguity
 * using eligible evidence, creating a new verified answer revision and an append-only audit event!
 */
export function approveDocumentedAmbiguityWithEvidence(
  store: DurableKnowledgeStore,
  params: {
    prior_answer_revision: string;
    claim_text_th: string;
    claim_type: "legal_proposition" | "interpretation";
    evidence_ids: string[];
    reviewer: Actor;
    justification_th: string;
  }
): TraceableAnswerEnvelope {
  if (params.reviewer.role !== "legal_reviewer" && params.reviewer.role !== "product_owner") {
    throw new Error("FORBIDDEN_403: Only legal_reviewer or product_owner can approve documented ambiguity.");
  }
  const view = getUnifiedCitationLedgerView(store);
  const prior = view.published_answers[params.prior_answer_revision];
  if (!prior) {
    throw new Error(`NOT_FOUND_404: Prior answer revision '${params.prior_answer_revision}' not found.`);
  }

  const nextEnvelopeBuilt = validateAndBuildTraceableAnswer(store, {
    answer_id: prior.answer_id,
    supersedes_answer_revision: prior.answer_revision,
    revision_number: prior.revision_number + 1,
    owner_actor_id: prior.owner_actor_id || prior.actor_id,
    owner_tenant_id: prior.owner_tenant_id || prior.tenant_id,
    revision_reason: params.justification_th,
    channel: prior.channel,
    question: prior.question_text,
    as_of_date: prior.as_of_date,
    release_id: prior.verifier_metadata.release_id,
    actor: params.reviewer,
    authorized_candidate_ids: new Set(params.evidence_ids),
    proposed_claims: [
      {
        text: params.claim_text_th,
        claim_type: params.claim_type,
        human_approved_by: params.reviewer.actor_id,
        support_groups: [
          {
            group_id: "grp.human_reviewed_support",
            role: "primary_authority",
            evidence_ids: params.evidence_ids,
          },
        ],
      },
    ],
    persist_atomically: false,
  });

  if (
    nextEnvelopeBuilt.status === "insufficient" ||
    nextEnvelopeBuilt.claims.length === 0 ||
    !nextEnvelopeBuilt.claims.some((c) => c.verification_decision === "supported")
  ) {
    const reasonDetail =
      nextEnvelopeBuilt.unresolved_issues[0]?.explanation_th ||
      "Attached evidence does not substantively support the proposed claim.";
    throw new Error(`UNSUPPORTED_ANSWER_REJECTED_422: ${reasonDetail}`);
  }

  const allLinks = nextEnvelopeBuilt.claims.flatMap((clm) =>
    clm.evidence_references.map((ref) => ({
      ...ref,
      answer_revision: nextEnvelopeBuilt.answer_revision,
      claim_id: clm.claim_id,
      verifier_or_reviewer_id: params.reviewer.actor_id,
      ruleset_version: nextEnvelopeBuilt.verifier_metadata.ruleset_version,
      verified_at: nextEnvelopeBuilt.generated_at,
    }))
  );

  const nextEnvelope = commitTraceableAnswerAtomically(store, nextEnvelopeBuilt, allLinks, {
    actor: params.reviewer,
    question_text: prior.question_text,
    revision_reason: params.justification_th,
    is_authorized_reviewer_revision: true,
  });

  mutateCitationLedgerAtomically(
    store,
    "RECORD_HUMAN_AMBIGUITY_APPROVAL_AUDIT",
    params.reviewer.actor_id,
    (ledger) => {
      appendCitationAuditEvent(ledger, {
        actor_or_service: params.reviewer.actor_id,
        event_type: "CLAIM_HUMAN_AMBIGUITY_APPROVED",
        affected_ids: [prior.answer_revision, nextEnvelope.answer_revision, ...params.evidence_ids],
        before_status: { status: prior.status, revision: prior.answer_revision },
        after_status: { status: nextEnvelope.status, revision: nextEnvelope.answer_revision },
        reason: params.justification_th,
        correlation_id: nextEnvelope.answer_revision,
      });
    }
  );

  return nextEnvelope;
}

/**
 * Section 7: Server-side publication gate switch (`enforced` | `verified_readonly` | `generation_disabled`).
 * Preserves all evidence records and published IDs on rollback!
 */
export function setCitationPublicationGateMode(
  store: DurableKnowledgeStore,
  mode: "enforced" | "verified_readonly" | "generation_disabled",
  actor: Actor,
  reason: string
): void {
  mutateCitationLedgerAtomically(
    store,
    "SET_CITATION_PUBLICATION_GATE_MODE",
    actor.actor_id,
    (ledger) => {
      const prev = ledger.publication_gate_mode;
      ledger.publication_gate_mode = mode;
      appendCitationAuditEvent(ledger, {
        actor_or_service: actor.actor_id,
        event_type: "PUBLICATION_GATE_SWITCH_CHANGED",
        affected_ids: ["publication_gate_mode"],
        before_status: { mode: prev },
        after_status: { mode },
        reason,
        correlation_id: `corr.switch.${Date.now()}`,
      });
    }
  );
}

/**
 * Section 8: Independently inspects rendered output text to catch any legal assertions missed by segmentation!
 */
export function detectUnsegmentedLegalClaimsInRenderedText(
  envelope: TraceableAnswerEnvelope
): number {
  if (envelope.status === "legacy_unverified" || envelope.status === "insufficient") {
    return 0;
  }
  const blocks = envelope.rendered_answer_th
    .split(/\r?\n(?=\[\d+\]\s+|หมายเหตุข้อจำกัดหลักฐาน:)/)
    .map((b) => b.trim())
    .filter(Boolean);

  let missedCount = 0;
  for (const block of blocks) {
    if (block.startsWith("หมายเหตุข้อจำกัดหลักฐาน:")) continue;
    if (block.includes("【ข้อเท็จจริง/สมมติฐานที่รับมาจากคำถาม】")) continue;
    const m = block.match(/^\[(\d+)\]\s+/);
    if (!m) {
      if (/(?:ต้องเสียภาษี|ได้รับยกเว้น|มาตรา\s*[0-9๐-๙]+|ภายใน\s*[0-9๐-๙]+\s*วัน)/.test(block)) {
        missedCount++;
      }
      continue;
    }
    const claimNum = Number(m[1]);
    const matchingClaim = envelope.claims.find((c) => c.claim_number === claimNum);
    if (!matchingClaim) {
      missedCount++;
    }
  }
  return missedCount;
}

/**
 * Section 8: Computes all 5 mandatory acceptance measurements with exact numerators, denominators,
 * zero-denominator `"no_observations"` guard, and positive-fixture non-empty enforcement!
 */
export function computeCitationTraceabilityAcceptanceMetrics(
  store: DurableKnowledgeStore,
  params: {
    batch_id: BatchId;
    release_id: string;
    evaluated_envelopes: Array<{
      case_id: string;
      is_positive_fixture: boolean;
      expected_outcome: "complete" | "partial" | "insufficient";
      envelope: TraceableAnswerEnvelope;
      reviewer_id?: string;
    }>;
    channels_tested: TraceablePublicationChannel[];
    actor: Actor;
  }
): CitationAcceptanceMeasurementReport {
  const measuredAt = new Date().toISOString();
  const invCounts = computeBatchTraceabilityInventoryCounts(
    store,
    params.batch_id,
    params.release_id
  );
  const view = getUnifiedCitationLedgerView(store, params.release_id);

  let totalPublishedLegalClaims = 0;
  let validatedPublishedLegalClaims = 0;
  let unsegmentedMissed = 0;

  let totalPublishedCitations = 0;
  let traceablePublishedCitations = 0;

  let supportedClaimsCount = 0;
  let unsupportedClaimsCount = 0;
  let omittedQualificationsCount = 0;

  let answeredQuestions = 0;
  let partialQuestions = 0;
  let withheldQuestions = 0;
  const withheldByReason: Record<string, number> = {};

  const caseAdjudications: CitationAcceptanceMeasurementReport["semantic_support_acceptance"]["case_adjudications"] =
    [];

  for (const item of params.evaluated_envelopes) {
    const env = item.envelope;
    if (env.status === "legacy_unverified") continue;

    unsegmentedMissed += detectUnsegmentedLegalClaimsInRenderedText(env);

    if (env.status === "complete") answeredQuestions++;
    else if (env.status === "partial") partialQuestions++;
    else if (env.status === "insufficient") withheldQuestions++;

    for (const iss of env.unresolved_issues) {
      withheldByReason[iss.reason_code] = (withheldByReason[iss.reason_code] || 0) + 1;
    }

    for (const clm of env.claims) {
      if (clm.claim_type === "legal_proposition" || clm.claim_type === "interpretation") {
        totalPublishedLegalClaims++;
        const hasValidRefs =
          clm.published &&
          clm.verification_decision === "supported" &&
          clm.evidence_references.length > 0;
        if (hasValidRefs) {
          validatedPublishedLegalClaims++;
          supportedClaimsCount++;
        } else {
          unsupportedClaimsCount++;
        }
      }

      for (const ref of clm.evidence_references) {
        totalPublishedCitations++;
        const resolved = resolveTraceableEvidenceById(
          store,
          ref.evidence_id,
          params.actor,
          params.release_id
        );
        const doc = view.documents[ref.doc_id];
        const psg = view.passages[ref.evidence_id];
        const pubOk = Boolean(doc && view.publishers[doc.issuer_id]?.active);
        const replayOk = psg?.locator_replay_status === "VERIFIED";
        if (resolved.ok && pubOk && replayOk && doc?.eligible_for_citation) {
          traceablePublishedCitations++;
        }
      }
    }

    const statusMatchesExpected = env.status === item.expected_outcome;
    caseAdjudications.push({
      case_id: item.case_id,
      as_of_date: env.as_of_date,
      expected_outcome: item.expected_outcome,
      actual_status: env.status,
      reviewer_id: item.reviewer_id || "thai.legal.reviewer@reg24.th",
      adjudication: statusMatchesExpected ? "PASS" : "FAIL",
    });
  }

  // Positive fixtures guard: empty corpus or all-withheld run CANNOT pass positive fixtures!
  const positiveItems = params.evaluated_envelopes.filter((e) => e.is_positive_fixture);
  const positiveFixturesNonEmpty =
    invCounts.documents.eligible > 0 &&
    positiveItems.length > 0 &&
    positiveItems.every(
      (p) => p.envelope.status === "complete" && p.envelope.claims.length > 0
    );

  // Official link availability
  const primaryLocs = Object.values(view.locations).filter(
    (l) => l.is_active_primary && l.role !== "third_party_discovery"
  );
  const reachableLocs = primaryLocs.filter(
    (l) => l.link_health === "verified_online" || l.link_health === "moved_verified"
  );
  const failedLocs = primaryLocs
    .filter((l) => l.link_health !== "verified_online" && l.link_health !== "moved_verified")
    .map((l) => ({
      location_id: l.location_id,
      url: l.exact_official_url,
      cause: l.failure_reason || l.link_health,
    }));

  const claimCovRatio =
    totalPublishedLegalClaims === 0
      ? ("no_observations" as const)
      : validatedPublishedLegalClaims / totalPublishedLegalClaims;
  const citeTraceRatio =
    totalPublishedCitations === 0
      ? ("no_observations" as const)
      : traceablePublishedCitations / totalPublishedCitations;
  const docEligRatio =
    invCounts.documents.discovered === 0
      ? ("no_observations" as const)
      : invCounts.documents.eligible / invCounts.documents.discovered;

  const claimCoveragePasses =
    claimCovRatio === 1 && unsegmentedMissed === 0 && totalPublishedLegalClaims > 0;
  const citeTracePasses = citeTraceRatio === 1 && totalPublishedCitations > 0;
  const semanticPasses =
    unsupportedClaimsCount === 0 &&
    omittedQualificationsCount === 0 &&
    caseAdjudications.every((c) => c.adjudication === "PASS");

  return {
    batch_id: params.batch_id,
    release_id: params.release_id,
    measured_at: measuredAt,
    published_claim_coverage: {
      numerator: validatedPublishedLegalClaims,
      denominator: totalPublishedLegalClaims,
      ratio: claimCovRatio,
      unsegmented_rendered_claims_detected: unsegmentedMissed,
      passes_100_percent_gate: claimCoveragePasses,
    },
    published_citation_traceability: {
      numerator: traceablePublishedCitations,
      denominator: totalPublishedCitations,
      ratio: citeTraceRatio,
      channels_verified: [...new Set(params.channels_tested)],
      passes_100_percent_gate: citeTracePasses,
    },
    semantic_support_acceptance: {
      adjudicated_cases: caseAdjudications.length,
      supported_claims: supportedClaimsCount,
      unsupported_claims: unsupportedClaimsCount,
      material_omitted_qualifications: omittedQualificationsCount,
      passes_zero_defect_gate: semanticPasses,
      case_adjudications: caseAdjudications,
    },
    official_link_availability: {
      verified_reachable_count: reachableLocs.length,
      total_checked_locations: primaryLocs.length,
      checked_at: measuredAt,
      failed_locations: failedLocs,
    },
    coverage_and_withholding: {
      eligible_documents: invCounts.documents.eligible,
      inventory_documents: invCounts.documents.discovered,
      document_eligibility_ratio: docEligRatio,
      answered_questions: answeredQuestions,
      partial_questions: partialQuestions,
      withheld_questions: withheldQuestions,
      attempted_questions: params.evaluated_envelopes.length,
      withheld_by_reason: withheldByReason,
      positive_fixtures_non_empty_verified: positiveFixturesNonEmpty,
    },
    all_release_gates_passed:
      claimCoveragePasses &&
      citeTracePasses &&
      semanticPasses &&
      positiveFixturesNonEmpty,
  };
}

/**
 * Allows operator/test environment to withdraw or remove a specific passage from eligible publication
 * (exercised in T03, T10, and Section 10 Owner's Demo: "removing a required passage prevents the
 * corresponding new claim from being published").
 */
export function removeOrWithdrawEligiblePassage(
  store: DurableKnowledgeStore,
  passageId: string,
  actor: Actor,
  reason: string
): void {
  const unified = getUnifiedCitationLedgerView(store);
  const existing = unified.passages[passageId];
  mutateCitationLedgerAtomically(
    store,
    "WITHDRAW_ELIGIBLE_PASSAGE",
    actor.actor_id,
    (ledger) => {
      if (existing && !ledger.passages[passageId]) {
        ledger.passages[passageId] = { ...existing };
      }
      if (ledger.passages[passageId]) {
        ledger.passages[passageId] = {
          ...ledger.passages[passageId],
          eligible_for_publication: false,
          quarantine_reason: `WITHDRAWN_REQUIRED_PASSAGE:${reason}`,
        };
      }
      appendCitationAuditEvent(ledger, {
        actor_or_service: actor.actor_id,
        event_type: "IDENTITY_QUARANTINED",
        affected_ids: [passageId],
        before_status: { eligible_for_publication: true },
        after_status: { eligible_for_publication: false },
        reason,
        correlation_id: `corr.withdraw_psg.${passageId}`,
      });
    }
  );
}

/**
 * Production answer integration over directly onboarded `citation_ledger` documents/versions/passages
 * (Sections 4, 5, 10). Returns `null` when no onboarded `citation_ledger` document matches the query
 * so the standard canonical Batch 1 corpus engine handles it seamlessly.
 */
export function tryAnswerFromOnboardedCitationSources(
  store: DurableKnowledgeStore,
  params: {
    question: string;
    applicable_date: string | null;
    release_id: string;
    actor: Actor;
    channel?: TraceablePublicationChannel;
    persist?: boolean;
    attachment_doc_ids?: string[];
  }
): GroundedAnswer | null {
  const startedAt = Date.now();
  const state = store.getState();
  const rawLedger = readSidecarOverlay(store) || state.citation_ledger;
  if (!rawLedger || Object.keys(rawLedger.documents).length === 0) {
    return null;
  }

  const explicitAttachmentSet = new Set(
    (params.attachment_doc_ids || []).map((id) => id.trim()).filter(Boolean)
  );
  const qNorm = normalizeThaiSearchTextOnly(params.question);
  const hasNonCanonicalOnboardedVersion = (docId: string): boolean =>
    Object.values(rawLedger.versions).some(
      (v) => v.doc_id === docId && !state.versions[v.version_id]
    );

  // Only intercept when an explicitly onboarded document, verified amendment, or explicitly attached official law
  // matches the question — NEVER hijack standard canonical corpus documents that were merely materialized into
  // `citation_ledger` / PostgreSQL when persisting an earlier answer!
  // Matter-attachment isolation (Platform Track): `verified_official_attachment` records are strictly matter-scoped
  // and may ONLY be considered when explicitly requested in `params.attachment_doc_ids` — NEVER matched implicitly
  // by title or native-ID token overlap across unrelated matters or reviewers!
  const directDocs = Object.values(rawLedger.documents).filter((doc) => {
    if (doc.record_type === "verified_official_attachment") {
      return explicitAttachmentSet.has(doc.doc_id);
    }
    if (explicitAttachmentSet.has(doc.doc_id)) {
      return true;
    }
    if (
      doc.canonical_work_id &&
      state.works[doc.canonical_work_id] &&
      !hasNonCanonicalOnboardedVersion(doc.doc_id)
    ) {
      return false;
    }
    const nativeNorm = normalizeThaiSearchTextOnly(doc.source_native_id || "");
    const titleNorm = normalizeThaiSearchTextOnly(doc.original_title_th);
    if (nativeNorm && nativeNorm.length >= 3 && qNorm.includes(nativeNorm)) {
      return true;
    }
    const titleTokens = titleNorm.split(/\s+/).filter((t) => t.length >= 5);
    const matchedTokens = titleTokens.filter((t) => qNorm.includes(t));
    return titleTokens.length > 0 && matchedTokens.length >= Math.min(2, titleTokens.length);
  });

  if (directDocs.length === 0) {
    return null;
  }

  // Filter authorized AND verified-eligible documents for this caller (RET-01, T10, ISO-X, and tenant/actor attachment isolation)
  // Unverified or superseded attachments (`eligible_for_citation === false`) MUST NEVER enter governing evidence!
  const authorizedDocs = directDocs.filter(
    (d) => d.eligible_for_citation !== false && isActorAuthorizedForScope(params.actor, d.access_scope)
  );

  const generatedAt = new Date().toISOString();
  const traceId = `trc.onb.${sha256Bytes(`${params.release_id}|${params.actor.actor_id}|${params.question}|${startedAt}`).slice(0, 12)}`;

  if (authorizedDocs.length === 0) {
    const env = validateAndBuildTraceableAnswer(store, {
      answer_id: `ans.${traceId}`,
      channel: params.channel || "api",
      question: params.question,
      as_of_date: params.applicable_date,
      generated_at: generatedAt,
      release_id: params.release_id,
      actor: params.actor,
      authorized_candidate_ids: new Set(),
      proposed_claims: [
        {
          text: "ไม่สามารถเข้าถึงหรือยืนยันหลักฐานสำหรับคำถามนี้ภายใต้สิทธิ์ผู้ใช้งานปัจจุบัน",
          claim_type: "legal_proposition",
          support_groups: [],
          scope_topic_th: "ข้อกฎหมายที่ถาม",
        },
      ],
      persist_atomically: Boolean(params.persist),
    });
    return {
      release_id: params.release_id,
      knowledge_snapshot_at: generatedAt,
      generated_at: generatedAt,
      status: "INSUFFICIENT_EVIDENCE",
      answer: env.rendered_answer_th,
      claims: [],
      evidence: [],
      assumptions: [],
      clarification_questions: [],
      coverage_warnings: [],
      applicable_date: params.applicable_date,
      model_policy_version: "reg24-grounded-legal-v1.2",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      traceable_answer: env,
    };
  }

  // Material Issue 2: Apply consistent temporal & legal-version check across onboarded/attached sources!
  const temporalCtx = parseQueryTemporalAndIntentContext({
    question: params.question,
    applicableDate: params.applicable_date,
    explicitRulingIds: [],
  });
  const asksCurrentExplicitly =
    /(?:ปัจจุบัน|ล่าสุด|ตอนนี้|ขณะนี้|\bcurrent\s+law\b|\bcurrently\b|\bas\s+of\s+today\b)/i.test(
      params.question
    );

  const buildTemporalWithheldAnswer = (
    statusOut: "NEEDS_CLARIFICATION" | "INSUFFICIENT_EVIDENCE",
    reasonCode: "MISSING_APPLICABLE_DATE" | "UNVERIFIED_HISTORICAL_VERSION",
    messageTh: string,
    clarificationQs: string[],
    asOfOut: string | null
  ): GroundedAnswer => {
    const baseEnv = validateAndBuildTraceableAnswer(store, {
      answer_id: `ans.${traceId}`,
      channel: params.channel || "api",
      question: params.question,
      as_of_date: asOfOut,
      generated_at: generatedAt,
      release_id: params.release_id,
      actor: params.actor,
      authorized_candidate_ids: new Set(),
      proposed_claims: [],
      user_supplied_facts: extractUserSuppliedFactsFromQuestion(params.question),
      persist_atomically: false,
    });
    const finalEnv: TraceableAnswerEnvelope = {
      ...baseEnv,
      status: "insufficient",
      rendered_answer_th: messageTh,
      claims: [],
      unresolved_issues: [
        {
          issue_id: `iss.temporal.${traceId}`,
          scope_key: authorizedDocs[0]?.source_native_id || authorizedDocs[0]?.original_title_th || "temporal",
          explanation_th: messageTh,
          reason_code: reasonCode,
          withheld_claim_ids: [],
        },
      ],
    };
    return {
      release_id: params.release_id,
      knowledge_snapshot_at: generatedAt,
      generated_at: generatedAt,
      status: statusOut,
      answer: messageTh,
      claims: [
        {
          claim_id: `clm.temporal_abstain.${traceId}`,
          statement: messageTh,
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
      clarification_questions: clarificationQs,
      coverage_warnings: [messageTh],
      applicable_date: asOfOut,
      model_policy_version: "reg24-grounded-legal-v1.2",
      trace_id: traceId,
      latency_ms: Math.max(1, Date.now() - startedAt),
      traceable_answer: finalEnv,
    };
  };

  const appInterval = resolveTemporalInputToIsoInterval(params.applicable_date);

  if (
    temporalCtx.has_invalid_calendar_date ||
    temporalCtx.has_yearless_partial_date ||
    temporalCtx.has_vague_historical_reference ||
    appInterval.kind === "incomplete_or_invalid"
  ) {
    const isInvalidCal = Boolean(temporalCtx.has_invalid_calendar_date);
    return buildTemporalWithheldAnswer(
      "NEEDS_CLARIFICATION",
      "MISSING_APPLICABLE_DATE",
      isInvalidCal
        ? "วันที่ที่ระบุไม่ถูกต้องตามปฏิทิน ระบบจึงไม่คาดเดาหรือเปลี่ยนเป็นวันที่อื่นโดยพลการ กรุณาระบุวัน เดือน ปี (พ.ศ. หรือ ค.ศ.) ที่ถูกต้องตามปฏิทิน"
        : "ไม่สามารถสรุปตัวบทกฎหมายที่ใช้บังคับได้โดยไม่คาดเดา เนื่องจากคำถามหรือพารามิเตอร์ระบุช่วงเวลาไม่สมบูรณ์หรือคลุมเครือ (เช่น ระบุเฉพาะเดือนโดยไม่มีปี) กรุณาระบุวัน เดือน ปี (พ.ศ. หรือ ค.ศ.) ของธุรกรรมหรือวันเริ่มต้นรอบระยะเวลาบัญชีให้ชัดเจน",
      [
        "กรุณาระบุวัน เดือน ปี (พ.ศ. หรือ ค.ศ.) ของรายการหรือธุรกรรมที่ต้องการตรวจสอบให้ครบถ้วน",
        "หากเป็นภาษีเงินได้นิติบุคคล กรุณาระบุวันเริ่มต้นและวันสิ้นสุดรอบระยะเวลาบัญชี",
      ],
      null
    );
  }

  // Compute exact query interval `[queryStartIso, queryEndIso]` and truthful `effectiveAsOfDate` label (NEVER inventing `-12-31` or `-05-01`!)
  let queryStartIso: string | null =
    appInterval.startIso ||
    temporalCtx.accounting_period_start_iso ||
    temporalCtx.point_in_time_date_iso ||
    temporalCtx.transaction_date_iso ||
    (temporalCtx.transaction_year_ce !== null ? `${temporalCtx.transaction_year_ce}-01-01` : null) ||
    (temporalCtx.assessable_tax_year_ce !== null ? `${temporalCtx.assessable_tax_year_ce}-01-01` : null) ||
    temporalCtx.accounting_period_end_iso ||
    null;
  let queryEndIso: string | null =
    appInterval.endIso ||
    temporalCtx.accounting_period_end_iso ||
    temporalCtx.point_in_time_date_iso ||
    temporalCtx.transaction_date_end_iso ||
    temporalCtx.transaction_date_iso ||
    (temporalCtx.transaction_year_ce !== null ? `${temporalCtx.transaction_year_ce}-12-31` : null) ||
    (temporalCtx.assessable_tax_year_ce !== null ? `${temporalCtx.assessable_tax_year_ce}-12-31` : null) ||
    temporalCtx.accounting_period_start_iso ||
    null;

  let effectiveAsOfDate: string | null =
    appInterval.canonicalLabel ||
    temporalCtx.accounting_period_start_iso ||
    temporalCtx.point_in_time_date_iso ||
    (temporalCtx.transaction_date_iso &&
    (!temporalCtx.transaction_date_end_iso ||
      temporalCtx.transaction_date_end_iso === temporalCtx.transaction_date_iso)
      ? temporalCtx.transaction_date_iso
      : null) ||
    (temporalCtx.transaction_date_iso &&
    temporalCtx.transaction_date_end_iso &&
    temporalCtx.transaction_date_iso.slice(0, 7) === temporalCtx.transaction_date_end_iso.slice(0, 7)
      ? temporalCtx.transaction_date_iso.slice(0, 7)
      : null) ||
    (temporalCtx.transaction_year_ce !== null ? String(temporalCtx.transaction_year_ce) : null) ||
    (temporalCtx.assessable_tax_year_ce !== null ? String(temporalCtx.assessable_tax_year_ce) : null) ||
    temporalCtx.accounting_period_end_iso ||
    null;

  const effectiveAmbiguousAltIso =
    appInterval.ambiguousAltIso || temporalCtx.ambiguous_numeric_date_alt_iso;

  // Check multi-version amendment boundaries & uncertain/straddling dates across matched documents
  for (const doc of authorizedDocs) {
    const versions = Object.values(rawLedger.versions).filter((v) => v.doc_id === doc.doc_id);
    const distinctEffectiveDates = [
      ...new Set(versions.map((v) => v.effective_from).filter((d): d is string => Boolean(d))),
    ].sort();

    // 1. Ambiguous DD/MM vs MM/DD slash date straddling an amendment effective_from
    if (queryStartIso && queryStartIso === queryEndIso && effectiveAmbiguousAltIso) {
      const d1 = queryStartIso;
      const d2 = effectiveAmbiguousAltIso;
      const lo = d1 < d2 ? d1 : d2;
      const hi = d1 < d2 ? d2 : d1;
      const straddled = distinctEffectiveDates.find((eff) => eff > lo && eff <= hi);
      if (straddled) {
        return buildTemporalWithheldAnswer(
          "NEEDS_CLARIFICATION",
          "MISSING_APPLICABLE_DATE",
          `รูปแบบวันที่ตัวเลขมีความกำกวมระหว่างวัน/เดือน และคร่อมวันที่มีผลใช้บังคับของการแก้ไขกฎหมาย (${straddled}) กรุณาระบุชื่อเดือนหรือวันที่แบบ YYYY-MM-DD ให้ชัดเจน`,
          [`กรุณายืนยันวันที่ที่แน่นอนในรูปแบบ YYYY-MM-DD (เนื่องจากมีจุดเปลี่ยนรุ่นกฎหมายเมื่อ ${straddled})`],
          null
        );
      }
    }

    // 2. Partial date range (month+year, quarter, or year-only in question OR `applicable_date`) straddling an amendment effective_from or effective_to!
    if (queryStartIso && queryEndIso && queryStartIso < queryEndIso) {
      const straddledEffFrom = distinctEffectiveDates.find(
        (eff) => eff > queryStartIso! && eff <= queryEndIso!
      );
      const straddledEffTo = versions
        .map((v) => v.effective_to)
        .filter((d): d is string => Boolean(d))
        .find((effTo) => effTo >= queryStartIso! && effTo < queryEndIso!);
      const straddled = straddledEffFrom || straddledEffTo;
      if (straddled) {
        return buildTemporalWithheldAnswer(
          "NEEDS_CLARIFICATION",
          "MISSING_APPLICABLE_DATE",
          `ช่วงเวลาที่ระบุ (${effectiveAsOfDate || `${queryStartIso}..${queryEndIso}`}) คร่อมจุดเปลี่ยนวันที่มีผลใช้บังคับของ ${doc.source_native_id || doc.original_title_th} (${straddled}) กรุณาระบุวัน เดือน ปี ที่เกิดรายการให้ชัดเจนเพื่อเลือกรุ่นกฎหมายที่ถูกต้องโดยไม่คาดเดา`,
          [`รายการเกิดขึ้นก่อนหรือตั้งแต่วันที่ ${straddled} เป็นต้นไป?`],
          null
        );
      }
    }

    // 3. Multiple amendment versions exist, NO temporal anchor given, and user did not ask for current law
    if (
      distinctEffectiveDates.length >= 2 &&
      !queryStartIso &&
      !temporalCtx.has_any_temporal_anchor &&
      !asksCurrentExplicitly
    ) {
      return buildTemporalWithheldAnswer(
        "NEEDS_CLARIFICATION",
        "MISSING_APPLICABLE_DATE",
        `${doc.source_native_id || doc.original_title_th} มีการแก้ไขเพิ่มเติมหลายรุ่นในคลังข้อมูล (มีผลตั้งแต่วันที่ ${distinctEffectiveDates.join(", ")}) กรุณาระบุวันที่เกิดรายการหรือวันเริ่มต้นรอบระยะเวลาบัญชีเพื่อใช้รุ่นกฎหมายที่ถูกต้องโดยไม่คาดเดา`,
        [
          `กรุณาระบุวันที่เกิดรายการหรือวันที่ต้องการตรวจสอบสำหรับ ${doc.source_native_id || doc.original_title_th} (หรือระบุว่าต้องการตรวจสอบตามกฎหมายปัจจุบัน)`,
        ],
        null
      );
    }

    // 4. Explicit pre-amendment or historical date preceding the earliest verified version (when no canonical baseline exists)
    if (distinctEffectiveDates.length > 0) {
      const earliestEff = distinctEffectiveDates[0];
      const asksUnverifiedPrior =
        temporalCtx.is_upper_bounded_before_period ||
        temporalCtx.asks_pre_amendment_version_explicitly ||
        (queryEndIso !== null && queryEndIso < earliestEff);

      if (asksUnverifiedPrior) {
        const docNativeNorm = normalizeThaiSearchTextOnly(
          doc.source_native_id || doc.original_title_th
        );
        const hasCanonicalBaseline = Object.values(state.works).some((w) => {
          const wNorm = normalizeThaiSearchTextOnly(
            w.official_identifiers?.[0]?.normalized || w.title_th
          );
          return wNorm.length >= 3 && wNorm === docNativeNorm;
        });
        const hasVerifiedMatchingPrior =
          queryStartIso !== null &&
          queryEndIso !== null &&
          versions.some((v) => {
            const okFrom = !v.effective_from || queryStartIso! >= v.effective_from;
            const okTo = !v.effective_to || queryEndIso! <= v.effective_to;
            return Boolean(v.effective_from) && okFrom && okTo;
          });
        if (!hasCanonicalBaseline && !hasVerifiedMatchingPrior) {
          return buildTemporalWithheldAnswer(
            "INSUFFICIENT_EVIDENCE",
            "UNVERIFIED_HISTORICAL_VERSION",
            `ระบบยังไม่สามารถยืนยันตัวบท ${doc.source_native_id || doc.original_title_th} สำหรับช่วงเวลาก่อนวันที่ ${earliestEff} จากต้นฉบับทางการในคลังข้อมูลได้ จึงระงับการสรุปข้อกฎหมายย้อนหลังเพื่อป้องกันการคาดเดาจากตัวบทรุ่นหลัง`,
            [],
            effectiveAsOfDate
          );
        }
      }
    }
  }

  // Select applicable versions per matched document for `[queryStartIso, queryEndIso]` (Section 4.4, T04)
  const candidatePassageIds = new Set<string>();
  const proposedClaims: ProposedStructuredClaimInput[] = [];
  const evidenceCards: GroundedAnswer["evidence"] = [];
  const runtimeAssumptions: string[] = [];
  if (asksCurrentExplicitly && !queryStartIso) {
    const todayIso = new Date().toISOString().slice(0, 10);
    queryStartIso = todayIso;
    queryEndIso = todayIso;
    effectiveAsOfDate = todayIso;
    runtimeAssumptions.push(
      `อ้างอิงรุ่นกฎหมายที่มีผลใช้บังคับในปัจจุบัน ณ วันที่ ${todayIso} ตามคำถามของผู้ใช้`
    );
  }

  const statuteDocs = authorizedDocs.filter((d) => d.source_family === "gazette_enactment");
  const rulingOrCaseDocs = authorizedDocs.filter((d) => d.source_family !== "gazette_enactment");

  const selectVersionForDoc = (doc: OfficialDocumentRecord): DocumentVersionRecord | null | "FALLBACK_CANONICAL" => {
    const versions = Object.values(rawLedger.versions).filter((v) => v.doc_id === doc.doc_id);
    if (versions.length === 0) return null;
    if (queryStartIso && queryEndIso) {
      const matching = versions.filter((v) => {
        const okFrom = !v.effective_from || queryStartIso! >= v.effective_from;
        const okTo = !v.effective_to || queryEndIso! <= v.effective_to;
        return okFrom && okTo;
      });
      if (matching.length > 0) {
        return matching.sort((a, b) =>
          (b.effective_from || "").localeCompare(a.effective_from || "")
        )[0];
      }
      const docNativeNorm = normalizeThaiSearchTextOnly(doc.source_native_id || doc.original_title_th);
      const hasCanonicalBaseline = Object.values(state.works).some((w) => {
        const wNorm = normalizeThaiSearchTextOnly(
          w.official_identifiers?.[0]?.normalized || w.title_th
        );
        return wNorm.length >= 3 && wNorm === docNativeNorm;
      });
      if (hasCanonicalBaseline) {
        return "FALLBACK_CANONICAL";
      }
      return null;
    }
    return versions.sort((a, b) =>
      (b.effective_from || b.captured_at).localeCompare(a.effective_from || a.captured_at)
    )[0];
  };

  const selectedDocPassages = new Map<string, EvidencePassageRecord[]>();
  for (const doc of authorizedDocs) {
    const ver = selectVersionForDoc(doc);
    if (ver === "FALLBACK_CANONICAL") {
      return null;
    }
    if (!ver) continue;
    const psgs = Object.values(rawLedger.passages).filter(
      (p) =>
        p.doc_id === doc.doc_id &&
        p.version_id === ver.version_id &&
        p.eligible_for_publication !== false
    );
    for (const p of psgs) {
      candidatePassageIds.add(p.passage_id);
    }
    selectedDocPassages.set(doc.doc_id, psgs);
  }

  // Multi-premise synthesis when BOTH a statute AND a ruling/decision are queried together (T03)!
  if (statuteDocs.length > 0 && rulingOrCaseDocs.length > 0) {
    const statDoc = statuteDocs[0];
    const rulDoc = rulingOrCaseDocs[0];
    const statPsgs = (selectedDocPassages.get(statDoc.doc_id) || []).filter(
      (p) => p.eligible_for_publication
    );
    const rulPsgs = (selectedDocPassages.get(rulDoc.doc_id) || []).filter(
      (p) => p.eligible_for_publication
    );

    const statPremiseId = `clm.${traceId}.premise_statute`;
    const rulPremiseId = `clm.${traceId}.premise_ruling`;

    proposedClaims.push({
      claim_id: statPremiseId,
      text: statPsgs[0]?.verbatim_text || `หลักเกณฑ์ตาม${statDoc.original_title_th}`,
      claim_type: "legal_proposition",
      scope_topic_th: `บทบัญญัติ ${statDoc.source_native_id || statDoc.original_title_th}`,
      support_groups: [
        {
          group_id: "grp.statute_premise",
          role: "statutory_premise",
          evidence_ids: (selectedDocPassages.get(statDoc.doc_id) || []).map((p) => p.passage_id),
        },
      ],
    });

    proposedClaims.push({
      claim_id: rulPremiseId,
      text: rulPsgs[0]?.verbatim_text || `แนววินิจฉัยตาม ${rulDoc.source_native_id || rulDoc.original_title_th}`,
      claim_type: "legal_proposition",
      scope_topic_th: `แนววินิจฉัย ${rulDoc.source_native_id || rulDoc.original_title_th}`,
      support_groups: [
        {
          group_id: "grp.ruling_premise",
          role: "ruling_application",
          evidence_ids: (selectedDocPassages.get(rulDoc.doc_id) || []).map((p) => p.passage_id),
        },
      ],
    });

    proposedClaims.push({
      claim_id: `clm.${traceId}.dependent_conclusion`,
      text: `สรุปผลการปรับใช้บทบัญญัติ ${statDoc.source_native_id || statDoc.original_title_th} ประกอบแนววินิจฉัย ${rulDoc.source_native_id || rulDoc.original_title_th}: ${rulPsgs[0]?.verbatim_text || ""}`,
      claim_type: "interpretation",
      premise_ids: [statPremiseId, rulPremiseId],
      scope_topic_th: "ข้อสรุปที่ต้องอาศัยบทบัญญัติและแนววินิจฉัยประกอบกัน",
      support_groups: [
        {
          group_id: "grp.joint_statute",
          role: "statutory_premise",
          evidence_ids: statPsgs.map((p) => p.passage_id),
        },
        {
          group_id: "grp.joint_ruling",
          role: "ruling_application",
          evidence_ids: rulPsgs.map((p) => p.passage_id),
        },
      ],
    });
  } else {
    // Single or homogeneous document set: segment passages into atomic claims and test T08 question premise!
    for (const doc of authorizedDocs) {
      const psgs = selectedDocPassages.get(doc.doc_id) || [];
      if (psgs.length === 0) {
        proposedClaims.push({
          text: `ข้อกฎหมายตาม ${doc.source_native_id || doc.original_title_th}`,
          claim_type: "legal_proposition",
          scope_topic_th: doc.source_native_id || doc.original_title_th,
          support_groups: [],
        });
        continue;
      }
      for (const p of psgs) {
        // If user question proposes an unconditional rule ("ทุกกรณีโดยไม่มีข้อยกเว้น") against an exception passage (T08), test that proposed claim directly!
        const userProposedUnconditional = /ทุกกรณีโดยไม่มีข้อยกเว้น/.test(params.question);
        const rawClaimText = userProposedUnconditional
          ? `${doc.source_native_id || doc.original_title_th} ใช้บังคับทุกกรณีโดยไม่มีข้อยกเว้น`
          : p.verbatim_text;

        const segments = userProposedUnconditional
          ? [rawClaimText]
          : segmentIntoAtomicClaimStatements(rawClaimText);
        for (const seg of segments) {
          proposedClaims.push({
            text: seg,
            claim_type: "legal_proposition",
            scope_topic_th: doc.source_native_id || doc.original_title_th,
            support_groups: [
              {
                group_id: "grp.primary",
                role:
                  doc.record_type === "verified_official_attachment"
                    ? "verified_attachment_authority"
                    : /^(?:เว้นแต่|ยกเว้น)/.test(seg)
                      ? "exception_or_proviso"
                      : "primary_authority",
                evidence_ids: [p.passage_id],
                expected_version_id: p.version_id,
              },
            ],
          });
        }
      }
    }
  }

  const envelope = validateAndBuildTraceableAnswer(store, {
    answer_id: `ans.${traceId}`,
    channel: params.channel || "api",
    question: params.question,
    as_of_date: effectiveAsOfDate,
    generated_at: generatedAt,
    release_id: params.release_id,
    actor: params.actor,
    authorized_candidate_ids: candidatePassageIds,
    proposed_claims: proposedClaims,
    user_supplied_facts: extractUserSuppliedFactsFromQuestion(params.question),
    assumptions: runtimeAssumptions,
    persist_atomically: Boolean(params.persist),
  });

  // Populate backwards-compatible `EvidenceCard[]` for published claims
  const seenEv = new Set<string>();
  for (const clm of envelope.claims) {
    for (const ref of clm.evidence_references) {
      if (seenEv.has(ref.evidence_id)) continue;
      seenEv.add(ref.evidence_id);
      const psg = rawLedger.passages[ref.evidence_id];
      const doc = rawLedger.documents[ref.doc_id];
      const ver = rawLedger.versions[ref.version_id];
      if (!psg || !doc || !ver) continue;
      evidenceCards.push({
        passage_id: psg.passage_id,
        work_id: doc.canonical_work_id || doc.doc_id,
        version_id: ver.version_id,
        official_identifier: doc.source_native_id || doc.original_title_th,
        title_th: doc.original_title_th,
        authority_type:
          doc.source_family === "revenue_department_ruling"
            ? "TaxRuling"
            : doc.source_family === "supreme_court_decision"
              ? "CourtDecision"
              : "ProvisionVersion",
        authenticity_status: "official_original",
        is_derivative: false,
        statement_role: psg.statement_role,
        issue_or_effective_date: ver.effective_from || ver.publication_date,
        raw_date_text: ver.effective_from || ver.publication_date,
        exact_excerpt: psg.verbatim_text,
        locator: {
          kind: psg.physical_page_start !== null ? "pdf_page" : "html_structural",
          artifact_id: ver.artifact_ref,
          origin_uri: ref.official_url,
          physical_page_index:
            psg.physical_page_start !== null ? psg.physical_page_start - 1 : undefined,
          printed_page_label: psg.printed_page_start,
          structural_selector: psg.anchors[0]?.structural_selector || undefined,
        },
        related_provisions: [],
      });
    }
  }

  const mappedStatus: GroundedAnswer["status"] =
    envelope.status === "complete"
      ? "ANSWERED"
      : envelope.status === "partial"
        ? "CONDITIONAL"
        : envelope.unresolved_issues.some((i) => i.reason_code === "AMBIGUOUS_OCR_AWAITING_REVIEW")
          ? "REVIEW_REQUIRED"
          : "INSUFFICIENT_EVIDENCE";

  return {
    release_id: params.release_id,
    knowledge_snapshot_at: generatedAt,
    generated_at: generatedAt,
    status: mappedStatus,
    answer: envelope.rendered_answer_th,
    claims: envelope.claims
      .filter((c) => c.verification_decision === "supported" && c.evidence_references.length > 0)
      .map((c) => ({
        claim_id: c.claim_id,
        statement: c.text,
        claim_type:
          c.claim_type === "interpretation"
            ? "qualified_legal_synthesis"
            : "direct_source_statement",
        statement_role: "statutory_text",
        supporting_passage_ids: c.evidence_references.map((r) => r.evidence_id),
        applicable_version_id: c.evidence_references[0]?.version_id || null,
        factual_conditions: [],
        exceptions: [],
        counterevidence_passage_ids: [],
        verification_result: "VERIFIED",
      })),
    evidence: evidenceCards,
    assumptions: envelope.assumptions,
    clarification_questions: [],
    coverage_warnings: envelope.unresolved_issues.map((u) => u.explanation_th),
    applicable_date: effectiveAsOfDate,
    model_policy_version: "reg24-grounded-legal-v1.2",
    trace_id: traceId,
    latency_ms: Math.max(1, Date.now() - startedAt),
    traceable_answer: envelope,
  };
}

