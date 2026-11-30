// Run a **real** `skein build` over a project, then build the image it produced.
//
// This is the only place the whole chain is exercised end to end: bundle the graphs → pin every
// external into the artifact's `package.json` → `npm install --omit=dev` inside the image → the
// generated Dockerfile's graph compatibility probe. Its sibling `runtime-image-smoke.mjs` builds a
// *committed* artifact instead, so it varies the serving runtime but never runs the bundler — and
// that gap is how issue #6 shipped: `skein build` recorded none of the packages the bundle imports,
// and only `docker build` ever noticed.
//
// Node only. Bundling happens on the host under Node whatever runtime the image uses, so a
// per-runtime matrix here would add cost that cannot differ.
//
// Usage: node scripts/build-image-smoke.mjs [--keep]

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { repoRoot, spliceVendorCopy, vendorLocalPackages } from "./lib/vendor-local-packages.mjs";

const projectDir = path.join(repoRoot, "packages/test-support/fixtures/build-project/apps/app");
const configPath = path.join(projectDir, "langgraph.json");
const artifactDir = path.join(projectDir, ".skein", "build");
const manifestPath = path.join(artifactDir, "package.json");
const skeinCli = path.join(repoRoot, "packages/cli/dist/index.js");
const tag = "skein-build-smoke";
let runningContainer;

const flags = new Set(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => arg.slice(2)),
);

const failures = [];
let checks = 0;

function check(label, condition, detail) {
  checks += 1;
  console.log(`  ${condition ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures.push(detail ? `${label} — ${detail}` : label);
}

/**
 * Point the artifact's own manifest at the vendored tarballs, so the image installs *this commit*
 * rather than the published `skein-js` the artifact pins — which does not exist yet on a release
 * commit, and would otherwise make this job fail for a reason that has nothing to do with the build.
 */
function useVendoredPackages() {
  const vendored = vendorLocalPackages(path.join(artifactDir, "vendor"), "tarball");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.dependencies["skein-js"] = `file:vendor/${vendored.get("skein-js")}`;
  manifest.dependencies["@skein-js/local"] = `file:vendor/${vendored.get("@skein-js/local")}`;
  manifest.dependencies["@langchain/langgraph-checkpoint-sqlite"] = "~1.0.4";
  // Every other `@skein-js/*` is reached through `skein-js`'s own published cross-references; an
  // override is what redirects them at the local tarball.
  manifest.overrides = Object.fromEntries(
    [...vendored.keys()]
      .filter((name) => !["skein-js", "@skein-js/local"].includes(name))
      .map((name) => [name, `file:vendor/${vendored.get(name)}`]),
  );
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  spliceVendorCopy(path.join(artifactDir, "Dockerfile"));
  return vendored;
}

function cleanup() {
  if (runningContainer) spawnSync("docker", ["rm", "-f", runningContainer], { stdio: "ignore" });

  if (flags.has("keep")) {
    console.log(`\n--keep: left image ${tag} and ${artifactDir} in place.`);
    return;
  }

  spawnSync("docker", ["rmi", "-f", tag], { stdio: "ignore" });
  rmSync(path.join(projectDir, ".skein"), { recursive: true, force: true });
  rmSync(path.join(projectDir, "node_modules"), { recursive: true, force: true });
}

async function verifyPostgresImage() {
  const network = `skein-build-postgres-${randomUUID()}`;
  const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  const remove = (...args) => spawnSync("docker", args, { stdio: "ignore" });
  let postgres;
  let app;
  docker("network", "create", network);

  try {
    postgres = docker(
      "run",
      "-d",
      "--network",
      network,
      "--network-alias",
      "postgres",
      "-e",
      "POSTGRES_PASSWORD=skein",
      "pgvector/pgvector:pg16",
    );
    let postgresReady = false;

    for (let attempt = 0; attempt < 80; attempt++) {
      const probe = remove("exec", postgres, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");

      if (probe.status === 0) {
        postgresReady = true;
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!postgresReady) throw new Error(`PostgreSQL failed to start: ${docker("logs", postgres)}`);
    app = docker(
      "run",
      "-d",
      "--network",
      network,
      "-p",
      "127.0.0.1::8123",
      "-e",
      "POSTGRES_URI=postgresql://postgres:skein@postgres:5432/postgres",
      tag,
    );
    const url = `http://${docker("port", app, "8123")}`;
    let ready = false;

    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        if ((await fetch(`${url}/ok`)).ok) {
          ready = true;
          break;
        }
      } catch {
        // The image may still be applying migrations.
      }

      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    if (!ready) throw new Error(`PostgreSQL image failed to start: ${docker("logs", app)}`);
    const submitted = await fetch(`${url}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        assistant_id: "agent",
        input: { messages: [{ role: "user", content: "built PostgreSQL artifact" }] },
      }),
    });
    if (!submitted.ok) throw new Error(await submitted.text());
    const run = await submitted.json();

    const response = await fetch(`${url}/threads/${run.thread_id}/runs/${run.run_id}/stream`, {
      signal: AbortSignal.timeout(10_000),
    });
    check(
      "generated command queues a run and replays it with only POSTGRES_URI",
      response.ok && (await response.text()).includes("built PostgreSQL artifact"),
    );

    // The app and the packed consumer have different graphs. Give the consumer its own queue.
    docker("exec", postgres, "createdb", "-U", "postgres", "packed_consumer");
    execFileSync(
      "docker",
      [
        "exec",
        "-e",
        "POSTGRES_URI=postgresql://postgres:skein@postgres:5432/packed_consumer",
        app,
        "node",
        "--input-type=module",
        "-e",
        String.raw`
      import assert from "node:assert/strict";
      import { Annotation, StateGraph } from "@langchain/langgraph";
      import { createProtocolRuntime } from "@skein-js/agent-protocol";
      import { embedPostgresGraphs } from "@skein-js/runtime";

      assert.equal(process.env.REDIS_URI, undefined);
      const graph = new StateGraph(Annotation.Root({ result: Annotation() }))
        .addNode("work", () => ({ result: "packed-embedding" }))
        .addEdge("__start__", "work").addEdge("work", "__end__").compile();
      const embedded = await embedPostgresGraphs({ "packed-consumer": graph });
      const runtime = createProtocolRuntime(embedded.deps);
      try {
        await runtime.service.assistants.registerGraphAssistants();
        runtime.worker.start();
        const thread = await runtime.service.threads.create();
        const run = await runtime.service.runs.createBackground(thread.thread_id, {
          assistant_id: "packed-consumer", input: { result: "before" }, stream_mode: ["values"],
        });
        const frames = [];
        for await (const frame of embedded.deps.bus.subscribe(run.run_id)) frames.push(frame);
        assert.equal(frames.at(-1).data.result, "packed-embedding");
      } finally {
        await runtime.worker.stop();
        await embedded.dispose();
      }
    `,
      ],
      { stdio: "inherit", timeout: 30000 },
    );
    check("packed embedding consumer executes a PostgreSQL-only background run", true);
  } finally {
    if (app) remove("rm", "-f", app);
    if (postgres) remove("rm", "-f", postgres);
    remove("network", "rm", network);
  }
}

async function main() {
  console.log("\n=== build smoke: skein build → docker build ===\n");

  if (!existsSync(skeinCli)) {
    throw new Error(`${skeinCli} is missing — run \`nx run-many -t build\` first`);
  }

  rmSync(path.join(projectDir, ".skein"), { recursive: true, force: true });

  // The fixture declares its own dependencies and is not a workspace package, so the root install
  // never touches it. Exact-pinned in its package.json, so this needs no lockfile to be repeatable.
  console.log("installing the fixture's own dependencies");
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--no-package-lock"], {
    cwd: projectDir,
    stdio: "inherit",
  });

  // `--artifact-only` stops before Docker, which is what lets the vendored packages be spliced in.
  console.log("bundling the fixture project with `skein build --artifact-only`");
  execFileSync("node", [skeinCli, "build", "-c", configPath, "--artifact-only"], {
    stdio: "inherit",
  });

  // The assertion issue #6 was missing. Checked here as well as inside the image so a failure names
  // its cause, instead of surfacing as an opaque `ERR_MODULE_NOT_FOUND` minutes into a docker build —
  // which is why it *stops* rather than recording a failure and building the image anyway.
  const pinned = JSON.parse(readFileSync(manifestPath, "utf8")).dependencies ?? {};
  check(
    "the artifact pins `date-fns`, reachable only through a graph import",
    typeof pinned["date-fns"] === "string",
    `pinned: ${Object.keys(pinned).join(", ")}`,
  );

  if (failures.length > 0) {
    console.log(`\n${checks - failures.length}/${checks} checks passed`);
    process.exitCode = 1;
    return;
  }

  console.log("vendoring local packages into the artifact");
  const vendored = useVendoredPackages();
  check(`vendored ${vendored.size} local packages`, vendored.size > 0);

  console.log(`building ${tag} (the graph compatibility probe runs inside this build)`);
  execFileSync("docker", ["build", "--progress=plain", "-t", tag, artifactDir], {
    stdio: "inherit",
  });
  check("the image builds, including the graph compatibility probe", true);

  runningContainer = execFileSync(
    "docker",
    [
      "run",
      "-d",
      "-p",
      "127.0.0.1::2024",
      "--entrypoint",
      "node",
      tag,
      "/app/node_modules/skein-js/dist/index.js",
      "start",
      "--store",
      "sqlite",
      "--queue",
      "sqlite",
      "--sqlite-path",
      "/tmp/compatibility.sqlite",
      "--host",
      "0.0.0.0",
      "--port",
      "2024",
    ],
    { encoding: "utf8" },
  ).trim();
  const binding = execFileSync("docker", ["port", runningContainer, "2024"], {
    encoding: "utf8",
  }).trim();

  const url = `http://${binding}`;
  let ready = false;

  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if ((await fetch(`${url}/ok`)).ok) {
        ready = true;
        break;
      }
    } catch {
      // The server may still be starting.
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  if (!ready)
    throw new Error(
      `Production image did not start: ${execFileSync("docker", ["logs", runningContainer], { encoding: "utf8" })}`,
    );
  check(
    "production image serves the compiled custom application",
    (await (await fetch(`${url}/custom-app`)).text()) === "compiled custom app",
  );
  const bootstrap = await fetch(`${url}/ui/agent`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "card" }),
  });

  const html = await bootstrap.text();
  check(
    "production image serves the compiled UI bootstrap",
    bootstrap.ok && html.includes("__LGUI_agent.render"),
  );
  const source = /<script src="([^"]+)"/.exec(html)?.[1];
  check(
    "production image serves the compiled UI asset",
    Boolean(source) && (await fetch(source)).ok,
  );
  const spec = await (await fetch(`${url}/openapi.json`)).json();
  check(
    "production image exposes actual route discovery",
    Boolean(spec.paths["/threads/{thread_id}/stream/events"]) &&
      Boolean(spec.paths["/threads/{thread_id}/storage"]),
  );
  check(
    "production image serves offline API docs",
    (await (await fetch(`${url}/docs`)).text()).includes("Skein Agent Server API"),
  );
  const completed = await fetch(`${url}/runs/wait`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      assistant_id: "agent",
      input: { messages: [{ role: "user", content: "search the built artifact" }] },
    }),
  });
  check("production image executes a run before searching", completed.ok);
  const searched = await fetch(`${url}/runs/search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "success", assistant_id: "agent", limit: 1 }),
  });

  const found = await searched.json();
  check(
    "production image serves driver-backed run search and its generated contract",
    searched.ok &&
      found.length === 1 &&
      !Object.hasOwn(found[0], "kwargs") &&
      !Object.hasOwn(found[0], "result") &&
      Boolean(spec.paths["/runs/search"]),
  );

  // Relaunch the built artifact inside the image with docs-only and legacy metadata controls.
  // This probes the generated production launcher's config path without rebuilding or source files.
  execFileSync(
    "docker",
    [
      "exec",
      runningContainer,
      "node",
      "--input-type=module",
      "-e",
      String.raw`
    import assert from 'node:assert/strict';
    import {readFile,writeFile,cp,symlink} from 'node:fs/promises';
    import {spawn} from 'node:child_process';
    // The production image runs as an unprivileged user; keep the original artifact read-only.
    const work='/tmp/skein-docs-artifact';
    await cp('/app',work,{recursive:true,filter:source=>source!=='/app/node_modules' && source!=='/app/vendor'});
    await symlink('/app/node_modules',work+'/node_modules','dir');
    const original=JSON.parse(await readFile(work+'/langgraph.json','utf8'));
    for(const flags of [{disable_docs:true},{disable_meta:true}]) {
      await writeFile(work+'/docs-control.json',JSON.stringify({...original,http:{...original.http,...flags}}));
      const child=spawn(process.execPath,['/app/node_modules/skein-js/dist/index.js','start','-c',work+'/docs-control.json','--store','sqlite','--queue','sqlite','--sqlite-path','/tmp/docs-control.sqlite','--host','127.0.0.1','--port','2025'],{stdio:['ignore','pipe','pipe']});
      let output='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>output+=chunk);
      const closed=new Promise(resolve=>child.once('exit',resolve));
      try {
        let ready=false;
        for(let i=0;i<100;i++) {
          if(child.exitCode!==null) throw Error(output);
          try {if((await fetch('http://127.0.0.1:2025/ok')).ok){ready=true;break;}}catch{}
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        assert(ready,output);
        for(const path of ['/docs','/openapi.json']) assert.equal((await fetch('http://127.0.0.1:2025'+path)).status,404);
        assert.equal((await fetch('http://127.0.0.1:2025/info')).status,flags.disable_meta?404:200);
        assert.equal((await fetch('http://127.0.0.1:2025/metrics')).status,flags.disable_meta?404:501);
      } finally {
        child.kill('SIGTERM');const killer=setTimeout(()=>child.kill('SIGKILL'),10000);await closed;clearTimeout(killer);
      }
    }
  `,
    ],
    { stdio: "inherit", timeout: 120000 },
  );
  check("production artifact retains independent docs and legacy meta controls", true);

  execFileSync("docker", [
    "exec",
    runningContainer,
    "sh",
    "-c",
    "test ! -e /app/src/ui.tsx && test ! -e /app/src/http-app.ts",
  ]);
  check("production image needs no source files", true);
  await verifyPostgresImage();

  console.log(`\n${checks - failures.length}/${checks} checks passed`);
  if (failures.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(`\nbuild smoke failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  cleanup();
}
