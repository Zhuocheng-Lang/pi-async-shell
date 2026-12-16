/**
 * The supervisors are started with a bare `node`, never through the host's
 * TypeScript loader, so they are plain JavaScript by contract.
 *
 * They used to import `identity.ts`. That resolves from a source checkout,
 * where Node strips the types, and fails from an installed package: Node
 * refuses to strip types under `node_modules`. The supervisor died on its first
 * import, before it opened a log or wrote an exit record, and the execution it
 * was supposed to own read `running` for as long as the handle existed. Every
 * test passed because every test ran from the checkout.
 *
 * These two tests hold the contract rather than the layout: one reads the
 * imports, the other runs a supervisor from a package-shaped directory that
 * contains nothing but `.mjs` files.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../src/core", import.meta.url));

test("the plain-JavaScript supervisors import no TypeScript", () => {
  const offenders: string[] = [];
  for (const name of readdirSync(core)) {
    if (!name.endsWith(".mjs")) continue;
    const source = readFileSync(join(core, name), "utf8");
    for (const match of source.matchAll(/["'](\.\.?\/[^"']+\.ts)["']/g)) {
      offenders.push(`${name} imports ${match[1]}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "these modules are loaded by `node` directly, so a TypeScript import cannot resolve: " + offenders.join(", "),
  );
});

test("a supervisor runs from an installed package layout", () => {
  const root = mkdtempSync(join(tmpdir(), "pas-installed-"));
  // The installed layout, minus the TypeScript: a `node_modules` path and only
  // the files a bare `node` can load. A `.ts` import has nowhere to resolve.
  const dir = join(root, "node_modules", "pi-async-shell", "src", "core");
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(core)) {
    if (name.endsWith(".mjs")) copyFileSync(join(core, name), join(dir, name));
  }
  const exec = join(root, "exec");
  mkdirSync(exec);
  try {
    const run = spawnSync(
      process.execPath,
      [join(dir, "pipe-supervisor.mjs"), exec, "/bin/sh", JSON.stringify(["-c", "echo supervisor-ok"]), "0", "65536"],
      { encoding: "utf8" },
    );
    // The supervisor SIGKILLs itself once the outcome is sealed, so its own
    // status says nothing. The records it leaves are the assertion.
    const combined = join(exec, "combined.log");
    assert.ok(existsSync(combined), `the supervisor produced no log: ${run.stderr}`);
    assert.equal(readFileSync(combined, "utf8"), "supervisor-ok\n");
    const exit = JSON.parse(readFileSync(join(exec, "exit.json"), "utf8")) as { exitCode: number | null };
    assert.equal(exit.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});