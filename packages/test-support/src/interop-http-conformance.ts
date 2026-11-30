import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkeinHttpError, type AuthEngine } from "@skein-js/core";
import { expect, it } from "vitest";

/** Wire checks shared by each transport; official client semantics also run in the packed consumer. */
export function runInteropHttpConformance(
  name: string,
  start: (options?: {
    auth?: AuthEngine;
    configuredHeaders?: boolean;
    disable?: { docs?: boolean; meta?: boolean; runs?: boolean };
  }) => Promise<{ baseUrl: string; close(): Promise<void> }>,
): void {
  it(`${name} forwards selected headers while preserving explicit configuration and server-owned thread identity`, async () => {
    const server = await start({ configuredHeaders: true });

    try {
      const thread = (await (
        await fetch(server.baseUrl + "/threads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).json()) as { thread_id: string };

      const response = await fetch(`${server.baseUrl}/threads/${thread.thread_id}/runs/wait`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant": "header", thread_id: "spoof" },
        body: JSON.stringify({
          assistant_id: "echo",
          input: { messages: [{ role: "user", content: "headers" }] },
          config: { configurable: { "x-tenant": "body" } },
        }),
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as { messages: { content: string }[] };
      expect(JSON.parse(result.messages.at(-1)!.content)).toEqual({
        tenant: "body",
        thread: thread.thread_id,
      });
    } finally {
      await server.close();
    }
  });
  it(`${name} serves official modern MCP discovery, calls and human-input rounds`, async () => {
    const server = await start();

    const client = new Client(
      { name: "modern-adapter-proof", version: "1" },
      {
        versionNegotiation: { mode: { pin: "2026-07-28" } },
        capabilities: { elicitation: { form: {} } },
      },
    );

    let questions = 0;
    client.setRequestHandler("elicitation/create", () => {
      questions++;
      return { action: "accept", content: { response: "yes" } };
    });

    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.baseUrl + "/mcp")));
      expect((await client.listTools()).tools.some((tool) => tool.name === "echo")).toBe(true);
      expect(
        (
          await client.callTool({
            name: "echo",
            arguments: { messages: [{ role: "user", content: "ordinary" }] },
          })
        ).isError,
      ).toBe(false);
      const result = await client.callTool({
        name: "echo",
        arguments: { messages: [{ role: "user", content: "mcp-question" }] },
      });
      expect(result).toMatchObject({
        isError: false,
        structuredContent: {
          messages: expect.arrayContaining([expect.objectContaining({ content: "approved: yes" })]),
        },
      });
      expect(questions).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it(`${name} restores run frames after a supplied cursor and reports expired thread cursors`, async () => {
    const server = await start();
    const signal = AbortSignal.timeout(5000);
    const post = { method: "POST", headers: { "content-type": "application/json" }, signal };

    try {
      const created = await fetch(server.baseUrl + "/threads", { ...post, body: "{}" });
      const { thread_id } = (await created.json()) as { thread_id: string };
      const thread = server.baseUrl + `/threads/${thread_id}`;

      const streamed = await fetch(thread + "/runs/stream", {
        ...post,
        body: JSON.stringify({
          assistant_id: "echo",
          input: { messages: [{ role: "user", content: "cursor" }] },
          stream_mode: ["values"],
        }),
      });
      expect(streamed.ok).toBe(true);
      const location = streamed.headers.get("content-location")!;
      const first = await streamed.text();
      const frameIds = [...first.matchAll(/^id: (\d+)$/gm)].map((match) => match[1]);
      const cursor = frameIds[0];
      expect(frameIds.length).toBeGreaterThan(1);
      const joined = await fetch(
        new URL(location.endsWith("/stream") ? location : location + "/stream", server.baseUrl),
        {
          signal,
          headers: { "last-event-id": cursor! },
        },
      );
      expect(joined.ok).toBe(true);
      const replay = await joined.text();
      expect(replay).toContain(`id: ${frameIds.at(-1)}\n`);
      expect(replay).toContain('event: end\ndata: {"status":"success"}');
      expect(replay).not.toMatch(new RegExp(`^id: ${cursor}$`, "m"));

      const expired = await fetch(thread + "/stream/events", {
        ...post,
        body: JSON.stringify({ channels: ["values"], since: 900000 }),
      });
      expect(await expired.text()).toContain("thread_cursor_expired");
    } finally {
      await server.close();
    }
  });

  for (const disabled of [
    {},
    { docs: true },
    { meta: true },
    { docs: true, meta: true },
  ] as const) {
    it(`${name} serves only enabled diagnostics (${JSON.stringify(disabled)})`, async () => {
      // Embedded adapters may leave the health endpoint to their host. Flags must not change it.
      const baseline = await start();
      let healthStatus: number;

      try {
        healthStatus = (await fetch(baseline.baseUrl + "/ok")).status;
      } finally {
        await baseline.close();
      }

      const server = await start({ disable: disabled });

      try {
        const hidden = Boolean("docs" in disabled || "meta" in disabled);
        expect((await fetch(server.baseUrl + "/docs")).status).toBe(hidden ? 404 : 200);
        expect((await fetch(server.baseUrl + "/openapi.json")).status).toBe(hidden ? 404 : 200);
        expect((await fetch(server.baseUrl + "/info")).status).toBe("meta" in disabled ? 404 : 200);
        expect((await fetch(server.baseUrl + "/metrics")).status).toBe(
          "meta" in disabled ? 404 : 501,
        );
        expect((await fetch(server.baseUrl + "/ok")).status).toBe(healthStatus);
      } finally {
        await server.close();
      }
    });
  }

  it(`${name} searches completed runs through the shared HTTP contract`, async () => {
    const server = await start();

    const post = (path: string, body: unknown) =>
      fetch(server.baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    try {
      const thread = (await (await post("/threads", {})).json()) as { thread_id: string };
      expect(
        (
          await post("/threads/" + thread.thread_id + "/runs/wait", {
            assistant_id: "echo",
            input: { messages: [{ role: "user", content: "search" }] },
          })
        ).status,
      ).toBe(200);
      const response = await post("/runs/search", {
        status: "success",
        assistant_id: "echo",
        thread_id: thread.thread_id,
        limit: 1,
      });
      expect(response.status).toBe(200);
      const runs = (await response.json()) as Record<string, unknown>[];
      expect(runs).toMatchObject([
        { thread_id: thread.thread_id, assistant_id: "echo", status: "success" },
      ]);
      expect(runs[0]).not.toHaveProperty("kwargs");
      expect(runs[0]).not.toHaveProperty("result");
      const spec = (await (await fetch(server.baseUrl + "/openapi.json")).json()) as {
        paths: Record<string, unknown>;
      };
      expect(spec.paths["/runs/search"]).toMatchObject({
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  properties: expect.objectContaining({ updated_after: expect.anything() }),
                },
              },
            },
          },
        },
      });
      expect((await post("/runs/search", { status: "failed" })).status).toBe(400);
      for (const field of ["created_after", "created_before", "updated_after", "updated_before"])
        expect((await post("/runs/search", { [field]: "2026-11-01T00:00:00+24:00" })).status).toBe(
          400,
        );
    } finally {
      await server.close();
    }

    const disabled = await start({ disable: { runs: true } });

    try {
      expect(
        (
          await fetch(disabled.baseUrl + "/runs/search", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(404);
      const spec = (await (await fetch(disabled.baseUrl + "/openapi.json")).json()) as {
        paths: Record<string, unknown>;
      };
      expect(spec.paths).not.toHaveProperty("/runs/search");
    } finally {
      await disabled.close();
    }
  });

  it(`${name} authenticates discovery and interop routes before dispatch`, async () => {
    const auth: AuthEngine = {
      enabled: true,
      studioAuthDisabled: true,
      authenticate: async () => {
        throw SkeinHttpError.unauthorized("A token is required.");
      },
      authorize: async (input) => ({ value: input.value }),
      matchesFilters: () => true,
    };

    const server = await start({ auth });

    try {
      for (const route of ["/openapi.json", "/docs", "/metrics"])
        expect((await fetch(server.baseUrl + route)).status).toBe(401);
      for (const route of ["/mcp", "/a2a/echo"])
        expect(
          (
            await fetch(server.baseUrl + route, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
            })
          ).status,
        ).toBe(401);
    } finally {
      await server.close();
    }
  });
  it(`${name} serves discovery, MCP tools, and A2A tasks over HTTP`, async () => {
    const server = await start();

    const post = (path: string, body: unknown) =>
      fetch(server.baseUrl + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      });

    try {
      const spec = await (await fetch(`${server.baseUrl}/openapi.json`)).json();
      expect(spec).toMatchObject({
        paths: { "/mcp": expect.any(Object), "/a2a/{assistant_id}": expect.any(Object) },
      });
      const initialized = await post("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "adapter-proof", version: "1.0.0" },
        },
      });
      expect(initialized.status).toBe(200);
      expect(await initialized.json()).toMatchObject({
        id: 1,
        result: { capabilities: { tools: expect.any(Object) } },
      });
      expect(
        await (
          await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
        ).json(),
      ).toMatchObject({
        result: { tools: expect.arrayContaining([expect.objectContaining({ name: "echo" })]) },
      });
      expect(
        await (
          await post("/mcp", {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "echo", arguments: { messages: [{ role: "user", content: "MCP" }] } },
          })
        ).json(),
      ).toMatchObject({ result: { isError: false } });
      const card = await (
        await fetch(`${server.baseUrl}/.well-known/agent-card.json?assistant_id=echo`)
      ).json();
      expect(card).toMatchObject({ capabilities: { streaming: true } });
      const params = {
        message: { messageId: "adapter", role: "ROLE_USER", parts: [{ text: "A2A" }] },
      };
      expect(
        await (
          await post("/a2a/echo", { jsonrpc: "2.0", id: 4, method: "SendMessage", params })
        ).json(),
      ).toMatchObject({ result: { task: { status: { state: "TASK_STATE_COMPLETED" } } } });
      const streamed = await post("/a2a/echo", {
        jsonrpc: "2.0",
        id: 5,
        method: "SendStreamingMessage",
        params,
      });
      expect(streamed.headers.get("content-type")).toContain("text/event-stream");
      expect(await streamed.text()).toContain("TASK_STATE_COMPLETED");
      expect(
        await (
          await post("/a2a/echo", { jsonrpc: "2.0", id: 6, method: "unsupported", params: {} })
        ).json(),
      ).toMatchObject({ error: { code: -32601 } });
    } finally {
      await server.close();
    }
  }, 15_000);
}
