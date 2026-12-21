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

    const combined = join(exec, "combined.log");
    assert.ok(existsSync(combined), `the supervisor produced no log: ${run.stderr}`);
    assert.equal(readFileSync(combined, "utf8"), "supervisor-ok\n");
    const exit = JSON.parse(readFileSync(join(exec, "exit.json"), "utf8")) as { exitCode: number | null };
    assert.equal(exit.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
