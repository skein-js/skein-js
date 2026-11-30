// Vendor publishable workspace packages into a build context, so an image built from
// *unpublished* sources installs this commit instead of the last release from npm.
//
// Shared by `runtime-image-smoke.mjs` (serving behaviour, three runtimes) and
// `build-image-smoke.mjs` (a real `skein build`, Node only). Extracted so the two cannot drift on the
// one thing that is genuinely fiddly here — see the form trade-off below.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

const run = (file, argv, options = {}) =>
  execFileSync(file, argv, { encoding: "utf8", stdio: "pipe", ...options });

const productionDependencyFields = ["dependencies", "peerDependencies", "optionalDependencies"];

function findWorkspacePackages() {
  const packages = new Map();

  for (const dir of readdirSync(path.join(repoRoot, "packages"))) {
    const packageDir = path.join(repoRoot, "packages", dir);
    let manifest;

    try {
      manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
    } catch {
      continue;
    }

    if (!manifest.private) packages.set(manifest.name, { packageDir, manifest });
  }

  return packages;
}

function collectProductionPackages(packages, entryName) {
  const selected = new Map();
  const pending = new Set([entryName]);

  for (const name of pending) {
    const entry = packages.get(name);
    if (!entry) continue;
    selected.set(name, entry);

    for (const field of productionDependencyFields) {
      for (const dependency of Object.keys(entry.manifest[field] ?? {})) {
        if (
          field === "peerDependencies" &&
          entry.manifest.peerDependenciesMeta?.[dependency]?.optional
        )
          continue;
        if (packages.has(dependency)) pending.add(dependency);
      }
    }
  }

  return selected;
}

/**
 * Vendor publishable workspace packages into `vendorDir`. Returns a Map of package name → entry.
 *
 * **There is no single form that works on all three runtimes**, which is itself a finding worth
 * keeping:
 *
 * - **Tarballs** (`npm`, `bun`): the install drops devDependencies and root `overrides` reach inside,
 *   so the packages resolve each other locally. `deno install` instead symlinks `node_modules/skein-js`
 *   *at the .tgz file*, and the container dies with `Not a directory (os error 20)`.
 * - **Workspace members** (`deno`): Deno links `file:` directories without installing their
 *   dependencies. Declaring the extracted packages as workspace members lets Deno resolve both the
 *   local packages and their registry dependencies. Include only the CLI's production dependencies
 *   because Deno installs dependencies for every workspace member.
 *
 * `pnpm pack` rewrites `workspace:*` to a concrete version, which is why either form needs the
 * cross-references repaired — left alone they resolve from the registry.
 */
export function vendorLocalPackages(vendorDir, form) {
  mkdirSync(vendorDir, { recursive: true });
  const vendored = new Map();
  const packages = findWorkspacePackages();

  const selected =
    form === "workspace" ? collectProductionPackages(packages, "skein-js") : packages;

  for (const [name, { packageDir }] of selected) {
    const before = new Set(readdirSync(vendorDir));
    run("pnpm", ["pack", "--pack-destination", vendorDir], { cwd: packageDir });
    const tarball = readdirSync(vendorDir).find((file) => !before.has(file));
    if (!tarball) throw new Error(`pnpm pack produced nothing for ${name}`);

    if (form === "tarball") {
      vendored.set(name, tarball);
      continue;
    }

    const target = path.join(vendorDir, path.basename(tarball, ".tgz"));
    mkdirSync(target, { recursive: true });
    // --strip-components=1 drops the `package/` prefix every npm tarball carries.
    run("tar", ["-xzf", path.join(vendorDir, tarball), "-C", target, "--strip-components=1"]);
    rmSync(path.join(vendorDir, tarball));
    vendored.set(name, path.basename(target));
  }

  if (form === "workspace") {
    for (const dir of vendored.values()) {
      const manifestPath = path.join(vendorDir, dir, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      delete manifest.devDependencies;

      for (const field of productionDependencyFields) {
        const deps = manifest[field];
        if (!deps) continue;

        for (const name of Object.keys(deps)) {
          if (vendored.has(name)) deps[name] = "workspace:*";
        }
      }

      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
  }

  return vendored;
}

/**
 * Splice `COPY vendor ./vendor` into a generated Dockerfile, just ahead of its dependency install.
 *
 * The generated Dockerfile installs from `package.json` alone before copying the artifact, so the
 * pinned deps cache independently of the graphs. That layer ordering is right for the real thing —
 * which installs from a registry — but a `file:` spec has to exist at install time. This is the ONE
 * way a smoked image differs from a user's; everything else about it is the generated output verbatim.
 */
export function spliceVendorCopy(dockerfilePath) {
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  const anchor = "COPY package.json ./";

  if (!dockerfile.includes(anchor)) {
    throw new Error(`generated Dockerfile no longer contains "${anchor}" — update this splice`);
  }

  writeFileSync(dockerfilePath, dockerfile.replace(anchor, `${anchor}\nCOPY vendor ./vendor`));
}
