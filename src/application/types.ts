// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type {
  ShellAwaitParams,
  ShellAwaitResult,
  ShellCancelParams,
  ShellCancelResult,
  ShellHandle,
  ShellPromoteParams,
  ShellReadParams,
  ShellReadResult,
  ShellSendParams,
  ShellSendResult,
  ShellStartParams,
  ShellStartResult,
  ShellStatusParams,
  ShellStatusResult,
} from "../core/types.ts";

/**
 * The Kernel operations the Application needs. ShellRegistry satisfies this
 * interface structurally; tests can supply an in-memory implementation without
 * creating a Pi session or loading a host API.
 */
export interface ShellKernel {
  start(params: ShellStartParams): Promise<ShellHandle>;
  awaitHandles(
    params: ShellAwaitParams,
    signal?: AbortSignal,
    options?: { consumeSettles?: boolean },
  ): Promise<ShellAwaitResult>;
  read(params: ShellReadParams, signal?: AbortSignal): Promise<ShellReadResult>;
  send(params: ShellSendParams): Promise<ShellSendResult>;
  cancel(params: ShellCancelParams): Promise<ShellCancelResult[]>;
  promote(params: ShellPromoteParams): Promise<ShellHandle>;
  status(params?: ShellStatusParams): ShellStatusResult;
}

/**
 * The Adapter's current completion-delivery boundary. Phase 2 moves the calls,
 * not the delivery model. Phase 3 can replace this port with a coordinator.
 */
export interface ShellCompletionPort {
  claimSettles(ids: string[]): void;
  consumeSettles(handles: ShellHandle[], consumed: Set<string>): void;
  releaseSettles(ids: string[], consumed: Set<string>): void;
}

/** Host-neutral per-call context. Aborting a call never cancels the execution. */
export interface ShellCallContext {
  signal?: AbortSignal;
}

export interface ShellStartInput extends ShellStartParams {
  inlineSettleMs?: number;
}

export interface ShellOutputPreview {
  id: string;
  text: string;
}

/** Data the Pi Adapter needs to render the unchanged shell_start result. */
export interface ShellStartApplicationResult {
  result: ShellStartResult;
  handle: ShellHandle;
  settledInline: boolean;
  inlineSettleMs: number;
  preview?: string;
}

export interface ShellAwaitApplicationResult {
  result: ShellAwaitResult & { waitMs: number };
  clampNote?: string;
  timeoutNote?: string;
  previews: ShellOutputPreview[];
}
