// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { createAsyncShellImpl } from "../bench/adapters.ts";
import { answerCost } from "../bench/scenarios.ts";
import type { BenchSession, ToolCallResult } from "../bench/harness.ts";

interface RecordedCall {
  name: string;
  params: Record<string, unknown>;
  options?: { timeoutMs?: number };
}

function fakeSession(
  handler: (name: string, params: Record<string, unknown>) => ToolCallResult | Promise<ToolCallResult>,
): { session: BenchSession; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const session = {
    cwd: "/tmp",
    callCount: () => calls.length,
    async callTool(name: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) {
      calls.push({ name, params, options });
      return await handler(name, params);
    },
    messages: () => [],
    waitForCustomType: async () => undefined,
    toolNames: () => [],
    toolSchemas: () => [],
    runTurn: async () => undefined,
    dispose: () => undefined,
  } as BenchSession;
  return { session, calls };
}

const HANDLE_ID = "sh_1234abcd";

test("awaitReady accepts a running handle that became ready", async () => {
  const { session, calls } = fakeSession(() => ({
    ms: 17,
    text: "still running: sh_1234abcd \"bench\" running · 3s so far",
    structured: {
      condition: "ready",
      settled: false,
      timedOutWaiting: false,
      outcomes: [],
      stillRunning: [{ id: HANDLE_ID, name: "bench", status: "running", ready: true }],
    },
  }));
  const impl = createAsyncShellImpl(session);
  const result = await impl.awaitReady(HANDLE_ID, 2000);
  assert.equal(result.ready, true);
  assert.equal(result.ms, 17);
  assert.equal(calls[0]?.name, "shell_await");
  assert.deepEqual(calls[0]?.params.until, { kind: "ready" });
});

test("awaitReady accepts a settled handle with its readiness flag", async () => {
  const { session } = fakeSession(() => ({
    ms: 5,
    text: "sh_1234abcd \"bench\" completed · 10ms",
    structured: {
      condition: "ready",
      settled: true,
      timedOutWaiting: false,
      outcomes: [{ id: HANDLE_ID, name: "bench", status: "completed", ready: true }],
      stillRunning: [],
    },
  }));
  const impl = createAsyncShellImpl(session);
  const result = await impl.awaitReady(HANDLE_ID, 2000);
  assert.equal(result.ready, true);
});

test("awaitReady rejects timeout and settled-without-readiness results", async () => {
  const timeout = fakeSession(() => ({
    ms: 9,
    text: "still running: sh_1234abcd \"bench\" running",
    structured: {
      condition: "ready",
      settled: false,
      timedOutWaiting: true,
      outcomes: [],
      stillRunning: [{ id: HANDLE_ID, name: "bench", status: "running" }],
    },
  }));
  assert.equal((await createAsyncShellImpl(timeout.session).awaitReady(HANDLE_ID, 50)).ready, false);

  const exitedEarly = fakeSession(() => ({
    ms: 4,
    text: "sh_1234abcd \"bench\" completed",
    structured: {
      condition: "ready",
      settled: true,
      timedOutWaiting: false,
      outcomes: [{ id: HANDLE_ID, name: "bench", status: "completed" }],
      stillRunning: [],
    },
  }));
  assert.equal((await createAsyncShellImpl(exitedEarly.session).awaitReady(HANDLE_ID, 50)).ready, false);
});

test("start caches the log path from shell_status without charging its latency", async () => {
  const startText = "Started sh_1234abcd \"bench task\" running";
  const { session, calls } = fakeSession((name) => {
    if (name === "shell_start") {
      return {
        ms: 12,
        text: startText,
        structured: { id: HANDLE_ID, name: "bench task", status: "running" },
      };
    }
    if (name === "shell_status") {
      return {
        ms: 45,
        text: "sh_1234abcd \"bench task\" running · combined log",
        structured: {
          handles: [
            {
              id: HANDLE_ID,
              name: "bench task",
              status: "running",
              log: {
                dir: "/tmp/pas-bench-log",
                stdout: "/tmp/pas-bench-log/stdout.log",
                stderr: "/tmp/pas-bench-log/stderr.log",
                combined: "/tmp/pas-bench-log/combined.log",
              },
              bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
            },
          ],
          running: 1,
          ready: 0,
          workspaceOwner: false,
        },
      };
    }
    throw new Error("unexpected tool: " + name);
  });
  const impl = createAsyncShellImpl(session);
  const started = await impl.start("echo bench");
  assert.equal(started.id, HANDLE_ID);
  assert.equal(started.ms, 12, "the status inspection is bookkeeping, not start latency");
  assert.equal(started.text, startText, "the start result stays the shell_start result");
  assert.deepEqual(calls.map((call) => call.name), ["shell_start", "shell_status"]);
  assert.deepEqual(calls[1]?.params, { id: HANDLE_ID });
  assert.equal(impl.logPath(HANDLE_ID), "/tmp/pas-bench-log/combined.log");
});

test("answer cost does not count echoed commands, log inspection or cleanup as answers", async () => {
  const { session, calls } = fakeSession((name, params) => ({
    ms: 1,
    text: name === "shell_start" ? `${HANDLE_ID} ${params.command}` : "",
  }));
  const result = await answerCost(createAsyncShellImpl(session));
  assert.equal(result.metrics.answerFound, false);
  assert.equal(result.metrics.toolCalls, 3);
  assert.deepEqual(calls.map(({ name }) => name), ["shell_start", "shell_await", "shell_read", "shell_cancel"]);
});
