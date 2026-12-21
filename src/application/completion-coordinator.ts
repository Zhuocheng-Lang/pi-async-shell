// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { CompletionRecord, ShellHandle } from "../core/types.ts";
import type { ShellCompletionPort } from "./types.ts";

export type CompletionDeliveryState = "unreported" | "held" | "pending" | "consumed" | "delivered";

export interface CompletionState {
  readonly claims: ReadonlyMap<string, number>;
  readonly records: ReadonlyMap<string, CompletionRecord>;
  readonly states: ReadonlyMap<string, CompletionDeliveryState>;
  readonly pending: readonly string[];
}

export type CompletionEvent =
  | { readonly type: "claim"; readonly ids: readonly string[] }
  | { readonly type: "consume"; readonly ids: readonly string[] }
  | { readonly type: "settle"; readonly handle: ShellHandle; readonly record: CompletionRecord }
  | { readonly type: "release"; readonly ids: readonly string[]; readonly consumed: ReadonlySet<string> }
  | { readonly type: "release-all" }
  | { readonly type: "take-pending"; readonly includeSettle: boolean }
  | { readonly type: "take-recovered"; readonly records: readonly CompletionRecord[] }
  | { readonly type: "restore-delivery"; readonly records: readonly CompletionRecord[] }
  | { readonly type: "restore"; readonly snapshot: CompletionCoordinatorSnapshot };

export type CompletionEffect =
  | { readonly type: "schedule"; readonly id: string }
  | { readonly type: "selected"; readonly records: readonly CompletionRecord[] };

export interface CompletionCoordinatorOptions {
  onPending?: () => void;
}

export interface CompletionCoordinatorSnapshot {
  records: CompletionRecord[];
  states: [string, CompletionDeliveryState][];
  pending: string[];
}

export function completionDeliveryId(record: CompletionRecord): string {
  return `${record.id}:${record.endedAt}`;
}

export function emptyCompletionState(): CompletionState {
  return { claims: new Map(), records: new Map(), states: new Map(), pending: [] };
}

export function completionStateOf(state: CompletionState, id: string): CompletionDeliveryState {
  return state.states.get(id) ?? "unreported";
}

export function pendingCompletionRecords(state: CompletionState): CompletionRecord[] {
  return state.pending.flatMap((id) => {
    const record = state.records.get(id);
    return record && completionStateOf(state, id) === "pending" ? [record] : [];
  });
}

export function reduceCompletion(
  current: CompletionState,
  event: CompletionEvent,
): { state: CompletionState; effects: CompletionEffect[] } {
  const claims = new Map(current.claims);
  const records = new Map(current.records);
  const states = new Map(current.states);
  let pending = [...current.pending];
  const effects: CompletionEffect[] = [];
  const stateOf = (id: string): CompletionDeliveryState => states.get(id) ?? "unreported";
  const publish = (id: string): void => {
    if (stateOf(id) === "consumed") return;
    if (!records.has(id)) return;
    states.set(id, "pending");
    if (!pending.includes(id)) pending.push(id);
    effects.push({ type: "schedule", id });
  };

  switch (event.type) {
    case "claim":
      for (const id of event.ids) claims.set(id, (claims.get(id) ?? 0) + 1);
      break;
    case "consume":
      for (const id of event.ids) {
        states.set(id, "consumed");
        records.delete(id);
        pending = pending.filter((pendingId) => pendingId !== id);
      }
      break;
    case "settle": {
      const id = event.record.id;
      if (stateOf(id) !== "unreported") break;
      if (event.handle.consumedByAwait || event.handle.notifyOnCompletion === false) break;
      records.set(id, event.record);
      if ((claims.get(id) ?? 0) > 0) states.set(id, "held");
      else publish(id);
      break;
    }
    case "release":
      for (const id of event.ids) {
        const count = claims.get(id) ?? 0;
        if (count > 1) {
          claims.set(id, count - 1);
          continue;
        }
        claims.delete(id);
        if (!event.consumed.has(id) && stateOf(id) === "held") publish(id);
      }
      break;
    case "release-all":
      claims.clear();
      for (const [id, state] of current.states) {
        if (state === "held") publish(id);
      }
      break;
    case "take-pending": {
      const selected = pendingCompletionRecords(current).filter(
        (record) => event.includeSettle || record.delivery !== "settle",
      );
      if (selected.length === 0) break;
      const ids = new Set(selected.map((record) => record.id));
      pending = pending.filter((id) => !ids.has(id));
      for (const record of selected) {
        states.set(record.id, "delivered");
        records.delete(record.id);
      }
      effects.push({ type: "selected", records: selected });
      break;
    }
    case "take-recovered": {
      const selected: CompletionRecord[] = [];
      for (const record of event.records) {
        const currentState = stateOf(record.id);
        if (currentState === "consumed" || currentState === "delivered") continue;
        pending = pending.filter((id) => id !== record.id);
        records.delete(record.id);
        states.set(record.id, "delivered");
        selected.push(record);
      }
      if (selected.length > 0) effects.push({ type: "selected", records: selected });
      break;
    }
    case "restore-delivery":
      for (const record of event.records) {
        if (stateOf(record.id) !== "delivered") continue;
        records.set(record.id, record);
        publish(record.id);
      }
      break;
    case "restore": {
      const snapshot = event.snapshot;
      const restoredRecords = new Map<string, CompletionRecord>();
      for (const record of snapshot.records) restoredRecords.set(record.id, record);
      const restoredStates = new Map<string, CompletionDeliveryState>();
      const restoredPending = new Set<string>();
      const restoredStateOf = (id: string): CompletionDeliveryState => restoredStates.get(id) ?? "unreported";
      for (const [id, state] of snapshot.states) {
        if (state === "held" || state === "pending") {
          if (restoredRecords.has(id)) restoredPending.add(id);
          restoredStates.set(id, "pending");
        } else if (state === "consumed" || state === "delivered") {
          restoredStates.set(id, state);
        }
      }
      for (const id of snapshot.pending) {
        if (
          restoredRecords.has(id) &&
          restoredStateOf(id) !== "consumed" &&
          restoredStateOf(id) !== "delivered"
        ) {
          restoredPending.add(id);
          restoredStates.set(id, "pending");
        }
      }
      return {
        state: {
          claims: new Map(),
          records: restoredRecords,
          states: restoredStates,
          pending: [...restoredPending].filter((id) => restoredStateOf(id) === "pending"),
        },
        effects: [],
      };
    }
    default:
      return assertNever(event);
  }

  return { state: { claims, records, states, pending }, effects };
}

function assertNever(value: never): never {
  throw new Error(`unknown completion event: ${JSON.stringify(value)}`);
}

export class CompletionCoordinator implements ShellCompletionPort {
  private readonly onPending?: () => void;
  private state: CompletionState = emptyCompletionState();

  constructor(options: CompletionCoordinatorOptions = {}) {
    this.onPending = options.onPending;
  }

  private dispatch(event: CompletionEvent): CompletionEffect[] {
    const reduced = reduceCompletion(this.state, event);
    this.state = reduced.state;
    for (const effect of reduced.effects) {
      if (effect.type === "schedule") this.onPending?.();
    }
    return reduced.effects;
  }

  claimSettles(ids: string[]): void {
    this.dispatch({ type: "claim", ids });
  }

  async withClaim<T>(
    ids: string[],
    fn: (ticket: { consume(handles: ShellHandle[]): void }) => Promise<T> | T,
  ): Promise<T> {
    this.claimSettles(ids);
    const consumed = new Set<string>();
    try {
      return await fn({ consume: (handles) => this.consumeSettles(handles, consumed) });
    } finally {
      this.releaseSettles(ids, consumed);
    }
  }

  consumeSettles(handles: ShellHandle[], consumed: Set<string>): void {
    for (const handle of handles) consumed.add(handle.id);
    this.dispatch({ type: "consume", ids: handles.map((handle) => handle.id) });
  }

  releaseSettles(ids: string[], consumed: Set<string>): void {
    this.dispatch({ type: "release", ids, consumed });
  }

  settle(handle: ShellHandle, record: CompletionRecord): void {
    this.dispatch({ type: "settle", handle, record });
  }

  pendingRecords(): CompletionRecord[] {
    return pendingCompletionRecords(this.state);
  }

  takePending(options: { includeSettle?: boolean } = {}): CompletionRecord[] {
    const effects = this.dispatch({
      type: "take-pending",
      includeSettle: options.includeSettle !== false,
    });
    const selected = effects.find(
      (effect): effect is Extract<CompletionEffect, { type: "selected" }> =>
        effect.type === "selected",
    );
    return selected ? [...selected.records] : [];
  }

  takeRecovered(records: CompletionRecord[]): CompletionRecord[] {
    const effects = this.dispatch({ type: "take-recovered", records });
    const selected = effects.find(
      (effect): effect is Extract<CompletionEffect, { type: "selected" }> =>
        effect.type === "selected",
    );
    return selected ? [...selected.records] : [];
  }

  restoreDelivery(records: CompletionRecord[]): void {
    this.dispatch({ type: "restore-delivery", records });
  }

  releaseAllClaims(): void {
    this.dispatch({ type: "release-all" });
  }

  stateOf(id: string): CompletionDeliveryState {
    return completionStateOf(this.state, id);
  }

  snapshot(): CompletionCoordinatorSnapshot {
    return {
      records: [...this.state.records.values()],
      states: [...this.state.states.entries()],
      pending: [...this.state.pending],
    };
  }

  static restore(
    snapshot: CompletionCoordinatorSnapshot,
    options: CompletionCoordinatorOptions = {},
  ): CompletionCoordinator {
    const coordinator = new CompletionCoordinator(options);
    coordinator.state = reduceCompletion(emptyCompletionState(), {
      type: "restore",
      snapshot,
    }).state;
    return coordinator;
  }
}
