// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Every string a person or a model reads back: one handle, one outcome, one
 * completion message.
 *
 * This module imports types and nothing else. That is the point of it: wording
 * is the most frequently edited thing in the package, and keeping it below the
 * registry in the import graph means a change here cannot reach the state
 * machine, the spawn recipes or the host wiring.
 */

import type {
  CompletionRecord,
  ShellHandle,
  ShellReadParams,
  ShellReadResult,
  ShellSendResult,
} from "./core/types.ts";
import type { ExecutionView } from "./application/types.ts";

/**
 * The one method an outcome excerpt needs from the registry. Naming it here is
 * what lets the formatter stay a leaf instead of importing `registry.ts`.
 */
export interface LogReader {
  read(params: ShellReadParams, signal?: AbortSignal): Promise<ShellReadResult>;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

/** Compact model-facing view; the full handle stays available through shell_status. */
export function describeExecution(view: ExecutionView): string {
  const parts = [view.id, `"${view.name}"`, view.status];
  if (view.exitCode !== undefined && view.exitCode !== null) parts.push(`exit ${view.exitCode}`);
  if (view.signal) parts.push(`signal ${view.signal}`);
  if (view.error) parts.push(`error: ${view.error}`);
  if (view.ready) parts.push("ready");
  return parts.join(" · ");
}

export function describeHandle(handle: ShellHandle): string {
  const parts = [handle.id, `"${handle.name}"`, handle.status];
  if (handle.exitCode !== undefined && handle.exitCode !== null) parts.push(`exit ${handle.exitCode}`);
  if (handle.signal) parts.push(`signal ${handle.signal}`);
  if (handle.endedAt) parts.push(formatDuration(handle.endedAt - handle.startedAt));
  else parts.push(`${formatDuration(Date.now() - handle.startedAt)} so far`);
  parts.push(`scope ${handle.scope}`, `binding ${handle.binding}`);
  if (handle.readyAt) parts.push("ready");
  parts.push(`${formatBytes(handle.bytes.combined)} logged`);
  if (handle.bytes.capReached) parts.push("log cap reached");
  if (handle.error) parts.push(`error: ${handle.error}`);
  if (handle.exitSource === "pipefail") parts.push("pipeline status: pipefail");
  else if (handle.exitSource === "last-command") parts.push("pipeline status: last stage only");
  return parts.join(" · ");
}

/** A bounded, human-readable excerpt of the log for an outcome message. */
export function outcomeExcerpt(text: string | undefined, failed: boolean): string[] {
  const lines = (text ?? "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, "").slice(0, 500))
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [];
  const tail = lines.slice(-10);
  const tailBlock = ["  --- tail ---", ...tail.map((line) => `  ${line}`)];
  if (!failed) return tailBlock;
  const errorIndex = lines.findIndex((line) => /error|fail|fatal|exception|panic|Traceback/i.test(line));
  if (errorIndex < 0) return tailBlock;
  const from = Math.max(0, errorIndex - 2);
  const to = Math.min(lines.length, errorIndex + 8);
  const block = ["  --- first error ---", ...lines.slice(from, to).map((line) => `  ${line}`)];
  const tailFrom = Math.max(to, lines.length - 6);
  if (tailFrom < lines.length) {
    block.push("  --- tail ---", ...lines.slice(tailFrom).map((line) => `  ${line}`));
  }
  return block;
}

/** Completion and await messages carry the outcome, not just a log path. */
export async function readOutcomeExcerpt(
  registry: LogReader | undefined,
  id: string,
  status: ShellHandle["status"],
  lines = 20,
): Promise<string[]> {
  if (!registry) return [];
  try {
    const read = await registry.read({ id, mode: "tail", lines, stream: "combined" });
    return outcomeExcerpt(read.text, status === "failed" || status === "timed-out");
  } catch {
    return [];
  }
}

/**
 * `wrote: false` means the bytes did not reach the child: either the PTY input socket
 * has no reader yet, or this request id already sent once.
 */
export function sendHeadline(result: ShellSendResult): string {
  if (result.wrote) return `Sent to ${result.id}`;
  return `Nothing written to ${result.id} (no reader on its stdin, or this request was already sent)`;
}

/** A start result is a compact view; a settled one also carries a bounded output preview. */
export function startText(
  view: ExecutionView,
  inlineSettleMs: number | undefined,
  preview: string | undefined,
  note?: string,
  previewTruncated = false,
): string {
  const lines = [`Started ${describeExecution(view)}`];
  if (note) lines.push(`  note: ${note}`);
  if (inlineSettleMs !== undefined) {
    lines.push(`Settled inside the ${formatDuration(inlineSettleMs)} inline window; no shell_await is needed.`);
    lines.push(...outcomeExcerpt(preview, view.status === "failed" || view.status === "timed-out"));
    if (previewTruncated) lines.push("  preview truncated; use shell_read for more");
  }
  return lines.join("\n");
}

export async function completionMessage(
  records: CompletionRecord[],
  registry: LogReader | undefined,
): Promise<string> {
  const lines = ["<async-shell-completion>"];
  for (const record of records) {
    const outcome =
      record.status === "lost" ? "lost (liveness could not be proven)" : record.status;
    const parts = [record.id, `"${record.name}"`, outcome];
    if (record.exitCode !== undefined && record.exitCode !== null) parts.push(`exit ${record.exitCode}`);
    if (record.signal) parts.push(`signal ${record.signal}`);
    parts.push(formatDuration(record.durationMs));
    lines.push(parts.join(" · "));
    if (record.error) lines.push(`  error: ${record.error}`);
    lines.push(...(await readOutcomeExcerpt(registry, record.id, record.status, 6)));
  }
  lines.push("Use shell_read for details; do not re-run a completed command.");
  lines.push("</async-shell-completion>");
  return lines.join("\n");
}
