// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { createWin32Containment, createWin32Identity, parseCimProcesses, parseCreationDate, WINDOWS_CONTAINMENT_NOTE } from "../src/core/platform/win32.ts";
import { guardUnrootedContainment } from "../src/core/platform/containment-core.ts";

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
    assert.equal(file, "powershell.exe");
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
    assert.equal(file, "powershell.exe");
    assert.ok(args.includes("-NonInteractive"));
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
