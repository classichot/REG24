/**
 * REG24 Batch 2 Route A (Step 2) — CLI Runner for Verified RC8 Import into Empty Staging Neo4j
 *
 * Usage:
 *   # Offline dry-run source pairing & integrity check (no Neo4j needed):
 *   npx tsx scripts/import-rc8-to-neo4j-staging.ts --source-verify-only
 *
 *   # Dry-run diff against live empty staging Neo4j (requires REG24_NEO4J_STAGING_WRITER_* env):
 *   npx tsx scripts/import-rc8-to-neo4j-staging.ts --dry-run
 *
 *   # Full two-run distinct-run-id idempotent import + deep reconciliation:
 *   npx tsx scripts/import-rc8-to-neo4j-staging.ts --execute-two-run-idempotency
 *
 * SAFETY: Strictly refuses legacy Aura `374f4f7e`. Never prints credentials.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildRc8Neo4jProjectionPlan,
  InMemoryNeo4jStagingAdapter,
  LiveNeo4jBoltStagingAdapter,
  runRc8StagingImport,
} from "../src/core/graph/rc8-neo4j-staging-importer";

async function main() {
  const args = new Set(process.argv.slice(2));
  const storeDir = path.resolve(process.cwd(), "data", "knowledge-store-b01-rc2-staging");
  const receiptOut = path.resolve(
    process.cwd(),
    "docs",
    "batch2-route-a",
    "rc8_neo4j_staging_import_receipt.json"
  );

  const plan = buildRc8Neo4jProjectionPlan(storeDir, "rel.B01.rc8");
  console.log(
    `[Source Paired] release=${plan.release_id}, manifest_hash=${plan.manifest_hash.slice(0, 12)}..., works=${plan.works.size}, versions=${plan.versions.size}, passages=${plan.passages.size}, entities=${plan.entities.size}, assertions=${plan.assertions.size}`
  );

  if (args.has("--source-verify-only")) {
    const emptyMem = new InMemoryNeo4jStagingAdapter("dry_run_empty_preview");
    const dryRun = await runRc8StagingImport({
      plan,
      target: emptyMem,
      run_id: `run.rc8.dryrun.${Date.now()}`,
      dry_run: true,
    });
    console.log(JSON.stringify({ source_verification: plan.source_verification, dry_run: dryRun }, null, 2));
    if (!plan.source_verification.ok || dryRun.blocking_errors.length > 0) process.exit(1);
    return;
  }

  const uri = (process.env.REG24_NEO4J_STAGING_WRITER_URI || "").trim();
  const username = (process.env.REG24_NEO4J_STAGING_WRITER_USERNAME || "").trim();
  const password = (process.env.REG24_NEO4J_STAGING_WRITER_PASSWORD || "").trim();
  const database = (process.env.REG24_NEO4J_STAGING_WRITER_DATABASE || "neo4j").trim();

  if (!uri || !username || !password) {
    console.error(
      "BLOCKED: Missing REG24_NEO4J_STAGING_WRITER_URI / USERNAME / PASSWORD. Provision an approved empty staging Neo4j instance first (never reuse legacy 374f4f7e)."
    );
    process.exit(2);
  }

  const adapter = new LiveNeo4jBoltStagingAdapter({
    uri,
    username,
    password,
    database,
    allowWrites: args.has("--execute-two-run-idempotency"),
  });

  if (!args.has("--execute-two-run-idempotency")) {
    const dryRun = await runRc8StagingImport({
      plan,
      target: adapter,
      run_id: `run.rc8.live_dryrun.${Date.now()}`,
      dry_run: true,
    });
    console.log(JSON.stringify(dryRun, null, 2));
    if (dryRun.blocking_errors.length > 0) process.exit(1);
    return;
  }

  const ts = Date.now();
  const run1 = await runRc8StagingImport({
    plan,
    target: adapter,
    run_id: `run.rc8.import.1.${ts}`,
    dry_run: false,
  });
  const run2 = await runRc8StagingImport({
    plan,
    target: adapter,
    run_id: `run.rc8.import.2.${ts + 1}`,
    dry_run: false,
  });

  const twoRunPassed =
    run1.blocking_errors.length === 0 &&
    Boolean(run1.reconciliation?.ok) &&
    run2.blocking_errors.length === 0 &&
    Boolean(run2.reconciliation?.ok) &&
    run2.legal_nodes_mutated === 0 &&
    run2.legal_edges_mutated === 0 &&
    run2.duplicates_created === 0;

  const receipt = {
    generated_at_utc: new Date().toISOString(),
    two_run_distinct_run_id_idempotency_passed: twoRunPassed,
    run1,
    run2,
  };
  fs.mkdirSync(path.dirname(receiptOut), { recursive: true });
  fs.writeFileSync(receiptOut, JSON.stringify(receipt, null, 2), "utf8");
  console.log(JSON.stringify(receipt, null, 2));
  if (!twoRunPassed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
