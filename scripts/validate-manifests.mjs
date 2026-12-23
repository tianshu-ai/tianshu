// Validate every plugin manifest against the same parser the server uses.
//
// The manifest schema is implicit: a field named `type` instead of `kind`,
// or a tool listed in the module but missing from contributes.tools, fails
// only at load time — which means a plugin silently goes to `failed` and
// the mistake surfaces later, in a running system, with a message that
// points at the plugin rather than at the manifest.
//
// Run by `npm run sync:plugins` and by the root build, so the same parse
// that will happen at runtime happens first, in the build.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const pluginsDir = path.join(repoRoot, "plugins");

/** Load the server's manifest parser. Returns null if the build is absent. */
async function loadParser() {
  const candidates = [
    path.join(repoRoot, "packages", "server", "dist", "core", "plugins", "manifest.js"),
    path.join(repoRoot, "packages", "server", "src", "core", "plugins", "manifest.ts"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const mod = await import(pathToFileURL(p).href);
      if (typeof mod.parseManifest === "function") return mod.parseManifest;
    } catch {
      // Try the next candidate; the caller reports unavailability.
    }
  }
  return null;
}

/** Problems the parser cannot see because they are cross-file. */
function checkToolDeclarations(manifest, id) {
  const issues = [];
  const declared = new Map(
    (manifest.contributes?.tools ?? []).map((t) => [t.id, t.module]),
  );

  // Every declared module must be exported by the plugin's server entry.
  // The registry skips a tool whose module is missing and logs a warning;
  // the tool then simply does not exist for the agent.
  const distEntry = path.join(pluginsDir, id, "dist", "server.js");
  const srcEntry = path.join(pluginsDir, id, "src", "server.ts");
  const entryPath = fs.existsSync(distEntry) ? distEntry : srcEntry;
  if (fs.existsSync(entryPath)) {
    let text = "";
    try {
      text = fs.readFileSync(entryPath, "utf-8");
    } catch {
      text = "";
    }
    if (text) {
      for (const t of manifest.contributes?.tools ?? []) {
        if (!t.module) {
          issues.push(`tools["${t.id}"] has no "module"`);
          continue;
        }
        // The export name appears either as `Name:` in the tools object or
        // as a quoted key; both shapes exist across plugins.
        const pattern = new RegExp(`\\b${t.module}\\b`);
        if (!pattern.test(text)) {
          issues.push(
            `tools["${t.id}"] names module "${t.module}", which ${path.basename(entryPath)} never exports`,
          );
        }
      }
    }
  }

  // Every route handler must also resolve, or the route 404s at call time.
  for (const r of manifest.contributes?.apiRoutes ?? []) {
    if (!r.handler) issues.push(`apiRoutes ${r.method} ${r.path} has no handler`);
  }

  return issues;
}

const parseManifest = await loadParser();
if (!parseManifest) {
  console.warn(
    "[validate-manifests] server build not found — skipping manifest validation " +
      "(run `npm run build -w packages/server` first for full coverage)",
  );
  process.exit(0);
}

if (!fs.existsSync(pluginsDir)) process.exit(0);

const ids = fs
  .readdirSync(pluginsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !d.name.startsWith("_"))
  .map((d) => d.name)
  .sort();

let failures = 0;
let checked = 0;

for (const id of ids) {
  const file = path.join(pluginsDir, id, "manifest.json");
  if (!fs.existsSync(file)) continue;
  checked++;

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    console.error(`✗ ${id}: manifest.json is not valid JSON — ${err.message}`);
    failures++;
    continue;
  }

  let manifest;
  try {
    manifest = parseManifest(raw);
  } catch (err) {
    console.error(`✗ ${id}: ${err.message}`);
    failures++;
    continue;
  }

  const issues = checkToolDeclarations(manifest, id);
  if (issues.length > 0) {
    console.error(`✗ ${id}:`);
    for (const issue of issues) console.error(`    ${issue}`);
    failures++;
    continue;
  }

  console.log(`✓ ${id}`);
}

if (failures > 0) {
  console.error(
    `\n[validate-manifests] ${failures} of ${checked} manifest(s) failed validation. ` +
      `Fix these before building — the server would reject them at load time.`,
  );
  process.exit(1);
}

console.log(`[validate-manifests] ${checked} manifest(s) valid`);
