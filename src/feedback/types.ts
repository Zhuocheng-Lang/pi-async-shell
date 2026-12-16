// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The vocabulary of the agent-experience feedback mechanism.
 *
 * Two rules shape every type here. A trace entry holds allowlisted primitives
 * and nothing else, so a business payload has no field it could travel in. And a
 * friction signal names the rule that fired and the tool it fired on, never the
 * command, path, environment value, keystroke or regex that tripped it.
 *
 * See docs/rfcs/0001-agent-experience-feedback.md and
 * docs/adr/0010-deterministic-friction-observation-and-principal-gated-feedback.md.
 */

import type { ShellStatus } from "../core/types.ts";

/**
 * The four contract-friction patterns the observer classifies.
 *
 * `hard-failure` is the extension failing, which is never a command exiting
 * non-zero. `bash-fallback` is a synchronous call after a failure the agent did
 * not retry. `polling` is an inspection sequence that may be C3 ("completion
 * is an event, never a poll") failing in practice. `pty-blindness` is a
 * terminal that stopped answering.
 */
export type FrictionKind = "hard-failure" | "bash-fallback" | "polling" | "pty-blindness";

/** Declaration order is the order a card and a summary list signals in. */
export const FRICTION_KINDS: readonly FrictionKind[] = [
  "hard-failure",
  "bash-fallback",
  "polling",
  "pty-blindness",
];

/** The one phrase a person reads for each signal. */
export const FRICTION_LABELS: Readonly<Record<FrictionKind, string>> = {
  "hard-failure": "tool hard failure",
  // The detector measures correlation, not cause. A bash call after a failure
  // or a cancel is the observation; calling it a fallback asserts the agent
  // gave up, which the observer cannot see. Both triggers are named, because
  // `observeCancel` fires this signal as well.
  "bash-fallback": "bash after a shell failure or cancel",
  polling: "possible polling pattern",
  "pty-blindness": "PTY interaction blindness",
};

/**
 * The closed set of extension failures a hard-failure signal may name.
 *
 * The observer classifies the tool's own error text while the result is in
 * hand and keeps only this enum, so a report says "unknown handle" without
 * carrying the handle, the command or the message that mentioned them.
 */
export type FrictionErrorKind =
  | "unknown-handle"
  | "not-owned"
  | "invalid-input"
  | "invalid-pattern"
  | "no-registry"
  | "read-only"
  | "aborted"
  | "internal";

export const ERROR_KIND_VALUES: readonly string[] = [
  "unknown-handle",
  "not-owned",
  "invalid-input",
  "invalid-pattern",
  "no-registry",
  "read-only",
  "aborted",
  "internal",
];

/** The phrase a card prints for a classified failure. */
export const ERROR_KIND_LABELS: Readonly<Record<FrictionErrorKind, string>> = {
  "unknown-handle": "an unknown handle",
  "not-owned": "a handle owned by another process",
  "invalid-input": "an invalid argument",
  "invalid-pattern": "an invalid pattern",
  "no-registry": "no active registry",
  "read-only": "a workspace this process does not own",
  aborted: "an aborted call",
  internal: "an internal error",
};

/** The tools whose calls the observer reads. Nothing else is observed. */
export const SHELL_TOOL_NAMES = [
  "shell_start",
  "shell_await",
  "shell_read",
  "shell_promote",
  "shell_send",
  "shell_cancel",
  "shell_status",
] as const;

export type ShellToolName = (typeof SHELL_TOOL_NAMES)[number];

export function isShellTool(name: string): name is ShellToolName {
  return (SHELL_TOOL_NAMES as readonly string[]).includes(name);
}

/** A trace row may name a shell tool or the synchronous tool it fell back to. */
export const TRACE_TOOL_NAMES: readonly string[] = [...SHELL_TOOL_NAMES, "bash"];

/** The modes `shell_await` accepts. */
export type AwaitMode = "all" | "any";

/** The modes `shell_read` accepts. `all` is a bounded head read the registry serves. */
export type ReadMode = "tail" | "head" | "offset" | "grep" | "all";

/**
 * The parameter shapes a trace may carry.
 *
 * Every field is a value from a closed set or a bounded number. A field that
 * holds free text — `command`, `cwd`, `env`, `pattern`, `text`, `keys`,
 * `until.regex` — has no entry here, so no code path can put one in a card.
 */
export interface TraceShape {
  binding?: "pipe" | "pty";
  scope?: "session" | "workspace";
  ladder?: "graceful" | "force";
  /** `shell_await` mode, or `shell_read` mode. The two never share a call. */
  mode?: AwaitMode | ReadMode;
  stream?: "combined" | "stdout" | "stderr" | "ptyView";
  until?: "exit" | "ready" | "pattern";
  waitMs?: number;
  timeoutSeconds?: number;
  inlineSettleMs?: number;
  settleMs?: number;
  graceMs?: number;
  /** How many ids the call named, clamped to a small bound. */
  ids?: number;
  /** Whether the call carried a regular expression. The expression itself is never kept. */
  hasRegex?: boolean;
}

/** The result enums a trace may carry. */
export interface TraceResult {
  status?: ShellStatus;
  exitSource?: "pipefail" | "last-command";
  truncated?: boolean;
  isError?: boolean;
  /** Whether a `shell_await` observed a settle. */
  settled?: boolean;
  /** Whether a `shell_await` expired rather than observing the condition. */
  timedOutWaiting?: boolean;
  /** The wait the call actually got, after the tool clamped it. */
  waitedMs?: number;
  patternMatched?: boolean;
  cancelledCount?: number;
  verifiedGoneCount?: number;
  leakedCount?: number;
  /** True when the request exceeded the wait the tool grants. */
  waitClamped?: boolean;
  /** Handles that had settled when a `shell_await` returned. */
  outcomeCount?: number;
  /** Handles still live when a `shell_await` returned. */
  stillRunningCount?: number;
}

/**
 * The closed sets a card is allowed to print.
 *
 * One declaration serves both ends: the observer refuses a value that is not in
 * these sets while the call is still in hand, and the card renderer refuses one
 * again on the way out. A hand-edited spool file therefore cannot inject text
 * into a card, because the renderer never copies a value it does not recognise.
 */
export const BINDING_VALUES: readonly string[] = ["pipe", "pty"];
export const SCOPE_VALUES: readonly string[] = ["session", "workspace"];
export const LADDER_VALUES: readonly string[] = ["graceful", "force"];
export const AWAIT_MODE_VALUES: readonly string[] = ["all", "any"];
// `all` is a bounded head read the registry accepts, so a card that dropped it
// reported `ids=1` for a call whose mode was the interesting part.
export const READ_MODE_VALUES: readonly string[] = ["tail", "head", "offset", "grep", "all"];
export const STREAM_VALUES: readonly string[] = ["combined", "stdout", "stderr", "ptyView"];
export const UNTIL_VALUES: readonly string[] = ["exit", "ready", "pattern"];
export const STATUS_VALUES: readonly string[] = [
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed-out",
  "lost",
];
export const EXIT_SOURCE_VALUES: readonly string[] = ["pipefail", "last-command"];

/** The display order of shape flags in a card. */
export const SHAPE_ORDER: readonly string[] = [
  "binding",
  "scope",
  "ladder",
  "mode",
  "stream",
  "until",
  "hasRegex",
  "waitMs",
  "timeoutSeconds",
  "inlineSettleMs",
  "settleMs",
  "graceMs",
  "ids",
];

/** Shape field to the values it may print. A field absent here prints only numbers. */
export const SHAPE_ENUM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  binding: BINDING_VALUES,
  scope: SCOPE_VALUES,
  ladder: LADDER_VALUES,
  mode: [...AWAIT_MODE_VALUES, ...READ_MODE_VALUES],
  stream: STREAM_VALUES,
  until: UNTIL_VALUES,
};

/** One tool call, reduced to what a maintainer may read. */
export interface TraceEntry {
  /** Monotonic position of the call in the observed session. */
  index: number;
  tool: string;
  durationMs: number;
  shape: TraceShape;
  result: TraceResult;
}

/** The countable facts behind a signal. No free text, no identifier. */
export interface FrictionEvidence {
  /** How many observations the detector counted, when it counts. */
  count?: number;
  /** Live log reads and status checks that make up a possible polling signal. */
  readCount?: number;
  statusCount?: number;
  /** What preceded a synchronous fallback. */
  after?: "failure" | "cancelled";
  /** The gap between the friction and the fallback that followed it. */
  gapMs?: number;
  /** Whether the PTY screen changed across the sends. Always false when recorded. */
  screenChanged?: boolean;
  /** Which closed-set failure this was. The message itself is never kept. */
  errorKind?: FrictionErrorKind;
}

/** One detected signal. */
export interface FrictionEvent {
  /** Session-local identifier, used to mark the signal as prompted. */
  id: string;
  kind: FrictionKind;
  /** The 1-based agent run (agent_start to agent_settled) it was recorded in. */
  turn: number;
  /** The tool whose call surfaced the signal. */
  tool: string;
  /** One deterministic sentence built from the detector's own words. */
  summary: string;
  evidence: FrictionEvidence;
  /** Epoch milliseconds. */
  at: number;
  /** True once a person has been asked about it, or it has been discarded. */
  prompted: boolean;
  /**
   * True when the agent answered this itself — it retried the tool that failed
   * and the retry succeeded — before the turn ended.
   *
   * A resolved signal stays in the buffer for a manual report and does not open
   * a dialog: interrupting a person to report a call the agent already fixed is
   * the prompt fatigue ADR 0010 warns about.
   */
  resolved?: boolean;
  /**
   * The `TraceEntry.index` values this signal points at, oldest first.
   *
   * Without these the card could only print the tail of the run, and a report
   * whose failure happened before the tail showed a signal and no evidence for
   * it. Optional because a spool written by an earlier version has none.
   */
  trace?: number[];
}

/** Everything a card says about the machine it came from. */
export interface FeedbackEnvironment {
  extensionVersion: string;
  piVersion: string;
  node: string;
  platform: string;
  arch: string;
}

/** Where a card's repository traffic goes. */
export const FEEDBACK_REPOSITORY = "Zhuocheng-Lang/pi-async-shell";
export const FEEDBACK_LABEL = "friction";
export const FEEDBACK_TITLE = "friction report";

/** Machine-readable signal labels; the long, human-readable names stay in the card. */
export const FRICTION_ISSUE_LABELS: Readonly<Record<FrictionKind, string>> = {
  "hard-failure": "friction/hard-failure",
  "bash-fallback": "friction/bash-fallback",
  polling: "friction/polling",
  "pty-blindness": "friction/pty-blindness",
};
