/*
 * Copyright (c) 2026 Aergic Labs, LLC
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * Build a vendor-specific VSIX.
 * Usage: node scripts/build-vsix.mjs --target=kiro|vscodium
 *
 * Builds the esbuild bundle in the working tree, then assembles the VSIX in a
 * temp directory so the working tree's package.json is never mutated.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");

// Sections shared from README.md (delimited by <!-- BEGIN:name --> ... 
// <!-- END:name -->). Substituted into vendor READMEs at package time so
// shared content lives once in README.md.
const readmeSections = (() => {
  const src = fs.readFileSync(path.join(root, "README.md"), "utf-8");
  const sections = {};
  const re = /<!-- BEGIN:(\S+) -->\r?\n([\s\S]*?)<!-- END:\1 -->/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    sections[m[1]] = m[2].replace(/\n$/, "");
  }
  return sections;
})();

/**
 * Strip items declared in __strip from the merged package.json.
 *
 * - contributes: true      delete the whole contributes block
 * - commands: [...]        remove those command contributions and menu entries
 * - activationEvents: [...] remove those activation events
 * - configuration: [...]   remove those configuration property keys
 */
function stripFromMerged(merged, strip) {
  if (strip.contributes === true) {
    delete merged.contributes;
  }

  const strippedCommands = new Set(strip.commands ?? []);

  if (strippedCommands.size > 0 && merged.contributes?.commands) {
    merged.contributes.commands = merged.contributes.commands.filter(
      (c) => !strippedCommands.has(c.command),
    );
  }

  // Also strip menu entries that reference stripped commands.
  if (strippedCommands.size > 0 && merged.contributes?.menus) {
    for (const menuKey of Object.keys(merged.contributes.menus)) {
      const entries = merged.contributes.menus[menuKey];
      if (Array.isArray(entries)) {
        merged.contributes.menus[menuKey] = entries.filter(
          (e) => !strippedCommands.has(e.command),
        );
      }
    }
  }

  if (strip.activationEvents && merged.activationEvents) {
    const events = new Set(strip.activationEvents);
    merged.activationEvents = merged.activationEvents.filter(
      (e) => !events.has(e),
    );
  }

  if (strip.configuration && merged.contributes?.configuration?.properties) {
    for (const key of strip.configuration) {
      delete merged.contributes.configuration.properties[key];
    }
  }
}

function expandSections(text) {
  return text.replace(/\{\{section:(\S+)\}\}/g, (_match, name) => {
    const content = readmeSections[name];
    if (content === undefined) {
      throw new Error(`MISSING section "${name}" in README.md`);
    }
    return content;
  });
}

// Staging dir lives in the OS temp dir, not the project root, so a
// killed run can't orphan an `artizo-pack-*` dir into the worktree.
// Sweep both the project root (legacy 0.2.0 used `.artizo-pack-*` in
// root) and os.tmpdir() (current builds stage there as
// `artizo-pack-*` without a dot) so orphans from killed runs are
// cleaned up on the next build.
const sweepDir = (dir, label) => {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith("artizo-pack-") && !name.startsWith(".artizo-pack-"))
      continue;
    const p = path.join(dir, name);
    try {
      fs.rmSync(p, { recursive: true, force: true });
      console.log(`Removed stale ${label} staging dir ${name}`);
    } catch {
      // best effort
    }
  }
};
sweepDir(root, "root");
sweepDir(os.tmpdir(), "tmp");

// Track the staging dir so signal handlers can clean it up if the
// process is interrupted before the `finally` block runs.
let stageDir;
const cleanup = () => {
  if (stageDir) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    stageDir = undefined;
  }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(sig, () => {
    cleanup();
    process.exit(130);
  });
}

const target = process.argv
  .find((a) => a.startsWith("--target="))
  ?.split("=")[1];
if (
  !target ||
  (target !== "kiro" && target !== "vscodium")
) {
  console.error(
    "Usage: node scripts/build-vsix.mjs --target=kiro|vscodium",
  );
  process.exit(1);
}

const basePkgPath = path.join(root, "package.json");
const vendorDir = path.join(root, "vendor", target);
const vendorPkgPath = path.join(vendorDir, "package.json");

// Read version from package.json
const basePkg = JSON.parse(fs.readFileSync(basePkgPath, "utf-8"));
const version = basePkg.version;

// Remove any old VSIX for this target
const outFile = `artizo-${target}-${version}.vsix`;
const outPath = path.join(root, outFile);
for (const f of fs.readdirSync(root)) {
  if (
    f.startsWith(`artizo-${target}-`) &&
    f.endsWith(".vsix") &&
    f !== outFile
  ) {
    fs.unlinkSync(path.join(root, f));
    console.log(`Removed old ${f}`);
  }
}
if (fs.existsSync(outPath)) {
  fs.unlinkSync(outPath);
  console.log(`Removed old ${outFile}`);
}

try {
  // Clean stale bundles from previous builds
  const distDir = path.join(root, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  for (const f of fs.readdirSync(distDir)) {
    if (f.startsWith("extension-") && f.endsWith(".js")) {
      fs.unlinkSync(path.join(distDir, f));
    }
  }

  // Strip CR from scripts that must have LF endings for Unix containers
  for (const f of ["tools/setup.sh", "tools/relay.js"]) {
    const fp = path.join(root, f);
    if (fs.existsSync(fp)) {
      let content = fs.readFileSync(fp, "utf-8");
      if (content.includes("\r")) {
        content = content.replace(/\r/g, "");
        fs.writeFileSync(fp, content, "utf-8");
        console.log(`  Normalized ${f} to LF`);
      }
    }
  }

  console.log(`Building for ${target}...`);
  execSync("node esbuild.config.mjs", {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, TARGET: target },
  });

  console.log("Downloading busybox...");
  execSync("node scripts/download-busybox.mjs", {
    cwd: root,
    stdio: "inherit",
  });

  // Assemble in temp directory

  stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "artizo-pack-"));
  console.log(`Packaging in ${stageDir}...`);

  // Merge vendor package.json over base
  const vendorOverride = JSON.parse(fs.readFileSync(vendorPkgPath, "utf-8"));
  const stripSpec = vendorOverride.__strip;
  delete vendorOverride.__strip;
  const merged = { ...basePkg, ...vendorOverride };
  delete merged.scripts;
  delete merged.devDependencies;

  // Strip items declared in __strip from the merged package.json. Lets a
  // vendor build remove base contributions that do not apply to it.
  if (stripSpec) {
    stripFromMerged(merged, stripSpec);
  }

  // Generate vendor README: each target ships its own vendor README at
  // vendor/<target>/README.md; both expand {{section:name}} from README.md.
  let readme = fs.readFileSync(path.join(vendorDir, "README.md"), "utf-8");
  readme = expandSections(readme);

  // Copy project files, skipping dirs that .vscodeignore would exclude anyway
  // and skipping node_modules (huge, not packaged). Staging lives outside the
  // root now, so no prefix match is needed; the path guard is belt-and-suspenders.
  const SKIP = new Set([
    "node_modules",
    "vendor",
    ".git",
    "plans",
    "coverage",
    "dist/meta.json",
  ]);
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const name = entry.name;
    if (SKIP.has(name)) continue;
    if (name.startsWith(".artizo-pack-")) continue;
    if (name.startsWith("package.json.bak") || name.endsWith(".vsix")) continue;
    if (name.toLowerCase() === "readme.md") continue;
    const src = path.join(root, name);
    const dest = path.join(stageDir, name);
    if (entry.isDirectory()) {
      fs.cpSync(src, dest, { recursive: true });
    } else {
      fs.copyFileSync(src, dest);
    }
  }

  fs.writeFileSync(path.join(stageDir, "README.md"), readme);

  // Write merged package.json after copy so it replaces the root one
  fs.writeFileSync(
    path.join(stageDir, "package.json"),
    JSON.stringify(merged, null, 2) + "\n",
  );

  // dist/ is gitignored and not per-branch, so a build of a different branch
  // can leave outputs here that do not belong in this package. Keep only the
  // files this build produces.
  const keepDist = new Set(["extension/extension.js", "relay-daemon.cjs"]);
  const prune = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        prune(full, rel);
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } else if (!keepDist.has(rel)) {
        fs.unlinkSync(full);
      }
    }
  };
  prune(path.join(stageDir, "dist"), "");

  // Package. Run the repo's own vsce: `npx vsce` from the staging dir
  // (outside the repo) has no node_modules to resolve and downloads a
  // deprecated vsce.
  const vsceBin = path.join(
    root,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "vsce.cmd" : "vsce",
  );
  execSync(
    `"${vsceBin}" package --no-dependencies --allow-missing-repository --allow-star-activation -o "${outPath}"`,
    {
      cwd: stageDir,
      stdio: "inherit",
    },
  );

  console.log(`Done: ${outFile}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  cleanup();
}
