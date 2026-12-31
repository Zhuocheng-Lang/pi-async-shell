// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { releaseGate, shellPath, sleep, tempCwd, testShell, waitFor } from "./helpers.ts";
import { extensionPath, createHarness, lastHandleId, customMessages, completionForId, completionInContext, handleIdForCommand, gateLoop, releaseHandle, instrumentCompletionDelivery, invokeAsyncShellCommand } from "./fixtures/extension-e2e-harness.ts";

test("a real Pi session discovers all seven shell tools and runs a command end to end", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness({ mode: "tui", nativeHost: true });
  const gate = join(tempCwd("pas-e2e-discover-"), "open");
  try {
    assert.deepEqual(harness.errors, [], "the extension must load before tools are inspected");
    const activeAtStart = harness.session
      .getActiveToolNames()
      .filter((name) => name.startsWith("shell_"));
    assert.deepEqual(activeAtStart, ["shell_start"], "only the high-frequency start tool is direct");
    const shellTools = [
      "shell_await",
      "shell_cancel",
      "shell_promote",
      "shell_read",
      "shell_send",
      "shell_start",
      "shell_status",
    ];
    const startSchema = harness.toolSchema("shell_start");
    assert.deepEqual(startSchema.properties.scope.enum, ["session", "workspace"]);
    assert.equal(startSchema.properties.delivery, undefined);
  assert.equal(startSchema.properties.notify.type, "boolean");
    assert.match(startSchema.properties.binding.description, /pipe default.*pty/);
    assert.equal(
      harness.toolDefinition("shell_start").outputSchema.properties.id.type,
      "string",
    );
    assert.equal(
      harness.toolDefinition("shell_start").outputSchema.properties.log,
      undefined,
      "high-frequency start results stay compact",
    );
    const awaitSchema = harness.toolSchema("shell_await");
    const patternSchema = awaitSchema.properties.until.anyOf.find(
      (candidate: Record<string, any>) => candidate.properties?.kind?.const === "output",
    );
    assert.ok(patternSchema);
    assert.match(patternSchema.properties.stream.description, /ptyView matches visible rows/);
    assert.equal(patternSchema.properties.since, undefined);
  assert.equal(patternSchema.properties.from.type, "string");
    assert.equal(startSchema.properties.readiness, undefined);
    assert.equal(startSchema.properties.ready.type, "object");
    assert.equal(awaitSchema.properties.waitMs.maximum, undefined);
    assert.equal(startSchema.properties.inlineSettleMs, undefined);
  assert.equal(startSchema.properties.triggerOnCompletion, undefined);
    assert.deepEqual(harness.toolSchema("shell_read").properties.mode.enum, ["tail", "head", "offset", "grep"]);
    assert.equal(awaitSchema.properties.cancelOnFirstFailure, undefined);

    const definitions = new Map(shellTools.map((name) => [name, harness.toolDefinition(name)]));
    const guidelines = new Map(
      shellTools.map((name) => [name, (definitions.get(name)?.promptGuidelines ?? []) as string[]]),
    );
    const flattenedGuidelines = [...guidelines.values()].flat();
    assert.equal(
      new Set(flattenedGuidelines).size,
      flattenedGuidelines.length,
      "codemode repeats each tool's guidelines, so no guideline may be shared",
    );
    assert.equal(definitions.get("shell_promote")?.promptGuidelines, undefined);
    assert.equal(definitions.get("shell_send")?.promptGuidelines, undefined);
    const guidance = (name: string): string => (guidelines.get(name) ?? []).join("\n");
    const startDescription = String(definitions.get("shell_start")?.description ?? "");
    assert.ok(startDescription.includes(`Commands run with \`${testShell()} -c <command>\``), startDescription);
    assert.match(startSchema.properties.scope.description, /print\/JSON mode/);
    assert.match(guidance("shell_start"), /shell_read instead of tail/);
    assert.match(guidance("shell_await"), /at most one long wait/);
    assert.match(guidance("shell_await"), /Wait only for an outcome/);
    assert.match(guidance("shell_read"), /Use grep to locate output/);
    assert.match(guidance("shell_cancel"), /leaves filesystem/);
    assert.match(guidance("shell_status"), /status polling/);
    for (const name of shellTools.filter((name) => name !== "shell_start")) {
      assert.doesNotMatch(definitions.get(name)?.description, /Commands run with/);
      assert.doesNotMatch(guidance(name), /shell_read instead of tail|Pass cwd instead/);
    }
    const schemaDescriptions = (schema: Record<string, any>): string[] => {
      const descriptions: string[] = [];
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(visit);
          return;
        }
        if (!value || typeof value !== "object") return;
        const record = value as Record<string, unknown>;
        if (typeof record.description === "string") descriptions.push(record.description);
        Object.values(record).forEach(visit);
      };
      visit(schema);
      return descriptions;
    };
    const schemaText = new Map(
      shellTools.map((name) => [name, schemaDescriptions(harness.toolSchema(name))]),
    );
    const modelFacingText = shellTools
      .flatMap((name) => [
        definitions.get(name)?.description ?? "",
        ...(guidelines.get(name) ?? []),
        ...(schemaText.get(name) ?? []),
      ])
      .join("\n");
    assert.doesNotMatch(modelFacingText, /agent_before_settle|session_shutdown/);
    assert.ok(
      modelFacingText.length <= 5000,
      `model-facing tool text exceeds its character budget: ${modelFacingText.length}`,
    );
    const maxSchemaDescription = Math.max(
      ...shellTools.map((name) =>
        (schemaText.get(name) ?? []).reduce((total, text) => total + text.length, 0),
      ),
    );
    assert.ok(
      maxSchemaDescription <= 1300,
      `per-tool schema descriptions exceed their character budget: ${maxSchemaDescription}`,
    );

    harness.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "shell", limit: 10 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: `echo e2e-hello; ${gateLoop(gate)}; echo e2e-done`,
            ready: { pattern: "^e2e-hello$" },
            scope: "session",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) => {
        writeFileSync(gate, "");
        return fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: lastHandleId(context), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        );
      },
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_read", { id: lastHandleId(context), stream: "stdout", mode: "tail" })],
          { stopReason: "toolUse" },
        ),
      fauxAssistantMessage("turn one done"),
    ]);
    await harness.session.prompt("start and await the command");

    const texts = harness.session.messages
      .filter((message) => message.role === "toolResult")
      .map((message) =>
        (message.content as { type: string; text?: string }[])
          .map((block) => block.text ?? "")
          .join("\n"),
      );
    assert.match(texts[1] ?? "", /Started sh_[0-9a-f]{8}/);
    assert.match(texts[1] ?? "", /running/);
    assert.match(texts[2] ?? "", /completed/);
    assert.match(texts[3] ?? "", /e2e-hello/);
    assert.deepEqual(
      harness.session.getActiveToolNames().filter((name) => name.startsWith("shell_")).sort(),
      shellTools,
      "native tool_search discovers and activates every deferred operation",
    );

    const notifyGate = join(tempCwd("pas-notify-gate-"), "open");
    harness.faux.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: `echo notify-ready; ${gateLoop(notifyGate)}; echo notify-me`,
            ready: { pattern: "^notify-ready$" },
            scope: "session",
            notify: true,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ending the turn"),
      fauxAssistantMessage("noted the completion"),
    ]);
    await harness.session.prompt("start a quick command and end the turn");
    writeFileSync(notifyGate, "");
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-completion").length > 0, 10_000),
      true,
      "a completion message must reach the session",
    );
    assert.match(
      JSON.stringify(customMessages(harness.session, "async-shell-completion")[0]?.content),
      /notify-me|completed/,
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a fresh default host keeps every shell tool callable without tool_search or codemode", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousExposure = process.env.PI_ASYNC_SHELL_EXPOSURE;
  process.env.PI_ASYNC_SHELL = testShell();
  delete process.env.PI_ASYNC_SHELL_EXPOSURE;
  const harness = await createHarness({ freshDefault: true, mode: "tui" });
  try {
    const active = harness.session.getActiveToolNames();
    assert.ok(active.includes("read") && active.includes("bash"), "fresh default built-in tools are active");
    assert.equal(active.includes("tool_search"), false, "tool_search is registered but inactive");
    assert.equal(active.includes("codemode"), false, "codemode is registered but inactive");
    assert.ok(harness.toolDefinition("tool_search"), "tool_search is registered by the host");
    assert.ok(harness.toolDefinition("codemode"), "codemode is registered by the host");

    harness.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: "sleep 0.2; echo fresh-default-ok",
            scope: "session",
            notify: false,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: lastHandleId(context), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        ),
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_read", { id: lastHandleId(context), mode: "tail" })],
          { stopReason: "toolUse" },
        ),
      fauxAssistantMessage("fresh default done"),
    ]);
    await harness.session.prompt("run, await and read a command with default tools");

    const toolResults = harness.session.messages.filter((message) => message.role === "toolResult") as any[];
    assert.equal(toolResults.length, 3);
    for (const result of toolResults) {
      assert.equal(result.isError, false, `${result.toolName} failed: ${JSON.stringify(result.content)}`);
      assert.doesNotMatch(JSON.stringify(result.content), /not found/);
    }
    assert.match(JSON.stringify(toolResults[1]?.content), /completed/);
    assert.match(JSON.stringify(toolResults[2]?.content), /fresh-default-ok/);
    const finalActive = harness.session.getActiveToolNames();
    assert.equal(finalActive.includes("tool_search"), false, "the fix must not force tool_search active");
    assert.equal(finalActive.includes("codemode"), false, "the fix must not force codemode active");
    for (const name of ["shell_start", "shell_await", "shell_read", "shell_promote", "shell_send", "shell_cancel", "shell_status"]) {
      assert.ok(finalActive.includes(name), `${name} stays declared to the model`);
    }
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousExposure === undefined) delete process.env.PI_ASYNC_SHELL_EXPOSURE;
    else process.env.PI_ASYNC_SHELL_EXPOSURE = previousExposure;
  }
});

test("a command that settles inside the start call returns its result there", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const result = await harness.callToolResult("shell_start", {
      command: "echo inline-hello; exit 3",
      scope: "session",
    });
    const text = (result.content as { type: string; text?: string }[])
      .map((block) => block.text ?? "")
      .join("\n");
    assert.match(text, /Started sh_[0-9a-f]{8}/);
    assert.match(text, /failed/);
    assert.match(text, /inline-hello/);
    assert.equal(result.structuredContent.settledInline, true);
    assert.equal(result.structuredContent.status, "failed");
    assert.equal(result.structuredContent.exitCode, 3);
    await sleep(200);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an await that reports the settle does not announce it again", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; ${releaseGate}; echo awaited-hello`,
      scope: "session",
      ready: { pattern: "^READY$" },
      notify: true,
    });
    const id = started.structuredContent.id as string;
    assert.ok(id, "the start result must carry a handle id");
    assert.equal(started.structuredContent.status, "running");
    const awaiting = harness.callTool("shell_await", { ids: id, waitMs: 10_000 });
    await sleep(100);
    await releaseHandle(harness, id);
    const awaited = await awaiting;
    assert.match(awaited, /completed/);
    await sleep(200);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("two waits on one handle both report the exit and neither is announced", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; ${releaseGate}; echo shared-exit`,
      scope: "session",
      ready: { pattern: "^READY$" },
    });
    const handle = started.structuredContent;
    const status = await harness.callToolResult("shell_status", { id: handle.id });
    const logDir = status.structuredContent.handles[0].log.dir;
    const first = harness.callToolResult("shell_await", { ids: [handle.id], waitMs: 20_000 });
    const second = harness.callToolResult("shell_await", { ids: [handle.id], waitMs: 20_000 });
    await sleep(100);
    writeFileSync(join(logDir, "release"), "");
    const [one, two] = await Promise.all([first, second]);
    for (const awaited of [one, two]) {
      assert.equal(awaited.structuredContent.settled, true);
      assert.deepEqual(
        awaited.structuredContent.outcomes.map((outcome: { id: string; status: string }) => [
          outcome.id,
          outcome.status,
        ]),
        [[handle.id, "completed"]],
      );
    }
    await sleep(150);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("a command that outlives the inline window keeps the handle and still notifies", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const startedAt = Date.now();
    const started = await harness.callTool("shell_start", {
      command: `${releaseGate}; echo late`,
      scope: "session",
    });
    const elapsed = Date.now() - startedAt;
    const startedId = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(startedId);
    assert.match(started, /Started sh_[0-9a-f]{8}/);
    assert.match(started, /running/);
    assert.doesNotMatch(started, /Settled inside/);
    assert.ok(elapsed < (process.platform === "win32" ? 3_000 : 1_600), `the start call must return when the 1s window expires while the command is still gated (${elapsed}ms)`);
    const startedStatus = await harness.callToolResult("shell_status", { id: startedId });
    writeFileSync(join(startedStatus.structuredContent.handles[0].log.dir, "release"), "");
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-completion").length > 0, 10_000),
      true,
      "a settle after the window must still reach the session",
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a command inside the 1s inline window settles inline without a completion notice", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callTool("shell_start", {
      command: "echo inline-default",
      scope: "session",
    });
    assert.match(started, /Settled inside/);
    await sleep(300);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an inline settle that finishes during slow admission is not flushed before the claim", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousCoalesce = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "20";
  const cwd = tempCwd("pas-e2e-admission-");
  const harness = await createHarness({ cwd });

  let releaseAdmission: (() => void) | undefined;
  const admissionGate = new Promise<void>((resolve) => {
    releaseAdmission = resolve;
  });
  const require = createRequire(import.meta.url);
  const fsPromises = require("node:fs/promises") as { open: (...args: unknown[]) => Promise<unknown> };
  const originalOpen = fsPromises.open;
  const marker = join(cwd, ".pi", "async-shell");
  let delayedAdmissions = 0;
  fsPromises.open = (...args: unknown[]) => {
    const path = String(args[0]);
    if (delayedAdmissions === 0 && path.includes(marker) && path.includes("meta.json.") && path.endsWith(".tmp")) {
      delayedAdmissions++;
      return admissionGate.then(() => originalOpen(...args));
    }
    return originalOpen(...args);
  };
  syncBuiltinESMExports();

  const startPromise = harness.callTool("shell_start", {
    command: "echo slow-admission-inline",
    scope: "session",
  });

  const findCompletion = (dir: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isFile() && entry.name === "completion.json") return path;
      if (entry.isDirectory()) {
        const found = findCompletion(path);
        if (found) return found;
      }
    }
    return undefined;
  };

  try {
    const sealedDuringAdmission = await waitFor(() => {
      const registryRoot = join(cwd, ".pi", "async-shell");
      return existsSync(registryRoot) && findCompletion(registryRoot) !== undefined;
    }, 15_000, 25);
    assert.equal(sealedDuringAdmission, true, "the command seals while the admission persist is still held on the gate");
    await sleep(250);
    assert.equal(delayedAdmissions >= 1, true);
    assert.equal(
      customMessages(harness.session, "async-shell-completion").length,
      0,
      "the completion channel must not deliver an unclaimed admission record while start is still admitting it",
    );

    releaseAdmission?.();
    const started = await startPromise;
    assert.match(started, /Settled inside/);
    await sleep(300);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    releaseAdmission?.();
    fsPromises.open = originalOpen;
    syncBuiltinESMExports();
    await startPromise.catch(() => undefined);
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousCoalesce === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousCoalesce;
  }
});

test("a default session execution survives agent settling in a resident session", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness({ mode: "tui" });
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo READY; ${releaseGate}; echo resident-done`,
      scope: "session",
      ready: { pattern: "^READY$" },
    });
    const id = started.structuredContent.id as string;
    assert.ok(id);
    harness.faux.setResponses([fauxAssistantMessage("end the turn without awaiting")]);
    await harness.session.prompt("leave the session command running");

    const status = await harness.callTool("shell_status", { id });
    assert.match(status, /running/);
    assert.match(status, /scope session/);
    assert.equal(customMessages(harness.session, "async-shell-error").length, 0);
    await releaseHandle(harness, id);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

for (const mode of ["print", "json"] as const) {
  test(mode + " mode holds settlement for waking session work", { timeout: 120_000 }, async () => {
    const previousShell = process.env.PI_ASYNC_SHELL;
    const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
    process.env.PI_ASYNC_SHELL = testShell();
    process.env.PI_ASYNC_SHELL_COALESCE_MS = "5000";
    const harness = await createHarness({ mode });
    const gate = join(tempCwd("pas-single-shot-"), `open-${mode}`);
    const ids: string[] = [];
    let continuationSawCompletion = false;
    const diagnostics = instrumentCompletionDelivery(harness);
    try {
      harness.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("shell_start", {
              command: `${gateLoop(gate)}; echo single-shot-short`,
              name: "single-shot-short",
              scope: "session",
            }),
            fauxToolCall("shell_start", {
              command: `${gateLoop(gate)}; echo single-shot-long`,
              name: "single-shot-long",
              scope: "session",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        (context) => {
          ids.push(
            handleIdForCommand(context, "single-shot-short"),
            handleIdForCommand(context, "single-shot-long"),
          );
          writeFileSync(gate, "");
          return fauxAssistantMessage("yield until the commands complete");
        },
        (context) => {
          continuationSawCompletion = completionInContext(context);
          return fauxAssistantMessage("observed both completions");
        },
      ]);

      await harness.session.prompt("start two commands and yield until completion");

      try {
        assert.equal(continuationSawCompletion, true, "the completion must drive one continuation");
        const completions = customMessages(harness.session, "async-shell-completion");
        assert.equal(completions.length, 1, "the settle boundary delivers the sibling records together");
        const completionText = JSON.stringify(completions[0]?.content);
        for (const id of ids) {
          assert.match(completionText, new RegExp(id));
          const status = await harness.callToolResult("shell_status", { id });
          assert.equal(status.structuredContent.handles[0].status, "completed");
          assert.equal(
            status.structuredContent.handles[0].consumedByAwait,
            false,
            "the lifecycle observer must leave delivery to the completion channel",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}\ncompletion-diagnostics: ${await diagnostics.collect(ids)}`, { cause: error });
      }
    } finally {
      diagnostics.restore();
      harness.dispose();
      if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
      else process.env.PI_ASYNC_SHELL = previousShell;
      if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
      else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
    }
  });
}

test("print mode releases ready and non-waking companions to session shutdown", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness({ mode: "print" });
  const handles: any[] = [];
  try {
    handles.push(
      ...(await Promise.all([
        harness.callToolResult("shell_start", {
          command: "sleep 0.15; touch $PI_ASYNC_SHELL_EXEC_DIR/ready; sleep 30",
          name: "ready companion",
          scope: "session",
          notify: false,
        }),
        harness.callToolResult("shell_start", {
          command: "sleep 30",
          name: "unwatched companion",
          scope: "session",
          notify: false,
        }),
        harness.callToolResult("shell_start", {
          command: "sleep 30",
          name: "silent companion",
          scope: "session",
          notify: false,
        }),
      ])).map((result) => result.structuredContent),
    );
    harness.faux.setResponses([fauxAssistantMessage("finish without waiting for companion exit")]);

    await harness.session.prompt("leave companion services to shutdown");

    const logDirs: string[] = [];
    for (const handle of handles) {
      const status = await harness.callToolResult("shell_status", { id: handle.id });
      assert.equal(status.structuredContent.handles[0].status, "running");
      logDirs.push(status.structuredContent.handles[0].log.dir);
    }
    const ready = await harness.callToolResult("shell_status", { id: handles[0].id });
    assert.equal(typeof ready.structuredContent.handles[0].readyAt, "number");

    await harness.shutdown();
    for (const logDir of logDirs) {
      const completion = JSON.parse(readFileSync(join(logDir, "completion.json"), "utf8"));
      assert.equal(completion.status, "cancelled", "shutdown must still reap remaining session work");
    }
  } finally {
    await harness.shutdown();
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a disposed single-shot session releases its hold without reading a stale context", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness({ mode: "print" });
  let endedTurn = false;
  let settled = false;
  let promptError: unknown;
  try {
    harness.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("shell_start", { command: "sleep 2.4", scope: "session" })],
        { stopReason: "toolUse" },
      ),
      () => {
        endedTurn = true;
        return fauxAssistantMessage("end the turn while the command runs");
      },
      () => fauxAssistantMessage("observed the completion"),
    ]);
    const prompted = harness.session
      .prompt("end the turn and leave the command running")
      .then(
        () => {
          settled = true;
        },
        (error) => {
          promptError = error;
        },
      );
    assert.equal(await waitFor(() => endedTurn, 10_000), true, "the model must ask to end the turn");
    await sleep(300);
    assert.equal(settled, false, "print mode must hold settlement for the running command");

    harness.dispose();
    assert.equal(
      await waitFor(() => settled, 10_000),
      true,
      "the hold must end when the command settles: " + String(promptError),
    );
    await prompted;
    assert.deepEqual(
      harness.errors,
      [],
      "the hold must not read the extension context after dispose invalidates it",
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("the async-shell command runs, reads, lists, and cancels without duplicate UI output", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await invokeAsyncShellCommand(harness, "run echo command-driven");
    const id = started.notifications.join("\n").match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    await harness.callTool("shell_await", { ids: id, waitMs: 5000 });

    const read = await invokeAsyncShellCommand(harness, `read ${id}`);
    assert.match(read.notifications.join("\n"), /command-driven/);
    const listed = await invokeAsyncShellCommand(harness, "");
    assert.equal(listed.notifications.length, 1);
    assert.match(listed.notifications[0] ?? "", new RegExp(id));

    const interactive = await invokeAsyncShellCommand(harness, "", {
      hasUI: true,
      select: async (title, choices) => title.startsWith("async-shell (") ? choices[0] : "read tail",
    });
    assert.equal(interactive.selections.length, 2);
    assert.equal(interactive.notifications.length, 1, "the selector is the listing; do not notify the same rows first");
    assert.match(interactive.notifications[0] ?? "", /command-driven/);

    const cancelled = await invokeAsyncShellCommand(harness, `cancel ${id}`);
    assert.match(cancelled.notifications.join("\n"), /completed/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("three completions coalesce into one message", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness({ mode: "tui" });
  const gate = join(tempCwd("pas-gate-"), "open");
  const waitForGate = (label: string) => `echo READY_${label}; ${gateLoop(gate)}; echo ${label}`;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "500";
  try {
    harness.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", { command: waitForGate("one"), ready: { pattern: "^READY_one$" }, scope: "session" }),
          fauxToolCall("shell_start", { command: waitForGate("two"), ready: { pattern: "^READY_two$" }, scope: "session" }),
          fauxToolCall("shell_start", { command: waitForGate("three"), ready: { pattern: "^READY_three$" }, scope: "session" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ending the turn"),
      fauxAssistantMessage("acknowledged"),
    ]);
    await harness.session.prompt("start three quick commands and end the turn");
    writeFileSync(gate, "");
    const delivered = () =>
      new Set(
        customMessages(harness.session, "async-shell-completion").flatMap(
          (message) => JSON.stringify(message.content).match(/sh_[0-9a-f]{8}/g) ?? [],
        ),
      );
    assert.equal(await waitFor(() => delivered().size === 3), true, "every record is still delivered");
    const messages = customMessages(harness.session, "async-shell-completion");
    assert.equal(messages.length, 1, "coalescing must produce one delivery, not three");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("a completion steers into the next LLM call of a running turn", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "200";
  const harness = await createHarness({ nativeHost: true });
  const steerGate = join(tempCwd("pas-steer-e2e-"), "steer");
  const seen: boolean[] = [];
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "shell_await" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: `${gateLoop(steerGate)}; echo steered`,
            name: "steer-short",
            scope: "session",
          }),
          fauxToolCall("shell_start", {
            command: "sleep 3.6; echo long",
            name: "steer-long",
            scope: "session",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) => {
        const steerTimer = setTimeout(() => writeFileSync(steerGate, ""), 500);
        steerTimer.unref?.();
        return fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: handleIdForCommand(context, "steer-long"), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        seen.push(completionInContext(context));
        return fauxAssistantMessage("done");
      },
    ]);
    await harness.session.prompt("start two commands and wait for the long one");

    assert.equal(seen.length, 1, "steering must not force an extra request");
    assert.equal(seen[0], true, "a completion must reach the model before its next decision");
  } finally {
    writeFileSync(steerGate, "");
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("oversized wait values are clamped with a note while start uses the 1s inline window", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "echo clamped",
      scope: "session",
    });
    const startedText = (started.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.match(startedText, /Settled inside the 1\.0s inline window/);
    assert.match(startedText, /--- tail ---[\s\S]*clamped/);
    assert.equal(started.structuredContent.note, undefined);
    const id = startedText.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    const awaited = await harness.callToolResult("shell_await", {
      ids: id,
      waitMs: 99_999,
      includeOutputPreview: false,
    });
    const awaitedText = (awaited.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.match(awaitedText, /waitMs 99999 clamped to 50000/);
    assert.match(awaitedText, /exit 0/);
    assert.match(awaited.structuredContent.note, /waitMs 99999 clamped to 50000/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an expired wait note tells the agent to end the turn only when completion can resume it", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  const started: string[] = [];
  const start = async (input: Record<string, unknown>): Promise<string> => {
    const result = await harness.callToolResult("shell_start", { command: `${releaseGate}; echo unreached`, ...input });
    const id = result.structuredContent.id as string;
    started.push(id);
    return id;
  };
  try {
    const waking = await start({});
    const expired = await harness.callToolResult("shell_await", { ids: waking, waitMs: 100 });
    assert.equal(expired.structuredContent.timedOutWaiting, true);
    assert.equal(expired.structuredContent.settled, false);
    assert.match(expired.structuredContent.note, /End the turn and let completion delivery resume the work/);

    const quiet = await start({ notify: false });
    const quietExpired = await harness.callToolResult("shell_await", { ids: quiet, waitMs: 100 });
    assert.match(quietExpired.structuredContent.note, /No completion event is guaranteed/);

    const workspace = await start({ scope: "workspace" });
    const workspaceExpired = await harness.callToolResult("shell_await", { ids: workspace, waitMs: 100 });
    assert.match(workspaceExpired.structuredContent.note, /No completion event is guaranteed/);

    const readiness = await harness.callToolResult("shell_await", {
      ids: waking,
      until: { kind: "ready" },
      waitMs: 100,
    });
    assert.match(readiness.structuredContent.note, /No completion event is guaranteed/);
  } finally {
    for (const id of started) await releaseHandle(harness, id);
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("shell_read resumes appended output with an opaque cursor", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const gate = join(tempCwd("pas-cursor-e2e-"), "go");
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo first; while [ ! -f "${shellPath(gate)}" ]; do sleep 0.02; done; echo second`,
      scope: "session",
    });
    const id = started.structuredContent.id as string;
    assert.equal(await waitFor(async () => {
      const page = await harness.callToolResult("shell_read", { id, stream: "stdout", mode: "tail" });
      return page.structuredContent.text.includes("first");
    }), true);
    const first = await harness.callToolResult("shell_read", { id, stream: "stdout", mode: "tail" });
    const cursor = first.structuredContent.nextCursor as string;
    assert.ok(cursor, "a byte-stream read returns an opaque next cursor");
    writeFileSync(gate, "");
    await harness.callToolResult("shell_await", { ids: id, waitMs: 5000 });
    const next = await harness.callToolResult("shell_read", { id, cursor });
    assert.equal(next.structuredContent.text, "second");
    assert.equal(next.structuredContent.range.startByte, 6);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("/reload carries pending completion ownership and delivered identities", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = testShell();
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "1500";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `${releaseGate}; echo reload-coordination`,
      scope: "session",
      notify: true,
    });
    const id = started.structuredContent.id as string;
    const status = await harness.callToolResult("shell_status", { id });
    const logDir = status.structuredContent.handles[0].log.dir as string;
    writeFileSync(join(logDir, "release"), "");
    assert.equal(await waitFor(() => existsSync(join(logDir, "completion.json")), 10_000), true);
    assert.equal(completionForId(harness.session, id), undefined, "the coalesce window still holds the record");

    await harness.session.reload();
    harness.refresh();
    assert.equal(
      await waitFor(() => Boolean(completionForId(harness.session, id)), 10_000),
      true,
      "a pending completion must survive the reload handoff",
    );
    await sleep(250);
    const deliveries = () =>
      customMessages(harness.session, "async-shell-completion").filter((message) =>
        JSON.stringify(message.content).includes(id),
      );
    assert.equal(deliveries().length, 1, "the reloaded coordinator delivers the record once");

    await harness.session.reload();
    harness.refresh();
    await sleep(400);
    assert.equal(deliveries().length, 1, "a delivered completion stays delivered across reload");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousWindow === undefined) delete process.env.PI_ASYNC_SHELL_COALESCE_MS;
    else process.env.PI_ASYNC_SHELL_COALESCE_MS = previousWindow;
  }
});

test("/reload hands live handles to the new activation", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const harness = await createHarness();
  try {
    const started = await harness.callTool("shell_start", { command: "sleep 30", scope: "session" });
    const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id, "handle id");

    await harness.session.reload();
    harness.refresh();

    const status = await harness.callTool("shell_status", { id });
    assert.match(status, /running/, "the handle must survive the reload");
    const read = await harness.callTool("shell_read", { id, stream: "combined" });
    assert.match(read, /sh_[0-9a-f]{8}/, "logs stay readable after the reload");
    const cancelled = await harness.callTool("shell_cancel", { ids: id, ladder: "force" });
    assert.match(cancelled, /cancelled/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a real Pi session registers no feedback command or tool observation hooks", { timeout: 60_000 }, async () => {
  const harness = await createHarness({ mode: "print" });
  try {
    const runner = (harness.session as unknown as { _extensionRunner: any })._extensionRunner;
    assert.equal(runner.getCommand("async-shell-feedback"), undefined);
    const ownExtension = runner.extensions.find((ext: { path: string }) => ext.path === extensionPath);
    assert.ok(ownExtension, "the shell extension must be loaded");
    assert.equal(ownExtension.handlers.has("tool_call"), false);
    assert.equal(ownExtension.handlers.has("tool_result"), false);
    assert.deepEqual(harness.errors, []);
  } finally {
    harness.dispose();
  }
});
