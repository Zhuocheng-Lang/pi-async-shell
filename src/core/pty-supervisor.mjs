// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { exitRecord, receivePipeInput, writeJsonAtomicSync } from "./supervisor-io.mjs";
import { chmodSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { openRecording } from "./recording-writer.mjs";
import { killWindowsTree, signalGroup, watchOwner } from "./supervisor-control.mjs";

const [dir, shell, argsArgument, watchArgument, capArgument, endpoint, cols, rows] = process.argv.slice(2);
if (!dir || !shell || !argsArgument || !endpoint) throw new Error("missing PTY supervisor arguments");

/**
 * Restore the execute bit node-pty publishes without.
 *
 * node-pty 1.1.0 publishes its darwin prebuild of "spawn-helper" at mode 644
 * (microsoft/node-pty#850) and pnpm preserves the tarball's mode, so
 * `posix_spawnp` of that helper fails with EACCES and every darwin spawn
 * reports "posix_spawnp failed". Repair the bit on the path node-pty resolves
 * for itself, before the first spawn. No other platform loads the helper.
 */
function ensureSpawnHelper() {
  if (process.platform !== "darwin") return;
  const root = join(dirname(createRequire(import.meta.url).resolve("node-pty")), "..");
  for (const candidate of [
    join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    join(root, "build", "Release", "spawn-helper"),
  ]) {
    try {
      if ((statSync(candidate).mode & 0o111) === 0o111) continue;
      chmodSync(candidate, 0o755);
    } catch {
      // Absent, or not ours to change; the spawn reports whatever is left.
    }
  }
}

/** @type {import("node-pty").IPty | undefined} */
let terminal;
const server = createServer({ allowHalfOpen: true }, (socket) => {
  const target = terminal;
  let ok = target !== undefined;
  socket.setTimeout(2000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  if (process.platform === "win32") {
    if (!target) return socket.end(Buffer.from([0]));
    return receivePipeInput(socket, (text) => target.write(text));
  }
  socket.setEncoding("utf8");
  socket.on("data", (data) => {
    if (!ok) return;
    try { target?.write(data); } catch { ok = false; }
  });
  socket.once("end", () => socket.end(Buffer.from([ok ? 1 : 0])));
});
const cap = Number(capArgument);
const recording = openRecording(dir, Number.isFinite(cap) ? Math.max(0, Math.trunc(cap)) : 100 * 1024 * 1024);
/** @type {NodeJS.Timeout | undefined} */
let killTimer;
/** @type {() => void} */
let stopWatching = () => {};
const originalUmask = process.umask();
try {
  // `pid.json`, including this endpoint, is written by the spawning side: it has
  // the identity already and runs under a loader that can read TypeScript.
  // Unix sockets outside the execution directory also stay owner-only.
  if (process.platform !== "win32") process.umask(0o177);
  const listening = once(server, "listening");
  server.listen(endpoint);
  await listening;
  if (process.platform !== "win32") process.umask(originalUmask);
  ensureSpawnHelper();
  /** @type {typeof import("node-pty")} */
  const pty = createRequire(import.meta.url)("node-pty");
  const child = pty.spawn(shell, JSON.parse(argsArgument), {
    cwd: process.cwd(), env: process.env, name: "xterm-256color", cols: Number(cols), rows: Number(rows),
  });
  terminal = child;
  // shell_start waits for this marker so a native load failure is a call error.
  writeFileSync(join(dir, "supervisor-ready.json"), "{}\n", { flag: "wx" });
  child.onData((data) => recording.append(data));
  /** @type {Promise<{exitCode: number, signal?: number}>} */
  const exited = new Promise((resolve) => child.onExit(resolve));
  process.on("SIGTERM", () => undefined);
  stopWatching = watchOwner(watchArgument === "1", () => {
    if (process.platform === "win32") {
      killWindowsTree(child.pid);
    } else {
      signalGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), 1000);
      killTimer.unref();
    }
  });
  const outcome = await exited;
  writeJsonAtomicSync(join(dir, "exit.json"), exitRecord(outcome.exitCode, outcome.signal));
} catch (error) {
  writeJsonAtomicSync(join(dir, "exit.json"), { exitCode: null, error: String(error), endedAt: Date.now() });
} finally {
  terminal = undefined;
  stopWatching();
  clearTimeout(killTimer);
  recording.close();
  server.close();
  // A socket outside the execution directory is not the registry's to collect.
  if (process.platform !== "win32") {
    try { unlinkSync(endpoint); } catch { /* already gone */ }
  }
}
