/**
 * REG24 Batch 3, Slice 1 — QA defect D1 regression (independent Claude QA, 2026-12-03).
 *
 * Live finding on `dpl_BkDkQSqDmbP1n7oo9CUSgT8MBZNF`: the browser F01 preset run by a fresh
 * reviewer failed to save with `CONCURRENT_EDIT_PREDECESSOR_CONFLICT_409`, because the B03
 * workbench emitted GLOBAL claim IDs (`clm.b03.s1.<ROW_ID>`, `clm.b03.s1.held_blocker.*`,
 * `clm.b03.s1.gate_blocked`). On a first save those IDs are persisted unchanged, so after the
 * first B03 save anywhere on the branch, every later save citing the same rows:
 *   1. silently skips its own claim rows (`ON CONFLICT (claim_id) DO NOTHING`), then
 *   2. violates `UNIQUE (claim_id, passage_id, support_role, required_group)` on the evidence links,
 *   3. which the save path reports as a misleading "concurrent edit" 409.
 *
 * This suite drives the real `/api/v1/knowledge/query` + `/api/v1/knowledge/answers/[id]` routes
 * against a PostgreSQL simulator that enforces the production schema's PK / UNIQUE / FK constraints
 * and `ON CONFLICT` arbiter semantics inside atomic transactions (rollback on any violation).
 * Zero network, zero live DB, zero paid model calls.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { POST as queryPost } from "../../src/app/api/v1/knowledge/query/route";
import { POST as answersPost } from "../../src/app/api/v1/knowledge/answers/route";
import { GET as answerGetById } from "../../src/app/api/v1/knowledge/answers/[id]/route";
import { B02_SLICE2_DELTA_PACKAGE_ID } from "../../src/core/knowledge/b02-slice2-delta-overlay";
import { clearB03Slice1DeltaPackageCacheForTesting } from "../../src/core/knowledge/b03-slice1-formation-delta";
import { answerB03FormationWorkbenchQuery } from "../../src/core/knowledge/b03-slice1-formation-workbench";
import {
  setCustomCitationDbTransportForTesting,
  type CitationDbTransport,
  type CitationTxTransport,
} from "../../src/core/knowledge/citation-postgres-store";
import type { TraceableAnswerEnvelope } from "../../src/core/knowledge/citation-contracts";
import type {
  Actor,
  FormationWorkbenchContext,
  GroundedAnswer,
  QueryRequest,
} from "../../src/core/knowledge/contracts";
import {
  DurableKnowledgeStore,
  setDefaultKnowledgeStoreForTesting,
} from "../../src/core/knowledge/store";

const STAGING_DIR = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
const B02_DELTA_DIR = path.resolve(process.cwd(), "data", "knowledge-delta-b02-slice2-v1");

/** Exact copy of the browser workbench `F01` preset (`B03_FORMATION_PRESETS[0]`). */
const F01_QUESTION =
  "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน รายการเอกสาร ค่าธรรมเนียม และช่องทางยื่นออนไลน์";
const F01_CONTEXT: FormationWorkbenchContext = {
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

/** Exact copy of the browser workbench `F05_FOLLOWUP` preset (fact correction on the same matter). */
const F05_QUESTION =
  "ขอปรับแก้ข้อเท็จจริงเป็นทุนจดทะเบียน 6,000,000 บาท และใช้ที่อยู่สำนักงานใหญ่ร่วมกับนิติบุคคลอื่นแล้ว 6 แห่ง ต้องแนบเอกสารใดเพิ่ม";
const F05_CONTEXT: FormationWorkbenchContext = {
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
};

/** Exact copy of the browser workbench `F07` preset (foreign signatory + regulated insurance route-out). */
const F07_QUESTION =
  "ต้องการตั้งบริษัทจำกัดประกอบธุรกิจนายหน้าประกันภัย โดยมีกรรมการผู้มีอำนาจลงนามเป็นชาวต่างชาติ ต้องดำเนินการอย่างไร";
const F07_CONTEXT: FormationWorkbenchContext = {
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
};

// ---------------------------------------------------------------------------------------------
// PostgreSQL simulator: production PK / UNIQUE / FK constraints + ON CONFLICT arbiter semantics
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

const TABLE_SPECS: Record<string, { pk: string; uniques: string[][] }> = {
  citation_official_publisher: { pk: "publisher_id", uniques: [] },
  citation_official_document: { pk: "doc_id", uniques: [] },
  citation_document_version: { pk: "version_id", uniques: [] },
  citation_official_location: { pk: "location_id", uniques: [] },
  citation_extraction_revision: { pk: "extraction_revision_id", uniques: [] },
  citation_evidence_passage: { pk: "passage_id", uniques: [] },
  // 0005: PK + UNIQUE (answer_id, revision_number); 0007: partial UNIQUE save-op index
  citation_published_answer: {
    pk: "answer_revision_id",
    uniques: [
      ["answer_id", "revision_number"],
      ["owner_actor_id", "owner_tenant_id", "answer_id", "save_operation_key"],
    ],
  },
  // 0005: PK claim_id + UNIQUE (answer_revision_id, display_order)
  citation_atomic_claim: { pk: "claim_id", uniques: [["answer_revision_id", "display_order"]] },
  // 0005: PK link_id + UNIQUE (claim_id, passage_id, support_role, required_group)
  citation_claim_evidence_link: {
    pk: "link_id",
    uniques: [["claim_id", "passage_id", "support_role", "required_group"]],
  },
  citation_audit_event: { pk: "audit_id", uniques: [] },
};

function splitTopLevel(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inQuote = false;
  let cur = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== "\\") inQuote = !inQuote;
    if (!inQuote && ch === "(") depth++;
    if (!inQuote && ch === ")") depth--;
    if (!inQuote && depth === 0 && ch === ",") {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function extractTuples(valuesSql: string): string[] {
  const tuples: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = -1;
  for (let i = 0; i < valuesSql.length; i++) {
    const ch = valuesSql[i];
    if (ch === "'") inQuote = !inQuote;
    if (inQuote) continue;
    if (ch === "(") {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && start >= 0) {
        tuples.push(valuesSql.slice(start, i));
        start = -1;
      }
    }
  }
  return tuples;
}

function resolveToken(token: string, params: unknown[]): unknown {
  const p = /^\$(\d+)(::\w+)?$/.exec(token);
  if (p) {
    const raw = params[Number(p[1]) - 1];
    if (p[2] === "::jsonb" && typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw ?? null;
  }
  if (/^'.*'$/.test(token)) return token.slice(1, -1);
  if (/^null$/i.test(token)) return null;
  if (/^now\(\)$/i.test(token)) return new Date().toISOString();
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token);
  if (/^(true|false)$/i.test(token)) return token.toLowerCase() === "true";
  return token;
}

function createConstraintEnforcingPostgresSimulator() {
  let tables = new Map<string, Map<string, Row>>();
  for (const t of Object.keys(TABLE_SPECS)) tables.set(t, new Map());

  const table = (name: string) => {
    let t = tables.get(name);
    if (!t) {
      t = new Map();
      tables.set(name, t);
    }
    return t;
  };

  const dup = (prefix: string, tbl: string, cols: string[]) =>
    new Error(
      `${prefix}: ERROR: duplicate key value violates unique constraint "${tbl}_${cols.join("_")}_key" (SQLSTATE 23505)`
    );
  const fk = (prefix: string, tbl: string, col: string, val: unknown) =>
    new Error(
      `${prefix}: ERROR: insert or update on table "${tbl}" violates foreign key constraint "${tbl}_${col}_fkey" (Key (${col})=(${String(val)}) is not present) (SQLSTATE 23503)`
    );

  const assertForeignKeys = (prefix: string, tbl: string, row: Row) => {
    if (tbl === "citation_published_answer" && row.supersedes_revision_id != null) {
      if (!table("citation_published_answer").has(String(row.supersedes_revision_id))) {
        throw fk(prefix, tbl, "supersedes_revision_id", row.supersedes_revision_id);
      }
    }
    if (tbl === "citation_atomic_claim") {
      if (!table("citation_published_answer").has(String(row.answer_revision_id))) {
        throw fk(prefix, tbl, "answer_revision_id", row.answer_revision_id);
      }
    }
    if (tbl === "citation_claim_evidence_link") {
      if (!table("citation_published_answer").has(String(row.answer_revision_id))) {
        throw fk(prefix, tbl, "answer_revision_id", row.answer_revision_id);
      }
      if (!table("citation_atomic_claim").has(String(row.claim_id))) {
        throw fk(prefix, tbl, "claim_id", row.claim_id);
      }
      if (!table("citation_evidence_passage").has(String(row.passage_id))) {
        throw fk(prefix, tbl, "passage_id", row.passage_id);
      }
    }
  };

  const applyInsert = (prefix: string, sql: string, params: unknown[]) => {
    const q = sql.replace(/\s+/g, " ").trim();
    const head = /^INSERT INTO (\w+) \(([^)]*)\) VALUES /i.exec(q);
    if (!head) return { rows: [] as Row[], rowCount: 0 };
    const tbl = head[1];
    const cols = head[2].split(",").map((c) => c.trim());
    const rest = q.slice(head[0].length);
    const conflictIdx = rest.search(/ ON CONFLICT /i);
    const valuesSql = conflictIdx >= 0 ? rest.slice(0, conflictIdx) : rest;
    const conflict = conflictIdx >= 0
      ? /ON CONFLICT \(([^)]*)\) DO (NOTHING|UPDATE)/i.exec(rest.slice(conflictIdx))
      : null;
    const arbiter = conflict ? conflict[1].split(",").map((c) => c.trim()) : null;
    const doUpdate = conflict ? conflict[2].toUpperCase() === "UPDATE" : false;
    const spec = TABLE_SPECS[tbl] || { pk: cols[0], uniques: [] };

    let inserted = 0;
    for (const tuple of extractTuples(valuesSql)) {
      const tokens = splitTopLevel(tuple);
      const row: Row = {};
      cols.forEach((c, i) => {
        row[c] = resolveToken(tokens[i] ?? "NULL", params);
      });
      const t = table(tbl);
      const pkVal = String(row[spec.pk]);
      const allKeys = [[spec.pk], ...spec.uniques];
      const conflictsOn = (keyCols: string[]): boolean => {
        if (keyCols.some((c) => row[c] === null || row[c] === undefined)) return false; // partial / NULL-distinct
        for (const existing of t.values()) {
          if (keyCols.every((c) => String(existing[c]) === String(row[c]))) return true;
        }
        return false;
      };
      // ON CONFLICT only suppresses conflicts on its own arbiter; any other unique key still raises 23505.
      if (arbiter && conflictsOn(arbiter)) {
        if (doUpdate) {
          const existingKey = Array.from(t.entries()).find(([, ex]) =>
            arbiter.every((c) => String(ex[c]) === String(row[c]))
          )?.[0];
          if (existingKey) t.set(existingKey, { ...t.get(existingKey), ...row });
        }
        continue;
      }
      for (const keyCols of allKeys) {
        if (conflictsOn(keyCols)) throw dup(prefix, tbl, keyCols);
      }
      assertForeignKeys(prefix, tbl, row);
      t.set(pkVal, row);
      inserted++;
    }
    return { rows: [] as Row[], rowCount: inserted };
  };

  const answers = () => Array.from(table("citation_published_answer").values());
  const byRevDesc = (a: Row, b: Row) => Number(b.revision_number) - Number(a.revision_number);

  const runSelect = (q: string, params: unknown[]): Row[] => {
    if (q.includes("FROM citation_official_document d JOIN citation_document_version v")) {
      const joined: Row[] = [];
      for (const psg of table("citation_evidence_passage").values()) {
        const doc = table("citation_official_document").get(String(psg.doc_id));
        const ver = table("citation_document_version").get(String(psg.version_id));
        const ext = table("citation_extraction_revision").get(String(psg.extraction_revision_id));
        const loc = Array.from(table("citation_official_location").values()).find(
          (l) => l.doc_id === psg.doc_id
        );
        if (doc && ver && ext) joined.push({ ...doc, ...ver, ...loc, ...ext, ...psg });
      }
      return joined;
    }
    if (q.includes("WHERE owner_actor_id = $1 AND owner_tenant_id = $2 AND answer_id = $3 AND save_operation_key = $4")) {
      return answers()
        .filter(
          (r) =>
            r.owner_actor_id === params[0] &&
            r.owner_tenant_id === params[1] &&
            r.answer_id === params[2] &&
            r.save_operation_key === params[3]
        )
        .slice(0, 1);
    }
    if (q.includes("WHERE owner_actor_id = $1 AND owner_tenant_id = $2 AND save_operation_key = $3")) {
      return answers()
        .filter(
          (r) =>
            r.owner_actor_id === params[0] &&
            r.owner_tenant_id === params[1] &&
            r.save_operation_key === params[2]
        )
        .sort(byRevDesc)
        .slice(0, 1);
    }
    if (q.includes("FROM citation_published_answer WHERE answer_id = $1 ORDER BY revision_number DESC")) {
      return answers().filter((r) => r.answer_id === params[0]).sort(byRevDesc);
    }
    if (q.includes("FROM citation_published_answer WHERE answer_id = $1 ORDER BY revision_number ASC")) {
      return answers()
        .filter((r) => r.answer_id === params[0])
        .sort((a, b) => Number(a.revision_number) - Number(b.revision_number));
    }
    if (q.includes("FROM citation_published_answer WHERE answer_revision_id = $1 OR answer_id = $1")) {
      return answers()
        .filter((r) => r.answer_revision_id === params[0] || r.answer_id === params[0])
        .sort(byRevDesc)
        .slice(0, 1);
    }
    if (q.includes("FROM citation_published_answer WHERE answer_revision_id = $1")) {
      return answers()
        .filter((r) => r.answer_revision_id === params[0])
        .slice(0, 1);
    }
    if (q.includes("FROM citation_atomic_claim WHERE answer_revision_id = $1")) {
      return Array.from(table("citation_atomic_claim").values())
        .filter((c) => c.answer_revision_id === params[0])
        .sort((a, b) => Number(a.display_order) - Number(b.display_order));
    }
    if (q.includes("FROM citation_claim_evidence_link l JOIN citation_evidence_passage p")) {
      return Array.from(table("citation_claim_evidence_link").values())
        .filter((l) => l.answer_revision_id === params[0])
        .map((l) => {
          const psg = table("citation_evidence_passage").get(String(l.passage_id))!;
          const doc = table("citation_official_document").get(String(psg.doc_id))!;
          const ver = table("citation_document_version").get(String(l.version_id))!;
          const loc = Array.from(table("citation_official_location").values()).find(
            (lc) => lc.doc_id === doc.doc_id
          );
          return {
            ...l,
            doc_id: psg.doc_id,
            extraction_revision_id: psg.extraction_revision_id,
            section_paragraph_path: psg.section_paragraph_path,
            physical_page_start: psg.physical_page_start,
            physical_page_end: psg.physical_page_end,
            printed_page_start: psg.printed_page_start,
            printed_page_end: psg.printed_page_end,
            anchors: psg.anchors,
            access_scope: psg.access_scope,
            issuer_id: doc.issuer_id,
            source_family: doc.source_family,
            record_type: doc.record_type,
            access_permission: doc.access_permission,
            access_conditions_th: doc.access_conditions_th,
            effective_from: ver?.effective_from,
            publication_date: ver?.publication_date,
            link_health: loc?.link_health || "verified_online",
            last_successful_verified_at: loc?.last_successful_verified_at || null,
          };
        });
    }
    if (q.includes("FROM citation_audit_event")) {
      const key = String(params[0] ?? "");
      return Array.from(table("citation_audit_event").values()).filter(
        (a) =>
          String(a.correlation_id || "").startsWith(key) ||
          (Array.isArray(a.affected_ids) && a.affected_ids.some((id) => String(id).startsWith(key)))
      );
    }
    return [];
  };

  const db: CitationDbTransport = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ) => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (/^INSERT INTO/i.test(q)) {
      const res = applyInsert("NEON_CITATION_SQL_HTTP_400", q, params);
      return { rows: res.rows as T[], rowCount: res.rowCount };
    }
    if (/^SELECT/i.test(q) || /^WITH/i.test(q)) {
      const rows = runSelect(q, params);
      return { rows: rows as T[], rowCount: rows.length };
    }
    return { rows: [] as T[], rowCount: 0 }; // DDL / UPDATE side-effects are not modelled
  };

  // Atomic `BEGIN … COMMIT` batch: any violation rolls back EVERY statement in the batch.
  const tx: CitationTxTransport = async (statements) => {
    const snapshot = new Map(
      Array.from(tables.entries()).map(([k, v]) => [k, new Map(Array.from(v.entries()).map(([rk, rv]) => [rk, { ...rv }]))])
    );
    try {
      for (const st of statements) {
        const q = st.query.replace(/\s+/g, " ").trim();
        if (/^INSERT INTO/i.test(q)) applyInsert("NEON_CITATION_TX_HTTP_400", q, st.params);
      }
    } catch (err) {
      tables = snapshot;
      throw err;
    }
  };

  return { db, tx, table };
}

// ---------------------------------------------------------------------------------------------

type QueryJson = {
  ok: boolean;
  answer?: GroundedAnswer;
  traceable_answer?: TraceableAnswerEnvelope | null;
  error?: string;
};

async function postFormationQuery(
  bearer: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: QueryJson }> {
  const req = new Request("http://127.0.0.1:3000/api/v1/knowledge/query", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      mode: "standard",
      channel: "chat",
      persist_answer: true,
      stream: false,
      prior_saved_answer_revision: null,
      reopened_from_revision: null,
      conversation_history: [],
      attachment_doc_ids: [],
      answer_generation_mode: "baseline_deterministic",
      ...body,
    }),
  });
  const res = await queryPost(req);
  return { status: res.status, json: (await res.json()) as QueryJson };
}

function postF01(bearer: string, conversationId: string, saveOpKey: string) {
  return postFormationQuery(bearer, {
    question: F01_QUESTION,
    applicable_date: "2026-12-01",
    conversation_id: conversationId,
    save_operation_key: saveOpKey,
    formation_context: F01_CONTEXT,
  });
}

async function reopen(bearer: string, revisionId: string) {
  const req = new Request(
    `http://127.0.0.1:3000/api/v1/knowledge/answers/${encodeURIComponent(revisionId)}?require_db=1`,
    { method: "GET", headers: { authorization: `Bearer ${bearer}` } }
  );
  const res = await answerGetById(req, { params: Promise.resolve({ id: revisionId }) });
  return {
    status: res.status,
    json: (await res.json()) as { ok: boolean; answer?: TraceableAnswerEnvelope; error?: string },
  };
}

function citationSignature(env: TraceableAnswerEnvelope) {
  return env.claims.map((c) => ({
    claim_id: c.claim_id,
    text: c.text,
    refs: c.evidence_references
      .map((r) => `${r.evidence_id}|${r.version_id}|${r.official_url}`)
      .sort(),
  }));
}

describe("B03-S1 QA D1 — formation answers are saved under matter-scoped IDs (no cross-matter claim collisions)", () => {
  const tempDirs: string[] = [];
  const prevB03 = process.env.REG24_B03_SLICE1_ENABLED;
  const prevInviteOnly = process.env.REG24_TRIAL_INVITE_ONLY;
  let store: DurableKnowledgeStore;
  let pg: ReturnType<typeof createConstraintEnforcingPostgresSimulator>;

  beforeEach(() => {
    process.env.REG24_B03_SLICE1_ENABLED = "1";
    delete process.env.REG24_TRIAL_INVITE_ONLY;
    clearB03Slice1DeltaPackageCacheForTesting();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg24-b03-d1-"));
    tempDirs.push(dir);
    fs.copyFileSync(
      path.join(STAGING_DIR, "canonical-state.json.gz"),
      path.join(dir, "canonical-state.json.gz")
    );
    fs.cpSync(path.join(STAGING_DIR, "projections"), path.join(dir, "projections"), {
      recursive: true,
      force: true,
    });
    store = new DurableKnowledgeStore(dir, {
      deltaPackageId: B02_SLICE2_DELTA_PACKAGE_ID,
      customDeltaDir: B02_DELTA_DIR,
    });
    expect(store.getActiveB03Slice1OverlayInfo()?.admitted_passage_ids).toHaveLength(49);
    setDefaultKnowledgeStoreForTesting(store);
    pg = createConstraintEnforcingPostgresSimulator();
    setCustomCitationDbTransportForTesting(pg.db, pg.tx);
  });

  afterEach(() => {
    setCustomCitationDbTransportForTesting(null);
    setDefaultKnowledgeStoreForTesting(null);
    clearB03Slice1DeltaPackageCacheForTesting();
    if (prevB03 === undefined) delete process.env.REG24_B03_SLICE1_ENABLED;
    else process.env.REG24_B03_SLICE1_ENABLED = prevB03;
    if (prevInviteOnly === undefined) delete process.env.REG24_TRIAL_INVITE_ONLY;
    else process.env.REG24_TRIAL_INVITE_ONLY = prevInviteOnly;
    for (const d of tempDirs.splice(0, tempDirs.length)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup error
      }
    }
  });

  it("0. Live reproduction: after another reviewer saved a DIFFERENT formation question (F07), a fresh F01 still saves, owns its claim rows, and cold-reopens", async () => {
    // Earlier save on the same branch (e.g. Engineering's hosted smoke F07) — a brand-new answer_id,
    // so its claims were persisted unremapped.
    const prior = await postFormationQuery("eng-smoke-reviewer", {
      question: F07_QUESTION,
      applicable_date: "2026-12-01",
      conversation_id: "conv.d1.eng.f07",
      save_operation_key: "op.qry.d1.eng.f07",
      formation_context: F07_CONTEXT,
    });
    expect(prior.json.error ?? null).toBeNull();
    expect(prior.status).toBe(200);
    const priorEnv = prior.json.traceable_answer!;

    // Independent QA reviewer, fresh matter, browser F01 preset.
    const qa = await postF01("qa-reviewer-claude", "conv.d1.qa.f01", "op.qry.d1.qa.f01");
    // Before the fix this returned HTTP 409 CONCURRENT_EDIT_PREDECESSOR_CONFLICT_409 (live finding).
    expect(qa.json.error ?? null).toBeNull();
    expect(qa.status).toBe(200);
    const qaEnv = qa.json.traceable_answer!;
    expect(qaEnv.answer_revision).toMatch(/\.r1$/);
    expect(qaEnv.claims.length).toBeGreaterThan(0);

    const claimRows = pg.table("citation_atomic_claim");
    for (const c of qaEnv.claims) {
      expect(claimRows.get(c.claim_id)?.answer_revision_id).toBe(qaEnv.answer_revision);
    }
    const priorIds = new Set(priorEnv.claims.map((c) => c.claim_id));
    expect(qaEnv.claims.filter((c) => priorIds.has(c.claim_id))).toEqual([]);

    const reopened = await reopen("qa-reviewer-claude", qaEnv.answer_revision);
    expect(reopened.status).toBe(200);
    expect(citationSignature(reopened.json.answer!)).toEqual(citationSignature(qaEnv));
  });

  it("1. Two reviewers (and one reviewer in a second fresh matter) each save and cold-reopen the identical F01 preset", async () => {
    const runs = [
      { bearer: "qa-reviewer-A", conv: "conv.d1.a1", op: "op.qry.d1.a1" },
      { bearer: "qa-reviewer-B", conv: "conv.d1.b1", op: "op.qry.d1.b1" },
      { bearer: "qa-reviewer-A", conv: "conv.d1.a2", op: "op.qry.d1.a2" },
    ];
    const saved: Array<{ bearer: string; env: TraceableAnswerEnvelope }> = [];

    for (const run of runs) {
      const res = await postF01(run.bearer, run.conv, run.op);
      // Live defect reproduced here before the fix: HTTP 409 CONCURRENT_EDIT_PREDECESSOR_CONFLICT_409.
      expect(res.json.error ?? null).toBeNull();
      expect(res.status).toBe(200);
      const env = res.json.traceable_answer!;
      expect(env).toBeTruthy();
      expect(["complete", "partial"]).toContain(env.status);
      expect(env.answer_revision).toMatch(/\.r1$/);
      expect(env.supersedes_answer_revision ?? null).toBeNull();
      expect(res.json.answer?.execution_provenance?.execution_mode).toBe("rule_only_model_not_invoked");
      saved.push({ bearer: run.bearer, env });
    }

    // Distinct matters -> distinct answers and pairwise-disjoint claim IDs.
    const answerIds = saved.map((s) => s.env.answer_id);
    expect(new Set(answerIds).size).toBe(3);
    const claimSets = saved.map((s) => new Set(s.env.claims.map((c) => c.claim_id)));
    for (let i = 0; i < claimSets.length; i++) {
      for (let j = i + 1; j < claimSets.length; j++) {
        const overlap = [...claimSets[i]].filter((id) => claimSets[j].has(id));
        expect(overlap).toEqual([]);
      }
    }

    // No silent `ON CONFLICT (claim_id) DO NOTHING` skip: every published claim row belongs to its own revision.
    const claimRows = pg.table("citation_atomic_claim");
    for (const { env } of saved) {
      expect(env.claims.length).toBeGreaterThan(0);
      for (const c of env.claims) {
        expect(claimRows.get(c.claim_id)?.answer_revision_id).toBe(env.answer_revision);
      }
    }

    // Cold reopen by each owner returns identical claims, passages, versions and official URLs.
    for (const { bearer, env } of saved) {
      const reopened = await reopen(bearer, env.answer_revision);
      expect(reopened.status).toBe(200);
      expect(reopened.json.answer?.answer_revision).toBe(env.answer_revision);
      expect(citationSignature(reopened.json.answer!)).toEqual(citationSignature(env));
    }

    // Owner isolation still holds: reviewer B cannot reopen reviewer A's matter.
    const crossOwner = await reopen("qa-reviewer-B", saved[0].env.answer_revision);
    expect(crossOwner.status).not.toBe(200);
  });

  it("2. A follow-up correction (F05) in reviewer B's matter saves r2 over B's own r1 and leaves r1 and reviewer A's matter untouched", async () => {
    const a1 = await postF01("qa-reviewer-A", "conv.d1.fa", "op.qry.d1.fa");
    expect(a1.status).toBe(200);
    const b1 = await postF01("qa-reviewer-B", "conv.d1.fb", "op.qry.d1.fb");
    expect(b1.status).toBe(200);
    const b1Env = b1.json.traceable_answer!;
    const b1Before = citationSignature(b1Env);

    const b2 = await postFormationQuery("qa-reviewer-B", {
      question: F05_QUESTION,
      applicable_date: "2026-12-01",
      conversation_id: "conv.d1.fb",
      save_operation_key: "op.qry.d1.fb.followup",
      prior_saved_answer_revision: b1Env.answer_revision,
      conversation_history: [
        { role: "user", content: F01_QUESTION, applicable_date: "2026-12-01", conversation_id: "conv.d1.fb" },
        {
          role: "assistant",
          content: b1.json.answer?.answer ?? "",
          saved_answer_id: b1Env.answer_id,
          saved_answer_revision: b1Env.answer_revision,
          conversation_id: "conv.d1.fb",
        },
      ],
      formation_context: F05_CONTEXT,
    });
    expect(b2.json.error ?? null).toBeNull();
    expect(b2.status).toBe(200);
    const b2Env = b2.json.traceable_answer!;
    expect(b2Env.answer_id).toBe(b1Env.answer_id);
    expect(b2Env.answer_revision).toMatch(/\.r2$/);
    expect(b2Env.supersedes_answer_revision).toBe(b1Env.answer_revision);

    const b1Reopened = await reopen("qa-reviewer-B", b1Env.answer_revision);
    expect(b1Reopened.status).toBe(200);
    expect(citationSignature(b1Reopened.json.answer!)).toEqual(b1Before);

    const a1Reopened = await reopen("qa-reviewer-A", a1.json.traceable_answer!.answer_revision);
    expect(a1Reopened.status).toBe(200);
    expect(citationSignature(a1Reopened.json.answer!)).toEqual(
      citationSignature(a1.json.traceable_answer!)
    );
  });

  it("3. B03 trace and claim IDs are deterministic within one matter (safe retries) but disjoint across reviewers and matters", () => {
    const actorA: Actor = {
      actor_id: "trial.user.aaaaaaaaaaaaaa@reg24.th",
      role: "reader",
      tenant_id: "tenant.trial.aaaaaaaaaaaaaa",
      authorized_scopes: ["scope.platform.public"],
    };
    const actorB: Actor = { ...actorA, actor_id: "trial.user.bbbbbbbbbbbbbb@reg24.th", tenant_id: "tenant.trial.bbbbbbbbbbbbbb" };
    const req = (conversationId: string): QueryRequest =>
      ({
        question: F01_QUESTION,
        applicable_date: "2026-12-01",
        conversation_id: conversationId,
        formation_context: F01_CONTEXT,
      }) as QueryRequest;

    const run = (actor: Actor, conv: string) => answerB03FormationWorkbenchQuery(store, req(conv), actor);
    const a1 = run(actorA, "conv.x");
    const a1Retry = run(actorA, "conv.x");
    const a2 = run(actorA, "conv.y");
    const b1 = run(actorB, "conv.x");

    const ids = (g: GroundedAnswer) => g.claims.map((c) => c.claim_id);
    expect(a1Retry.trace_id).toBe(a1.trace_id);
    expect(ids(a1Retry)).toEqual(ids(a1));
    expect(a2.trace_id).not.toBe(a1.trace_id);
    expect(b1.trace_id).not.toBe(a1.trace_id);
    expect(ids(a2).filter((id) => ids(a1).includes(id))).toEqual([]);
    expect(ids(b1).filter((id) => ids(a1).includes(id))).toEqual([]);

    for (const g of [a1, a2, b1]) {
      expect(g.trace_id).toMatch(/^trc\.b03s1\.[0-9a-f]{12}$/);
      expect(new Set(ids(g)).size).toBe(ids(g).length);
      for (const id of ids(g)) {
        expect(id.startsWith("clm.b03.s1.")).toBe(true);
        // The pre-fix global forms must never be emitted again.
        expect(id).not.toMatch(/^clm\.b03\.s1\.(B03_S1_\d{3}|held_blocker\.B03_S1_003|gate_blocked)$/);
      }
    }
  });

  it("4. Genuine stale edit against an outdated parent revision (r1 after r2) returns HTTP 409 and creates NO new revision", async () => {
    // Save r1 (F01) and then legitimate follow-up r2 (F05) in Matter 1.
    const r1 = await postF01("qa-reviewer-A", "conv.d1.stale", "op.qry.d1.stale.r1");
    expect(r1.status).toBe(200);
    const r1Env = r1.json.traceable_answer!;
    const r1Sig = citationSignature(r1Env);

    const r2 = await postFormationQuery("qa-reviewer-A", {
      question: F05_QUESTION,
      applicable_date: "2026-12-01",
      conversation_id: "conv.d1.stale",
      save_operation_key: "op.qry.d1.stale.r2",
      prior_saved_answer_revision: r1Env.answer_revision,
      conversation_history: [
        { role: "user", content: F01_QUESTION, applicable_date: "2026-12-01", conversation_id: "conv.d1.stale" },
        {
          role: "assistant",
          content: r1.json.answer?.answer ?? "",
          saved_answer_id: r1Env.answer_id,
          saved_answer_revision: r1Env.answer_revision,
          conversation_id: "conv.d1.stale",
        },
      ],
      formation_context: F05_CONTEXT,
    });
    expect(r2.status).toBe(200);
    const r2Env = r2.json.traceable_answer!;
    const r2Sig = citationSignature(r2Env);
    expect(r2Env.answer_revision).toMatch(/\.r2$/);

    const publishedTable = pg.table("citation_published_answer");
    const claimsTable = pg.table("citation_atomic_claim");
    const linksTable = pg.table("citation_claim_evidence_link");
    const countRevisionsBefore = publishedTable.size;
    const countClaimsBefore = claimsTable.size;
    const countLinksBefore = linksTable.size;
    expect(countRevisionsBefore).toBe(2);

    // Path A: Genuine stale follow-up via POST /api/v1/knowledge/query targeting outdated r1 -> HTTP 409
    const staleQueryRes = await postFormationQuery("qa-reviewer-A", {
      question: F05_QUESTION,
      applicable_date: "2026-12-01",
      conversation_id: "conv.d1.stale",
      save_operation_key: "op.qry.d1.stale.conflict_query",
      prior_saved_answer_revision: r1Env.answer_revision,
      conversation_history: [
        { role: "user", content: F01_QUESTION, applicable_date: "2026-12-01", conversation_id: "conv.d1.stale" },
        {
          role: "assistant",
          content: r1.json.answer?.answer ?? "",
          saved_answer_id: r1Env.answer_id,
          saved_answer_revision: r1Env.answer_revision,
          conversation_id: "conv.d1.stale",
        },
      ],
      formation_context: F05_CONTEXT,
    });
    expect(staleQueryRes.status).toBe(409);
    expect(staleQueryRes.json.error).toContain("STALE_PRIOR_CONVERSATION_REVISION_409");
    expect(publishedTable.size).toBe(countRevisionsBefore);
    expect(claimsTable.size).toBe(countClaimsBefore);
    expect(linksTable.size).toBe(countLinksBefore);

    // Path B: Genuine stale edit via POST /api/v1/knowledge/answers targeting outdated parent r1 -> HTTP 409
    const staleAnswerReq = new Request("http://127.0.0.1:3000/api/v1/knowledge/answers", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer qa-reviewer-A",
      },
      body: JSON.stringify({
        traceable_answer: r1Env,
        question_text: F01_QUESTION,
        parent_answer_revision: r1Env.answer_revision,
        revision_reason: "Intentional stale edit against superseded r1",
        save_operation_key: "op.ans.d1.stale.conflict_edit",
      }),
    });
    const staleAnswerRes = await answersPost(staleAnswerReq);
    const staleAnswerJson = (await staleAnswerRes.json()) as { ok: boolean; error?: string };
    expect(staleAnswerRes.status).toBe(409);
    expect(staleAnswerJson.error).toContain("STALE_PARENT_REVISION_409");
    expect(publishedTable.size).toBe(countRevisionsBefore);
    expect(claimsTable.size).toBe(countClaimsBefore);
    expect(linksTable.size).toBe(countLinksBefore);

    // Existing r1 and r2 revisions remain intact on cold reopen
    const r1Reopened = await reopen("qa-reviewer-A", r1Env.answer_revision);
    expect(r1Reopened.status).toBe(200);
    expect(citationSignature(r1Reopened.json.answer!)).toEqual(r1Sig);

    const r2Reopened = await reopen("qa-reviewer-A", r2Env.answer_revision);
    expect(r2Reopened.status).toBe(200);
    expect(citationSignature(r2Reopened.json.answer!)).toEqual(r2Sig);
  });
});
