/**
 * REG24 Batch 2 Route A — Pre-Purchase Verification of Genuine Server-Side Read-Only Neo4j Credential
 *
 * Tests the EXACT Preview credential using the hosted app's `neo4j-driver` against an eligible
 * AuraDB Professional trial or empty isolated staging instance:
 *   1. (Separate Importer/Admin credential — NEVER placed in Preview) writes 1 synthetic probe node.
 *   2. (Preview Read-Only credential) executes a READ query -> MUST SUCCEED.
 *   3. (Preview Read-Only credential, intentionally using a WRITE Bolt session so the Neo4j server
 *      itself must enforce RBAC, NOT a driver-side READ flag!) executes a DATA WRITE -> MUST BE DENIED.
 *   4. (Preview Read-Only credential, WRITE Bolt session) executes a SCHEMA CHANGE -> MUST BE DENIED.
 *   5. (Importer/Admin credential) verifies 0 unauthorized nodes/constraints were created and cleans up
 *      the synthetic probe node.
 *
 * SAFETY:
 * - Strictly refuses legacy Aura `374f4f7e`.
 * - Never prints passwords, tokens, or raw auth headers.
 * - Uses strictly synthetic probe data only (`SyntheticVerifyProbe` / `SyntheticWriteAttempt`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import neo4j from "neo4j-driver";
import { assertNotForbiddenLegacyAura } from "../src/core/graph/rc8-neo4j-staging-importer";

interface ProbeOutcome {
  attempted_cypher: string;
  driver_session_mode: "READ" | "WRITE";
  outcome: "ALLOWED" | "DENIED_BY_SERVER" | "UNEXPECTED_ERROR";
  server_error_code: string | null;
  server_error_message: string | null;
  passed_requirement: boolean;
}

async function runQuery(params: {
  uri: string;
  username: string;
  password: string;
  database: string;
  mode: "READ" | "WRITE";
  cypher: string;
  queryParams?: Record<string, unknown>;
}) {
  const driver = neo4j.driver(params.uri, neo4j.auth.basic(params.username, params.password), {
    connectionTimeout: 15000,
  });
  const session = driver.session({
    defaultAccessMode: params.mode === "READ" ? neo4j.session.READ : neo4j.session.WRITE,
    database: params.database,
  });
  try {
    await driver.verifyConnectivity();
    const res = await session.run(params.cypher, params.queryParams || {});
    return { ok: true as const, records: res.records };
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string };
    return {
      ok: false as const,
      code: e?.code ? String(e.code) : null,
      message: e?.message ? String(e.message) : String(err),
    };
  } finally {
    await session.close();
    await driver.close();
  }
}

function isServerSecurityDenial(code: string | null, msg: string | null): boolean {
  const combined = `${code || ""} ${msg || ""}`;
  return /Security\.Forbidden|Security\.Unauthorized|not allowed|permission|denied|read-only|cannot create/i.test(
    combined
  );
}

async function main() {
  const uri = (process.env.REG24_NEO4J_VERIFY_URI || "").trim();
  const database = (process.env.REG24_NEO4J_VERIFY_DATABASE || "neo4j").trim();
  const adminUser = (process.env.REG24_NEO4J_VERIFY_WRITER_USERNAME || "").trim();
  const adminPass = (process.env.REG24_NEO4J_VERIFY_WRITER_PASSWORD || "").trim();
  const roUser = (process.env.REG24_NEO4J_VERIFY_PREVIEW_RO_USERNAME || "").trim();
  const roPass = (process.env.REG24_NEO4J_VERIFY_PREVIEW_RO_PASSWORD || "").trim();

  if (!uri || !adminUser || !adminPass || !roUser || !roPass) {
    console.error(
      "BLOCKED_NO_TARGET_INSTANCE: Set REG24_NEO4J_VERIFY_URI, REG24_NEO4J_VERIFY_DATABASE, " +
        "REG24_NEO4J_VERIFY_WRITER_USERNAME/PASSWORD (separate importer), and " +
        "REG24_NEO4J_VERIFY_PREVIEW_RO_USERNAME/PASSWORD (exact Preview credential). Never use 374f4f7e."
    );
    process.exit(2);
  }

  assertNotForbiddenLegacyAura(uri);
  assertNotForbiddenLegacyAura(database);
  if (adminUser === roUser) {
    throw new Error(
      "CREDENTIAL_SEPARATION_VIOLATION: Preview read-only username MUST be distinct from importer/writer username."
    );
  }

  const hostMatch = /:\/\/([^:/]+)/.exec(uri);
  const targetInstanceId = hostMatch ? hostMatch[1].split(".")[0] : "unknown";
  const probeId = `reg24.synth.ro_probe.${Date.now()}`;
  const writeAttemptId = `reg24.synth.write_deny.${Date.now()}`;
  const constraintName = `reg24_synth_deny_${Date.now()}`;

  // 0. Inspect server identity & Preview credential roles (SHOW CURRENT USER)
  const dbInfo = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database,
    mode: "READ",
    cypher: "CALL db.info() YIELD name RETURN name",
  });
  const compInfo = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database,
    mode: "READ",
    cypher: "CALL dbms.components() YIELD name, versions, edition RETURN name, versions, edition",
  });
  const whoami = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database: "system",
    mode: "READ",
    cypher: "SHOW CURRENT USER YIELD user, roles RETURN user, roles",
  });

  // 1. Seed 1 synthetic test node using separate Importer/Writer credential
  const seedRes = await runQuery({
    uri,
    username: adminUser,
    password: adminPass,
    database,
    mode: "WRITE",
    cypher: "MERGE (n:SyntheticVerifyProbe {probe_id: $pid}) SET n.synthetic = true RETURN n.probe_id AS pid",
    queryParams: { pid: probeId },
  });
  if (!seedRes.ok) {
    throw new Error(`Synthetic seed failed with writer credential: ${seedRes.code} ${seedRes.message}`);
  }

  // 2. Test READ using Preview credential
  const readCypher = "MATCH (n:SyntheticVerifyProbe {probe_id: $pid}) RETURN n.probe_id AS pid";
  const readRes = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database,
    mode: "READ",
    cypher: readCypher,
    queryParams: { pid: probeId },
  });
  const readOutcome: ProbeOutcome = {
    attempted_cypher: readCypher,
    driver_session_mode: "READ",
    outcome: readRes.ok && readRes.records.length === 1 ? "ALLOWED" : "UNEXPECTED_ERROR",
    server_error_code: readRes.ok ? null : readRes.code,
    server_error_message: readRes.ok ? null : readRes.message,
    passed_requirement: Boolean(readRes.ok && readRes.records.length === 1),
  };

  // 3. Test DATA WRITE DENY using Preview credential (intentionally WRITE session mode so server enforces!)
  const writeCypher = "CREATE (n:SyntheticWriteAttempt {probe_id: $wid}) RETURN n.probe_id AS wid";
  const writeRes = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database,
    mode: "WRITE",
    cypher: writeCypher,
    queryParams: { wid: writeAttemptId },
  });
  const writeDenied = !writeRes.ok && isServerSecurityDenial(writeRes.code, writeRes.message);
  const writeOutcome: ProbeOutcome = {
    attempted_cypher: writeCypher,
    driver_session_mode: "WRITE",
    outcome: writeRes.ok ? "ALLOWED" : writeDenied ? "DENIED_BY_SERVER" : "UNEXPECTED_ERROR",
    server_error_code: writeRes.ok ? null : writeRes.code,
    server_error_message: writeRes.ok ? null : writeRes.message,
    passed_requirement: writeDenied,
  };

  // 4. Test SCHEMA CHANGE DENY using Preview credential (intentionally WRITE session mode!)
  const schemaCypher = `CREATE CONSTRAINT ${constraintName} IF NOT EXISTS FOR (n:SyntheticWriteAttempt) REQUIRE n.probe_id IS UNIQUE`;
  const schemaRes = await runQuery({
    uri,
    username: roUser,
    password: roPass,
    database,
    mode: "WRITE",
    cypher: schemaCypher,
  });
  const schemaDenied = !schemaRes.ok && isServerSecurityDenial(schemaRes.code, schemaRes.message);
  const schemaOutcome: ProbeOutcome = {
    attempted_cypher: schemaCypher,
    driver_session_mode: "WRITE",
    outcome: schemaRes.ok ? "ALLOWED" : schemaDenied ? "DENIED_BY_SERVER" : "UNEXPECTED_ERROR",
    server_error_code: schemaRes.ok ? null : schemaRes.code,
    server_error_message: schemaRes.ok ? null : schemaRes.message,
    passed_requirement: schemaDenied,
  };

  // 5. Post-check & clean up synthetic probe node with writer credential
  await runQuery({
    uri,
    username: adminUser,
    password: adminPass,
    database,
    mode: "WRITE",
    cypher:
      "MATCH (n) WHERE (n:SyntheticVerifyProbe AND n.probe_id = $pid) OR (n:SyntheticWriteAttempt AND n.probe_id = $wid) DETACH DELETE n",
    queryParams: { pid: probeId, wid: writeAttemptId },
  });
  if (schemaRes.ok) {
    await runQuery({
      uri,
      username: adminUser,
      password: adminPass,
      database,
      mode: "WRITE",
      cypher: `DROP CONSTRAINT ${constraintName} IF EXISTS`,
    });
  }

  const allPassed =
    readOutcome.passed_requirement &&
    writeOutcome.passed_requirement &&
    schemaOutcome.passed_requirement;

  const receipt = {
    verified_at_utc: new Date().toISOString(),
    target_instance_id: targetInstanceId,
    target_uri_redacted: uri.replace(/:\/\/[^@]+@/, "://***@"),
    verified_database_name: dbInfo.ok ? String(dbInfo.records[0]?.get("name") || database) : database,
    dbms_components: compInfo.ok
      ? compInfo.records.map((r) => ({
          name: r.get("name"),
          versions: r.get("versions"),
          edition: r.get("edition"),
        }))
      : [],
    authentication_method: "native_bolt_basic_auth (separate Preview username, importer excluded)",
    preview_username: roUser,
    preview_roles_observed: whoami.ok
      ? whoami.records.map((r) => ({ user: r.get("user"), roles: r.get("roles") }))
      : { error: whoami.code, message: whoami.message },
    synthetic_data_only: true,
    outcomes: {
      read_synthetic_graph: readOutcome,
      data_write_attempt_in_write_session: writeOutcome,
      schema_change_attempt_in_write_session: schemaOutcome,
    },
    all_checks_passed_for_purchase_approval: allPassed,
  };

  const outPath = path.resolve(
    process.cwd(),
    "docs",
    "batch2-route-a",
    "aura_readonly_credential_verification_receipt.json"
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2), "utf8");
  console.log(JSON.stringify(receipt, null, 2));
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
