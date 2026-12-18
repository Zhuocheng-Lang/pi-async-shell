import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";

import {
  CompletionCoordinator,
  completionDeliveryId,
  emptyCompletionState,
  reduceCompletion,
  type CompletionDeliveryState,
  type CompletionEffect,
  type CompletionEvent,
} from "../src/application/completion-coordinator.ts";
import type { CompletionRecord, ShellHandle, ShellStatus } from "../src/core/types.ts";

function handle(id: string, status: ShellStatus = "completed", extra: Partial<ShellHandle> = {}): ShellHandle {
  return {
    id,
    name: id,
    command: "echo test",
    cwd: "/tmp",
    scope: "session",
    binding: "pipe",
    status,
    startedAt: 1,
    endedAt: status === "running" ? undefined : 2,
    exitCode: status === "completed" ? 0 : null,
    log: { dir: `/tmp/${id}`, stdout: "stdout", stderr: "stderr", combined: "combined" },
    bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
    notifyOnCompletion: true,
    triggerOnCompletion: true,
    ...extra,
  };
}

function record(id: string, extra: Partial<CompletionRecord> = {}): CompletionRecord {
  return {
    id,
    name: id,
    status: "completed",
    exitCode: 0,
    scope: "session",
    binding: "pipe",
    startedAt: 1,
    endedAt: 2,
    durationMs: 1,
    log: { dir: `/tmp/${id}`, stdout: "stdout", stderr: "stderr", combined: "combined" },
    bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
    triggerOnCompletion: true,
    delivery: "steer",
    ...extra,
  };
}

function settle(coordinator: CompletionCoordinator, id: string, extra: Partial<CompletionRecord> = {}): void {
  coordinator.settle(handle(id), record(id, extra));
}

function consume(coordinator: CompletionCoordinator, ids: string[]): Set<string> {
  const consumed = new Set<string>();
  coordinator.consumeSettles(ids.map((id) => handle(id)), consumed);
  return consumed;
}

test("an inline or terminal wait consumes a held settle without a notification", () => {
  for (const ids of [["sh_inline"], ["sh_terminal"]]) {
    let scheduled = 0;
    const coordinator = new CompletionCoordinator({ onPending: () => { scheduled += 1; } });
    coordinator.claimSettles(ids);
    settle(coordinator, ids[0]!);
    assert.equal(coordinator.stateOf(ids[0]!), "held");
    assert.equal(scheduled, 0);
    const consumed = consume(coordinator, ids);
    coordinator.releaseSettles(ids, consumed);
    assert.equal(coordinator.stateOf(ids[0]!), "consumed");
    assert.deepEqual(coordinator.takePending(), []);
    assert.equal(scheduled, 0);
  }
});

test("an aborted wait releases its held settle exactly once", () => {
  let scheduled = 0;
  const coordinator = new CompletionCoordinator({ onPending: () => { scheduled += 1; } });
  coordinator.claimSettles(["sh_abort"]);
  settle(coordinator, "sh_abort");
  coordinator.releaseSettles(["sh_abort"], new Set());
  assert.equal(coordinator.stateOf("sh_abort"), "pending");
  assert.equal(scheduled, 1);
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_abort"]);
  assert.equal(coordinator.stateOf("sh_abort"), "delivered");
  coordinator.releaseSettles(["sh_abort"], new Set());
  assert.deepEqual(coordinator.takePending(), []);
});

test("two waiters cannot steal, lose, or duplicate one settle", () => {
  const coordinator = new CompletionCoordinator();
  coordinator.claimSettles(["sh_shared"]);
  coordinator.claimSettles(["sh_shared"]);
  settle(coordinator, "sh_shared");

  const first = consume(coordinator, ["sh_shared"]);
  coordinator.releaseSettles(["sh_shared"], first);
  assert.equal(coordinator.stateOf("sh_shared"), "consumed");
  assert.deepEqual(coordinator.takePending(), []);

  coordinator.releaseSettles(["sh_shared"], new Set());
  assert.equal(coordinator.stateOf("sh_shared"), "consumed");
  assert.deepEqual(coordinator.takePending(), []);
});

test("releasing one of two unreported waiters leaves the settle held for the other", () => {
  const coordinator = new CompletionCoordinator();
  coordinator.claimSettles(["sh_shared"]);
  coordinator.claimSettles(["sh_shared"]);
  settle(coordinator, "sh_shared");
  coordinator.releaseSettles(["sh_shared"], new Set());
  assert.equal(coordinator.stateOf("sh_shared"), "held");
  assert.deepEqual(coordinator.takePending(), []);
  coordinator.releaseSettles(["sh_shared"], new Set());
  assert.equal(coordinator.stateOf("sh_shared"), "pending");
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_shared"]);
});

test("mode any consumes only its outcomes and leaves a sibling pending", () => {
  const coordinator = new CompletionCoordinator();
  coordinator.claimSettles(["sh_first", "sh_second"]);
  settle(coordinator, "sh_first");
  settle(coordinator, "sh_second");
  const consumed = consume(coordinator, ["sh_first"]);
  coordinator.releaseSettles(["sh_first", "sh_second"], consumed);
  assert.equal(coordinator.stateOf("sh_first"), "consumed");
  assert.equal(coordinator.stateOf("sh_second"), "pending");
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_second"]);
});

test("a tool result withdraws an already queued completion before delivery", () => {
  const coordinator = new CompletionCoordinator();
  settle(coordinator, "sh_queued");
  assert.equal(coordinator.stateOf("sh_queued"), "pending");
  consume(coordinator, ["sh_queued"]);
  assert.equal(coordinator.stateOf("sh_queued"), "consumed");
  assert.deepEqual(coordinator.takePending(), []);
});

test("a busy flush leaves settle-delivery records queued and coalesces the rest", () => {
  const coordinator = new CompletionCoordinator();
  settle(coordinator, "sh_steer");
  settle(coordinator, "sh_settle", { delivery: "settle" });
  settle(coordinator, "sh_steer_2");
  assert.deepEqual(coordinator.takePending({ includeSettle: false }).map((item) => item.id), ["sh_steer", "sh_steer_2"]);
  assert.deepEqual(coordinator.takePending({ includeSettle: false }), []);
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_settle"]);
});

test("a failed host send restores its batch without resurrecting consumed records", () => {
  const coordinator = new CompletionCoordinator();
  settle(coordinator, "sh_retry");
  settle(coordinator, "sh_consumed");
  const batch = coordinator.takePending();
  assert.equal(batch.length, 2);
  consume(coordinator, ["sh_consumed"]);
  coordinator.restoreDelivery(batch);
  assert.equal(coordinator.stateOf("sh_retry"), "pending");
  assert.equal(coordinator.stateOf("sh_consumed"), "consumed");
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_retry"]);
});

test("notification opt-out and kernel consumption never enter the outbox", () => {
  const coordinator = new CompletionCoordinator();
  coordinator.settle(handle("sh_quiet", "completed", { notifyOnCompletion: false }), record("sh_quiet"));
  coordinator.settle(handle("sh_already", "completed", { consumedByAwait: true }), record("sh_already"));
  assert.equal(coordinator.stateOf("sh_quiet"), "unreported");
  assert.equal(coordinator.stateOf("sh_already"), "unreported");
  assert.deepEqual(coordinator.takePending(), []);
});

test("reload recovery aborts claims, preserves consumed and delivered ids, and uses stable delivery ids", () => {
  const coordinator = new CompletionCoordinator();
  coordinator.claimSettles(["sh_held"]);
  settle(coordinator, "sh_held");
  settle(coordinator, "sh_pending");
  settle(coordinator, "sh_delivered");
  coordinator.takePending({ includeSettle: true });
  // Requeue one record so the snapshot contains pending, held and delivered states.
  coordinator.restoreDelivery([record("sh_pending")]);
  consume(coordinator, ["sh_consumed"]);
  settle(coordinator, "sh_consumed");

  const snapshot = coordinator.snapshot();
  const recovered = CompletionCoordinator.restore(snapshot);
  assert.equal(recovered.stateOf("sh_held"), "pending");
  assert.equal(recovered.stateOf("sh_pending"), "pending");
  assert.equal(recovered.stateOf("sh_delivered"), "delivered");
  assert.equal(recovered.stateOf("sh_consumed"), "consumed");
  assert.deepEqual(recovered.takePending().map((item) => item.id).sort(), ["sh_held", "sh_pending"]);
  assert.equal(completionDeliveryId(record("sh_held")), "sh_held:2");
});

test("workspace recovery claims each durable delivery once and restores a failed send", () => {
  const coordinator = new CompletionCoordinator();
  const recovered = record("sh_workspace", { scope: "workspace" });
  assert.deepEqual(coordinator.takeRecovered([recovered]), [recovered]);
  assert.deepEqual(coordinator.takeRecovered([recovered]), []);
  assert.equal(coordinator.stateOf(recovered.id), "delivered");
  coordinator.restoreDelivery([recovered]);
  assert.equal(coordinator.stateOf(recovered.id), "pending");
  assert.deepEqual(coordinator.takePending().map((item) => item.id), [recovered.id]);
});

test("workspace recovery claims a record adoption already queued as a settle", () => {
  const coordinator = new CompletionCoordinator();
  const recovered = record("sh_adopted", { scope: "workspace" });
  coordinator.settle(handle(recovered.id, "completed", { scope: "workspace" }), recovered);
  assert.equal(coordinator.stateOf(recovered.id), "pending");
  assert.deepEqual(coordinator.takeRecovered([recovered]), [recovered]);
  assert.equal(coordinator.stateOf(recovered.id), "delivered");
  assert.deepEqual(coordinator.takePending(), []);
});

test("delivered and consumed records leave the snapshot while their states remain", () => {
  const coordinator = new CompletionCoordinator();
  settle(coordinator, "sh_consumed");
  consume(coordinator, ["sh_consumed"]);
  settle(coordinator, "sh_delivered");
  assert.equal(coordinator.takePending().length, 1);
  assert.equal(coordinator.stateOf("sh_consumed"), "consumed");
  assert.equal(coordinator.stateOf("sh_delivered"), "delivered");

  const snapshot = coordinator.snapshot();
  assert.deepEqual(snapshot.records, [], "only publishable records stay in the snapshot");
  assert.deepEqual(snapshot.pending, []);
  // A duplicate settle or recovery scan cannot replay a pruned record.
  settle(coordinator, "sh_consumed");
  settle(coordinator, "sh_delivered");
  assert.deepEqual(coordinator.takeRecovered([record("sh_consumed"), record("sh_delivered")]), []);
  assert.deepEqual(coordinator.takePending(), []);

  const restored = CompletionCoordinator.restore(snapshot);
  assert.equal(restored.stateOf("sh_consumed"), "consumed");
  assert.equal(restored.stateOf("sh_delivered"), "delivered");
  assert.deepEqual(restored.takePending(), []);
});

test("random settle, claim, consume, release, abort, delivery and recovery sequences preserve ownership", () => {
  const ids = ["sh_a", "sh_b", "sh_c"];
  const action = fc.record({
    kind: fc.constantFrom("claim", "settle", "consume", "release", "abort", "take", "fail", "recover"),
    id: fc.constantFrom(...ids),
    waiter: fc.constantFrom("w1", "w2"),
  });
  fc.assert(fc.property(fc.array(action, { maxLength: 80 }), (actions) => {
    let coordinator = new CompletionCoordinator();
    const settled = new Set<string>();
    const consumedByTool = new Set<string>();
    const consumedByWaiter = new Map([["w1", new Set<string>()], ["w2", new Set<string>()]]);

    for (const action of actions) {
      const waiterConsumed = consumedByWaiter.get(action.waiter)!;
      if (action.kind === "claim") coordinator.claimSettles([action.id]);
      if (action.kind === "settle") {
        settle(coordinator, action.id);
        settled.add(action.id);
      }
      if (action.kind === "consume" && settled.has(action.id)) {
        coordinator.consumeSettles([handle(action.id)], waiterConsumed);
        consumedByTool.add(action.id);
      }
      if (action.kind === "release") coordinator.releaseSettles([action.id], waiterConsumed);
      if (action.kind === "abort") {
        for (const id of ids) coordinator.releaseSettles([id], waiterConsumed);
        waiterConsumed.clear();
      }
      if (action.kind === "take") {
        for (const item of coordinator.takePending()) {
          assert.equal(consumedByTool.has(item.id), false, "a consumed result was notified later");
        }
      }
      if (action.kind === "fail") coordinator.restoreDelivery(coordinator.takePending());
      if (action.kind === "recover") coordinator = CompletionCoordinator.restore(coordinator.snapshot());

      const pending = coordinator.pendingRecords();
      assert.equal(new Set(pending.map((item) => item.id)).size, pending.length, "duplicate outbox row");
      for (const item of pending) assert.equal(coordinator.stateOf(item.id), "pending");
      for (const id of consumedByTool) assert.notEqual(coordinator.stateOf(id), "pending");
    }

    coordinator.releaseAllClaims();
    coordinator.takePending();
    assert.deepEqual(coordinator.pendingRecords(), []);
    for (const id of settled) {
      const state: CompletionDeliveryState = coordinator.stateOf(id);
      assert.ok(state === "consumed" || state === "delivered", `${id} was lost in ${state}`);
    }
  }), { numRuns: 300 });
});

test("withClaim releases a held settle when the leased callback throws", async () => {
  let scheduled = 0;
  const coordinator = new CompletionCoordinator({ onPending: () => { scheduled += 1; } });
  await assert.rejects(
    coordinator.withClaim(["sh_throw"], async () => {
      settle(coordinator, "sh_throw");
      assert.equal(coordinator.stateOf("sh_throw"), "held");
      assert.equal(scheduled, 0);
      throw new Error("waiter failed");
    }),
    /waiter failed/,
  );
  assert.equal(coordinator.stateOf("sh_throw"), "pending");
  assert.equal(scheduled, 1);
  assert.deepEqual(coordinator.takePending().map((item) => item.id), ["sh_throw"]);
});

test("withClaim keeps a consumed result consumed and silent when the callback throws", async () => {
  let scheduled = 0;
  const coordinator = new CompletionCoordinator({ onPending: () => { scheduled += 1; } });
  await assert.rejects(
    coordinator.withClaim(["sh_consumed_throw"], async (ticket) => {
      settle(coordinator, "sh_consumed_throw");
      ticket.consume([handle("sh_consumed_throw")]);
      throw new Error("after consume");
    }),
    /after consume/,
  );
  assert.equal(coordinator.stateOf("sh_consumed_throw"), "consumed");
  assert.equal(scheduled, 0);
  assert.deepEqual(coordinator.takePending(), []);
});

test("reduceCompletion separates transitions and effects along handle-lifecycle state sequences", () => {
  const run = (events: CompletionEvent[]) => {
    let state = emptyCompletionState();
    const effects: CompletionEffect[] = [];
    for (const event of events) {
      const reduced = reduceCompletion(state, event);
      state = reduced.state;
      effects.push(...reduced.effects);
    }
    return { state, effects };
  };

  // A wait observes the settle: claim -> settle holds it, consume reports it
  // once in the tool result, and no host delivery is scheduled.
  const observed = run([
    { type: "claim", ids: ["sh_observed"] },
    { type: "settle", handle: handle("sh_observed"), record: record("sh_observed") },
  ]);
  assert.equal(observed.state.states.get("sh_observed"), "held");
  assert.deepEqual(observed.effects, []);
  const consumed = run([
    { type: "claim", ids: ["sh_observed"] },
    { type: "settle", handle: handle("sh_observed"), record: record("sh_observed") },
    { type: "consume", ids: ["sh_observed"] },
  ]);
  assert.equal(consumed.state.states.get("sh_observed"), "consumed");
  assert.deepEqual(consumed.state.pending, []);
  assert.deepEqual(consumed.effects, []);

  // A queued settle publishes once, then delivery moves it to delivered without
  // resurrecting a duplicate completion on a later settle or recovery scan.
  const delivered = run([
    { type: "settle", handle: handle("sh_delivered"), record: record("sh_delivered") },
  ]);
  assert.equal(delivered.state.states.get("sh_delivered"), "pending");
  assert.deepEqual(delivered.effects, [{ type: "schedule", id: "sh_delivered" }]);
  const taken = run([
    { type: "settle", handle: handle("sh_delivered"), record: record("sh_delivered") },
    { type: "take-pending", includeSettle: true },
  ]);
  assert.equal(taken.state.states.get("sh_delivered"), "delivered");
  const selected = taken.effects.find((effect) => effect.type === "selected");
  assert.deepEqual(selected?.records.map((item) => item.id), ["sh_delivered"]);
  const duplicate = run([
    { type: "settle", handle: handle("sh_delivered"), record: record("sh_delivered") },
    { type: "take-pending", includeSettle: true },
    { type: "settle", handle: handle("sh_delivered"), record: record("sh_delivered") },
  ]);
  assert.equal(duplicate.state.states.get("sh_delivered"), "delivered");
  assert.equal(duplicate.effects.filter((effect) => effect.type === "schedule").length, 1);
  const recovered = reduceCompletion(taken.state, {
    type: "take-recovered",
    records: [record("sh_delivered")],
  });
  assert.equal(recovered.state.states.get("sh_delivered"), "delivered");
  assert.deepEqual(recovered.effects, []);

  // Releasing the last claim publishes a held settle, and consuming it before
  // delivery withdraws the queued message.
  const released = run([
    { type: "claim", ids: ["sh_released"] },
    { type: "settle", handle: handle("sh_released"), record: record("sh_released") },
    { type: "release", ids: ["sh_released"], consumed: new Set() },
  ]);
  assert.equal(released.state.states.get("sh_released"), "pending");
  assert.deepEqual(released.effects, [{ type: "schedule", id: "sh_released" }]);
  const withdrawn = run([
    { type: "claim", ids: ["sh_released"] },
    { type: "settle", handle: handle("sh_released"), record: record("sh_released") },
    { type: "release", ids: ["sh_released"], consumed: new Set() },
    { type: "consume", ids: ["sh_released"] },
  ]);
  assert.equal(withdrawn.state.states.get("sh_released"), "consumed");
  assert.deepEqual(withdrawn.state.pending, []);
});
