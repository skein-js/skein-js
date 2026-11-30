// The run queue + pub/sub seam. Background runs are enqueued; a worker pulls and executes
// them. While a run executes it publishes normalized frames, and any number of clients (even
// on another instance, via Redis) subscribe to replay + live-tail them. The in-memory driver
// implements both for `skein dev`; `@skein-js/redis` implements the cross-instance version.
// Interfaces only here — core defines the contract, drivers provide the behavior.

import type { StreamMode } from "../wire/wire.js";

/**
 * A normalized stream frame produced during a run. Adapters map these onto SSE
 * (`id:`/`event:`/`data:`); `seq` is monotonic per run so a reconnecting client can replay
 * from a `Last-Event-ID` (see docs/streaming.md).
 */
export interface RunFrame {
  /** Monotonic sequence within the run, starting at 1. */
  seq: number;
  /** Frame kind: a LangGraph stream mode, or `"error"` for a failed run. */
  event: StreamMode | "error";
  /**
   * Subgraph checkpoint namespace, one segment per nesting level. Absent for root frames.
   * SSE adapters encode a namespaced frame as `event|segment|…`, matching the LangGraph SDK.
   * Event buses must preserve this field through live delivery and replay.
   */
  namespace?: string[];
  /** Serializable payload for this frame. */
  data: unknown;
}

/** Identifies a run to execute; the processor resolves the rest through the {@link SkeinStore}. */
export interface QueuedRun {
  run_id: string;
  thread_id: string;
}

/**
 * Executes one queued run. Resolving marks the job done. Failure/restart behavior belongs to the
 * driver: Redis can redeliver stalled jobs; SQLite retires abandoned attempts and records failure.
 * The processor loads the run from the
 * {@link SkeinStore} by id and drives it to a terminal status.
 */
export type RunProcessor = (run: QueuedRun) => Promise<void>;

export interface RunConsumerOptions {
  /**
   * Max runs a single consumer executes at once. Driver default 1 — the run worker always passes an
   * explicit value (see `DEFAULT_RUN_CONCURRENCY` in `@skein-js/agent-protocol`). Per-thread
   * serialization is the engine's guarantee, not the driver's.
   */
  concurrency?: number;
}

/** A live consumer draining the queue; close it to stop pulling. */
export interface RunConsumer {
  /**
   * Stop consuming. Without `force`, waits for in-flight runs to finish; with `force`, returns
   * without waiting (the caller has already aborted them).
   */
  close(force?: boolean): Promise<void>;
}

/** Per-enqueue options. */
export interface EnqueueOptions {
  /**
   * Hold the run for this long before any consumer may pick it up — the run-create `after_seconds`.
   *
   * An option rather than a field on {@link QueuedRun}: that type is the *processor's* payload, the
   * identity of the work, and when it becomes visible is not part of it. Absent or `0` enqueues
   * immediately.
   *
   * A delayed run is durable exactly as far as the driver is: BullMQ holds it in Redis, so it survives
   * a process restart, while the in-memory queue holds it in a timer and loses it — the same as every
   * other run already sitting in that queue.
   */
  delayMs?: number;
}

/**
 * A queue of background runs. Durability and crash behavior depend on the selected driver.
 * The in-memory driver implements this for `skein dev`; `@skein-js/redis` backs it with BullMQ
 * (retries, backoff, stalled-job crash recovery, cross-instance workers).
 */
export interface RunQueue {
  /** The paired store commits background jobs with admission and this queue owns their recovery. */
  readonly atomicAdmission?: true;
  enqueue(run: QueuedRun, options?: EnqueueOptions): Promise<void>;
  /** Start draining the queue, running each job through `process`. Returns a handle to stop. */
  consume(process: RunProcessor, options?: RunConsumerOptions): RunConsumer;
  /**
   * Consume available thread partitions. `true` acknowledges a handled run; `false` means execution
   * did not start and retains the run at its partition's head without spending failure attempts.
   * Throws follow the driver's ordinary failure policy. Busy partitions must not prevent other
   * threads from using available capacity. Original not-before times and deduplication still apply.
   * Optional so existing third-party queues retain the ordinary consumption path.
   */
  consumePartitioned?(
    tryProcess: (run: QueuedRun) => Promise<boolean>,
    options?: RunConsumerOptions,
  ): RunConsumer;
}

/** Fan-out of {@link RunFrame}s from the executing worker to subscribed clients. */
export interface RunEventBus {
  /** Highest committed run frame sequence, including frames whose payload has expired. */
  latestSequence?(runId: string): Promise<number>;
  /** Publish the next frame for a run. */
  publish(runId: string, frame: RunFrame): Promise<void>;
  /** Signal that a run produced its last frame; subscribers' iterators complete. */
  close(runId: string): Promise<void>;
  /**
   * Subscribe to a run's frames. Frames with `seq > afterSeq` are delivered (past ones
   * replayed, future ones live-tailed); the iterator completes once the run is closed.
   */
  subscribe(runId: string, afterSeq?: number): AsyncIterable<RunFrame>;
}
