import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import type { Run, Thread } from "@skein-js/core";
import { createPostgresPool } from "@skein-js/storage-postgres";
import { startPostgres, type StartedResource } from "@skein-js/test-support";
import { afterAll, beforeAll, expect, it } from "vitest";

let postgres: StartedResource;
beforeAll(async () => {
  postgres = await startPostgres();
});

afterAll(async () => {
  await postgres?.stop();
});

function launch(name: "split-api" | "split-worker") {
  const env: NodeJS.ProcessEnv = { ...process.env, POSTGRES_URI: postgres.url };
  delete env["REDIS_URI"];
  return fork(fileURLToPath(new URL(`./__fixtures__/${name}.mjs`, import.meta.url)), {
    env,
    execArgv: [...process.execArgv, "--experimental-strip-types"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode) return;
  const exit = once(child, "exit");
  const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
  if (child.connected) child.send("stop");

  try {
    await exit;
  } finally {
    clearTimeout(kill);
  }
}

function api(port: number) {
  return (path: string, options: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      ...options,
      headers: { "x-user": "alice", "content-type": "application/json", ...options.headers },
      signal: options.signal ?? AbortSignal.timeout(5000),
    });
}

async function firstEvent(response: Response, expected: string) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`No ${expected} event: ${buffer}`);
      buffer += decoder.decode(chunk.value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop()!;

      for (const event of events) {
        if (event.includes(expected)) return event;
      }
    }
  } finally {
    await reader.cancel();
  }
}

it("admits on one API, streams on both replicas, and cancels execution on a separate worker", async () => {
  const first = launch("split-api");
  const second = launch("split-api");
  const worker = launch("split-worker");
  const signal = AbortSignal.timeout(20_000);

  try {
    const [firstMessage, secondMessage, workerMessage] = await Promise.all([
      once(first, "message", { signal }),
      once(second, "message", { signal }),
      once(worker, "message", { signal }),
    ]);

    const [firstPort] = firstMessage;
    const [secondPort] = secondMessage;
    const [ready] = workerMessage;
    expect(ready).toBe("ready");
    const submit = api(firstPort as number);
    const rejoin = api(secondPort as number);

    const thread = (await (
      await submit("/threads", { method: "POST", body: "{}" })
    ).json()) as Thread;

    const threadPath = `/threads/${thread.thread_id}`;

    const create = async (
      input: { value: string; delay: number },
      afterSeconds = 0,
      strategy = "reject",
    ) =>
      (await (
        await submit(`${threadPath}/runs`, {
          method: "POST",
          body: JSON.stringify({
            assistant_id: "split",
            input,
            after_seconds: afterSeconds,
            multitask_strategy: strategy,
          }),
        })
      ).json()) as Run;

    const created = await create({ value: "postgres-only", delay: 50 }, 1);
    expect(
      ((await (await rejoin(`${threadPath}/runs/${created.run_id}`)).json()) as Run).status,
    ).toBe("pending");
    const runPath = `${threadPath}/runs/${created.run_id}/stream`;
    const firstFrames = await (await submit(runPath)).text();
    expect(firstFrames).toContain(`"ownerPid":${worker.pid}`);
    const ids = [...firstFrames.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ids.length).toBeGreaterThan(1);
    const replayed = await (
      await rejoin(runPath, { headers: { "last-event-id": String(ids[0]) } })
    ).text();
    expect(replayed).toContain(`"ownerPid":${worker.pid}`);
    expect(replayed).not.toMatch(new RegExp(`^id: ${ids[0]}$`, "m"));

    const threadStream = `${threadPath}/stream?stream_mode=run_modes`;

    const frame = await firstEvent(
      await submit(threadStream, { headers: { "last-event-id": "0" } }),
      "metadata",
    );

    const cursor = /^id: (\d+)$/m.exec(frame)?.[1];
    expect(cursor).toBeDefined();
    expect(
      await firstEvent(
        await rejoin(threadStream, { headers: { "last-event-id": cursor! } }),
        "postgres-only",
      ),
    ).toContain("postgres-only");

    for (const mode of ["notified", "missed"]) {
      if (mode === "missed") {
        const armed = once(worker, "message", { signal });
        worker.send("drop-abort-notifications");
        expect((await armed)[0]).toBe("dropping-abort-notifications");
      }

      const active = await create({ value: mode, delay: 30_000 });
      const activePath = `${threadPath}/runs/${active.run_id}`;
      await expect
        .poll(async () => ((await (await submit(activePath)).json()) as Run).status)
        .toBe("running");
      const cancelled = await rejoin(`${activePath}/cancel?wait=true`, { method: "POST" });
      expect(cancelled.ok).toBe(true);
      expect(((await (await submit(activePath)).json()) as Run).status).toBe("cancelled");
      const next = await create({ value: `after-${mode}`, delay: 50 });
      expect(await (await submit(`${threadPath}/runs/${next.run_id}/stream`)).text()).toContain(
        `after-${mode}`,
      );
    }

    for (const strategy of ["interrupt", "rollback"]) {
      const displaced = await create({ value: `before-${strategy}`, delay: 30_000 });
      const displacedPath = `${threadPath}/runs/${displaced.run_id}`;
      await expect
        .poll(async () => ((await (await rejoin(displacedPath)).json()) as Run).status)
        .toBe("running");
      const replacement = await create({ value: `after-${strategy}`, delay: 50 }, 0, strategy);
      const output = await (await rejoin(`${threadPath}/runs/${replacement.run_id}/stream`)).text();
      expect(output).toContain(`after-${strategy}`);
      const old = await rejoin(displacedPath);
      if (strategy === "interrupt") expect(((await old.json()) as Run).status).toBe("interrupted");
      else expect(old.status).toBe(404);
    }
  } finally {
    await Promise.all([first, second, worker].map(stop));
  }
}, 45_000);

it("takes over a webhook after its worker exits mid-request", async () => {
  const apiOwner = launch("split-api");
  const original = launch("split-worker");
  const database = createPostgresPool(postgres.url);
  const deliveryIds: string[] = [];
  let replacement: ChildProcess | undefined;

  const receiver = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      deliveryIds.push(String(request.headers["x-skein-delivery-id"]));
      if (deliveryIds.length > 1) response.writeHead(200).end();
    });
  });
  receiver.listen(0, "127.0.0.1");
  const signal = AbortSignal.timeout(20_000);

  try {
    const [apiMessage] = await Promise.all([
      once(apiOwner, "message", { signal }),
      once(original, "message", { signal }),
      once(receiver, "listening", { signal }),
    ]);

    const submit = api(apiMessage[0] as number);
    const address = receiver.address();
    if (typeof address !== "object" || !address)
      throw new Error("Receiver did not bind a TCP port");
    const response = await submit("/runs", {
      method: "POST",
      body: JSON.stringify({
        assistant_id: "split",
        input: { value: "webhook-takeover", delay: 50 },
        webhook: `http://127.0.0.1:${address.port}/hook`,
      }),
    });
    expect(response.ok).toBe(true);
    const run = (await response.json()) as Run;
    await expect.poll(() => deliveryIds.length, { timeout: 5000 }).toBe(1);
    const exited = once(original, "exit");
    original.kill("SIGKILL");
    await exited;
    // Make the abandoned lease due without waiting through the production HTTP timeout.
    const abandoned = await database.query(
      "UPDATE deliveries SET next_attempt_at=clock_timestamp() WHERE run_id=$1 AND status='delivering'",
      [run.run_id],
    );
    expect(abandoned.rowCount).toBe(1);
    replacement = launch("split-worker");
    await once(replacement, "message", { signal });
    await expect
      .poll(
        async () => {
          const result = await database.query<{ status: string }>(
            "SELECT status FROM deliveries WHERE run_id=$1",
            [run.run_id],
          );
          return result.rows[0]?.status;
        },
        { timeout: 8000 },
      )
      .toBe("delivered");
    expect(deliveryIds).toHaveLength(2);
    expect(deliveryIds[0]).toMatch(/^[a-f0-9-]+$/);
    expect(deliveryIds[1]).toBe(deliveryIds[0]);
  } finally {
    const receiverClosed = once(receiver, "close");
    receiver.close();
    receiver.closeAllConnections();
    await Promise.all([
      stop(apiOwner),
      stop(original),
      ...(replacement ? [stop(replacement)] : []),
      database.end(),
      receiverClosed,
    ]);
  }
}, 30_000);
