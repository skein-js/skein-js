import {
  serializeWireJson,
  SkeinHttpError,
  type RunEventBus,
  type RunFrame,
  type ThreadEvent,
  type ThreadEventBus,
  type ThreadEventInput,
} from "@skein-js/core";
import type { Pool, PoolClient } from "pg";

import {
  notifyRuntime,
  streamNotification,
  type RuntimeNotifications,
} from "./runtime-notifications.js";

type Transaction = <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>;
type StreamKind = "run" | "thread";
type StreamState = { sequence: string; generation: string; closed: boolean; deleted: boolean };
type Entry = { sequence: string; payload: RunFrame | ThreadEventInput };
const REPLAY_LIMIT = 10_000;

function threadCursorExpired() {
  return SkeinHttpError.conflict(
    "The thread event cursor expired. Restore thread state and subscribe again.",
    {
      code: "thread_cursor_expired",
    },
  );
}

function createWakeup(notifications: RuntimeNotifications, key: string, signal: AbortSignal) {
  let changed = false;
  let resume: (() => void) | undefined;

  const unsubscribe = notifications.subscribe(key, () => {
    changed = true;
    resume?.();
  });

  return {
    async wait() {
      if (!changed && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(finish, 1000);

          function finish() {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resume = undefined;
            resolve();
          }

          resume = finish;
          signal.addEventListener("abort", finish, { once: true });
        });
      }

      changed = false;
    },
    unsubscribe,
  };
}

export function createPostgresEventBuses(
  pool: Pool,
  transaction: Transaction,
  notifications: RuntimeNotifications,
): { bus: RunEventBus; threadBus: ThreadEventBus; dispose(): Promise<void> } {
  const disposed = new AbortController();
  let cleaning: Promise<unknown> | undefined;
  let nextBatch: ReturnType<typeof setTimeout> | undefined;

  async function pruneExpired() {
    return transaction(async (client) => {
      const lock = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(1942040813) AS locked",
      );
      if (!lock.rows[0]?.locked) return false;
      const expired = await client.query(
        `DELETE FROM postgres_stream_entries WHERE (kind,resource_id,sequence) IN (
           SELECT kind,resource_id,sequence FROM postgres_stream_entries
           WHERE expires_at<=statement_timestamp()
           ORDER BY expires_at LIMIT 5000 FOR UPDATE SKIP LOCKED
         )`,
      );

      const closed = await client.query(
        `DELETE FROM postgres_streams WHERE (kind,resource_id) IN (
           SELECT s.kind,s.resource_id FROM postgres_streams s
           WHERE s.kind='run' AND s.closed_at<=statement_timestamp()-interval '24 hours' AND NOT EXISTS (
             SELECT 1 FROM postgres_stream_entries e
             WHERE e.kind=s.kind AND e.resource_id=s.resource_id
           ) ORDER BY closed_at LIMIT 500 FOR UPDATE OF s SKIP LOCKED
         )`,
      );
      return expired.rowCount === 5000 || closed.rowCount === 500;
    });
  }

  function sweep() {
    if (!cleaning && !disposed.signal.aborted)
      cleaning = pruneExpired()
        .then((hasMore) => {
          if (hasMore && !disposed.signal.aborted) {
            nextBatch = setTimeout(sweep, 10);
            nextBatch.unref();
          }
        })
        .catch((error: unknown) => {
          console.warn("skein: PostgreSQL stream retention sweep failed", error);
        })
        .finally(() => {
          cleaning = undefined;
        });
  }

  const retention = setInterval(sweep, 30_000);
  retention.unref();

  async function append(
    kind: StreamKind,
    id: string,
    payload: RunFrame | ThreadEventInput,
    generation?: number,
  ): Promise<number | undefined> {
    const encoded = serializeWireJson(payload);

    const created =
      kind === "thread" &&
      "kind" in payload &&
      payload.kind === "state" &&
      payload.operation === "created";

    return transaction(async (client) => {
      await client.query(
        "INSERT INTO postgres_streams(kind,resource_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [kind, id],
      );
      const requestedSequence = "seq" in payload ? payload.seq : null;

      const { rows } = await client.query<{ sequence: string }>(
        `UPDATE postgres_streams SET sequence=COALESCE($3::bigint, sequence+1),
           deleted=CASE WHEN $5 THEN false ELSE deleted END
         WHERE kind=$1 AND resource_id=$2 AND closed_at IS NULL AND (NOT deleted OR $5)
           AND ($3::bigint IS NULL OR $3::bigint>sequence)
           AND ($4::bigint IS NULL OR $4::bigint=generation)
         RETURNING sequence`,
        [kind, id, requestedSequence, generation ?? null, created],
      );
      if (!rows[0]) return;
      const sequence = Number(rows[0].sequence);
      await client.query(
        "INSERT INTO postgres_stream_entries(kind,resource_id,sequence,payload) VALUES($1,$2,$3,$4)",
        [kind, id, sequence, encoded],
      );
      await client.query(
        `DELETE FROM postgres_stream_entries WHERE kind=$1 AND resource_id=$2 AND sequence <= $3`,
        [kind, id, sequence - REPLAY_LIMIT],
      );
      await notifyRuntime(client, streamNotification(kind, id));
      return sequence;
    });
  }

  async function state(kind: StreamKind, id: string): Promise<StreamState | undefined> {
    const { rows } = await pool.query<StreamState>(
      "SELECT sequence,generation,closed_at IS NOT NULL AS closed,deleted FROM postgres_streams WHERE kind=$1 AND resource_id=$2",
      [kind, id],
    );
    return rows[0];
  }

  async function page(kind: StreamKind, id: string, cursor: number | undefined) {
    const { rows } = await pool.query<{
      state: StreamState | null;
      entries: Entry[];
      first: string | null;
      terminal: boolean;
    }>(
      `SELECT (SELECT json_build_object('sequence', sequence::text, 'generation', generation::text,
         'closed', closed_at IS NOT NULL, 'deleted', deleted)
        FROM postgres_streams WHERE kind=$1 AND resource_id=$2) AS state,
       coalesce((SELECT json_agg(item) FROM (
         SELECT sequence::text,payload FROM postgres_stream_entries
         WHERE kind=$1 AND resource_id=$2 AND sequence>coalesce($3::bigint,0)
           AND expires_at>statement_timestamp() ORDER BY postgres_stream_entries.sequence LIMIT 256
       ) item), '[]') AS entries,
       (SELECT sequence FROM postgres_stream_entries WHERE kind=$1 AND resource_id=$2
          AND expires_at>statement_timestamp() ORDER BY sequence LIMIT 1) AS first,
       ($1='run' AND EXISTS(SELECT 1 FROM runs WHERE run_id=$2 AND status NOT IN ('pending','running'))) AS terminal`,
      [kind, id, cursor ?? null],
    );
    return rows[0]!;
  }

  function subscribe<T>(
    kind: StreamKind,
    id: string,
    initial: number | undefined,
    map: (entry: Entry) => T,
    external?: AbortSignal,
  ) {
    return {
      [Symbol.asyncIterator]() {
        const abort = new AbortController();

        const signal = AbortSignal.any([
          abort.signal,
          disposed.signal,
          ...(external ? [external] : []),
        ]);

        const iterator = tail(kind, id, initial, signal);
        return {
          next: async (): Promise<IteratorResult<T>> => {
            const next = await iterator.next();
            return next.done ? next : { done: false, value: map(next.value) };
          },
          return: async () => {
            abort.abort();
            await iterator.return(undefined);
            return { done: true as const, value: undefined };
          },
        };
      },
    };
  }

  async function* tail(
    kind: StreamKind,
    id: string,
    initial: number | undefined,
    signal: AbortSignal,
  ) {
    const wakeup = createWakeup(notifications, streamNotification(kind, id), signal);
    let cursor = initial;
    let generation: number | undefined;

    try {
      while (!signal.aborted) {
        const snapshot = await page(kind, id, cursor);
        const currentGeneration = Number(snapshot.state?.generation ?? 0);
        const highWater = Number(snapshot.state?.sequence ?? 0);
        const floor = Number(snapshot.first ?? highWater + 1) - 1;
        generation ??= currentGeneration;
        if (snapshot.state?.deleted || generation !== currentGeneration) return;
        if (kind === "thread" && cursor !== undefined && (cursor < floor || cursor > highWater))
          throw threadCursorExpired();
        cursor ??= floor;

        if (snapshot.entries.length) {
          for (const entry of snapshot.entries) {
            if (signal.aborted) return;
            const sequence = Number(entry.sequence);
            if (kind === "thread" && sequence !== cursor + 1) throw threadCursorExpired();
            cursor = sequence;
            yield entry;
          }
        } else {
          if (snapshot.state?.closed || snapshot.terminal) return;
          await wakeup.wait();
        }
      }
    } finally {
      wakeup.unsubscribe();
    }
  }

  const bus: RunEventBus = {
    async publish(id, frame) {
      await append("run", id, frame);
    },
    async latestSequence(id) {
      return Number((await state("run", id))?.sequence ?? 0);
    },
    async close(id) {
      await transaction(async (client) => {
        const closed = await client.query(
          `INSERT INTO postgres_streams(kind,resource_id,closed_at)
           SELECT 'run', $1, clock_timestamp() WHERE NOT EXISTS (
             SELECT 1 FROM runs WHERE run_id=$1 AND status IN ('pending','running')
           )
           ON CONFLICT (kind,resource_id) DO UPDATE SET closed_at=excluded.closed_at
           WHERE postgres_streams.closed_at IS NULL`,
          [id],
        );
        if (closed.rowCount) await notifyRuntime(client, streamNotification("run", id));
      });
    },
    subscribe(id, afterSeq = 0) {
      return subscribe("run", id, afterSeq, (entry) => entry.payload as RunFrame);
    },
  };

  function asThreadEvent(payload: ThreadEventInput, seq: number): ThreadEvent {
    if (payload.kind === "protocol")
      return { ...payload, seq, event: { ...payload.event, seq, event_id: String(seq) } };
    return { ...payload, seq };
  }

  const threadBus: ThreadEventBus = {
    async publish(id, payload, generation) {
      const seq = await append("thread", id, payload, generation);
      return seq === undefined ? undefined : asThreadEvent(payload, seq);
    },
    async generation(id) {
      return Number((await state("thread", id))?.generation ?? 0);
    },
    async latestSequence(id) {
      return Number((await state("thread", id))?.sequence ?? 0);
    },
    async replayCursor(id) {
      const snapshot = await page("thread", id, undefined);
      return snapshot.first === null
        ? Number(snapshot.state?.sequence ?? 0)
        : Number(snapshot.first) - 1;
    },
    subscribe(id, afterSeq, signal) {
      return subscribe(
        "thread",
        id,
        afterSeq,
        (entry) => asThreadEvent(entry.payload as ThreadEventInput, Number(entry.sequence)),
        signal,
      );
    },
    async deleteThread(id) {
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO postgres_streams(kind,resource_id,deleted,generation)
           VALUES('thread',$1,true,1)
           ON CONFLICT (kind,resource_id) DO UPDATE SET
             deleted=true,generation=postgres_streams.generation+1`,
          [id],
        );
        await client.query(
          "DELETE FROM postgres_stream_entries WHERE kind='thread' AND resource_id=$1",
          [id],
        );
        await notifyRuntime(client, streamNotification("thread", id));
      });
    },
  };

  return {
    bus,
    threadBus,
    async dispose() {
      disposed.abort();
      clearInterval(retention);
      clearTimeout(nextBatch);
      await cleaning;
    },
  };
}
