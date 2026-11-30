import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { createProtocolRuntime } from "@skein-js/agent-protocol";
import { embedPostgresGraphs } from "@skein-js/runtime";

const workload = Annotation.Root({ jobId: Annotation<string>(), durationMs: Annotation<number>() });

const graph = new StateGraph(workload)
  .addNode("work", async (state, config) => {
    const threadId = config.configurable?.["thread_id"] as string;
    process.send?.({ kind: "started", jobId: state.jobId, threadId, at: Date.now() });
    const frames = state.durationMs >= 250 ? 25 : 5;

    for (let index = 0; index < frames; index += 1) {
      config.writer?.({ sentAt: Date.now(), text: "x".repeat(512) });
      await new Promise((resolve) => setTimeout(resolve, state.durationMs / frames));
    }

    process.send?.({ kind: "finished", jobId: state.jobId, threadId, at: Date.now() });
    return {};
  })
  .addEdge(START, "work")
  .addEdge("work", END)
  .compile();

const embedded = await embedPostgresGraphs(
  { agent: graph },
  {
    postgresUri: process.env["DISPATCH_POSTGRES_URI"],
    redisUri: process.env["DISPATCH_REDIS_URI"],
    queue: process.env["DISPATCH_REDIS_URI"] ? "redis" : "postgres",
  },
);

const runtime = createProtocolRuntime(embedded.deps, {
  worker: { maxConcurrency: 4 },
  scheduler: { enabled: false },
});
await runtime.service.assistants.registerGraphAssistants();
let sampler: ReturnType<typeof setInterval> | undefined;

interface Command {
  id: number;
  operation: "thread" | "enqueue" | "start" | "stop" | "dispose" | "stream" | "metrics";
  threadId?: string;
  jobId?: string;
  runId?: string;
  durationMs?: number;
}

process.on("message", (command: Command) => {
  void (async () => {
    switch (command.operation) {
      case "thread":
        return (await runtime.service.threads.create()).thread_id;

      case "enqueue": {
        const run = await runtime.service.runs.createBackground(command.threadId!, {
          assistant_id: "agent",
          input: { jobId: command.jobId, durationMs: command.durationMs },
          multitask_strategy: "enqueue",
          stream_mode: ["custom"],
        });
        return { createdAt: Date.parse(run.created_at), runId: run.run_id };
      }

      case "metrics": {
        const { user, system } = process.cpuUsage();
        return { cpuMicros: user + system, rss: process.memoryUsage.rss() };
      }

      case "stream": {
        const latencies: number[] = [];

        for await (const frame of embedded.deps.bus.subscribe(command.runId!)) {
          if (frame.event === "custom")
            latencies.push(Date.now() - (frame.data as { sentAt: number }).sentAt);
        }

        return latencies;
      }

      case "start":
        runtime.worker.start();
        sampler = setInterval(() => {
          process.send?.({ kind: "slots", count: runtime.worker.inFlightRunCount });
        }, 10);
        return;
      case "stop":
        clearInterval(sampler);
        await runtime.worker.stop();
        return;
      case "dispose":
        clearInterval(sampler);
        await runtime.worker.stop();
        await embedded.dispose();
        return;
    }
  })().then(
    (result) => process.send?.({ kind: "reply", id: command.id, result }),
    (error: unknown) => process.send?.({ kind: "reply", id: command.id, error: String(error) }),
  );
});
process.send?.({ kind: "ready" });
