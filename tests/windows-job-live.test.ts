// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ShellRegistry } from "../src/core/registry.ts";
import { createJobControl, jobBrokerCompilerCandidates } from "../src/core/platform/win32-job-broker.mjs";
import {
  WINDOWS_JOB_CONTAINMENT_NOTE,
  identityAliveAsync,
  processIdentityAsync,
  refresh,
} from "../src/core/platform/win32.ts";
import type { ProcIdentity } from "../src/core/types.ts";
import { guardContainmentVerification, verifyGone } from "../src/core/platform/containment.ts";
import { acquireWorkspaceLockAsync } from "../src/core/workspace-lock.ts";
import { shellPath, tempCwd, waitFor } from "./helpers.ts";
import { resolvePowerShell7 } from "../src/core/shell-policy.ts";

const PWSH_EXE = resolvePowerShell7();

const execFileAsync = promisify(execFile);
const windowsOnly = {
  skip: process.platform !== "win32",
  timeout: 60_000,
};

const jobControl = createJobControl();
after(() => jobControl.dispose());

function writeEscapeeScripts(cwd: string): void {
  writeFileSync(join(cwd, "hold.cjs"), "setInterval(() => {}, 1000);\n");
  writeFileSync(join(cwd, "spawn-orphan.cjs"), [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const c = spawn(process.execPath, [path.join(__dirname, "hold.cjs")], { detached: true, stdio: "ignore" });',
    'c.unref();',
    'fs.writeFileSync(path.join(__dirname, "e3.pid"), String(c.pid));',
    '',
  ].join("\n"));
  writeFileSync(join(cwd, "escapees.cjs"), [
    'const { spawn, spawnSync } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const dir = __dirname;',
    'const nodeExe = process.env.NODE_EXE || process.execPath;',
    'const holdPath = path.join(dir, "hold.cjs");',
    'const e1 = spawn(nodeExe, [holdPath], { detached: true, stdio: "ignore", env: {} });',
    'e1.unref();',
    'fs.writeFileSync(path.join(dir, "e1.pid"), String(e1.pid));',
    'const orphan = spawnSync(nodeExe, [path.join(dir, "spawn-orphan.cjs")], { stdio: "ignore" });',
    'if (orphan.status !== 0) { process.stderr.write("orphan failed"); process.exit(2); }',
    'const ps = spawnSync(' + JSON.stringify(PWSH_EXE) + ', ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$q = [char]34; $p = Start-Process -FilePath $env:NODE_EXE -ArgumentList ($q + $env:HOLD_PATH + $q) -PassThru -WindowStyle Hidden; [Console]::Out.Write($p.Id)"], { encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_EXE: nodeExe, HOLD_PATH: holdPath } });',
    'const e2 = String(ps.stdout || "").trim();',
    'if (!/^\\d+$/.test(e2)) { process.stderr.write("Start-Process failed: " + e2 + " " + String(ps.stderr)); process.exit(3); }',
    'fs.writeFileSync(path.join(dir, "e2.pid"), e2);',
    '',
  ].join("\n"));
}

const ESCAPEE_COMMAND = "& $env:NODE_EXE escapees.cjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; Write-Output 'ESCAPEES_READY'; Start-Sleep -Seconds 60";

async function readPidIdentities(cwd: string): Promise<ProcIdentity[]> {
  const identities: ProcIdentity[] = [];
  for (const file of ["e1.pid", "e2.pid", "e3.pid"]) {
    const pid = Number(readFileSync(join(cwd, file), "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0, file + " must hold a pid");
    const identity = await processIdentityAsync(pid);
    assert.ok(identity, file + " process must be queryable by identity");
    identities.push(identity);
  }
  return identities;
}

async function allDead(identities: readonly ProcIdentity[]): Promise<boolean> {
  const alive = await Promise.all(identities.map((id) => identityAliveAsync(id)));
  return alive.every((value) => value === false);
}

async function assertAllDead(identities: readonly ProcIdentity[], label: string): Promise<void> {
  assert.equal(await waitFor(() => allDead(identities), 10_000, 100), true, label + ": " + identities.map((id) => id.pid).join(","));
}

async function reapIdentities(identities: readonly ProcIdentity[]): Promise<void> {
  for (const id of identities) {
    try {
      if (await identityAliveAsync(id)) process.kill(id.pid, "SIGKILL");
    } catch {}
  }
}

async function requireJobName(dir: string): Promise<string> {
  assert.equal(await waitFor(() => existsSync(join(dir, "containment.json")), 5000), true, "containment.json must be published");
  const record = JSON.parse(readFileSync(join(dir, "containment.json"), "utf8")) as { mode: string; jobName?: string; reason?: string };
  assert.equal(record.mode, "job", "job containment must be active, not fallback: " + String(record.reason));
  assert.ok(record.jobName);
  return record.jobName;
}

async function findBrokerIdentity(supervisorPid: number | undefined): Promise<ProcIdentity> {
  assert.ok(supervisorPid);
  const script = 'Get-CimInstance Win32_Process -Filter "ParentProcessId = ' + supervisorPid + '" | Where-Object { $_.Name -like "job-broker-*.exe" } | Select-Object -ExpandProperty ProcessId';
  let brokerPid = 0;
  const found = await waitFor(async () => {
    const { stdout } = await execFileAsync(PWSH_EXE, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 10_000 });
    const parsed = Number(String(stdout).trim());
    if (Number.isInteger(parsed) && parsed > 0) brokerPid = parsed;
    return brokerPid > 0;
  }, 10_000, 100);
  assert.equal(found, true, "broker child of supervisor must exist");
  const identity = await processIdentityAsync(brokerPid);
  assert.ok(identity, "broker identity must be readable");
  return identity;
}

test("Windows Job Objects catch detached, reparented and env-cleared escapees and kill them atomically", windowsOnly, async (t) => {
  const cwd = tempCwd("pas-job-escapees-");
  writeEscapeeScripts(cwd);
  const registry = new ShellRegistry({ cwd, sessionId: "job-escapees" });
  const captured: ProcIdentity[] = [];
  let jobName: string | undefined;
  try {
    const handle = await registry.start({
      command: ESCAPEE_COMMAND,
      cwd,
      scope: "session",
      env: { NODE_EXE: shellPath(process.execPath) },
      ready: { pattern: "^ESCAPEES_READY$", stream: "stdout" },
    });
    const ready = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 20_000 });
    assert.equal(ready.timedOutWaiting, false, "escapee script reported readiness");
    assert.ok(registry.get(handle.id)?.readyAt, "handle readyAt recorded");

    jobName = await requireJobName(handle.log.dir);
    const identities = await readPidIdentities(cwd);
    captured.push(...identities);

    const q = await jobControl.queryJob(jobName);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    for (const id of identities) {
      assert.ok(q.pids.includes(id.pid), "escapee " + id.pid + " must be a kernel member of the job: " + JSON.stringify(q.pids));
      assert.equal(await identityAliveAsync(id), true, "escapee " + id.pid + " is alive before cancel");
    }

    const jobQueryTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      await jobControl.queryJob(jobName);
      jobQueryTimes.push(performance.now() - t0);
    }
    const cimTimes: number[] = [];
    if (handle.pid) {
      for (let i = 0; i < 5; i++) {
        refresh();
        const t0 = performance.now();
        await processIdentityAsync(handle.pid);
        cimTimes.push(performance.now() - t0);
      }
    }
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    t.diagnostic("mean job query ms=" + mean(jobQueryTimes).toFixed(2) + ", mean fresh CIM identity query ms=" + mean(cimTimes).toFixed(2));

    const [result] = await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(result?.status, "cancelled");
    assert.equal(result?.verifiedGone, true);
    assert.equal(result?.note, WINDOWS_JOB_CONTAINMENT_NOTE);
    await assertAllDead(identities, "all escapees die with the job");
    const afterQuery = await jobControl.queryJob(jobName);
    assert.equal(afterQuery.ok && (afterQuery.exists === false || afterQuery.activeProcesses === 0), true, "kernel accounting reports zero active job processes");

    const rootless = guardContainmentVerification(
      await verifyGone("nonexistent-tag", [], undefined, jobName),
      { hasRoots: false, confirmedExit: false },
    );
    assert.equal(rootless.gone, true);
    assert.equal(rootless.note, WINDOWS_JOB_CONTAINMENT_NOTE);
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await reapIdentities(captured);
    await registry.shutdown("quit");
  }
});

test("Windows job pipe launch never loses stdout or exit when commands finish before launch acknowledgement returns", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-fast-");
  const registry = new ShellRegistry({ cwd, sessionId: "job-fast" });
  try {
    for (let i = 0; i < 12; i++) {
      const expected = "fast-line-" + i;
      const handle = await registry.start({ command: "echo " + expected, scope: "session" });
      const result = await registry.awaitHandles({ ids: handle.id, waitMs: 10_000 });
      assert.equal(result.settled, true, "fast command " + i + " settles");
      assert.equal(result.outcomes[0]?.status, "completed", "fast command " + i + " status: " + String(result.outcomes[0]?.error));
      assert.equal(result.outcomes[0]?.exitCode, 0, "fast command " + i + " exitCode must be 0");
      assert.equal(readFileSync(handle.log.combined, "utf8").trim(), expected, "fast command " + i + " stdout must be intact");
    }
  } finally {
    await registry.shutdown("quit");
  }
});

test("Windows pipe suspended creation assigns before the first instruction so an immediate fork burst cannot escape", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-burst-");
  writeFileSync(join(cwd, "burst.cjs"), [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const pids = [];',
    'for (let i = 0; i < 12; i++) {',
    '  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
    '  c.unref();',
    '  pids.push(c.pid);',
    '}',
    'fs.writeFileSync("burst-pids.json", JSON.stringify(pids));',
    '',
  ].join("\n"));
  const registry = new ShellRegistry({ cwd, sessionId: "job-burst" });
  let jobName: string | undefined;
  let identities: ProcIdentity[] = [];
  try {
    const handle = await registry.start({
      command: "& $env:NODE_EXE burst.cjs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; Write-Output 'BURST_READY'; Start-Sleep -Seconds 60",
      cwd,
      scope: "session",
      env: { NODE_EXE: shellPath(process.execPath) },
      ready: { pattern: "^BURST_READY$", stream: "stdout" },
    });
    await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 20_000 });
    jobName = await requireJobName(handle.log.dir);
    const pids = JSON.parse(readFileSync(join(cwd, "burst-pids.json"), "utf8")) as number[];
    assert.equal(pids.length, 12);
    identities = (await Promise.all(pids.map((pid) => processIdentityAsync(pid)))).filter((id): id is ProcIdentity => Boolean(id));
    assert.equal(identities.length, 12, "all 12 burst children were captured");

    const q = await jobControl.queryJob(jobName);
    assert.equal(q.ok, true);
    if (q.ok) {
      for (const pid of pids) assert.ok(q.pids.includes(pid), "burst child " + pid + " must already be in the job (zero assignment race)");
    }
    const [result] = await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(result?.verifiedGone, true);
    await assertAllDead(identities, "all 12 burst children die");
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await reapIdentities(identities);
    await registry.shutdown("quit");
  }
});

test("hard-killing a Windows pipe supervisor without /T kills its whole job via KILL_ON_JOB_CLOSE", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-supkill-");
  writeEscapeeScripts(cwd);
  const registry = new ShellRegistry({ cwd, sessionId: "job-supkill" });
  let jobName: string | undefined;
  let escapees: ProcIdentity[] = [];
  let broker: ProcIdentity | undefined;
  try {
    const handle = await registry.start({
      command: ESCAPEE_COMMAND,
      cwd,
      scope: "session",
      env: { NODE_EXE: shellPath(process.execPath) },
      ready: { pattern: "^ESCAPEES_READY$", stream: "stdout" },
    });
    await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 20_000 });
    jobName = await requireJobName(handle.log.dir);
    escapees = await readPidIdentities(cwd);
    broker = await findBrokerIdentity(handle.pid);

    await execFileAsync("taskkill.exe", ["/PID", String(handle.pid), "/F"], { windowsHide: true, timeout: 10_000 });

    await assertAllDead(escapees, "detached escapees die from kernel KILL_ON_JOB_CLOSE without supervisor cleanup");
    assert.equal(await waitFor(async () => !(await identityAliveAsync(broker!)), 10_000, 100), true, "broker exits on stdin EOF after supervisor death");

    const outcome = await registry.awaitHandles({ ids: handle.id, waitMs: 10_000 });
    assert.equal(outcome.settled, true);
    assert.equal(outcome.outcomes[0]?.exitCode, null, "supervisor SIGKILL is not the command's exit code");
    assert.doesNotMatch(outcome.outcomes[0]?.error ?? "", /descendant cleanup could not be verified/);
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    if (broker) await reapIdentities([broker]);
    await reapIdentities(escapees);
    await registry.shutdown("quit");
  }
});

test("hard-killing the job broker itself triggers KILL_ON_JOB_CLOSE and seals a clean supervisor exit", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-brokerkill-");
  writeEscapeeScripts(cwd);
  const registry = new ShellRegistry({ cwd, sessionId: "job-brokerkill" });
  let jobName: string | undefined;
  let escapees: ProcIdentity[] = [];
  try {
    const handle = await registry.start({
      command: ESCAPEE_COMMAND,
      cwd,
      scope: "session",
      env: { NODE_EXE: shellPath(process.execPath) },
      ready: { pattern: "^ESCAPEES_READY$", stream: "stdout" },
    });
    await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 20_000 });
    jobName = await requireJobName(handle.log.dir);
    escapees = await readPidIdentities(cwd);
    const broker = await findBrokerIdentity(handle.pid);

    process.kill(broker.pid, "SIGKILL");

    await assertAllDead(escapees, "job members die when broker process handles close in kernel");
    assert.equal(await waitFor(async () => {
      const q = await jobControl.queryJob(jobName!);
      return q.ok && q.exists === false;
    }, 10_000, 100), true, "job object is destroyed once its last handle closes");

    const outcome = await registry.awaitHandles({ ids: handle.id, waitMs: 15_000 });
    assert.equal(outcome.settled, true, "supervisor seals an outcome when its broker dies instead of hanging");
    assert.equal(registry.get(handle.id)?.status, "failed");
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await reapIdentities(escapees);
    await registry.shutdown("quit");
  }
});

test("Windows PTY jobs contain detached escapees and verify cancellation through kernel accounting", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-pty-");
  writeEscapeeScripts(cwd);
  const registry = new ShellRegistry({ cwd, sessionId: "job-pty" });
  let jobName: string | undefined;
  let escapees: ProcIdentity[] = [];
  try {
    const handle = await registry.start({
      command: ESCAPEE_COMMAND,
      cwd,
      binding: "pty",
      scope: "session",
      env: { NODE_EXE: shellPath(process.execPath) },
      ready: { pattern: "ESCAPEES_READY", stream: "combined" },
    });
    await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 20_000 });
    jobName = await requireJobName(handle.log.dir);
    escapees = await readPidIdentities(cwd);

    const q = await jobControl.queryJob(jobName);
    assert.equal(q.ok, true);
    if (q.ok) {
      for (const id of escapees) assert.ok(q.pids.includes(id.pid), "PTY escapee " + id.pid + " must be in the job");
    }
    const [result] = await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(result?.status, "cancelled");
    assert.equal(result?.verifiedGone, true);
    assert.equal(result?.note, WINDOWS_JOB_CONTAINMENT_NOTE);
    await assertAllDead(escapees, "PTY escapees die");
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await reapIdentities(escapees);
    await registry.shutdown("quit");
  }
});

test("workspace Job Object containment survives hard owner exit and is enforced by an adopting process", windowsOnly, async () => {
  const cwd = tempCwd("pas-job-adopt-");
  writeEscapeeScripts(cwd);
  const fixture = fileURLToPath(new URL("./fixtures/job-owner.ts", import.meta.url));
  const owner = spawn(process.execPath, [fixture, cwd, ESCAPEE_COMMAND], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const ownerClosed = new Promise<void>((resolve) => owner.once("close", () => resolve()));
  let stdout = "";
  let stderr = "";
  owner.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
  owner.stderr.setEncoding("utf8").on("data", (d: string) => { stderr += d; });

  let jobName: string | undefined;
  let escapees: ProcIdentity[] = [];
  const adopter = new ShellRegistry({ cwd, sessionId: "job-adopter" });
  try {
    assert.equal(await waitFor(() => stdout.includes("\n") || owner.exitCode !== null, 30_000), true, stderr);
    assert.ok(stdout.includes("\n"), stderr);
    const handle = JSON.parse(stdout.trim().split("\n")[0] as string) as { id: string; log: { dir: string } };
    jobName = await requireJobName(handle.log.dir);
    escapees = await readPidIdentities(cwd);

    owner.kill("SIGKILL");
    await ownerClosed;
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const id of escapees) {
      assert.equal(await identityAliveAsync(id), true, "workspace escapee " + id.pid + " survives owner death");
    }

    const lock = await acquireWorkspaceLockAsync(adopter.paths, "job-adopter");
    assert.equal(lock.owned, true);
    adopter.setWorkspaceOwner(lock.owned, lock.holder?.pid);
    assert.deepEqual(await adopter.adoptWorkspace(), { adopted: [handle.id], lost: [], finalized: [] });

    const [result] = await adopter.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(result?.status, "cancelled");
    assert.equal(result?.verifiedGone, true);
    assert.equal(result?.note, WINDOWS_JOB_CONTAINMENT_NOTE);
    await assertAllDead(escapees, "adopter terminates the whole job across process boundary");
  } finally {
    owner.kill("SIGKILL");
    await Promise.race([ownerClosed, new Promise((resolve) => setTimeout(resolve, 2000))]);
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await reapIdentities(escapees);
    await adopter.shutdown("quit");
  }
});

test("the Windows Job Object kernel rejects CREATE_BREAKAWAY_FROM_JOB from inside the command tree", windowsOnly, async () => {
  const csc = jobBrokerCompilerCandidates(process.env).find((candidate) => existsSync(candidate));
  assert.ok(csc, "inbox csc.exe is required for the breakaway probe");
  const probeDir = tempCwd("pas-breakaway-probe-");
  const csPath = join(probeDir, "BreakawayProbe.cs");
  const exePath = join(probeDir, "breakaway-probe.exe");
  writeFileSync(csPath, [
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class BreakawayProbe {",
    "  [DllImport(\"kernel32.dll\", SetLastError=true, CharSet=CharSet.Unicode)]",
    "  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PI pi);",
    "  [DllImport(\"kernel32.dll\")] static extern bool CloseHandle(IntPtr h);",
    "  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public uint cb; public IntPtr a,b,c; public uint d,e,f,g,h,i,j,k; public ushort l,m; public IntPtr n,o,p,q; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hP, hT; public uint p, t; }",
    "  public static int Main() {",
    "    var si = new STARTUPINFO(); si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));",
    "    PI pi; string cmdExe = Environment.GetFolderPath(Environment.SpecialFolder.Windows) + \"\\\\System32\\\\cmd.exe\";",
    "    bool ok = CreateProcessW(cmdExe, new StringBuilder(\"\\\"\" + cmdExe + \"\\\" /d /c exit 0\"), IntPtr.Zero, IntPtr.Zero, false, 0x01000000u | 0x08000000u, IntPtr.Zero, null, ref si, out pi);",
    "    int err = Marshal.GetLastWin32Error();",
    "    if (ok) { CloseHandle(pi.hP); CloseHandle(pi.hT); }",
    "    Console.WriteLine(\"ok=\" + ok + \";err=\" + err);",
    "    return 0;",
    "  }",
    "}",
    "",
  ].join("\n"));
  await execFileAsync(csc, ["/nologo", "/target:exe", "/platform:anycpu", "/out:" + exePath, csPath], { windowsHide: true, timeout: 30_000 });

  const cwd = tempCwd("pas-job-breakaway-");
  const registry = new ShellRegistry({ cwd, sessionId: "job-breakaway" });
  let jobName: string | undefined;
  try {
    const handle = await registry.start({
      command: "& $env:PROBE_EXE > breakaway.out 2>&1; Add-Content -Path breakaway.out -Value 'PROBE_DONE'; Start-Sleep -Seconds 60",
      cwd,
      scope: "session",
      env: { PROBE_EXE: shellPath(exePath) },
    });
    assert.equal(await waitFor(() => existsSync(join(cwd, "breakaway.out")) && readFileSync(join(cwd, "breakaway.out"), "utf8").includes("PROBE_DONE"), 20_000), true, "probe reported completion");
    jobName = await requireJobName(handle.log.dir);
    const out = readFileSync(join(cwd, "breakaway.out"), "utf8").trim();
    assert.match(out, /ok=False;err=5/i, "kernel must reject breakaway from a non-breakaway job: " + out);

    const q = await jobControl.queryJob(jobName);
    assert.equal(q.ok, true);
    if (q.ok) assert.ok((q.totalProcesses ?? 0) >= 2, "both shell root and probe ran inside the job");
    const [result] = await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(result?.verifiedGone, true);
    assert.equal(result?.note, WINDOWS_JOB_CONTAINMENT_NOTE);
  } finally {
    try { if (jobName) await jobControl.terminateJob(jobName); } catch {}
    await registry.shutdown("quit");
  }
});
