# Run Skein on a Linux VM

Use Node to run Skein directly on the VM, or use a container with
[Podman](./recipes/podman.md) or [Docker](#run-with-docker).

## Set up Postgres and Redis

Use existing Postgres and Redis services, or [run them on the VM with Compose](#run-the-full-stack-with-compose).
Create an untracked, owner-readable `.env` beside the app on the VM with your connection URLs and
any model or tool credentials. Use a direct Postgres connection and a writable Redis endpoint.

```dotenv
POSTGRES_URI=postgresql://USER:PASSWORD@DB_HOST:5432/DB_NAME
REDIS_URI=redis://REDIS_HOST:6379
```

Follow the provider's TLS settings. See [database setup](./deploy.md#what-every-deployment-needs)
for connection requirements and pgvector.

<span id="run-it-without-docker"></span>

## Run with Node

Install Node 26 on the VM. The commands below assume an unprivileged SSH account
named `skein` that owns `/srv/skein`. Replace `vm` with your VM's hostname.

From your graph project, with its dependencies installed, build and copy the artifact.

```bash
skein build --artifact-only --runtime node
rsync -a .skein/build/ skein@vm:/srv/skein/
```

On the VM, put your `.env` in `/srv/skein` and start Skein from that directory.

```bash
cd /srv/skein
npm install --omit=dev
node node_modules/skein-js/dist/index.js start
```

### Run it as a service

To start at boot, save this as `/etc/systemd/system/skein.service`. Use the full path from
`command -v node` if Node is installed somewhere other than `/usr/bin/node`.

```ini
[Unit]
Wants=network-online.target
After=network-online.target

[Service]
User=skein
WorkingDirectory=/srv/skein
ExecStart=/usr/bin/node /srv/skein/node_modules/skein-js/dist/index.js start
Restart=on-failure
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
```

After stopping the foreground process, start the service.

```bash
sudo systemctl enable --now skein.service
journalctl -u skein.service -f
```

<span id="the-quickest-version"></span>

## Run with Docker

On the VM, install Node 26 and your project dependencies. Run this from the graph project with
`.env` in the project directory.

```bash
skein build -t my-agent
docker run -d --name my-agent --restart unless-stopped --stop-timeout 30 \
  --env-file .env -p 127.0.0.1:8123:8123 my-agent
```

<span id="a-real-deployment-with-compose"></span>

## Run the full stack with Compose

To run Postgres and Redis on the same VM, use this `compose.yaml` instead of the standalone Docker
command. Set `POSTGRES_PASSWORD` in the project's `.env` to a URL-safe password, such as the output
of `openssl rand -hex 32`. Keep graph credentials in the same file.

```yaml
services:
  app:
    image: my-agent
    env_file: .env
    ports:
      - "127.0.0.1:8123:8123"
    environment:
      POSTGRES_URI: postgresql://postgres:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}@postgres:5432/skein
      REDIS_URI: redis://redis:6379
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_healthy }
    restart: unless-stopped
    stop_grace_period: 30s
  postgres:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}
      POSTGRES_DB: skein
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d skein"]
      interval: 5s
      retries: 10
    restart: unless-stopped
  redis:
    image: redis:7
    command: ["redis-server", "--maxmemory-policy", "noeviction", "--appendonly", "yes"]
    volumes:
      - redisdata:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      retries: 10
    restart: unless-stopped
volumes:
  pgdata:
  redisdata:
```

```bash
skein build -t my-agent
docker compose up -d
```

Use `pgvector/pgvector:pg16` if your graph config enables semantic store search.
The named volumes persist data, and the database ports stay on the Compose network.

## TLS and streaming

The examples bind Skein to the VM's loopback interface. For public access, configure
[Skein auth](./deploy.md#5-auth--read-this-before-you-expose-it) or use an authenticated reverse proxy.
Terminate TLS at the proxy and apply the [SSE proxy settings](./deploy.md#streaming-through-proxies-sse).

## Verify

On the VM, check that the server is listening.

```bash
curl --fail --silent --show-error http://127.0.0.1:8123/ok
```

Expect `{"ok":true}`. Use the [deployment smoke test](./deploy.md#verify-a-deployment) to verify
graph execution and queueing.

## Operating it

Back up Postgres off the VM. For Node updates, copy the new artifact, run `npm install --omit=dev`,
and restart the service. For Compose updates, rebuild the image and run `docker compose up -d`.
Skein applies migrations on startup.
