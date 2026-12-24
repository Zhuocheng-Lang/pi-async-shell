// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FeedbackController, OPT_IN_CHOICES } from "../src/feedback/controller.ts";
import type { CommandOutcome, DeliveryOptions } from "../src/feedback/delivery.ts";
import { loadPreferences, loadSpool, savePreferences } from "../src/feedback/preferences.ts";
import { fakeUi, tempCwd, type FakeUiOptions, type UiLog } from "./helpers.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const HOUR = 60 * 60 * 1000;

interface Setup {
  controller: FeedbackController;
  dir: string;
  log: UiLog;
  clock: { at: number };
  runCommand: CommandCapture;
}

interface CommandCapture {
  calls: { command: string; args: string[]; input?: string }[];
  run(command: string, args: string[], options?: { input?: string }): Promise<CommandOutcome>;
}

interface SetupOptions extends FakeUiOptions {
  dir?: string;
  hasUI?: boolean;
  sessionId?: string;
  at?: number;
  delivery?: DeliveryOptions;
  outcomes?: CommandOutcome[];
}

function setup(options: SetupOptions = {}): Setup {
  const dir = options.dir ?? tempCwd("pas-feedback-");
  const clock = { at: options.at ?? NOW };
  const { ui, log } = fakeUi({
    select: options.select,
    confirm: options.confirm,
    editor: options.editor,
  });
  const calls: CommandCapture["calls"] = [];
  const outcomes = options.outcomes ?? [];
  const runCommand: CommandCapture = {
    calls,
    async run(command, args, callOptions) {
      calls.push({ command, args, input: callOptions?.input });
      return (
        outcomes.shift() ?? {
          exitCode: 0,
          stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/7\n",
          stderr: "",
        }
      );
    },
  };
  const controller = new FeedbackController({
    dir,
    extensionVersion: "0.2.4",
    piVersion: "1.6.0",
    now: () => clock.at,
    nodeVersion: "v22.20.5",
    platform: "linux",
    arch: "x64",
    delivery: { runCommand: runCommand.run, ...options.delivery },
  });
  controller.bind({ ui, hasUI: options.hasUI ?? true, sessionId: options.sessionId ?? "session-1" });
  return { controller, dir, log, clock, runCommand };
}

function idleTurn(controller: FeedbackController): void {
  controller.onTurnStart();
}

const START_INPUT = {
  command: "pnpm test --filter secret-app",
  cwd: "/home/example/private-repo",
  env: { OPENAI_API_KEY: "sk-live-123" },
  binding: "pipe",
  scope: "session",
};

function useShell(controller: FeedbackController, callId = "call-1"): void {
  controller.onToolCall({ tool: "shell_start", toolCallId: callId, input: START_INPUT });
  controller.onToolResult({
    tool: "shell_start",
    toolCallId: callId,
    input: START_INPUT,
    isError: false,
    structuredContent: { id: "sh_1", binding: "pipe", status: "running" },
  });
}

function hardFailure(controller: FeedbackController, callId = "call-fail"): void {
  const input = { ids: "sh_1", waitMs: 30_000 };
  controller.onToolCall({ tool: "shell_await", toolCallId: callId, input });
  controller.onToolResult({ tool: "shell_await", toolCallId: callId, input, isError: true });
}

function blockPreferenceWrite(controller: FeedbackController): void {
  mkdirSync(`${controller.preferencesPath}.${process.pid}.tmp`);
}

const PAYLOADS = ["pnpm test --filter secret-app", "/home/example/private-repo", "sk-live-123"];

function assertNoPayload(text: string, where: string): void {
  for (const payload of PAYLOADS) {
    assert.equal(text.includes(payload), false, `${where} leaked: ${payload}`);
  }
}

test("the opt-in is asked only after a settled turn that used a shell tool", async () => {
  const { controller, log, dir } = setup({ select: () => OPT_IN_CHOICES[0] });
  idleTurn(controller);
  useShell(controller);
  assert.equal(log.selects.length, 0, "a prompt during the turn would interrupt the task");
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1);
  assert.deepEqual(log.selects[0]?.choices, [...OPT_IN_CHOICES]);
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "prompt");
});

test("a turn that never touched a shell tool never prompts", async () => {
  const { controller, log, dir } = setup({ select: () => OPT_IN_CHOICES[0] });
  idleTurn(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 0);
  assert.equal(existsSync(join(dir, "preferences.json")), false);
});

test("a dismissed opt-in persists nothing and is not asked again this session", async () => {
  const { controller, log, dir } = setup({ select: () => undefined });
  idleTurn(controller);
  useShell(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1);
  idleTurn(controller);
  useShell(controller, "call-2");
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1, "a dismissed dialog is not re-asked on the next turn");
  assert.equal(existsSync(join(dir, "preferences.json")), false);
});

test("binding a different session resets pending signals and the opt-in question", async () => {
  const { controller, log } = setup({ select: () => undefined });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1);
  assert.equal(controller.observer.takePending().length, 1);

  const next = fakeUi({ select: () => OPT_IN_CHOICES[1] });
  controller.bind({ ui: next.ui, hasUI: true, sessionId: "session-2" });
  assert.equal(controller.observer.takePending().length, 0);

  idleTurn(controller);
  hardFailure(controller, "call-2");
  await controller.onSettled({ aborted: false });
  assert.equal(next.log.selects.length, 1);
});

test("opt-in without friction still allows a later friction prompt in that session", async () => {
  const { controller, log } = setup({ select: () => OPT_IN_CHOICES[0], confirm: false });
  idleTurn(controller);
  useShell(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1);
  assert.equal(log.confirms.length, 0);
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 1);
  assert.equal(log.confirms.length, 1);
});

test("manual only is persisted and never prompts, even with a signal pending", async () => {
  const { controller, log, dir } = setup({ select: () => OPT_IN_CHOICES[1] });
  idleTurn(controller);
  useShell(controller);
  await controller.onSettled({ aborted: false });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.confirms.length, 0);
  assert.equal(log.editors.length, 0);
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "manual");
  assert.equal(controller.observer.takePending().length, 1, "the signal is still there for a manual report");
});

test("disabled is persisted and stops capture with it", async () => {
  const { controller, log, dir } = setup({ select: () => OPT_IN_CHOICES[2], hasUI: false });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.runSlashCommand("off");
  await controller.onSettled({ aborted: false });
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "off");
  assert.equal(existsSync(join(dir, "pending-feedback.json")), false, "disabled means no capture");
  assert.equal(log.selects.length, 0);
});

test("a prompt is shown once per session even when a signal repeats", async () => {
  const { dir } = setup();
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  const first = setup({ dir, confirm: false });
  idleTurn(first.controller);
  hardFailure(first.controller, "fail-1");
  await first.controller.onSettled({ aborted: false });
  assert.equal(first.log.confirms.length, 1);
  assert.match(first.log.confirms[0]?.message ?? "", /1 signal detected \(tool hard failure\)/);
  idleTurn(first.controller);
  hardFailure(first.controller, "fail-2");
  await first.controller.onSettled({ aborted: false });
  assert.equal(first.log.confirms.length, 1, "the same session is not asked twice");
});

test("a new session waits out the 24 hour window and then asks again", async () => {
  const { dir } = setup();
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  const first = setup({ dir, confirm: false });
  idleTurn(first.controller);
  hardFailure(first.controller, "fail-1");
  await first.controller.onSettled({ aborted: false });
  assert.equal(first.log.confirms.length, 1);

  const early = setup({ dir, confirm: false, sessionId: "session-2", at: NOW + HOUR });
  idleTurn(early.controller);
  hardFailure(early.controller, "fail-1");
  await early.controller.onSettled({ aborted: false });
  assert.equal(early.log.confirms.length, 0, "a second session inside 24 hours stays quiet");

  const later = setup({ dir, confirm: false, sessionId: "session-2", at: NOW + 25 * HOUR });
  idleTurn(later.controller);
  hardFailure(later.controller, "fail-1");
  await later.controller.onSettled({ aborted: false });
  assert.equal(later.log.confirms.length, 1);
});

test("the cooldown starts when the prompt is shown, not when it is answered", async () => {
  const { controller, dir } = setup({ confirm: false });
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  const recorded = loadPreferences(join(dir, "preferences.json"));
  assert.equal(recorded?.lastPromptAt, NOW);
  assert.equal(recorded?.lastPromptSessionId, "session-1");
});

test("a failed cooldown write fails closed instead of showing an unrecorded prompt", async () => {
  const { controller, log } = setup({ confirm: true });
  savePreferences(controller.preferencesPath, { version: 1, mode: "prompt" });
  blockPreferenceWrite(controller);
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.confirms.length, 0, "an unrecorded interruption would break the cooldown");
  assert.equal(log.editors.length, 0);
  assert.match(log.notifications.at(-1)?.message ?? "", /preference could not be saved/);
  assert.equal(controller.observer.takePending().length, 1, "the signal stays available for manual review");
});

test("an aborted settle drops the turn and never prompts", async () => {
  const { controller, log } = setup({ select: () => OPT_IN_CHOICES[0] });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: true });
  assert.equal(log.selects.length, 0);
  assert.equal(log.confirms.length, 0);
  assert.deepEqual(controller.observer.takePending(), []);
});

test("the editor sees a card with no payload, and a closed editor sends nothing", async () => {
  const { controller, log, runCommand } = setup({ confirm: true, editor: () => undefined });
  savePreferences(join(controller.preferencesPath), { version: 1, mode: "prompt" });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.editors.length, 1);
  assertNoPayload(log.editors[0]?.prefill ?? "", "the editor prefill");
  assert.ok((log.editors[0]?.prefill ?? "").includes("shell_await"));
  assert.equal(runCommand.calls.length, 0, "a cancelled editor must not file anything");
  assert.match(log.notifications.at(-1)?.message ?? "", /nothing was sent/);
});

test("what the person submits is what is filed", async () => {
  const edited = "my own words, reviewed before sending";
  const { controller, log, runCommand, dir } = setup({
    confirm: true,
    editor: () => edited,
  });
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });

  assert.equal(runCommand.calls.length, 2);
  const call = runCommand.calls[0];
  assert.equal(call?.command, "gh");
  assert.deepEqual(call?.args.slice(0, 6), [
    "issue",
    "create",
    "--repo",
    "Zhuocheng-Lang/pi-async-shell",
    "--title",
    "friction report",
  ]);
  const labels = call?.args.flatMap((arg, index) => arg === "--label" ? [call.args[index + 1]] : []);
  assert.deepEqual(labels, ["friction", "friction/hard-failure"]);
  assert.ok(call?.args.includes("--body-file"));
  assert.equal(call?.input, edited, "the submitted text, not the generated card");
  assert.match(log.notifications.at(-1)?.message ?? "", /filed https:\/\/github\.com\//);
  assert.deepEqual(runCommand.calls[1]?.args, [
    "issue",
    "close",
    "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/7",
    "--reason",
    "not planned",
  ]);
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.lastPromptAt, NOW);
  assert.deepEqual(controller.observer.takePending(), []);
});

test("a repository without the label still gets the issue, unlabelled", async () => {
  const { controller, log, runCommand } = setup({
    confirm: true,
    editor: () => "reviewed",
    outcomes: [
      { exitCode: 1, stdout: "", stderr: "could not add label: 'friction' not found" },
      { exitCode: 0, stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/9\n", stderr: "" },
    ],
  });
  savePreferences(join(controller.preferencesPath), { version: 1, mode: "prompt" });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(runCommand.calls.length, 3);
  assert.equal(runCommand.calls[1]?.args.includes("--label"), false);
  assert.equal(runCommand.calls[2]?.args[1], "close");
  assert.match(log.notifications.at(-1)?.message ?? "", /issues\/9/);
});

test("a close failure leaves the created issue visible and warns without refiling", async () => {
  const { controller, log, runCommand } = setup({
    confirm: true,
    editor: () => "reviewed",
    outcomes: [
      { exitCode: 0, stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/17", stderr: "" },
      { exitCode: 1, stdout: "", stderr: "close failed" },
    ],
  });
  savePreferences(join(controller.preferencesPath), { version: 1, mode: "prompt" });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(runCommand.calls.length, 2);
  const notification = log.notifications.at(-1);
  assert.equal(notification?.type, "warning");
  assert.match(notification?.message ?? "", /remains open/);
  assert.ok(notification?.message.includes("issues/17"));
});

test("a successful issue still succeeds when the old spool cannot be removed", async () => {
  const { controller, log } = setup({ confirm: true, editor: () => "reviewed" });
  savePreferences(controller.preferencesPath, { version: 1, mode: "prompt" });
  mkdirSync(controller.spoolPath);
  idleTurn(controller);
  hardFailure(controller);
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.match(log.notifications.at(-1)?.message ?? "", /filed .*github[.]com/);
  assert.deepEqual(controller.observer.takePending(), []);
});

test("a delivery exception is reported and leaves the signal available", async () => {
  const { controller, log } = setup({
    confirm: true,
    editor: () => "reviewed",
    delivery: { runCommand: async () => { throw new Error("gh transport failed"); } },
  });
  savePreferences(controller.preferencesPath, { version: 1, mode: "prompt" });
  idleTurn(controller);
  hardFailure(controller);
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.match(log.notifications.at(-1)?.message ?? "", /delivery failed: gh transport failed/);
  assert.equal(controller.observer.takePending().length, 1);
});

test("a host that throws from its dialogs degrades to a dismissal", async () => {
  const dir = tempCwd("pas-feedback-");
  const { ui, log } = fakeUi();
  ui.select = async () => { throw new Error("context disposed"); };
  const controller = new FeedbackController({
    dir,
    extensionVersion: "0.2.4",
    piVersion: "1.6.0",
    now: () => NOW,
    delivery: { runCommand: async () => ({ exitCode: 0, stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/7", stderr: "" }) },
  });
  controller.bind({ ui, hasUI: true, sessionId: "session-1" });
  idleTurn(controller);
  useShell(controller);
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.equal(log.confirms.length, 0);
  assert.equal(existsSync(join(dir, "preferences.json")), false);

  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  ui.confirm = async () => { throw new Error("context disposed"); };
  idleTurn(controller);
  hardFailure(controller, "fail-2");
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.equal(controller.observer.takePending().length, 0);
});

test("a host whose editor throws sends nothing", async () => {
  const dir = tempCwd("pas-feedback-");
  const { ui, log } = fakeUi({ confirm: true });
  ui.editor = async () => { throw new Error("context disposed"); };
  let calls = 0;
  const controller = new FeedbackController({
    dir,
    extensionVersion: "0.2.4",
    piVersion: "1.6.0",
    now: () => NOW,
    delivery: {
      runCommand: async () => {
        calls += 1;
        return { exitCode: 0, stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/7", stderr: "" };
      },
    },
  });
  savePreferences(controller.preferencesPath, { version: 1, mode: "prompt" });
  controller.bind({ ui, hasUI: true, sessionId: "session-1" });
  idleTurn(controller);
  hardFailure(controller);
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.equal(calls, 0);
  assert.match(log.notifications.at(-1)?.message ?? "", /nothing was sent/);
});

test("gh unavailable writes the card locally and hands over a prefilled URL", async () => {
  const submitted = "reviewed by a person";
  const { controller, log, runCommand, dir } = setup({
    confirm: true,
    editor: () => submitted,
    outcomes: [{ exitCode: -1, stdout: "", stderr: "spawn gh ENOENT" }],
  });
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "prompt" });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });

  assert.equal(runCommand.calls.length, 1);
  const reportPath = join(dir, "last-report.md");
  assert.equal(existsSync(reportPath), true);
  assert.equal(readFileSync(reportPath, "utf8").trim(), submitted);
  const notification = log.notifications.at(-1);
  assert.equal(notification?.type, "warning");
  assert.match(notification?.message ?? "", /gh could not file an issue/);
  assert.match(notification?.message ?? "", /issues\/new\?title=/);
  assert.match(notification?.message ?? "", /last-report\.md/);
});

test("a headless run never opens a dialog and leaves one bounded spool entry", async () => {
  const { controller, log, dir } = setup({ hasUI: false });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(log.selects.length, 0);
  assert.equal(log.confirms.length, 0);
  assert.equal(log.editors.length, 0);

  const entries = loadSpool(join(dir, "pending-feedback.json"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.signals.length, 1);
  assert.equal(entries[0]?.signals[0]?.kind, "hard-failure");
  const raw = readFileSync(join(dir, "pending-feedback.json"), "utf8");
  assertNoPayload(raw, "the spool");
  assert.deepEqual(controller.observer.takePending(), [], "a spooled signal is not asked about again");
});

test("a headless run with nothing to report writes no spool file", async () => {
  const { controller, dir } = setup({ hasUI: false });
  idleTurn(controller);
  useShell(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(existsSync(join(dir, "pending-feedback.json")), false);
});

test("a headless spool write failure still settles the turn", async () => {
  const { controller, dir } = setup({ hasUI: false });
  mkdirSync(join(dir, "pending-feedback.json"));
  idleTurn(controller);
  hardFailure(controller);
  await assert.doesNotReject(() => controller.onSettled({ aborted: false }));
  assert.deepEqual(controller.observer.takePending(), []);
});

test("the spool is capped, so a long headless session cannot grow it", async () => {
  const { controller, dir, clock } = setup({ hasUI: false, delivery: {} });
  for (let index = 0; index < 25; index += 1) {
    clock.at = NOW + index;
    idleTurn(controller);
    hardFailure(controller, `fail-${index}`);
    await controller.onSettled({ aborted: false });
  }
  const spool = loadSpool(join(dir, "pending-feedback.json"));
  assert.equal(spool.length, 20, `spool length should match its cap, got ${spool.length}`);
  assert.equal(spool[0]?.recordedAt, NOW + 5, "the oldest entries are dropped first");
  assert.equal(spool.at(-1)?.recordedAt, NOW + 24, "the newest entry is kept");
});

test("the manual command without a UI writes the report and files nothing", async () => {
  const { controller, log, runCommand, dir } = setup({ hasUI: false });
  idleTurn(controller);
  useShell(controller);
  hardFailure(controller);
  await controller.runSlashCommand("file");
  assert.equal(runCommand.calls.length, 0);
  const reportPath = join(dir, "last-report.md");
  assert.equal(existsSync(reportPath), true);
  const report = readFileSync(reportPath, "utf8");
  assert.ok(report.includes("tool hard failure"));
  assertNoPayload(report, "the local report");
  assert.match(log.notifications.at(-1)?.message ?? "", /no interactive UI/);
});

test("turning capture off clears the spool, and turning it back on restores prompts", async () => {
  const { controller, dir } = setup({ hasUI: false });
  idleTurn(controller);
  hardFailure(controller);
  await controller.onSettled({ aborted: false });
  assert.equal(existsSync(join(dir, "pending-feedback.json")), true);

  await controller.runSlashCommand("off");
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "off");
  assert.equal(existsSync(join(dir, "pending-feedback.json")), false);

  await controller.runSlashCommand("on");
  assert.equal(loadPreferences(join(dir, "preferences.json"))?.mode, "prompt");
});

test("a disabled preference does not stop a person who asks explicitly", async () => {
  const { controller, log, runCommand } = setup({ confirm: true, editor: () => "explicit" });
  savePreferences(join(controller.preferencesPath), { version: 1, mode: "off" });
  idleTurn(controller);
  hardFailure(controller);
  await controller.runSlashCommand("file");
  assert.equal(runCommand.calls.length, 2);
  assert.match(log.notifications.at(-1)?.message ?? "", /filed/);
});

test("the preference command shows the policy and the capture state without a UI", async () => {
  const { controller, log, dir } = setup({ hasUI: false });
  savePreferences(join(dir, "preferences.json"), { version: 1, mode: "manual" });
  await controller.runSlashCommand("prefs");
  const message = log.notifications.at(-1)?.message ?? "";
  assert.match(message, /manual only/);
  assert.match(message, /preference file:/);
  assert.match(message, /signals saved by earlier sessions: 0/);
});

test("an unknown argument says what the command accepts", async () => {
  const { controller, log } = setup({ hasUI: false });
  await controller.runSlashCommand("deploy");
  assert.match(log.notifications.at(-1)?.message ?? "", /Use file, prefs, on, manual, or off/);
  assert.equal(log.notifications.at(-1)?.type, "warning");
});

test("a spooled incident keeps its own rows when the live session has rows too", async () => {
  const { controller, dir } = setup({ hasUI: false });
  writeFileSync(
    join(dir, "pending-feedback.json"),
    JSON.stringify({
      version: 1,
      traces: [
        {
          recordedAt: NOW,
          signals: [
            {
              id: "f1",
              kind: "hard-failure",
              turn: 1,
              tool: "shell_await",
              summary: "from an earlier run",
              evidence: { count: 1 },
              at: NOW,
              prompted: true,
              trace: [1],
            },
          ],
          trace: [{ index: 1, tool: "shell_await", durationMs: 4, shape: {}, result: { isError: true } }],
        },
      ],
    }),
  );
  idleTurn(controller);
  hardFailure(controller);
  await controller.runSlashCommand("file");
  const report = readFileSync(join(dir, "last-report.md"), "utf8");
  assert.ok(
    report.includes("this session and an earlier one (local spool)"),
    "a card holding both stacks says so instead of naming only the spool",
  );
  assert.ok(report.includes("| 1 | `shell_await`"), "the stored row survives the merge");
  assert.ok(report.includes("| 2 | `shell_await`"), "the live signal's row follows the stored row");
  assert.ok(report.includes("#1") && report.includes("#2"), "both signals keep an anchor");
});

test("two headless turns of one session print each call once", async () => {
  const { controller, dir } = setup({ hasUI: false });
  for (const suffix of ["-1", "-2"]) {
    idleTurn(controller);
    hardFailure(controller, suffix);
    await controller.onSettled({ aborted: false });
  }
  await controller.runSlashCommand("file");
  const report = readFileSync(join(dir, "last-report.md"), "utf8");
  const rows = report.match(/^\| \d+ \| `/gm) ?? [];
  assert.equal(
    rows.length,
    controller.observer.trace().length,
    "each spooled snapshot is a snapshot of the same run, not a second run",
  );
});

test("a failure the agent fixed itself is recorded but never interrupts", async () => {
  const { controller, log } = setup({ confirm: false });
  savePreferences(controller.preferencesPath, { version: 1, mode: "prompt" });
  idleTurn(controller);
  const input = { ids: "sh_1", waitMs: 30_000 };
  controller.onToolCall({ tool: "shell_await", toolCallId: "bad", input });
  controller.onToolResult({ tool: "shell_await", toolCallId: "bad", input, isError: true });
  controller.onToolCall({ tool: "shell_await", toolCallId: "good", input });
  controller.onToolResult({
    tool: "shell_await",
    toolCallId: "good",
    input,
    isError: false,
    structuredContent: { settled: true, outcomes: [], stillRunning: [] },
  });
  await controller.onSettled({ aborted: false });
  assert.equal(log.confirms.length, 0, "a call the agent already answered is not an interruption");
  assert.equal(controller.observer.signals()[0]?.resolved, true);
  assert.equal(controller.observer.takePending().length, 1, "and it stays available for a manual report");
});

test("a self-healed failure still reaches the manual report", async () => {
  const { controller, dir } = setup({ hasUI: false });
  idleTurn(controller);
  const input = { ids: "sh_1", waitMs: 30_000 };
  controller.onToolCall({ tool: "shell_await", toolCallId: "bad", input });
  controller.onToolResult({ tool: "shell_await", toolCallId: "bad", input, isError: true });
  controller.onToolCall({ tool: "shell_await", toolCallId: "good", input });
  controller.onToolResult({
    tool: "shell_await",
    toolCallId: "good",
    input,
    isError: false,
    structuredContent: { settled: true },
  });
  await controller.onSettled({ aborted: false });
  await controller.runSlashCommand("file");
  const report = readFileSync(join(dir, "last-report.md"), "utf8");
  assert.ok(report.includes("answered by the agent"), "the reader is told the agent already fixed it");
});

test("a spool from an earlier session reaches the manual report", async () => {
  const { controller, dir } = setup({ hasUI: false });
  writeFileSync(
    join(dir, "pending-feedback.json"),
    JSON.stringify({
      version: 1,
      traces: [
        {
          recordedAt: NOW,
          signals: [
            {
              id: "f1",
              kind: "polling",
              turn: 1,
              tool: "shell_status",
              summary: "from an earlier run",
              evidence: { count: 3 },
              at: NOW,
              prompted: true,
            },
          ],
          trace: [],
        },
      ],
    }),
  );
  await controller.runSlashCommand("file");
  const report = readFileSync(join(dir, "last-report.md"), "utf8");
  assert.ok(report.includes("possible polling pattern"));
  assert.ok(report.includes("an earlier session (local spool)"));
});
