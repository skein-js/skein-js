-- Up Migration

ALTER TABLE native_dispatches ADD COLUMN postgres_owned boolean NOT NULL DEFAULT false;
ALTER TABLE runs ADD COLUMN postgres_owned boolean NOT NULL DEFAULT false;

CREATE TABLE postgres_run_jobs (
  run_id text PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
  thread_id text NOT NULL,
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  available_at timestamptz NOT NULL,
  claimed boolean NOT NULL DEFAULT false,
  lease_token uuid,
  lease_until timestamptz,
  failures integer NOT NULL DEFAULT 0
);
CREATE INDEX postgres_run_jobs_due ON postgres_run_jobs(available_at, sequence);
CREATE INDEX postgres_run_jobs_thread ON postgres_run_jobs(thread_id, sequence);
CREATE UNIQUE INDEX postgres_run_jobs_claimed_thread ON postgres_run_jobs(thread_id) WHERE claimed;

-- Run history survives deletion of the run row until expiry so already-open stateless streams can drain.
CREATE TABLE postgres_streams (
  kind text NOT NULL,
  resource_id text NOT NULL,
  sequence bigint NOT NULL DEFAULT 0,
  generation bigint NOT NULL DEFAULT 0,
  deleted boolean NOT NULL DEFAULT false,
  closed_at timestamptz,
  PRIMARY KEY (kind, resource_id)
);
CREATE INDEX postgres_streams_closed ON postgres_streams(closed_at) WHERE closed_at IS NOT NULL;
CREATE TABLE postgres_stream_entries (
  kind text NOT NULL,
  resource_id text NOT NULL,
  sequence bigint NOT NULL,
  payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '1 hour',
  PRIMARY KEY (kind, resource_id, sequence),
  FOREIGN KEY (kind, resource_id) REFERENCES postgres_streams(kind, resource_id) ON DELETE CASCADE
);
CREATE INDEX postgres_stream_entries_expiry ON postgres_stream_entries(expires_at);

-- Down Migration

DROP TABLE postgres_stream_entries;
DROP TABLE postgres_streams;
DROP TABLE postgres_run_jobs;
ALTER TABLE runs DROP COLUMN postgres_owned;
ALTER TABLE native_dispatches DROP COLUMN postgres_owned;
