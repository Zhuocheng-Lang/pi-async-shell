// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { awaitView, executionView } from "../src/application/result-views.ts";
import type { ShellAwaitResult, ShellHandle } from "../src/core/types.ts";

function handle(extra: Partial<ShellHandle> = {}): ShellHandle {
  return {
    id: "sh_view", name: "build", command: "secret command", cwd: "/private",
    scope: "workspace", binding: "pipe", status: "failed", pid: 123, pgid: 123,
    startedAt: 1, endedAt: 2, exitCode: 1, signal: null, error: "compiler failed",
    log: { dir: "/private/log", stdout: "out", stderr: "err", combined: "all" },
    bytes: { stdout: 10, stderr: 10, combined: 20, capReached: true },
    notifyOnCompletion: true, triggerOnCompletion: true, delivery: "steer", timeoutSeconds: 30,
    ...extra,
  };
}

test("a high-frequency view keeps only action fields and bounded output", () => {
  const view = executionView(handle(), { text: "first error", truncated: true });
  assert.deepEqual(view, {
    id: "sh_view", name: "build", status: "failed", exitCode: 1,
    signal: null, error: "compiler failed", output: "first error", truncated: true,
  });
  assert.equal(JSON.stringify(view).includes("secret command"), false);
  assert.equal(JSON.stringify(view).includes("/private"), false);
});

test("start, wait and promote projections preserve id, status and diagnostics", () => {
  const running = handle({ id: "sh_running", status: "running", exitCode: undefined, error: undefined });
  const outcome: ShellAwaitResult = {
    condition: "exit",
    settled: true, timedOutWaiting: false, outcomes: [handle()], stillRunning: [running],
    matched: { id: "sh_view", line: "first error", byteOffset: 4 },
  };
  const view = awaitView(outcome, [{ id: "sh_view", text: "first error", truncated: false }], 1234, "note");
  assert.equal(view.waitMs, 1234);
  assert.equal(view.note, "note");
  assert.deepEqual(view.outcomes[0], executionView(handle(), { text: "first error", truncated: false }));
  assert.deepEqual(view.stillRunning[0], executionView(running));
  assert.deepEqual(view.matched, outcome.matched);
  assert.equal("pid" in view.stillRunning[0]!, false);
  assert.equal("log" in view.outcomes[0]!, false);
  assert.equal("scope" in view.outcomes[0]!, false);
});
