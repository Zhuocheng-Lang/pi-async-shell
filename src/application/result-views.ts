// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ShellAwaitResult, ShellHandle } from "../core/types.ts";
import type { ExecutionView, ShellAwaitView, ShellOutputPreview } from "./types.ts";

/** Project the internal execution record into the compact high-frequency model view. */
export function executionView(
  handle: ShellHandle,
  preview?: { text: string; truncated: boolean },
): ExecutionView {
  return {
    id: handle.id,
    name: handle.name,
    status: handle.status,
    ...(handle.exitCode !== undefined ? { exitCode: handle.exitCode } : {}),
    ...(handle.signal !== undefined ? { signal: handle.signal } : {}),
    ...(handle.error !== undefined ? { error: handle.error } : {}),
    ...(handle.readyAt !== undefined ? { ready: true } : {}),
    ...(preview ? { output: preview.text, truncated: preview.truncated } : {}),
  };
}

/** Map terminal and running handles independently; a readiness match is not an exit. */
export function awaitView(
  outcome: ShellAwaitResult,
  previews: ShellOutputPreview[],
  waitMs: number,
  note?: string,
): ShellAwaitView & { waitMs: number } {
  const byId = new Map(previews.map((preview) => [preview.id, preview]));
  return {
    condition: outcome.condition,
    settled: outcome.settled,
    timedOutWaiting: outcome.timedOutWaiting,
    waitMs,
    ...(outcome.matched ? { matched: outcome.matched } : {}),
    outcomes: outcome.outcomes.map((handle) => executionView(handle, byId.get(handle.id))),
    stillRunning: outcome.stillRunning.map((handle) => executionView(handle)),
    ...(note ? { note } : {}),
  };
}
