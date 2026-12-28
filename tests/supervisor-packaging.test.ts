// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { testShell } from "./helpers.ts";

const core = fileURLToPath(new URL("../src/core", import.meta.url));

function supervisorModules(directory: string): string[] {
  const modules: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) modules.push(...supervisorModules(path));
    else if (entry.name.endsWith(".mjs")) modules.push(path);
  }
  return modules;
}

test("the plain-JavaScript supervisors import no TypeScript", () => {
  const offenders: string[] = [];
  for (const path of supervisorModules(core)) {
    const source = readFileSync(path, "utf8");
    for (const match of source.matchAll(/["'](\.\.?\/[^"']+\.ts)["']/g)) {
      offenders.push(`${relative(core, path)} imports ${match[1]}`);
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
  for (const path of supervisorModules(core)) {
    const target = join(dir, relative(core, path));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
  }
  const exec = join(root, "exec");
  mkdirSync(exec);
  try {
    const run = spawnSync(
      process.execPath,
      [join(dir, "supervisor", "pipe-supervisor.mjs"), exec, testShell(), JSON.stringify(["-c", "echo supervisor-ok"]), "0", "65536"],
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
