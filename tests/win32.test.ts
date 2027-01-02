// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import cp, { spawn } from "node:child_process";
import { accessSync } from "node:fs";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { CIM_ROWS_STATEMENT, createWin32Containment, createWin32Identity, execFileCimAsync, parseCimProcesses, parseCreationDate, WINDOWS_CONTAINMENT_NOTE } from "../src/core/platform/win32.ts";
import { createCimHelperExec } from "../src/core/platform/win32-cim-helper.ts";
import { guardUnrootedContainment } from "../src/core/platform/containment-core.ts";
import { resolvePowerShell7 } from "../src/core/shell-policy.ts";

const CIM_EXE = resolvePowerShell7(process.env, accessSync, process.platform);

function row(ProcessId: number, ParentProcessId: number, CreationDate = "20260101120000.500000+480") {
  return { ProcessId, ParentProcessId, CreationDate };
}

test("CIM parser handles empty tables, a single object, and invalid dates", () => {
  assert.deepEqual(parseCimProcesses(""), []);
  assert.deepEqual(parseCimProcesses("[]"), []);
  assert.deepEqual(parseCimProcesses(JSON.stringify(row(100, 0))), [{
    pid: 100, ppid: 0, start: Date.UTC(2026, 0, 1, 4, 0, 0, 500), state: "?",
  }]);
  assert.deepEqual(parseCimProcesses(JSON.stringify([row(100, 0, "bad"), row(200, 0, "20260230120000.000000+000")])), []);
  assert.equal(parseCreationDate("20260101120000.000000-060"), Date.UTC(2026, 0, 1, 13));
  assert.equal(parseCreationDate("2026-01-01T12:00:00.1234567Z"), Date.UTC(2026, 0, 1, 12, 0, 0, 123));
  assert.throws(() => parseCimProcesses("invalid JSON"), SyntaxError);
});

test("Windows caches CIM snapshots and checks creation times before following pid edges", () => {
  let now = 0;
  let calls = 0;
  let rows = [row(100, 0), row(200, 100, "20260101130000.000000+480"), row(300, 100, "20260101100000.000000+480")];
  const identity = createWin32Identity((file, args) => {
    assert.equal(file, CIM_EXE);
    assert.match(args.join(" "), /Get-CimInstance Win32_Process/);
    calls++;
    return JSON.stringify(rows);
  }, () => now);
  const root = identity.processIdentity(100);
  assert.ok(root);
  assert.match(root.bootId, /^\d+$/);
  assert.equal(identity.pgidOf(100), undefined);
  assert.deepEqual(identity.taggedPids("tag"), []);
  assert.deepEqual(identity.groupMembers([{ pgid: 100, since: 0 }]), []);
  assert.deepEqual(identity.descendantsOf([root]), [100, 200]);
  rows = [row(100, 0, "20260101140000.000000+480"), ...rows.slice(1)];
  now = 249;
  assert.equal(identity.identityAlive(root), true);
  assert.equal(calls, 1);
  now = 250;
  assert.equal(identity.identityAlive(root), false);
  assert.deepEqual(identity.descendantsOf([root]), []);
  assert.equal(calls, 2);
});

test("Windows descendants follow orphan children of an exited root but never a reused pid", () => {
  const t0 = "20260101120000.000000+000";
  const tLater = "20260101120005.000000+000";
  const tEarlier = "20260101115900.000000+000";
  const tReuse = "20260101120100.000000+000";
  let rows = [row(100, 0, t0), row(200, 100, tLater), row(300, 100, tEarlier)];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const root = identity.processIdentity(100);
  assert.ok(root);

  rows = [row(200, 100, tLater), row(300, 100, tEarlier)];
  identity.refresh();
  assert.deepEqual(identity.descendantsOf([root]), [200], "children of an exited root are found by parent id and start time");

  rows = [row(100, 0, tReuse), row(500, 100, tLater), row(200, 100, tLater)];
  identity.refresh();
  assert.deepEqual(identity.descendantsOf([root]), [], "a live pid reused with a different start time is never traversed");
});

test("Windows descendants cross exited intermediate processes observed in an earlier snapshot", () => {
  const t0 = "20260101120000.000000+000";
  const t1 = "20260101120001.000000+000";
  const t2 = "20260101120002.000000+000";
  let rows = [row(100, 0, t0), row(150, 100, t1), row(200, 150, t2)];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const root = identity.processIdentity(100);
  assert.ok(root);

  rows = [row(200, 150, t2)];
  identity.refresh();
  assert.deepEqual(identity.descendantsOf([root]), [200]);
});

test("Windows verification never reports gone when the latest CIM snapshot query failed", async () => {
  let now = 0;
  let failCim = false;
  const identity = createWin32Identity(() => {
    if (failCim) throw new Error("spawnSync powershell.exe ETIMEDOUT");
    return "[]";
  }, () => now);
  const containment = createWin32Containment(identity, () => "");
  const roots = [{ bootId: identity.bootId(), pid: 100, start: 1 }];
  assert.equal((await containment.verifyGone("tag", roots)).gone, true);

  failCim = true;
  now = 300;
  assert.equal((await containment.verifyGone("tag", roots)).gone, false, "a failed CIM refresh cannot prove process absence");
});

test("Windows containment uses taskkill once for a live root and its observed tree", async () => {
  let rows = [row(100, 0), row(200, 100)];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const root = identity.processIdentity(100);
  assert.ok(root);
  const calls: string[][] = [];
  const containment = createWin32Containment(identity, (file, args) => {
    calls.push([file, ...args]);
    rows = [];
    return "";
  });
  assert.equal(containment.signalGroup(100, "SIGTERM"), false, "Windows has no process-group signal path");
  assert.equal((await containment.fence({ tag: "tag", identities: [root], pollMs: 1 })).ok, true);
  assert.deepEqual(calls, [["taskkill.exe", "/PID", "100", "/T", "/F"]]);
  assert.deepEqual(await containment.verifyGone("tag", [root]), {
    gone: true, remaining: [], note: "Windows containment only verifies observed processes; detached descendants may survive.",
  });
});

test("Windows fence with zero roots does no process query or kill", async () => {
  let calls = 0;
  const identity = createWin32Identity(() => {
    calls++;
    throw new Error("an empty fence must not query CIM");
  });
  const containment = createWin32Containment(identity, () => {
    calls++;
    throw new Error("an empty fence must not run taskkill");
  });
  assert.deepEqual(await containment.fence({ tag: "tag", identities: [] }), {
    ok: true, remaining: [], rounds: 1,
  });
  assert.deepEqual(await containment.verifyGone("tag", []), {
    gone: true,
    remaining: [],
    note: "Windows containment only verifies observed processes; detached descendants may survive.",
  });
  assert.equal(calls, 0);
});

test("Windows containment kills each independent root once, including nested roots", async () => {
  let rows = [
    row(100, 0),
    row(200, 100),
    row(300, 200),
    row(400, 0),
    row(500, 400),
  ];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const first = identity.processIdentity(100);
  const nested = identity.processIdentity(300);
  const second = identity.processIdentity(400);
  assert.ok(first && nested && second);
  const calls: string[][] = [];
  const containment = createWin32Containment(identity, (file, args) => {
    calls.push([file, ...args]);
    const pid = Number(args[1]);
    const gone = new Set(pid === 100 ? [100, 200, 300] : [400, 500]);
    rows = rows.filter((candidate) => !gone.has(candidate.ProcessId));
    return "";
  });
  assert.deepEqual(
    await containment.fence({ tag: "tag", identities: [first, nested, second], pollMs: 1 }),
    { ok: true, remaining: [], rounds: 2 },
  );
  assert.deepEqual(calls, [
    ["taskkill.exe", "/PID", "100", "/T", "/F"],
    ["taskkill.exe", "/PID", "400", "/T", "/F"],
  ]);
});

test("Windows containment never kills a reused root PID", async () => {
  const originalStart = "20260101120000.000000+000";
  const identity = createWin32Identity(() => JSON.stringify([
    row(100, 0, "20260101130000.000000+000"),
    row(200, 0),
  ]));
  const stale = { bootId: identity.bootId(), pid: 100, start: Date.parse("2026-01-01T12:00:00Z") };
  assert.equal(Date.parse("2026-01-01T12:00:00Z"), Date.UTC(2026, 0, 1, 12));
  assert.equal(parseCreationDate(originalStart), stale.start);
  let kills = 0;
  const containment = createWin32Containment(identity, () => {
    kills++;
    return "";
  });
  assert.deepEqual(await containment.fence({ tag: "tag", identities: [stale] }), {
    ok: true, remaining: [], rounds: 1,
  });
  assert.equal(kills, 0);
  assert.deepEqual(await containment.verifyGone("tag", [stale]), {
    gone: true,
    remaining: [],
    note: "Windows containment only verifies observed processes; detached descendants may survive.",
  });
});

test("Windows taskkill failure does not fan out to every descendant", async () => {
  let rows = [row(100, 0), row(200, 100), row(300, 200)];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const root = identity.processIdentity(100);
  assert.ok(root);
  const calls: string[][] = [];
  const containment = createWin32Containment(identity, (file, args) => {
    calls.push([file, ...args]);

    rows = [];
    throw new Error("a descendant exited before taskkill finished");
  });
  assert.equal((await containment.fence({ tag: "tag", identities: [root], pollMs: 1 })).ok, true);
  assert.deepEqual(calls, [["taskkill.exe", "/PID", "100", "/T", "/F"]]);
});

test("Windows verification reports survivors with the detached-descendant limit", async () => {
  const rows = [row(100, 0), row(200, 100)];
  const identity = createWin32Identity(() => JSON.stringify(rows));
  const root = identity.processIdentity(100);
  assert.ok(root);
  const containment = createWin32Containment(identity, () => "");
  assert.deepEqual(await containment.verifyGone("tag", [root]), {
    gone: false,
    remaining: [100, 200],
    note: "Windows containment only verifies observed processes; detached descendants may survive.",
  });
});

test("Windows cache misses refresh the snapshot while fresh hits stay cached", () => {
  let now = 0;
  let calls = 0;
  let rows = [row(100, 0)];
  const identity = createWin32Identity(() => {
    calls++;
    return JSON.stringify(rows);
  }, () => now);
  const root = identity.processIdentity(100);
  assert.ok(root);
  assert.equal(calls, 1);

  rows.push(row(101, 100, "20260101130000.000000+480"));
  const born = identity.processIdentity(101);
  assert.ok(born, "a PID absent from a fresh cached snapshot is re-queried");
  assert.equal(calls, 2);
  assert.equal(identity.readProcess(101)?.pid, 101);
  assert.equal(calls, 2, "a cache hit inside 250ms does not re-query CIM");

  now = 50;
  rows.push(row(102, 100));
  assert.equal(identity.identityAlive({ ...root, pid: 102 }), true);
  assert.equal(calls, 3);
});

test("a Windows cancellation without process identity roots cannot report verifiedGone", async () => {
  const containment = createWin32Containment(createWin32Identity(() => "[]"));
  const unrooted = await containment.verifyGone("tag", []);
  assert.equal(unrooted.gone, true, "the raw observed-process probe reports nothing alive");

  const guarded = guardUnrootedContainment(unrooted, {
    platform: "win32", hasRoots: false, confirmedExit: false, note: WINDOWS_CONTAINMENT_NOTE,
  });
  assert.equal(guarded.gone, false);
  assert.match(guarded.note ?? "", /Windows/);
  assert.match(guarded.note ?? "", /observed processes/);
  assert.match(guarded.note ?? "", /identity roots/);

  assert.equal(guardUnrootedContainment(unrooted, {
    platform: "win32", hasRoots: false, confirmedExit: true, note: WINDOWS_CONTAINMENT_NOTE,
  }).gone, true, "a confirmed sealed exit does not need cancellation roots");
  assert.equal(guardUnrootedContainment(unrooted, {
    platform: "win32", hasRoots: true, confirmedExit: false, note: WINDOWS_CONTAINMENT_NOTE,
  }).gone, true, "captured identity roots keep the normal containment result");
  assert.equal(guardUnrootedContainment(unrooted, {
    platform: "linux", hasRoots: false, confirmedExit: false,
  }).gone, true);
});

test("Windows CIM failures make one bounded attempt, back off 1000ms, and fail lock liveness closed", () => {
  let now = 0;
  let calls = 0;
  let failCim = true;
  const identity = createWin32Identity(() => {
    calls++;
    if (failCim) throw new Error("spawnSync powershell.exe ETIMEDOUT");
    return JSON.stringify([row(100, 0)]);
  }, () => now);

  const probe = { bootId: identity.bootId(), pid: 100, start: parseCreationDate("20260101120000.500000+480")! };
  assert.equal(identity.lockLiveness(probe), "unknown", "a failed first CIM query is unknown, not proof the holder is dead");
  assert.equal(calls, 1, "a failed CIM query is not immediately retried inside the same call");
  assert.equal(identity.processIdentity(100), undefined);
  assert.equal(calls, 1, "backoff suppresses further PowerShell spawns during the 1000ms window");

  now = 999;
  identity.refresh();
  assert.equal(identity.lockLiveness(probe), "unknown");
  assert.equal(calls, 1, "explicit refresh does not bypass failure backoff");

  now = 1000;
  failCim = false;
  assert.equal(identity.lockLiveness(probe), "alive", "a lock check after backoff queries CIM and confirms the live holder");
  assert.equal(calls, 2);
  assert.equal(identity.lockLiveness({ ...probe, pid: 999 }), "dead", "confirmed absence in a fresh snapshot is dead");
  assert.equal(calls, 3, "each lock liveness probe refreshes the snapshot outside failure backoff");
  const root = identity.processIdentity(100);
  assert.ok(root);
  assert.equal(identity.lockLiveness({ ...root, start: root.start + 1 }), "dead", "a mismatched start time is dead");
  assert.equal(identity.lockLiveness({ ...root, bootId: "different-boot" }), "dead", "a different boot id is dead");

  const beforeFailure = calls;
  now += 250;
  failCim = true;
  assert.equal(identity.lockLiveness(root), "unknown", "a failed refresh with only a stale snapshot is unknown");
  assert.equal(calls, beforeFailure + 1);
  assert.equal(identity.identityAlive(root), true, "general liveness still reuses the loaded snapshot");
  assert.equal(calls, beforeFailure + 1, "reuse of the stale snapshot stays inside the backoff budget");
  assert.equal(identity.lockLiveness(root), "unknown", "repeated lock checks inside failure backoff stay unknown");
  assert.equal(calls, beforeFailure + 1, "repeated lock checks inside backoff do not spawn PowerShell");
});

test("default CIM exec enforces a 2500ms timeout and backs off 1000ms after a real timeout", () => {
  const originalExecFileSync = cp.execFileSync;
  let invocations = 0;
  let observedTimeout: number | undefined;
  let observedMaxBuffer: number | undefined;

  const fakeExec = (file: string, args: readonly string[], options?: { timeout?: number; maxBuffer?: number }) => {
    invocations += 1;
    assert.equal(file, CIM_EXE);
    assert.ok(args.includes("-NonInteractive"));
    assert.ok(args.includes("-OutputFormat") && args.includes("Text"));
    assert.ok(args.some((arg) => arg.includes("Get-CimInstance Win32_Process")));
    observedTimeout = options?.timeout;
    observedMaxBuffer = options?.maxBuffer;
    return originalExecFileSync(
      process.execPath,
      ["-e", "setTimeout(() => process.stdout.write('[]'), 8000)"],
      options as never,
    ) as unknown as string;
  };
  cp.execFileSync = fakeExec as unknown as typeof cp.execFileSync;
  syncBuiltinESMExports();

  try {
    const identity = createWin32Identity();
    const probe = { bootId: identity.bootId(), pid: 100, start: 1 };
    const started = Date.now();
    assert.equal(identity.lockLiveness(probe), "unknown", "a timed-out CIM query fails closed as unknown");
    const elapsed = Date.now() - started;

    assert.equal(observedTimeout, 2500, "default CIM exec passes a 2500ms timeout to execFileSync");
    assert.equal(observedMaxBuffer, 16 * 1024 * 1024);
    assert.ok(elapsed >= 2_000 && elapsed < 6_000, `an 8s child must be killed near 2.5s, took ${elapsed}ms`);
    assert.equal(invocations, 1, "a timeout does not retry inside the same lookup");

    assert.equal(identity.lockLiveness(probe), "unknown", "liveness stays unknown inside failure backoff");
    assert.equal(invocations, 1, "backoff suppresses a second PowerShell spawn right after a timeout");
  } finally {
    cp.execFileSync = originalExecFileSync;
    syncBuiltinESMExports();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("refreshAsync and lockLivenessAsync share snapshot flags, TTL and 1000ms failure backoff without sync exec", async () => {
  let now = 0;
  let asyncCalls = 0;
  let syncCalls = 0;
  let failAsync = false;
  let rows = [row(100, 0)];
  const identity = createWin32Identity(() => {
    syncCalls++;
    throw new Error("sync exec must not be used on the async path");
  }, () => now, async () => {
    asyncCalls++;
    if (failAsync) throw new Error("async CIM failed");
    return JSON.stringify(rows);
  });

  const start = parseCreationDate("20260101120000.500000+480")!;
  const probe = { bootId: identity.bootId(), pid: 100, start };
  assert.equal(await identity.lockLivenessAsync(probe), "alive");
  assert.equal(identity.snapshotVerified(), true);
  assert.equal(asyncCalls, 1);

  await identity.refreshAsync();
  assert.equal(await identity.processIdentityAsync(100).then((value) => value?.start), start);
  assert.equal(asyncCalls, 2, "refreshAsync invalidates the TTL so the next async read queries");
  assert.equal((await identity.readProcessAsync(100))?.pid, 100);
  assert.equal(asyncCalls, 2, "a read within 250ms reuses the snapshot loaded after refreshAsync");

  failAsync = true;
  now = 250;
  assert.equal(await identity.lockLivenessAsync(probe), "unknown", "a failed fresh async probe is unknown even with a stale good snapshot");
  assert.equal(identity.snapshotVerified(), false);
  assert.equal(asyncCalls, 3);
  assert.equal(await identity.lockLivenessAsync(probe), "unknown");
  await identity.refreshAsync();
  assert.equal(await identity.lockLivenessAsync(probe), "unknown");
  assert.equal(asyncCalls, 3, "neither lockLivenessAsync nor refreshAsync bypasses the 1000ms failure backoff");
  assert.equal(await identity.identityAliveAsync(probe), true, "general liveness reuses the stale snapshot inside backoff");
  assert.equal(asyncCalls, 3);

  now = 1249;
  assert.equal(await identity.lockLivenessAsync(probe), "unknown");
  assert.equal(asyncCalls, 3);
  now = 1250;
  failAsync = false;
  rows = [row(100, 0, "20260101130000.000000+480")];
  assert.equal(await identity.lockLivenessAsync(probe), "dead", "after backoff a fresh query that misses the old start is dead");
  assert.equal(identity.snapshotVerified(), true);
  assert.equal(asyncCalls, 4);
  assert.equal(await identity.lockLivenessAsync({ ...probe, bootId: "other-boot" }), "dead");
  assert.equal(asyncCalls, 5, "each sequential lockLivenessAsync probe outside backoff queries afresh");
  assert.equal(syncCalls, 0);
});

test("lockLivenessAsync fresh=false uses the cached snapshot while fresh=true forces a new query", async () => {
  let now = 0;
  let calls = 0;
  const identity = createWin32Identity(() => {
    throw new Error("sync exec forbidden");
  }, () => now, async () => {
    calls++;
    return JSON.stringify([row(100, 0)]);
  });
  const probe = { bootId: identity.bootId(), pid: 100, start: parseCreationDate("20260101120000.500000+480")! };
  assert.equal(await identity.lockLivenessAsync(probe, false), "alive");
  assert.equal(calls, 1);
  assert.equal(await identity.lockLivenessAsync(probe, false), "alive");
  assert.equal(calls, 1, "fresh=false reuses a snapshot inside the 250ms TTL");
  assert.equal(await identity.lockLivenessAsync(probe), "alive");
  assert.equal(calls, 2, "fresh=true queries outside failure backoff");
  now = 300;
  assert.equal(await identity.lockLivenessAsync(probe, false), "alive");
  assert.equal(calls, 3, "fresh=false queries once the 250ms TTL expires");
});

test("default async CIM exec passes bounded execFile options and applies failure backoff on timeout, non-zero exit, maxBuffer and bad JSON", async () => {
  const originalExecFile = cp.execFile;
  let now = 0;
  let mode: "ok" | "timeout" | "exit" | "maxBuffer" | "badJson" = "ok";
  let rows = [row(100, 0)];
  const seenOptions: Array<Record<string, unknown>> = [];
  let invocations = 0;

  const fakeExecFile = (file: string, args: readonly string[], options: Record<string, unknown>, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    invocations++;
    seenOptions.push(options);
    assert.equal(file, CIM_EXE);
    assert.deepEqual(args.slice(0, 6), ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command"]);
    assert.match(String(args[6]), /Get-CimInstance Win32_Process/);
    queueMicrotask(() => {
      if (mode === "ok") {
        callback(null, JSON.stringify(rows), "");
      } else if (mode === "timeout") {
        const error = Object.assign(new Error("timed out"), { code: "ETIMEDOUT", killed: true });
        callback(error, JSON.stringify([row(999, 0)]), "");
      } else if (mode === "exit") {
        callback(Object.assign(new Error("exit 1"), { code: 1 }), "{\"ProcessId\":999", "");
      } else if (mode === "maxBuffer") {
        callback(Object.assign(new Error("maxBuffer exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), JSON.stringify([row(999, 0)]), "");
      } else {
        callback(null, "{not-json", "");
      }
    });
    return {} as ReturnType<typeof cp.execFile>;
  };

  cp.execFile = fakeExecFile as unknown as typeof cp.execFile;
  syncBuiltinESMExports();
  try {
    const identity = createWin32Identity(undefined, () => now, execFileCimAsync);
    const start = parseCreationDate("20260101120000.500000+480")!;
    const probe = { bootId: identity.bootId(), pid: 100, start };

    assert.equal(await identity.lockLivenessAsync(probe), "alive");
    assert.equal(identity.snapshotVerified(), true);
    assert.equal(seenOptions.length, 1);
    assert.equal(seenOptions[0]?.timeout, 2500);
    assert.equal(seenOptions[0]?.windowsHide, true);
    assert.equal(seenOptions[0]?.encoding, "utf8");
    assert.equal(seenOptions[0]?.maxBuffer, 16 * 1024 * 1024);

    for (const [nextMode, failureAt] of [["timeout", 300], ["exit", 1300], ["maxBuffer", 2300], ["badJson", 3300]] as const) {
      mode = nextMode;
      now = failureAt;
      const before = invocations;
      assert.equal(await identity.lockLivenessAsync(probe), "unknown", `${nextMode} fails closed as unknown`);
      assert.equal(invocations, before + 1, `${nextMode} makes exactly one query attempt`);
      assert.equal(identity.snapshotVerified(), false);
      assert.equal((await identity.processIdentityAsync(999)), undefined, `${nextMode} never applies partial stdout rows`);
      assert.equal((await identity.processIdentityAsync(100))?.start, start, `${nextMode} keeps the last good snapshot in backoff`);
      assert.equal(invocations, before + 1, `${nextMode} enters 1000ms backoff`);
    }

    mode = "ok";
    now = 4300;
    assert.equal(await identity.lockLivenessAsync(probe), "alive");
    assert.equal(identity.snapshotVerified(), true);
    assert.equal(invocations, 6);
  } finally {
    cp.execFile = originalExecFile;
    syncBuiltinESMExports();
  }
});

test("async execFile CIM refresh, fence, verifyGone and lock liveness never call execFileSync", async () => {
  const originalExecFile = cp.execFile;
  const originalExecFileSync = cp.execFileSync;
  let rows = [row(100, 0), row(200, 100)];
  let cimCalls = 0;
  let taskkillCalls = 0;
  let syncCalls = 0;

  const fakeExecFile = (
    file: string,
    _args: readonly string[],
    _options: Record<string, unknown>,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (file === CIM_EXE) {
      cimCalls++;
      const payload = JSON.stringify(rows);
      queueMicrotask(() => callback(null, payload, ""));
    } else if (file === "taskkill.exe") {
      taskkillCalls++;
      queueMicrotask(() => {
        rows = [];
        callback(null, "", "");
      });
    } else {
      throw new Error(`unexpected executable ${file}`);
    }
    return {} as ReturnType<typeof cp.execFile>;
  };

  cp.execFile = fakeExecFile as unknown as typeof cp.execFile;
  cp.execFileSync = (() => {
    syncCalls++;
    throw new Error("execFileSync must not run on the async path");
  }) as typeof cp.execFileSync;
  syncBuiltinESMExports();

  try {
    const identity = createWin32Identity(undefined, undefined, execFileCimAsync);
    const containment = createWin32Containment(identity, undefined, execFileCimAsync);
    const root = await identity.processIdentityAsync(100);
    assert.ok(root);
    assert.equal(cimCalls, 1);

    assert.equal(await identity.lockLivenessAsync(root), "alive");
    assert.equal(cimCalls, 2);
    assert.equal(await identity.identityAliveAsync(root), true);
    assert.deepEqual(await identity.descendantsOfAsync([root]), [100, 200]);

    const beforeFenceCim = cimCalls;
    const fenced = await containment.fence({ tag: "tag", identities: [root], pollMs: 1, deadlineMs: 5000 });
    assert.deepEqual(fenced, { ok: true, remaining: [], rounds: 2 });
    assert.equal(taskkillCalls, 1);
    assert.ok(cimCalls > beforeFenceCim, "each fence round refreshes CIM asynchronously");

    assert.deepEqual(await containment.verifyGone("tag", [root]), {
      gone: true,
      remaining: [],
      note: "Windows containment only verifies observed processes; detached descendants may survive.",
    });
    assert.equal(syncCalls, 0, "no async probe, fence or verifyGone call touched execFileSync");
  } finally {
    cp.execFile = originalExecFile;
    cp.execFileSync = originalExecFileSync;
    syncBuiltinESMExports();
  }
});

test("async fence and verifyGone refresh asynchronously every round and never report gone after a failed refresh", async () => {
  let now = 0;
  let failCim = false;
  let rows = [row(100, 0), row(200, 100)];
  let syncCalls = 0;
  let asyncCalls = 0;
  let refreshCalls = 0;
  const baseIdentity = createWin32Identity(() => {
    syncCalls++;
    throw new Error("sync CIM forbidden");
  }, () => now, async () => {
    asyncCalls++;
    if (failCim) throw new Error("CIM unavailable");
    return JSON.stringify(rows);
  });
  const identity = {
    ...baseIdentity,
    async refreshAsync() {
      refreshCalls++;
      return baseIdentity.refreshAsync();
    },
  };
  const containment = createWin32Containment(identity, () => {
    throw new Error("sync taskkill forbidden");
  }, async () => {
    throw new Error("taskkill must not run in this verification test");
  });

  const root = (await identity.processIdentityAsync(100))!;
  assert.equal((await containment.verifyGone("tag", [root])).gone, false);
  assert.ok(refreshCalls >= 1, "verifyGone refreshes asynchronously at entry");

  failCim = true;
  now = 300;
  const refreshesBefore = refreshCalls;
  const failed = await containment.verifyGone("tag", [root]);
  assert.equal(failed.gone, false, "a failed async refresh cannot prove process absence even when stale cache lists nobody");
  assert.equal(refreshCalls, refreshesBefore + 1);
  assert.equal(syncCalls, 0);

  failCim = false;
  now = 1300;
  rows = [row(100, 0)];
  let roundRefreshes = 0;
  const multiRoundIdentity = {
    ...identity,
    async refreshAsync() {
      roundRefreshes++;
      return baseIdentity.refreshAsync();
    },
  };
  const kills: string[] = [];
  const killingContainment = createWin32Containment(multiRoundIdentity, () => "", async (file) => {
    kills.push(file);
    rows = [];
    return "";
  });
  const beforeRoundCim = asyncCalls;
  const result = await killingContainment.fence({ tag: "tag", identities: [root], pollMs: 1, deadlineMs: 5000 });
  assert.deepEqual(result, { ok: true, remaining: [], rounds: 2 });
  assert.equal(roundRefreshes, 2, "fence calls refreshAsync on every round");
  assert.equal(asyncCalls - beforeRoundCim, 2, "each fence round runs one async CIM query rather than falling back to sync exec");
  assert.deepEqual(kills, ["taskkill.exe"]);
  assert.equal(syncCalls, 0);
});

test("concurrent out-of-order async CIM completions never let an older snapshot or failure overwrite newer state", async () => {
  let now = 0;
  const start = parseCreationDate("20260101120000.500000+480")!;
  const pending: Array<{ resolve: (raw: string) => void; reject: (error: Error) => void }> = [];
  const take = () => {
    const item = pending.shift();
    assert.ok(item, "an async CIM query is pending");
    return item;
  };
  const identity = createWin32Identity(() => JSON.stringify([row(100, 0)]), () => now, () =>
    new Promise<string>((resolve, reject) => pending.push({ resolve, reject })));

  const first = identity.processIdentityAsync(100);
  const second = identity.lockLivenessAsync({ bootId: identity.bootId(), pid: 300, start });
  assert.equal(pending.length, 2, "two forced concurrent probes start independent async queries");

  const firstQuery = take();
  const secondQuery = take();
  secondQuery.resolve(JSON.stringify([row(300, 0)]));
  assert.equal(await second, "alive");
  assert.equal(identity.snapshotVerified(), true);

  firstQuery.resolve(JSON.stringify([row(100, 0)]));
  await first;
  assert.deepEqual(identity.listProcesses().map((entry) => entry.pid), [300], "the older snapshot resolved last is discarded");
  assert.equal(await identity.lockLivenessAsync({ bootId: identity.bootId(), pid: 300, start }, false), "alive");

  identity.refresh();
  const older = identity.processIdentityAsync(100);
  identity.refresh();
  const newer = identity.processIdentityAsync(300);
  assert.equal(pending.length, 2, "refresh() starts a new generation instead of joining an invalidated in-flight query");
  const olderQuery = take();
  const newerQuery = take();

  newerQuery.reject(new Error("newer query failed"));
  await newer;
  assert.equal(identity.snapshotVerified(), false);

  olderQuery.resolve(JSON.stringify([row(100, 0)]));
  await older;
  assert.equal(identity.snapshotVerified(), false, "an older success cannot clear a newer query's failure state or backoff");
  assert.deepEqual(identity.listProcesses().map((entry) => entry.pid), [300], "the discarded older success cannot replace the last good snapshot");
  now = 1000;
  const recovered = identity.lockLivenessAsync({ bootId: identity.bootId(), pid: 300, start });
  assert.equal(pending.length, 1, "backoff from the newer failure expires after 1000ms, not after the discarded older completion");
  take().resolve(JSON.stringify([row(300, 0)]));
  assert.equal(await recovered, "alive");

  identity.refresh();
  const staleAsync = identity.processIdentityAsync(100);
  assert.equal(pending.length, 1);
  identity.refresh();
  assert.equal(identity.readProcess(100)?.pid, 100, "a sync query runs while an async query is in flight");
  take().resolve(JSON.stringify([row(555, 0)]));
  await staleAsync;
  assert.deepEqual(identity.listProcesses().map((entry) => entry.pid), [100], "an async query started before a completed sync query cannot overwrite it");
});

function pidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidRunning(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return !pidRunning(pid);
}

function fakeHelperScript(handlerBody: string, exitOnEof = true): string {
  return [
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk;",
    "  let i = buf.indexOf('\\n');",
    "  while (i >= 0) {",
    "    const line = buf.slice(0, i); buf = buf.slice(i + 1);",
    "    if (line.trim()) handle(JSON.parse(line));",
    "    i = buf.indexOf('\\n');",
    "  }",
    "});",
    exitOnEof ? "process.stdin.on('end', () => process.exit(0));" : "setInterval(() => {}, 1000);",
    handlerBody,
  ].join("\n");
}

const FAKE_DELAYED_SCRIPT = fakeHelperScript([
  "let count = 0;",
  "function handle(req) {",
  "  count += 1; const n = count;",
  "  process.stdout.write('banner noise\\n');",
  "  process.stdout.write('PASCIM1:{broken\\n');",
  "  setTimeout(() => process.stdout.write('PASCIM1:' + JSON.stringify({ id: req.id, ok: true, data: 'reply-' + n }) + '\\n'), n === 1 ? 35 : 5);",
  "}",
].join("\n"));

const FAKE_HANG_SCRIPT = fakeHelperScript("function handle() {}");

const FAKE_CIM_SCRIPT = fakeHelperScript(
  "const PAYLOAD = " + JSON.stringify(JSON.stringify([row(100, 0)])) + ";\n" +
  "function handle(req) { process.stdout.write('PASCIM1:' + JSON.stringify({ id: req.id, ok: true, data: PAYLOAD }) + '\\n'); }",
);

function fakeHelperSpawner(script: string, onSpawn?: (child: ReturnType<typeof spawn>) => void) {
  return (_command: string) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
    onSpawn?.(child);
    return child;
  };
}

test("CIM helper ignores non-protocol lines, matches concurrent replies by id and cleans up on close", async () => {
  let spawns = 0;
  let childPid: number | undefined;
  const helperExec = createCimHelperExec(CIM_ROWS_STATEMENT, {
    timeoutMs: 2000,
    spawnHelper: fakeHelperSpawner(FAKE_DELAYED_SCRIPT, (child) => {
      spawns++;
      childPid = child.pid;
    }),
  });
  try {
    const [first, second] = await Promise.all([
      helperExec("pwsh.exe", []),
      helperExec("pwsh.exe", []),
    ]);
    assert.equal(first, "reply-1");
    assert.equal(second, "reply-2");
    assert.equal(spawns, 1, "concurrent requests share one helper process");
    assert.equal(helperExec.helperPid(), childPid);
    assert.ok(childPid && pidRunning(childPid));

    helperExec.close();
    assert.equal(helperExec.helperPid(), undefined);
    assert.equal(await waitPidExit(childPid!, 5000), true, "close() terminates the helper process");
    await assert.rejects(helperExec("pwsh.exe", []), /CIM helper is closed/);
  } finally {
    helperExec.close();
  }
});

test("CIM helper timeout kills helper, enters lockLivenessAsync 1000ms backoff and respawns cleanly afterwards", async () => {
  let now = 0;
  let syncCalls = 0;
  const spawnedPids: number[] = [];
  const helperExec = createCimHelperExec(CIM_ROWS_STATEMENT, {
    timeoutMs: 400,
    spawnHelper: (command) => {
      const index = spawnedPids.length;
      return fakeHelperSpawner(index === 0 ? FAKE_HANG_SCRIPT : FAKE_CIM_SCRIPT, (child) => {
        assert.ok(child.pid);
        spawnedPids.push(child.pid);
      })(command);
    },
  });
  const identity = createWin32Identity(() => {
    syncCalls++;
    throw new Error("sync exec forbidden");
  }, () => now, helperExec);
  const probe = {
    bootId: identity.bootId(),
    pid: 100,
    start: parseCreationDate("20260101120000.500000+480")!,
  };
  try {
    assert.equal(await identity.lockLivenessAsync(probe), "unknown");
    assert.equal(identity.snapshotVerified(), false);
    assert.equal(spawnedPids.length, 1);
    assert.equal(helperExec.helperPid(), undefined, "timed-out helper is dropped immediately");
    const firstPid = spawnedPids[0]!;
    assert.equal(await waitPidExit(firstPid, 3000), true, "timed-out helper process was killed");

    now = 999;
    assert.equal(await identity.lockLivenessAsync(probe), "unknown");
    assert.equal(spawnedPids.length, 1, "1000ms failure backoff suppresses spawning a replacement helper");

    now = 1000;
    assert.equal(await identity.lockLivenessAsync(probe), "alive");
    assert.equal(identity.snapshotVerified(), true);
    assert.equal(spawnedPids.length, 2, "after backoff a clean replacement helper serves the query");
    assert.notEqual(spawnedPids[1], firstPid);
    const secondPid = spawnedPids[1]!;
    helperExec.close();
    assert.equal(await waitPidExit(secondPid, 3000), true);
    assert.equal(syncCalls, 0);
  } finally {
    helperExec.close();
  }
});

test("CIM helper error frames and unexpected helper exit reject and replace the failed helper", async () => {
  const errorScript = fakeHelperScript(
    "function handle(req) { process.stdout.write('PASCIM1:' + JSON.stringify({ id: req.id, ok: false, error: 'cim provider boom' }) + '\\n'); }",
  );
  for (const [firstScript, pattern] of [[errorScript, /cim provider boom/], ["process.exit(7);", /CIM helper exited/]] as const) {
    let calls = 0;
    const owned = createCimHelperExec(CIM_ROWS_STATEMENT, {
      timeoutMs: 2000,
      spawnHelper: (command) => {
        calls++;
        if (calls === 1) return spawn(process.execPath, ["-e", firstScript], { stdio: ["pipe", "pipe", "ignore"] });
        return spawn(process.execPath, ["-e", FAKE_CIM_SCRIPT], { stdio: ["pipe", "pipe", "ignore"] });
      },
    });
    try {
      await assert.rejects(owned("pwsh.exe", []), pattern);
      assert.equal(owned.helperPid(), undefined, "failed helper is dropped from manager state");
      assert.ok(await owned("pwsh.exe", []).then((raw) => parseCimProcesses(raw).length === 1));
      assert.equal(calls, 2, "next request after failure spawns a fresh helper");
    } finally {
      owned.close();
    }
  }
});

test("CIM helper exits on stdin EOF when its parent is hard-killed", async () => {
  const helperUrl = new URL("../src/core/platform/win32-cim-helper.ts", import.meta.url).href;
  const fakeScriptJson = JSON.stringify(FAKE_CIM_SCRIPT);
  const parentScript = [
    `import { createCimHelperExec } from ${JSON.stringify(helperUrl)};`,
    'import { spawn } from "node:child_process";',
    `const script = ${fakeScriptJson};`,
    "const exec = createCimHelperExec('unused', { spawnHelper: () => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }) });",
    "await exec('pwsh.exe', []);",
    "process.stdout.write('HELPER_PID=' + exec.helperPid() + '\\n');",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  parent.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  try {
    const deadline = Date.now() + 10_000;
    while (!/HELPER_PID=\d+/.test(output) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const match = /HELPER_PID=(\d+)/.exec(output);
    assert.ok(match, `parent reported a live helper pid, got: ${output}`);
    const helperPid = Number(match[1]);
    assert.equal(pidRunning(helperPid), true);

    parent.kill("SIGKILL");
    await once(parent, "exit");
    assert.equal(await waitPidExit(helperPid, 5000), true, "helper exits on stdin EOF after parent SIGKILL");
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
  }
});

test("an idle CIM helper that ignores EOF still does not block natural Node exit and is killed on exit", async () => {
  const helperUrl = new URL("../src/core/platform/win32-cim-helper.ts", import.meta.url).href;
  const stubbornScript = fakeHelperScript(
    "function handle(req) { process.stdout.write('PASCIM1:' + JSON.stringify({ id: req.id, ok: true, data: 'ok' }) + '\\n'); }",
    false,
  );
  const childScript = [
    `import { createCimHelperExec } from ${JSON.stringify(helperUrl)};`,
    'import { spawn } from "node:child_process";',
    `const script = ${JSON.stringify(stubbornScript)};`,
    "const exec = createCimHelperExec('unused', { spawnHelper: () => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }) });",
    "await exec('pwsh.exe', []);",
    "process.stdout.write('HELPER_PID=' + exec.helperPid() + '\\n');",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  try {
    const result = await Promise.race([
      once(child, "exit"),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`child Node process did not exit with an idle helper: ${output}`)), 10_000);
        child.once("exit", () => clearTimeout(timer));
      }),
    ]) as [number | null, NodeJS.Signals | null];
    assert.equal(result[0], 0);
    const match = /HELPER_PID=(\d+)/.exec(output);
    assert.ok(match, "child reported helper pid before exiting");
    assert.equal(await waitPidExit(Number(match[1]), 5000), true, "process exit cleanup killed the helper that ignores EOF");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

test("default CIM helper launcher spawns PowerShell 7 with UTF-8 script and never Windows PowerShell 5.x", async () => {
  const originalSpawn = cp.spawn;
  const realSpawn = spawn;
  const seen: Array<{ file: string; args: string[] }> = [];
  cp.spawn = ((file: string, args: readonly string[]) => {
    seen.push({ file: String(file), args: [...args] });
    return realSpawn(process.execPath, ["-e", FAKE_CIM_SCRIPT], { stdio: ["pipe", "pipe", "ignore"] });
  }) as unknown as typeof cp.spawn;
  syncBuiltinESMExports();
  const helper = createCimHelperExec(CIM_ROWS_STATEMENT);
  try {
    const result = await helper("pwsh.exe", []);
    assert.equal(parseCimProcesses(result).length, 1);
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0]!.file, "powershell.exe");
    assert.match(seen[0]!.file, /pwsh(\.exe)?$/i);
    assert.ok(seen[0]!.args.includes("-OutputFormat") && seen[0]!.args.includes("Text"));
    assert.ok(seen[0]!.args.includes("-NonInteractive"));
    const encIndex = seen[0]!.args.indexOf("-EncodedCommand");
    assert.ok(encIndex >= 0, "helper script is passed via -EncodedCommand");
    const script = Buffer.from(seen[0]!.args[encIndex + 1]!, "base64").toString("utf16le");
    assert.ok(script.includes("[Console]::OutputEncoding"));
    assert.ok(script.includes("UTF8Encoding"));
    assert.ok(script.includes("PASCIM1:"));
  } finally {
    helper.close();
    cp.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});

test("real PowerShell CIM helper serves fresh queries from one warm process and default async path never calls execFileSync", { skip: process.platform !== "win32", timeout: 60_000 }, async () => {
  const helperExec = createCimHelperExec(CIM_ROWS_STATEMENT);
  const identity = createWin32Identity(undefined, undefined, helperExec);
  const sleeper1 = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  let sleeper2: ReturnType<typeof spawn> | undefined;
  try {
    assert.ok(await identity.processIdentityAsync(sleeper1.pid!), "helper finds the first live process");
    const warmPid = helperExec.helperPid();
    assert.ok(warmPid);

    sleeper2 = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
    await identity.refreshAsync();
    assert.ok(await identity.processIdentityAsync(sleeper2.pid!), "warm helper sees a process spawned after the first query");
    assert.equal(helperExec.helperPid(), warmPid, "both queries ran in the same PowerShell helper process");

    sleeper1.kill("SIGKILL");
    await once(sleeper1, "exit");
    await identity.refreshAsync();
    assert.equal(await identity.processIdentityAsync(sleeper1.pid!), undefined, "warm helper does not cache exited processes");
    assert.equal(helperExec.helperPid(), warmPid);

    const originalExecFileSync = cp.execFileSync;
    let syncCalls = 0;
    cp.execFileSync = (() => {
      syncCalls++;
      throw new Error("execFileSync must not run on the default async CIM path");
    }) as typeof cp.execFileSync;
    syncBuiltinESMExports();
    try {
      const prodIdentity = createWin32Identity();
      const own = await prodIdentity.processIdentityAsync(process.pid);
      assert.ok(own && own.pid === process.pid, "default production helper resolves our own process identity");
      assert.equal(await prodIdentity.lockLivenessAsync(own), "alive");
      const containment = createWin32Containment(prodIdentity);
      const verify = await containment.verifyGone("nonexistent-tag", [own]);
      assert.equal(verify.gone, false);
      assert.ok(verify.remaining.includes(process.pid), "verifyGone observes our live pid from a fresh helper query");
      const absent = { bootId: own.bootId, pid: 999_999, start: 1 };
      assert.equal((await containment.fence({ tag: "nonexistent-tag", identities: [absent], pollMs: 5 })).ok, true);
      assert.equal(syncCalls, 0);
    } finally {
      cp.execFileSync = originalExecFileSync;
      syncBuiltinESMExports();
    }
  } finally {
    helperExec.close();
    if (sleeper1.exitCode === null) sleeper1.kill("SIGKILL");
    if (sleeper2 && sleeper2.exitCode === null) sleeper2.kill("SIGKILL");
  }
});

test("real PowerShell CIM helper exits on stdin EOF after its parent is hard-killed", { skip: process.platform !== "win32", timeout: 60_000 }, async () => {
  const helperUrl = new URL("../src/core/platform/win32-cim-helper.ts", import.meta.url).href;
  const parentScript = [
    `import { createCimHelperExec } from ${JSON.stringify(helperUrl)};`,
    `import { CIM_ROWS_STATEMENT } from ${JSON.stringify(new URL("../src/core/platform/win32.ts", import.meta.url).href)};`,
    "const exec = createCimHelperExec(CIM_ROWS_STATEMENT);",
    "await exec('pwsh.exe', []);",
    "process.stdout.write('HELPER_PID=' + exec.helperPid() + '\\n');",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", parentScript], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  parent.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  try {
    const deadline = Date.now() + 20_000;
    while (!/HELPER_PID=\d+/.test(output) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const match = /HELPER_PID=(\d+)/.exec(output);
    assert.ok(match, `PowerShell helper started and answered a query, got: ${output}`);
    const helperPid = Number(match[1]);
    assert.equal(pidRunning(helperPid), true);

    parent.kill("SIGKILL");
    await once(parent, "exit");
    assert.equal(await waitPidExit(helperPid, 10_000), true, "real PowerShell helper exits on stdin EOF after parent SIGKILL");
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
  }
});

test("default production CIM helper on Windows does not keep an idle Node process alive", { skip: process.platform !== "win32", timeout: 60_000 }, async () => {
  const win32Url = new URL("../src/core/platform/win32.ts", import.meta.url).href;
  const script = [
    `import { createWin32Identity } from ${JSON.stringify(win32Url)};`,
    "const identity = createWin32Identity();",
    "const own = await identity.processIdentityAsync(process.pid);",
    "process.stdout.write(JSON.stringify({ ok: !!own, pid: own && own.pid }) + '\\n');",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  try {
    const result = await Promise.race([
      once(child, "exit"),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`node process stayed alive on an idle helper: ${output}`)), 20_000);
        child.once("exit", () => clearTimeout(timer));
      }),
    ]) as [number | null, NodeJS.Signals | null];
    assert.equal(result[0], 0, `child exited cleanly without killing the helper manually: ${output}`);
    const parsed = JSON.parse(output.trim()) as { ok: boolean; pid: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.pid, child.pid);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
