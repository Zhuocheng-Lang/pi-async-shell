// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { CompletionCoordinator } from "../src/application/completion-coordinator.ts";
import { ShellService } from "../src/application/shell-service.ts";
import { executionView } from "../src/application/result-views.ts";
import type {
  ShellCompletionPort,
  ShellControlPort,
  ShellKernel,
  ShellObservationPort,
} from "../src/application/types.ts";
import type {
  CompletionRecord,
  ShellAwaitResult,
  ShellHandle,
  ShellReadResult,
  ShellStatus,
} from "../src/core/types.ts";
import { makeRegistry, tempCwd } from "./helpers.ts";

function handle(id = "sh_test", status: ShellStatus = "running", extra: Partial<ShellHandle> = {}): ShellHandle {
  return {
    id,
    name: id,
    command: "echo test",
    cwd: "/tmp",
    scope: "session",
    binding: "pipe",
    status,
    startedAt: 1,
    log: { dir: `/tmp/${id}`, stdout: "stdout", stderr: "stderr", combined: "combined" },
    bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
    notifyOnCompletion: true,
    triggerOnCompletion: true,
    ...extra,
  };
}

function readResult(id: string, text = "preview"): ShellReadResult {
  return {
    id,
    status: "completed",
    stream: "combined",
    text,
    truncated: false,
    range: { endByte: text.length },
  };
}

function awaitResult(extra: Partial<ShellAwaitResult> = {}): ShellAwaitResult {
  return {
    condition: "exit",
    settled: true,
    timedOutWaiting: false,
    outcomes: [handle("sh_done", "completed")],
    stillRunning: [],
    ...extra,
  };
}

function unusedKernel(overrides: Partial<ShellKernel> = {}): ShellKernel {
  const unexpected = (operation: string) => async () => {
    throw new Error(`unexpected ${operation} call`);
  };
  return {
    start: unexpected("start"),
    awaitHandles: unexpected("awaitHandles"),
    read: unexpected("read"),
    send: unexpected("send"),
    cancel: unexpected("cancel"),
    promote: unexpected("promote"),
    status: () => { throw new Error("unexpected status call"); },
    ...overrides,
  };
}

function completionPort() {
  const events: string[] = [];
  const port: ShellCompletionPort = {
    claimSettles(ids) {
      events.push(`claim:${ids.join(",")}`);
    },
    consumeSettles(handles, consumed) {
      for (const item of handles) consumed.add(item.id);
      events.push(`consume:${handles.map((item) => item.id).join(",")}`);
    },
    releaseSettles(ids, consumed) {
      events.push(`release:${ids.join(",")}:${[...consumed].sort().join(",")}`);
    },
    async withClaim(ids, fn) {
      port.claimSettles(ids);
      const consumed = new Set<string>();
      try {
        return await fn({ consume: (handles) => port.consumeSettles(handles, consumed) });
      } finally {
        port.releaseSettles(ids, consumed);
      }
    },
  };
  return { port, events };
}

test("start forwards parameters, settles inline within the 1s window, and returns its preview", async () => {
  const started = handle("sh_start");
  const settled = handle("sh_start", "completed", { exitCode: 0 });
  const calls: { start?: unknown; await?: unknown; read?: unknown; signal?: AbortSignal } = {};
  const kernel = unusedKernel({
    async start(params) {
      calls.start = params;
      return started;
    },
    async awaitHandles(params, signal) {
      calls.await = params;
      calls.signal = signal;
      return awaitResult({ outcomes: [settled] });
    },
    async read(params) {
      calls.read = params;
      return readResult(started.id, "inline output");
    },
  });
  const { port, events } = completionPort();
  const service = new ShellService(kernel, port);
  const controller = new AbortController();
  const input = {
    command: "echo test",
    name: "characterization",
    cwd: "/work",
    env: { EXPLICIT: "value" },
    scope: "session" as const,
    binding: "pipe" as const,
    timeoutSeconds: 20,
    notify: true,
    request: "same-request",
  };

  const output = await service.start(input, { signal: controller.signal });

  assert.deepEqual(calls.start, input);
  assert.deepEqual(calls.await, { ids: started.id, waitMs: 1_000, includeOutputPreview: false });
  assert.equal(calls.signal, controller.signal);
  assert.deepEqual(calls.read, { id: started.id, mode: "tail", lines: 20 });
  assert.equal(output.handle, settled);
  assert.equal(output.settledInline, true);
  assert.equal(output.inlineSettleMs, 1_000);
  assert.equal(output.preview, "inline output");
  assert.deepEqual(output.result, {
    ...executionView(settled, { text: "inline output", truncated: false }),
    settledInline: true,
  });
  assert.deepEqual(events, ["claim:sh_start", "consume:sh_start", "release:sh_start:sh_start"]);
});

function recordFor(item: ShellHandle): CompletionRecord {
  return {
    id: item.id,
    name: item.name,
    status: item.status,
    scope: item.scope,
    binding: item.binding,
    startedAt: item.startedAt,
    endedAt: item.endedAt ?? item.startedAt + 1500,
    durationMs: 1500,
    log: item.log,
    bytes: item.bytes,
  };
}

test("start hands late settles after the inline deadline to the completion channel without consuming them", async () => {
  const started = handle("sh_late");
  const settled = handle("sh_late", "completed", { exitCode: 0, endedAt: started.startedAt + 1500 });
  const coordinator = new CompletionCoordinator();
  const kernel = unusedKernel({
    async start() { return started; },
    async awaitHandles(_params, _signal, options) {
      coordinator.settle({ ...started }, recordFor(settled));
      if (options?.consumeOnTimeout !== false) settled.consumedByAwait = true;
      return awaitResult({ settled: true, timedOutWaiting: true, outcomes: [settled], stillRunning: [] });
    },
  });
  const service = new ShellService(kernel, coordinator);
  const output = await service.start({ command: "sleep 1.2; echo late" });
  assert.equal(output.settledInline, false);
  assert.equal(output.result.settledInline, undefined);
  assert.equal(settled.consumedByAwait ?? false, false, "a settle past the inline deadline is not marked consumedByAwait");
  assert.deepEqual(coordinator.takePending().map((item) => item.id), [started.id], "the completion reaches the normal channel once");
  assert.deepEqual(coordinator.takePending(), []);
});

test("start reports a handle that already settled during admission inline from the inline wait", async () => {
  const settledAtAdmission = handle("sh_fast_settled", "completed", { exitCode: 0, endedAt: 400 });
  const coordinator = new CompletionCoordinator();
  let seenWaitMs: number | undefined;
  const kernel = unusedKernel({
    async start() { return settledAtAdmission; },
    async awaitHandles(params) {
      seenWaitMs = params.waitMs;
      return awaitResult({ settled: true, timedOutWaiting: false, outcomes: [settledAtAdmission], stillRunning: [] });
    },
    async read() { return readResult(settledAtAdmission.id, "settled output"); },
  });
  const service = new ShellService(kernel, coordinator);
  const output = await service.start({ command: "echo fast" });
  assert.equal(seenWaitMs, 1_000);
  assert.equal(output.settledInline, true);
  assert.deepEqual(coordinator.takePending(), []);
});

test("start consumes a genuine inline settle so the completion channel never duplicates it", async () => {
  const started = handle("sh_quick");
  const settled = handle("sh_quick", "completed", { exitCode: 0, endedAt: started.startedAt + 300 });
  const coordinator = new CompletionCoordinator();
  const kernel = unusedKernel({
    async start() { return started; },
    async awaitHandles() {
      coordinator.settle({ ...started }, recordFor(settled));
      return awaitResult({ settled: true, timedOutWaiting: false, outcomes: [settled], stillRunning: [] });
    },
    async read() { return readResult(started.id, "quick output"); },
  });
  const service = new ShellService(kernel, coordinator);
  const output = await service.start({ command: "echo quick" });
  assert.equal(output.settledInline, true);
  assert.deepEqual(coordinator.takePending(), [], "an inline settle is delivered in the start result only");
});

test("start preserves aborted, unsettled, and preview-failure branches", async () => {
  const started = handle("sh_live");
  let awaitCalls = 0;
  let readCalls = 0;
  const { port, events } = completionPort();
  const kernel = unusedKernel({
    async start() { return started; },
    async awaitHandles() {
      awaitCalls += 1;
      return awaitResult({ settled: false, timedOutWaiting: true, outcomes: [], stillRunning: [started] });
    },
    async read() {
      readCalls += 1;
      throw new Error("preview unavailable");
    },
  });
  const service = new ShellService(kernel, port);

  const controller = new AbortController();
  controller.abort();
  await service.start({ command: "echo test" }, { signal: controller.signal });
  assert.equal(awaitCalls, 0, "a pre-aborted start never opens an inline wait");
  assert.equal(readCalls, 0);
  assert.deepEqual(events, [], "an aborted start claims no completion");

  const running = await service.start({ command: "echo test" });
  assert.equal(running.handle, started);
  assert.equal(running.settledInline, false);
  assert.equal(running.preview, undefined);
  assert.deepEqual(events, ["claim:sh_live", "release:sh_live:"]);

  const settled = handle("sh_live", "completed");
  const settledService = new ShellService(unusedKernel({
    async start() { return started; },
    async awaitHandles() { return awaitResult({ outcomes: [settled] }); },
    async read() { throw new Error("preview unavailable"); },
  }), port);
  const withoutPreview = await settledService.start({ command: "echo test" });
  assert.equal(withoutPreview.settledInline, true);
  assert.equal(withoutPreview.preview, undefined, "a preview failure does not change the execution result");
});

test("wait preserves parameters, combines all notes, consumes outcomes, and returns requested previews", async () => {
  const outcome = handle("sh_done", "completed");
  const running = handle("sh_running");
  const calls: { await?: unknown; read?: unknown; signal?: AbortSignal } = {};
  const { port, events } = completionPort();
  const kernel = unusedKernel({
    async awaitHandles(params, signal) {
      events.push("kernel:await");
      calls.await = params;
      calls.signal = signal;
      return awaitResult({
        settled: false,
        timedOutWaiting: true,
        outcomes: [outcome],
        stillRunning: [running],
        note: "stderr maps to combined.",
      });
    },
    async read(params) {
      calls.read = params;
      return readResult(outcome.id, "await output");
    },
  });
  const service = new ShellService(kernel, port);
  const controller = new AbortController();
  const input = { ids: [outcome.id, running.id], mode: "any" as const, waitMs: 99_999 };

  const output = await service.wait(input, { signal: controller.signal });

  assert.deepEqual(calls.await, { ...input, waitMs: 50_000 });
  assert.equal(calls.signal, controller.signal);
  assert.deepEqual(calls.read, { id: outcome.id, mode: "tail", lines: 20 });
  assert.deepEqual(output.previews, [{ id: outcome.id, text: "await output", truncated: false }]);
  assert.equal(output.result.waitMs, 50_000);
  assert.equal(output.clampNote, "waitMs 99999 clamped to 50000.");
  assert.match(output.timeoutNote ?? "", /End the turn and let completion delivery resume the work/);
  assert.equal(
    output.result.note,
    "stderr maps to combined. waitMs 99999 clamped to 50000. The wait expired. Nothing was killed. End the turn and let completion delivery resume the work. Do not issue another blocking await for the same work.",
  );
  assert.deepEqual(events, ["claim:sh_done,sh_running", "kernel:await", "consume:sh_done", "release:sh_done,sh_running:sh_done"]);
});

test("wait does not consume an aborted result and honors includeOutputPreview false", async () => {
  const outcome = handle("sh_aborted", "completed");
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  const { port, events } = completionPort();
  const service = new ShellService(unusedKernel({
    async awaitHandles() {
      return awaitResult({ settled: true, timedOutWaiting: true, outcomes: [outcome] });
    },
    async read() {
      reads += 1;
      return readResult(outcome.id);
    },
  }), port);

  const output = await service.wait(
    { ids: outcome.id, waitMs: 100, includeOutputPreview: false },
    { signal: controller.signal },
  );

  assert.deepEqual(output.result.outcomes[0], executionView(outcome));
  assert.equal(reads, 0);
  assert.deepEqual(output.previews, []);
  assert.deepEqual(events, ["claim:sh_aborted", "release:sh_aborted:"]);
});

test("wait releases its claim when the kernel rejects", async () => {
  const { port, events } = completionPort();
  const service = new ShellService(unusedKernel({
    async awaitHandles() { throw new Error("kernel failed"); },
  }), port);

  await assert.rejects(service.wait({ ids: "sh_failure" }), /kernel failed/);
  assert.deepEqual(events, ["claim:sh_failure", "release:sh_failure:"]);
});

test("wait timeout advice distinguishes exit wake-ups from every non-resumable condition", async () => {
  const running = handle("sh_wait");
  const { port } = completionPort();
  let response = awaitResult({ settled: false, timedOutWaiting: true, outcomes: [], stillRunning: [running] });
  const service = new ShellService(unusedKernel({
    async awaitHandles() { return response; },
  }), port);

  const resumable = await service.wait({ ids: running.id });
  assert.match(resumable.timeoutNote ?? "", /End the turn/);

  for (const testCase of [
    { input: { ids: running.id, until: { kind: "ready" as const } }, extra: {} },
    { input: { ids: running.id }, extra: { readyAt: 10 } },
    { input: { ids: running.id }, extra: { notifyOnCompletion: false } },
    { input: { ids: running.id }, extra: { scope: "workspace" as const } },
  ]) {
    response = awaitResult({
      settled: false,
      timedOutWaiting: true,
      outcomes: [],
      stillRunning: [handle(running.id, "running", testCase.extra)],
    });
    const output = await service.wait(testCase.input);
    assert.match(output.timeoutNote ?? "", /No completion event is guaranteed/);
  }

  response = awaitResult({ outcomes: [], stillRunning: [running], settled: false, timedOutWaiting: false });
  const satisfied = await service.wait({ ids: running.id, until: { kind: "ready" } });
  assert.equal(satisfied.timeoutNote, undefined);
  assert.equal(satisfied.result.note, undefined);
});

test("start and wait apply the existing default observation windows", async () => {
  const started = handle("sh_defaults");
  let inlineWaitMs: number | undefined;
  let waitMs: number | undefined;
  const service = new ShellService(unusedKernel({
    async start() { return started; },
    async awaitHandles(params) {
      if (params.includeOutputPreview === false) {
        inlineWaitMs = params.waitMs;
        return awaitResult({ settled: false, outcomes: [], stillRunning: [started] });
      }
      waitMs = params.waitMs;
      return awaitResult({ settled: false, outcomes: [], stillRunning: [started] });
    },
  }), completionPort().port);

  await service.start({ command: "echo test" });
  await service.wait({ ids: started.id });

  assert.equal(inlineWaitMs, 1_000);
  assert.equal(waitMs, 30_000);
});

test("start does not consume an inline settle after the caller aborts", async () => {
  const started = handle("sh_inline_abort");
  const settled = handle(started.id, "completed");
  const controller = new AbortController();
  const { port, events } = completionPort();
  const service = new ShellService(unusedKernel({
    async start() { return started; },
    async awaitHandles() {
      controller.abort();
      return awaitResult({ outcomes: [settled] });
    },
  }), port);

  const output = await service.start(
    { command: "echo test" },
    { signal: controller.signal },
  );

  assert.equal(output.handle, started);
  assert.equal(output.settledInline, false);
  assert.deepEqual(events, ["claim:sh_inline_abort", "release:sh_inline_abort:"]);
});

test("wait ignores an optional preview failure without changing the outcome", async () => {
  const outcome = handle("sh_preview_failure", "completed");
  const { port, events } = completionPort();
  const service = new ShellService(unusedKernel({
    async awaitHandles() { return awaitResult({ outcomes: [outcome] }); },
    async read() { throw new Error("preview unavailable"); },
  }), port);

  const output = await service.wait({ ids: outcome.id });

  assert.deepEqual(output.result.outcomes[0], executionView(outcome));
  assert.deepEqual(output.previews, []);
  assert.deepEqual(events, ["claim:sh_preview_failure", "consume:sh_preview_failure", "release:sh_preview_failure:sh_preview_failure"]);
});

test("read, send, promote, cancel, and status delegate exact inputs and outputs without Pi", async () => {
  const calls: Array<[string, unknown, AbortSignal | undefined]> = [];
  const read = readResult("sh_one", "log");
  const send = { id: "sh_one", wrote: true, screen: "screen" };
  const promoted = handle("sh_one", "running", { scope: "workspace" });
  const cancelled = [{ id: "sh_one", status: "cancelled" as const, verifiedGone: true }];
  const status = { handles: [promoted], running: 1, ready: 0, workspaceOwner: true };
  const kernel = unusedKernel({
    async read(params, signal) { calls.push(["read", params, signal]); return read; },
    async send(params) { calls.push(["send", params, undefined]); return send; },
    async promote(params) { calls.push(["promote", params, undefined]); return promoted; },
    async cancel(params) { calls.push(["cancel", params, undefined]); return cancelled; },
    status(params) { calls.push(["status", params, undefined]); return status; },
  });
  const service = new ShellService(kernel, completionPort().port);
  const controller = new AbortController();

  assert.equal(await service.read({ id: "sh_one", mode: "grep", pattern: "x" }, { signal: controller.signal }), read);
  assert.equal(await service.send({ id: "sh_one", text: "x", request: "send-once" }), send);
  const promotedResult = await service.promote({ id: "sh_one", adopterNotification: true });
  assert.equal(promotedResult.handle, promoted);
  assert.deepEqual(promotedResult.result, executionView(promoted));
  assert.equal(await service.cancel({ ids: "sh_one", ladder: "force" }), cancelled);
  assert.equal(service.status({ id: "sh_one" }), status);

  assert.deepEqual(calls, [
    ["read", { id: "sh_one", mode: "grep", pattern: "x" }, controller.signal],
    ["send", { id: "sh_one", text: "x", request: "send-once" }, undefined],
    ["promote", { id: "sh_one", adopterNotification: true }, undefined],
    ["cancel", { ids: "sh_one", ladder: "force" }, undefined],
    ["status", { id: "sh_one" }, undefined],
  ]);
});

test("ShellService executes real Kernel use cases with no Pi session", async () => {
  const registry = makeRegistry(tempCwd());
  registry.setWorkspaceOwner(true);
  const service = new ShellService(registry, completionPort().port);
  try {
    const started = await service.start({
      command: "echo application-layer; sleep 30",
      scope: "session",
    });
    assert.equal(started.result.status, "running");

    const listed = service.status({ id: started.result.id });
    assert.equal(listed.handles[0]?.command, "echo application-layer; sleep 30");

    const observed = await service.wait({
      ids: started.result.id,
      until: { kind: "output", pattern: "application-layer" },
      waitMs: 5000,
    });
    assert.equal(observed.result.matched?.line, "application-layer");

    const promoted = await service.promote({ id: started.result.id });
    assert.equal(promoted.handle.scope, "workspace");

    const cancelled = await service.cancel({ ids: started.result.id, ladder: "force" });
    assert.equal(cancelled[0]?.verifiedGone, true);

    const waited = await service.wait({ ids: started.result.id, waitMs: 5000 });
    assert.equal(waited.result.outcomes[0]?.status, "cancelled");

    const output = await service.read({ id: started.result.id, mode: "tail" });
    assert.match(output.text, /application-layer/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("observation and control ports are separate compile-time surfaces", () => {
  const observation: ShellObservationPort = {
    async read() { return readResult("sh_ro"); },
    status() { return { handles: [], running: 0, ready: 0, workspaceOwner: false }; },
  };
  const control: ShellControlPort = {
    async start() { return handle("sh_ro"); },
    async awaitHandles() { return awaitResult(); },
    async send() { return { id: "sh_ro", wrote: true }; },
    async cancel() { return []; },
    async promote() { return handle("sh_ro"); },
  };
  // @ts-expect-error observation-only ports cannot perform control operations
  const rejectedControl: ShellControlPort = observation;
  // @ts-expect-error control-only ports cannot observe execution state
  const rejectedObservation: ShellObservationPort = control;
  void rejectedControl;
  void rejectedObservation;
});
