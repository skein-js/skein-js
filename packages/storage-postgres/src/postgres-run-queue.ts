import { randomUUID } from "node:crypto";

import {
  toRunError,
  type QueuedRun,
  type RunConsumerOptions,
  type RunQueue,
  type RunSettlement,
} from "@skein-js/core";
import type { Pool, PoolClient } from "pg";

import { notifyRuntime, type RuntimeNotifications } from "./runtime-notifications.js";

type Transaction = <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>;
type Claim = QueuedRun & { failures: number };
const LEASE = "interval '30 seconds'";

export async function insertPostgresJob(
  connection: Pick<Pool, "query">,
  run: QueuedRun,
  due: string | Date,
): Promise<void> {
  const result = await connection.query(
    `INSERT INTO postgres_run_jobs(run_id, thread_id, available_at)
     SELECT run_id, thread_id, $3 FROM runs
     WHERE run_id=$1 AND thread_id=$2 AND status IN ('pending','running')
     ON CONFLICT (run_id) DO NOTHING`,
    [run.run_id, run.thread_id, due],
  );
  if (result.rowCount) await notifyRuntime(connection, "queue");
}

export function createPostgresRunQueue(
  pool: Pool,
  transaction: Transaction,
  notifications: RuntimeNotifications,
  settle: (client: PoolClient, runId: string, final: RunSettlement) => Promise<unknown>,
): RunQueue {
  function consume(
    process: (run: QueuedRun) => Promise<boolean | void>,
    options: RunConsumerOptions = {},
  ) {
    const concurrency = options.concurrency ?? 1;
    const active = new Set<Promise<void>>();
    let closed = false;
    let claiming: Promise<void> | undefined;

    async function claim(token: string): Promise<Claim | undefined> {
      const { rows } = await pool.query<Claim>(
        `WITH head AS (
           SELECT j.run_id FROM postgres_run_jobs j JOIN runs r USING(run_id)
           WHERE r.status IN ('pending','running')
             AND j.available_at<=statement_timestamp()
             AND (j.lease_until IS NULL OR j.lease_until<=statement_timestamp())
             AND NOT EXISTS (
               SELECT 1 FROM postgres_run_jobs other JOIN runs owner USING(run_id)
               WHERE other.thread_id=j.thread_id AND other.run_id<>j.run_id
                 AND owner.status IN ('pending','running')
                 AND (other.claimed OR (
                   NOT j.claimed AND other.sequence<j.sequence
                   AND other.available_at<=statement_timestamp()
                 ))
             )
           ORDER BY j.available_at,j.sequence LIMIT 1 FOR UPDATE OF j SKIP LOCKED
         )
         UPDATE postgres_run_jobs j SET claimed=true,lease_token=$1,
           lease_until=clock_timestamp()+${LEASE}
         FROM head WHERE j.run_id=head.run_id RETURNING j.run_id,j.thread_id,j.failures`,
        [token],
      );
      return rows[0];
    }

    async function finish(
      job: Claim,
      token: string,
      handled: boolean,
      failure?: { error: unknown },
    ) {
      await transaction(async (client) => {
        const owner = await client.query(
          "SELECT 1 FROM postgres_run_jobs WHERE run_id=$1 AND lease_token=$2 FOR UPDATE",
          [job.run_id, token],
        );
        if (!owner.rowCount) return;

        if (failure && job.failures >= 2) {
          await settle(client, job.run_id, { status: "error", error: toRunError(failure.error) });
        }

        if (handled || (failure && job.failures >= 2)) {
          await client.query("DELETE FROM postgres_run_jobs WHERE run_id=$1", [job.run_id]);
        } else {
          await client.query(
            `UPDATE postgres_run_jobs SET lease_token=NULL,lease_until=NULL,
             failures=failures+$2, available_at=clock_timestamp()+$3*interval '1 millisecond'
             WHERE run_id=$1`,
            [job.run_id, failure ? 1 : 0, failure ? 1000 * 2 ** job.failures : 100],
          );
        }

        await notifyRuntime(client, "queue");
      });
    }

    async function execute(job: Claim, token: string) {
      const renewal = setInterval(() => {
        void pool
          .query(
            `UPDATE postgres_run_jobs SET lease_until=clock_timestamp()+${LEASE}
           WHERE run_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
            [job.run_id, token],
          )
          .catch(report);
      }, 10_000);
      renewal.unref();

      try {
        let handled: boolean | void;

        try {
          handled = closed ? false : await process(job);
        } catch (error) {
          await finish(job, token, false, { error });
          return;
        }

        await finish(job, token, handled !== false);
      } finally {
        clearInterval(renewal);
      }
    }

    async function drain() {
      // Terminal jobs can be left behind by cancellation or a worker dying after settlement.
      await pool.query(
        `DELETE FROM postgres_run_jobs WHERE run_id IN (
           SELECT j.run_id FROM postgres_run_jobs j JOIN runs r USING(run_id)
           WHERE r.status NOT IN ('pending','running')
           LIMIT 100 FOR UPDATE OF j SKIP LOCKED
         )`,
      );

      while (!closed && active.size < concurrency) {
        const token = randomUUID();
        const job = await claim(token);
        if (!job) return;
        const task = execute(job, token)
          .catch(report)
          .finally(() => {
            active.delete(task);
            wake();
          });
        active.add(task);
      }
    }

    function wake() {
      if (closed || claiming || active.size >= concurrency) return;
      claiming = drain()
        .catch(report)
        .finally(() => {
          claiming = undefined;
        });
    }

    const unsubscribe = notifications.subscribe("queue", wake);
    const poll = setInterval(wake, 250);
    poll.unref();
    wake();

    return {
      async close(force = false) {
        closed = true;
        clearInterval(poll);
        unsubscribe();
        await claiming;
        if (!force) await Promise.all(active);
      },
    };
  }

  return {
    atomicAdmission: true,
    async enqueue(run, options) {
      await transaction((client) =>
        insertPostgresJob(client, run, new Date(Date.now() + Math.max(0, options?.delayMs ?? 0))),
      );
    },
    consume,
    consumePartitioned: consume,
  };
}

function report(error: unknown): void {
  if ((error as { code?: string } | undefined)?.code !== "23505")
    console.warn("skein: PostgreSQL run queue operation failed", error);
}
