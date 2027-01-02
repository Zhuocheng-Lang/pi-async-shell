// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { exitRecord, receivePipeInput, writeJsonAtomicAsync } from "./supervisor-io.mjs";
import { chmodSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { openRecording } from "./recording-writer.mjs";
import { killWindowsTree, signalGroup, watchOwner } from "./supervisor-control.mjs";
import {
  JobBrokerClient,
  jobObjectsDisabled,
  newJobObjectName,
  writeContainmentRecord,
} from "../platform/win32-job-broker.mjs";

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

/** @param {{ version: 1, mode: "job" | "taskkill", jobName?: string, pid?: number, binding?: string, reason?: string }} record */
function publishContainment(record) {
  try {
    writeContainmentRecord(dir, record);
  } catch (error) {
    process.stderr.write(`could not write containment.json: ${String(error)}\n`);
  }
}

const isWindows = process.platform === "win32";
const jobStartup = isWindows && !jobObjectsDisabled(process.env)
  ? (async () => {
      /** @type {import("../platform/win32-job-broker.mjs").JobBrokerClient | undefined} */
      let client;
      try {
        client = await JobBrokerClient.start({ env: process.env, keepAlive: false });
        const jobName = newJobObjectName();
        const created = await client.call("create", { name: jobName }, 5000);
        if (created.ok === true) return { client, jobName, reason: undefined };
        const reason = typeof created.error === "string" ? created.error : "job creation failed";
        client.dispose();
        return { client: undefined, jobName: undefined, reason };
      } catch (error) {
        client?.dispose();
        return { client: undefined, jobName: undefined, reason: error instanceof Error ? error.message : String(error) };
      }
    })()
  : undefined;

/** @type {import("node-pty").IPty | undefined} */
let terminal;
const server = createServer({ allowHalfOpen: true }, (socket) => {
  const target = terminal;
  let ok = target !== undefined;
  socket.setTimeout(2000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  if (isWindows) {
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
/** @type {import("../platform/win32-job-broker.mjs").JobBrokerClient | undefined} */
let activeJobClient;
/** @type {string | undefined} */
let activeJobName;
try {
  if (!isWindows) process.umask(0o177);
  const listening = once(server, "listening");
  server.listen(endpoint);
  await listening;
  if (!isWindows) process.umask(originalUmask);
  ensureSpawnHelper();
  const preparedJob = jobStartup ? await jobStartup : undefined;
  /** @type {typeof import("node-pty")} */
  const pty = createRequire(import.meta.url)("node-pty");
  const child = pty.spawn(shell, JSON.parse(argsArgument), {
    cwd: process.cwd(), env: process.env, name: "xterm-256color", cols: Number(cols), rows: Number(rows),
  });
  terminal = child;
  const assignment = preparedJob?.client && preparedJob.jobName && child.pid
    ? preparedJob.client.call("assign", { name: preparedJob.jobName, pid: child.pid }, 5000)
    : undefined;

  child.onData((data) => recording.append(data));
  /** @type {Promise<{exitCode: number, signal?: number}>} */
  const exited = new Promise((resolve) => child.onExit(resolve));

  if (assignment && preparedJob?.client && preparedJob.jobName) {
    const client = preparedJob.client;
    try {
      const assigned = await assignment;
      if (assigned.ok === true) {
        activeJobClient = client;
        activeJobName = preparedJob.jobName;
        publishContainment({ version: 1, mode: "job", jobName: activeJobName, pid: child.pid, binding: "pty" });
      } else {
        client.dispose();
        publishContainment({ version: 1, mode: "taskkill", reason: typeof assigned.error === "string" ? assigned.error : "job assignment failed" });
      }
    } catch (error) {
      client.dispose();
      publishContainment({ version: 1, mode: "taskkill", reason: error instanceof Error ? error.message : String(error) });
    }
  } else if (preparedJob?.reason) {
    publishContainment({ version: 1, mode: "taskkill", reason: preparedJob.reason });
  } else if (isWindows) {
    publishContainment({ version: 1, mode: "taskkill", reason: "disabled by PI_ASYNC_SHELL_DISABLE_JOB_OBJECT" });
  }

  writeFileSync(join(dir, "supervisor-ready.json"), "{}\n", { flag: "wx" });
  process.on("SIGTERM", () => undefined);
  stopWatching = watchOwner(watchArgument === "1", () => {
    if (isWindows) {
      if (activeJobClient && activeJobName) {
        activeJobClient.call("terminate", { name: activeJobName, exitCode: 1 }, 2000).then((result) => {
          if (result.ok !== true) killWindowsTree(child.pid);
        }, () => killWindowsTree(child.pid));
        return;
      }
      killWindowsTree(child.pid);
      return;
    }
    signalGroup(child.pid, "SIGTERM");
    killTimer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), 1000);
    killTimer.unref();
  });
  const outcome = await exited;
  await writeJsonAtomicAsync(join(dir, "exit.json"), exitRecord(outcome.exitCode, outcome.signal));
} catch (error) {
  await writeJsonAtomicAsync(join(dir, "exit.json"), { exitCode: null, error: String(error), endedAt: Date.now() });
} finally {
  terminal = undefined;
  stopWatching();
  clearTimeout(killTimer);
  recording.close();
  server.close();
  activeJobClient?.dispose();
  jobStartup?.then((prepared) => prepared?.client?.dispose(), () => {}).catch(() => {});

  if (!isWindows) {
    try { unlinkSync(endpoint); } catch {}
  } else {
    process.exit(0);
  }
}
