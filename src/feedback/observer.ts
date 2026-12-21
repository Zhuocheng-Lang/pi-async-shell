// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ShellStatus } from "../core/types.ts";
import {
  AWAIT_MODE_VALUES,
  BINDING_VALUES,
  ERROR_KIND_LABELS,
  EXIT_SOURCE_VALUES,
  isShellTool,
  LADDER_VALUES,
  READ_MODE_VALUES,
  SCOPE_VALUES,
  STATUS_VALUES,
  STREAM_VALUES,
  UNTIL_VALUES,
  type AwaitMode,
  type FrictionErrorKind,
  type FrictionEvent,
  type FrictionEvidence,
  type FrictionKind,
  type ReadMode,
  type TraceEntry,
  type TraceResult,
  type TraceShape,
} from "./types.ts";

export const POLL_THRESHOLD = 3;
export const PTY_BLIND_SENDS = 2;
export const FALLBACK_WINDOW_MS = 60_000;
export const TRACE_CAPACITY = 128;
export const FRICTION_CAPACITY = 16;
export const PINNED_CAPACITY = 32;
export const PENDING_ANCHOR_CAPACITY = 8;

const HANDLE_CAPACITY = 32;
const IN_FLIGHT_CAPACITY = 64;
const DEDUPE_CAPACITY = 256;
const MAX_NUMBER = 7 * 24 * 60 * 60 * 1000;

export class Ring<T> {
  private readonly slots: (T | undefined)[];
  private start = 0;
  private count = 0;
  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.slots = new Array<T | undefined>(this.capacity).fill(undefined);
  }

  push(value: T): void {
    const index = (this.start + this.count) % this.capacity;
    this.slots[index] = value;
    if (this.count < this.capacity) this.count += 1;
    else this.start = (this.start + 1) % this.capacity;
  }

  toArray(): T[] {
    const out: T[] = [];
    for (let offset = 0; offset < this.count; offset += 1) {
      const value = this.slots[(this.start + offset) % this.capacity];
      if (value !== undefined) out.push(value);
    }
    return out;
  }

  get size(): number {
    return this.count;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.start = 0;
    this.count = 0;
  }
}

export interface ToolCallObservation {
  tool: string;
  toolCallId: string;
  input: Record<string, unknown>;
}

export interface ToolResultObservation extends ToolCallObservation {
  isError: boolean;
  structuredContent?: unknown;
  errorText?: string;
}

interface InFlight {
  tool: string;
  at: number;
}

interface HandleState {
  polls: number;
  pollTurn: number;
  expiredWaits?: number;
  waitTurn?: number;
  readCount: number;
  statusCount: number;
  lastLogBytes: Partial<Record<"combined" | "stdout" | "stderr" | "ptyView", number>>;
  firstPollTrace?: number;
  lastSendTrace?: number;
  sends: number;
  digest?: string;
  unchanged: number;
  binding?: "pipe" | "pty";
}

interface FallbackMarker {
  at: number;
  turn: number;
  after: "failure" | "cancelled";
  tool: string;
  traceIndex: number;
  eventId?: string;
}

export interface FrictionObserverOptions {
  now?: () => number;
  capacity?: number;
}

export class FrictionObserver {
  private readonly now: () => number;
  private readonly events: Ring<TraceEntry>;
  private readonly frictions: FrictionEvent[] = [];
  private readonly handles = new Map<string, HandleState>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly recorded = new Set<string>();
  private fallback?: FallbackMarker;
  private readonly pendingFallbackAnchors = new Map<string, string>();
  private readonly pinned = new Map<number, TraceEntry>();
  private turnValue = 0;
  private sequence = 0;
  private traceSequence = 0;
  private usedShell = false;

  constructor(options: FrictionObserverOptions = {}) {
    this.now = options.now ?? Date.now;
    this.events = new Ring<TraceEntry>(options.capacity ?? TRACE_CAPACITY);
  }

  get turn(): number {
    return this.turnValue;
  }

  get usedShellTools(): boolean {
    return this.usedShell;
  }

  beginTurn(): number {
    this.turnValue += 1;
    return this.turnValue;
  }

  observeCall(call: ToolCallObservation): void {
    const at = this.now();
    this.remember(call.toolCallId, { tool: call.tool, at });
    if (call.tool === "bash") {
      this.consumeFallback(at, call.toolCallId);
      return;
    }
    if (!isShellTool(call.tool)) return;
    this.usedShell = true;
    if (call.tool === "shell_await" || call.tool === "shell_send" || call.tool === "shell_cancel") {
      for (const id of namedHandles(call.input)) this.resetPolls(id);
    }
  }

  observeResult(result: ToolResultObservation): void {
    const at = this.now();
    const started = this.inFlight.get(result.toolCallId);
    this.inFlight.delete(result.toolCallId);
    const durationMs = started ? Math.max(0, at - started.at) : 0;
    const data = asRecord(result.structuredContent);
    if (isShellTool(result.tool)) this.usedShell = true;
    const index = ++this.traceSequence;

    this.events.push({
      index,
      tool: result.tool,
      durationMs,
      shape: shapeOf(result.tool, result.input),
      result: resultOf(result.tool, result.isError, result.input, data),
    });

    this.anchorFallback(result.toolCallId, index);

    if (!isShellTool(result.tool)) return;

    if (result.isError) {
      const errorKind = classifyError(result.errorText);
      this.reopenFailure(result.tool, errorKind, index);
      this.recordFriction(
        "hard-failure",
        result.tool,
        result.tool,
        { errorKind },
        `${result.tool} returned ${ERROR_KIND_LABELS[errorKind]}`,
        [index],
      );
      this.fallback = {
        at,
        turn: this.turnValue,
        after: "failure",
        tool: result.tool,
        traceIndex: index,
        eventId: this.failureEventId(result.tool),
      };
      return;
    }

    this.clearRecovered(result.tool);

    switch (result.tool) {
      case "shell_start":
        this.learnBindings(data);
        break;
      case "shell_status":
        this.learnBindings(data);
        this.observePoll("shell_status", result.input, data, index);
        break;
      case "shell_read":
        this.observePoll("shell_read", result.input, data, index);
        break;
      case "shell_send":
        this.observeSend(result.input, data, index);
        break;
      case "shell_await":
        for (const id of namedHandles(result.input)) {
          const state = this.handleState(id);
          const previous = state.waitTurn === this.turnValue ? state.expiredWaits ?? 0 : 0;
          const live = Array.isArray(data?.stillRunning) && data.stillRunning.some((item) => asRecord(item)?.id === id);
          state.expiredWaits = live && data?.timedOutWaiting === true ? previous + 1 : 0;
          state.waitTurn = this.turnValue;
        }
        break;
      case "shell_cancel":
        this.observeCancel(result.input, data, at, index);
        break;
      default:
        break;
    }
  }

  takePending(): FrictionEvent[] {
    return this.frictions.filter((event) => !event.prompted);
  }

  markPrompted(ids: readonly string[]): void {
    const wanted = new Set(ids);
    for (const event of this.frictions) {
      if (wanted.has(event.id)) event.prompted = true;
    }
  }

  discardTurn(): void {
    for (const event of this.frictions) {
      if (event.turn === this.turnValue) event.prompted = true;
    }
    if (this.fallback?.turn === this.turnValue) this.fallback = undefined;
  }

  signals(): FrictionEvent[] {
    return this.frictions.slice();
  }

  trace(): TraceEntry[] {
    const live = this.events.toArray();
    if (this.pinned.size === 0) return live;
    const seen = new Set(live.map((row) => row.index));
    const merged = [...live];
    for (const [index, row] of this.pinned) if (!seen.has(index)) merged.push(row);
    return merged.sort((left, right) => left.index - right.index);
  }

  reset(): void {
    this.events.clear();
    this.frictions.length = 0;
    this.handles.clear();
    this.inFlight.clear();
    this.recorded.clear();
    this.pinned.clear();
    this.pendingFallbackAnchors.clear();
    this.fallback = undefined;
    this.turnValue = 0;
    this.sequence = 0;
    this.traceSequence = 0;
    this.usedShell = false;
  }

  private observePoll(
    tool: "shell_status" | "shell_read",
    input: Record<string, unknown>,
    data: Record<string, unknown> | undefined,
    index: number,
  ): void {
    const id = typeof input.id === "string" ? input.id : "";
    const key = id === "" ? "*" : id;
    if (tool === "shell_read" && isPaging(input)) {
      this.resetPolls(key);
      return;
    }
    const state = this.handleState(key);
    const live = tool === "shell_read" ? isLive(data?.status) : hasLiveHandle(data);
    if (!live) {
      this.resetPolls(key);
      return;
    }
    for (const [view, totalBytes] of observedLogProgress(tool, input, data)) {
      const previous = state.lastLogBytes[view];
      const grew = previous !== undefined && totalBytes > previous;
      state.lastLogBytes[view] = totalBytes;
      if (grew) {
        this.resetPolls(key);
        return;
      }
    }
    state.polls += 1;
    if (tool === "shell_read") state.readCount += 1;
    else state.statusCount += 1;
    if (state.polls === 1) state.firstPollTrace = index;
    if (state.polls < POLL_THRESHOLD || state.pollTurn === this.turnValue) return;
    state.pollTurn = this.turnValue;
    const count = state.polls;
    const evidence = { count, readCount: state.readCount, statusCount: state.statusCount };
    const first = state.firstPollTrace;
    this.resetPolls(key);
    this.recordFriction(
      "polling",
      tool,
      key,
      evidence,
      `${count} live inspections without an await, send or log growth may be polling`,
      first === undefined ? [index] : [first, index],
    );
  }

  private observeSend(
    input: Record<string, unknown>,
    data: Record<string, unknown> | undefined,
    index: number,
  ): void {
    const id = typeof input.id === "string" ? input.id : "";
    const screen = data?.screen;
    if (id === "" || typeof screen !== "string") return;
    const state = this.handleState(id);
    const digest = fnv1a(screen);
    state.sends += 1;
    state.lastSendTrace = index;
    state.binding = "pty";
    if (state.digest === digest) state.unchanged += 1;
    else state.unchanged = 0;
    state.digest = digest;
  }

  private observeCancel(
    input: Record<string, unknown>,
    data: Record<string, unknown> | undefined,
    at: number,
    index: number,
  ): void {
    let friction = Array.isArray(data?.results) && data.results.some((item) => {
      const result = asRecord(item);
      return result?.verifiedGone === false || (Array.isArray(result?.leaked) && result.leaked.length > 0);
    });
    for (const id of namedHandles(input)) {
      const state = this.handles.get(id);
      if (!state) continue;
      if (state.pollTurn === this.turnValue || (state.waitTurn === this.turnValue && (state.expiredWaits ?? 0) >= 2)) {
        friction = true;
      }
      state.expiredWaits = 0;
      state.pollTurn = -1;
      if (state.sends >= PTY_BLIND_SENDS && state.unchanged >= PTY_BLIND_SENDS - 1) {
        friction = true;
        const count = state.unchanged + 1;
        const last = state.lastSendTrace;
        this.recordFriction(
          "pty-blindness",
          "shell_cancel",
          id,
          { count, screenChanged: false },
          `${count} shell_send calls left the ptyView unchanged, then shell_cancel`,
          last === undefined ? [index] : [last, index],
        );
      }
      state.sends = 0;
      state.unchanged = 0;
      state.digest = undefined;
      state.polls = 0;
      state.firstPollTrace = undefined;
      state.lastSendTrace = undefined;
    }
    if (!friction) return;
    this.fallback = {
      at,
      turn: this.turnValue,
      after: "cancelled",
      tool: "shell_cancel",
      traceIndex: index,
    };
  }

  private consumeFallback(at: number, callId: string): void {
    const marker = this.fallback;
    if (!marker) return;
    if (marker.turn !== this.turnValue) {
      this.fallback = undefined;
      return;
    }
    this.fallback = undefined;
    const gapMs = at - marker.at;
    if (gapMs < 0 || gapMs > FALLBACK_WINDOW_MS) return;
    const eventId = this.recordFriction(
      "bash-fallback",
      "bash",
      marker.tool,
      { after: marker.after, gapMs },
      `${marker.tool}${marker.after === "failure" ? " failed" : " was cancelled"}, then bash ran instead`,
      [marker.traceIndex],
    );
    if (eventId === undefined) return;
    this.pendingFallbackAnchors.set(callId, eventId);
    while (this.pendingFallbackAnchors.size > PENDING_ANCHOR_CAPACITY) {
      const oldest = this.pendingFallbackAnchors.keys().next().value;
      if (oldest === undefined) break;
      this.pendingFallbackAnchors.delete(oldest);
    }
  }

  private anchorFallback(callId: string, index: number): void {
    const eventId = this.pendingFallbackAnchors.get(callId);
    if (eventId === undefined) return;
    this.pendingFallbackAnchors.delete(callId);
    const event = this.frictions.find((candidate) => candidate.id === eventId);
    if (!event) return;
    event.trace = [...new Set([...(event.trace ?? []), index])].sort((left, right) => left - right);
    this.pinRows([index]);
  }

  private clearRecovered(tool: string): void {
    const event = this.frictions.find(
      (candidate) =>
        candidate.kind === "hard-failure" &&
        candidate.tool === tool &&
        candidate.turn === this.turnValue &&
        candidate.resolved !== true,
    );
    if (event) event.resolved = true;
    const marker = this.fallback;
    if (!marker) return;
    if (marker.after !== "failure") return;
    if (marker.turn !== this.turnValue) return;
    if (marker.tool !== tool) return;
    this.fallback = undefined;
  }

  private failureEventId(tool: string): string | undefined {
    return this.frictions.find(
      (event) =>
        event.kind === "hard-failure" && event.tool === tool && event.turn === this.turnValue,
    )?.id;
  }

  private reopenFailure(tool: string, errorKind: FrictionErrorKind, index: number): void {
    const event = this.frictions.find(
      (candidate) =>
        candidate.kind === "hard-failure" &&
        candidate.tool === tool &&
        candidate.turn === this.turnValue,
    );
    if (!event) return;
    event.resolved = false;
    event.evidence = { ...event.evidence, errorKind };
    event.summary = `${tool} returned ${ERROR_KIND_LABELS[errorKind]}`;
    event.trace = [...new Set([...(event.trace ?? []), index])].sort((left, right) => left - right);
    this.pinRows([index]);
  }

  private pinRows(indices: readonly number[]): void {
    if (indices.length === 0) return;
    const rows = new Map<number, TraceEntry>();
    for (const row of this.events.toArray()) rows.set(row.index, row);
    for (const index of indices) {
      const row = rows.get(index) ?? this.pinned.get(index);
      if (row) this.pinned.set(index, row);
    }
    while (this.pinned.size > PINNED_CAPACITY) {
      const oldest = this.pinned.keys().next().value;
      if (oldest === undefined) break;
      this.pinned.delete(oldest);
    }
  }

  private recordFriction(
    kind: FrictionKind,
    tool: string,
    subject: string,
    evidence: FrictionEvidence,
    summary: string,
    anchors: readonly number[],
  ): string | undefined {
    const key = `${kind}:${subject}:${this.turnValue}`;
    if (this.recorded.has(key)) return undefined;
    this.recorded.add(key);
    if (this.recorded.size > DEDUPE_CAPACITY) this.recorded.clear();
    const id = `f${++this.sequence}`;
    const trace = [...new Set(anchors)].filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
    this.pinRows(trace);
    this.frictions.push({
      id,
      kind,
      turn: this.turnValue,
      tool,
      summary,
      evidence,
      at: this.now(),
      prompted: false,
      trace,
    });
    if (this.frictions.length > FRICTION_CAPACITY) this.frictions.shift();
    return id;
  }

  private learnBindings(data: Record<string, unknown> | undefined): void {
    if (!data) return;
    const candidates: Record<string, unknown>[] = [data];
    for (const key of ["handles", "outcomes", "stillRunning"]) {
      const list = data[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const record = asRecord(item);
        if (record) candidates.push(record);
      }
    }
    for (const candidate of candidates) {
      const id = typeof candidate.id === "string" ? candidate.id : "";
      if (id === "") continue;
      if (candidate.binding !== "pipe" && candidate.binding !== "pty") continue;
      this.handleState(id).binding = candidate.binding;
    }
  }

  private resetPolls(id: string): void {
    const state = this.handles.get(id);
    if (!state) return;
    state.polls = 0;
    state.readCount = 0;
    state.statusCount = 0;
    state.lastLogBytes = {};
    state.firstPollTrace = undefined;
  }

  private handleState(id: string): HandleState {
    const existing = this.handles.get(id);
    if (existing) return existing;
    const state: HandleState = {
      polls: 0,
      readCount: 0,
      statusCount: 0,
      pollTurn: -1,
      lastLogBytes: {},
      sends: 0,
      unchanged: 0,
    };
    if (this.handles.size >= HANDLE_CAPACITY) {
      const oldest = this.handles.keys().next();
      if (!oldest.done) this.handles.delete(oldest.value);
    }
    this.handles.set(id, state);
    return state;
  }

  private remember(toolCallId: string, entry: InFlight): void {
    if (this.inFlight.size >= IN_FLIGHT_CAPACITY) {
      const oldest = this.inFlight.keys().next();
      if (!oldest.done) this.inFlight.delete(oldest.value);
    }
    this.inFlight.set(toolCallId, entry);
  }
}

function shapeOf(tool: string, input: Record<string, unknown>): TraceShape {
  const shape: TraceShape = {};
  const binding = enumOf<"pipe" | "pty">(input.binding, BINDING_VALUES);
  if (binding) shape.binding = binding;
  const scope = enumOf<"session" | "workspace">(input.scope, SCOPE_VALUES);
  if (scope) shape.scope = scope;

  if (tool === "shell_await") {
    const mode = enumOf<AwaitMode>(input.mode, AWAIT_MODE_VALUES);
    if (mode) shape.mode = mode;
    const until = asRecord(input.until);
    const kind = enumOf<"exit" | "ready" | "output">(until?.kind, UNTIL_VALUES);
    if (kind) shape.until = kind;
    if (kind === "output" && typeof until?.pattern === "string") shape.hasRegex = true;
    const stream = enumOf<"combined" | "stdout" | "stderr" | "ptyView">(until?.stream, STREAM_VALUES);
    if (stream) shape.stream = stream;
    const waitMs = numberOf(input.waitMs, 600_000);
    if (waitMs !== undefined) shape.waitMs = waitMs;
  }

  if (tool === "shell_read") {
    const mode = enumOf<ReadMode>(input.mode, READ_MODE_VALUES);
    if (mode) shape.mode = mode;
    const stream = enumOf<"combined" | "stdout" | "stderr" | "ptyView">(input.stream, STREAM_VALUES);
    if (stream) shape.stream = stream;
    if (mode === "grep" && typeof input.pattern === "string") shape.hasRegex = true;
  }

  if (tool === "shell_start") {
    const timeoutSeconds = numberOf(input.timeoutSeconds, 86_400);
    if (timeoutSeconds !== undefined) shape.timeoutSeconds = timeoutSeconds;
    const inlineSettleMs = numberOf(input.inlineSettleMs, 10_000);
    if (inlineSettleMs !== undefined) shape.inlineSettleMs = inlineSettleMs;
  }

  if (tool === "shell_send") {
    const settleMs = numberOf(input.settleMs, 10_000);
    if (settleMs !== undefined) shape.settleMs = settleMs;
  }

  if (tool === "shell_cancel") {
    const ladder = enumOf<"graceful" | "force">(input.ladder, LADDER_VALUES);
    if (ladder) shape.ladder = ladder;
    const graceMs = numberOf(input.graceMs, 30_000);
    if (graceMs !== undefined) shape.graceMs = graceMs;
  }

  const ids = namedHandles(input).length;
  if (ids > 0) shape.ids = Math.min(ids, 16);
  return shape;
}

function resultOf(
  tool: string,
  isError: boolean,
  input: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
): TraceResult {
  if (isError) return { isError: true };
  const result: TraceResult = {};
  const status = enumOf<ShellStatus>(data?.status, STATUS_VALUES);
  if (status) result.status = status;
  const exitSource = enumOf<"pipefail" | "last-command">(data?.exitSource, EXIT_SOURCE_VALUES);
  if (exitSource) result.exitSource = exitSource;
  if (data?.truncated === true) result.truncated = true;
  if (tool === "shell_cancel" && Array.isArray(data?.results)) {
    const results = data.results.slice(0, 16).map(asRecord);
    result.cancelledCount = results.filter((item) => item?.status === "cancelled").length;
    result.verifiedGoneCount = results.filter((item) => item?.verifiedGone === true).length;
    result.leakedCount = results.reduce((sum, item) => sum + (countOf(item?.leaked) ?? 0), 0);
  }
  if (tool === "shell_await") {
    if (asRecord(data?.matched)) result.patternMatched = true;
    if (typeof data?.settled === "boolean") result.settled = data.settled;
    if (data?.timedOutWaiting === true) result.timedOutWaiting = true;
    const waited = numberOf(data?.waitMs, MAX_NUMBER);
    if (waited !== undefined) {
      result.waitedMs = waited;
      const requested = numberOf(input.waitMs, MAX_NUMBER);
      if (requested !== undefined && requested > waited) result.waitClamped = true;
    }
    const outcomes = countOf(data?.outcomes);
    if (outcomes !== undefined) result.outcomeCount = outcomes;
    const stillRunning = countOf(data?.stillRunning);
    if (stillRunning !== undefined) result.stillRunningCount = stillRunning;
  }
  return result;
}

function countOf(value: unknown): number | undefined {
  return Array.isArray(value) ? Math.min(value.length, 16) : undefined;
}

export function classifyError(errorText: string | undefined): FrictionErrorKind {
  if (typeof errorText !== "string") return "internal";
  const text = errorText.trim();
  if (text === "") return "internal";
  for (const line of text.split("\n")) {
    const kind = classifyLine(line.trim());
    if (kind !== "internal") return kind;
  }
  return "internal";
}

function classifyLine(text: string): FrictionErrorKind {
  if (text === "") return "internal";
  if (/^unknown handle:/i.test(text)) return "unknown-handle";
  if (/is not owned by this pi process/i.test(text)) return "not-owned";
  if (/no active session registry/i.test(text)) return "no-registry";
  if (/writer lock|read-only/i.test(text)) return "read-only";
  if (/aborted/i.test(text)) return "aborted";
  if (/characters; the limit is|repeats a group that already repeats|^invalid /i.test(text)) {
    return "invalid-pattern";
  }
  if (
    /requires a command|scope must be|requires a pattern|refuses on pipe|has settled|cannot promote|does not know the key/i.test(
      text,
    )
  ) {
    return "invalid-input";
  }
  return "internal";
}

function enumOf<T extends string>(value: unknown, allowed: readonly string[]): T | undefined {
  return typeof value === "string" && allowed.includes(value) ? (value as T) : undefined;
}

function numberOf(value: unknown, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.round(value), max, MAX_NUMBER);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function namedHandles(input: Record<string, unknown>): string[] {
  const raw = input.ids;
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  return typeof input.id === "string" ? [input.id] : [];
}

function isLive(value: unknown): boolean {
  return value === "starting" || value === "running";
}

const LOG_VIEWS = ["combined", "stdout", "stderr", "ptyView"] as const;
type LogView = (typeof LOG_VIEWS)[number];

function logViewOf(value: unknown, fallback: LogView): LogView {
  return typeof value === "string" && (LOG_VIEWS as readonly string[]).includes(value)
    ? (value as LogView)
    : fallback;
}

function observedLogProgress(
  tool: "shell_status" | "shell_read",
  input: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
): Array<[LogView, number]> {
  if (!data) return [];
  if (tool === "shell_status") {
    const handles = Array.isArray(data.handles)
      ? data.handles.map(asRecord).filter((handle): handle is Record<string, unknown> => handle !== undefined)
      : [];
    const id = typeof input.id === "string" ? input.id : undefined;
    const selected = id === undefined ? handles : handles.filter((handle) => handle.id === id);
    if (id !== undefined && selected.length === 0) return [];
    const sums: Partial<Record<"combined" | "stdout" | "stderr", number>> = {};
    for (const handle of selected) {
      const bytes = asRecord(handle.bytes);
      if (!bytes) continue;
      for (const view of ["combined", "stdout", "stderr"] as const) {
        const value = numberOf(bytes[view], MAX_NUMBER);
        if (value === undefined) continue;
        sums[view] = (sums[view] ?? 0) + value;
      }
    }
    const progress: Array<[LogView, number]> = [];
    for (const view of ["combined", "stdout", "stderr"] as const) {
      const value = sums[view];
      if (value !== undefined) progress.push([view, Math.min(value, MAX_NUMBER)]);
    }
    return progress;
  }
  const stream = logViewOf(data.stream, logViewOf(input.stream, "combined"));
  const explicit = numberOf(data.totalBytes, MAX_NUMBER);
  if (explicit !== undefined) return [[stream, explicit]];
  const range = asRecord(data.range);
  if (stream === "ptyView") {
    const total = numberOf(range?.endByte, MAX_NUMBER);
    return total === undefined ? [] : [[stream, total]];
  }
  if (input.mode !== undefined && input.mode !== "tail") return [];
  if (input.cursor !== undefined || input.lineOffset !== undefined || input.byteOffset !== undefined) return [];
  const total = numberOf(range?.endByte, MAX_NUMBER);
  return total === undefined ? [] : [[stream, total]];
}

function isPaging(input: Record<string, unknown>): boolean {
  return (
    input.mode === "offset" ||
    typeof input.lineOffset === "number" ||
    typeof input.byteOffset === "number"
  );
}

function hasLiveHandle(data: Record<string, unknown> | undefined): boolean {
  if (!data || !Array.isArray(data.handles)) return false;
  return data.handles.some((handle) => isLive(asRecord(handle)?.status));
}

export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
