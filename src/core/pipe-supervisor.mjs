// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn } from "node:child_process";
import {
  createWriteStream,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exitRecord } from "./supervisor-io.mjs";
import { killWindowsTree, signalGroup, watchOwner } from "./supervisor-control.mjs";

const [dir, shell, argsArgument, watchArgument, capArgument] = process.argv.slice(2);
if (!dir || !shell || argsArgument === undefined) {
  throw new Error("usage: pipe-supervisor.mjs <dir> <shell> <argsJson> <watch> <capBytes>");
}
const capBytes = Math.max(0, Number.isFinite(Number(capArgument)) ? Math.trunc(Number(capArgument)) : 10 * 1024 * 1024);
const watch = watchArgument === "1";

/** @param {string} name @param {unknown} value */
function writeJsonAtomic(name, value) {
  const path = join(dir, name);
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(value));
  renameSync(temporary, path);
}

// `pid.json` is written by the spawning side, which has the identity already and
// runs under a loader that can read TypeScript. Nothing here may import a `.ts`
// module: this file is started with a bare `node` from `node_modules`, where Node
// refuses to strip types.

// Command output is plaintext and can hold anything the command printed, so the
// files are owner-only even when the surrounding umask is permissive.
const stdout = createWriteStream(join(dir, "stdout.log"), { flags: "a", mode: 0o600 });
const stderr = createWriteStream(join(dir, "stderr.log"), { flags: "a", mode: 0o600 });
const combined = createWriteStream(join(dir, "combined.log"), { flags: "a", mode: 0o600 });
for (const stream of [stdout, stderr, combined]) stream.on("error", () => undefined);

let logged = 0;
let capReached = false;
/** @param {Buffer} chunk @param {import("node:fs").WriteStream} stream */
function append(chunk, stream) {
  const room = Math.max(0, capBytes - logged);
  const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
  if (slice.length > 0) {
    stream.write(slice);
    combined.write(slice);
    logged += slice.length;
  }
  if (slice.length < chunk.length && !capReached) {
    capReached = true;
    try {
      writeJsonAtomic("log-cap.json", { capBytes, reachedAt: Date.now() });
    } catch {
      // Logging protection must not become a process-level failure.
    }
  }
}

// The command can publish readiness before spawn returns. Survive group
// TERM from that point so we can drain its output and seal the exit record.
process.on("SIGTERM", () => undefined);
const child = spawn(shell, JSON.parse(argsArgument), {
  cwd: process.cwd(),
  windowsHide: true,
  windowsVerbatimArguments: process.platform === "win32" && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell),
  env: process.env,
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => append(chunk, stdout));
child.stderr.on("data", (chunk) => append(chunk, stderr));

/** @type {NodeJS.Timeout | undefined} */
let killTimer;
const stopWatching = watchOwner(watch, () => {
  if (!child.pid) return;
  if (process.platform === "win32") {
    killWindowsTree(child.pid);
    return;
  }
  signalGroup(process.pid, "SIGTERM");
  killTimer = setTimeout(() => signalGroup(process.pid, "SIGKILL"), 1000);
  killTimer.unref();
});

/** @param {import("node:fs").WriteStream} stream */
function closeStream(stream) {
  return new Promise((resolve) => stream.end(resolve));
}

/** @type {Promise<{exitCode: number | null, signal: NodeJS.Signals | null, error?: string}>} */
const outcomePromise = new Promise((resolve) => {
  child.once("error", (error) => resolve({ exitCode: null, signal: null, error: String(error) }));
  child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
});
child.once("error", () => undefined);
const outcome = await outcomePromise;
clearTimeout(killTimer);
stopWatching();
await Promise.all([closeStream(stdout), closeStream(stderr), closeStream(combined)]);
writeJsonAtomic("exit.json", {
  ...exitRecord(outcome.exitCode, outcome.signal),
  ...(outcome.error ? { error: outcome.error } : {}),
});
