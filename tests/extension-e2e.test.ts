/**
 * End-to-end verification through a real Pi session.
 *
 * A faux provider scripts the model's tool calls, so these tests exercise the
 * actual extension loader, tool schema validation, tool execution, the
 * completion-message path, and the /reload handoff without a network or a real
 * model.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  wrapRegisteredTool,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { makeRegistry, releaseGate, sleep, tempCwd, waitFor } from "./helpers.ts";

const extensionPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "extension.ts");

interface Harness {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  faux: ReturnType<typeof createFauxCore>;
  callTool(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  callToolResult(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  toolDefinition(name: string): Record<string, any>;
  toolSchema(name: string): Record<string, any>;
  refresh(): void;
  shutdown(): Promise<void>;
  /** Extension handler errors the runner reported, in arrival order. */
  errors: string[];
  dispose(): void;
}

async function createHarness(
  options: {
    cwd?: string;
    mode?: "tui" | "rpc" | "json" | "print";
    nativeHost?: boolean;
    codemodeOnly?: boolean;
    extensionFactories?: ((pi: ExtensionAPI) => void)[];
  } = {},
): Promise<Harness> {
  const cwd = options.cwd ?? tempCwd("pas-e2e-");
  const agentDir = tempCwd("pas-agent-");
  writeFileSync(join(agentDir, "auth.json"), "{}");
  // The feedback mechanism keeps its preference, spool and last report under
  // the agent directory. Point that at the fixture, not at the real home.
  process.env.PI_ASYNC_SHELL_FEEDBACK_DIR = join(agentDir, "pi-async-shell");
  const faux = createFauxCore({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json") });
  modelRuntime.registerProvider("faux", {
    apiKey: "faux-test-key",
    baseUrl: "http://localhost:0",
    api: faux.api,
    models: [
      {
        type: "chat",
        id: "faux-1",
        name: "Faux Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
    streamSimple: faux.streamSimple,
  });
  await modelRuntime.setRuntimeApiKey("faux", "faux-test-key");

  const settingsManager = options.nativeHost
    ? SettingsManager.inMemory({
        defaultTools: options.codemodeOnly ? ["+codemode", "+tool_search"] : ["+tool_search"],
        codemode: { mode: options.codemodeOnly ? "only" : "on" },
      })
    : undefined;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    additionalExtensionPaths: [extensionPath],
    ...(settingsManager ? { settingsManager } : {}),
    extensionFactories: [
      ...(options.nativeHost
        ? [createToolSearchExtension(), ...(options.codemodeOnly ? [createCodemodeExtension({ mode: "only" })] : [])]
        : []),
      ...(options.extensionFactories ?? []),
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    ...(settingsManager ? { settingsManager } : {}),
    sessionManager: SessionManager.inMemory(),
    model: faux.getModel(),
    thinkingLevel: "off",
  });
  // A shutdown handler makes the runner "bound", which is what makes
  // session_start(reason: "reload") fire after session.reload().
  const errors: string[] = [];
  await session.bindExtensions({
    shutdownHandler: () => {},
    mode: options.mode ?? "print",
    onError: (error) => errors.push(error.error),
  });

  let tools = new Map<string, { execute: (...args: unknown[]) => Promise<any> }>();
  let definitions = new Map<string, Record<string, any>>();
  const refresh = () => {
    const runner = (session as unknown as { _extensionRunner: any })._extensionRunner;
    const registered = runner.getAllRegisteredTools() as { definition: Record<string, any> }[];
    definitions = new Map(registered.map((tool) => [tool.definition.name, tool.definition]));
    tools = new Map(
      registered.map((tool) => [
        tool.definition.name,
        wrapRegisteredTool(tool as never, runner) as never,
      ]),
    );
  };
  refresh();

  const callToolResult = async (name: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    return tool.execute(`e2e-${name}`, params, signal, undefined);
  };

  return {
    session,
    faux,
    async callTool(name, params, signal) {
      const result = await callToolResult(name, params, signal);
      return (result?.content ?? [])
        .map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text ?? "" : ""))
        .join("\n");
    },
    callToolResult,
    toolDefinition(name) {
      const definition = definitions.get(name);
      if (!definition) throw new Error(`tool not registered: ${name}`);
      return definition;
    },
    toolSchema(name) {
      const definition = definitions.get(name);
      if (!definition) throw new Error(`tool not registered: ${name}`);
      return definition.parameters as Record<string, any>;
    },
    refresh,
    errors,
    async shutdown() {
      const runner = (session as unknown as { _extensionRunner: any })._extensionRunner;
      await runner.emit({ type: "session_shutdown", reason: "quit" });
    },
    dispose() {
      session.dispose();
    },
  };
}

function lastToolText(context: TranscriptContext): string {
  const messages = context.messages as unknown as { role?: string; content?: unknown }[];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "toolResult") continue;
    const content = message.content;
    if (Array.isArray(content)) {
      return content
        .map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text ?? "" : ""))
        .join("\n");
    }
    return String(content ?? "");
  }
  return "";
}

function lastHandleId(context: TranscriptContext): string {
  const match = lastToolText(context).match(/sh_[0-9a-f]{8}/);
  if (!match) throw new Error("no handle id in the transcript");
  return match[0];
}

function customMessages(session: Harness["session"], type: string): { content?: unknown }[] {
  return (session.messages as unknown as { customType?: string; content?: unknown }[]).filter(
    (message) => message.customType === type,
  );
}

function completionForId(session: Harness["session"], id: string): string | undefined {
  return customMessages(session, "async-shell-completion")
    .map((message) => JSON.stringify(message.content))
    .find((text) => text.includes(id));
}

function completionInContext(context: TranscriptContext): boolean {
  return JSON.stringify(context.messages).includes("<async-shell-completion>");
}

/** The handle id whose start result mentions this command. */
function handleIdForCommand(context: TranscriptContext, command: string): string {
  const messages = context.messages as unknown as { role?: string; content?: unknown }[];
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const text = Array.isArray(message.content)
      ? message.content
          .map((block: { type?: string; text?: string }) => (block.type === "text" ? block.text ?? "" : ""))
          .join("\n")
      : String(message.content ?? "");
    if (!text.includes(command)) continue;
    const match = text.match(/sh_[0-9a-f]{8}/);
    if (match) return match[0];
  }
  throw new Error(`no handle id for command: ${command}`);
}

async function invokeAsyncShellCommand(
  harness: Harness,
  args: string,
  options: {
    hasUI?: boolean;
    select?: (title: string, choices: string[]) => Promise<string | undefined>;
  } = {},
): Promise<{ notifications: string[]; selections: string[] }> {
  const runner = (harness.session as unknown as { _extensionRunner: any })._extensionRunner;
  const command = runner.getCommand("async-shell");
  assert.ok(command, "the extension must register /async-shell");
  const notifications: string[] = [];
  const selections: string[] = [];
  const context = runner.createCommandContext();
  Object.defineProperties(context, {
    hasUI: { value: options.hasUI ?? false },
    ui: {
      value: {
        notify: (message: string) => notifications.push(message),
        select: async (title: string, choices: string[]) => {
          selections.push(title);
          return options.select?.(title, choices);
        },
      },
    },
  });
  await command.handler(args, context);
  return { notifications, selections };
}

test("a real Pi session drives the seven shell tools end to end", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ mode: "tui", nativeHost: true });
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
    assert.deepEqual(startSchema.properties.delivery.enum, ["steer", "settle"]);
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
    assert.match(patternSchema.properties.since.description, /current end/);
    assert.equal(startSchema.properties.readiness, undefined);
    assert.equal(startSchema.properties.ready.type, "object");
    assert.equal(awaitSchema.properties.waitMs.maximum, undefined);
    assert.equal(startSchema.properties.inlineSettleMs.maximum, undefined);
    assert.deepEqual(harness.toolSchema("shell_read").properties.mode.enum, ["tail", "head", "offset", "grep", "all"]);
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
    assert.match(definitions.get("shell_start")?.description, /Commands run with `\/bin\/sh -c <command>`/);
    assert.match(startSchema.properties.scope.description, /print\/JSON mode/);
    assert.match(startSchema.properties.delivery.description, /steer default.*settle/);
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

    // Turn 1: discover, start, await, read — the causal barrier pi-background-tasks lacks.
    harness.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "shell", limit: 10 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("shell_start", { command: "echo e2e-hello; sleep 0.3; echo e2e-done", scope: "session", inlineSettleMs: 0 })],
        { stopReason: "toolUse" },
      ),
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: lastHandleId(context), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        ),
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

    // Turn 2: a completion event wakes the session after the turn ends.
    harness.faux.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: "echo notify-me",
            scope: "session",
            notifyOnCompletion: true,
            inlineSettleMs: 0,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ending the turn"),
      fauxAssistantMessage("noted the completion"),
    ]);
    await harness.session.prompt("start a quick command and end the turn");
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-completion").length > 0),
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

test("codemode reaches a directly visible tool through real nested host events", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
          inlineSettleMs: 0,
          timeoutSeconds: 5,
          notifyOnCompletion: false,
          triggerOnCompletion: false,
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

test("a command that settles inside the start call returns its result there", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
    // The settle was reported by this call, so it must not be reported twice.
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    // The start call returns before the settle, so shell_await is what reports
    // the outcome.
    const started = await harness.callTool("shell_start", {
      command: "sleep 0.4; echo awaited-hello",
      scope: "session",
      inlineSettleMs: 0,
      notifyOnCompletion: true,
    });
    const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id, "the start result must carry a handle id");
    assert.match(started, /running/);
    const awaited = await harness.callTool("shell_await", { ids: id, waitMs: 10_000 });
    assert.match(awaited, /completed/);
    // The settle was reported by this call, so it must not be reported twice.
    await sleep(200);
    assert.equal(customMessages(harness.session, "async-shell-completion").length, 0);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an await in mode all holds a sibling's settle until both are reported", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  // A zero window sends every queued record the moment it is queued, so a
  // settle that leaks out of the wait shows up as its own message at once.
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const start = async (name: string) => {
      const result = await harness.callToolResult("shell_start", {
        command: `${releaseGate}; echo ${name}-settled`,
        scope: "session",
        inlineSettleMs: 0,
        triggerOnCompletion: false,
      });
      const status = await harness.callToolResult("shell_status", { id: result.structuredContent.id });
      return { ...result.structuredContent, log: status.structuredContent.handles[0].log };
    };
    const first = await start("first");
    const second = await start("second");
    const firstId = first.id;
    const secondId = second.id;
    assert.ok(firstId && secondId, "both starts must carry a handle id");
    // execute claims both handles synchronously before its first await.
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
    // The wait the tool granted is part of the result, so a caller that asked
    // for more than the ceiling can see the clamp without reading the note.
    assert.equal(awaited.structuredContent.waitMs, 20_000);
    const text = (awaited.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.match(text, new RegExp(firstId));
    assert.match(text, new RegExp(secondId));
    // The first handle settled while the wait still waited for the second. Both
    // outcomes are in this result, so neither may arrive as a message as well.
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

test("two waits on one handle both report the exit and neither is announced", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `${releaseGate}; echo shared-exit`,
      scope: "session",
      inlineSettleMs: 0,
      triggerOnCompletion: false,
    });
    const handle = started.structuredContent;
    const status = await harness.callToolResult("shell_status", { id: handle.id });
    const logDir = status.structuredContent.handles[0].log.dir;
    // Two calls claim one id. The settle is reported by both, and by no message:
    // a claim is per id, so releasing one wait cannot steal the other's outcome.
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

test("a wait that expires before the exit leaves the outcome to the completion channel", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `${releaseGate}; echo late-exit`,
      scope: "session",
      inlineSettleMs: 0,
    });
    const handle = started.structuredContent;
    const status = await harness.callToolResult("shell_status", { id: handle.id });
    const logDir = status.structuredContent.handles[0].log.dir;
    const awaited = await harness.callToolResult("shell_await", { ids: [handle.id], waitMs: 150 });
    assert.equal(awaited.structuredContent.timedOutWaiting, true);
    assert.equal(awaited.structuredContent.outcomes.length, 0);
    // An expired wait observes nothing, so the exit it never saw still has to be
    // announced. Otherwise a model that waited too briefly loses the run.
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "sleep 0.15; touch $PI_ASYNC_SHELL_EXEC_DIR/ready; sleep 0.15; echo ready-then-exit",
      scope: "session",
      inlineSettleMs: 0,
      notifyOnCompletion: true,
      triggerOnCompletion: false,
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
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, id))), true);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("an aborted await hands its held settle back to the completion channel", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "0";
  const harness = await createHarness();
  try {
    const quick = await harness.callTool("shell_start", {
      command: "sleep 0.2; echo aborted-await-quick",
      scope: "session",
      inlineSettleMs: 0,
      triggerOnCompletion: false,
    });
    const quickId = quick.match(/sh_[0-9a-f]{8}/)?.[0];
    const slow = await harness.callTool("shell_start", {
      command: "sleep 30",
      scope: "session",
      inlineSettleMs: 0,
    });
    const slowId = slow.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(quickId && slowId, "both starts must carry a handle id");
    const controller = new AbortController();
    const pending = harness.callToolResult(
      "shell_await",
      { ids: [quickId, slowId], mode: "all", waitMs: 60_000 },
      controller.signal,
    );
    // The quick handle settles while the call still waits for the slow one, so
    // its record is held under the claim and nothing is announced.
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
    // The aborted call never reached the model, so the released record is the
    // only report of the quick run.
    assert.equal(
      await waitFor(() => Boolean(completionForId(harness.session, quickId))),
      true,
      "the released record must still be announced",
    );
    const status = await harness.callToolResult("shell_status", { id: quickId });
    assert.equal(status.structuredContent.handles[0].consumedByAwait, false, "an aborted await claims nothing");
    await harness.callTool("shell_cancel", { ids: slowId, ladder: "force" });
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const startedAt = Date.now();
    const started = await harness.callTool("shell_start", {
      command: "sleep 0.4; echo late",
      scope: "session",
      inlineSettleMs: 100,
      triggerOnCompletion: false,
    });
    const elapsed = Date.now() - startedAt;
    assert.match(started, /Started sh_[0-9a-f]{8}/);
    assert.match(started, /running/);
    assert.doesNotMatch(started, /Settled inside/);
    assert.ok(elapsed < 1000, `the start call must return when the window expires, not when the command settles (${elapsed}ms)`);
    // The claim ended with the wait, so the settle is still announced.
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-completion").length > 0),
      true,
      "a settle after the window must still reach the session",
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("inlineSettleMs: 0 returns at once and leaves the completion channel alone", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const startedAt = Date.now();
    const started = await harness.callTool("shell_start", {
      command: "echo no-inline",
      scope: "session",
      inlineSettleMs: 0,
      triggerOnCompletion: false,
    });
    assert.ok(Date.now() - startedAt < 800, "an explicit zero must not wait");
    assert.doesNotMatch(started, /Settled inside/);
    assert.equal(
      await waitFor(() => customMessages(harness.session, "async-shell-completion").length > 0),
      true,
      "an unclaimed settle must be announced",
    );
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a default session execution survives agent settling in a resident session", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ mode: "tui" });
  try {
    const started = await harness.callTool("shell_start", { command: "sleep 30" });
    const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    harness.faux.setResponses([fauxAssistantMessage("end the turn without awaiting")]);
    await harness.session.prompt("leave the session command running");

    const status = await harness.callTool("shell_status", { id });
    assert.match(status, /running/);
    assert.match(status, /scope session/);
    assert.equal(customMessages(harness.session, "async-shell-error").length, 0);
    await harness.callTool("shell_cancel", { ids: id, ladder: "force" });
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
    process.env.PI_ASYNC_SHELL = "/bin/sh";
    // Keep an early sibling's record in the boundary queue while the later
    // sibling settles. The boundary, not the idle timer, delivers both records.
    process.env.PI_ASYNC_SHELL_COALESCE_MS = "5000";
    const harness = await createHarness({ mode });
    const ids: string[] = [];
    let continuationSawCompletion = false;
    try {
      harness.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("shell_start", {
              command: "sleep 0.1; echo single-shot-short",
              name: "single-shot-short",
              scope: "session",
              inlineSettleMs: 0,
            }),
            fauxToolCall("shell_start", {
              command: "sleep 0.4; echo single-shot-long",
              name: "single-shot-long",
              scope: "session",
              inlineSettleMs: 0,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        (context) => {
          ids.push(
            handleIdForCommand(context, "single-shot-short"),
            handleIdForCommand(context, "single-shot-long"),
          );
          return fauxAssistantMessage("yield until the commands complete");
        },
        (context) => {
          continuationSawCompletion = completionInContext(context);
          return fauxAssistantMessage("observed both completions");
        },
      ]);

      await harness.session.prompt("start two commands and yield until completion");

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
    } finally {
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ mode: "print" });
  const handles: any[] = [];
  try {
    handles.push(
      (await harness.callToolResult("shell_start", {
        command: "sleep 0.15; touch $PI_ASYNC_SHELL_EXEC_DIR/ready; sleep 30",
        name: "ready companion",
        scope: "session",
        inlineSettleMs: 0,
      })).structuredContent,
      (await harness.callToolResult("shell_start", {
        command: "sleep 30",
        name: "non-triggering companion",
        scope: "session",
        inlineSettleMs: 0,
        triggerOnCompletion: false,
      })).structuredContent,
      (await harness.callToolResult("shell_start", {
        command: "sleep 30",
        name: "silent companion",
        scope: "session",
        inlineSettleMs: 0,
        notifyOnCompletion: false,
      })).structuredContent,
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ mode: "print" });
  let endedTurn = false;
  let settled = false;
  let promptError: unknown;
  try {
    harness.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("shell_start", { command: "sleep 0.5", scope: "session", inlineSettleMs: 0 })],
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
    // The host is at agent_before_settle, holding a live wake-up.
    await sleep(300);
    assert.equal(settled, false, "print mode must hold settlement for the running command");

    // A host that gives up on the session invalidates the extension context
    // while the wait is still in flight. The run still owns the command, so the
    // hold must resume on its own state instead of reading the dead context.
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

test("a disposed session cannot deliver completions into its replacement", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const gate = join(tempCwd("pas-disposed-"), "open");
  const command = "while [ ! -f " + gate + " ]; do sleep 0.01; done; echo disposed-session-output";
  const first = await createHarness();
  const started = await first.callTool("shell_start", {
    command,
    scope: "session",
    inlineSettleMs: 0,
    triggerOnCompletion: false,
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
    second.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("the async-shell command runs, reads, lists, and cancels without duplicate UI output", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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

    // The live cancellation ladder belongs to registry tests. Here, verify the
    // command routing and its idempotent result without paying a grace period.
    const cancelled = await invokeAsyncShellCommand(harness, `cancel ${id}`);
    assert.match(cancelled.notifications.join("\n"), /completed/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("workspace completions surface when a new Pi session adopts their records", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const cwd = tempCwd("pas-e2e-workspace-");
  const producer = makeRegistry(cwd, { sessionId: "offline-producer" });
  producer.setWorkspaceOwner(true);
  const handle = await producer.start({
    command: "echo offline-workspace",
    scope: "workspace",
    notifyOnCompletion: true,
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

test("three completions coalesce into one message", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ mode: "tui" });
  // The commands block on one file that the test opens after the turn ends, so
  // their settles land together. The raised window absorbs the moment a
  // contended runner needs to notice that file; the width of the window itself
  // is not what this test asserts.
  const gate = join(tempCwd("pas-gate-"), "open");
  const waitForGate = (label: string) => `while [ ! -f ${gate} ]; do sleep 0.01; done; echo ${label}`;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "500";
  try {
    harness.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", { command: waitForGate("one"), scope: "session", inlineSettleMs: 0 }),
          fauxToolCall("shell_start", { command: waitForGate("two"), scope: "session", inlineSettleMs: 0 }),
          fauxToolCall("shell_start", { command: waitForGate("three"), scope: "session", inlineSettleMs: 0 }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("ending the turn"),
      fauxAssistantMessage("acknowledged"),
    ]);
    await harness.session.prompt("start three quick commands and end the turn");
    // The turn is over, so these settles take the idle path and share one window.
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ nativeHost: true });
  const seen: boolean[] = [];
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "shell_await" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", { command: "sleep 0.1; echo steered", scope: "session", inlineSettleMs: 0 }),
          fauxToolCall("shell_start", { command: "sleep 0.5; echo long", scope: "session", inlineSettleMs: 0 }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: handleIdForCommand(context, "sleep 0.5"), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        ),
      // The short command settled while the await held the turn open, so this
      // decision is the first one that could know about it.
      (context) => {
        seen.push(completionInContext(context));
        return fauxAssistantMessage("done");
      },
    ]);
    await harness.session.prompt("start two commands and wait for the long one");

    assert.equal(seen.length, 1, "steering must not force an extra request");
    assert.equal(seen[0], true, "a completion must reach the model before its next decision");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("delivery settle holds a completion until the run has no more work", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness({ nativeHost: true });
  const seen: boolean[] = [];
  try {
    harness.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "shell_await" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall("shell_start", {
            command: "sleep 0.1; echo held",
            scope: "session",
            delivery: "settle",
            inlineSettleMs: 0,
          }),
          fauxToolCall("shell_start", { command: "sleep 0.5; echo long", scope: "session", inlineSettleMs: 0 }),
        ],
        { stopReason: "toolUse" },
      ),
      (context) =>
        fauxAssistantMessage(
          [fauxToolCall("shell_await", { ids: handleIdForCommand(context, "sleep 0.5"), waitMs: 10_000 })],
          { stopReason: "toolUse" },
        ),
      (context) => {
        seen.push(completionInContext(context));
        return fauxAssistantMessage("done");
      },
      (context) => {
        seen.push(completionInContext(context));
        return fauxAssistantMessage("noted");
      },
    ]);
    await harness.session.prompt("start a held command and wait for the long one");

    assert.equal(seen.length, 2, "settle must keep the run alive for the record");
    assert.equal(seen[0], false, "settle must not steer mid-run");
    assert.equal(seen[1], true, "the record must still reach the model");
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("oversized wait and inline-settle values are clamped with a visible note", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "echo clamped",
      scope: "session",
      inlineSettleMs: 99_999,
      triggerOnCompletion: false,
    });
    const startedText = (started.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
    assert.match(startedText, /inlineSettleMs 99999 clamped to 10000/);
    assert.match(startedText, /Settled inside the 10\.0s inline window/);
    assert.match(startedText, /--- tail ---[\s\S]*clamped/);
    // A caller that reads only structured content must see the clamp too.
    assert.equal(
      started.structuredContent.note,
      "inlineSettleMs 99999 clamped to 10000; the command keeps its handle if it outlives that window.",
    );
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

test("an expired wait ends the turn only when completion can resume it", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  const started: string[] = [];
  const start = async (input: Record<string, unknown>): Promise<string> => {
    const result = await harness.callToolResult("shell_start", { command: "sleep 5", inlineSettleMs: 0, ...input });
    const id = result.structuredContent.id as string;
    started.push(id);
    return id;
  };
  try {
    // A waking session handle: its settle delivers a completion that starts a turn.
    // 45 s is what the issue #4 run asked for, and it used to invite another wait.
    const waking = await start({});
    const expired = await harness.callToolResult("shell_await", { ids: waking, waitMs: 100 });
    assert.equal(expired.structuredContent.timedOutWaiting, true);
    assert.equal(expired.structuredContent.settled, false);
    assert.match(expired.structuredContent.note, /End the turn and let completion delivery resume the work/);

    const quiet = await start({ triggerOnCompletion: false });
    const quietExpired = await harness.callToolResult("shell_await", { ids: quiet, waitMs: 100 });
    assert.match(quietExpired.structuredContent.note, /No completion event is guaranteed/);

    // A workspace record does not wake an idle session, so its note promises nothing.
    const workspace = await start({ scope: "workspace" });
    const workspaceExpired = await harness.callToolResult("shell_await", { ids: workspace, waitMs: 100 });
    assert.match(workspaceExpired.structuredContent.note, /No completion event is guaranteed/);

    // Readiness has no completion event of its own, even on a waking handle.
    const readiness = await harness.callToolResult("shell_await", {
      ids: waking,
      until: { kind: "ready" },
      waitMs: 100,
    });
    assert.match(readiness.structuredContent.note, /No completion event is guaranteed/);
  } finally {
    for (const id of started) await harness.callTool("shell_cancel", { ids: id, ladder: "force" });
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("real Pi passes start readiness and unified output waits through the tool contract", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "echo READY; sleep 0.15; echo finished",
      scope: "session",
      ready: { pattern: "^READY$" },
      inlineSettleMs: 0,
      triggerOnCompletion: false,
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

test("shell_read resumes appended output with an opaque cursor", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const gate = join(tempCwd("pas-cursor-e2e-"), "go");
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: `echo first; while [ ! -f "${gate}" ]; do sleep 0.02; done; echo second`,
      scope: "session",
      inlineSettleMs: 0,
      triggerOnCompletion: false,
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

test("shell_read prints (no output) once and hides a cursor a grep cannot page", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  const textOf = (result: { content?: unknown }) =>
    (result.content as { text?: string }[]).map((block) => block.text ?? "").join("\n");
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "echo present; sleep 30",
      scope: "session",
      inlineSettleMs: 0,
      notifyOnCompletion: false,
      triggerOnCompletion: false,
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
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("shell_read accepts mode all as a bounded read", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const started = await harness.callTool("shell_start", {
      command: "echo all-mode",
      scope: "session",
      triggerOnCompletion: false,
    });
    const id = started.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    const read = await harness.callTool("shell_read", { id, mode: "all" });
    assert.match(read, /all-mode/);
    assert.match(read, /mode all is a bounded head read/);
    assert.match(read, /use mode offset with nextByte\/nextLine to page/);
  } finally {
    harness.dispose();
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("bash pipelines report a failed stage and failure summaries carry the error", {
  skip: !existsSync("/bin/bash"),
  timeout: 120_000,
}, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/bash";
  const harness = await createHarness();
  try {
    const inline = await harness.callToolResult("shell_start", {
      command: "false | tail -2",
      scope: "session",
      triggerOnCompletion: false,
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
      command: "echo 'ERROR: boom' >&2; false | tail -2",
      scope: "session",
      inlineSettleMs: 0,
      // No scripted response is queued here, so the record must arrive without
      // starting a turn of its own.
      triggerOnCompletion: false,
    });
    const id = deferred.match(/sh_[0-9a-f]{8}/)?.[0];
    assert.ok(id);
    assert.equal(await waitFor(() => Boolean(completionForId(harness.session, id))), true);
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const harness = await createHarness();
  try {
    const normal = await harness.callToolResult(
      "shell_start",
      { command: "echo explicit-undefined", scope: "session", triggerOnCompletion: false },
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
      { command: "echo pre-aborted", scope: "session", inlineSettleMs: 1000, triggerOnCompletion: false },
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
      { command: "sleep 0.2; echo mid-aborted", scope: "session", inlineSettleMs: 1000, triggerOnCompletion: false },
      midAbort.signal,
    );
    setTimeout(() => midAbort.abort(), 50);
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

test("/reload carries pending completion ownership and delivered identities", { timeout: 120_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousWindow = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  // Keep the completion pending while the reload happens; the window is wide
  // enough that the reload itself cannot race the flush.
  process.env.PI_ASYNC_SHELL_COALESCE_MS = "3000";
  const harness = await createHarness();
  try {
    const started = await harness.callToolResult("shell_start", {
      command: "echo reload-coordination",
      scope: "session",
      inlineSettleMs: 0,
      notifyOnCompletion: true,
      triggerOnCompletion: false,
    });
    const id = started.structuredContent.id as string;
    const status = await harness.callToolResult("shell_status", { id });
    const logDir = status.structuredContent.handles[0].log.dir as string;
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

    // A second reload must preserve the delivered identity, not re-announce the
    // record as if the new activation had never seen it.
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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

test("a real Pi session registers the manual feedback command and never prompts in print mode", { timeout: 60_000 }, async () => {
  const harness = await createHarness({ mode: "print" });
  try {
    const runner = (harness.session as unknown as { _extensionRunner: any })._extensionRunner;
    const command = runner.getCommand("async-shell-feedback");
    assert.ok(command, "the manual escape hatch must reach a real session");
    assert.match(command.description ?? "", /preference/);
    assert.deepEqual(harness.errors, [], "a headless session must not raise a prompt");
  } finally {
    harness.dispose();
  }
});
