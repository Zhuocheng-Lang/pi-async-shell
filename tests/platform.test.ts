// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";

import { test } from "node:test";

import {
  capabilitiesFor,
  platform,
  procfs,
  pty,
  signals,
} from "../src/core/platform/capabilities.ts";
import {
  createDarwinIdentity,
  parseBootTime,
  parsePsList,
  parsePsStat,
  psChildEnvironment,
} from "../src/core/platform/darwin.ts";
import { EXEC_TAG_ENV } from "../src/core/platform/containment-core.ts";
import { parseProcStat } from "../src/core/platform/linux.ts";

const SYSCTL = "{ sec = 1717000000, usec = 123456 } Sat May 29 12:00:00 2024\n";

const PS = [
  "    1     0     1 Thu Apr  4 12:00:00 2024",
  "  100     1   100 Thu Apr  4 12:34:56 2024",
  "  200   100   100 Thu Apr  4 12:35:00 2024",
  "  300   100   300 Thu Apr  4 12:35:01 2024",
  "  400     1   400 Thu Apr  4 12:36:00 2024",
].join("\n");

const ENV = [
  "  100 /bin/sh -c work PI_ASYNC_SHELL_EXEC=sh_test",
  "  200 sleep 60",
  "  300 /bin/sh -c other PI_ASYNC_SHELL_EXEC=sh_other",
  "  500 /bin/sh -c partial PI_ASYNC_SHELL_EXEC=sh_test_extra",
].join("\n");

function fakeExec(file: string, args: readonly string[]): string {
  if (file === "sysctl") return SYSCTL;
  if (file === "ps" && args[0] === "-axo") return PS;
  if (file === "ps" && args[0] === "-Eaxww") return ENV;
  if (file === "ps" && args[0] === "-p") {
    const pid = Number(args[1]);
    return PS.split("\n")
      .filter((line) => Number(line.trim().split(/\s+/)[0]) === pid)
      .map((line) => line.replace(/^(\s*\d+\s+\d+\s+\d+\s+)/, "$1S   "))
      .join("\n");
  }
  throw new Error("unexpected command: " + file + " " + args.join(" "));
}

test("platform capabilities select the supported implementation", () => {
  assert.equal(capabilitiesFor("linux").procfs, true);
  assert.equal(capabilitiesFor("linux").signals, true);
  assert.equal(capabilitiesFor("linux").pty, true);
  assert.equal(capabilitiesFor("darwin").procfs, false);
  assert.equal(capabilitiesFor("darwin").signals, true);
  assert.equal(capabilitiesFor("darwin").pty, true);

  assert.equal(capabilitiesFor("linux").jobObjects, false);
  assert.equal(capabilitiesFor("darwin").jobObjects, false);
  assert.deepEqual(capabilitiesFor("win32"), {
    platform: "win32", procfs: false, jobObjects: true, signals: false, pty: true, identity: true, supported: true,
  });
  assert.equal(platform, process.platform);
  assert.equal(procfs, capabilitiesFor(process.platform).procfs);
  assert.equal(signals, capabilitiesFor(process.platform).signals);
  assert.equal(pty, capabilitiesFor(process.platform).pty);
});

test("assertSupported accepts Linux, macOS and Windows and refuses the rest", async () => {
  const { assertSupported } = await import("../src/core/platform/capabilities.ts");
  assert.doesNotThrow(() => assertSupported("linux"));
  assert.doesNotThrow(() => assertSupported("darwin"));
  assert.doesNotThrow(() => assertSupported("win32"));
  assert.throws(() => assertSupported("freebsd"), /does not support freebsd/);
  assert.throws(() => assertSupported("freebsd"), /Supported platforms: linux, darwin, win32\./);
});

test("darwin boot id parses sysctl kern.boottime", () => {
  assert.equal(parseBootTime(SYSCTL), "1717000000.123456");
  assert.equal(parseBootTime("{ sec = 42 } Thu Jan  1 00:00:42 1970"), "42.0");
  assert.throws(() => parseBootTime("not a boottime"), /kern.boottime/);
});

test("darwin process table parses one ps snapshot", () => {
  const rows = parsePsList(PS);
  assert.equal(rows.length, 5);
  assert.deepEqual(
    rows.map((row) => [row.pid, row.ppid, row.pgid]),
    [
      [1, 0, 1],
      [100, 1, 100],
      [200, 100, 100],
      [300, 100, 300],
      [400, 1, 400],
    ],
  );
  assert.equal(rows[1]?.start, Math.floor(Date.parse("Thu Apr  4 12:34:56 2024") / 1000));
  assert.equal(rows.every((row) => row.state === "?"), true);
  assert.deepEqual(parsePsList(""), []);
  assert.deepEqual(parsePsList("garbage"), []);
});

test("darwin treats a vanished PID as absent but propagates probe errors", () => {
  const identity = createDarwinIdentity((file, args) => {
    if (file === "ps" && args[0] === "-p") {
      throw Object.assign(new Error("ps exited 1"), {
        status: 1,
        stdout: "\n",
        stderr: args[1] === "999" ? "" : "ps: unexpected error",
      });
    }
    return fakeExec(file, args);
  });
  assert.equal(identity.processIdentity(999), undefined);
  assert.equal(identity.identityAlive({ pid: 999, bootId: identity.bootId(), start: 1 }), false);
  assert.throws(() => identity.readProcess(998), /ps exited 1/);
  assert.equal(identity.readProcess(999_999), undefined);
});

test("darwin identity, descendants and groups use the parsed snapshot", () => {
  const identity = createDarwinIdentity(fakeExec);
  const root = identity.processIdentity(100);
  assert.ok(root);
  assert.equal(root.bootId, "1717000000.123456");
  assert.equal(root.pid, 100);
  assert.equal(root.pgid, 100);
  assert.equal(root.start, Math.floor(Date.parse("Thu Apr  4 12:34:56 2024") / 1000));

  assert.deepEqual(identity.descendantsOf([root]), [100, 200, 300]);
  assert.deepEqual(identity.groupMembers([{ pgid: 100, since: 0 }]), [100, 200]);
  assert.deepEqual(identity.taggedPids("sh_test"), [100]);
  assert.deepEqual(identity.taggedPids("sh_missing"), []);
  assert.equal(identity.identityAlive(root), true);
  assert.equal(identity.identityAlive({ ...root, start: root.start + 1 }), false);
});

test("darwin ps states keep the BSD first character", () => {
  assert.equal(parsePsStat("  7     1     7 Ss+ Thu Apr  4 12:00:00 2024")?.state, "S");
  assert.equal(parsePsStat("  8     1     8 Z+  Thu Apr  4 12:00:00 2024")?.state, "Z");
});

test("the ps child runs in the C locale without the execution tag", () => {
  const previous = process.env[EXEC_TAG_ENV];
  process.env[EXEC_TAG_ENV] = "sh_tagged";
  try {
    const env = psChildEnvironment();
    assert.equal(env.LC_ALL, "C");
    assert.equal(env[EXEC_TAG_ENV], undefined);
  } finally {
    if (previous === undefined) delete process.env[EXEC_TAG_ENV];
    else process.env[EXEC_TAG_ENV] = previous;
  }
});

test("linux proc stat parsing reads fields after a comm with spaces and parentheses", () => {
  const fields = ["S", "1", "2", ...Array.from({ length: 16 }, () => "0"), "4242"];
  const stat = parseProcStat(123, `123 (a) b) ${fields.join(" ")}\n`);
  assert.deepEqual(stat, { pid: 123, state: "S", ppid: 1, pgid: 2, start: 4242 });
  assert.equal(parseProcStat(123, "no close paren"), undefined);
});
