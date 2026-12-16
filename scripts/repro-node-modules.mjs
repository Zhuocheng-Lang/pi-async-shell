// A supervisor in an installed package never reaches its command.
//
// The supervisors are started with a bare `node`, from the path the package was
// installed at, which is always under `node_modules`. Node refuses to strip
// TypeScript there, so a supervisor that imports a `.ts` module dies before it
// opens a log or writes an exit record. From a source checkout the same import
// resolves, which is why the test suite never saw it.
//
// This reproduces the installed layout: the package is copied to
// `<tmp>/node_modules/pi-async-shell`, and the supervisor is run from there with
// whatever `node` is on PATH. Nothing else about it is simulated.
//
//   node scripts/repro-node-modules.mjs [path-to-package]
//
// The path defaults to this repository. Pass an unpacked release tarball to see
// the published behaviour, e.g. `npm pack pi-async-shell@0.2.8` then
// `node scripts/repro-node-modules.mjs package`.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
if (!existsSync(join(source, "src", "core", "pipe-supervisor.mjs"))) {
  console.error(`not a pi-async-shell package: ${source}`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "pi-async-shell-repro-"));
const installed = join(root, "node_modules", "pi-async-shell");
const exec = join(root, "exec");
cpSync(source, installed, {
  recursive: true,
  // A package manager that links its store would otherwise leave the copy
  // pointing at a path outside `node_modules`, which is the one thing this
  // repro has to reproduce.
  dereference: true,
  filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
});
mkdirSync(exec);

try {
  const run = spawnSync(
    process.execPath,
    [join(installed, "src", "core", "pipe-supervisor.mjs"), exec, "/bin/sh", JSON.stringify(["-c", "echo repro-ok"]), "0", "65536"],
    { encoding: "utf8", timeout: 20000 },
  );

  const combined = join(exec, "combined.log");
  const exitRecord = join(exec, "exit.json");
  const log = existsSync(combined) ? readFileSync(combined, "utf8") : "";
  const sealed = existsSync(exitRecord) ? JSON.parse(readFileSync(exitRecord, "utf8")) : undefined;

  console.log(`package:  ${source}`);
  console.log(`installed: ${installed}`);
  console.log(`command:  echo repro-ok`);
  console.log(`log:      ${JSON.stringify(log)}`);
  console.log(`exit:     ${JSON.stringify(sealed)}`);

  // The supervisor SIGKILLs itself once the outcome is sealed, so its own exit
  // status is meaningless. The records it leaves are the result.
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