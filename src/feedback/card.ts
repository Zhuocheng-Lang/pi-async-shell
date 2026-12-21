// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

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

export const REPORT_MARKER = "<!-- pi-async-shell friction report -->";

export const MAX_SIGNAL_ROWS = 16;
export const MAX_TRACE_ROWS = 40;
export const TRACE_INCIDENT_BEFORE = 3;
export const TRACE_INCIDENT_AFTER = 8;
export const TRACE_TAIL_ROWS = 12;
export const MAX_OTHER_RUN = 3;

export const MAX_URL_LENGTH = 7_000;

export interface FeedbackCardInput {
  frictions: readonly FrictionEvent[];
  trace: readonly TraceEntry[];
  environment: FeedbackEnvironment;
  now: number;
  source?: "session" | "spool" | "mixed";
}

export interface IssueUrlOptions {
  repository?: string;
  labels?: readonly string[];
  title?: string;
}

export type TraceItem = { kind: "row"; entry: TraceEntry } | { kind: "gap"; count: number };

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
    const dropAt =
      firstIndex(positions, (position) => position < tailStart && !evidence.has(position)) ??
      firstIndex(positions, (position) => position >= tailStart && !evidence.has(position)) ??
      firstIndex(positions, () => true);
    if (dropAt === undefined) return positions;
    positions.splice(dropAt, 1);
  }
}

function firstIndex(positions: readonly number[], match: (position: number) => boolean): number | undefined {
  const index = positions.findIndex(match);
  return index === -1 ? undefined : index;
}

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
    for (let index = run.length - 1; index >= 0 && fold.size < MAX_OTHER_RUN; index -= 1) {
      fold.add(run[index] as number);
    }
    for (const item of run) if (fold.has(item)) kept.push(item);
    cursor = end + 1;
  }

  const items: TraceItem[] = [];
  let previous = -1;
  for (const position of kept) {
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

function span(trace: readonly TraceEntry[], from: number, to: number): number {
  const before = from === -1 ? 0 : (trace[from] as TraceEntry).index;
  return Math.max(0, (trace[to] as TraceEntry).index - before - 1);
}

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

function isOther(entry: TraceEntry | undefined): boolean {
  return entry === undefined || !TRACE_TOOL_NAMES.includes(entry.tool);
}

function signalKinds(frictions: readonly FrictionEvent[]): FrictionKind[] {
  const present = new Set<FrictionKind>();
  for (const friction of frictions) {
    const kind = FRICTION_KINDS.find((candidate) => candidate === friction.kind);
    if (kind) present.add(kind);
  }
  return FRICTION_KINDS.filter((kind) => present.has(kind));
}

export function signalLabels(frictions: readonly FrictionEvent[]): string[] {
  return signalKinds(frictions).map((kind) => FRICTION_LABELS[kind]);
}

export function frictionIssueLabels(frictions: readonly FrictionEvent[]): string[] {
  return [FEEDBACK_LABEL, ...signalKinds(frictions).map((kind) => FRICTION_ISSUE_LABELS[kind])];
}

export function frictionTitle(_frictions: readonly FrictionEvent[]): string {
  return FEEDBACK_TITLE;
}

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

export function renderFeedbackCard(input: FeedbackCardInput): string {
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

export function formatResult(result: TraceResult): string {
  if (!result || typeof result !== "object") return "—";
  const parts = [...outcomeParts(result), ...waitParts(result)];
  return parts.length === 0 ? "—" : parts.join(" · ");
}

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

function amount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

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
  if (friction.resolved === true) parts.push("answered by the agent");
  return parts.length === 0 ? "—" : parts.join(", ");
}

export const MAX_ANCHOR_ROWS = 4;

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

function scalar(value: unknown, max = 64): string {
  if (typeof value !== "string") return "unknown";
  const text = value.slice(0, max);
  return /^[A-Za-z0-9 ._+~()-]+$/.test(text) ? text : "unknown";
}
