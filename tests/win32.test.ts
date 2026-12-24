// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createWin32Containment, createWin32Identity, parseCimProcesses, parseCreationDate } from "../src/core/platform/win32.ts";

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
