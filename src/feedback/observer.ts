// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The deterministic friction observer.
 *
 * This module is the answer to "who notices that the agent worked around the
 * tool?". It watches `tool_call` and `tool_result` transitions, keeps a bounded
 * in-memory record of them, and classifies four contract-friction patterns. It
 * holds metadata only: the input is read for a handful of allowlisted keys and
 * then dropped, so no command, path, environment value, keystroke or output can
 * outlive the call that carried it.
 *
 * Nothing here talks to Pi and nothing here prompts. The observer is a state
 * machine over observations, which is what makes every rule below a unit test
 * instead of a session.
 *
 * Rules, with the non-friction case each one excludes:
 *
 * | Signal | Fires when | Does not fire when |
 * |---|---|---|
 * | hard failure | a `shell_*` result is an error | a user command exits non-zero: that is a normal outcome |
 * | bash fallback | a synchronous `bash` call follows a `shell_*` failure or corroborated cancel within the window, in the same turn, with no successful retry of the failed tool in between | `bash` runs on its own, the marker came from an earlier turn, or the agent recovered with the same tool |
 * | possible polling | the same handle is inspected live `POLL_THRESHOLD` times with no await, send or log growth in between | one deliberate inspection, a growing log, a finished log, or an offset page |
 * | PTY blindness | repeated sends left the rendered screen unchanged, and the work ended in `shell_cancel` | an interactive session whose screen advances |
 */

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

/** Live inspections of one handle, with no `shell_await` or `shell_send` between. */
export const POLL_THRESHOLD = 3;
/** Sends that left the `ptyView` unchanged, and a `shell_cancel` to close the story. */
export const PTY_BLIND_SENDS = 2;
/** How long after a `shell_*` failure or cancel a `bash` call still reads as a fallback. */
export const FALLBACK_WINDOW_MS = 60_000;
/** Trace rows kept in memory. Older rows are overwritten, never written to disk. */
export const TRACE_CAPACITY = 128;
/** Unprompted signals kept in memory. */
export const FRICTION_CAPACITY = 16;
/** Rows kept for the signals that name them, after the ring drops them. */
export const PINNED_CAPACITY = 32;
/** `bash` calls that may be waiting on a result at once. */
export const PENDING_ANCHOR_CAPACITY = 8;

const HANDLE_CAPACITY = 32;
const IN_FLIGHT_CAPACITY = 64;
const DEDUPE_CAPACITY = 256;
const MAX_NUMBER = 7 * 24 * 60 * 60 * 1000;

/**
 * A bounded first-in first-out buffer.
 *
 * The trace is a rolling window, not a session log: once it is full a new row
 * overwrites the oldest one, so an agent that runs for hours costs the same
 * memory as one that runs for a minute.
 */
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

/** What the `tool_call` hook hands the observer. `input` is read, never retained. */
export interface ToolCallObservation {
  tool: string;
  toolCallId: string;
  input: Record<string, unknown>;
}

/** What the `tool_result` hook hands the observer. */
export interface ToolResultObservation extends ToolCallObservation {
  isError: boolean;
  structuredContent?: unknown;
  /**
   * The first text block of a failed result, read only to classify the failure.
   *
   * `classifyError` reduces it to a closed-set kind before this call returns,
   * so the message never reaches a trace row, a spool file or a card.
   */
  errorText?: string;
}

interface InFlight {
  tool: string;
  at: number;
}

interface HandleState {
  /** Consecutive live inspections, reset by an await, a send, a cancel or a terminal result. */
  polls: number;
  /** The turn a polling signal was last recorded for, so one poll episode makes one signal. */
  pollTurn: number;
  expiredWaits?: number;
  waitTurn?: number;
  /** Counts in the current inspection streak, reported without inferring intent. */
  readCount: number;
  statusCount: number;
  /** Last reliable live log size per view, used only as a progress signal; no log text is retained. */
  lastLogBytes: Partial<Record<"combined" | "stdout" | "stderr" | "ptyView", number>>;
  /** The trace row the current inspection streak started at, for the card's window. */
  firstPollTrace?: number;
  /** The trace row of the latest send, so a blindness signal can name its last keystroke. */
  lastSendTrace?: number;
  /** `shell_send` calls that returned a screen. */
  sends: number;
  /** The last screen's digest. Never the screen. */
  digest?: string;
  /** Consecutive sends whose digest did not change. */
  unchanged: number;
  binding?: "pipe" | "pty";
}

interface FallbackMarker {
  at: number;
  turn: number;
  after: "failure" | "cancelled";
  tool: string;
  /** The trace row of the failure or cancel that opened the window. */
  traceIndex: number;
  /** The signal this marker came from, so a recovery can mark it resolved. */
  eventId?: string;
}

export interface FrictionObserverOptions {
  /** Injected for tests; the default is `Date.now`. */
  now?: () => number;
  capacity?: number;
  /** The prompts a summary may use. Kept out of the detectors so wording stays in one place. */
}

export class FrictionObserver {
  private readonly now: () => number;
  private readonly events: Ring<TraceEntry>;
  private readonly frictions: FrictionEvent[] = [];
  private readonly handles = new Map<string, HandleState>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly recorded = new Set<string>();
  private fallback?: FallbackMarker;
  /** Each `bash` call a fallback signal waits on, so its own row can be named. */
  private readonly pendingFallbackAnchors = new Map<string, string>();
  /** Rows a signal named, kept after the ring drops them, so its card can print them. */
  private readonly pinned = new Map<number, TraceEntry>();
  private turnValue = 0;
  private sequence = 0;
  private traceSequence = 0;
  private usedShell = false;

  constructor(options: FrictionObserverOptions = {}) {
    this.now = options.now ?? Date.now;
    this.events = new Ring<TraceEntry>(options.capacity ?? TRACE_CAPACITY);
  }

  /** One agent run: `agent_start` to `agent_settled`. */
  get turn(): number {
    return this.turnValue;
  }

  /** True once any `shell_*` tool has been called in this session. */
  get usedShellTools(): boolean {
    return this.usedShell;
  }

  beginTurn(): number {
    this.turnValue += 1;
    return this.turnValue;
  }

  /**
   * Count a call before it runs.
   *
   * The call is where a decision is visible: a `bash` invocation is a fallback
   * whatever its command does next, and an await or a send resets the polling
   * count even if the call is later aborted.
   */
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

  /** Count a result, record its structural trace row, and run the detectors. */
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

    // This is the row a fallback answers. `bash` is not a shell tool, so the
    // resolution runs before the return below, and a result that lands between
    // the call and this one cannot lend the signal the wrong row.
    this.anchorFallback(result.toolCallId, index);

    if (!isShellTool(result.tool)) return;

    if (result.isError) {
      // A thrown tool or a schema refusal is the extension failing. A command
      // that exits 1 arrives here as a successful result with status "failed".
      // A repeated failure reopens the signal this turn already recorded, so a
      // recovery that answered only the first call cannot leave it resolved.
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

    // A successful call to the tool that failed is a recovery, not a fallback.
    // The agent corrected its own call; keeping the marker would report the
    // next unrelated bash call as a workaround for a failure already fixed.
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

  /** Signals a person has not been asked about yet. */
  takePending(): FrictionEvent[] {
    return this.frictions.filter((event) => !event.prompted);
  }

  /** Mark signals as asked about, or as discarded by the person. */
  markPrompted(ids: readonly string[]): void {
    const wanted = new Set(ids);
    for (const event of this.frictions) {
      if (wanted.has(event.id)) event.prompted = true;
    }
  }

  /**
   * Drop this turn's unprompted signals.
   *
   * An aborted run is not tool friction: the person pressed Escape, and the
   * error results that follow describe the interruption rather than the tool.
   */
  discardTurn(): void {
    for (const event of this.frictions) {
      if (event.turn === this.turnValue) event.prompted = true;
    }
    if (this.fallback?.turn === this.turnValue) this.fallback = undefined;
  }

  /** Every signal still in the buffer, for `/async-shell-feedback` status. */
  signals(): FrictionEvent[] {
    return this.frictions.slice();
  }

  /** The structural trace, oldest first, including rows a signal still names. */
  trace(): TraceEntry[] {
    const live = this.events.toArray();
    if (this.pinned.size === 0) return live;
    const seen = new Set(live.map((row) => row.index));
    const merged = [...live];
    for (const [index, row] of this.pinned) if (!seen.has(index)) merged.push(row);
    return merged.sort((left, right) => left.index - right.index);
  }

  /** A new session starts from nothing. In-memory state never outlives it. */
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

  // ------------------------------------------------------------------ detection

  /**
   * Count an inspection only while the handle it names is still live.
   *
   * A page through a finished log is three reads of one handle and not a poll,
   * so a terminal status resets the count instead of advancing it.
   */
  private observePoll(
    tool: "shell_status" | "shell_read",
    input: Record<string, unknown>,
    data: Record<string, unknown> | undefined,
    index: number,
  ): void {
    const id = typeof input.id === "string" ? input.id : "";
    const key = id === "" ? "*" : id;
    if (tool === "shell_read" && isPaging(input)) {
      // An offset read addresses a different slice of the log, so it resets the
      // streak the way an await does. Asking "is it done yet?" reads the same
      // view again; paging through 200 000 lines does not.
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
    // The episode is reported once and the count starts over, so a deliberate
    // inspection in the next turn is not a continuation of this one.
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

  /** Digest the screen; the text itself is never stored. */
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
    // Only a pty returns a rendered screen, so this is also how the binding is learned.
    state.binding = "pty";
    if (state.digest === digest) state.unchanged += 1;
    else state.unchanged = 0;
    state.digest = digest;
  }

  /**
   * A cancel closes the PTY story: repeated sends that never changed the screen
   * are the agent typing into a terminal that stopped answering.
   */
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
        // Only the latest unchanged run is evidence. Earlier sends may have
        // advanced the screen, and a cancelled episode must not seed the next.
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
    // Routine cleanup followed by unrelated bash is not evidence of a retry.
    if (!friction) return;
    this.fallback = {
      at,
      turn: this.turnValue,
      after: "cancelled",
      tool: "shell_cancel",
      traceIndex: index,
    };
  }

  /** Consume the marker a `bash` call may be answering. */
  private consumeFallback(at: number, callId: string): void {
    const marker = this.fallback;
    if (!marker) return;
    // A marker belongs to the run that produced it. The next turn's bash call
    // answers a new decision, and the old failure is not evidence for it.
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
      // The bash row is pushed by its own result, which has not arrived yet, so
      // only the marker's row is known here. `anchorFallback` adds the other.
      [marker.traceIndex],
    );
    if (eventId === undefined) return;
    this.pendingFallbackAnchors.set(callId, eventId);
    // A call whose result never arrives must not grow this map for a whole session.
    while (this.pendingFallbackAnchors.size > PENDING_ANCHOR_CAPACITY) {
      const oldest = this.pendingFallbackAnchors.keys().next().value;
      if (oldest === undefined) break;
      this.pendingFallbackAnchors.delete(oldest);
    }
  }

  /**
   * Add the `bash` row to the signal its call opened.
   *
   * The caller's row is only known when its result arrives, and another result
   * may arrive first. Naming the row from the call would point a signal at
   * another tool's evidence.
   */
  private anchorFallback(callId: string, index: number): void {
    const eventId = this.pendingFallbackAnchors.get(callId);
    if (eventId === undefined) return;
    this.pendingFallbackAnchors.delete(callId);
    const event = this.frictions.find((candidate) => candidate.id === eventId);
    if (!event) return;
    event.trace = [...new Set([...(event.trace ?? []), index])].sort((left, right) => left - right);
    this.pinRows([index]);
  }

  /**
   * Drop a failure marker the agent already answered with the same tool.
   *
   * Only a failure is cleared, and only by the tool that failed: a cancel is
   * the agent abandoning work, which a later success elsewhere does not undo.
   */
  private clearRecovered(tool: string): void {
    // Resolution is keyed on the tool, not on the marker: two tools can fail in
    // one turn and a marker remembers only the last of them, so a recovery that
    // answered the other one would leave its signal open and promptable.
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

  /** The signal this turn recorded for a tool, which is one per tool and turn. */
  private failureEventId(tool: string): string | undefined {
    return this.frictions.find(
      (event) =>
        event.kind === "hard-failure" && event.tool === tool && event.turn === this.turnValue,
    )?.id;
  }

  /**
   * A second failure of the same tool in one turn makes the signal unresolved
   * again, and its evidence describes the failure that is still open: the
   * signal is one per tool and turn, so the latest classification is the one a
   * card can print.
   */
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
    // The dedupe keeps one signal per tool and turn, so the row of the failure
    // that is still open has to be added here or the card names the first one.
    event.trace = [...new Set([...(event.trace ?? []), index])].sort((left, right) => left - right);
    this.pinRows([index]);
  }

  /**
   * Keep the rows a signal points at.
   *
   * The ring holds 128 rows and a run a card explains can be longer: a failure
   * at row 2 of a 400-row run would be named by the signal table and already
   * evicted from the trace, which is the defect ADR 0011 exists to fix. Pinning
   * copies an anchored row into a bounded side buffer, so the evidence outlives
   * the ring without unbounding the card.
   */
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
    // One episode makes one signal per turn: three more polls in the same turn
    // describe the episode that was already counted.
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

  /** Learn a handle's binding from any result that carries one. Nothing else is kept. */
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

  /** A bounded per-handle record. The oldest handle is forgotten first. */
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

// -------------------------------------------------------------------- allowlist

/**
 * Reduce a call's parameters to allowlisted shapes.
 *
 * The switch is by tool, so a field one tool owns is never read from another:
 * `mode` means "all or any" for a wait and "tail or grep" for a read, and the
 * call that carries it decides which set applies.
 */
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

/** Reduce a result to enum values. A payload field has no name to match here. */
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
  // A wait's outcome is a fact about the call, not a command's exit status:
  // whether it observed the condition, whether it expired, and what the tool
  // granted when the request exceeded its ceiling. Without the last two a card
  // showed `waitMs=55000` for a wait that never got more than 50 s.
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

/** The length of an allowlisted result list, clamped to the id bound. */
function countOf(value: unknown): number | undefined {
  return Array.isArray(value) ? Math.min(value.length, 16) : undefined;
}

/**
 * Reduce the extension's own error text to a closed-set kind.
 *
 * The text arrives from the `tool_result` event, is matched here and is not
 * stored: the observer keeps the enum, so a message naming a handle, a path or
 * a pattern cannot reach a trace row, a spool file or a card. A message the
 * table does not recognise is `internal`, which is what an extension crash or
 * a schema refusal looks like to a caller.
 */
export function classifyError(errorText: string | undefined): FrictionErrorKind {
  if (typeof errorText !== "string") return "internal";
  const text = errorText.trim();
  if (text === "") return "internal";
  // A failed result can carry several text blocks, joined with newlines. The
  // rules are matched line by line so an anchored one still sees the start of
  // the line it was written for, and the first recognised line decides.
  for (const line of text.split("\n")) {
    const kind = classifyLine(line.trim());
    if (kind !== "internal") return kind;
  }
  return "internal";
}

/** One line of a failure message, reduced to the kind it names. */
function classifyLine(text: string): FrictionErrorKind {
  if (text === "") return "internal";
  if (/^unknown handle:/i.test(text)) return "unknown-handle";
  if (/is not owned by this pi process/i.test(text)) return "not-owned";
  if (/no active session registry/i.test(text)) return "no-registry";
  if (/writer lock|read-only/i.test(text)) return "read-only";
  // An aborted call is the person pressing Escape, not the tool misbehaving.
  // It stays a closed kind so a report can say which it was.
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

/**
 * Reliable total-byte observations for the log a call inspected.
 *
 * A tail read ends at the current end of that stream, and a screen read
 * reports the whole recording. A head, offset, grep or cursor read ends at a
 * slice boundary, so its range says nothing about the total log size. Status
 * carries the full handle byte counts and is the reliable source for every
 * view it reports.
 */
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
  // Only a plain tail read ends at the current total of its stream.
  if (input.mode !== undefined && input.mode !== "tail") return [];
  if (input.cursor !== undefined || input.lineOffset !== undefined || input.byteOffset !== undefined) return [];
  const total = numberOf(range?.endByte, MAX_NUMBER);
  return total === undefined ? [] : [[stream, total]];
}

/** A read that pages to a numbered slice rather than repeating the same view. */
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

/**
 * FNV-1a over the rendered screen.
 *
 * The observer needs to know whether the screen advanced, not what it said. A
 * digest answers that question and cannot be turned back into output, so a
 * comparison never requires keeping the text.
 */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
