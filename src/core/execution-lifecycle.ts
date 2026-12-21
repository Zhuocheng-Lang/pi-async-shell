// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ShellStatus, TerminalShellStatus } from "./types.ts";

export type ExecutionStop = "cancel" | "timeout";

export type ExecutionLifecycleState =
  | { readonly phase: "starting" }
  | { readonly phase: "running"; readonly stop?: ExecutionStop }
  | { readonly phase: "settled"; readonly status: TerminalShellStatus };

export type ExecutionLifecycleEvent =
  | { readonly type: "launched" }
  | { readonly type: "adopted" }
  | { readonly type: "cancel-requested" }
  | { readonly type: "timeout-requested" }
  | { readonly type: "settled"; readonly status: TerminalShellStatus };

export function createExecutionLifecycle(): ExecutionLifecycleState {
  return { phase: "starting" };
}

export function transitionExecutionLifecycle(
  current: ExecutionLifecycleState,
  event: ExecutionLifecycleEvent,
): ExecutionLifecycleState {
  switch (event.type) {
    case "launched":
      return current.phase === "starting" ? { phase: "running" } : current;
    case "adopted":
      return current.phase === "starting" ? { phase: "running" } : current;
    case "cancel-requested":
      if (current.phase !== "running" || current.stop === "timeout") return current;
      return { phase: "running", stop: "cancel" };
    case "timeout-requested":
      return current.phase === "running" ? { phase: "running", stop: "timeout" } : current;
    case "settled":
      return current.phase === "settled" ? current : { phase: "settled", status: event.status };
    default:
      return assertNever(event);
  }
}

function assertNever(value: never): never {
  throw new Error(`unknown execution lifecycle event: ${JSON.stringify(value)}`);
}

export function executionLifecycleStatus(state: ExecutionLifecycleState): ShellStatus {
  if (state.phase === "starting") return "starting";
  if (state.phase === "settled") return state.status;
  return state.stop === "timeout" ? "timed-out" : "running";
}

export function isExecutionSettled(
  state: ExecutionLifecycleState,
): state is Extract<ExecutionLifecycleState, { phase: "settled" }> {
  return state.phase === "settled";
}

export function executionStatusForExit(
  state: ExecutionLifecycleState,
  code: number | null,
  signal: string | null,
): TerminalShellStatus {
  if (state.phase === "settled") return state.status;
  if (state.phase === "running" && state.stop === "timeout") return "timed-out";
  if (state.phase === "running" && state.stop === "cancel") return "cancelled";
  if (code === 0 && !signal) return "completed";
  return "failed";
}
