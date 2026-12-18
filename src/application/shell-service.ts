// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { DEFAULT_WAIT_MS, MAX_WAIT_MS } from "../core/registry.ts";
import type {
  ShellAwaitParams,
  ShellCancelParams,
  ShellCancelResult,
  ShellHandle,
  ShellPromoteParams,
  ShellReadParams,
  ShellReadResult,
  ShellSendParams,
  ShellSendResult,
  ShellStatusParams,
  ShellStatusResult,
} from "../core/types.ts";
import { awaitView, executionView } from "./result-views.ts";
import type {
  ShellCallContext,
  ShellCompletionPort,
  ShellControlPort,
  ShellKernel,
  ShellObservationPort,
  ShellAwaitApplicationResult,
  ShellOutputPreview,
  ShellStartApplicationResult,
  ShellStartInput,
} from "./types.ts";

/** shell_start's inline observation window is an Application policy. */
export const DEFAULT_INLINE_SETTLE_MS = 1_000;
export const MAX_INLINE_SETTLE_MS = 10_000;

/**
 * Application use cases for all seven shell operations.
 *
 * This class knows the Kernel and a small completion port, but no Pi session,
 * tool result, text renderer, notification, TUI, or lifecycle event. The Pi
 * Adapter owns those host concerns and the unchanged tool schemas.
 */
export class ShellService {
  private readonly observer: ShellObservationPort;
  private readonly controller: ShellControlPort;
  private readonly completions: ShellCompletionPort;

  constructor(kernel: ShellKernel, completions: ShellCompletionPort) {
    this.observer = kernel;
    this.controller = kernel;
    this.completions = completions;
  }

  async start(input: ShellStartInput, context: ShellCallContext = {}): Promise<ShellStartApplicationResult> {
    const requestedInlineSettleMs = input.inlineSettleMs ?? DEFAULT_INLINE_SETTLE_MS;
    const inlineSettleMs = Math.max(0, Math.min(MAX_INLINE_SETTLE_MS, requestedInlineSettleMs));
    const inlineNote =
      requestedInlineSettleMs > MAX_INLINE_SETTLE_MS
        ? `inlineSettleMs ${requestedInlineSettleMs} clamped to ${MAX_INLINE_SETTLE_MS}; the command keeps its handle if it outlives that window.`
        : undefined;
    const started = await this.controller.start(input);
    const settled = await this.holdForSettle(started, inlineSettleMs, context.signal);
    const reported = settled ?? started;
    let preview: string | undefined;
    let previewTruncated: boolean | undefined;
    if (settled) {
      try {
        const tail = await this.observer.read({ id: settled.id, mode: "tail", lines: 20 });
        preview = tail.text;
        previewTruncated = tail.truncated;
      } catch {
        // The preview is a convenience, not the execution contract.
      }
    }
    const result = {
      ...executionView(reported, settled && preview !== undefined ? { text: preview, truncated: previewTruncated ?? false } : undefined),
      ...(settled ? { settledInline: true } : {}),
      note: inlineNote,
    };
    return {
      result,
      handle: reported,
      settledInline: settled !== undefined,
      inlineSettleMs,
      preview,
      previewTruncated,
    };
  }

  private async holdForSettle(
    started: ShellHandle,
    inlineSettleMs: number,
    signal?: AbortSignal,
  ): Promise<ShellHandle | undefined> {
    // An aborted call must not consume a settle its result may never report.
    if (inlineSettleMs <= 0 || signal?.aborted) return undefined;
    return this.completions.withClaim([started.id], async (ticket) => {
      const outcome = await this.controller.awaitHandles(
        { ids: started.id, waitMs: inlineSettleMs, includeOutputPreview: false },
        signal,
      );
      if (signal?.aborted) return undefined;
      const settled = outcome.outcomes.find((candidate) => candidate.id === started.id);
      if (!settled) return undefined;
      ticket.consume([settled]);
      return settled;
    });
  }

  async wait(input: ShellAwaitParams, context: ShellCallContext = {}): Promise<ShellAwaitApplicationResult> {
    const requestedWaitMs = input.waitMs ?? DEFAULT_WAIT_MS;
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, requestedWaitMs));
    const ids = Array.isArray(input.ids) ? input.ids : [input.ids];
    const outcome = await this.completions.withClaim(ids, async (ticket) => {
      const result = await this.controller.awaitHandles({ ...input, waitMs }, context.signal);
      // An aborted result may never reach the caller, so it is not a delivery.
      if (!context.signal?.aborted) ticket.consume(result.outcomes);
      return result;
    });

    const clampNote = requestedWaitMs > MAX_WAIT_MS ? `waitMs ${requestedWaitMs} clamped to ${MAX_WAIT_MS}.` : undefined;
    const canResumeOnExit =
      (input.until?.kind ?? "exit") === "exit" &&
      outcome.stillRunning.length > 0 &&
      outcome.stillRunning.every(
        (handle) =>
          handle.scope === "session" &&
          handle.notifyOnCompletion !== false &&
          handle.triggerOnCompletion !== false &&
          handle.readyAt === undefined,
      );
    const timeoutNote = outcome.timedOutWaiting
      ? "The wait expired. Nothing was killed. " +
        (canResumeOnExit
          ? "End the turn and let completion delivery resume the work. Do not issue another blocking await for the same work."
          : "No completion event is guaranteed to resume this wait. Report what you observed, and wait again only for an outcome a later action uses.")
      : undefined;
    const note = [outcome.note, clampNote, timeoutNote].filter(Boolean).join(" ") || undefined;
    const previews: ShellOutputPreview[] = [];
    if (input.includeOutputPreview !== false) {
      for (const handle of outcome.outcomes) {
        try {
          const preview = await this.observer.read({ id: handle.id, mode: "tail", lines: 20 });
          previews.push({ id: handle.id, text: preview.text, truncated: preview.truncated });
        } catch {
          // Output previews are optional; the await result is already complete.
        }
      }
    }
    return {
      result: awaitView(outcome, previews, waitMs, note),
      clampNote,
      timeoutNote,
      previews,
    };
  }

  read(input: ShellReadParams, context: ShellCallContext = {}): Promise<ShellReadResult> {
    return this.observer.read(input, context.signal);
  }

  send(input: ShellSendParams): Promise<ShellSendResult> {
    return this.controller.send(input);
  }

  cancel(input: ShellCancelParams): Promise<ShellCancelResult[]> {
    return this.controller.cancel(input);
  }

  async promote(input: ShellPromoteParams) {
    const handle = await this.controller.promote(input);
    return { result: executionView(handle), handle };
  }

  status(input?: ShellStatusParams): ShellStatusResult {
    return this.observer.status(input);
  }
}
