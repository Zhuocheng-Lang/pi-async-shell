// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frictionIssueLabels, frictionTitle, MAX_SIGNAL_ROWS, renderFeedbackCard, signalSummary, feedbackIssueUrl } from "./card.ts";
import { deliverFeedback, type DeliveryOptions, type DeliveryResult } from "./delivery.ts";
import {
  FrictionObserver,
  type ToolCallObservation,
  type ToolResultObservation,
} from "./observer.ts";
import {
  appendSpool,
  clearSpool,
  describeMode,
  loadPreferences,
  loadSpool,
  mergeIncidents,
  PROMPT_COOLDOWN_MS,
  promptAllowed,
  recordPrompt,
  savePreferences,
  SPOOL_CAPACITY,
  type FeedbackMode,
  type FeedbackPreferences,
} from "./preferences.ts";
import { FEEDBACK_REPOSITORY, type FeedbackEnvironment, type FrictionEvent } from "./types.ts";

export interface FeedbackUiPort {
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

export interface FeedbackContextPort {
  ui: FeedbackUiPort;
  hasUI: boolean;
  sessionId: string;
}

export const OPT_IN_CHOICES = [
  "Enable friction prompts",
  "Manual only (/async-shell-feedback)",
  "Disable permanently",
] as const;

export interface FeedbackControllerOptions {
  dir: string;
  extensionVersion: string;
  piVersion: string;
  now?: () => number;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  observer?: FrictionObserver;
  delivery?: DeliveryOptions;
  spoolCapacity?: number;
  cooldownMs?: number;
}

export class FeedbackController {
  private readonly dir: string;
  private readonly extensionVersion: string;
  private readonly piVersion: string;
  private readonly now: () => number;
  private readonly nodeVersion: string;
  private readonly platform: string;
  private readonly arch: string;
  private readonly delivery: DeliveryOptions;
  private readonly spoolCapacity: number;
  private readonly cooldownMs: number;
  private readonly frictionObserver: FrictionObserver;
  private ui?: FeedbackUiPort;
  private hasUI = false;
  private sessionId = "local-" + Math.random().toString(36).slice(2, 10);
  private askedThisSession = false;

  constructor(options: FeedbackControllerOptions) {
    this.dir = options.dir;
    this.extensionVersion = options.extensionVersion;
    this.piVersion = options.piVersion;
    this.now = options.now ?? Date.now;
    this.nodeVersion = options.nodeVersion ?? process.version;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.delivery = options.delivery ?? {};
    this.spoolCapacity = options.spoolCapacity ?? SPOOL_CAPACITY;
    this.cooldownMs = options.cooldownMs ?? PROMPT_COOLDOWN_MS;
    this.frictionObserver = options.observer ?? new FrictionObserver({ now: this.now });
  }

  get observer(): FrictionObserver {
    return this.frictionObserver;
  }

  get preferencesPath(): string {
    return join(this.dir, "preferences.json");
  }

  get spoolPath(): string {
    return join(this.dir, "pending-feedback.json");
  }

  get reportPath(): string {
    return join(this.dir, "last-report.md");
  }

  bind(context: FeedbackContextPort): void {
    this.ui = context.ui;
    this.hasUI = context.hasUI;
    if (context.sessionId !== this.sessionId) {
      this.sessionId = context.sessionId;
      this.frictionObserver.reset();
      this.askedThisSession = false;
    }
  }

  onToolCall(call: ToolCallObservation): void {
    this.frictionObserver.observeCall(call);
  }

  onToolResult(result: ToolResultObservation): void {
    this.frictionObserver.observeResult(result);
  }

  onTurnStart(): void {
    this.frictionObserver.beginTurn();
  }

  async onSettled(event: { aborted: boolean }): Promise<void> {
    if (event.aborted) {
      this.frictionObserver.discardTurn();
      return;
    }
    const pending = this.frictionObserver.takePending();
    if (!this.frictionObserver.usedShellTools && pending.length === 0) return;

    if (!this.hasUI || !this.ui) {
      this.spool(pending);
      return;
    }

    const promptable = pending.filter((event) => event.resolved !== true);
    const preferences = this.loadPreferences();
    if (!preferences) {
      await this.askOptIn();
      return;
    }
    if (preferences.mode !== "prompt" || promptable.length === 0) return;
    if (!promptAllowed(preferences, this.sessionId, this.now(), this.cooldownMs)) return;
    await this.promptForFeedback(promptable);
  }

  async runSlashCommand(args: string): Promise<void> {
    const command = args.trim().toLowerCase();
    if (command === "" || command === "help") return this.menu();
    if (command === "file" || command === "send") {
      await this.fileFeedback();
      return;
    }
    if (command === "prefs" || command === "preferences") return this.managePreferences();
    if (command === "on" || command === "prompt") return this.setMode("prompt");
    if (command === "manual") return this.setMode("manual");
    if (command === "off") return this.setMode("off");
    if (command === "show" || command === "status") return this.showStatus();
    this.notify(
      'async-shell feedback: unknown argument "' + args.trim() + '". Use file, prefs, on, manual, or off.',
      "warning",
    );
  }

  async fileFeedback(): Promise<DeliveryResult | undefined> {
    const pending = this.frictionObserver.takePending();
    const spooled = loadSpool(this.spoolPath);
    const merged = mergeIncidents([
      ...spooled,
      {
        recordedAt: this.now(),
        session: this.sessionId,
        signals: pending,
        trace: this.frictionObserver.trace(),
      },
    ]);
    const signals = merged.signals.slice(-MAX_SIGNAL_ROWS);
    const live = pending.length;
    const earlier = spooled.reduce((total, entry) => total + entry.signals.length, 0);
    const card = renderFeedbackCard({
      frictions: signals,
      trace: merged.trace,
      environment: this.environment(),
      now: this.now(),
      source: live > 0 && earlier > 0 ? "mixed" : earlier > 0 ? "spool" : "session",
    });
    const ui = this.ui;
    if (!ui) return undefined;

    if (!this.hasUI) {
      const path = this.writeLocalReport(card);
      ui.notify(
        "async-shell feedback: no interactive UI, so the card was written to " +
          path +
          ". Review and submit it from a Pi UI.",
        "info",
      );
      return {
        kind: "fallback",
        url: feedbackIssueUrl(card, { repository: FEEDBACK_REPOSITORY, labels: frictionIssueLabels(signals) }),
        path,
      };
    }

    const reviewed = await this.askEditor("Review the friction report before it is sent", card);
    if (reviewed === undefined || reviewed.trim() === "") {
      ui.notify("async-shell feedback: nothing was sent", "info");
      return undefined;
    }
    return this.deliver(reviewed, signals);
  }

  private async askOptIn(): Promise<void> {
    if (!this.ui || !this.hasUI || this.askedThisSession) return;
    this.askedThisSession = true;
    const choice = await this.askSelect("pi-async-shell can report tool friction", [...OPT_IN_CHOICES]);
    if (choice === undefined) return;
    const mode = modeForChoice(choice);
    this.setMode(mode);
    if (mode !== "prompt") return;
    const pending = this.frictionObserver.takePending().filter((event) => event.resolved !== true);
    if (pending.length === 0) return;
    await this.promptForFeedback(pending);
  }

  private async promptForFeedback(pending: FrictionEvent[]): Promise<void> {
    const ui = this.ui;
    const preferences = this.loadPreferences();
    if (!ui || !this.hasUI || !preferences || preferences.mode !== "prompt") return;
    if (!promptAllowed(preferences, this.sessionId, this.now(), this.cooldownMs)) return;
    if (!this.persist(recordPrompt(preferences, this.now(), this.sessionId))) return;

    const accepted = await this.askConfirm("pi-async-shell observed tool friction", signalSummary(pending));
    if (!accepted) {
      this.frictionObserver.markPrompted(pending.map((event) => event.id));
      return;
    }
    const card = renderFeedbackCard({
      frictions: pending,
      trace: this.frictionObserver.trace(),
      environment: this.environment(),
      now: this.now(),
    });
    const reviewed = await this.askEditor("Review the friction report before it is sent", card);
    if (reviewed === undefined || reviewed.trim() === "") {
      ui.notify("async-shell feedback: nothing was sent", "info");
      return;
    }
    await this.deliver(reviewed, pending);
  }

  private async deliver(approved: string, signals: FrictionEvent[]): Promise<DeliveryResult | undefined> {
    const ui = this.ui;
    if (!ui) return undefined;
    let result: DeliveryResult;
    try {
      result = await deliverFeedback(approved, {
        repository: FEEDBACK_REPOSITORY,
        title: frictionTitle(signals),
        reportPath: this.reportPath,
        ...this.delivery,
        labels: this.delivery.labels ?? frictionIssueLabels(signals),
      });
    } catch (error) {
      ui.notify("async-shell feedback: delivery failed: " + message(error), "error");
      return undefined;
    }
    this.frictionObserver.markPrompted(signals.map((event) => event.id));
    if (result.kind === "issue") {
      clearSpool(this.spoolPath);
      if (result.closed) {
        ui.notify(`async-shell feedback: filed ${result.url} (closed)`, "info");
      } else {
        ui.notify(
          `async-shell feedback: filed ${result.url}, but it remains open because it could not be closed safely. Close it manually to keep it out of the open backlog.`,
          "warning",
        );
      }
      return result;
    }
    ui.notify(
      "async-shell feedback: gh could not file an issue." +
        (result.path ? " The card is at " + result.path + "." : "") +
        " Open " +
        result.url,
      "warning",
    );
    return result;
  }

  private spool(pending: FrictionEvent[]): void {
    if (pending.length === 0) return;
    const preferences = this.loadPreferences();
    if (preferences?.mode === "off") {
      this.frictionObserver.markPrompted(pending.map((event) => event.id));
      return;
    }
    try {
      appendSpool(
        this.spoolPath,
        {
          recordedAt: this.now(),
          session: this.sessionId,
          signals: pending,
          trace: this.frictionObserver.trace(),
        },
        this.spoolCapacity,
      );
    } catch {}
    this.frictionObserver.markPrompted(pending.map((event) => event.id));
  }

  private async menu(): Promise<void> {
    const ui = this.ui;
    if (!ui || !this.hasUI) {
      this.showStatus();
      return;
    }
    const choice = await this.askSelect("async-shell feedback", [
      "File feedback now",
      "Show status and captured signals",
      "Change preference",
    ]);
    if (choice === undefined) return;
    if (choice === "File feedback now") {
      await this.fileFeedback();
      return;
    }
    if (choice === "Show status and captured signals") {
      this.showStatus();
      return;
    }
    await this.managePreferences();
  }

  private async managePreferences(): Promise<void> {
    const ui = this.ui;
    if (!ui || !this.hasUI) {
      this.showStatus();
      return;
    }
    const preferences = this.loadPreferences();
    const current = preferences ? describeMode(preferences.mode) : "not set";
    const choice = await this.askSelect("async-shell feedback preference (now: " + current + ")", [
      ...OPT_IN_CHOICES,
    ]);
    if (choice === undefined) return;
    this.setMode(modeForChoice(choice));
  }

  private setMode(mode: FeedbackMode): void {
    const preferences = this.loadPreferences() ?? { version: 1, mode };
    if (!this.persist({ ...preferences, mode })) return;
    if (mode === "off") clearSpool(this.spoolPath);
    this.notify("async-shell feedback: " + describeMode(mode), "info");
  }

  private showStatus(): void {
    const preferences = this.loadPreferences();
    const spooled = loadSpool(this.spoolPath);
    const pending = this.frictionObserver.takePending();
    const lines = [
      "async-shell feedback: " +
        (preferences ? describeMode(preferences.mode) : "not set (asked once after the first shell tool call)"),
      "preference file: " + this.preferencesPath,
      "signals in this session: " +
        this.frictionObserver.signals().length +
        (pending.length > 0 ? " (" + pending.length + " not asked about yet)" : ""),
      "signals saved by earlier sessions: " + spooled.reduce((total, entry) => total + entry.signals.length, 0),
      "capture: " +
        (preferences?.mode === "off"
          ? "off"
          : "in memory only; a headless run also writes a bounded local spool"),
    ];
    this.notify(lines.join("\n"), "info");
  }

  private async askSelect(title: string, choices: string[]): Promise<string | undefined> {
    try {
      return await this.ui?.select(title, choices);
    } catch {
      return undefined;
    }
  }

  private async askConfirm(title: string, message: string): Promise<boolean> {
    try {
      return (await this.ui?.confirm(title, message)) ?? false;
    } catch {
      return false;
    }
  }

  private async askEditor(title: string, prefill: string): Promise<string | undefined> {
    try {
      return await this.ui?.editor(title, prefill);
    } catch {
      return undefined;
    }
  }

  private environment(): FeedbackEnvironment {
    return {
      extensionVersion: this.extensionVersion,
      piVersion: this.piVersion,
      node: this.nodeVersion,
      platform: this.platform,
      arch: this.arch,
    };
  }

  private loadPreferences(): FeedbackPreferences | undefined {
    return loadPreferences(this.preferencesPath);
  }

  private persist(preferences: FeedbackPreferences): boolean {
    try {
      savePreferences(this.preferencesPath, preferences);
      return true;
    } catch (error) {
      this.notify("async-shell feedback: the preference could not be saved: " + message(error), "warning");
      return false;
    }
  }

  private writeLocalReport(card: string): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {}
    writeFileSync(this.reportPath, card.endsWith("\n") ? card : card + "\n", { mode: 0o600 });
    return this.reportPath;
  }

  private notify(message: string, type: "info" | "warning" | "error"): void {
    try {
      this.ui?.notify(message, type);
    } catch {}
  }
}

function modeForChoice(choice: string): FeedbackMode {
  if (choice === OPT_IN_CHOICES[1]) return "manual";
  if (choice === OPT_IN_CHOICES[2]) return "off";
  return "prompt";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
