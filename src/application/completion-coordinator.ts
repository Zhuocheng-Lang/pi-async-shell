// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { CompletionRecord, ShellHandle } from "../core/types.ts";
import type { ShellCompletionPort } from "./types.ts";

/** The notification lifecycle is orthogonal to process lifecycle and readiness. */
export type CompletionDeliveryState = "unreported" | "held" | "pending" | "consumed" | "delivered";

export interface CompletionCoordinatorOptions {
  /** Called when a record newly enters the outbox. The host owns only timer policy. */
  onPending?: () => void;
}

/**
 * A serializable reload checkpoint. Open tool calls do not survive an activation,
 * so claims deliberately do not appear here: held records recover as pending.
 */
export interface CompletionCoordinatorSnapshot {
  records: CompletionRecord[];
  states: [string, CompletionDeliveryState][];
  pending: string[];
}

/** Stable within one durable execution; suitable for host delivery diagnostics. */
export function completionDeliveryId(record: CompletionRecord): string {
  return `${record.id}:${record.endedAt}`;
}

/**
 * Owns wait claims, completion consumption and the notification outbox.
 *
 * Consumption is idempotent and suppresses every later notification. Delivery is
 * optimistic while the host send is in flight; a synchronous host failure can
 * restore that batch. A crash between host acceptance and this state transition
 * is not a distributed transaction, so cross-process exactly-once is not claimed.
 */
export class CompletionCoordinator implements ShellCompletionPort {
  private readonly onPending?: () => void;
  private readonly claims = new Map<string, number>();
  private readonly records = new Map<string, CompletionRecord>();
  private readonly states = new Map<string, CompletionDeliveryState>();
  private pending: string[] = [];

  constructor(options: CompletionCoordinatorOptions = {}) {
    this.onPending = options.onPending;
  }

  claimSettles(ids: string[]): void {
    for (const id of ids) this.claims.set(id, (this.claims.get(id) ?? 0) + 1);
  }

  consumeSettles(handles: ShellHandle[], consumed: Set<string>): void {
    for (const handle of handles) {
      consumed.add(handle.id);
      this.states.set(handle.id, "consumed");
      this.records.delete(handle.id);
      this.pending = this.pending.filter((id) => id !== handle.id);
    }
  }

  releaseSettles(ids: string[], consumed: Set<string>): void {
    for (const id of ids) {
      const count = this.claims.get(id) ?? 0;
      if (count > 1) {
        this.claims.set(id, count - 1);
        continue;
      }
      this.claims.delete(id);
      if (!consumed.has(id) && this.states.get(id) === "held") this.publish(id);
    }
  }

  /** The single Kernel-to-delivery entry point. Duplicate settles are idempotent. */
  settle(handle: ShellHandle, record: CompletionRecord): void {
    const current = this.stateOf(record.id);
    if (current !== "unreported") return;
    if (handle.consumedByAwait || handle.notifyOnCompletion === false) return;
    this.records.set(record.id, record);
    if ((this.claims.get(record.id) ?? 0) > 0) this.states.set(record.id, "held");
    else this.publish(record.id);
  }

  private publish(id: string): void {
    // restoreDelivery deliberately moves an optimistic delivered state back to
    // pending; every other caller has already excluded a consumed result.
    if (this.stateOf(id) === "consumed") return;
    if (!this.records.has(id)) return;
    this.states.set(id, "pending");
    if (!this.pending.includes(id)) this.pending.push(id);
    this.onPending?.();
  }

  pendingRecords(): CompletionRecord[] {
    return this.pending.flatMap((id) => {
      const record = this.records.get(id);
      return record && this.stateOf(id) === "pending" ? [record] : [];
    });
  }

  /**
   * Select one coalesced host batch. Busy running agents exclude delivery=settle;
   * idle and settle-boundary callers include it. Selection marks the batch
   * delivered so another waiter or timer cannot send it concurrently.
   */
  takePending(options: { includeSettle?: boolean } = {}): CompletionRecord[] {
    const includeSettle = options.includeSettle !== false;
    const selected = this.pendingRecords().filter((record) => includeSettle || record.delivery !== "settle");
    if (selected.length === 0) return [];
    const ids = new Set(selected.map((record) => record.id));
    this.pending = this.pending.filter((id) => !ids.has(id));
    for (const record of selected) {
      this.states.set(record.id, "delivered");
      // States are the ledger that keeps duplicate settles idempotent; the
      // full record is needed only while it can still be published.
      this.records.delete(record.id);
    }
    return selected;
  }

  /**
   * Claim durable workspace records recovered at session start. The durable
   * execution id and completion timestamp form the same delivery identity as a
   * live settle. A failed host send can use restoreDelivery to reach the outbox.
   */
  takeRecovered(records: CompletionRecord[]): CompletionRecord[] {
    const selected: CompletionRecord[] = [];
    for (const record of records) {
      const current = this.stateOf(record.id);
      if (current === "consumed" || current === "delivered") continue;
      // adoptWorkspace may emit the same record as a live settle before the
      // recovery scan reaches it. Claim that Pending/Held record instead of
      // filtering it out and losing the workspace recovery message.
      this.pending = this.pending.filter((id) => id !== record.id);
      this.records.delete(record.id);
      this.states.set(record.id, "delivered");
      selected.push(record);
    }
    return selected;
  }

  /** Restore only records still owned by the failed delivery, not a later consume. */
  restoreDelivery(records: CompletionRecord[]): void {
    for (const record of records) {
      if (this.stateOf(record.id) !== "delivered") continue;
      this.records.set(record.id, record);
      this.publish(record.id);
    }
  }

  /** Abort every waiter at an activation boundary without touching executions. */
  releaseAllClaims(): void {
    this.claims.clear();
    for (const [id, state] of this.states) {
      if (state === "held") this.publish(id);
    }
  }

  stateOf(id: string): CompletionDeliveryState {
    return this.states.get(id) ?? "unreported";
  }

  snapshot(): CompletionCoordinatorSnapshot {
    return {
      records: [...this.records.values()],
      states: [...this.states.entries()],
      pending: [...this.pending],
    };
  }

  static restore(
    snapshot: CompletionCoordinatorSnapshot,
    options: CompletionCoordinatorOptions = {},
  ): CompletionCoordinator {
    const coordinator = new CompletionCoordinator(options);
    for (const record of snapshot.records) coordinator.records.set(record.id, record);
    const pending = new Set<string>();
    for (const [id, state] of snapshot.states) {
      if (state === "held" || state === "pending") {
        if (coordinator.records.has(id)) pending.add(id);
        coordinator.states.set(id, "pending");
      } else if (state === "consumed" || state === "delivered") {
        coordinator.states.set(id, state);
      }
    }
    for (const id of snapshot.pending) {
      if (coordinator.records.has(id) && coordinator.stateOf(id) !== "consumed" && coordinator.stateOf(id) !== "delivered") {
        pending.add(id);
        coordinator.states.set(id, "pending");
      }
    }
    coordinator.pending = [...pending].filter((id) => coordinator.stateOf(id) === "pending");
    return coordinator;
  }
}
