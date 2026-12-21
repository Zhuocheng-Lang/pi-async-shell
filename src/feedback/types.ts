// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ShellStatus } from "../core/types.ts";

export type FrictionKind = "hard-failure" | "bash-fallback" | "polling" | "pty-blindness";

export const FRICTION_KINDS: readonly FrictionKind[] = [
  "hard-failure",
  "bash-fallback",
  "polling",
  "pty-blindness",
];

export const FRICTION_LABELS: Readonly<Record<FrictionKind, string>> = {
  "hard-failure": "tool hard failure",
  "bash-fallback": "bash after a shell failure or cancel",
  polling: "possible polling pattern",
  "pty-blindness": "PTY interaction blindness",
};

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

export const TRACE_TOOL_NAMES: readonly string[] = [...SHELL_TOOL_NAMES, "bash"];

export type AwaitMode = "all" | "any";

export type ReadMode = "tail" | "head" | "offset" | "grep" | "all";

export interface TraceShape {
  binding?: "pipe" | "pty";
  scope?: "session" | "workspace";
  ladder?: "graceful" | "force";
  mode?: AwaitMode | ReadMode;
  stream?: "combined" | "stdout" | "stderr" | "ptyView";
  until?: "exit" | "ready" | "output";
  waitMs?: number;
  timeoutSeconds?: number;
  inlineSettleMs?: number;
  settleMs?: number;
  graceMs?: number;
  ids?: number;
  hasRegex?: boolean;
}

export interface TraceResult {
  status?: ShellStatus;
  exitSource?: "pipefail" | "last-command";
  truncated?: boolean;
  isError?: boolean;
  settled?: boolean;
  timedOutWaiting?: boolean;
  waitedMs?: number;
  patternMatched?: boolean;
  cancelledCount?: number;
  verifiedGoneCount?: number;
  leakedCount?: number;
  waitClamped?: boolean;
  outcomeCount?: number;
  stillRunningCount?: number;
}

export const BINDING_VALUES: readonly string[] = ["pipe", "pty"];
export const SCOPE_VALUES: readonly string[] = ["session", "workspace"];
export const LADDER_VALUES: readonly string[] = ["graceful", "force"];
export const AWAIT_MODE_VALUES: readonly string[] = ["all", "any"];
export const READ_MODE_VALUES: readonly string[] = ["tail", "head", "offset", "grep", "all"];
export const STREAM_VALUES: readonly string[] = ["combined", "stdout", "stderr", "ptyView"];
export const UNTIL_VALUES: readonly string[] = ["exit", "ready", "output"];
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

export const SHAPE_ENUM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  binding: BINDING_VALUES,
  scope: SCOPE_VALUES,
  ladder: LADDER_VALUES,
  mode: [...AWAIT_MODE_VALUES, ...READ_MODE_VALUES],
  stream: STREAM_VALUES,
  until: UNTIL_VALUES,
};

export interface TraceEntry {
  index: number;
  tool: string;
  durationMs: number;
  shape: TraceShape;
  result: TraceResult;
}

export interface FrictionEvidence {
  count?: number;
  readCount?: number;
  statusCount?: number;
  after?: "failure" | "cancelled";
  gapMs?: number;
  screenChanged?: boolean;
  errorKind?: FrictionErrorKind;
}

export interface FrictionEvent {
  id: string;
  kind: FrictionKind;
  turn: number;
  tool: string;
  summary: string;
  evidence: FrictionEvidence;
  at: number;
  prompted: boolean;
  resolved?: boolean;
  trace?: number[];
}

export interface FeedbackEnvironment {
  extensionVersion: string;
  piVersion: string;
  node: string;
  platform: string;
  arch: string;
}

export const FEEDBACK_REPOSITORY = "Zhuocheng-Lang/pi-async-shell";
export const FEEDBACK_LABEL = "friction";
export const FEEDBACK_TITLE = "friction report";

export const FRICTION_ISSUE_LABELS: Readonly<Record<FrictionKind, string>> = {
  "hard-failure": "friction/hard-failure",
  "bash-fallback": "friction/bash-fallback",
  polling: "friction/polling",
  "pty-blindness": "friction/pty-blindness",
};
