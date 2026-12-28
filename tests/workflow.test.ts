// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pty } from "../src/core/platform/capabilities.ts";
import { makeRegistry, tempCwd, waitFor } from "./helpers.ts";

test("start time readiness observes a pattern from spawn without an await", async () => {
  const registry = makeRegistry(tempCwd("pas-ready-"));
  try {
    const handle = await registry.start({
      command: "echo READY; sleep 30",
      scope: "session",
      ready: { pattern: "^READY$" },
    });
    assert.equal(await waitFor(() => typeof registry.status({ id: handle.id }).handles[0]?.readyAt === "number"), true);
    const result = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 1000 });
    assert.equal(result.condition, "ready");
    assert.equal(result.settled, false);
    assert.equal(result.timedOutWaiting, false);
    assert.equal(result.stillRunning[0]?.status, "running");
    assert.equal(typeof result.stillRunning[0]?.readyAt, "number");
  } finally {
    await registry.shutdown("quit");
  }
});

test("ready and exit stay distinct when a process exits before readiness", async () => {
  const registry = makeRegistry(tempCwd("pas-ready-exit-"));
  try {
    const handle = await registry.start({
      command: "echo partial; exit 0",
      scope: "session",
      ready: { pattern: "NEVER_READY" },
    });
    const result = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 5000 });
    assert.equal(result.condition, "ready");
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "completed");
    assert.equal(registry.status({ id: handle.id }).handles[0]?.readyAt, undefined, "an exit does not manufacture readiness");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait from a cursor observes only bytes after that cursor", async () => {
  const cwd = tempCwd("pas-output-");
  const gate = join(cwd, "go");
  const registry = makeRegistry(cwd);
  try {
    const handle = await registry.start({
      command: `echo first; while [ ! -f "${gate}" ]; do sleep 0.02; done; echo second`,
      scope: "session",
    });
    assert.equal(await waitFor(async () => (await registry.read({ id: handle.id, stream: "stdout" })).text.includes("first")), true);
    const page = await registry.read({ id: handle.id, stream: "stdout" });
    assert.ok(page.nextCursor);
    writeFileSync(gate, "");
    const result = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "^second$", stream: "stdout", from: page.nextCursor },
      waitMs: 5000,
    });
    assert.equal(result.condition, "output");
    assert.equal(result.matched?.line, "second");
    assert.equal(result.matched?.byteOffset, 6);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PTY readiness, input, screen and cursor output wait combine without extra polling", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-workflow-"));
  try {
    const handle = await registry.start({
      command: `printf "Proceed? "; read -r line; sleep 0.15; printf "ANSWER[%s]\\n" "$line"; sleep 5`,
      binding: "pty",
      scope: "session",
      ready: { pattern: "Proceed\\?" },
    });
    const ready = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 5000 });
    assert.equal(ready.condition, "ready");
    assert.equal(ready.settled, false);
    assert.equal(ready.stillRunning[0]?.readyAt !== undefined, true);
    const page = await registry.read({ id: handle.id, stream: "combined", mode: "tail" });
    assert.ok(page.nextCursor);
    assert.equal((await registry.send({ id: handle.id, text: "y", keys: ["Enter"], settleMs: 50 })).wrote, true);
    const answered = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "ANSWER\\[y\\]", stream: "combined", from: page.nextCursor },
      waitMs: 3000,
    });
    assert.equal(answered.condition, "output");
    assert.match(answered.matched?.line ?? "", /ANSWER\[y\]/);
    const follow = await registry.read({ id: handle.id, stream: "combined", cursor: page.nextCursor });
    assert.match(follow.text, /ANSWER\[y\]/);
    assert.doesNotMatch(follow.text, /Proceed\?/);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(screen.text, /ANSWER\[y\]/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("waitMs, inline observation and timeoutSeconds keep independent effects", async () => {
  const registry = makeRegistry(tempCwd("pas-budget-"));
  try {
    const handle = await registry.start({ command: "sleep 5", scope: "session", timeoutSeconds: 0.2 });
    const short = await registry.awaitHandles({ ids: handle.id, waitMs: 40 });
    assert.equal(short.timedOutWaiting, true);
    assert.equal(registry.status({ id: handle.id }).handles[0]?.status, "running", "waitMs expiry never kills work");
    const terminal = await registry.awaitHandles({
      ids: handle.id,
      waitMs: process.platform === "win32" ? 8_000 : 3_000,
    });
    assert.equal(terminal.settled, true);
    assert.equal(terminal.outcomes[0]?.status, "timed-out");
  } finally {
    await registry.shutdown("quit");
  }
});
