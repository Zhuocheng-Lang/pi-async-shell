// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { makeRegistry, releaseGate, shellPath, sleep, tempCwd, testShell, waitFor } from "./helpers.ts";
import { createHarness, customMessages, completionForId, releaseHandle } from "./fixtures/extension-e2e-harness.ts";

test("codemode reaches a directly visible tool through real nested host events", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const calls: Record<string, any>[] = [];
  const observer = (pi: ExtensionAPI) => {
    pi.on("tool_call", async (event) => {
      calls.push({ ...event });
    });
  };
  const harness = await createHarness({
    nativeHost: true,
    codemodeOnly: true,
    extensionFactories: [observer],
  });
  try {
    assert.equal(harness.toolDefinition("shell_status").exposure ?? "direct", "direct");
    harness.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("codemode", { code: "return await tools.shell_status({})" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("codemode done"),
    ]);
    await harness.session.prompt("inspect shell status through codemode");
    const nested = calls.find((event) => event.toolName === "shell_status");
    assert.ok(nested, "the observer must see the real deferred shell_status call");
    assert.ok(nested.parentToolCallId, "a codemode call has a parent tool call ID");
    assert.ok(nested.toolCallId.startsWith(`${nested.parentToolCallId}/`));
    const outer = harness.session.messages.find(
      (message) => message.role === "toolResult" && (message as any).toolName === "codemode",
    ) as any;
    assert.ok(outer, "only the outer codemode result enters the transcript");
    assert.equal(outer.nestedCalls?.calls?.[0]?.name, "shell_status");
    assert.equal(outer.nestedCalls?.complete, true);
    assert.equal(calls.some((event) => event.toolName === "shell_status" && !event.parentToolCallId), false);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("ctx.executeTool preserves shell identity, nested events, and permission blocks", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const calls: Record<string, any>[] = [];
  let blocked = false;
  const observer = (pi: ExtensionAPI) => {
    pi.on("tool_call", async (event) => {
      calls.push({ ...event });
      if (blocked && event.toolName === "shell_status") {
        return { block: true, reason: "probe denied" };
      }
    });
    pi.registerTool({
      name: "native_probe",
      label: "Native execution probe",
      description: "Call shell_status through the host nested-tool path",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _update, ctx) {
        const outcome = await ctx.executeTool("shell_status", {});
        return { content: [{ type: "text", text: JSON.stringify(outcome) }], details: {} };
      },
    });
  };
  const harness = await createHarness({ nativeHost: true, extensionFactories: [observer] });
  try {
    const invoke = async () => {
      harness.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("native_probe", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("probe done"),
      ]);
      await harness.session.prompt("invoke the native probe");
      const outer = harness.session.messages.filter(
        (message) => message.role === "toolResult" && (message as any).toolName === "native_probe",
      ).at(-1) as any;
      return outer;
    };
    const allowed = await invoke();
    assert.equal(allowed.nestedCalls?.calls?.[0]?.name, "shell_status");
    assert.equal(allowed.nestedCalls?.calls?.[0]?.status, "ok");
    const nested = calls.filter((event) => event.toolName === "shell_status").at(-1);
    assert.ok(nested?.parentToolCallId);
    assert.ok(nested?.toolCallId.startsWith(`${nested.parentToolCallId}/`));

    blocked = true;
    const denied = await invoke();
    const text = (denied.content as { type: string; text?: string }[])
      .map((block) => block.text ?? "")
      .join("\n");
    assert.match(text, /probe denied/);
    assert.equal(denied.nestedCalls?.calls?.[0]?.status, "error");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("ctx.executeTool reaches all six deferred operations through real host validation", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const outcomes: { name: string; isError?: boolean; structured?: any }[] = [];
  const caller = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "all_deferred_probe",
      label: "All deferred operations probe",
      description: "Call every deferred shell operation through ctx.executeTool",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _update, ctx) {
        const call = async (name: string, args: Record<string, unknown>) => {
          const outcome: any = await ctx.executeTool(name, args);
          outcomes.push({ name, isError: outcome.isError, structured: outcome.result?.structuredContent });
          return outcome.result?.structuredContent;
        };
        const started = await call("shell_start", {
          command: "echo probe-ready; sleep 30",
          scope: "session",
          binding: "pty",
          ready: { pattern: "probe-ready" },
          timeoutSeconds: 5,
          notify: false,
        });
        const id = started.id as string;
        await call("shell_await", { ids: id, until: { kind: "output", pattern: "probe-ready", stream: "combined" }, waitMs: 5000 });
        await call("shell_read", { id, stream: "combined", mode: "tail" });
        await call("shell_send", { id, text: "x", settleMs: 20 });
        await call("shell_promote", { id, to: "workspace" });
        await call("shell_status", { id });
        await call("shell_cancel", { ids: id, ladder: "force" });
        return { content: [{ type: "text", text: JSON.stringify(outcomes) }], details: {} };
      },
    });
  };
  const harness = await createHarness({ nativeHost: true, extensionFactories: [caller] });
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("all_deferred_probe", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("all deferred probe done"),
    ]);
    await harness.session.prompt("invoke every deferred shell operation through the host");
    const deferred = ["shell_await", "shell_read", "shell_send", "shell_promote", "shell_status", "shell_cancel"];
    for (const name of deferred) {
      const outcome = outcomes.find((item) => item.name === name);
      assert.ok(outcome, `${name} must run through ctx.executeTool`);
      assert.equal(outcome.isError, false, `${name} must pass host validation and execution`);
    }
    const outer = harness.session.messages.filter(
      (message) => message.role === "toolResult" && (message as any).toolName === "all_deferred_probe",
    ).at(-1) as any;
    assert.equal(outer.isError, false);
    assert.equal(outer.nestedCalls?.complete, true);
    assert.deepEqual(
      outer.nestedCalls?.calls?.map((call: any) => call.name).filter((name: string) => deferred.includes(name)).sort(),
      [...deferred].sort(),
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an await in mode all holds a sibling's settle until both are reported", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const start = async (name: string) => {
      const result = await harness.callToolResult("shell_start", {
        command: `echo READY; ${releaseGate}; echo ${name}-settled`,
        scope: "session",
        ready: { pattern: "^READY$" },
      });
      const status = await harness.callToolResult("shell_status", { id: result.structuredContent.id });
      return { ...result.structuredContent, log: status.structuredContent.handles[0].log };
    };
    const first = await start("first");
    const second = await start("second");
    const firstId = first.id;
    const secondId = second.id;
    assert.ok(firstId && secondId, "both starts must carry a handle id");
    const pending = harness.callToolResult("shell_await", {
      ids: [firstId, secondId],
      mode: "all",
      waitMs: 20_000,
    });
    writeFileSync(join(first.log.dir, "release"), "");
    const status = async (id: string) =>
      (await harness.callToolResult("shell_status", { id })).structuredContent.handles[0].status;
    assert.ok(await waitFor(async () => (await status(firstId)) === "completed", 5000));
    assert.equal(await status(secondId), "running");
    assert.equal(completionForId(harness.session, firstId), undefined, firstId);
    writeFileSync(join(second.log.dir, "release"), "");
    const awaited = await pending;
    assert.equal(awaited.structuredContent.settled, true);
    assert.equal(awaited.structuredContent.outcomes.length, 2);
    assert.equal(awaited.structuredContent.waitMs, 20_000);
    const text = (awaited.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.match(text, new RegExp(firstId));
    assert.match(text, new RegExp(secondId));
    await sleep(100);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("a wait that expires before the exit leaves the outcome to the completion channel", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; ${releaseGate}; echo late-exit`,
      scope: "session",
      ready: { pattern: "^READY$" },
    });
    const handle = started.structuredContent;
    const status = await harness.callToolResult("shell_status", { id: handle.id });
    const logDir = status.structuredContent.handles[0].log.dir;
    const awaited = await harness.callToolResult("shell_await", { ids: [handle.id], waitMs: 150 });
    assert.equal(awaited.structuredContent.timedOutWaiting, true);
    assert.equal(awaited.structuredContent.outcomes.length, 0);
    writeFileSync(join(logDir, "release"), "");
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, handle.id))), true);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("a readiness wait leaves a later exit to the completion channel", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"; ${releaseGate}; echo ready-then-exit`,
      scope: "session",
      ready: { pattern: "^READY$" },
      notify: true,
    });
    const id = started.structuredContent.id as string;
    const ready = await harness.callToolResult("shell_await", {
      ids: id,
      until: { kind: "ready" },
      waitMs: 5000,
    });
    assert.equal(ready.structuredContent.condition, "ready");
    assert.equal(ready.structuredContent.settled, false);
    assert.equal(ready.structuredContent.stillRunning[0]?.ready, true);
    await releaseHandle(harness, id);
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, id)), 10_000), true);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an aborted await hands its held settle back to the completion channel", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const slowStarted = await harness.callToolResult("shell_start", {
      command: `echo SLOW_READY; ${releaseGate}; echo slow-done`,
      scope: "session",
      ready: { pattern: "^SLOW_READY$" },
      notify: false,
    });
    const slowId = slowStarted.structuredContent.id as string;
    const quickStarted = await harness.callToolResult("shell_start", {
      command: `echo QUICK_READY; ${releaseGate}; echo aborted-await-quick`,
      scope: "session",
      ready: { pattern: "^QUICK_READY$" },
      notify: true,
    });
    const quickId = quickStarted.structuredContent.id as string;
    assert.ok(quickId && slowId, "both starts must carry a handle id");
    const controller = new AbortController();
    const pending = harness.callToolResult(
      "shell_await",
      { ids: [quickId, slowId], mode: "all", waitMs: 60_000 },
      controller.signal,
    );
    await sleep(100);
    await releaseHandle(harness, quickId);
    const settledWhileWaiting = await waitFor(
      async () => (await harness.callTool("shell_status", { id: quickId })).includes("completed"),
    );
    assert.equal(settledWhileWaiting, true, "the quick handle must settle before the abort");
    assert.equal(
      customMessages(harness.session, "async-shell-completion").length,
      0,
      "a claimed settle is held, not announced",
    );
    controller.abort();
    const aborted = await pending;
    assert.equal(aborted.structuredContent.settled, false);
    assert.equal(
      await waitFor(() => Boolean(completionForId(harness.session, quickId))),
      true,
      "the released record must still be announced",
    );
    const status = await harness.callToolResult("shell_status", { id: quickId });
    assert.equal(status.structuredContent.handles[0].consumedByAwait, false, "an aborted await claims nothing");
    await releaseHandle(harness, slowId);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("a disposed session cannot deliver completions into its replacement", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const gate = join(tempCwd("pas-disposed-"), "open");
  const command = `while [ ! -f '${shellPath(gate)}' ]; do sleep 0.01; done; echo disposed-session-output`;
  const first = await createHarness();
  const started = await first.callTool("shell_start", {
    command,
    scope: "session",
    notify: false,
  });
  const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
  assert.ok(id);
  const status = await first.callToolResult("shell_status", { id });
  const logPath = status.structuredContent.handles[0].log.combined as string;
  assert.ok(logPath);
  first.dispose();

  const second = await createHarness();
  try {
    writeFileSync(gate, "");
    assert.equal(
      await waitFor(() => existsSync(join(dirname(logPath), "completion.json")), 10_000),
      true,
      "the old execution must reach a terminal outcome",
    );
    await sleep(300);
    assert.equal(
      completionForId(second.session, id),
      undefined,
      "a registry from a disposed session must not use the replacement delivery channel",
    );
  } finally {
    try { await first.shutdown(); } catch {}
    second.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("workspace completions surface when a new Pi session adopts their records", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const cwd = tempCwd("pas-e2e-workspace-");
  const producer = makeRegistry(cwd, { sessionId: "offline-producer" });
  producer.setWorkspaceOwner(true);
  const handle = await producer.start({
    command: "echo offline-workspace",
    scope: "workspace",
    notify: true,
  });
  assert.equal(await waitFor(() => existsSync(join(handle.log.dir, "completion.json"))), true);
  await producer.shutdown("quit");

  const harness = await createHarness({ cwd });
  try {
    harness.faux.setResponses([fauxAssistantMessage("observed the workspace completion")]);
    await harness.session.prompt("continue to the queued workspace record");
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-workspace").length > 0),
      true,
      "session_start must surface the unwatched workspace completion",
    );
    const message = customMessages(harness.session, "async-shell-workspace")[0];
    assert.match(JSON.stringify(message?.content), new RegExp(handle.id));
    assert.match(JSON.stringify(message?.content), /offline-workspace|completed/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("real Pi passes start readiness and unified output waits through the tool contract", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; ${releaseGate}; echo finished`,
      scope: "session",
      ready: { pattern: "^READY$" },
    });
    const ready = await harness.callToolResult("shell_await", {
      ids: started.structuredContent.id,
      until: { kind: "ready" },
      waitMs: 5000,
    });
    assert.equal(ready.structuredContent.condition, "ready");
    assert.equal(ready.structuredContent.settled, false);
    assert.equal(ready.structuredContent.stillRunning[0]?.ready, true);
    assert.match((ready.content as { text?: string }[]).map((block) => block.text ?? "").join("\n"), /ready/);
    const readyStatus = await harness.callToolResult("shell_status", { id: started.structuredContent.id });
    writeFileSync(join(readyStatus.structuredContent.handles[0].log.dir, "release"), "");
    const finished = await harness.callToolResult("shell_await", {
      ids: started.structuredContent.id,
      until: { kind: "output", pattern: "^finished$", stream: "stdout" },
      waitMs: 5000,
    });
    assert.equal(finished.structuredContent.condition, "output");
    assert.equal(finished.structuredContent.matched?.line, "finished");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("shell_read prints (no output) once and hides a cursor a grep cannot page", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  const textOf = (result: { content?: unknown }) =>
    (result.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo present; ${releaseGate}; echo tail-exit`,
      scope: "session",
      notify: false,
    });
    const id = started.structuredContent.id as string;
    assert.equal(
      await waitFor(async () => {
        const page = await harness.callToolResult("shell_read", { id, stream: "stdout", mode: "tail" });
        return page.structuredContent.text.includes("present");
      }),
      true,
    );
    const grep = await harness.callToolResult("shell_read", {
      id,
      stream: "stdout",
      mode: "grep",
      pattern: "never-matches-zz",
    });
    const grepText = textOf(grep);
    assert.equal((grepText.match(/\(no output\)/g) ?? []).length, 1, "an empty read names no output once");
    assert.equal(grepText.includes("next cursor:"), false, "a grep result prints no cursor line");
    assert.ok(grep.structuredContent.nextCursor, "structured content still carries the cursor");
    const tail = await harness.callToolResult("shell_read", { id, stream: "stdout", mode: "tail" });
    assert.match(textOf(tail), /next cursor: /);
    const resumed = await harness.callToolResult("shell_read", {
      id,
      stream: "stdout",
      cursor: tail.structuredContent.nextCursor,
    });
    assert.match(textOf(resumed), /next cursor: /, "a cursor read keeps the next cursor visible");
    await releaseHandle(harness, id);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("shell_read reads from the start with mode head", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callTool("shell_start", {
      command: "echo head-mode",
      scope: "session",
    });
    const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    const read = await harness.callTool("shell_read", { id, mode: "head" });
    assert.match(read, /head-mode/);
    assert.doesNotMatch(read, /mode all/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("bash pipelines report a failed stage and failure summaries carry the error", {
  skip: process.platform !== "win32" && !existsSync("/bin/bash") ? "requires /bin/bash" : false,
  timeout: 120_000,
}, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = process.platform === "win32" ? testShell() : "/bin/bash";
  const harness = await createHarness();
  try {
    const inline = await harness.callToolResult("shell_start", {
      command: "false | tail -2",
      scope: "session",
    });
    assert.equal(inline.structuredContent.status, "failed");
    assert.equal(inline.structuredContent.exitCode, 1);
    const inspected = await harness.callToolResult("shell_status", { id: inline.structuredContent.id });
    assert.equal(inspected.structuredContent.handles[0].exitSource, "pipefail");
    assert.match(
      (inspected.content as { text?: string }[]).map((block) => block.text ?? "").join("\n"),
      /pipeline status: pipefail/,
    );

    const deferred = await harness.callTool("shell_start", {
      command: `echo 'ERROR: boom' >&2; ${releaseGate}; false | tail -2`,
      scope: "session",
    });
    const id = deferred.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    const deferredStatus = await harness.callToolResult("shell_status", { id });
    writeFileSync(join(deferredStatus.structuredContent.handles[0].log.dir, "release"), "");
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, id)), 10_000), true);
    const summary = completionForId(harness.session, id) ?? "";
    assert.match(summary, /exit 1/);
    assert.match(summary, /first error[\s\S]*ERROR: boom/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("inline settle handles undefined and aborted signals without losing notifications", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const normal = await harness.callToolResult(
      "shell_start",
      { command: "echo explicit-undefined", scope: "session" },
      undefined,
    );
    assert.equal(normal.structuredContent.settledInline, true);
    assert.match(
      (normal.content as { text?: string }[]).map((block) => block.text ?? "").join("\n"),
      /Settled inside/,
    );

    const preAborted = new AbortController();
    preAborted.abort();
    const aborted = await harness.callToolResult(
      "shell_start",
      { command: "echo pre-aborted", scope: "session" },
      preAborted.signal,
    );
    const abortedText = (aborted.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.equal(aborted.structuredContent.settledInline, undefined);
    assert.doesNotMatch(abortedText, /Settled inside/);
    const abortedId = abortedText.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(abortedId);
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, abortedId))), true);
    const summary = completionForId(harness.session, abortedId) ?? "";
    assert.match(summary, /exit 0/);
    assert.match(summary, /--- tail ---[\s\S]*pre-aborted/);

    const midAbort = new AbortController();
    const pending = harness.callToolResult(
      "shell_start",
      { command: "sleep 0.6; echo mid-aborted", scope: "session" },
      midAbort.signal,
    );
    setTimeout(() => midAbort.abort(), 150);
    const late = await pending;
    assert.equal(late.structuredContent.settledInline, undefined);
    const lateText = (late.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    const lateId = lateText.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(lateId);
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, lateId))), true);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});
