# Run Skein with Podman

Use Podman on Linux with Node 26, a Skein graph project, and reachable
[Postgres and optional Redis endpoints](../deploy.md#what-every-deployment-needs).

From the project directory, with its dependencies installed, build the artifact and image.

```bash
skein build --artifact-only --runtime node
base_image=$(awk '$1 == "FROM" { print $2; exit }' .skein/build/Dockerfile)
podman build --format docker --from "docker.io/library/$base_image" \
  -t localhost/skein-agent:latest .skein/build
```

`--from` gives Podman the full registry name for the Node image chosen by Skein. Docker image
format preserves the generated `/ok` health check.

Create an untracked, owner-readable `skein.env` outside `.skein/build`. Use addresses reachable
from the container. For this setup, `localhost` inside the container refers to the container itself.
Add any model or tool credentials the graph needs.

```dotenv
POSTGRES_URI=postgresql://USER:PASSWORD@DB_HOST:5432/DB_NAME
REDIS_URI=redis://REDIS_HOST:6379
```

```bash
podman run -d --name skein-agent --restart unless-stopped --stop-timeout 30 \
  --env-file skein.env -p 127.0.0.1:8123:8123 localhost/skein-agent:latest
```

After startup, `curl --fail http://127.0.0.1:8123/ok` should return `{"ok":true}`.
Use `podman logs skein-agent` to check startup if needed.

For automatic startup on a Linux VM, manage the container with [Podman Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html).
For TLS and public access, follow the [Linux VM guide](../deploy-vps.md#tls-and-streaming).
