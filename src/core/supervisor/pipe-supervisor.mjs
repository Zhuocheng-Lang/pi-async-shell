// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join, win32 } from "node:path";
import { exitRecord, writeJsonAtomicAsync, writeJsonAtomicSync } from "./supervisor-io.mjs";
import { killWindowsTree, signalGroup, watchOwner } from "./supervisor-control.mjs";
import {
  JobBrokerClient,
  buildWindowsCommandLine,
  jobObjectsDisabled,
  newJobObjectName,
  writeContainmentRecord,
} from "../platform/win32-job-broker.mjs";

const [dir, shell, argsArgument, watchArgument, capArgument] = process.argv.slice(2);
if (!dir || !shell || argsArgument === undefined) {
  throw new Error("usage: pipe-supervisor.mjs <dir> <shell> <argsJson> <watch> <capBytes>");
}
const capBytes = Math.max(0, Number.isFinite(Number(capArgument)) ? Math.trunc(Number(capArgument)) : 10 * 1024 * 1024);
const watch = watchArgument === "1";
const isWindows = process.platform === "win32";
const verbatim = isWindows && /^cmd(\.exe)?$/i.test(win32.basename(shell));

/** @param {string} name @param {unknown} value */
function recordSync(name, value) {
  writeJsonAtomicSync(join(dir, name), value);
}

const stdout = createWriteStream(join(dir, "stdout.log"), { flags: "a", mode: 0o600 });
const stderr = createWriteStream(join(dir, "stderr.log"), { flags: "a", mode: 0o600 });
const combined = createWriteStream(join(dir, "combined.log"), { flags: "a", mode: 0o600 });
let logErrorWritten = false;
/** @param {unknown} error @param {string} stream */
function recordLogError(error, stream) {
  if (logErrorWritten) return;
  logErrorWritten = true;
  try {
    recordSync("log-error.json", {
      error: error instanceof Error ? error.message : String(error),
      stream,
      at: Date.now(),
    });
  } catch {}
}
/** @param {import("node:fs").WriteStream} stream @param {string} name */
function watchStream(stream, name) {
  stream.on("error", (error) => recordLogError(error, name));
}
watchStream(stdout, "stdout");
watchStream(stderr, "stderr");
watchStream(combined, "combined");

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
      recordSync("log-cap.json", { capBytes, reachedAt: Date.now() });
    } catch {}
  }
}

process.on("SIGTERM", () => undefined);

/** @type {{ exitCode: number | null, signal: NodeJS.Signals | null, error?: string }} */
let outcome;
/** @type {(value: NonNullable<typeof outcome>) => void} */
let settle = () => {};
let settled = false;
const outcomePromise = new Promise((resolve) => {
  settle = (value) => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
});

/** @type {import("../platform/win32-job-broker.mjs").JobBrokerClient | undefined} */
let jobClient;
let jobName = "";
/** @type {number | undefined} */
let commandPid;
let jobFallbackReason = "";
/** @type {NodeJS.Timeout | undefined} */
let killTimer;
let jobKillFallbackTimer;
/** @type {() => void} */
let killCommand = () => {};

/** @type {Array<Record<string, unknown>>} */
const earlyJobEvents = [];
let jobAccepted = false;
let jobBrokerClosed = false;

/** @param {Record<string, unknown>} message */
function dispatchJobEvent(message) {
  if (message.type === "out" && typeof message.data === "string") {
    append(Buffer.from(message.data, "base64"), message.stream === "stderr" ? stderr : stdout);
  } else if (message.type === "exit") {
    settle({ exitCode: typeof message.exitCode === "number" ? message.exitCode : null, signal: null });
  }
}

function handleJobBrokerClose() {
  jobBrokerClosed = true;
  if (jobAccepted) {
    settle({
      exitCode: null,
      signal: null,
      error: "job broker exited before sealing the command outcome; kill-on-job-close terminated the job tree",
    });
  }
}

if (isWindows && !jobObjectsDisabled(process.env)) {
  try {
    jobClient = await JobBrokerClient.start({ env: process.env, keepAlive: true });
    const activeClient = jobClient;
    activeClient.onEvent((message) => {
      if (!jobAccepted) earlyJobEvents.push(message);
      else dispatchJobEvent(message);
    });
    activeClient.onClose(handleJobBrokerClose);
    const candidateJob = newJobObjectName();
    const shellArgs = JSON.parse(argsArgument);
    const commandLine = buildWindowsCommandLine(shell, shellArgs, verbatim);
    const response = await jobClient.call("launch", {
      name: candidateJob,
      applicationName: shell,
      commandLine,
      cwd: process.cwd(),
    }, 10_000);
    if (response.ok === true && typeof response.pid === "number") {
      jobName = candidateJob;
      commandPid = response.pid;
      jobAccepted = true;
      for (const message of earlyJobEvents) dispatchJobEvent(message);
      earlyJobEvents.length = 0;
      if (jobBrokerClosed) handleJobBrokerClose();
    } else {
      jobFallbackReason = typeof response.error === "string" ? response.error : "job launch was rejected";
      jobClient.dispose();
      jobClient = undefined;
    }
  } catch (error) {
    jobFallbackReason = error instanceof Error ? error.message : String(error);
    jobClient?.dispose();
    jobClient = undefined;
  }
}

if (jobClient && jobName) {
  try {
    writeContainmentRecord(dir, { version: 1, mode: "job", jobName, pid: commandPid, binding: "pipe" });
  } catch (error) {
    process.stderr.write(`could not write containment.json: ${String(error)}\n`);
  }
  const activeClient = jobClient;
  const activeJob = jobName;
  killCommand = () => {
    activeClient.call("terminate", { name: activeJob, exitCode: 1 }, 2000).then((result) => {
      if (result.ok !== true && commandPid) killWindowsTree(commandPid);
    }, () => {
      if (commandPid) killWindowsTree(commandPid);
    });
    jobKillFallbackTimer = setTimeout(() => {
      if (!settled && commandPid) killWindowsTree(commandPid);
    }, 1500);
    jobKillFallbackTimer.unref?.();
  };
} else {
  if (isWindows) {
    try {
      writeContainmentRecord(dir, {
        version: 1,
        mode: "taskkill",
        reason: jobFallbackReason || (jobObjectsDisabled(process.env) ? "disabled by PI_ASYNC_SHELL_DISABLE_JOB_OBJECT" : "job containment unavailable"),
      });
    } catch {}
  }
  const child = spawn(shell, JSON.parse(argsArgument), {
    cwd: process.cwd(),
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  commandPid = child.pid;
  child.stdout.on("data", (chunk) => append(chunk, stdout));
  child.stderr.on("data", (chunk) => append(chunk, stderr));
  child.once("error", (error) => settle({ exitCode: null, signal: null, error: String(error) }));
  child.once("close", (exitCode, signal) => settle({ exitCode, signal }));
  killCommand = () => {
    if (isWindows) {
      if (child.pid) killWindowsTree(child.pid);
      return;
    }
    signalGroup(process.pid, "SIGTERM");
    killTimer = setTimeout(() => signalGroup(process.pid, "SIGKILL"), 1000);
    killTimer.unref();
  };
}

const stopWatching = watchOwner(watch, () => {
  killCommand();
});

try {
  const result = await outcomePromise;
  clearTimeout(killTimer);
  clearTimeout(jobKillFallbackTimer);
  stopWatching();
  await Promise.all([closeStream(stdout), closeStream(stderr), closeStream(combined)]);
  await writeJsonAtomicAsync(join(dir, "exit.json"), {
    ...exitRecord(result.exitCode, result.signal),
    ...(result.error ? { error: result.error } : {}),
  });
} finally {
  jobClient?.dispose();
}

/** @param {import("node:fs").WriteStream} stream */
function closeStream(stream) {
  return new Promise((resolve) => stream.end(resolve));
}
