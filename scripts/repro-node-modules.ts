// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
if (!existsSync(join(source, "src", "core", "supervisor", "pipe-supervisor.mjs"))) {
  console.error(`not a pi-async-shell package: ${source}`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "pi-async-shell-repro-"));
const installed = join(root, "node_modules", "pi-async-shell");
const exec = join(root, "exec");
cpSync(source, installed, {
  recursive: true,

  dereference: true,
  filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
});
mkdirSync(exec);

try {
  const run = spawnSync(
    process.execPath,
    [join(installed, "src", "core", "supervisor", "pipe-supervisor.mjs"), exec, "/bin/sh", JSON.stringify(["-c", "echo repro-ok"]), "0", "65536"],
    { encoding: "utf8", timeout: 20000 },
  );

  const combined = join(exec, "combined.log");
  const exitRecord = join(exec, "exit.json");
  const log = existsSync(combined) ? readFileSync(combined, "utf8") : "";
  const sealed = existsSync(exitRecord)
    ? (JSON.parse(readFileSync(exitRecord, "utf8")) as { exitCode?: number | null })
    : undefined;

  console.log(`package:  ${source}`);
  console.log(`installed: ${installed}`);
  console.log(`command:  echo repro-ok`);
  console.log(`log:      ${JSON.stringify(log)}`);
  console.log(`exit:     ${JSON.stringify(sealed)}`);

  if (log === "repro-ok\n" && sealed?.exitCode === 0) {
    console.log("\nOK: the supervisor reached the command and sealed its outcome.");
    process.exit(0);
  }
  console.error("\nFAILED: the supervisor produced nothing.");
  if (run.stderr.trim()) console.error(run.stderr.trim());
  else console.error("it wrote nothing to stderr and nothing to the execution directory");
  process.exit(1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
