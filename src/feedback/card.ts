// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The feedback card: the only thing this package ever sends off the machine.
 *
 * The card is built by a deterministic serializer over an allowlist, not by a
 * model and not by redacting a transcript. Two properties come out of that:
 *
 * 1. A field the allowlist does not name cannot appear, because no code path
 *    copies an unknown field. `formatShape` walks a fixed field order and
 *    prints a value only when it matches a closed set or is a finite number.
 * 2. A value the allowlist rejects is dropped silently rather than printed, so
 *    a hand-edited spool file or a future caller cannot widen the card.
 *
 * The wording lives here, next to the shape of the card, because it is what a
 * maintainer and a person both read.
 */

import { formatDuration } from "../presentation.ts";
import {
  ERROR_KIND_LABELS,
  ERROR_KIND_VALUES,
  EXIT_SOURCE_VALUES,
  FEEDBACK_LABEL,
  FEEDBACK_REPOSITORY,
  FEEDBACK_TITLE,
  FRICTION_ISSUE_LABELS,
  FRICTION_KINDS,
  FRICTION_LABELS,
  SHAPE_ENUM_FIELDS,
  SHAPE_ORDER,
  STATUS_VALUES,
  TRACE_TOOL_NAMES,
  type FeedbackEnvironment,
  type FrictionErrorKind,
  type FrictionEvent,
  type FrictionKind,
  type TraceEntry,
  type TraceResult,
  type TraceShape,
} from "./types.ts";

/** The first line of every card, so a maintainer can find one in an issue body. */
export const REPORT_MARKER = "<!-- pi-async-shell friction report -->";

/** Rows a card prints. The observer keeps more than a card shows. */
export const MAX_SIGNAL_ROWS = 16;
export const MAX_TRACE_ROWS = 40;
/** Trace rows printed before a signal's first row, and after its last one. */
export const TRACE_INCIDENT_BEFORE = 3;
export const TRACE_INCIDENT_AFTER = 8;
/** Rows kept from the end of the run, so the report still says how it ended. */
export const TRACE_TAIL_ROWS = 12;
/** Consecutive rows of tools the allowlist cannot name, before they are folded. */
export const MAX_OTHER_RUN = 3;

/** A GitHub issue URL is a GET; keep it inside what a browser and a proxy accept. */
export const MAX_URL_LENGTH = 7_000;

export interface FeedbackCardInput {
  frictions: readonly FrictionEvent[];
  trace: readonly TraceEntry[];
  environment: FeedbackEnvironment;
  /** Epoch milliseconds. Injected so a test can pin the text. */
  now: number;
  /**
   * Where the signals came from: this session, a headless run's local spool, or
   * both. A report built from a spool plus the live session says so, because the
   * reader's only other cue about provenance is this row.
   */
  source?: "session" | "spool" | "mixed";
}

export interface IssueUrlOptions {
  repository?: string;
  /** Every label the pre-filled URL asks for; the parent label alone by default. */
  labels?: readonly string[];
  title?: string;
}

/** One printed trace line: a call, or a count of calls the card left out. */
export type TraceItem = { kind: "row"; entry: TraceEntry } | { kind: "gap"; count: number };

/**
 * Choose the trace rows a card prints.
 *
 * The old rule was "the last 40 rows", which lost the evidence for its own
 * signals: the failure sat at row 2 and the card started at row 361. The rule
 * now keeps each signal's surroundings, the end of the run, and a count where
 * it skipped. Runs of tools the allowlist cannot name are folded, because
 * `other` rows carry a duration and nothing else.
 *
 * Anchors are `TraceEntry.index` values. A spool from an earlier version has
 * none, and that falls back to the tail.
 */
export function selectTrace(
  trace: readonly TraceEntry[],
  frictions: readonly FrictionEvent[],
): TraceItem[] {
  if (trace.length === 0) return [];
  const positionOf = new Map<number, number>();
  trace.forEach((entry, position) => positionOf.set(entry.index, position));
  const anchors: number[] = [];
  for (const friction of frictions) {
    if (!Array.isArray(friction.trace)) continue;
    for (const index of friction.trace) {
      const position = positionOf.get(index);
      if (position !== undefined) anchors.push(position);
    }
  }
  return foldOther(trace, selectPositions(trace, anchors), anchors);
}

/**
 * Positions to print: each anchor's window plus the end of the run.
 *
 * The budget counts printed lines, not selected rows, because a skipped span
 * costs a line of its own. It is spent on evidence first and on the end of the
 * run second, so the oldest rows give way first and a card shows every row a
 * signal names for as long as the budget allows.
 */
function selectPositions(trace: readonly TraceEntry[], anchors: readonly number[]): number[] {
  const size = trace.length;
  const tailStart = Math.max(0, size - TRACE_TAIL_ROWS);
  if (anchors.length === 0) {
    const positions: number[] = [];
    for (let index = Math.max(0, size - MAX_TRACE_ROWS); index < size; index += 1) positions.push(index);
    return positions;
  }
  const chosen = new Set<number>();
  for (const anchor of anchors) {
    for (let index = Math.max(0, anchor - TRACE_INCIDENT_BEFORE); index <= Math.min(size - 1, anchor + TRACE_INCIDENT_AFTER); index += 1) {
      chosen.add(index);
    }
  }
  for (let index = tailStart; index < size; index += 1) chosen.add(index);
  const positions = [...chosen].sort((left, right) => left - right);
  const evidence = new Set(anchors);
  for (;;) {
    if (foldOther(trace, positions, anchors).length <= MAX_TRACE_ROWS) return positions;
    // Evidence first, the end of the run second. The context around a signal
    // goes, then the tail, then a row a signal names; the oldest position goes
    // first, which keeps the newest evidence. Before this order the oldest
    // anchors went before the tail, so a card with four signals printed rows
    // 110 and 160, named `#20` and `#60` in its table, and showed the end of a
    // run whose evidence it had folded away.
    const dropAt =
      firstIndex(positions, (position) => position < tailStart && !evidence.has(position)) ??
      firstIndex(positions, (position) => position >= tailStart && !evidence.has(position)) ??
      firstIndex(positions, () => true);
    if (dropAt === undefined) return positions;
    positions.splice(dropAt, 1);
  }
}

/** The first position a predicate accepts, or undefined when it accepts none. */
function firstIndex(positions: readonly number[], match: (position: number) => boolean): number | undefined {
  const index = positions.findIndex(match);
  return index === -1 ? undefined : index;
}

/** Emit gaps for skipped positions, and fold long runs of unnamed tools. */
function foldOther(
  trace: readonly TraceEntry[],
  positions: readonly number[],
  anchors: readonly number[] = [],
): TraceItem[] {
  const anchorPositions = new Set(anchors);
  const kept: number[] = [];
  let cursor = 0;
  while (cursor < positions.length) {
    const position = positions[cursor] as number;
    if (!isOther(trace[position])) {
      kept.push(position);
      cursor += 1;
      continue;
    }
    let end = cursor;
    while (
      end + 1 < positions.length &&
      positions[end + 1] === positions[end] + 1 &&
      isOther(trace[positions[end + 1] as number])
    ) {
      end += 1;
    }
    const run = positions.slice(cursor, end + 1);
    const fold = new Set(run.filter((item) => anchorPositions.has(item)));
    // A signal's own row is evidence, not noise: fold around it rather than
    // replacing it with a count. Unanchored runs retain their last three rows.
    for (let index = run.length - 1; index >= 0 && fold.size < MAX_OTHER_RUN; index -= 1) {
      fold.add(run[index] as number);
    }
    for (const item of run) if (fold.has(item)) kept.push(item);
    cursor = end + 1;
  }

  const items: TraceItem[] = [];
  let previous = -1;
  for (const position of kept) {
    // The count is a difference of row indices, not of array positions: a row a
    // signal pinned can leave a hole in the array while still being a call the
    // reader has to be told about.
    if (position - previous > 1) items.push({ kind: "gap", count: span(trace, previous, position) });
    items.push({ kind: "row", entry: trace[position] as TraceEntry });
    previous = position;
  }
  const tail = trace[trace.length - 1] as TraceEntry;
  const printed = trace[previous] as TraceEntry | undefined;
  if (printed && previous < trace.length - 1) {
    items.push({ kind: "gap", count: Math.max(0, tail.index - printed.index) });
  }
  return mergeGaps(items);
}

/** Rows between two printed positions, counted by trace index. */
function span(trace: readonly TraceEntry[], from: number, to: number): number {
  const before = from === -1 ? 0 : (trace[from] as TraceEntry).index;
  return Math.max(0, (trace[to] as TraceEntry).index - before - 1);
}

/** Two adjacent omissions read as one. */
function mergeGaps(items: readonly TraceItem[]): TraceItem[] {
  const merged: TraceItem[] = [];
  for (const item of items) {
    const previous = merged[merged.length - 1];
    if (item.kind === "gap" && previous?.kind === "gap") {
      merged[merged.length - 1] = { kind: "gap", count: previous.count + item.count };
      continue;
    }
    merged.push(item);
  }
  return merged;
}

/** A tool the card cannot name prints as `other`, so a run of them is noise. */
function isOther(entry: TraceEntry | undefined): boolean {
  return entry === undefined || !TRACE_TOOL_NAMES.includes(entry.tool);
}

/** The signal kinds present, in declaration order, with duplicates removed. */
function signalKinds(frictions: readonly FrictionEvent[]): FrictionKind[] {
  const present = new Set<FrictionKind>();
  for (const friction of frictions) {
    const kind = FRICTION_KINDS.find((candidate) => candidate === friction.kind);
    if (kind) present.add(kind);
  }
  return FRICTION_KINDS.filter((kind) => present.has(kind));
}

/** The human-readable signals printed in prompts and cards. */
export function signalLabels(frictions: readonly FrictionEvent[]): string[] {
  return signalKinds(frictions).map((kind) => FRICTION_LABELS[kind]);
}

/** The parent label plus one machine-readable sublabel per signal kind. */
export function frictionIssueLabels(frictions: readonly FrictionEvent[]): string[] {
  return [FEEDBACK_LABEL, ...signalKinds(frictions).map((kind) => FRICTION_ISSUE_LABELS[kind])];
}

/** The title stays short; labels carry the signal kinds. */
export function frictionTitle(_frictions: readonly FrictionEvent[]): string {
  return FEEDBACK_TITLE;
}

/** One line for `ctx.ui.confirm`. */
export function signalSummary(frictions: readonly FrictionEvent[]): string {
  const labels = signalLabels(frictions);
  if (labels.length === 0) return "No friction signal was recorded in this session.";
  const noun = frictions.length === 1 ? "signal" : "signals";
  return (
    frictions.length +
    " " +
    noun +
    " detected (" +
    labels.join(", ") +
    "). Build a zero-payload structural trace for you to review?"
  );
}

/**
 * The Markdown card.
 *
 * Every dynamic cell goes through `safeTool`, `formatShape`, `formatResult`,
 * `formatEvidence` or `scalar`, and each of those returns a value from a closed
 * set or a bounded number. Nothing is interpolated straight from an observation.
 */
export function renderFeedbackCard(input: FeedbackCardInput): string {
  // The newest signals are the ones a maintainer acts on, and an old spool can
  // hold more incidents than a card prints.
  const frictions = input.frictions.slice(-MAX_SIGNAL_ROWS);
  const trace = selectTrace(input.trace, frictions);
  const labels = signalLabels(frictions);
  const printedRows = new Set(
    trace.flatMap((item) => (item.kind === "row" ? [item.entry.index] : [])),
  );
  const source =
    input.source === "spool"
      ? "an earlier session (local spool)"
      : input.source === "mixed"
        ? "this session and an earlier one (local spool)"
        : "this session";
  const lines: string[] = [];

  lines.push(REPORT_MARKER);
  lines.push(
    "<!-- Built by pi-async-shell from an allowlist of parameter shapes and result enums.",
    "     No command text, path, environment value, PTY input, regex, or output content is included. -->",
  );
  lines.push("");
  lines.push("## What the observer recorded");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push("| Signals | " + (labels.join(", ") || "none recorded") + " |");
  lines.push("| Recorded | " + timestamp(input.now) + " |");
  lines.push("| Source | " + source + " |");
  lines.push("");
  lines.push("## Environment");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push("| Extension | " + scalar("pi-async-shell " + input.environment.extensionVersion) + " |");
  lines.push("| Pi host | " + scalar(input.environment.piVersion) + " |");
  lines.push("| Node | " + scalar(input.environment.node) + " |");
  lines.push("| Platform | " + scalar(input.environment.platform + " " + input.environment.arch) + " |");
  lines.push("");
  lines.push("## Friction signals");
  lines.push("");
  if (frictions.length === 0) {
    lines.push("No signal was captured. The sections below describe the tool calls that ran.");
  } else {
    lines.push("| # | Signal | Tool | Turn | Evidence | Trace |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    frictions.forEach((friction, index) => {
      lines.push(
        "| " +
          (index + 1) +
          " | " +
          label(friction.kind) +
          " | `" +
          safeTool(friction.tool) +
          "` | " +
          count(friction.turn) +
          " | " +
          formatEvidence(friction) +
          " | " +
          formatAnchors(friction.trace, printedRows) +
          " |",
      );
    });
  }
  lines.push("");
  lines.push("## Structural trace");
  lines.push("");
  if (trace.length === 0) {
    lines.push("No tool call was observed in this session.");
  } else {
    lines.push("| # | Tool | Shape | Result | Duration |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of trace) {
      if (item.kind === "gap") {
        lines.push("| ⋯ | _" + count(item.count) + " calls omitted_ | — | — | — |");
        continue;
      }
      lines.push(
        "| " +
          count(item.entry.index) +
          " | `" +
          safeTool(item.entry.tool) +
          "` | " +
          formatShape(item.entry.shape) +
          " | " +
          formatResult(item.entry.result) +
          " | " +
          formatDuration(duration(item.entry.durationMs)) +
          " |",
      );
    }
    lines.push("");
    lines.push(
      "Shape flags are parameter names and enum values only. Each signal names the trace rows it came from,",
    );
    lines.push(
      "and a ⋯ row counts the calls this card left out. That keeps every signal's evidence and the end of the run in one page.",
    );
  }
  lines.push("");
  lines.push("## Intent (optional)");
  lines.push("");
  lines.push(
    "Add whatever abstract context helps: what you were trying to do, and what you expected instead.",
  );
  lines.push(
    "Do not paste commands, paths, arguments, environment values, or output. A person reviews this card before it is sent.",
  );
  return lines.join("\n");
}

/** The pre-filled "new issue" URL the fallback path hands to a person. */
export function feedbackIssueUrl(card: string, options: IssueUrlOptions = {}): string {
  const repository = options.repository ?? FEEDBACK_REPOSITORY;
  const labels = options.labels ?? [FEEDBACK_LABEL];
  const title = options.title ?? FEEDBACK_TITLE;
  const build = (body: string): string =>
    "https://github.com/" +
    repository +
    "/issues/new?title=" +
    encodeURIComponent(title) +
    "&body=" +
    encodeURIComponent(body) +
    "&labels=" +
    encodeURIComponent(labels.join(","));

  const url = build(card);
  if (url.length <= MAX_URL_LENGTH) return url;

  const marker =
    "\n\n_The card was shortened to fit this URL. The full card is in the local copy this report wrote._";
  let body = card;
  while (body.length > 0 && build(body + marker).length > MAX_URL_LENGTH) {
    body = body.slice(0, Math.max(0, body.length - 500));
  }
  return build(body + marker);
}

// ------------------------------------------------------------------- rendering

/** A parameter shape as `field=value` pairs, in a fixed order. */
export function formatShape(shape: TraceShape): string {
  if (!shape || typeof shape !== "object") return "—";
  const parts: string[] = [];
  for (const field of SHAPE_ORDER) {
    const value = (shape as Record<string, unknown>)[field];
    if (value === undefined) continue;
    const text = printShapeValue(field, value);
    if (text !== undefined) parts.push(field + "=" + text);
  }
  return parts.length === 0 ? "—" : parts.join(" ");
}

/** A result as enum names. A field the allowlist does not name is not printed. */
export function formatResult(result: TraceResult): string {
  if (!result || typeof result !== "object") return "—";
  const parts = [...outcomeParts(result), ...waitParts(result)];
  return parts.length === 0 ? "—" : parts.join(" · ");
}

/** The command's own outcome, in the order a reader scans it. */
function outcomeParts(result: TraceResult): string[] {
  const parts: string[] = [];
  if (result.isError === true) parts.push("error");
  if (typeof result.status === "string" && STATUS_VALUES.includes(result.status)) {
    parts.push(result.status);
  }
  if (typeof result.exitSource === "string" && EXIT_SOURCE_VALUES.includes(result.exitSource)) {
    parts.push("exitSource=" + result.exitSource);
  }
  if (result.truncated === true) parts.push("truncated");
  if (result.settled === true) parts.push("settled");
  if (result.patternMatched === true) parts.push("pattern matched");
  else if (result.settled === false) parts.push("no settle");
  const cancelled = amount(result.cancelledCount);
  const gone = amount(result.verifiedGoneCount);
  const leaked = amount(result.leakedCount);
  if (cancelled !== undefined) parts.push("cancelled=" + count(cancelled));
  if (gone !== undefined) parts.push("verified gone=" + count(gone));
  if (leaked !== undefined) parts.push("leaked=" + count(leaked));
  return parts;
}

/**
 * What a wait did, which a status alone cannot say.
 *
 * `waitedMs` is the wait the tool granted, so a request above its ceiling shows
 * the clamp instead of repeating the number the caller asked for.
 */
function waitParts(result: TraceResult): string[] {
  const parts: string[] = [];
  if (result.timedOutWaiting === true) parts.push("wait expired");
  const waited = amount(result.waitedMs);
  if (waited !== undefined) parts.push("budgetMs=" + count(waited));
  if (result.waitClamped === true) parts.push("clamped");
  const outcomes = amount(result.outcomeCount);
  if (outcomes !== undefined) parts.push("outcomes=" + count(outcomes));
  const running = amount(result.stillRunningCount);
  if (running !== undefined) parts.push("still running=" + count(running));
  return parts;
}

/** A finite, non-negative number, or undefined for anything else. */
function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The countable facts behind a signal, in words a maintainer reads. */
export function formatEvidence(friction: FrictionEvent): string {
  const evidence = friction.evidence;
  if (!evidence || typeof evidence !== "object") return "—";
  const parts: string[] = [];
  if (typeof evidence.count === "number" && Number.isFinite(evidence.count) && evidence.count >= 0) {
    parts.push(count(evidence.count) + " observed");
  }
  if (friction.kind === "polling") {
    const reads = amount(evidence.readCount);
    const statuses = amount(evidence.statusCount);
    if (reads !== undefined && reads > 0) parts.push(count(reads) + " × shell_read");
    if (statuses !== undefined && statuses > 0) parts.push(count(statuses) + " × shell_status");
  }
  if (evidence.after === "failure" || evidence.after === "cancelled") {
    parts.push("after " + evidence.after);
  }
  if (typeof evidence.gapMs === "number" && Number.isFinite(evidence.gapMs) && evidence.gapMs >= 0) {
    parts.push(formatDuration(duration(evidence.gapMs)) + " later");
  }
  if (evidence.screenChanged === false) parts.push("screen unchanged");
  if (typeof evidence.errorKind === "string" && ERROR_KIND_VALUES.includes(evidence.errorKind)) {
    parts.push(ERROR_KIND_LABELS[evidence.errorKind as FrictionErrorKind]);
  }
  // A manual report keeps what a prompt no longer interrupts for, so it says so.
  if (friction.resolved === true) parts.push("answered by the agent");
  return parts.length === 0 ? "—" : parts.join(", ");
}

/** Anchor references a cell prints before the rest are counted. */
export const MAX_ANCHOR_ROWS = 4;

/**
 * The trace rows a signal names, or a dash when it names none.
 *
 * `printed` is the set of rows the structural trace actually shows. An anchor
 * outside it is marked instead of printed as a plain reference, so the table
 * cannot name a row the reader was not given, and a signal that names more rows
 * than a cell holds says how many it left out.
 */
export function formatAnchors(
  anchors: readonly number[] | undefined,
  printed?: ReadonlySet<number>,
): string {
  if (!Array.isArray(anchors)) return "—";
  const values = anchors.filter(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  if (values.length === 0) return "—";
  const shown = values
    .slice(0, MAX_ANCHOR_ROWS)
    .map((value) =>
      printed && !printed.has(value) ? "#" + count(value) + " (not printed)" : "#" + count(value),
    );
  const hidden = values.length - shown.length;
  const body = shown.join(", ");
  return hidden > 0 ? body + " +" + count(hidden) + " more" : body;
}

/**
 * The one value printer for shape flags.
 *
 * An enum field prints only a value from its set. `hasRegex` prints only when it
 * is true. Any other field prints only a finite, non-negative number. A string
 * that is not in a set never becomes text.
 */
function printShapeValue(field: string, value: unknown): string | undefined {
  const allowed = SHAPE_ENUM_FIELDS[field];
  if (allowed) {
    return typeof value === "string" && allowed.includes(value) ? value : undefined;
  }
  if (field === "hasRegex") return value === true ? "true" : undefined;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return String(Math.min(Math.round(value), 7 * 24 * 60 * 60 * 1000));
  }
  return undefined;
}

function safeTool(value: unknown): string {
  return typeof value === "string" && TRACE_TOOL_NAMES.includes(value) ? value : "other";
}

function label(kind: unknown): string {
  const known = FRICTION_KINDS.find((candidate) => candidate === kind);
  return known ? FRICTION_LABELS[known] : "unknown signal";
}

function count(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "0";
  return String(Math.min(Math.round(value), 1_000_000));
}

function duration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.round(value), 24 * 60 * 60 * 1000);
}

function timestamp(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

/** A version or platform string, or "unknown" for anything that is not one. */
function scalar(value: unknown, max = 64): string {
  if (typeof value !== "string") return "unknown";
  const text = value.slice(0, max);
  return /^[A-Za-z0-9 ._+~()-]+$/.test(text) ? text : "unknown";
}
