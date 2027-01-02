// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  CONTAINMENT_RECORD_FILE,
  JobBrokerClient,
  buildWindowsCommandLine,
  createJobControl,
  ensureJobBrokerBinary,
  isJobName,
  jobBrokerCacheDirectory,
  jobBrokerCompilerCandidates,
  jobBrokerSourceHash,
  jobObjectsDisabled,
  newJobObjectName,
  quoteWindowsArgument,
  readContainmentJobName,
  writeContainmentRecord,
} from "../src/core/platform/win32-job-broker.mjs";
import { JOB_BROKER_CSHARP } from "../src/core/platform/win32-job-source.mjs";
import {
  WINDOWS_CONTAINMENT_NOTE,
  WINDOWS_JOB_CONTAINMENT_NOTE,
  createWin32Containment,
  createWin32Identity,
} from "../src/core/platform/win32.ts";
import { guardUnrootedContainment } from "../src/core/platform/containment-core.ts";
import { resolvePowerShell7 } from "../src/core/shell-policy.ts";
import { tempCwd } from "./helpers.ts";

test("job names are random, session-local and strictly validated", () => {
  const a = newJobObjectName();
  const b = newJobObjectName();
  assert.notEqual(a, b);
  assert.match(a, /^Local\\pi-async-shell-[0-9a-f]{32}$/);
  assert.equal(isJobName(a), true);
  assert.equal(isJobName("Local\\other-" + "0".repeat(32)), false);
  assert.equal(isJobName("Global\\pi-async-shell-" + "a".repeat(32)), false);
  assert.equal(isJobName("Local\\pi-async-shell-short"), false);
  assert.equal(isJobName("Local\\pi-async-shell-" + "A".repeat(32)), false);
  assert.equal(isJobName(123), false);
});

test("the Job Object kill switch accepts explicit boolean forms only", () => {
  assert.equal(jobObjectsDisabled({ PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "1" }), true);
  assert.equal(jobObjectsDisabled({ PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "TRUE" }), true);
  assert.equal(jobObjectsDisabled({ PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: " yes " }), true);
  assert.equal(jobObjectsDisabled({ PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "0" }), false);
  assert.equal(jobObjectsDisabled({ PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "false" }), false);
  assert.equal(jobObjectsDisabled({}), false);
});

test("Windows command line quoting follows MS C runtime backslash and quote rules", () => {
  assert.equal(quoteWindowsArgument("plain"), "plain");
  assert.equal(quoteWindowsArgument(""), '""');
  assert.equal(quoteWindowsArgument("a b"), '"a b"');
  assert.equal(quoteWindowsArgument('a"b'), '"a\\\"b"');
  assert.equal(quoteWindowsArgument("C:\\dir\\"), "C:\\dir\\");
  assert.equal(quoteWindowsArgument("C:\\Program Files\\dir\\"), '"C:\\Program Files\\dir\\\\"');
  assert.equal(buildWindowsCommandLine("C:\\Program Files\\bash.exe", ["-c", "echo a b"]), '"C:\\Program Files\\bash.exe" -c "echo a b"');
  assert.equal(buildWindowsCommandLine("cmd.exe", ["/d", "/s", "/c", '"echo a b"'], true), 'cmd.exe /d /s /c "echo a b"');
  assert.equal(buildWindowsCommandLine("C:\\cmd.exe", [], false), "C:\\cmd.exe");
});

test("broker compiler lookup and cache paths use Windows roots with per-user fallbacks", () => {
  const candidates = jobBrokerCompilerCandidates({ SystemRoot: "D:\\Win" });
  assert.deepEqual(candidates, [
    "D:\\Win\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "D:\\Win\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
  ]);
  assert.equal(jobBrokerCompilerCandidates({})[0].startsWith("C:\\Windows"), true);
  assert.equal(jobBrokerCacheDirectory({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "T"), join("C:\\Users\\u\\AppData\\Local", "pi-async-shell", "job-broker"));
  assert.equal(jobBrokerCacheDirectory({}, "T"), join("T", "pi-async-shell", "job-broker"));
  const hash = jobBrokerSourceHash(JOB_BROKER_CSHARP);
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.notEqual(jobBrokerSourceHash(JOB_BROKER_CSHARP + "\n"), hash);
});

test("the embedded broker source uses inbox C# 5 syntax, kill-on-close and no breakaway", () => {
  for (const token of ["JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE", "JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION", "CREATE_SUSPENDED", "PROC_THREAD_ATTRIBUTE_HANDLE_LIST", "TerminateJobObject", "IsProcessInJob"]) {
    assert.ok(JOB_BROKER_CSHARP.includes(token), "missing " + token);
  }
  assert.equal(JOB_BROKER_CSHARP.includes("$\""), false, "C# 5 compiler rejects interpolated strings");
  assert.equal(JOB_BROKER_CSHARP.includes("?."), false, "C# 5 compiler rejects null-conditional operators");
  assert.ok(JOB_BROKER_CSHARP.includes("JOB_OBJECT_LIMIT_BREAKAWAY_OK") === false, "breakaway is never granted");
});

function cscOutputPath(args: string[]): string {
  const out = args.find((arg) => arg.startsWith("/out:"));
  assert.ok(out);
  return out.slice(5);
}

test("ensureJobBrokerBinary compiles once, deduplicates concurrent builds and cleans temporary files", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "pas-job-bin-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  let compiles = 0;
  const source = "source-" + cacheDir;
  const compile = async (_file: string, args: string[]) => {
    compiles += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(cscOutputPath(args), "MZ");
    return "";
  };
  const [first, second] = await Promise.all([
    ensureJobBrokerBinary({ cacheDir, source, cscPath: "csc.exe", compile }),
    ensureJobBrokerBinary({ cacheDir, source, cscPath: "csc.exe", compile }),
  ]);
  const third = await ensureJobBrokerBinary({ cacheDir, source, cscPath: "csc.exe", compile });
  assert.equal(first, second);
  assert.equal(third, first);
  assert.equal(compiles, 1);
  assert.deepEqual(readdirSync(cacheDir), [first.split(/[\\/]/).pop()]);
});

test("ensureJobBrokerBinary retries transient Windows rename locks and recovers from compiler failure", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "pas-job-bin-retry-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const source = "source-retry-" + cacheDir;
  const compile = async (_file: string, args: string[]) => {
    writeFileSync(cscOutputPath(args), "MZ");
    return "";
  };
  let attempts = 0;
  const delays: number[] = [];
  const built = await ensureJobBrokerBinary({
    cacheDir,
    source,
    cscPath: "csc.exe",
    compile,
    platform: "win32",
    sleep: async (ms) => { delays.push(ms); },
    renameImpl: (from, to) => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error("locked") as NodeJS.ErrnoException;
        err.code = attempts === 1 ? "EPERM" : "EBUSY";
        throw err;
      }
      renameSync(from, to);
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 25]);
  assert.equal(readFileSync(built, "utf8"), "MZ");

  const source2 = "source-fails-" + cacheDir;
  let failCompiles = 0;
  await assert.rejects(ensureJobBrokerBinary({
    cacheDir,
    source: source2,
    cscPath: "csc.exe",
    compile: async (_file, args) => {
      failCompiles += 1;
      if (failCompiles === 1) throw new Error("error CS0000");
      writeFileSync(cscOutputPath(args), "MZ");
      return "";
    },
  }), /error CS0000/);
  assert.deepEqual(readdirSync(cacheDir).filter((entry) => entry.endsWith(".cs")), [], "no source litter after failure");
  const recovered = await ensureJobBrokerBinary({
    cacheDir,
    source: source2,
    cscPath: "csc.exe",
    compile: async (_file, args) => {
      writeFileSync(cscOutputPath(args), "MZ");
      return "";
    },
  });
  assert.equal(existsSync(recovered), true);
});



test("ensureJobBrokerBinary never retries non-transient or non-Windows rename errors", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "pas-job-bin-noretry-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  let attempts = 0;
  await assert.rejects(ensureJobBrokerBinary({
    cacheDir,
    source: "nonretry-" + cacheDir,
    cscPath: "csc.exe",
    platform: "linux",
    compile: async (_file, args) => { writeFileSync(cscOutputPath(args), "MZ"); return ""; },
    renameImpl: () => {
      attempts += 1;
      const err = new Error("denied") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    },
  }), /denied/);
  assert.equal(attempts, 1);
  assert.deepEqual(readdirSync(cacheDir).filter((entry) => entry.endsWith(".cs") || entry.startsWith("broker-")), []);
});

test("containment records distinguish published jobs, explicit fallback and undecided state", () => {
  const dir = tempCwd("pas-containment-record-");
  assert.equal(readContainmentJobName(dir), undefined);
  writeContainmentRecord(dir, { version: 1, mode: "taskkill", reason: "csc unavailable" });
  assert.equal(readContainmentJobName(dir), null);
  const jobName = newJobObjectName();
  writeContainmentRecord(dir, { version: 1, mode: "job", jobName, pid: 123 });
  assert.equal(readContainmentJobName(dir), jobName);
  writeFileSync(join(dir, CONTAINMENT_RECORD_FILE), JSON.stringify({ version: 1, mode: "job", jobName: "Local\\evil" }));
  assert.equal(readContainmentJobName(dir), undefined);
});

interface FakeBroker {
  child: ChildProcess;
  writes: string[];
  emitLine(line: string): void;
  respond(message: Record<string, unknown>): void;
  close(code?: number | null, signal?: NodeJS.Signals | null): void;
  killed: string[];
}

function fakeBroker(): FakeBroker {
  const emitter = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const writes: string[] = [];
  const killed: string[] = [];
  stdin.on("data", (chunk: Buffer) => { writes.push(chunk.toString("utf8")); });
  Object.assign(emitter, {
    stdin,
    stdout,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    unref() {},
    ref() {},
    kill(signal: string) { killed.push(signal); return true; },
  });
  return {
    child: emitter as unknown as ChildProcess,
    writes,
    killed,
    emitLine(line: string) { stdout.write((line.startsWith("PASJOB1:") ? line : "PASJOB1:" + line) + "\n"); },
    respond(message: Record<string, unknown>) {
      const line = "PASJOB1:" + JSON.stringify(message) + "\n";
      stdout.write("non-protocol noise\n");
      stdout.write(line);
    },
    close(code = 0, signal = null) {
      stdout.end();
      emitter.emit("close", code, signal);
    },
  };
}

test("JobBrokerClient correlates replies, emits events and ignores noise", async () => {
  const fake = fakeBroker();
  const client = new JobBrokerClient(fake.child, { keepAlive: false, requestTimeoutMs: 1000 });
  const events: Record<string, unknown>[] = [];
  client.onEvent((message) => events.push(message));
  fake.emitLine('{"type":"ready"}');
  await client.ready();

  const p1 = client.call("query", { name: newJobObjectName() });
  const p2 = client.call("query", { name: newJobObjectName() });
  const requests = fake.writes.join("").trim().split("\n").map((line) => JSON.parse(line) as { id: string; op: string });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.op, "query");
  fake.respond({ id: requests[1]!.id, ok: true, marker: "second" });
  fake.respond({ id: requests[0]!.id, ok: true, marker: "first" });
  assert.equal((await p1).marker, "first");
  assert.equal((await p2).marker, "second");

  fake.emitLine('PASJOB1:{"type":"out","stream":"stdout","data":"aGk="}');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "out");
  client.dispose();
  client.dispose();
  assert.equal(fake.killed.length, 0, "dispose closes stdin before any forced kill");
});

test("JobBrokerClient times out a request, disposes its session and rejects later calls", async () => {
  const fake = fakeBroker();
  const client = new JobBrokerClient(fake.child, { keepAlive: false, requestTimeoutMs: 40 });
  fake.emitLine('{"type":"ready"}');
  await client.ready();
  await assert.rejects(client.call("query", { name: newJobObjectName() }), /timed out after 40ms/);
  assert.equal(client.disposed, true);
  await assert.rejects(client.call("ping"), /job broker is closed/);
});

test("JobBrokerClient releases its process exit listener and stream refs on unexpected close", () => {
  const before = process.listenerCount("exit");
  const fake = fakeBroker();
  const client = new JobBrokerClient(fake.child, { keepAlive: false });
  assert.equal(process.listenerCount("exit"), before + 1);
  fake.close(1, null);
  assert.equal(process.listenerCount("exit"), before, "close removes the process exit listener without dispose");
  assert.equal(client.closed, true);
  client.dispose();
  assert.equal(process.listenerCount("exit"), before);
});

test("JobBrokerClient delivers events that arrive in the same chunk as a reply to pre-attached listeners", async () => {
  const fake = fakeBroker();
  const client = new JobBrokerClient(fake.child, { keepAlive: true });
  fake.emitLine('{"type":"ready"}');
  await client.ready();
  const received = [];
  client.onEvent((message) => received.push(message));
  const call = client.call("launch", { name: newJobObjectName() });
  const req = JSON.parse(fake.writes[0]);
  fake.emitLine("PASJOB1:" + JSON.stringify({ id: req.id, ok: true, pid: 42 }) + "\nPASJOB1:" + JSON.stringify({ type: "out", stream: "stdout", data: "aGk=" }) + "\nPASJOB1:" + JSON.stringify({ type: "exit", exitCode: 0 }));
  const reply = await call;
  assert.equal(reply.ok, true);
  assert.equal(received.length, 2, "events following reply in the same chunk are emitted immediately to already-attached listeners");
  client.dispose();
});

test("JobBrokerClient start fails cleanly when the child exits before ready", async () => {
  const fake = fakeBroker();
  const promise = JobBrokerClient.start({
    exePath: "fake-broker.exe",
    spawnImpl: (() => {
      queueMicrotask(() => fake.close(1, null));
      return fake.child;
    }) as unknown as typeof import("node:child_process").spawn,
    startupTimeoutMs: 1000,
  });
  await assert.rejects(promise, /job broker exited/);
});

test("createJobControl validates names, surfaces transport failures and cools down before respawning", async () => {
  let factories = 0;
  const fake = fakeBroker();
  const control = createJobControl({
    platform: "win32",
    cooldownMs: 60_000,
    clientFactory: async () => {
      factories += 1;
      const client = new JobBrokerClient(fake.child, { requestTimeoutMs: 50, keepAlive: false });
      fake.emitLine('{"type":"ready"}');
      await client.ready();
      return client;
    },
  });
  assert.equal(await control.terminateJob("Global\\not-allowed"), false);
  assert.deepEqual(await control.queryJob("bad-name"), { ok: false });
  assert.equal(factories, 0);

  const q = control.queryJob(newJobObjectName());
  fake.close(1, null);
  assert.deepEqual(await q, { ok: false });
  assert.deepEqual(await control.queryJob(newJobObjectName()), { ok: false }, "cooldown avoids a spawn storm");
  assert.equal(factories, 1);
  control.dispose();
});

type MockQuery = { ok: true; exists: boolean; activeProcesses: number; pids: number[] } | { ok: false };

function fakeJobControl(overrides: { terminateResult?: boolean; queryError?: boolean; queryQueue?: MockQuery[] } = {}) {
  const calls = { terminate: 0, query: 0 };
  const control: import("../src/core/platform/win32-job-broker.mjs").Win32JobControl = {
    async terminateJob() {
      calls.terminate += 1;
      return overrides.terminateResult ?? true;
    },
    async queryJob() {
      calls.query += 1;
      if (overrides.queryError) return { ok: false as const };
      const queue = overrides.queryQueue;
      if (queue && queue.length > 1) return queue.shift()!;
      return queue?.[0] ?? { ok: true, exists: true, activeProcesses: 0, pids: [] };
    },
    dispose() {},
  };
  return { calls, control };
}

function win32FixtureContainment(jobControl: import("../src/core/platform/win32-job-broker.mjs").Win32JobControl) {
  const executed: Array<[string, readonly string[]]> = [];
  const exec = (file: string, args: readonly string[]): string => {
    executed.push([file, args]);
    return JSON.stringify([{ ProcessId: 100, ParentProcessId: 0, CreationDate: "20260101120000.500000+480" }]);
  };
  const identity = createWin32Identity(exec);
  return { identity, containment: createWin32Containment(identity, exec, undefined, jobControl), executed };
}

test("job verification uses kernel job accounting without CIM or taskkill and proves empty or deleted jobs gone", async () => {
  const jobName = newJobObjectName();
  const { calls, control } = fakeJobControl({ queryQueue: [{ ok: true, exists: true, activeProcesses: 0, pids: [] }] });
  const { containment, executed } = win32FixtureContainment(control);
  const gone = await containment.verifyGone("tag", [], undefined, jobName);
  assert.deepEqual(gone, { gone: true, remaining: [], note: WINDOWS_JOB_CONTAINMENT_NOTE, jobVerified: true });
  assert.equal(executed.length, 0, "CIM/taskkill exec is never called on the job path");
  assert.equal(calls.query, 1);
  assert.equal(containment.signalGroup(123, "SIGKILL"), false);

  const rootGuarded = guardUnrootedContainment(gone, {
    platform: "win32", hasRoots: false, confirmedExit: false, note: WINDOWS_CONTAINMENT_NOTE, jobVerified: true,
  });
  assert.equal(rootGuarded.gone, true);
  assert.equal(rootGuarded.note, WINDOWS_JOB_CONTAINMENT_NOTE);
});

test("job verification reports surviving job PIDs and falls back to legacy CIM when the broker query fails", async () => {
  const jobName = newJobObjectName();
  const aliveJob = fakeJobControl({ queryQueue: [{ ok: true, exists: true, activeProcesses: 2, pids: [111, 222] }] });
  const a = win32FixtureContainment(aliveJob.control);
  const busy = await a.containment.verifyGone("tag", [], undefined, jobName);
  assert.equal(busy.gone, false);
  assert.deepEqual(busy.remaining, [111, 222]);
  assert.equal(busy.jobVerified, true);

  const brokenJob = fakeJobControl({ queryError: true });
  const b = win32FixtureContainment(brokenJob.control);
  const root = { bootId: b.identity.bootId(), pid: 100, start: Date.UTC(2026, 0, 1, 4, 0, 0, 500) };
  const fallback = await b.containment.verifyGone("tag", [root], undefined, jobName);
  assert.equal(fallback.note, WINDOWS_CONTAINMENT_NOTE);
  assert.notEqual(fallback.jobVerified, true);
  assert.equal(brokenJob.control !== undefined && b.executed.some(([file]) => file === resolvePowerShell7()), true, "legacy CIM query ran on fallback");
});

test("job fence terminates the job atomically and polls kernel accounting without taskkill", async () => {
  const jobName = newJobObjectName();
  const { calls, control } = fakeJobControl({
    queryQueue: [
      { ok: true, exists: true, activeProcesses: 2, pids: [11, 12] },
      { ok: true, exists: true, activeProcesses: 0, pids: [] },
    ],
  });
  const { containment, executed } = win32FixtureContainment(control);
  const result = await containment.fence({ tag: "t", identities: [], jobName, pollMs: 1, deadlineMs: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 2);
  assert.equal(calls.terminate, 2);
  assert.deepEqual(executed, [], "taskkill and CIM never run when job fence succeeds");
});

test("job fence falls back to legacy CIM plus taskkill when terminate fails", async () => {
  const jobName = newJobObjectName();
  const { control } = fakeJobControl({ terminateResult: false });
  const executed: Array<[string, readonly string[]]> = [];
  const exec = (file: string, args: readonly string[]): string => {
    executed.push([file, args]);
    return JSON.stringify([{ ProcessId: 100, ParentProcessId: 0, CreationDate: "20260101120000.500000+480" }]);
  };
  const identity = createWin32Identity(exec);
  const containment = createWin32Containment(identity, exec, undefined, control);
  const result = await containment.fence({
    tag: "t",
    identities: [{ bootId: identity.bootId(), pid: 100, start: Date.UTC(2026, 0, 1, 4, 0, 0, 500) }],
    jobName,
    pollMs: 1,
    deadlineMs: 60,
  });
  assert.equal(executed.some(([file, args]) => file === "taskkill.exe" && args.join(" ") === "/PID 100 /T /F"), true, "legacy taskkill fallback still runs");
  assert.equal(typeof result.ok, "boolean");
});

test("job fence and verification ignore malformed job names and never send them to the broker", async () => {
  const { calls, control } = fakeJobControl();
  const { containment } = win32FixtureContainment(control);
  await containment.fence({ tag: "t", identities: [], jobName: "Global\\bad", deadlineMs: 20, pollMs: 1 });
  await containment.verifyGone("t", [], undefined, "Local\\bad");
  assert.equal(calls.query, 0);
  assert.equal(calls.terminate, 0);
});
