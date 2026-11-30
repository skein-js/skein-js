import { createHash } from "node:crypto";

import type { Pool, PoolClient } from "pg";

export const RUNTIME_CHANNEL = "skein_postgres_runtime";

export function streamNotification(kind: string, resourceId: string): string {
  return kind + ":" + createHash("sha256").update(resourceId).digest("hex");
}

export function notifyRuntime(connection: Pick<Pool, "query">, payload: string) {
  return connection.query("SELECT pg_notify($1, $2)", [RUNTIME_CHANNEL, payload]);
}

export function createRuntimeNotifications(pool: Pool) {
  const subscriptions = new Map<string, Set<(payload: string) => void>>();
  let client: PoolClient | undefined;
  let connecting: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function wake(key: string, payload: string) {
    for (const listener of subscriptions.get(key) ?? []) listener(payload);
  }

  function connect() {
    if (disposed || connecting || client) return;

    const reconnect = () => {
      if (disposed || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        connect();
      }, 1000);
      retry.unref();
    };

    connecting = (async () => {
      const session = await pool.connect();
      client = session;

      const disconnect = () => {
        if (client !== session) return;
        client = undefined;
        session.removeListener("notification", receive);
        session.removeListener("error", disconnect);
        session.removeListener("end", disconnect);
        session.release(true);
        reconnect();
      };

      function receive(message: { payload?: string }) {
        const payload = message.payload;
        if (!payload) return;
        if (payload.startsWith("abort:")) wake("abort", payload.slice(6));
        else wake(payload, payload);
      }

      session.on("error", disconnect);
      session.on("end", disconnect);
      session.on("notification", receive);

      try {
        await session.query("LISTEN " + RUNTIME_CHANNEL);

        // A disconnected listener may have missed a wakeup while its session was re-established.
        if (!disposed && client === session) {
          for (const key of subscriptions.keys()) {
            if (key !== "abort") wake(key, key);
          }
        }
      } catch {
        disconnect();
      }
    })()
      .catch(reconnect)
      .finally(() => {
        connecting = undefined;
      });
  }

  function subscribe(key: string, listener: (payload: string) => void): () => void {
    const listeners = subscriptions.get(key) ?? new Set();
    subscriptions.set(key, listeners);
    listeners.add(listener);
    connect();

    return () => {
      listeners.delete(listener);
      if (!listeners.size) subscriptions.delete(key);
    };
  }

  return {
    subscribe,
    async dispose() {
      disposed = true;
      clearTimeout(retry);
      await connecting;

      for (const key of subscriptions.keys()) {
        if (key !== "abort") wake(key, key);
      }

      subscriptions.clear();
      const session = client;
      client = undefined;
      session?.release(true);
      await pool.end();
    },
  };
}

export type RuntimeNotifications = ReturnType<typeof createRuntimeNotifications>;
