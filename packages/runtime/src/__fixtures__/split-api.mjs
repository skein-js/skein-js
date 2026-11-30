import { once } from "node:events";
import { createServer } from "node:http";

import { createProtocolRuntime, matchSkeinRoute } from "@skein-js/agent-protocol";
import { embedPostgresGraphs } from "@skein-js/runtime";
import { sendNodeError, sendNodeResponse } from "@skein-js/server-kit";

import { splitAuth } from "./split-auth.ts";
import { buildSplitGraph } from "./split-graph.ts";

const embedded = await embedPostgresGraphs(
  { split: buildSplitGraph() },
  { overrides: { auth: splitAuth } },
);

const api = createProtocolRuntime(embedded.deps);
await api.service.assistants.registerGraphAssistants();

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  const match = matchSkeinRoute(request.method, url.pathname);
  const handler = match && api.handlers[match.binding.handler];

  if (!handler) {
    response.writeHead(404).end();
    return;
  }

  const disconnected = new AbortController();
  response.once("close", () => disconnected.abort());

  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    await sendNodeResponse(
      await handler({
        method: request.method,
        url: url.href,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([key, value]) => [key, [].concat(value).join(",")]),
        ),
        params: match.params,
        query: Object.fromEntries(url.searchParams),
        signal: disconnected.signal,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
      }),
      response,
    );
  } catch (error) {
    sendNodeError(error, response);
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
process.send?.(server.address().port);

process.on("message", async (message) => {
  if (message !== "stop") return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  await api.worker.stop();
  await embedded.dispose();
  process.disconnect();
});
