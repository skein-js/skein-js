import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { startPostgres, type StartedResource } from "@skein-js/test-support";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

import { PostgresSkeinStore } from "./postgres-skein-store.js";

let postgres: StartedResource;
let admin: Pool;
let primary: Awaited<ReturnType<typeof PostgresSkeinStore.connectRuntime>>;
let replica: typeof primary;

beforeAll(async () => {
  postgres = await startPostgres();
  admin = new Pool({ connectionString: postgres.url });
  primary = await PostgresSkeinStore.connectRuntime(postgres.url);
  replica = await PostgresSkeinStore.connectRuntime(postgres.url);
  await Promise.all([primary.store.migrate(), replica.store.migrate()]);
});

afterAll(async () => {
  await Promise.allSettled([admin?.end(), primary?.dispose(), replica?.dispose()]);
  await postgres?.stop();
});

function queued(threadId: string, due = 0) {
  return {
    thread_id: threadId,
    assistant_id: "agent",
    kwargs: { queue_not_before: new Date(Date.now() + due).toISOString() },
  };
}

it("rolls back run creation if the job cannot be inserted and excludes inline work", async () => {
  const thread = await primary.store.threads.create();
  await expect(
    primary.store.runs.create({
      ...queued(thread.thread_id),
      kwargs: { queue_not_before: "not a date" },
    }),
  ).rejects.toThrow();
  expect(await primary.store.runs.listByThread(thread.thread_id)).toEqual([]);
  const inline = await primary.store.runs.create({
    thread_id: thread.thread_id,
    assistant_id: "agent",
  });
  expect(
    (await admin.query("SELECT 1 FROM postgres_run_jobs WHERE run_id=$1", [inline.run_id]))
      .rowCount,
  ).toBe(0);
});

it("claims eligible thread heads atomically and keeps a retry ahead of its followers", async () => {
  const hot = await primary.store.threads.create();
  const cold = await primary.store.threads.create();
  const delayed = await primary.store.runs.create(queued(hot.thread_id, 60_000));
  const head = await primary.store.runs.create(queued(hot.thread_id));
  const tail = await primary.store.runs.create(queued(hot.thread_id));
  const other = await primary.store.runs.create(queued(cold.thread_id));
  const attempts: string[] = [];

  const process = async ({ run_id }: { run_id: string }) => {
    attempts.push(run_id);
    if (run_id === head.run_id && attempts.filter((id) => id === run_id).length === 1)
      throw new Error("retry this claim");
    await primary.store.runs.setStatus(run_id, "success");
    return true;
  };

  const consumers = [primary, replica].map(({ queue }) =>
    queue.consumePartitioned!(process, { concurrency: 2 }),
  );

  try {
    await expect.poll(() => attempts.length, { timeout: 6000 }).toBe(4);
    expect(attempts.filter((id) => id !== other.run_id)).toEqual([
      head.run_id,
      head.run_id,
      tail.run_id,
    ]);
    expect(attempts.indexOf(other.run_id)).toBeLessThan(attempts.lastIndexOf(head.run_id));
    expect(attempts).not.toContain(delayed.run_id);
  } finally {
    await Promise.all(consumers.map((consumer) => consumer.close()));
  }
});

it("drains concurrent admissions exactly once in each thread's committed order", async () => {
  const threadIds = await Promise.all(
    Array.from({ length: 16 }, async () => (await primary.store.threads.create()).thread_id),
  );

  await Promise.all(
    threadIds.flatMap((threadId) =>
      Array.from({ length: 8 }, (_, index) =>
        (index % 2 === 0 ? primary : replica).store.runs.create(queued(threadId)),
      ),
    ),
  );

  const admissionOrder = await admin.query<{ thread_id: string; run_id: string }>(
    "SELECT thread_id, run_id FROM postgres_run_jobs WHERE thread_id=ANY($1) ORDER BY sequence",
    [threadIds],
  );

  const attempts = new Map(threadIds.map((threadId) => [threadId, [] as string[]]));
  const activeThreads = new Set<string>();
  const overlap: string[] = [];

  const consumers = [primary, replica, primary, replica].map(({ queue, store }) =>
    queue.consumePartitioned!(
      async ({ thread_id, run_id }) => {
        attempts.get(thread_id)?.push(run_id);
        if (activeThreads.has(thread_id)) overlap.push(thread_id);
        activeThreads.add(thread_id);

        try {
          await delay(8);
          await store.runs.setStatus(run_id, "success");
          return true;
        } finally {
          activeThreads.delete(thread_id);
        }
      },
      { concurrency: 4 },
    ),
  );

  try {
    expect(admissionOrder.rows).toHaveLength(128);
    await expect
      .poll(
        async () =>
          (
            await admin.query("SELECT 1 FROM postgres_run_jobs WHERE thread_id=ANY($1)", [
              threadIds,
            ])
          ).rowCount,
        { timeout: 15_000 },
      )
      .toBe(0);
    expect(overlap).toEqual([]);

    for (const [threadId, order] of attempts) {
      expect(order).toEqual(
        admissionOrder.rows.filter((row) => row.thread_id === threadId).map((row) => row.run_id),
      );
    }
  } finally {
    await Promise.all(consumers.map((consumer) => consumer.close()));
  }
});

it("settles a job after three failed claims and releases its thread", async () => {
  const { thread_id } = await primary.store.threads.create();
  const failing = await primary.store.runs.create(queued(thread_id));
  const following = await replica.store.runs.create(queued(thread_id));
  const failures: number[] = [];

  const consumer = primary.queue.consumePartitioned!(async ({ run_id }) => {
    if (run_id === failing.run_id) {
      failures.push(performance.now());
      throw new Error("permanent job failure");
    }

    await primary.store.runs.setStatus(run_id, "success");
    return true;
  });

  try {
    await expect
      .poll(async () => (await replica.store.runs.get(following.run_id))?.status, { timeout: 8000 })
      .toBe("success");
    expect(failures).toHaveLength(3);
    expect(failures[1]! - failures[0]!).toBeGreaterThanOrEqual(900);
    expect(failures[2]! - failures[1]!).toBeGreaterThanOrEqual(1900);
    expect(await replica.store.runs.get(failing.run_id)).toMatchObject({
      status: "error",
      error: { message: "permanent job failure" },
    });
  } finally {
    await consumer.close();
  }
});

it("renews an active lease and ignores an acknowledgement from an expired owner", async () => {
  const { thread_id } = await primary.store.threads.create();
  const { run_id } = await primary.store.runs.create(queued(thread_id));

  const readLease = async () =>
    (
      await admin.query<{ lease_token: string | null; lease_until: Date | null }>(
        "SELECT lease_token, lease_until FROM postgres_run_jobs WHERE run_id=$1",
        [run_id],
      )
    ).rows[0];

  let releaseOriginal = () => {};

  const originalBlocked = new Promise<void>((resolve) => {
    releaseOriginal = resolve;
  });

  let releaseReplacement = () => {};

  const replacementBlocked = new Promise<void>((resolve) => {
    releaseReplacement = resolve;
  });

  const original = primary.queue.consumePartitioned!(async () => {
    await originalBlocked;
    return true;
  });

  let replacement: ReturnType<typeof replica.queue.consume> | undefined;

  try {
    await expect.poll(async () => (await readLease())?.lease_token).toBeTruthy();
    const initial = (await readLease())!;
    await expect
      .poll(async () => (await readLease())?.lease_until?.getTime() ?? 0, {
        timeout: 15_000,
        interval: 250,
      })
      .toBeGreaterThan(initial.lease_until!.getTime());
    expect((await readLease())?.lease_token).toBe(initial.lease_token);

    await admin.query("UPDATE postgres_run_jobs SET lease_until=now() WHERE run_id=$1", [run_id]);
    replacement = replica.queue.consumePartitioned!(async () => {
      await replacementBlocked;
      await replica.store.runs.setStatus(run_id, "success");
      return true;
    });
    await expect.poll(async () => (await readLease())?.lease_token).not.toBe(initial.lease_token);
    const recovered = (await readLease())!;
    expect(recovered.lease_token).toBeTruthy();

    releaseOriginal();
    await original.close();
    expect(await readLease()).toEqual(recovered);
    expect((await replica.store.runs.get(run_id))?.status).toBe("pending");

    releaseReplacement();
    await expect.poll(readLease).toBeUndefined();
    expect((await primary.store.runs.get(run_id))?.status).toBe("success");
  } finally {
    releaseOriginal();
    releaseReplacement();
    await Promise.all([original.close(), replacement?.close()]);
  }
});

it("retains run frames across a replica handoff and rejects an expired thread cursor", async () => {
  const id = randomUUID();
  await primary.bus.publish(id, { seq: 1, event: "values", data: "committed" });
  expect(await replica.bus.latestSequence!(id)).toBe(1);
  await replica.bus.publish(id, { seq: 2, event: "values", data: "recovered" });
  await replica.bus.close(id);
  const received = [];
  for await (const frame of primary.bus.subscribe(id, 1)) received.push(frame);
  expect(received).toEqual([{ seq: 2, event: "values", data: "recovered" }]);

  const thread = await primary.store.threads.create();
  const entry = { kind: "state", operation: "created", thread } as const;
  expect((await primary.threadBus.publish(thread.thread_id, entry))?.seq).toBe(1);
  const live = replica.threadBus.subscribe(thread.thread_id, 0)[Symbol.asyncIterator]();
  expect((await live.next()).value?.seq).toBe(1);
  await live.return?.();
  await admin.query("UPDATE postgres_stream_entries SET expires_at=now() WHERE resource_id=$1", [
    thread.thread_id,
  ]);
  await expect(
    replica.threadBus.subscribe(thread.thread_id, 0)[Symbol.asyncIterator]().next(),
  ).rejects.toMatchObject({ code: "thread_cursor_expired" });
  await primary.threadBus.deleteThread(thread.thread_id);
  expect(await replica.threadBus.publish(thread.thread_id, entry, 0)).toBeUndefined();
});

it("replays after a listener disconnect and closes an already-open deleted thread", async () => {
  const id = randomUUID();
  await primary.bus.publish(id, { seq: 1, event: "values", data: 1 });
  const stream = replica.bus.subscribe(id, 0)[Symbol.asyncIterator]();
  expect((await stream.next()).value?.seq).toBe(1);
  await expect
    .poll(
      async () =>
        (
          await admin.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND query=$1",
            ["LISTEN skein_postgres_runtime"],
          )
        ).rowCount,
    )
    .toBeGreaterThan(0);
  await admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND query=$1",
    ["LISTEN skein_postgres_runtime"],
  );
  await primary.bus.publish(id, { seq: 2, event: "values", data: 2 });
  expect((await stream.next()).value?.seq).toBe(2);
  await primary.bus.close(id);
  expect((await stream.next()).done).toBe(true);

  const thread = await primary.store.threads.create();
  await primary.threadBus.publish(thread.thread_id, {
    kind: "state",
    operation: "created",
    thread,
  });
  const open = replica.threadBus.subscribe(thread.thread_id)[Symbol.asyncIterator]();
  expect((await open.next()).done).toBe(false);
  const pending = open.next();
  await primary.threadBus.deleteThread(thread.thread_id);
  expect((await pending).done).toBe(true);
});

it("keeps native dispatch ownership distinct across a database upgrade", async () => {
  const legacy = await PostgresSkeinStore.connect(postgres.url);

  const key = () => ({
    key: randomUUID(),
    scope: "runtime-probe",
    fingerprint: "dispatch",
    now: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });

  try {
    const thread = await legacy.threads.create();

    const old = await legacy.admission.admitRun({
      ...key(),
      run: queued(thread.thread_id, 60000),
      guard: { requireNoActiveRun: false },
    });

    const current = await primary.store.admission.admitRun({
      ...key(),
      run: queued(thread.thread_id, 60000),
      guard: { requireNoActiveRun: false },
    });

    const query = {
      now: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 30000).toISOString(),
    };
    expect(
      (await primary.store.admission.claimDispatches(query)).map((claim) => claim.runId),
    ).toEqual([current.runId]);
    expect((await legacy.admission.claimDispatches(query)).map((claim) => claim.runId)).toEqual([
      old.runId,
    ]);
    expect(
      (
        await admin.query("SELECT run_id FROM postgres_run_jobs WHERE thread_id=$1", [
          thread.thread_id,
        ])
      ).rows,
    ).toEqual([{ run_id: current.runId }]);
  } finally {
    await legacy.close();
  }
});
