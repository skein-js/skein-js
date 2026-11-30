// A running skein NestJS server backed by a zero-setup echo graph and in-memory drivers, so a test
// is one call away from exercising the real adapter over HTTP. Uses the injected-`deps` path (no
// langgraph.json on disk needed) — the same fixture shape as the Express/Fastify adapters'.

// NestJS's DI reads decorator metadata via reflect-metadata; load it before any Nest code runs.
import "reflect-metadata";

import type { AddressInfo } from "node:net";

import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  interrupt,
  MemorySaver,
  MessagesAnnotation,
  StateGraph,
  type CompiledGraph,
} from "@langchain/langgraph";
import {
  filterSkeinRoutes,
  skeinRoutes,
  type GraphResolver,
  type GraphSchemas,
  type ProtocolDeps,
} from "@skein-js/agent-protocol";
import type { AuthEngine } from "@skein-js/core";
import { cloneLangGraphCheckpoint, langGraphResolver, SkeinBaseStore } from "@skein-js/langgraph";
import type { CorsOptions } from "@skein-js/server-kit";
import {
  MemoryRunEventBus,
  MemoryRunQueue,
  MemorySkeinStore,
  MemoryThreadEventBus,
} from "@skein-js/storage-memory";

import { createNestServer, type SkeinNestServer } from "../create-nest-server.js";

/** A deterministic graph that echoes the last message back — no API key, no network. */
function buildEchoGraph(): CompiledGraph<string> {
  function echo(
    state: typeof MessagesAnnotation.State,
    config: RunnableConfig,
  ): { messages: BaseMessage[] } {
    const last = state.messages.at(-1);
    const text = typeof last?.content === "string" ? last.content : "";
    if (text === "headers")
      return {
        messages: [
          new AIMessage(
            JSON.stringify({
              tenant: config.configurable?.["x-tenant"],
              thread: config.configurable?.["thread_id"],
            }),
          ),
        ],
      };
    if (text === "mcp-question")
      return { messages: [new AIMessage(`approved: ${String(interrupt("approve?"))}`)] };
    return { messages: [new AIMessage(`echo: ${text}`)] };
  }

  return new StateGraph(MessagesAnnotation)
    .addNode("echo", echo)
    .addEdge("__start__", "echo")
    .addEdge("echo", "__end__")
    .compile() as unknown as CompiledGraph<string>;
}

/** A graph that always throws, for exercising the failure-reporting path. */
function buildExplodingGraph(): CompiledGraph<string> {
  return new StateGraph(MessagesAnnotation)
    .addNode("boom", () => {
      throw new Error("graph exploded");
    })
    .addEdge("__start__", "boom")
    .compile() as unknown as CompiledGraph<string>;
}

/** A `GraphResolver` exposing the `echo` graph plus a `boom` graph that always throws. */
export function createEchoResolver(): GraphResolver {
  const graphs: Record<string, CompiledGraph<string>> = {
    echo: buildEchoGraph(),
    boom: buildExplodingGraph(),
  };
  return {
    ids: Object.keys(graphs),
    load: async (graphId) => {
      const graph = graphs[graphId];
      if (!graph) throw new Error(`unknown graph "${graphId}"`);
      return graph;
    },
    schemas: async (graphId) => ({ [graphId]: { graph_id: graphId } }) as unknown as GraphSchemas,
  };
}

/** In-memory `ProtocolDeps` around the echo graph, optionally with an auth engine. */
export function createEchoDeps(auth?: AuthEngine): ProtocolDeps {
  return {
    store: new MemorySkeinStore(),
    graphs: langGraphResolver(createEchoResolver()),
    queue: new MemoryRunQueue(),
    bus: new MemoryRunEventBus(),
    threadBus: new MemoryThreadEventBus(),
    checkpointer: new MemorySaver(),
    // The LangGraph binding: wraps the resolver so the engine's command envelope becomes a `Command`
    // (HITL resume), bridges long-term memory in for `getStore()`, supplies the throwaway saver
    // `/invoke` needs, and clones checkpoints for thread copy/prune/rollback. Hand-assembled deps must
    // wire these — `buildRuntime` and `embedInMemoryGraphs` do it for you.
    storeBridge: (repo) => new SkeinBaseStore(repo),
    ephemeralCheckpointer: () => new MemorySaver(),
    cloneCheckpoint: cloneLangGraphCheckpoint,
    auth,
  };
}

export interface RunningServer {
  /** e.g. `http://127.0.0.1:54321` — point a client (or `fetch`) here. */
  baseUrl: string;
  server: SkeinNestServer;
  /** Stop the worker and close the HTTP server. */
  close: () => Promise<void>;
}

/** Boot the echo server on an ephemeral loopback port. `cors` is off unless explicitly enabled. */
export async function startEchoServer(
  options: {
    disable?: { docs?: boolean; meta?: boolean; runs?: boolean };
    cors?: boolean | CorsOptions;
    auth?: AuthEngine;
    deps?: ProtocolDeps;
    configuredHeaders?: boolean;
  } = {},
): Promise<RunningServer> {
  const server = await createNestServer({
    deps: {
      ...(options.deps ?? createEchoDeps(options.auth)),
      ...(options.configuredHeaders
        ? { configurableHeaders: { includes: ["x-*", "thread_id"] } }
        : {}),
    },
    cors: options.cors,
    routes: filterSkeinRoutes(skeinRoutes, options.disable ?? {}),
  });
  await server.listen(0, "127.0.0.1");
  const address = server.app.getHttpServer().address() as AddressInfo | null;

  if (address === null || typeof address === "string") {
    throw new Error("expected a bound TCP address");
  }

  return { baseUrl: `http://127.0.0.1:${address.port}`, server, close: () => server.close() };
}
