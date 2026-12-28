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

/** node-pty 1.1.0 darwin prebuild ships spawn-helper without the execute bit (microsoft/node-pty#850). */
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
    } catch {}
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

  if (process.platform !== "win32") {
    try { unlinkSync(endpoint); } catch {}
  } else {
    process.exit(0);
  }
}
