// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { createFauxCore } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { shellPath, tempCwd } from "../helpers.ts";

export const extensionPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "extension.ts");

export interface Harness {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  faux: ReturnType<typeof createFauxCore>;
  callTool(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  callToolResult(name: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  toolDefinition(name: string): Record<string, any>;
  toolSchema(name: string): Record<string, any>;
  refresh(): void;
  shutdown(): Promise<void>;
  errors: string[];
  dispose(): void;
}

export async function createHarness(
  options: {
    cwd?: string;
    mode?: "tui" | "rpc" | "json" | "print";
    nativeHost?: boolean;
    codemodeOnly?: boolean;
    freshDefault?: boolean;
    extensionFactories?: ((pi: ExtensionAPI) => void)[];
  } = {},
): Promise<Harness> {
  const cwd = options.cwd ?? tempCwd("pas-e2e-");
  const agentDir = tempCwd("pas-agent-");
  writeFileSync(join(agentDir, "auth.json"), "{}");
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

  const settingsManager = options.freshDefault
    ? SettingsManager.inMemory({ codemode: { mode: "on" } })
    : options.nativeHost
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
      ...(options.freshDefault
        ? [createToolSearchExtension(), createCodemodeExtension()]
        : options.nativeHost
          ? [
              createToolSearchExtension(),
              ...(options.codemodeOnly ? [createCodemodeExtension({ mode: "only" })] : []),
            ]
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

export function lastToolText(context: TranscriptContext): string {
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

export function lastHandleId(context: TranscriptContext): string {
  const match = lastToolText(context).match(/sh_[0-9a-f]{8}/);
  if (!match) throw new Error("no handle id in the transcript");
  return match[0];
}

export function customMessages(session: Harness["session"], type: string): { content?: unknown }[] {
  return (session.messages as unknown as { customType?: string; content?: unknown }[]).filter(
    (message) => message.customType === type,
  );
}

export function completionForId(session: Harness["session"], id: string): string | undefined {
  return customMessages(session, "async-shell-completion")
    .map((message) => JSON.stringify(message.content))
    .find((text) => text.includes(id));
}

export function completionInContext(context: TranscriptContext): boolean {
  return JSON.stringify(context.messages).includes("<async-shell-completion>");
}

export function handleIdForCommand(context: TranscriptContext, command: string): string {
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

export function gateLoop(path: string): string {
  return `i=0; while [ ! -f '${shellPath(path)}' ]; do i=$((i+1)); test "$i" -lt 1500 || exit 124; sleep 0.02; done`;
}

export async function releaseHandle(harness: Harness, id: string): Promise<void> {
  const status = await harness.callToolResult("shell_status", { id });
  writeFileSync(join(status.structuredContent.handles[0].log.dir, "release"), "");
}

export function instrumentCompletionDelivery(harness: Harness): {
  collect(ids: string[]): Promise<string>;
  restore(): void;
} {
  const start = performance.now();
  const rel = () => Math.round(performance.now() - start);
  const trace: string[] = [];
  const sessionEvents: string[] = [];

  const runner = (harness.session as unknown as { _extensionRunner: any })._extensionRunner;
  const originalEmitBoundary = runner.emitBoundary;
  runner.emitBoundary = async function (this: unknown, event: { type: string }, buildContext: unknown) {
    const started = rel();
    try {
      const result = await originalEmitBoundary.call(this, event, buildContext);
      if (trace.length < 120) trace.push(`boundary ${event.type} ${started}->${rel()}ms continue=${result?.continue} entries=${(result?.entries ?? []).map((entry: { customType?: string; type: string }) => entry.customType ?? entry.type).join(",")}`);
      return result;
    } catch (error) {
      if (trace.length < 120) trace.push(`boundary ${event.type} threw at ${rel()}ms: ${String(error)}`);
      throw error;
    }
  };

  const unsubscribe = harness.session.subscribe((event) => {
    if (sessionEvents.length >= 160) return;
    const raw = event as unknown as Record<string, unknown>;
    if (event.type === "message_update" || event.type === "tool_execution_update") return;
    const message = raw.message as { role?: string; customType?: string; toolName?: string } | undefined;
    const tag = message
      ? ` ${message.role ?? ""}${message.customType ? `:${message.customType}` : ""}${message.toolName ? `:${message.toolName}` : ""}`
      : raw.toolName
        ? ` ${String(raw.toolName)}`
        : "";
    sessionEvents.push(`${rel()}ms ${event.type}${tag}`);
  });

  const readJsonSafe = (path: string): unknown => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  };

  return {
    async collect(ids) {
      const handleStates = [];
      for (const id of ids) {
        let status: unknown = null;
        try {
          status = (await harness.callToolResult("shell_status", { id })).structuredContent?.handles?.[0] ?? null;
        } catch (error) {
          status = { error: String(error) };
        }
        const typed = status as { log?: { dir?: string } } | null;
        const dir = typed?.log?.dir;
        handleStates.push({
          id,
          memory: status,
          metaJson: dir ? readJsonSafe(join(dir, "meta.json")) : null,
          completionJson: dir ? readJsonSafe(join(dir, "completion.json")) : null,
          exitJson: dir ? readJsonSafe(join(dir, "exit.json")) : null,
        });
      }
      const transcript = (harness.session.messages as unknown as Record<string, unknown>[]).map((message) => ({
        role: message.role,
        customType: message.customType,
        toolName: message.toolName,
        content: JSON.stringify(message.content ?? "").slice(0, 500),
      }));
      return JSON.stringify({ trace, sessionEvents, transcript, handleStates, extensionErrors: harness.errors });
    },
    restore() {
      runner.emitBoundary = originalEmitBoundary;
      unsubscribe();
    },
  };
}

export async function invokeAsyncShellCommand(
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
