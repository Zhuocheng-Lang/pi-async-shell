// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FeedbackController } from "./controller.ts";

export interface FeedbackMountOptions {
  dir: string;
  extensionVersion: string;
  piVersion: string;
  create?: () => FeedbackController;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export const MAX_ERROR_TEXT = 4_096;

function errorTextOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "text" || typeof record.text !== "string") continue;
    if (record.text === "") continue;
    text = text === "" ? record.text : `${text}\n${record.text}`;
    if (text.length >= MAX_ERROR_TEXT) break;
  }
  return text === "" ? undefined : text.slice(0, MAX_ERROR_TEXT);
}

export function mountFeedback(pi: ExtensionAPI, options: FeedbackMountOptions): void {
  const create =
    options.create ??
    (() =>
      new FeedbackController({
        dir: options.dir,
        extensionVersion: options.extensionVersion,
        piVersion: options.piVersion,
      }));
  let controller: FeedbackController | undefined;

  const bind = (ctx: ExtensionContext): void => {
    controller?.bind({
      ui: ctx.ui,
      hasUI: ctx.hasUI,
      sessionId: ctx.sessionManager.getSessionId(),
    });
  };

  pi.on("session_start", (event, ctx) => {
    if (!controller || event.reason !== "reload") controller = create();
    bind(ctx);
  });

  pi.on("agent_start", () => {
    controller?.onTurnStart();
  });

  pi.on("tool_call", (event) => {
    controller?.onToolCall({
      tool: event.toolName,
      toolCallId: event.toolCallId,
      input: asRecord(event.input),
    });
  });

  pi.on("tool_result", (event) => {
    controller?.onToolResult({
      tool: event.toolName,
      toolCallId: event.toolCallId,
      input: asRecord(event.input),
      isError: event.isError,
      structuredContent: event.structuredContent,
      errorText: event.isError ? errorTextOf(event.content) : undefined,
    });
  });

  pi.on("agent_settled", async (event) => {
    if (!controller) return;
    await controller.onSettled({ aborted: event.aborted });
  });

  pi.on("session_shutdown", (event) => {
    if (event.reason !== "reload") controller = undefined;
  });

  pi.registerCommand("async-shell-feedback", {
    description: "File a friction report for pi-async-shell, or show and change the preference",
    handler: async (args, ctx) => {
      if (!controller) controller = create();
      bind(ctx);
      await controller.runSlashCommand(args);
    },
  });
}
