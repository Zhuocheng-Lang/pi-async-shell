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
  ShellStatusParams,
  ShellStatusResult,
} from "../core/types.ts";

export interface ShellObservationPort {
  read(params: ShellReadParams, signal?: AbortSignal): Promise<ShellReadResult>;
  status(params?: ShellStatusParams): ShellStatusResult;
}

export interface ShellControlPort {
  start(params: ShellStartParams): Promise<ShellHandle>;
  awaitHandles(
    params: ShellAwaitParams,
    signal?: AbortSignal,
    options?: { consumeSettles?: boolean },
  ): Promise<ShellAwaitResult>;
  send(params: ShellSendParams): Promise<ShellSendResult>;
  cancel(params: ShellCancelParams): Promise<ShellCancelResult[]>;
  promote(params: ShellPromoteParams): Promise<ShellHandle>;
}

export interface ShellKernel extends ShellObservationPort, ShellControlPort {}

export interface ShellCompletionPort {
  claimSettles(ids: string[]): void;
  consumeSettles(handles: ShellHandle[], consumed: Set<string>): void;
  releaseSettles(ids: string[], consumed: Set<string>): void;
  withClaim<T>(ids: string[], fn: (ticket: { consume(handles: ShellHandle[]): void }) => Promise<T> | T): Promise<T>;
}

export interface ShellCallContext {
  signal?: AbortSignal;
}

export interface ShellStartInput extends ShellStartParams {
  inlineSettleMs?: number;
}

export interface ShellOutputPreview {
  id: string;
  text: string;
  truncated: boolean;
}

export interface ExecutionView {
  id: string;
  name: string;
  status: ShellHandle["status"];
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  output?: string;
  truncated?: boolean;
  ready?: boolean;
}

export interface ShellStartView extends ExecutionView {
  settledInline?: boolean;
  note?: string;
}

export interface ShellAwaitView {
  condition: "exit" | "ready" | "output";
  settled: boolean;
  timedOutWaiting: boolean;
  waitMs: number;
  matched?: { id: string; line: string; byteOffset: number };
  outcomes: ExecutionView[];
  stillRunning: ExecutionView[];
  note?: string;
}

export interface ShellStartApplicationResult {
  result: ShellStartView;
  handle: ShellHandle;
  settledInline: boolean;
  inlineSettleMs: number;
  preview?: string;
  previewTruncated?: boolean;
}

export interface ShellAwaitApplicationResult {
  result: ShellAwaitView;
  clampNote?: string;
  timeoutNote?: string;
  previews: ShellOutputPreview[];
}

export interface ShellPromoteApplicationResult {
  result: ExecutionView;
  handle: ShellHandle;
}
