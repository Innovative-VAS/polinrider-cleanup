import { test, after } from "node:test";
import assert from "node:assert/strict";
import { scanRepo } from "../src/scanner.js";
import { analyzeHiddenPayload, localNodeTargets } from "../src/signatures.js";
import { makeRepo, cleanupAll, LEGIT_CONFIG, infectedConfig, ORIGINAL_PAYLOAD } from "./helpers.js";

after(cleanupAll);

// Synthetic stand-in with the SHAPE of the 2026-12 wave. Not real malware: inert text.
const HEX_TABLE = Array.from({ length: 12 }, (_, i) => `'${(0xabcdef00 + i).toString(16)}'`).join(",");
const FAKE_BLOB = `var z='-1';function f(){var a=[${HEX_TABLE}];return a;}//${"q".repeat(2500)};(global,require);`;
const DECOY = `'use strict';\nconst x = 1;\nexport default { x };`;
// the padding sits on the SAME line as the last real statement
const hidden = (decoy = DECOY, pad = "\t".repeat(300), blob = FAKE_BLOB) => `${decoy}${pad}${blob}\n`;

const ids = (r) => r.findings.map((f) => f.id);
const byId = (r, id) => r.findings.find((f) => f.id === id);

test("extensionless loader with padded hidden payload → confirmed, infected, manual review", async () => {
  const repo = await makeRepo({ "apps/web/init": hidden(), "apps/web/package.json": "{}" });
  const r = await scanRepo(repo);
  const f = byId(r, "js.hidden-payload");
  assert.ok(f, "hidden payload must be found even without a known signature or extension");
  assert.equal(f.file, "apps/web/init");
  assert.equal(f.contentConfirmed, true);
  assert.equal(f.action, "manual-review");
  assert.equal(r.severity, "infected");
});

test("payload appended to a config file after the last export is found exactly once", async () => {
  // The structural (position/capability/form) detector owns JS files and reports
  // this first; the padding detector must then stay silent on the same file.
  const repo = await makeRepo({ "tailwind.config.js": hidden(LEGIT_CONFIG.trimEnd()) });
  const r = await scanRepo(repo);
  const js = r.findings.filter((f) => f.category === "js" && f.file === "tailwind.config.js");
  assert.equal(js.length, 1, `expected one js finding, got ${JSON.stringify(js.map((f) => f.id))}`);
  assert.notEqual(r.severity, "clean");
});

test("package.json script that runs the hidden loader is flagged (any workspace)", async () => {
  const repo = await makeRepo({
    "apps/web/initiate": hidden(),
    "apps/web/package.json": JSON.stringify({ scripts: { dev: "node initiate && next dev" } }),
  });
  const r = await scanRepo(repo);
  const f = byId(r, "package.script.runs-hidden-payload");
  assert.ok(f);
  assert.equal(f.file, "apps/web/package.json");
  assert.equal(f.contentConfirmed, true);
});

test("extensionless local file run by a script, but clean → review-only, not infected", async () => {
  const repo = await makeRepo({
    "tools/gen": "#!/usr/bin/env node\nconsole.log('hi');\n",
    "package.json": JSON.stringify({ scripts: { gen: "node tools/gen" } }),
  });
  const r = await scanRepo(repo);
  assert.ok(ids(r).includes("package.script.runs-extensionless-file"));
  assert.equal(r.hasContentConfirmed, false);
  assert.equal(r.severity, "suspicious");
});

test("padding without a loader fingerprint is low confidence and never 'infected'", async () => {
  const repo = await makeRepo({ "src/a.js": `const a = 1;${" ".repeat(60)}${"b".repeat(2500)}\n` });
  const r = await scanRepo(repo);
  const f = byId(r, "js.hidden-payload");
  assert.ok(f);
  assert.equal(f.confidence, "low");
  assert.equal(f.contentConfirmed, false);
  assert.equal(r.severity, "suspicious");
});

test("no false positives: padded markdown table, normal node scripts, minified-like long line", async () => {
  const table = `| a${" ".repeat(60)}| ${"b".repeat(2100)} |\n`.repeat(5); // matches the shape rule; only the .md exemption keeps it clean
  const repo = await makeRepo({
    "docs/spec.md": table,
    "src/index.js": `export const a = 1;\n`,
    "src/long.js": `const s = "${"x".repeat(5000)}";\n`, // long but no padding run
    "package.json": JSON.stringify({ scripts: { dev: "node scripts/dev.mjs", build: "node ./build.js" } }),
    "scripts/dev.mjs": "console.log(1);\n",
    "build.js": "console.log(2);\n",
  });
  const r = await scanRepo(repo);
  assert.deepEqual(ids(r), []);
  assert.equal(r.severity, "clean");
});

test("known variants are not double-reported by the structural detector", async () => {
  const repo = await makeRepo({ "postcss.config.mjs": infectedConfig(ORIGINAL_PAYLOAD) });
  const r = await scanRepo(repo);
  assert.ok(ids(r).includes("js.payload.original"));
  assert.ok(!ids(r).includes("js.hidden-payload"));
});

test("analyzeHiddenPayload: reports line/column and ignores short lines", () => {
  const hit = analyzeHiddenPayload(`a\nb\n${hidden("const y = 2;")}`);
  assert.equal(hit.line, 3);
  assert.equal(hit.corroborated, true);
  assert.equal(analyzeHiddenPayload("const a = 1;\n".repeat(500)), null);
});

test("localNodeTargets parses chained commands and skips flags/urls/vars", () => {
  assert.deepEqual(localNodeTargets("node init && node initiate && turbo dev"), ["init", "initiate"]);
  assert.deepEqual(localNodeTargets("node -e 'x'"), []);
  assert.deepEqual(localNodeTargets("node --max-old-space-size=4096 ./scripts/a.mjs; echo ok"), ["./scripts/a.mjs"]);
  assert.deepEqual(localNodeTargets("node $FILE"), []);
  assert.deepEqual(localNodeTargets("next dev"), []);
});
