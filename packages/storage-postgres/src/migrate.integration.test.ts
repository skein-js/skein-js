// The schema migration runner, against a real Postgres. The contract that matters most is backward
// compatibility: databases migrated by node-pg-migrate through 0.9.x must upgrade in place, so these
// tests assert the ledger table shape, the migration names, and that an already-applied migration is
// never re-run. Needs Docker (Testcontainers); see docs/testing.md.

import { randomBytes } from "node:crypto";

import { startPostgres, type StartedResource } from "@skein-js/test-support";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { SKEIN_MIGRATIONS } from "./migrations.generated.js";
import { createPostgresPool, PostgresSkeinStore } from "./postgres-skein-store.js";
import { applySkeinMigrations } from "./run-migrations.js";

/**
 * The ledger DDL node-pg-migrate created through 0.9.x, written out literally. Reproducing it here
 * rather than importing it is the point: it is the frozen legacy shape the runner must stay
 * compatible with, so it must not move when our own DDL does.
 */
const LEGACY_LEDGER_DDL = `CREATE TABLE "public"."skein_migrations" (
  id SERIAL PRIMARY KEY,
  name varchar(255) NOT NULL,
  run_on timestamp NOT NULL
)`;

let pg: StartedResource;
const openPools: Pool[] = [];

beforeAll(async () => {
  pg = await startPostgres();
}, 120_000);
afterAll(async () => {
  await pg?.stop();
});
afterEach(async () => {
  await Promise.all(openPools.splice(0).map((pool) => pool.end()));
});

/** A virgin database on the shared container, so each case migrates from nothing. */
async function createScratchDatabase(name: string): Promise<string> {
  const admin = new Pool({ connectionString: pg.url });

  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }

  const url = new URL(pg.url);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A pool on a fresh scratch database, closed automatically after the test. */
async function connectScratch(name: string): Promise<Pool> {
  const pool = new Pool({ connectionString: await createScratchDatabase(name) });
  openPools.push(pool);
  return pool;
}

const readLedger = async (pool: Pool): Promise<{ name: string; run_on: Date }[]> =>
  (
    await pool.query<{ name: string; run_on: Date }>(
      `SELECT name, run_on FROM "public"."skein_migrations" ORDER BY run_on, id`,
    )
  ).rows;

const tableExists = async (pool: Pool, table: string): Promise<boolean> =>
  (
    await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    )
  ).rowCount === 1;

describe("applySkeinMigrations", () => {
  it("migrates a fresh database and records every migration", async () => {
    const pool = await connectScratch("migrate_fresh");

    expect(await applySkeinMigrations(pool)).toEqual([
      "0001_init",
      "0002_store_ttl",
      "0003_assistant_versions",
      "0004_run_error",
      "0005_performance_indexes",
      "0006_inflight_runs_index",
      "0007_crons",
      "0008_thread_ttl",
      "0009_drop_redundant_version_index",
      "0010_idempotency",
      "0011_deliveries",
      "0012_store_write_options",
      "0013_thread_retention",
      "0014_run_results",
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);

    expect((await readLedger(pool)).map((row) => row.name)).toEqual([
      "0001_init",
      "0002_store_ttl",
      "0003_assistant_versions",
      "0004_run_error",
      "0005_performance_indexes",
      "0006_inflight_runs_index",
      "0007_crons",
      "0008_thread_ttl",
      "0009_drop_redundant_version_index",
      "0010_idempotency",
      "0011_deliveries",
      "0012_store_write_options",
      "0013_thread_retention",
      "0014_run_results",
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);

    for (const table of [
      "assistants",
      "assistant_versions",
      "threads",
      "runs",
      "store_items",
      "idempotency_records",
      "deliveries",
      "postgres_run_jobs",
      "postgres_streams",
      "postgres_stream_entries",
    ]) {
      expect(await tableExists(pool, table), `${table} should exist`).toBe(true);
    }

    const storeItemColumns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'store_items'`,
    );
    expect(storeItemColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(["ttl_minutes", "expires_at"]),
    );

    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'store_items'`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toContain("store_items_expires_at_idx");

    // 0004 hangs the failure reason off both the run and the thread.
    const failureColumns = await pool.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns
        WHERE column_name = 'error' AND table_name IN ('runs', 'threads')
        ORDER BY table_name`,
    );
    expect(failureColumns.rows).toEqual([
      { table_name: "runs", data_type: "jsonb" },
      { table_name: "threads", data_type: "text" },
    ]);
  });

  it("creates the performance indexes, and drops the one they supersede", async () => {
    const pool = await connectScratch("migrate_indexes");
    await applySkeinMigrations(pool);

    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename IN ('threads', 'assistants', 'runs', 'store_items')`,
    );

    const indexes = rows.map((row) => row.indexname);

    expect(indexes).toEqual(
      expect.arrayContaining([
        "threads_created_at_thread_id_idx",
        "threads_updated_at_thread_id_idx",
        "threads_status_created_at_idx",
        "threads_metadata_idx",
        "assistants_metadata_idx",
        "assistants_created_at_assistant_id_idx",
        "runs_thread_id_created_at_idx",
        "store_items_created_at_key_idx",
      ]),
    );
    // Superseded by the composite whose leading column is the same; a redundant index costs writes.
    expect(indexes).not.toContain("runs_thread_id_idx");
    // Same shape, dropped by 0009: redundant with the `(assistant_id, version)` primary key, which
    // also supplies `listVersions`'s `ORDER BY version DESC` that the narrow index left to a sort.
    expect(indexes).not.toContain("assistant_versions_assistant_id_idx");
  });

  it("leaves no invalid index behind", async () => {
    // A CREATE INDEX CONCURRENTLY that is interrupted leaves an *invalid* index that `IF NOT EXISTS`
    // then skips forever, so the query silently never uses it. Cheap to assert, and the failure mode
    // is otherwise invisible.
    const pool = await connectScratch("migrate_indexes_valid");
    await applySkeinMigrations(pool);

    const { rows } = await pool.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c
         JOIN pg_index i ON i.indexrelid = c.oid
        WHERE NOT i.indisvalid`,
    );
    expect(rows.map((row) => row.relname)).toEqual([]);
  });

  it("uses an index for the thread search's default sort", async () => {
    // The point of the migration: `POST /threads/search` was a sequential scan plus a sort.
    const pool = await connectScratch("migrate_index_used");
    await applySkeinMigrations(pool);

    for (let index = 0; index < 2000; index += 1) {
      await pool.query(`INSERT INTO threads (thread_id) VALUES ($1)`, [`t-${index}`]);
    }

    await pool.query("ANALYZE threads");

    const { rows } = await pool.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT * FROM threads ORDER BY created_at DESC, thread_id DESC LIMIT 20`,
    );

    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("threads_created_at_thread_id_idx");
  });

  it("reads a thread's latest run from the index without scanning its history", async () => {
    // `runs.latestForThread` exists so the thread state path stops reading a thread's whole run history
    // to use its newest row. That is only true if the plan walks `runs_thread_id_created_at_idx`
    // backwards and stops — a Seq Scan, or a sort over every run of the thread, would defeat the point.
    const pool = await connectScratch("migrate_latest_run_index_used");
    await applySkeinMigrations(pool);
    // Many threads make this a selective lookup. With half the table in one thread, the planner
    // can legitimately prefer a historical creation-time index and stop after a couple of rows.
    await pool.query(`INSERT INTO threads (thread_id)
      SELECT 't-'||ordinal FROM generate_series(0,99) ordinal`);
    await pool.query(`INSERT INTO runs (run_id, thread_id, assistant_id, created_at)
      SELECT 'r-'||ordinal,'t-'||(ordinal%100),'a',now()-(ordinal*interval '1 second')
      FROM generate_series(0,19999) ordinal`);
    await pool.query("ANALYZE runs");

    const { rows } = await pool.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT * FROM runs WHERE thread_id = $1 ORDER BY created_at DESC, run_id DESC LIMIT 1`,
      ["t-1"],
    );

    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("runs_thread_id_created_at_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("can answer an ownership-scoped search from the metadata GIN index", async () => {
    // The auth ownership filter is pushed into the query as `metadata @> …` (`enforcedMetadata`), which is
    // only worth doing if that clause can be answered from the GIN index rather than by reading the table.
    //
    // Asserted without `ORDER BY … LIMIT`: with them the planner may legitimately prefer the
    // `created_at` btree (walk it backwards, filter, stop at 20) and that choice flips with row count and
    // selectivity, which would make this a flaky test rather than a statement about the index. What
    // matters here is that the clause is indexable at all.
    const pool = await connectScratch("migrate_ownership_index_used");
    await applySkeinMigrations(pool);

    for (let index = 0; index < 2000; index += 1) {
      await pool.query(`INSERT INTO threads (thread_id, metadata) VALUES ($1, $2)`, [
        `t-${index}`,
        JSON.stringify({ owner: index === 0 ? "alice" : `bob-${index}` }),
      ]);
    }

    await pool.query("ANALYZE threads");

    const { rows } = await pool.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT count(*) FROM threads WHERE metadata @> $1::jsonb`,
      [JSON.stringify({ owner: "alice" })],
    );

    const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("threads_metadata_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("creates the ledger with the column types node-pg-migrate used", async () => {
    const pool = await connectScratch("migrate_ledger_shape");
    await applySkeinMigrations(pool);

    const columns = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'skein_migrations'
        ORDER BY ordinal_position`,
    );

    expect(columns.rows).toEqual([
      {
        column_name: "id",
        data_type: "integer",
        is_nullable: "NO",
        column_default: expect.stringContaining("nextval"),
      },
      {
        column_name: "name",
        data_type: "character varying",
        is_nullable: "NO",
        column_default: null,
      },
      {
        column_name: "run_on",
        data_type: "timestamp without time zone",
        is_nullable: "NO",
        column_default: null,
      },
    ]);
  });

  it("is a no-op when re-run against an already-migrated database", async () => {
    const pool = await connectScratch("migrate_idempotent");
    await applySkeinMigrations(pool);
    const before = await readLedger(pool);

    expect(await applySkeinMigrations(pool)).toEqual([]);

    // run_on identical means nothing was re-inserted — and so nothing was re-run.
    expect(await readLedger(pool)).toEqual(before);
  });

  it("applies only what is missing from a 0.9.x ledger", async () => {
    const pool = await connectScratch("migrate_legacy_partial");
    // Rebuild exactly what a 0.9.x database that only ever saw 0001_init looks like.
    await pool.query(LEGACY_LEDGER_DDL);
    await pool.query(SKEIN_MIGRATIONS[0]!.up);
    await pool.query(
      `INSERT INTO "public"."skein_migrations" (name, run_on) VALUES ('0001_init', NOW())`,
    );
    const [legacyRow] = await readLedger(pool);

    expect(await applySkeinMigrations(pool)).toEqual([
      "0002_store_ttl",
      "0003_assistant_versions",
      "0004_run_error",
      "0005_performance_indexes",
      "0006_inflight_runs_index",
      "0007_crons",
      "0008_thread_ttl",
      "0009_drop_redundant_version_index",
      "0010_idempotency",
      "0011_deliveries",
      "0012_store_write_options",
      "0013_thread_retention",
      "0014_run_results",
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);

    const ledger = await readLedger(pool);
    expect(ledger.map((row) => row.name)).toEqual([
      "0001_init",
      "0002_store_ttl",
      "0003_assistant_versions",
      "0004_run_error",
      "0005_performance_indexes",
      "0006_inflight_runs_index",
      "0007_crons",
      "0008_thread_ttl",
      "0009_drop_redundant_version_index",
      "0010_idempotency",
      "0011_deliveries",
      "0012_store_write_options",
      "0013_thread_retention",
      "0014_run_results",
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);
    // The pre-existing row is untouched, so 0001_init was not re-applied.
    expect(ledger[0]).toEqual(legacyRow);
    expect(await tableExists(pool, "assistant_versions")).toBe(true);
  });

  it("rolls back a failing migration, names it, and stays retryable", async () => {
    const pool = await connectScratch("migrate_failure");

    const broken = [
      { name: "0001_init", up: "CREATE TABLE only_good (id text PRIMARY KEY)" },
      {
        name: "0002_broken",
        up: "CREATE TABLE bad (id text); SELECT this_function_does_not_exist()",
      },
    ];

    await expect(applySkeinMigrations(pool, { migrations: broken })).rejects.toThrow(
      /Migration "0002_broken" failed and was rolled back/,
    );

    // The failed migration left nothing behind — neither its table nor a ledger row.
    expect(await tableExists(pool, "bad")).toBe(false);
    expect((await readLedger(pool)).map((row) => row.name)).toEqual(["0001_init"]);

    // The lock was released and the connection is still usable, so a corrected build recovers
    // without operator intervention.
    const fixed = [broken[0]!, { name: "0002_broken", up: "CREATE TABLE now_fixed (id text)" }];
    expect(await applySkeinMigrations(pool, { migrations: fixed })).toEqual(["0002_broken"]);
    expect(await tableExists(pool, "now_fixed")).toBe(true);
  });

  it("gives up rather than hanging when another session holds the lock", async () => {
    const url = await createScratchDatabase("migrate_lock_timeout");
    const squatter = new Pool({ connectionString: url });
    const blocked = new Pool({ connectionString: url });
    openPools.push(squatter, blocked);

    // Stand in for an instance that died holding the lock, or a half-open connection.
    await squatter.query("SELECT pg_advisory_lock($1)", [7241865325823964]);

    await expect(applySkeinMigrations(blocked, { lockTimeoutMs: 750 })).rejects.toThrow(
      /Timed out after 750ms waiting for the skein migration lock/,
    );
  });

  it("serializes concurrent migrations instead of failing one of them", async () => {
    // node-pg-migrate used pg_try_advisory_lock and threw "Another migration is already running"
    // here, which could crash boot during a rolling deploy. Waiting makes the loser retry the lock
    // and then find nothing to do.
    const url = await createScratchDatabase("migrate_concurrent");
    const first = new Pool({ connectionString: url });
    const second = new Pool({ connectionString: url });
    openPools.push(first, second);

    const [firstApplied, secondApplied] = await Promise.all([
      applySkeinMigrations(first),
      applySkeinMigrations(second),
    ]);

    // One racer applies every migration and the other applies none — derived from the migration list
    // rather than pinned to a count, so adding a migration does not fail this unrelated assertion.
    expect([firstApplied.length, secondApplied.length].sort((a, b) => a - b)).toEqual([
      0,
      SKEIN_MIGRATIONS.length,
    ]);
    expect((await readLedger(first)).map((row) => row.name)).toEqual([
      "0001_init",
      "0002_store_ttl",
      "0003_assistant_versions",
      "0004_run_error",
      "0005_performance_indexes",
      "0006_inflight_runs_index",
      "0007_crons",
      "0008_thread_ttl",
      "0009_drop_redundant_version_index",
      "0010_idempotency",
      "0011_deliveries",
      "0012_store_write_options",
      "0013_thread_retention",
      "0014_run_results",
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);
  });
});

describe("PostgresSkeinStore.migrate", () => {
  it("upgrades long legacy run identifiers and preserves subsequent writes and search", async () => {
    const url = await createScratchDatabase("migrate_search_long_identifiers");
    const pool = new Pool({ connectionString: url });
    openPools.push(pool);
    const searchMigration = SKEIN_MIGRATIONS.findIndex(
      (migration) => migration.name === "0016_run_search",
    );
    expect(searchMigration).toBeGreaterThan(0);
    await applySkeinMigrations(pool, { migrations: SKEIN_MIGRATIONS.slice(0, searchMigration) });
    const store = await PostgresSkeinStore.connect(url);

    try {
      const thread = await store.threads.create();

      // Random hex avoids compression hiding btree tuple-size failures. The near-limit run ID fits
      // the existing primary key; terminal rows never entered the legacy inflight composite index.
      const identifiers = [
        {
          assistant_id: randomBytes(1000).toString("hex"),
          run_id: randomBytes(500).toString("hex"),
        },
        { assistant_id: "agent", run_id: randomBytes(1344).toString("hex") },
        { assistant_id: randomBytes(2500).toString("hex"), run_id: "long-assistant" },
      ];
      for (const identifiersForRun of identifiers)
        await store.runs.create({
          ...identifiersForRun,
          thread_id: thread.thread_id,
          status: "success",
          metadata: { owner: "alice" },
        });
      // Genuine stored ties exercise the query's ID sort after the creation-time index prefix.
      await pool.query("UPDATE runs SET created_at=$1,updated_at=$1", ["2026-11-01T00:00:00Z"]);
      const before = await Promise.all(identifiers.map(({ run_id }) => store.runs.get(run_id)));
      expect(await applySkeinMigrations(pool)).toEqual([
        "0016_run_search",
        "0017_postgres_runtime",
      ]);
      await store.migrate();
      expect(await applySkeinMigrations(pool)).toEqual([]);
      expect(await Promise.all(identifiers.map(({ run_id }) => store.runs.get(run_id)))).toEqual(
        before,
      );
      const found = await store.runs.search!({ enforcedMetadata: { owner: "alice" }, limit: 2 });
      const next = await store.runs.search!({ offset: 2 });
      expect([...found, ...next].map((run) => run.run_id)).toEqual(
        identifiers
          .map(({ run_id }) => run_id)
          .sort()
          .reverse(),
      );
      const longAssistant = identifiers[2]!.assistant_id;
      expect(await store.runs.search!({ assistantId: longAssistant })).toMatchObject([
        { run_id: "long-assistant" },
      ]);
      const inserted = await store.runs.create({
        thread_id: thread.thread_id,
        assistant_id: longAssistant,
        run_id: randomBytes(1344).toString("hex"),
        status: "success",
      });
      expect(await store.runs.get(inserted.run_id)).toEqual(inserted);
      expect(await store.runs.search!({ assistantId: longAssistant })).toHaveLength(2);
    } finally {
      await store.close();
    }
  });
  it("upgrades populated result/outbox tables from the merged runtime without rewriting them", async () => {
    const url = await createScratchDatabase("migrate_native_populated");
    const pool = new Pool({ connectionString: url });
    openPools.push(pool);
    await pool.query(LEGACY_LEDGER_DDL);
    // Freeze the fixture before native admission, rather than moving it with the newest migration.
    const nativeMigration = SKEIN_MIGRATIONS.findIndex(
      (migration) => migration.name === "0015_native_admission",
    );

    for (const migration of SKEIN_MIGRATIONS.slice(0, nativeMigration)) {
      for (const statement of migration.statements ?? [migration.up]) await pool.query(statement);
      await pool.query("INSERT INTO skein_migrations(name,run_on) VALUES($1,now())", [
        migration.name,
      ]);
    }

    await pool.query("INSERT INTO threads(thread_id,status) VALUES('existing-thread','idle')");
    await pool.query(
      "INSERT INTO runs(run_id,thread_id,assistant_id,status,result) VALUES('existing-run','existing-thread','agent','success',$1::jsonb)",
      [JSON.stringify({ values: { answer: "retained" } })],
    );
    await pool.query(
      "INSERT INTO deliveries(delivery_id,run_id,thread_id,url,payload,run_status,status,next_attempt_at,expires_at) VALUES('existing-delivery','existing-run','existing-thread','https://receiver.example/old',$1::jsonb,'success','pending',now(),now()+interval '1 day')",
      [JSON.stringify({ answer: "owed" })],
    );
    expect(await applySkeinMigrations(pool)).toEqual([
      "0015_native_admission",
      "0016_run_search",
      "0017_postgres_runtime",
    ]);
    const store = await PostgresSkeinStore.connect(url);

    try {
      expect(await store.runs.getResult!("existing-run")).toEqual({
        values: { answer: "retained" },
      });
      expect(await store.deliveries.get("existing-delivery")).toMatchObject({
        payload: { answer: "owed" },
        run_status: "success",
      });
      expect(
        await store.admission.admitRun({
          scope: "upgrade",
          key: "first",
          fingerprint: "one",
          now: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          run: { thread_id: "existing-thread", assistant_id: "agent" },
          guard: { requireNoActiveRun: true },
        }),
      ).toMatchObject({ threadId: "existing-thread" });
    } finally {
      await store.close();
    }
  });
  it("migrates on its own pool and leaves the store usable", async () => {
    const url = await createScratchDatabase("migrate_store_smoke");
    const store = await PostgresSkeinStore.connect(url);

    try {
      await store.migrate();
      await store.migrate(); // idempotent on the boot path too

      const thread = await store.threads.create({ metadata: { via: "migrate-smoke" } });
      expect(await store.threads.get(thread.thread_id)).toMatchObject({
        thread_id: thread.thread_id,
      });
    } finally {
      await store.close();
    }
  });
});

describe("createPostgresPool connection tuning", () => {
  it("applies statement_timeout on the server, not just in JS", async () => {
    // The whole point of passing it as a connection parameter: it bounds *every* statement on every
    // client, including ones skein does not issue itself. 57014 is Postgres's query_canceled.
    const url = await createScratchDatabase("pool_statement_timeout");
    const pool = createPostgresPool(url, { statementTimeoutMs: 250 });
    openPools.push(pool);

    await expect(pool.query("SELECT pg_sleep(5)")).rejects.toMatchObject({ code: "57014" });
    // The connection survives the cancellation and stays usable.
    expect((await pool.query<{ ok: number }>("SELECT 1 AS ok")).rows[0]?.ok).toBe(1);
  });

  it("passes the connection and idle timeouts through to pg", async () => {
    // Asserted on the pool's own resolved options rather than by timing a failed connect: a refused
    // connection rejects in about a millisecond whether or not a timeout is configured, so a timing
    // assertion passes with the mapping deleted entirely and proves nothing.
    const pool = createPostgresPool(pg.url, { connectionTimeoutMs: 500, idleTimeoutMs: 1234 });
    openPools.push(pool);

    expect(pool.options).toMatchObject({
      connectionTimeoutMillis: 500,
      idleTimeoutMillis: 1234,
    });
  });

  it("sweeps an expired backlog larger than one batch, in batches", async () => {
    // The sweep deletes in batches so it stays under the statement timeout. An unbounded DELETE is
    // all-or-nothing: once the backlog exceeds the timeout it is cancelled and rolled back, and the next
    // sweep faces a *larger* backlog, so it could never succeed again — with no symptom but a table
    // growing forever, since reads filter expired rows out anyway.
    const url = await createScratchDatabase("store_sweep_batches");
    const pool = createPostgresPool(url);
    openPools.push(pool);
    await applySkeinMigrations(pool);
    // One statement, so seeding past the batch size is cheap. 5001 forces a second (short) batch, which
    // is what proves the loop continues rather than stopping at the first full one.
    await pool.query(
      `INSERT INTO store_items (namespace, key, value, expires_at)
         SELECT ARRAY['ns'], 'k' || i, '{}'::jsonb, now() - interval '1 hour'
           FROM generate_series(1, 5001) AS i`,
    );

    const store = await PostgresSkeinStore.connect(url);

    try {
      expect(await store.store.sweepExpired()).toBe(5001);
      const { rows } = await pool.query<{ count: string }>("SELECT count(*) FROM store_items");
      expect(rows[0]?.count).toBe("0");
    } finally {
      await store.close();
    }
  });

  it("does not hand the migration connection back with the timeout lifted", async () => {
    // The exemption is a session-level `SET statement_timeout = 0`. Returning that client to the pool
    // would silently exempt whatever query reused it — invisible, and permanent for the process's life.
    // `poolMax: 1` forces the reuse, so this fails if the connection is recycled instead of destroyed.
    const url = await createScratchDatabase("migrate_timeout_not_leaked");
    const pool = createPostgresPool(url, { statementTimeoutMs: 250, poolMax: 1 });
    openPools.push(pool);

    await applySkeinMigrations(pool);

    await expect(pool.query("SELECT pg_sleep(5)")).rejects.toMatchObject({ code: "57014" });
  });

  it("exempts schema migrations from a configured statement timeout", async () => {
    // Schema DDL is legitimately slow — a concurrent index build takes minutes on a large table — and a
    // cancelled build leaves an *invalid* index that the retry's `IF NOT EXISTS` matches by name and
    // skips, recording the migration as applied while the index is permanently unused.
    const url = await createScratchDatabase("migrate_statement_timeout");
    const pool = createPostgresPool(url, { statementTimeoutMs: 50 });
    openPools.push(pool);

    // The timeout is in force for ordinary queries on this pool...
    await expect(pool.query("SELECT pg_sleep(1)")).rejects.toMatchObject({ code: "57014" });
    // ...but migrations, which include concurrent index builds, still complete.
    await expect(applySkeinMigrations(pool)).resolves.toContain("0005_performance_indexes");

    const { rows } = await pool.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
        WHERE NOT i.indisvalid`,
    );
    expect(rows.map((row) => row.relname)).toEqual([]);
  });
});
