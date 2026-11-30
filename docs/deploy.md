---
title: Deploy a self-hosted LangGraph.js server
description: Deploy skein-js with Postgres and optional Redis on your infrastructure, or choose SQLite for a local Node application. Use the same LangGraph.js graphs and protocol.
---

# Deploy anywhere

**Postgres is the only required datastore for a shared Skein server.** Set `POSTGRES_URI` to
store threads, runs, checkpoints, queued jobs, and replayable events in Postgres. Setting
`REDIS_URI` selects Redis for queues and streams unless you explicitly pass `--queue postgres`.

Run `skein up --queue postgres` to try the PostgreSQL-only topology through Docker Compose. Bare
`skein up` starts the Compose stack with Redis.

## Choose a deployment

| Option                | Use it for                                            | Storage and host                                                                |
| --------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Shared server**     | Web/API clients and workers spanning instances        | Postgres for resources, checkpoints, queues, and streaming, with optional Redis |
| **Local application** | Desktop apps, CLI tools, daemons, or one Node process | One exclusively owned SQLite file through `@skein-js/local`                     |

For the SQLite option, follow [local deployment](./local-deployment.md). It supports Node 22.14+ within 22.x, 24 and 26;
Electron and Tauri hosts package the same engine and use the existing protocol. Models and tools
remain application choices. The default `skein dev` continues to use memory drivers.

The rest of this page covers the **server image and shared-service deployment**.

**Deploy your LangGraph.js graphs anywhere you can run a container — or just Node.** skein has no `skein deploy` and
no control plane — that's the point ([roadmap.md](./roadmap.md) lists it as an explicit non-goal).
What it ships instead is an ordinary OCI image: `skein build` bundles your TypeScript graphs to plain
JS and produces a Docker image that starts with `POSTGRES_URI`. Add `REDIS_URI` to use Redis for queueing and streams.

Production artifacts can run on Node, Bun, or Deno. Node 26 LTS is the default and uses Express. Bun and
Deno use the Web-standard `@skein-js/fetch` adapter and their native HTTP servers. Select one in
`langgraph.json` or at build time:

Run `skein build` on Node 22.14+ within 22.x, Node 24 or Node 26, including when the artifact targets
Bun or Deno.

Use Node for the default production path. Bun and Deno are preview targets; verify streaming,
background execution, persistence, and shutdown on your chosen runtime before deployment.

```json
{ "skein": { "runtime": { "name": "deno", "version": "2.9.4" } } }
```

```bash
skein build --runtime bun --runtime-version 1.3.14 -t my-agent
```

CLI flags override config. The image pins the official runtime image, imports every graph under that
runtime during the build, starts the runtime directly as PID 1, and uses a non-root user. Deno gets
explicit network, environment, artifact-read, system, and native-library permissions. Skein cannot
make an arbitrary Node-native graph dependency portable; the compatibility probe fails that image
build so the dependency can be replaced or isolated before deployment.

The server image contract below applies across the listed hosting platforms. The per-platform guides are the
dashboard and CLI steps on top of it.

## Pick a platform

**Background runs is the deciding column.** A platform that throttles or suspends your container
between requests will stall a queued run until the next request wakes it — which is fine for a
request/response graph and wrong for anything scheduled or fired-and-forgotten.

:::tabs

== Cloud Run

- **Deploy from** — push image to Artifact Registry
- **Postgres + Redis** — Cloud SQL + Memorystore, or any hosted
- **Background runs** — ⚠️ needs `--no-cpu-throttling` + `--min-instances=1`
- **Scales to zero** — yes — queued runs stall until a request
- **Stop-signal window** — 10s

→ [Google Cloud Run guide](./deploy-cloud-run.md)

== Railway

- **Deploy from** — prebuilt image in a registry
- **Postgres + Redis** — Railway database templates
- **Background runs** — ✅ default
- **Scales to zero** — no
- **Stop-signal window** — ~30s

→ [Railway guide](./deploy-railway.md)

== Fly.io

- **Deploy from** — remote build of the Skein artifact
- **Postgres + Redis** — Fly Managed Postgres + Upstash Redis
- **Background runs** — ⚠️ needs `min_machines_running = 1`
- **Scales to zero** — yes, if auto-stop is on
- **Stop-signal window** — `kill_timeout` (5s default)

→ [Fly.io guide](./deploy-fly.md)

== Render

- **Deploy from** — prebuilt image in a registry
- **Postgres + Redis** — Render Postgres + Key Value
- **Background runs** — ⚠️ paid instance (free ones spin down)
- **Scales to zero** — free tier only
- **Stop-signal window** — ~30s

→ [Render guide](./deploy-render.md)

== AWS App Runner

- **Availability** — existing App Runner customers
- **Deploy from** — push image to ECR
- **Postgres + Redis** — RDS + ElastiCache
- **Background runs** — ⚠️ CPU throttled between requests
- **Scales to zero** — no (min 1 instance)
- **Stop-signal window** — ~30s

→ [AWS App Runner guide](./deploy-aws.md#app-runner)

== AWS Fargate

- **Deploy from** — push image to ECR
- **Postgres + Redis** — RDS + ElastiCache
- **Background runs** — ✅ default
- **Scales to zero** — no
- **Stop-signal window** — `stopTimeout` (30s default)

→ [AWS ECS Fargate guide](./deploy-aws.md#ecs-fargate)

== Kubernetes

- **Deploy from** — push image to any registry
- **Postgres + Redis** — whatever you run
- **Background runs** — ✅ default
- **Scales to zero** — no (unless KEDA/Knative)
- **Stop-signal window** — `terminationGracePeriodSeconds` 30s

→ [Kubernetes guide](./deploy-kubernetes.md)

== Linux VM

- **Run with** — Node, [Podman](./recipes/podman.md), or Docker
- **Postgres + Redis** — containers or managed
- **Background runs** — ✅ default
- **Scales to zero** — no
- **Stop-signal window** — set by your process manager or container engine

→ [Linux VM deployment guide](./deploy-vps.md)

== Serverless

- **Deploy from** — host the frontend in serverless and run Skein on a separate server
- **Postgres + Redis** — configured on the Skein server
- **Background runs** — execute on the Skein server
- **Scales to zero** — yes
- **Stop-signal window** — none

→ [Vercel & serverless guide](./deploy-serverless.md)

:::

> **How these were verified.** The image contract itself — port binding, the `/ok` probe, `SIGTERM`
> draining in-flight runs to a terminal status, Postgres migrations on boot — was exercised
> end-to-end against real Postgres and Redis containers, and the behaviors described below are what
> was actually observed. The individual platform guides apply that same contract using each
> platform's own documentation; they have not each been deployed for real. If a step is wrong on your
> platform, please [open an issue](https://github.com/skein-js/skein-js/issues) — corrections to
> these are very welcome.

## What the image already does for you

`skein build` bundles your graphs and builds the image. To build the image elsewhere, run
`skein build --artifact-only` and use the resulting `.skein/build` directory as the Docker build
context. The image:

- **Binds the port the platform gives it.** The CMD passes no `--port`, so the server binds `$PORT`
  when one is injected (Railway, Render, Cloud Run and AWS App Runner all do). When nothing is
  injected it falls
  back to **8123** — the same port the image `EXPOSE`s and health-checks — so a bare
  `docker run -p 8123:8123` works, as do platforms that route to a port you declare without setting
  `PORT` for you (Fly.io, ECS, Kubernetes).
- **Handles `SIGTERM` properly.** The selected runtime is PID 1 (the CMD invokes it directly, not through
  `npx` — under `npx`, PID 1 is npm, which exits on `SIGTERM` without waiting for the server). On
  signal, skein stops accepting queued runs, gives in-flight runs
  [a grace window](#graceful-shutdown) to finish, aborts whatever is left so it lands in a **terminal**
  status rather than stranded as `running`, then closes the pools.
- **Serves a health probe** at `GET /ok` → `200 {"ok":true}`, and declares a Docker `HEALTHCHECK`
  against it with a 20s start period.
- **Runs unprivileged** as the runtime image's `node`, `bun`, or `deno` user.
- **Reads storage connection settings from the environment.** Set `POSTGRES_URI` and `REDIS_URI`
  for the image. The generated `.dockerignore` excludes `.env*` and `.npmrc*`, so secrets are never
  baked into a layer.
- **Installs pinned production dependencies only.** No vite/tsx, no devDependencies, no runtime
  TypeScript transform: `skein build` resolved your tsconfig `paths` and workspace aliases once, on the
  host. Source maps stay on, so stack traces still point at your TypeScript.
  The pinned set is **derived from the bundle**: every published package your graphs still import
  after bundling is recorded at the exact version installed on the build host, and `skein build` fails
  on the host if the two ever disagree. Packages you load **by name at runtime** are the exception a
  bundler cannot see — declare those under `dependencies` in `langgraph.json`
  ([what `skein build` bundles](./bundling.md#what-skein-build-inlines-vs-externalizes)).
- **Caches dependency installs** via a BuildKit cache mount, and accepts an optional `id=npmrc` build
  secret for private scoped packages — `skein build --npmrc <path>`, or
  `docker build --secret id=npmrc,src=$HOME/.npmrc` for the standalone Dockerfile. See
  [langgraph-cli-compat.md](./langgraph-cli-compat.md).

**Migrations run automatically on boot.** Skein applies its schema, sets up LangGraph’s checkpoint
tables, and registers one assistant per graph before serving requests. Use a database role that
can create and update the schema. Concurrent instances wait for the migration lock before
continuing. Graph warming runs separately and can continue after the server starts listening.

That covers **both** schemas, on two separate lock keys: skein's own, and LangGraph's checkpoint
tables. The second one is skein's lock around someone else's migration —
`PostgresSaver.setup()` in `@langchain/langgraph-checkpoint-postgres` reads its version ledger and
then creates types and inserts rows with no exclusion of its own, so concurrent boots against a
database with pending migrations collide on `checkpoint_migrations_pkey` or `pg_type`. Separate keys
because the two schemas are independent: sharing one would make every boot wait on a migration it
does not depend on. It only bites when migrations are genuinely pending — a first deploy, or an
upgrade that bumps that package's schema — which is exactly when replicas start together.

> **Building on Apple Silicon?** `skein build` doesn't pass `--platform`, so you'll get an arm64 image
> that most hosts reject. Export `DOCKER_DEFAULT_PLATFORM=linux/amd64` before building.

## Without Docker

A container is the default, not a requirement. `skein build --artifact-only` stops before invoking
Docker and writes `.skein/build` — your graphs bundled to plain JS, a rewritten `langgraph.json`, the
baked `schemas.json`, and a `package.json` whose dependencies are **exact-pinned**, so the install is
deterministic without a lockfile. Ship that directory to a machine with Node and run it:

```bash
skein build --artifact-only          # on any machine with Node; no Docker daemon needed
rsync -a .skein/build/ server:/srv/skein/

# on the server
cd /srv/skein && npm install --omit=dev
export POSTGRES_URI=postgres://…
npx skein start                      # or: node node_modules/skein-js/dist/index.js start
```

The bare command above runs inside the copied artifact directory. To serve a local build from the
project root, select the artifact's config explicitly:

```bash
skein build --artifact-only
skein start -c .skein/build/langgraph.json
```

`skein start` defaults to `langgraph.json` in the working directory. When that config has no adjacent
schemas and a build exists in its directory's `.skein/build`, the error suggests a `-c` argument to
use in your original start command. Keep its other options, including storage drivers and any
custom `--sqlite-path`. Artifact selection stays explicit.

`skein start` also reads a conventional `.env` from the directory you run it in, as well as one beside
the config it loads — so running your own build from the project root
(`skein start -c .skein/build/langgraph.json`) picks up that project's `.env` without exporting
anything. An artifact never carries a `.env` of its own: it is the Docker build context, and `skein
build` drops a file `env` from the config for that reason. The ambient environment still wins over
both, which is what the `export` above relies on.

`skein start` serves the artifact and is the same entrypoint the image uses — the container's `CMD` is
`node /app/node_modules/skein-js/dist/index.js start --store postgres --host 0.0.0.0` by default. `skein-js` is pinned into the artifact's own dependencies, so the install above puts the CLI
on the box with it.

Four differences from the containerised path:

- **It binds `127.0.0.1` by default**, where the image passes `--host 0.0.0.0`. That default is right
  behind a reverse proxy on the same machine and wrong if something else must reach it directly — the
  image overrides it because a container is already isolated.
- **`--store postgres` is the default.** The queue follows the merged configuration. Use
  `--queue postgres` to pin PostgreSQL or `--queue redis` to require Redis.
- **The port is 8123**, not `dev`'s 2024, and `PORT` from the environment wins over the default.
- **Bun and Deno need `--runtime`.** The artifact records which runtime it was built for and refuses
  to start under a different one. Node needs no flag.

Everything else on this page still applies — migrations run on boot, `/ok` is the probe, `SIGTERM`
drains in-flight runs. What you give up is the pinned base image and the process supervision the
platform would have done, which on a VM is a
[systemd unit](./deploy-vps.md#run-it-without-docker).

## What every deployment needs

<span id="1-a-postgres"></span>

### 1. A Postgres

Set `POSTGRES_URI` to the database’s **direct connection URL**. Skein uses the same connection
settings for startup migrations and run execution, both of which use session-level advisory
locks. The base schema needs **no extensions**.

pgvector is needed **only if you set `store.index` in `langgraph.json`** for semantic search. skein
runs `CREATE EXTENSION IF NOT EXISTS vector` on boot, which can only enable an extension the server
already has — it cannot install one. If it's missing, boot fails with an error telling you so.

| Provider             | pgvector available                                         |
| -------------------- | ---------------------------------------------------------- |
| Cloud SQL (PG 13+)   | ✅ (`vector` is a supported extension)                     |
| AWS RDS (PG 15+)     | ✅                                                         |
| Neon                 | ✅                                                         |
| Supabase             | ✅ (enabled by default)                                    |
| Render Postgres      | ✅                                                         |
| Fly Managed Postgres | ✅                                                         |
| Railway              | ⚠️ use the **pgvector template**, not the default Postgres |
| `postgres:16` image  | ❌ — use `pgvector/pgvector:pg16`                          |

### 2. Redis, if selected

Set `REDIS_URI` to a writable Redis protocol endpoint. Use `redis://` or `rediss://` according to
the provider’s TLS settings. BullMQ and the event bus use persistent Redis connections, so choose
the TCP endpoint when a provider also offers an HTTP API. Use a single-shard endpoint and set
`maxmemory-policy noeviction` or disable eviction in the provider’s settings to protect queued jobs.

An explicit `--queue redis` requires a Redis URI. In code, use `redisUri`, `REDIS_URI`, or an
explicit `queue` override with [`embedPostgresGraphs`](./embedding.md#going-to-production).

### 3. The port

Nothing to do if your platform injects `PORT`. If it asks you which port the container listens on,
answer **8123**.

<span id="4-a-health-probe"></span>

### 4. A health probe

Point the platform probe at **`/ok`**. It confirms the HTTP server is listening and stays
independent of Postgres and Redis. Allow time for boot migrations before the first successful
response, then use the [deployment verification](#verify-a-deployment) to check the graph, database,
and queue.

<span id="5-auth--read-this-before-you-expose-it"></span>

### 5. Auth — read this before you expose it

> ⚠️ **skein's auth is off by default, and this is the production path.** With no `auth.path`
> configured in `langgraph.json`, every protocol endpoint is open: anyone who can reach the URL can
> create threads, run your graphs, and spend your model-provider tokens. Either configure auth (see
> [agent-protocol.md](./agent-protocol.md) for the route→permission map) or keep the service private —
> behind your platform's authenticated ingress, a VPC, or an authenticating proxy.
>
> `/ok` is registered ahead of the auth engine, so health probes keep working either way.

<span id="sizing--tuning"></span>

## Sizing & tuning

### Connection budget

skein opens **three** Postgres pools per instance: one for protocol resources, one for LangGraph's
`PostgresSaver`, and one for the per-thread execution claim (see
[Scaling past one instance](#scaling-past-one-instance)). All three are capped by `PG_POOL_MAX`, so plan
for:

```text
max connections ≈ (3 × PG_POOL_MAX + listener connections per instance) × instances
```

PostgreSQL-only mode adds one dedicated listener connection per API or worker process. Use a direct
connection or a session-mode pooler for `POSTGRES_URI`. The listener and the existing advisory locks
require a stable database session. The query pools also handle queue claims and replay traffic in
this mode.

Check that against your database's limit — this is the most common way to exhaust a small managed
Postgres once autoscaling kicks in. `PG_POOL_MAX=5` is a sane starting point.

The execution-claim pool behaves differently from the other two, and it is worth knowing how: a
connection is held for the **whole duration** of an executing run, not for the length of a query. So its
working size is your run concurrency, not your request rate — and it is sized from
`SKEIN_RUN_CONCURRENCY` plus headroom for the inline run modes (`/runs/wait`, `/runs/stream`,
`/threads/{id}/stream`, `/threads/{id}/commands`), which execute without consuming a worker slot and are
therefore bounded by request arrival rather than by run concurrency.

Past that headroom an inline run waits for a free claim connection and then **fails** rather than
executing unguarded — the safe direction, since executing without the claim is what interleaves two runs'
checkpoint writes. Keep `PG_POOL_MAX` at or above run concurrency (`skein start` warns at boot when it is
not), and raise it if you serve heavy concurrent streaming alongside a saturated background worker.

### When the database stops answering

`pg` waits for a pool connection **forever** by default, which turns an unreachable database into a
**hang** rather than an error: no status code, no log line, just a socket the client eventually
abandons. skein applies a 30s `PG_CONNECTION_TIMEOUT_MS` so the fault surfaces.

Thirty rather than something tighter, because `pg` uses that one timer for two different waits — the
connection handshake **and** waiting for a free client when the pool is already at `PG_POOL_MAX`. A
tight bound therefore fails two ordinary situations: a burst of slow-but-working queries against a
small pool, and an autosuspended serverless Postgres (Neon, Supabase) waking up, which regularly takes
longer than ten seconds and happens on the boot path. Set `PG_CONNECTION_TIMEOUT_MS=0` for `pg`'s
original wait-forever behaviour.

`PG_STATEMENT_TIMEOUT_MS` bounds a single statement server-side — the last line of defence against one
pathological query pinning a pool connection. **On by default at 30s**; `0` disables it. It is per
_statement_, not per request, so a legitimately long sequence of quick queries is unaffected; what it
catches is one query that is stuck or scanning something it shouldn't. Suggested 15000 on a small
instance, 60000 on a large one.

It became a default only once the list/search paths were page-bounded and indexed — before that it would
have turned slow-but-working queries into errors. If your deployment has a query that genuinely runs
longer, raise it or set `0`; a cancelled statement surfaces as a `57014` error naming the statement,
rather than as a hang. The shapes that can still take a while, all of them either bounded by you or
inherently large: a deep `OFFSET`, an unindexed `values` filter, `POST /store/namespaces`
(`SELECT DISTINCT` over the store), store search by text with no `store.index` configured (a whole-table
read by design), and anything that walks a very large thread's whole checkpoint history — copying a
thread, or a `multitask_strategy: "rollback"` on one. Rollback in particular reports a failure as a
warning and continues, so on very large threads either raise the timeout or prefer another strategy.

Schema DDL is exempt, and deliberately so: our migrations and the pgvector setup lift the timeout on
their own connection, and the checkpointer's `setup()` runs on a separate untimed pool. Index builds are
legitimately slow, a cancelled `CREATE INDEX CONCURRENTLY` leaves an _invalid_ index that the retry skips
by name (recording the migration as applied while the index goes permanently unused), and a cancelled
boot migration is a boot _loop_ rather than a slow boot. Those connections are destroyed rather than
returned to the pool, so the lifted timeout can't leak into a later query that happens to reuse them.

It is applied with a `SET` on each new connection rather than as a startup parameter, because
PgBouncer and Supabase's pooler reject unrecognised startup parameters outright. Under **transaction**
pooling a `SET` does not persist, so the timeout silently does not apply there — it is a backstop, not
a guarantee.

**Full sizing guidance, and every tuning knob in one table, is in
[performance.md](./performance.md).** This section covers only what is specific to running the
container.

<span id="heap-size-vs-the-containers-memory-limit"></span>

### Heap size vs. the container's memory limit

The image bakes **no** `--max-old-space-size`, because a Dockerfile cannot know the limit the container
will be given. Instead `skein start` compares the two at boot and warns when V8's ceiling is above ~75% of
the container's limit, naming the flag and a computed value.

Node **is** cgroup-aware — since v12 it sizes the heap from the container's limit, not the host's — so the
usual advice to set `--max-old-space-size` on every container is wrong here, and following it can make
things worse. Measured on `node:22-slim`, V8's ceiling tracks about half the limit: 512Mi → 259MB,
1Gi → 524MB, 2Gi → 1048MB. Setting it to "75% of the limit" on a 512Mi container would _raise_ the heap
from 259MB to 432MB and make an OOM kill more likely, not less.

What the automatic sizing does not do is go below a floor of about **259MB**. So under roughly 345Mi —
256Mi and 128Mi are ordinary Cloud Run and Kubernetes settings — V8's ceiling meets or exceeds the whole
container, it never feels the pressure that would trigger a full GC, and the kernel kills the process
first. That appears as a restart with no stack, no log line, and nothing in your metrics.

**Only act on this when the warning fires**, and then lower the heap rather than raising it. The warning
names a computed value. Include the image's own flag when you set it — `NODE_OPTIONS` replaces the
image's value rather than adding to it, so omitting `--enable-source-maps` silently costs you TypeScript
stack traces:

```
NODE_OPTIONS="--enable-source-maps --max-old-space-size=153"
```

`skein start` also warns when run concurrency exceeds `PG_POOL_MAX`, for the same reason: runs then queue
waiting for a connection rather than executing, which looks like flat throughput rather than like a pool
limit. Budget [three pools per instance](#connection-budget).

### Heap pressure while running

Separately from the boot check, skein samples heap usage every 30s and warns once when it passes 85% of
the limit — then stays quiet until it drops back below 70%, so a sustained episode is one log line rather
than one every 30 seconds. It runs for the life of the background worker and needs a `logger` to be
configured; `SKEIN_HEAP_WARN_PERCENT=0` turns it off.

The warning carries what makes it actionable, because the percentage alone does not:

| What the line shows                                | What it means                                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| High `runs in flight`, at or near your concurrency | Too much work at once — lower `SKEIN_RUN_CONCURRENCY` or scale out.                                                    |
| High `buffered frames`                             | A slow SSE consumer is holding a run's frames in memory — see `SKEIN_MEMORY_BUS_MAX_FRAMES_PER_RUN`, or move to Redis. |
| Neither, and the heap stays high across episodes   | A genuine leak. Capture a heap snapshot.                                                                               |

On Redis there is no `buffered frames` figure, because the frames are not in this process's heap — which
is itself part of the answer.

Two limits worth knowing. It watches the **JS heap only**: `used_heap_size` excludes external memory, so
a process killed for RSS — large `Buffer`s, many sockets — never trips it. That is the right scope for
what skein itself retains (buffered frames, mirrored graph state), but it does not make the boot check
above redundant. And the re-arm band sits 15 points under whatever threshold you set, so
`SKEIN_HEAP_WARN_PERCENT=60` re-arms at 45%; a value at or below 15 latches after its first warning for
the life of the process, which is the safe direction rather than a flood.

### Run concurrency

Each instance executes up to **10** queued runs at once. Set `SKEIN_RUN_CONCURRENCY` (or the
LangGraph-compatible `N_JOBS_PER_WORKER`) to change it. Every in-flight run draws from both pools
above, so `concurrency × instances` is the number to budget against the connection cap. Prefer more
instances over higher concurrency when runs are CPU-bound. See
[runs-and-redis.md](./runs-and-redis.md#dispatch-by-thread) for thread partitioning and custom-driver fallback.

The environment variable is validated even when the flag is also passed, so a typo fails the boot
loudly instead of silently reverting to the default.

### TLS to the database

Follow your provider’s TLS instructions. Keep its TLS settings when you copy a connection URL.
For a provider-specific certificate authority, make its CA bundle available in the container and
use `sslrootcert` in the Postgres URL. Network privacy and TLS are independent settings.

Select the **direct** endpoint in your provider’s connection settings. Transaction-mode poolers
cannot preserve the session locks Skein uses for boot migrations and per-thread execution.

### Graceful shutdown

On `SIGTERM` skein stops pulling from the queue, waits `SKEIN_SHUTDOWN_GRACE_MS` (default **5000**)
for in-flight runs to finish, then aborts the stragglers so they settle to a terminal status, closes
the pools, and exits. If that whole sequence hasn't finished 3 seconds after the grace window, the
process force-exits anyway — so the default worst case is ~8s, which fits inside the tightest common
kill window.

Raise the grace window where the platform allows a longer one, and keep it below what the platform
actually grants — past that, you're just being SIGKILLed mid-drain:

| Platform      | Window between SIGTERM and SIGKILL        |
| ------------- | ----------------------------------------- |
| Cloud Run     | 10s                                       |
| Railway       | ~30s                                      |
| Fly.io        | `kill_timeout` in `fly.toml` (5s default) |
| Render        | ~30s                                      |
| ECS           | `stopTimeout` (30s default, 120s max)     |
| Kubernetes    | `terminationGracePeriodSeconds` (30s)     |
| `docker stop` | `-t` (10s default)                        |

Runs that get aborted are marked terminal, not lost: with Redis, BullMQ's stalled-job recovery
re-delivers a job whose worker died, and the worker skips any run already in a terminal state.

**Embedding skein in your own server instead of using `skein start`?** You get no signal handling —
wire it yourself: `process.on("SIGTERM", …)` → `runtime.worker.stop()` → dispose. Drain first, dispose
second; disposing while runs are still draining pulls the store out from under them.

### Cold starts

Boot does real work: schema migrations, `PostgresSaver` setup, one get-or-create per declared graph,
and eager-loading every graph module. Twenty seconds is a reasonable startup-probe budget. On
platforms that scale to zero, this is paid on the first request after an idle period.

## Scaling past one instance

With either queue backend, replicas share state and streams — a client can join a run executing on
another instance, rolling deploys are safe, **and the run semantics hold across instances**. No session
affinity or single-instance restriction is needed for any of it:

- **Cancellation** crosses instances. `POST …/runs/{id}/cancel` routed to instance B stops a run
  executing on instance A: the run row is settled immediately (which is what makes the cancel durable),
  and the wakeup travels over PostgreSQL notifications or Redis pub/sub to whichever instance is executing
  it. Delivery is best-effort by design — a dropped message costs promptness, never correctness.
- **One-active-run-per-thread** is decided by Postgres, not by a lock in one process:
  `multitask_strategy: "reject"` is an atomic check-and-insert, so two instances racing the same thread
  cannot both win.
- **`multitask_strategy: "enqueue"`, `"interrupt"` and `"rollback"`** all hold. A run claims its thread
  with a Postgres **session advisory lock** held for the run's duration, so a queued run waits for the
  active one wherever that one is running. The displaced run's base checkpoint and the displacing run's
  rollback plan are persisted on the runs themselves, so any instance can apply them — and a run
  recovered after a crash still cleans up what it displaced.

**Why a Postgres lock and not a Redis lease.** A run holds its claim for its whole execution, which can
be minutes. A TTL lease has to be renewed for all of it, and a late renewal — a blocked event loop, a GC
pause — expires the lease while the run is still writing, putting two instances on one thread's
checkpoint history. A session lock has no TTL: Postgres holds it until the session releases it _or the
connection dies_, so a crashed instance frees its threads at once and a slow one keeps them. This is the
same split LangGraph Platform makes (Postgres for rows and exclusivity, Redis for ephemeral pub/sub).

**Budget for it.** Each _concurrently-executing_ run holds one connection from a dedicated pool for the
run's duration — the same trade LangGraph Platform makes. See [Connection budget](#connection-budget).

The PostgreSQL queue claims eligible work per thread. A delayed job becomes eligible at its due time.
A retrying head keeps later jobs on that thread behind it, while other threads can use the worker.

### Switching an existing deployment from Redis

1. Pause new run intake and cron triggers. Keep Redis and its existing workers running.
2. Account for waiting, active, delayed, and retrying jobs. Let them finish on Redis or explicitly
   cancel the ones you intend to discard and confirm their terminal status. Use the existing run
   cancellation API so the run record and its queue lifecycle agree.
3. Stop the old API and worker processes. Switch all participants to PostgreSQL together and then
   resume intake and cron. The database already contains the threads, checkpoints, and webhook outbox.
4. Have clients fetch current run and thread state and reconnect with fresh stream cursors. Retained
   Redis events expire in Redis.

Use the same drain procedure in reverse if you roll back after admitting PostgreSQL jobs. Regenerate
old images whose startup command explicitly contains `--queue redis`.

## Streaming through proxies (SSE)

skein sends `text/event-stream` with `cache-control: no-cache, no-transform` and flushes headers
immediately. Streams are **back-pressured**: a client that reads slowly is paced rather than buffered
in the server's memory, so a few hundred slow connections cost a bounded ~65 KB each instead of a full
copy of each stream — see [streaming.md](./streaming.md#slow-clients-and-backpressure). Two things it
does _not_ do, which matter in front of a proxy:

- It sends **no `X-Accel-Buffering: no` header**. A buffering reverse proxy will hold the stream
  until the run finishes, which looks exactly like a hang. Turn buffering off: nginx
  `proxy_buffering off;`, ingress-nginx `nginx.ingress.kubernetes.io/proxy-buffering: "off"`, Caddy
  `flush_interval -1`. Don't put a caching CDN in front of the stream routes.
- It sends **no heartbeat frame**. A stream that produces no tokens for a while can be culled by an
  idle timeout, so raise the proxy's read timeout to cover your longest quiet stretch.

Set the run timeout with `skein start --run-timeout <ms>` or `SKEIN_RUN_TIMEOUT_MS`. For the
generated image, set the variable in the container's runtime environment. Both settings take a
duration in milliseconds. The deployment timeout is off by default, and the CLI flag takes
precedence when both are set. On expiry, Skein signals cancellation and records the run as
`timeout` once execution settles. See [Bound a runaway run](./runs.md#bound-a-runaway-run) for
per-run limits.

Your hosting platform or proxy can still close an SSE connection when its HTTP request timeout expires.

Clients reconnect with `Last-Event-ID` and Skein replays retained frames from the configured backend, so a dropped connection is recoverable. See [streaming.md](./streaming.md).

## Verify a deployment

Set `BASE` to your service URL. Use the assistant ID returned by the search and input your graph
accepts. This example uses a chat graph. If your deployment requires authentication, include the
credentials your configuration expects on the protocol requests.

```bash
BASE=https://your-service.example.com

# 1. Liveness — the same probe your platform uses.
curl -fsS "$BASE/ok"                                # {"ok":true}

# 2. Your graphs registered as assistants at boot.
curl -fsS -X POST "$BASE/assistants/search" \
  -H 'content-type: application/json' -d '{"limit":10}'

# 3. Start an inline run and read the checkpoint saved in Postgres.
PAYLOAD='{"assistant_id":"agent","input":{"messages":[{"role":"user","content":"hi"}]},"stream_mode":"values"}'
THREAD=$(curl -fsS -X POST "$BASE/threads" -H 'content-type: application/json' -d '{}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).thread_id')
curl -fsSN -X POST "$BASE/threads/$THREAD/runs/stream" \
  -H 'content-type: application/json' -d "$PAYLOAD"
curl -fsS "$BASE/threads/$THREAD/state"
```

Check that the state includes a checkpoint ID and the expected graph values. For deployments that
support background work, continue in the same shell:

```bash
# 4. Queue a background run.
RUN=$(curl -fsS -X POST "$BASE/threads/$THREAD/runs" \
  -H 'content-type: application/json' -d "$PAYLOAD" \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).run_id')

# Repeat until status is "success" for this run.
curl -fsS "$BASE/threads/$THREAD/runs/$RUN"

# 5. After the run succeeds, replay its retained values frames.
curl -fsSN "$BASE/threads/$THREAD/runs/$RUN/stream"
```

Run the background check while the service has no other traffic. If the run stays in `pending` or
`running`, check the worker logs for datastore connection or authentication errors and confirm the
platform keeps a worker running between requests.

## Environment variables

The variables below configure storage and the HTTP listener. If your platform supplies `DATABASE_URL`
or `REDIS_URL`, map those values to `POSTGRES_URI` and `REDIS_URI` respectively.

| Variable                 | Required             | Purpose                                                           |
| ------------------------ | -------------------- | ----------------------------------------------------------------- |
| `POSTGRES_URI`           | yes (postgres store) | Postgres connection string (resources + checkpoints).             |
| `REDIS_URI`              | yes (redis queue)    | Redis connection string (run queue + stream pub/sub).             |
| `PORT`                   | usually injected     | Port to bind. Defaults to 8123 — the port the image exposes.      |
| `HOST`                   | no                   | Host to bind. The image already passes `--host 0.0.0.0`.          |
| `DATABASE_SSL_NO_VERIFY` | no                   | `true` to skip TLS cert verification (self-signed database cert). |

See [performance tuning](./performance.md#every-knob) for optional settings and their defaults,
including run concurrency, run timeouts, and the shutdown grace period.

See the [connection budget](#connection-budget) before scaling replica counts.

## Compatibility assets and diagnostics

`skein build` includes configured graph UI assets and `http.app` exports in the production artifact.
Ship the whole artifact; production does not need TypeScript sources or the development UI compiler.
After building, test your custom routes and UI assets from the artifact without the source tree,
and check the generated API reference. See [configuration compatibility](./langgraph-cli-compat.md#graph-ui-and-custom-http-applications).

Use PostgreSQL or Redis thread events to reconnect across API instances. SQLite and memory event replay are
process-local, even when SQLite resource rows and checkpoints persist. Monitoring remains host-owned:
configure an OpenTelemetry reader before exposing `/metrics`, and use the storage endpoint for exact
checkpoint payload accounting. See [diagnostics](./observability.md#http-diagnostics).
