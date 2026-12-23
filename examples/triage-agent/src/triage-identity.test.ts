import { Command, InMemoryStore, MemorySaver } from "@langchain/langgraph";
import { afterEach, expect, it, vi } from "vitest";

import { graph as sweep } from "./sweep-graph.js";
import { graph } from "./triage-graph.js";
import type { TriageItem } from "./triage-sources.js";

const dispatch = vi.hoisted(() =>
  vi.fn<(threadId: string, item: TriageItem, key: string) => void>(),
);

vi.mock("@langchain/langgraph-sdk", () => ({
  Client: class {
    constructor(private options: { defaultHeaders: Record<string, string> }) {}
    assistants = { get: async () => ({}) };
    threads = { create: async ({ threadId }: { threadId: string }) => ({ thread_id: threadId }) };
    runs = {
      create: async (
        threadId: string,
        _assistant: string,
        { input }: { input: { item: TriageItem } },
      ) => {
        dispatch(threadId, input.item, this.options.defaultHeaders["Idempotency-Key"] ?? "");
        return { run_id: threadId };
      },
    };
  },
}));

vi.mock("./classifier.js", () => ({
  classify: async () => ({
    verdict: { category: "bug", severity: "high", reply: "Draft", reasoning: "Needs review" },
    decidedBy: "test",
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  dispatch.mockClear();
});

function createQueue() {
  vi.stubEnv("GOOGLE_API_KEY", "test-key");
  vi.stubEnv("TRIAGE_SOURCE", "github");
  const store = new InMemoryStore();
  const triage = graph.builder.compile({ checkpointer: new MemorySaver(), store });
  const config = (threadId: string) => ({ configurable: { thread_id: threadId } });

  async function collect(repo: string, ...numbers: number[]) {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        numbers.map((number) => ({
          number,
          title: "Same title",
          html_url: `https://github.com/${repo}/issues/${number}`,
        })),
      ),
    );
    const result = await sweep.invoke({ repo }, { store });
    expect(result.failed).toEqual([]);
    return result;
  }

  async function review(index: number) {
    const call = dispatch.mock.calls[index];
    if (!call) throw new Error(`Missing dispatch ${index}`);
    const [threadId, item, key] = call;
    const paused = await triage.invoke({ item }, config(threadId));
    expect(paused).toHaveProperty("__interrupt__.length", 1);
    return {
      key,
      threadId,
      edit: (resume: string) => triage.invoke(new Command({ resume }), config(threadId)),
    };
  }

  return {
    collect,
    review,
    decision: async (key: string) => (await store.get(["triage", "decisions"], key))?.value,
  };
}

it("keeps same-title edits on their own issues when reviewed in reverse order", async () => {
  const queue = createQueue();
  await queue.collect("org/a", 42, 43);
  const first = await queue.review(0);
  const second = await queue.review(1);
  await second.edit("Second edit");
  expect(await queue.decision("github:org/a:42")).toBeUndefined();
  await first.edit("First edit");
  expect(await queue.decision("github:org/a:42")).toMatchObject({
    reply: "First edit",
    url: "https://github.com/org/a/issues/42",
  });
  expect(await queue.decision("github:org/a:43")).toMatchObject({
    reply: "Second edit",
    url: "https://github.com/org/a/issues/43",
  });
});

it("dispatches and records the same number independently across repositories", async () => {
  const queue = createQueue();
  await queue.collect("org/a", 42);
  const first = await queue.review(0);
  await first.edit("A");
  await queue.collect("org/b", 42);
  const second = await queue.review(1);
  expect(second.threadId).not.toBe(first.threadId);
  expect(second.key).not.toBe(first.key);
  await second.edit("B");
  expect(await queue.decision(first.key)).toMatchObject({ reply: "A" });
  expect(await queue.decision(second.key)).toMatchObject({ reply: "B" });
  expect((await queue.collect("Org/A", 42)).skipped).toHaveLength(1);
  expect(dispatch).toHaveBeenCalledTimes(2);
});
