// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FeedbackController, OPT_IN_CHOICES, type FeedbackUiPort } from "../src/feedback/controller.ts";
import { mountFeedback } from "../src/feedback/mount.ts";
import { loadPreferences } from "../src/feedback/preferences.ts";
import { fakeUi, tempCwd } from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const START_INPUT = {
  command: "pnpm test --filter secret-app",
  cwd: "/home/example/private-repo",
  env: { OPENAI_API_KEY: "sk-live-123" },
  binding: "pipe",
  scope: "session",
};

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

interface FakePi {
  pi: ExtensionAPI;
  events: Map<string, Handler[]>;
  commands: Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>;
  emit(name: string, payload: Record<string, unknown>, ctx: unknown): Promise<void>;
}

function fakePi(): FakePi {
  const events = new Map<string, Handler[]>();
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }
  >();
  const pi = {
    on(name: string, handler: Handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
      return () => {};
    },
    registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, options);
    },
  } as unknown as ExtensionAPI;
  return {
    pi,
    events,
    commands,
    async emit(name, payload, ctx) {
      for (const handler of events.get(name) ?? []) await handler({ type: name, ...payload }, ctx);
    },
  };
}

function context(ui: FeedbackUiPort, options: { hasUI?: boolean; sessionId?: string } = {}) {
  return {
    ui,
    hasUI: options.hasUI ?? true,
    mode: options.hasUI === false ? "print" : "tui",
    cwd: "/tmp",
    sessionManager: { getSessionId: () => options.sessionId ?? "session-1" },
  };
}

async function shellTurn(mount: FakePi, ctx: unknown, suffix = ""): Promise<void> {
  await mount.emit("agent_start", {}, ctx);
  await mount.emit(
    "tool_call",
    { toolName: "shell_start", toolCallId: "start" + suffix, input: START_INPUT },
    ctx,
  );
  await mount.emit(
    "tool_result",
    {
      toolName: "shell_start",
      toolCallId: "start" + suffix,
      input: START_INPUT,
      isError: false,
      structuredContent: { id: "sh_1", binding: "pipe", status: "running" },
    },
    ctx,
  );
  await mount.emit(
    "tool_call",
    { toolName: "shell_await", toolCallId: "await" + suffix, input: { ids: "sh_1", waitMs: 30_000 } },
    ctx,
  );
  await mount.emit(
    "tool_result",
    {
      toolName: "shell_await",
      toolCallId: "await" + suffix,
      input: { ids: "sh_1", waitMs: 30_000 },
      isError: true,
    },
    ctx,
  );
}

test("the extension declares the hooks and the command the feedback policy needs", () => {
  const mount = fakePi();
  mountFeedback(mount.pi, { dir: tempCwd("pas-mount-"), extensionVersion: "0.2.4", piVersion: "1.6.0" });
  assert.deepEqual([...mount.events.keys()].sort(), [
    "agent_settled",
    "agent_start",
    "session_shutdown",
    "session_start",
    "tool_call",
    "tool_result",
  ]);
  const command = mount.commands.get("async-shell-feedback");
  assert.ok(command, "the manual escape hatch must exist");
  assert.match(command?.description ?? "", /preference/);
});

test("a failed tool's message is classified, never stored", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui } = fakeUi({ select: () => OPT_IN_CHOICES[0] });
  const ctx = context(ui, { hasUI: false });

  await mount.emit("session_start", { reason: "new" }, ctx);
  await mount.emit("agent_start", {}, ctx);
  await mount.emit(
    "tool_call",
    { toolName: "shell_await", toolCallId: "await-x", input: { ids: "sh_secret01" } },
    ctx,
  );
  await mount.emit(
    "tool_result",
    {
      toolName: "shell_await",
      toolCallId: "await-x",
      input: { ids: "sh_secret01" },
      isError: true,
      content: [{ type: "text", text: "unknown handle: sh_secret01" }],
    },
    ctx,
  );
  await mount.emit("agent_settled", { aborted: false }, ctx);

  const spool = readFileSync(join(dir, "pending-feedback.json"), "utf8");
  assert.ok(spool.includes("unknown-handle"), "the closed-set kind reaches the spool");
  assert.equal(spool.includes("sh_secret01"), false, "the handle from the message never travels");
});

test("an error message in a later text block is still classified", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui } = fakeUi({ select: () => OPT_IN_CHOICES[0] });
  const ctx = context(ui, { hasUI: false });

  await mount.emit("session_start", { reason: "new" }, ctx);
  await mount.emit("agent_start", {}, ctx);
  await mount.emit(
    "tool_call",
    { toolName: "shell_read", toolCallId: "read-x", input: { id: "sh_secret02" } },
    ctx,
  );
  await mount.emit(
    "tool_result",
    {
      toolName: "shell_read",
      toolCallId: "read-x",
      input: { id: "sh_secret02" },
      isError: true,
      content: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "the call failed" },
        { type: "text", text: "unknown handle: sh_secret02" },
      ],
    },
    ctx,
  );
  await mount.emit("agent_settled", { aborted: false }, ctx);

  const spool = readFileSync(join(dir, "pending-feedback.json"), "utf8");
  assert.ok(spool.includes("unknown-handle"), "the kind on a later line reaches the spool");
  assert.equal(spool.includes("sh_secret02"), false, "and the handle still never travels");
});

test("a headless settlement opens no dialog and spools a zero-payload trace", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui, log } = fakeUi({ select: () => OPT_IN_CHOICES[0] });
  const ctx = context(ui, { hasUI: false });

  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  assert.equal(log.selects.length + log.confirms.length + log.editors.length, 0);
  await mount.emit("agent_settled", { aborted: false }, ctx);

  assert.equal(log.selects.length + log.confirms.length + log.editors.length, 0, "no dialog in a headless run");
  const spoolPath = join(dir, "pending-feedback.json");
  assert.equal(existsSync(spoolPath), true);
  const spool = readFileSync(spoolPath, "utf8");
  assert.ok(spool.includes("hard-failure"));
  for (const payload of ["pnpm test --filter secret-app", "/home/example/private-repo", "sk-live-123"]) {
    assert.equal(spool.includes(payload), false, "the spool leaked: " + payload);
  }
});

test("an interactive settlement asks once, and only after the turn", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui, log } = fakeUi({ select: () => OPT_IN_CHOICES[0], confirm: false });
  const ctx = context(ui);

  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  assert.equal(log.selects.length, 0, "a prompt inside the turn would interrupt it");
  await mount.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(log.selects.length, 1);
  assert.equal(log.confirms.length, 1);
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "prompt");

  await shellTurn(mount, ctx, "-2");
  await mount.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(log.selects.length, 1, "the opt-in is one question per person");
  assert.equal(log.confirms.length, 1, "and the same session is not prompted twice");
});

test("a turn with only ordinary bash use is not a reason to ask anything", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui, log } = fakeUi({ select: () => OPT_IN_CHOICES[0] });
  const ctx = context(ui);

  await mount.emit("session_start", { reason: "new" }, ctx);
  await mount.emit("agent_start", {}, ctx);
  await mount.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "ls" } }, ctx);
  await mount.emit("tool_result", { toolName: "bash", toolCallId: "b1", input: { command: "ls" }, isError: false }, ctx);
  await mount.emit("agent_settled", { aborted: false }, ctx);

  assert.equal(log.selects.length, 0);
  assert.equal(existsSync(join(dir, "preferences.json")), false);
  assert.equal(existsSync(join(dir, "pending-feedback.json")), false);
});

test("the manual command reaches the policy in a headless session", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui, log } = fakeUi();
  const ctx = context(ui, { hasUI: false });

  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  const command = mount.commands.get("async-shell-feedback");
  assert.ok(command);
  await command.handler("file", ctx);

  const reportPath = join(dir, "last-report.md");
  assert.equal(existsSync(reportPath), true);
  assert.match(readFileSync(reportPath, "utf8"), /tool hard failure/);
  assert.match(log.notifications.at(-1)?.message ?? "", /no interactive UI/);
  assert.equal(log.editors.length, 0, "a headless command cannot open an editor");
});

test("a reload keeps the controller and a new session replaces it", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  let created = 0;
  const controller = new FeedbackController({ dir, extensionVersion: "0.2.4", piVersion: "1.6.0", now: () => NOW });
  mountFeedback(mount.pi, {
    dir,
    extensionVersion: "0.2.4",
    piVersion: "1.6.0",
    create: () => {
      created += 1;
      return controller;
    },
  });
  const { ui } = fakeUi();
  const ctx = context(ui);
  await mount.emit("session_start", { reason: "new" }, ctx);
  assert.equal(created, 1);
  await mount.emit("session_start", { reason: "reload" }, ctx);
  assert.equal(created, 1, "a reload must not throw away what the activation observed");
  await mount.emit("session_start", { reason: "resume" }, ctx);
  assert.equal(created, 2);
});

test("the full reload shutdown and start sequence preserves pending observations", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  const controllers: FeedbackController[] = [];
  mountFeedback(mount.pi, {
    dir,
    extensionVersion: "0.2.4",
    piVersion: "1.6.0",
    create: () => {
      const controller = new FeedbackController({ dir, extensionVersion: "0.2.4", piVersion: "1.6.0", now: () => NOW });
      controllers.push(controller);
      return controller;
    },
  });
  const { ui } = fakeUi();
  const ctx = context(ui);
  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  assert.equal(controllers[0]?.observer.takePending().length, 1);
  await mount.emit("session_shutdown", { reason: "reload" }, ctx);
  await mount.emit("session_start", { reason: "reload" }, ctx);
  assert.equal(controllers.length, 1, "reload must not silently discard the unreviewed signal");
  assert.equal(controllers[0]?.observer.takePending().length, 1);
});

test("agent_settled does not read a context the host has invalidated", async () => {
  const mount = fakePi();
  mountFeedback(mount.pi, { dir: tempCwd("pas-mount-"), extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui, log } = fakeUi();
  const ctx = context(ui);
  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  const invalidated = new Proxy({}, { get() { throw new Error("context disposed"); } });
  await assert.doesNotReject(() => mount.emit("agent_settled", { aborted: false }, invalidated));
  assert.equal(log.selects.length, 1, "the live binding from session_start remains usable");
});

test("a shutdown drops the controller, so a later settle captures nothing", async () => {
  const dir = tempCwd("pas-mount-");
  const mount = fakePi();
  mountFeedback(mount.pi, { dir, extensionVersion: "0.2.4", piVersion: "1.6.0" });
  const { ui } = fakeUi();
  const ctx = context(ui, { hasUI: false });

  await mount.emit("session_start", { reason: "new" }, ctx);
  await shellTurn(mount, ctx);
  await mount.emit("session_shutdown", { reason: "quit" }, ctx);
  await mount.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(existsSync(join(dir, "pending-feedback.json")), false);
  assert.equal(existsSync(join(dir, "preferences.json")), false);
});
