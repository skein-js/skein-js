import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { createProtocolRuntime } from "@skein-js/agent-protocol";
import { startPostgres, startRedis, type StartedResource } from "@skein-js/test-support";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildRecoveryGraph } from "./__fixtures__/recovery-graph.js";
import { embedPostgresGraphs, type EmbeddedPostgresRuntime } from "./embed-postgres-graphs.js";

describe.each(["postgres", "redis"] as const)("%s checkpoint recovery", (queue) => {
  let postgres: StartedResource;
  let redis: StartedResource | undefined;
  beforeEach(async () => {
    postgres = await startPostgres();
    redis = queue === "redis" ? await startRedis() : undefined;
  }, 120_000);
  afterEach(async () => {
    await Promise.allSettled([postgres?.stop(), redis?.stop()]);
  });

  it("continues a killed worker from its committed checkpoint without replaying input", async () => {
    const graph = buildRecoveryGraph(() => embedded.deps);

    const embedded: EmbeddedPostgresRuntime = await embedPostgresGraphs(
      { recovery: graph },
      { postgresUri: postgres.url, redisUri: redis?.url, queue },
    );

    const runtime = createProtocolRuntime(embedded.deps, { scheduler: { enabled: false } });
    await runtime.service.assistants.registerGraphAssistants();
    const thread = await runtime.service.threads.create();

    const run = await runtime.service.runs.createBackground(thread.thread_id, {
      assistant_id: "recovery",
      input: { total: 1 },
      durability: "sync",
    });

    const env: NodeJS.ProcessEnv = { ...process.env, POSTGRES_URI: postgres.url };
    if (redis) env["REDIS_URI"] = redis.url;
    else delete env["REDIS_URI"];
    const child = fork(
      fileURLToPath(new URL("./__fixtures__/recovery-worker.mjs", import.meta.url)),
      {
        // Node 22.14 requires an opt-in for the worker's TypeScript graph fixture.
        execArgv: [...process.execArgv, "--experimental-strip-types"],
        env,
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );

    const frames = (async () => {
      const received = [];
      for await (const frame of embedded.deps.bus.subscribe(run.run_id)) received.push(frame);
      return received;
    })();

    try {
      expect((await once(child, "message", { signal: AbortSignal.timeout(20_000) }))[0]).toBe(
        "checkpointed",
      );
      expect((await embedded.deps.store.runs.getKwargs(run.run_id))?.durability).toBe("sync");
      // The child signal identifies the second node, not visibility of the committed checkpoint
      // to another connection. Establish that durable boundary before killing the process.
      await expect
        .poll(async () => (await runtime.service.threads.getState(thread.thread_id)).values)
        .toEqual({ total: 11, steps: ["first"] });
      let committedFrame: number | undefined;

      if (queue === "postgres") {
        // Model a crash after the run frame commits but before its thread event does.
        committedFrame = (await embedded.deps.threadBus!.latestSequence(thread.thread_id)) + 1;
        await embedded.deps.bus.publish(run.run_id, {
          seq: committedFrame,
          event: "custom",
          data: "committed just before worker loss",
        });
      }

      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
      const checkpoint = await embedded.deps.checkpointer.getTuple({
        configurable: { thread_id: thread.thread_id },
      });
      expect(checkpoint).toBeDefined();
      expect(checkpoint?.metadata).toMatchObject({ run_id: run.run_id });
      expect((await embedded.deps.store.runs.get(run.run_id))?.status).toBe("running");
      runtime.worker.start();
      await expect
        .poll(async () => (await embedded.deps.store.runs.get(run.run_id))?.status, {
          timeout: 95_000,
          interval: 250,
        })
        .toBe("success");
      const state = await runtime.service.threads.getState(thread.thread_id);
      expect(state.values).toEqual({ total: 111, steps: ["first", "second"] });
      expect(
        (await embedded.deps.store.store.get(["recovery-effects"], thread.thread_id))?.value,
      ).toEqual({ count: 1 });
      expect((await embedded.deps.store.runs.getKwargs(run.run_id))?.base_checkpoint_id).toBeNull();
      const received = await frames;
      const sequences = received.map((frame) => frame.seq);
      expect(sequences).toEqual([...new Set(sequences)].sort((left, right) => left - right));
      expect(received.at(-1)?.data).toEqual({ total: 111, steps: ["first", "second"] });

      if (committedFrame !== undefined) {
        const replay = [];
        for await (const frame of embedded.deps.bus.subscribe(run.run_id, committedFrame))
          replay.push(frame);
        expect(replay[0]?.seq).toBe(committedFrame + 1);
        expect(replay.at(-1)?.data).toEqual({ total: 111, steps: ["first", "second"] });
      }

      if (queue === "redis") {
        // A settled run redelivered again is a no-op, including its external effect.
        const readRun = vi.spyOn(embedded.deps.store.runs, "get");
        // Resource settlement precedes BullMQ's acknowledgment. An enqueue while the old job is
        // active is correctly deduplicated; repeat the stable ID until a new delivery is observed.
        await expect
          .poll(
            async () => {
              await embedded.deps.queue.enqueue({
                run_id: run.run_id,
                thread_id: thread.thread_id,
              });
              return readRun.mock.calls.some(([id]) => id === run.run_id);
            },
            { timeout: 10_000 },
          )
          .toBe(true);
        await runtime.worker.stop();
        readRun.mockRestore();
      } else {
        await embedded.deps.queue.enqueue({ run_id: run.run_id, thread_id: thread.thread_id });
        expect(await embedded.deps.bus.latestSequence?.(run.run_id)).toBe(sequences.at(-1));
      }

      expect(
        (await embedded.deps.store.store.get(["recovery-effects"], thread.thread_id))?.value,
      ).toEqual({ count: 1 });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill("SIGKILL");
        await exit;
      }

      await runtime.worker.stop();
      await embedded.deps.bus.close(run.run_id);
      await frames;
      await embedded.dispose();
    }
  }, 120_000);
});
