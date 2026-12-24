// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

const HUB_SYMBOL = Symbol.for("pi-async-shell.reload-hub.v1");

export type HandoffState<T = unknown> =
  | { readonly phase: "published"; readonly payload: T; readonly deadline: number }
  | { readonly phase: "claimed"; readonly payload: T }
  | { readonly phase: "discarded" }
  | { readonly phase: "expired" };

export type HandoffEvent =
  | { readonly type: "claim" }
  | { readonly type: "discard" }
  | { readonly type: "expire" };

export interface HandoffSlot {
  key: string;
  state: HandoffState;
  timer?: NodeJS.Timeout;
}

export function transitionHandoff<T>(state: HandoffState<T>, event: HandoffEvent): HandoffState<T> {
  if (state.phase !== "published") return state;
  if (event.type === "claim") return { phase: "claimed", payload: state.payload };
  if (event.type === "discard") return { phase: "discarded" };
  return { phase: "expired" };
}

interface Hub {
  slots: Map<string, HandoffSlot>;
}

function hub(): Hub {
  const globalObject = globalThis as unknown as Record<symbol, Hub | undefined>;
  let existing = globalObject[HUB_SYMBOL];
  if (!existing) {
    existing = { slots: new Map() };
    globalObject[HUB_SYMBOL] = existing;
  }
  return existing;
}

export function handoffKey(pid: number, sessionId: string, cwd: string): string {
  return `${pid}|${sessionId}|${cwd}`;
}

export function publishHandoff(
  key: string,
  payload: unknown,
  ttlMs: number,
  onExpire: () => void,
): void {
  const slots = hub().slots;
  const previous = slots.get(key);
  if (previous?.timer) clearTimeout(previous.timer);
  const slot: HandoffSlot = {
    key,
    state: { phase: "published", payload, deadline: Date.now() + ttlMs },
  };
  slot.timer = setTimeout(() => {
    const current = slots.get(key);
    if (current !== slot) return;
    slot.state = transitionHandoff(slot.state, { type: "expire" });
    slots.delete(key);
    onExpire();
  }, ttlMs);
  slot.timer.unref?.();
  slots.set(key, slot);
}

export function claimHandoff<T>(key: string): T | undefined {
  const slots = hub().slots;
  const slot = slots.get(key);
  if (!slot) return undefined;
  if (slot.state.phase !== "published") return undefined;
  if (slot.state.deadline < Date.now()) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.state = transitionHandoff(slot.state, { type: "expire" });
    slots.delete(key);
    return undefined;
  }
  if (slot.timer) clearTimeout(slot.timer);
  slot.state = transitionHandoff(slot.state, { type: "claim" });
  slots.delete(key);
  return slot.state.phase === "claimed" ? (slot.state.payload as T) : undefined;
}

export function discardHandoff(key: string): void {
  const slots = hub().slots;
  const slot = slots.get(key);
  if (!slot) return;
  if (slot.timer) clearTimeout(slot.timer);
  slot.state = transitionHandoff(slot.state, { type: "discard" });
  slots.delete(key);
}

export function handoffCount(): number {
  return hub().slots.size;
}
