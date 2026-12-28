// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export type Scope = "session" | "workspace";
export type Binding = "pipe" | "pty";

export type Delivery = "steer" | "settle";

export interface PtySize {
  cols: number;
  rows: number;
}

export const PTY_SIZE = {
  minCols: 20,
  maxCols: 500,
  minRows: 4,
  maxRows: 200,
  defaultCols: 80,
  defaultRows: 24,
} as const;

export function clampPtySize(size: { cols?: number; rows?: number }): PtySize {
  return {
    cols: clampDimension(size.cols, PTY_SIZE.minCols, PTY_SIZE.maxCols, PTY_SIZE.defaultCols),
    rows: clampDimension(size.rows, PTY_SIZE.minRows, PTY_SIZE.maxRows, PTY_SIZE.defaultRows),
  };
}

function clampDimension(value: number | undefined, min: number, max: number, fallback: number): number {
  if (!value || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export type TerminalShellStatus = "completed" | "failed" | "cancelled" | "timed-out" | "lost";
export type ShellStatus = "starting" | "running" | TerminalShellStatus;

export const TERMINAL_STATUSES: readonly ShellStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "timed-out",
  "lost",
];

export function isTerminal(status: ShellStatus): status is TerminalShellStatus {
  return TERMINAL_STATUSES.includes(status);
}

export interface ReadinessSpec {
  pattern: string;
  stream?: "combined" | "stdout" | "stderr" | "ptyView";
}

export type WaitCondition =
  | { kind: "exit" }
  | { kind: "ready" }
  | {
      kind: "output";
      pattern: string;
      stream?: "combined" | "stdout" | "stderr" | "ptyView";

      from?: string;

      since?: number | "now";
    };

export interface ShellStartParams {
  command: string;
  name?: string;
  cwd?: string;
  env?: Record<string, string>;
  scope?: Scope;
  binding?: Binding;

  timeoutSeconds?: number;
  notifyOnCompletion?: boolean;
  triggerOnCompletion?: boolean;

  delivery?: Delivery;

  request?: string;

  ready?: ReadinessSpec;
}

export interface ShellAwaitParams {
  ids: string | string[];
  mode?: "all" | "any";
  until?: WaitCondition;
  waitMs?: number;
  includeOutputPreview?: boolean;
}

export interface ShellReadParams {
  id: string;
  stream?: "combined" | "stdout" | "stderr" | "ptyView";

  mode?: "tail" | "head" | "offset" | "grep" | "all";
  lines?: number;
  maxBytes?: number;
  lineOffset?: number;
  byteOffset?: number;
  pattern?: string;
  context?: number;
  stripAnsi?: boolean;

  cursor?: string;

  consumer?: string;
}

export interface ShellPromoteParams {
  id: string;

  to?: Scope;
  adopterNotification?: boolean;
}

export interface ShellCancelParams {
  ids: string | string[];
  ladder?: "graceful" | "force";
  graceMs?: number;
}

export interface ShellSendParams {
  id: string;
  text?: string;
  keys?: string[];
  settleMs?: number;

  request?: string;
}

export interface ShellStatusParams {
  id?: string;
}

export interface LogPaths {
  dir: string;
  stdout: string;
  stderr: string;
  combined: string;
  ptyView?: string;
}

export interface ByteCounts {
  stdout: number;
  stderr: number;
  combined: number;
  capReached: boolean;
}

export interface ProcessIdentity {
  bootId: string;
  pid: number;
  start: number;
}

export interface ProcStat {
  pid: number;
  state: string;
  ppid: number;
  pgid?: number;
  start: number;
}

export interface ProcIdentity extends ProcessIdentity {
  pgid?: number;
}

export interface ProcEntry {
  pid: number;
  ppid: number;
  pgid?: number;
  start: number;
  state: string;
}

export interface ProcessGroupRef {
  pgid: number;

  since: number;
}

export interface ShellHandle {
  id: string;
  name: string;
  command: string;
  cwd: string;
  scope: Scope;
  binding: Binding;
  status: ShellStatus;
  pid?: number;
  pgid?: number;
  startedAt: number;
  readyAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;

  exitSource?: "pipefail" | "last-command";
  log: LogPaths;
  bytes: ByteCounts;
  error?: string;
  consumedByAwait?: boolean;
  notifyOnCompletion?: boolean;
  triggerOnCompletion?: boolean;
  delivery?: Delivery;
  timeoutSeconds?: number;
  ready?: ReadinessSpec;
}

export interface ShellAwaitResult {
  condition: WaitCondition["kind"];
  settled: boolean;
  timedOutWaiting: boolean;
  matched?: { id: string; line: string; byteOffset: number };
  outcomes: ShellHandle[];
  stillRunning: ShellHandle[];

  note?: string;
}

export interface ShellStartResult extends ShellHandle {
  settledInline?: boolean;

  note?: string;
}

export interface ShellReadRange {
  startLine?: number;
  endLine?: number;
  startByte?: number;
  endByte?: number;
  nextLine?: number;
  nextByte?: number;
}

export interface ShellReadResult {
  id: string;
  status: ShellStatus;
  stream: "combined" | "stdout" | "stderr" | "ptyView";
  text: string;
  truncated: boolean;
  range: ShellReadRange;

  nextCursor?: string;
  logIncomplete?: boolean;
  logError?: string;
  note?: string;
}

export interface ShellCancelResult {
  id: string;
  status: ShellStatus;
  verifiedGone: boolean;
  leaked?: number[];
  note?: string;
}

export interface ShellSendResult {
  id: string;
  wrote: boolean;
  screen?: string;
}

export interface ShellStatusResult {
  handles: ShellHandle[];
  running: number;
  ready: number;
  workspaceOwner: boolean;
  logIncomplete?: boolean;
  logError?: string;
}

export interface ShellMeta extends ShellHandle {
  version: 1;
  identity?: ProcessIdentity;
  durable: boolean;
  request?: string;
  adoptAttempts: number;
  createdAt: number;
  updatedAt: number;
}

export interface CompletionRecord {
  id: string;
  name: string;
  status: ShellStatus;
  exitCode?: number | null;
  signal?: string | null;
  exitSource?: "pipefail" | "last-command";
  scope: Scope;
  binding: Binding;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  log: LogPaths;
  bytes: ByteCounts;
  error?: string;
  triggerOnCompletion?: boolean;
  delivery?: Delivery;
}
