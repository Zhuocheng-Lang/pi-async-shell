import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyError,
  FALLBACK_WINDOW_MS,
  FrictionObserver,
  fnv1a,
  POLL_THRESHOLD,
  PTY_BLIND_SENDS,
  Ring,
  TRACE_CAPACITY,
} from "../src/feedback/observer.ts";
import type { TraceEntry } from "../src/feedback/types.ts";

/**
 * The four detectors, and the four ordinary situations each one must ignore.
 *
 * Nothing here starts a process or opens a session: the observer is a state
 * machine over observations, so every rule below is one sequence of calls. The
 * negative cases carry the weight. A hard failure that fires on a command
 * exiting 1, a fallback that fires on an ordinary `bash` call, or polling that
 * fires while an agent pages through a finished log would each turn a working
 * session into a prompt nobody asked for.
 */

interface Harness {
  observer: FrictionObserver;
  advance(ms: number): void;
  call(tool: string, toolCallId: string, input?: Record<string, unknown>): void;
  result(
    tool: string,
    toolCallId: string,
    outcome?: {
      input?: Record<string, unknown>;
      isError?: boolean;
      structuredContent?: unknown;
      errorText?: string;
    },
  ): void;
}

function harness(capacity = TRACE_CAPACITY): Harness {
  const clock = { at: 1_000_000 };
  const observer = new FrictionObserver({ now: () => clock.at, capacity });
  return {
    observer,
    advance(ms) {
      clock.at += ms;
    },
    call(tool, toolCallId, input = {}) {
      observer.observeCall({ tool, toolCallId, input });
    },
    result(tool, toolCallId, outcome = {}) {
      observer.observeResult({
        tool,
        toolCallId,
        input: outcome.input ?? {},
        isError: outcome.isError ?? false,
        structuredContent: outcome.structuredContent,
        errorText: outcome.errorText,
      });
    },
  };
}

/** A start whose payload every later assertion may search for. */
const START_INPUT = {
  command: "pnpm test --filter private-app",
  cwd: "/home/example/private-repo",
  env: { OPENAI_API_KEY: "sk-live-123" },
  binding: "pipe",
  scope: "session",
};

function start(h: Harness, handle: string, binding: "pipe" | "pty" = "pipe", callId = "start-1"): void {
  h.call("shell_start", callId, { ...START_INPUT, binding });
  h.result("shell_start", callId, {
    input: { ...START_INPUT, binding },
    structuredContent: {
      id: handle,
      binding,
      status: "running",
      command: START_INPUT.command,
      cwd: START_INPUT.cwd,
    },
  });
}

let readSequence = 0;

/** One `shell_read` whose output must never leave the observer. */
function read(h: Harness, handle: string, status = "running", text = "SECRET OUTPUT sk-live-123"): void {
  const callId = "read-" + ++readSequence;
  const input = { id: handle, stream: "combined", mode: "tail" };
  h.call("shell_read", callId, input);
  h.result("shell_read", callId, {
    input,
    structuredContent: { id: handle, status, text, totalBytes: text.length, truncated: false },
  });
}

function status(h: Harness, handle: string | undefined, running: boolean): void {
  const callId = "status-" + ++readSequence;
  const input = handle === undefined ? {} : { id: handle };
  h.call("shell_status", callId, input);
  h.result("shell_status", callId, {
    input,
    structuredContent: {
      handles: [{ id: handle ?? "sh_1", status: running ? "running" : "completed", binding: "pipe" }],
      running: running ? 1 : 0,
      ready: 0,
      workspaceOwner: true,
    },
  });
}

function send(h: Harness, handle: string, screen: string): void {
  const callId = "send-" + ++readSequence;
  const input = { id: handle, text: "y", keys: ["Enter"] };
  h.call("shell_send", callId, input);
  h.result("shell_send", callId, {
    input,
    structuredContent: { id: handle, wrote: true, screen },
  });
}

function cancel(
  h: Harness,
  handle: string,
  options: { ladder?: "graceful" | "force"; graceMs?: number; durationMs?: number } = {},
): void {
  const callId = "cancel-" + ++readSequence;
  const { durationMs = 0, ...shape } = options;
  const input = { ids: [handle], ...shape };
  h.call("shell_cancel", callId, input);
  h.advance(durationMs);
  h.result("shell_cancel", callId, {
    input,
    structuredContent: { results: [{ id: handle, status: "cancelled", verifiedGone: true }] },
  });
}

function fail(h: Harness, tool: string, callId = "fail-" + ++readSequence, errorText?: string): void {
  const input = { id: "sh_1" };
  h.call(tool, callId, input);
  h.result(tool, callId, { input, isError: true, errorText });
}

// --------------------------------------------------------------- hard failure

test("a shell tool that returns an error is a hard failure", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_send");
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.kind, "hard-failure");
  assert.equal(pending[0]?.tool, "shell_send");
  assert.equal(pending[0]?.evidence.errorKind, "internal", "an unclassified message is internal");
  assert.match(pending[0]?.summary ?? "", /returned an internal error/);
});

test("an unknown handle is classified, not stored", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "await-1", "unknown handle: sh_eo1cv0dj");
  const pending = h.observer.takePending();
  assert.equal(pending[0]?.evidence.errorKind, "unknown-handle");
  assert.match(pending[0]?.summary ?? "", /returned an unknown handle/);
  assert.equal(
    JSON.stringify(h.observer.signals()).includes("sh_eo1cv0dj"),
    false,
    "the handle from the message must not travel",
  );
});

test("the failure classifier covers each closed kind and falls back to internal", () => {
  assert.equal(classifyError("unknown handle: sh_1"), "unknown-handle");
  assert.equal(classifyError("handle sh_1 is not owned by this Pi process (status: running)"), "not-owned");
  assert.equal(classifyError("pi-async-shell has no active session registry; start a Pi session first"), "no-registry");
  assert.equal(classifyError("shell_start requires the workspace writer lock; this process is read-only"), "read-only");
  assert.equal(classifyError("shell_read aborted before opening the log"), "aborted");
  assert.equal(classifyError("invalid shell_await pattern: unterminated group"), "invalid-pattern");
  assert.equal(classifyError("shell_start requires a command"), "invalid-input");
  assert.equal(classifyError("shell_send does not know the key \"F13\""), "invalid-input");
  assert.equal(classifyError("typescript exploded"), "internal");
  assert.equal(classifyError(undefined), "internal");
});

test("a user command exiting non-zero is not a hard failure", () => {
  const h = harness();
  h.observer.beginTurn();
  h.call("shell_start", "start-1", START_INPUT);
  h.result("shell_start", "start-1", {
    input: START_INPUT,
    structuredContent: { id: "sh_1", binding: "pipe", status: "failed", exitCode: 2 },
  });
  assert.deepEqual(h.observer.takePending(), []);
  assert.equal(h.observer.trace()[0]?.result.status, "failed", "the outcome is still traced");
});

test("a failing bash call is not a shell hard failure", () => {
  const h = harness();
  h.observer.beginTurn();
  h.call("bash", "bash-1", { command: "false" });
  h.result("bash", "bash-1", { isError: true });
  assert.deepEqual(h.observer.takePending(), []);
});

test("one tool failing twice in one turn stays one signal, and another tool adds one", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  fail(h, "shell_read");
  assert.equal(h.observer.takePending().length, 1);
  fail(h, "shell_status");
  assert.equal(h.observer.takePending().length, 2);
});

// --------------------------------------------------------------- bash fallback

test("a successful retry of the failed tool is a recovery, not a fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "await-1");
  status(h, "sh_1", true);
  // The agent found the real handle and the same tool then succeeded.
  h.call("shell_await", "await-2", { ids: "sh_1", waitMs: 50_000 });
  h.result("shell_await", "await-2", {
    input: { ids: "sh_1" },
    structuredContent: { settled: true, outcomes: [{ id: "sh_1", status: "completed" }], stillRunning: [] },
  });
  h.advance(28_500);
  h.call("bash", "bash-1", { command: "grep -n something README.md" });
  const pending = h.observer.takePending();
  assert.equal(pending.find((event) => event.kind === "bash-fallback"), undefined, "the failure was already answered");
  assert.equal(pending[0]?.resolved, true, "and the signal says the agent answered it");
});

test("a second failure of the same tool reopens the signal a retry resolved", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "fail-1");
  h.call("shell_await", "ok-1", { ids: "sh_1" });
  h.result("shell_await", "ok-1", { input: { ids: "sh_1" }, structuredContent: { settled: true } });
  assert.equal(h.observer.takePending()[0]?.resolved, true);
  fail(h, "shell_await", "fail-2");
  assert.equal(h.observer.takePending()[0]?.resolved, false, "one open failure keeps the signal open");
  assert.equal(h.observer.takePending().length, 1, "and it is still one signal for this turn");
});

test("a repeated failure prints the classification that is still open", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "fail-1", "unknown handle: sh_1");
  fail(h, "shell_await", "fail-2", "typescript exploded");
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1, "one signal per tool and turn");
  assert.equal(pending[0]?.evidence.errorKind, "internal", "the evidence describes the open failure");
  assert.match(pending[0]?.summary ?? "", /returned an internal error/);
  assert.equal(pending[0]?.resolved, false);
  assert.deepEqual(pending[0]?.trace, [1, 2], "and names the row that is still open");
});

test("two tools that fail in one turn can both recover", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "fail-a");
  fail(h, "shell_read", "fail-b");
  h.call("shell_await", "ok-a", { ids: "sh_1" });
  h.result("shell_await", "ok-a", { input: { ids: "sh_1" }, structuredContent: { settled: true } });
  h.call("shell_read", "ok-b", { id: "sh_1" });
  h.result("shell_read", "ok-b", { input: { id: "sh_1" }, structuredContent: { status: "completed" } });
  const pending = h.observer.takePending();
  assert.deepEqual(
    pending.map((event) => event.resolved),
    [true, true],
    "resolution is per tool: a marker remembers only the last failure",
  );
});

test("each bash call names its own row while another is still pending", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "fail-a");
  h.call("bash", "bash-1", { command: "pnpm test" });
  fail(h, "shell_read", "fail-b");
  h.call("bash", "bash-2", { command: "pnpm lint" });
  h.result("bash", "bash-1", {});
  h.result("bash", "bash-2", {});
  const fallbacks = h.observer.takePending().filter((event) => event.kind === "bash-fallback");
  assert.deepEqual(
    fallbacks.map((event) => event.trace),
    [[1, 3], [2, 4]],
    "an unresolved call must not lose its anchor to the next one",
  );
});

test("a signal's row outlives the ring that dropped it", () => {
  const h = harness(3);
  h.observer.beginTurn();
  fail(h, "shell_await", "fail-1");
  for (let index = 0; index < 3; index += 1) status(h, "sh_1", true);
  assert.deepEqual(
    h.observer.trace().map((row) => row.index),
    [1, 2, 3, 4],
    "three rows fit the ring; the anchored row comes back",
  );
  assert.deepEqual(h.observer.signals()[0]?.trace, [1]);
});

test("a different tool succeeding does not clear the failure marker", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read", "read-fail");
  status(h, "sh_1", true);
  h.call("bash", "bash-1", { command: "pnpm test" });
  const fallback = h.observer.takePending().find((event) => event.kind === "bash-fallback");
  assert.ok(fallback, "shell_read was never retried, so the synchronous call is still the evidence");
});

test("a failure marker does not survive the turn that produced it", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await");
  h.observer.beginTurn();
  h.call("bash", "bash-1", { command: "pnpm test" });
  const fallbacks = h.observer.takePending().filter((event) => event.kind === "bash-fallback");
  assert.deepEqual(fallbacks, [], "the next turn's bash call answers a new decision");
});

test("bash after a shell failure is a fallback, with the gap it took", () => {
  const h = harness();
  h.observer.beginTurn();
  h.call("shell_await", "await-1", { ids: "sh_1", waitMs: 30_000 });
  h.result("shell_await", "await-1", { input: { ids: "sh_1" }, isError: true });
  h.advance(1_200);
  h.call("bash", "bash-1", { command: "pnpm test" });
  const pending = h.observer.takePending();
  const fallback = pending.find((event) => event.kind === "bash-fallback");
  assert.ok(fallback, "the fallback must be reported");
  assert.equal(fallback.evidence.after, "failure");
  assert.equal(fallback.evidence.gapMs, 1_200);
});

test("a fallback names the bash row itself, not the row after its call", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await");
  h.call("bash", "bash-1", { command: "pnpm test" });
  // Another tool's result lands between the bash call and the bash result.
  status(h, "sh_1", true);
  h.result("bash", "bash-1", {});
  const fallback = h.observer.takePending().find((event) => event.kind === "bash-fallback");
  assert.deepEqual(fallback?.trace, [1, 3], "row 2 belongs to shell_status, not to the bash call");
});

test("a fallback names the failing row and the bash row", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await");
  h.call("bash", "bash-1", { command: "pnpm test" });
  h.result("bash", "bash-1", {});
  const fallback = h.observer.takePending().find((event) => event.kind === "bash-fallback");
  assert.deepEqual(fallback?.trace, [1, 2], "the signal points at its own evidence");
});

test("#15/#16 verified cleanup followed by unrelated bash stays silent", () => {
  for (const gap of [17, 962]) {
    const h = harness();
    h.observer.beginTurn();
    const input = { ids: "sh_1", until: { kind: "output", stream: "ptyView" } };
    h.call("shell_await", "wait", input);
    h.result("shell_await", "wait", {
      input,
      structuredContent: { matched: { line: "private" }, settled: false, waitMs: 50000 },
    });
    cancel(h, "sh_1", { ladder: gap === 17 ? "force" : "graceful" });
    h.advance(gap);
    runBash(h, 75);
    assert.deepEqual(h.observer.takePending(), []);
    assert.deepEqual(h.observer.trace()[0]?.result, { patternMatched: true, settled: false, waitedMs: 50000 });
    assert.deepEqual(h.observer.trace()[1]?.result, { cancelledCount: 1, verifiedGoneCount: 1, leakedCount: 0 });
  }
});

test("failed containment retains fallback evidence but never process IDs", () => {
  const h = harness();
  h.observer.beginTurn();
  const input = { ids: "sh_1" };
  h.call("shell_cancel", "cancel", input);
  h.result("shell_cancel", "cancel", {
    input,
    structuredContent: { results: [{ status: "cancelled", verifiedGone: false, leaked: [123456] }] },
  });
  runBash(h, 10);
  assert.deepEqual(h.observer.trace()[0]?.result, { cancelledCount: 1, verifiedGoneCount: 0, leakedCount: 1 });
  assert.equal(h.observer.takePending()[0]?.kind, "bash-fallback");
});

test("a standalone bash call is not a fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  h.call("bash", "bash-1", { command: "ls" });
  h.result("bash", "bash-1", {});
  h.call("bash", "bash-2", { command: "pwd" });
  assert.deepEqual(h.observer.takePending(), []);
});

test("bash outside the fallback window is not a fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  h.observer.markPrompted(h.observer.takePending().map((event) => event.id));
  h.advance(FALLBACK_WINDOW_MS + 1);
  h.call("bash", "bash-1", { command: "pnpm test" });
  assert.deepEqual(h.observer.takePending(), []);
});

test("the fallback window includes its exact boundary", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  h.observer.markPrompted(h.observer.takePending().map((event) => event.id));
  h.advance(FALLBACK_WINDOW_MS);
  h.call("bash", "bash-1", { command: "pnpm test" });
  const fallback = h.observer.takePending().find((event) => event.kind === "bash-fallback");
  assert.ok(fallback);
  assert.equal(fallback.evidence.gapMs, FALLBACK_WINDOW_MS);
});

test("a fallback marker is consumed by one bash call", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  h.call("bash", "bash-1", { command: "pnpm test" });
  h.observer.beginTurn();
  h.call("bash", "bash-2", { command: "pnpm test" });
  const fallbacks = h.observer.takePending().filter((event) => event.kind === "bash-fallback");
  assert.equal(fallbacks.length, 1);
});

// -------------------------------------------------------------------- polling

test("three unchanged live inspections of one handle are possible polling", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  assert.deepEqual(h.observer.takePending(), [], "two inspections are not yet a pattern");
  read(h, "sh_1");
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.kind, "polling");
  assert.equal(pending[0]?.evidence.count, POLL_THRESHOLD);
});

test("a growing log resets both reads and status checks", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  status(h, "sh_1", true);
  read(h, "sh_1", "running", "first");
  read(h, "sh_1", "running", "first\nsecond");
  status(h, "sh_1", true);
  status(h, "sh_1", true);
  assert.deepEqual(h.observer.takePending(), []);
});

test("mixed live inspections name each tool and stay a possible pattern", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  status(h, "sh_1", true);
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.kind, "polling");
  assert.deepEqual(pending[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
});

test("shell_status without an id counts as one inspection of every handle", () => {
  const h = harness();
  h.observer.beginTurn();
  status(h, undefined, true);
  status(h, undefined, true);
  status(h, undefined, true);
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.tool, "shell_status");
});

test("an await between inspections resets the count", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  h.call("shell_await", "await-1", { ids: "sh_1", waitMs: 30_000 });
  read(h, "sh_1");
  assert.deepEqual(h.observer.takePending(), [], "the third inspection came after an await");
  read(h, "sh_1");
  read(h, "sh_1");
  assert.equal(h.observer.takePending().length, 1);
});

test("a send between inspections resets the polling count", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  read(h, "sh_1");
  read(h, "sh_1");
  h.call("shell_send", "send-reset", { id: "sh_1", text: "next" });
  read(h, "sh_1");
  read(h, "sh_1");
  assert.deepEqual(h.observer.takePending(), []);
  read(h, "sh_1");
  assert.equal(h.observer.takePending()[0]?.kind, "polling");
});

test("an offset page resets an earlier tail-inspection streak", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  const input = { id: "sh_1", mode: "offset", byteOffset: 200 };
  h.call("shell_read", "page-reset", input);
  h.result("shell_read", "page-reset", {
    input,
    structuredContent: { id: "sh_1", status: "running" },
  });
  read(h, "sh_1");
  read(h, "sh_1");
  assert.deepEqual(h.observer.takePending(), []);
  read(h, "sh_1");
  assert.equal(h.observer.takePending()[0]?.evidence.count, POLL_THRESHOLD);
});

test("paging through a finished log is not polling", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1", "completed");
  read(h, "sh_1", "completed");
  read(h, "sh_1", "completed");
  assert.deepEqual(h.observer.takePending(), []);
});

test("inspections of different handles do not accumulate", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  start(h, "sh_2", "pipe", "start-2");
  read(h, "sh_1");
  read(h, "sh_2");
  read(h, "sh_1");
  read(h, "sh_2");
  assert.deepEqual(h.observer.takePending(), []);
});

test("a second polling episode in a later turn is a second signal", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  read(h, "sh_1");
  assert.equal(h.observer.takePending().length, 1);
  h.observer.beginTurn();
  read(h, "sh_1");
  assert.equal(h.observer.takePending().length, 1, "one inspection in a new turn is not a new episode");
  read(h, "sh_1");
  read(h, "sh_1");
  const pending = h.observer.takePending();
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[1]?.evidence, { count: 3, readCount: 3, statusCount: 0 });
});

test("paging a live log with offsets is addressing content, not polling", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  for (const lineOffset of [1, 200, 400, 600]) {
    const callId = "page-" + lineOffset;
    const input = { id: "sh_1", mode: "offset", lineOffset, lines: 200 };
    h.call("shell_read", callId, input);
    h.result("shell_read", callId, {
      input,
      structuredContent: { id: "sh_1", status: "running", text: "SECRET OUTPUT", truncated: false },
    });
  }
  assert.deepEqual(h.observer.takePending(), []);
});

test("a static log alternating tail and head reads still reports polling", () => {
  const h = harness();
  h.observer.beginTurn();
  const views = ["tail", "head", "tail", "head", "tail"] as const;
  for (const [index, mode] of views.entries()) {
    const callId = "alternating-" + index;
    const input = { id: "sh_1", stream: "combined", mode };
    const range =
      mode === "tail"
        ? { startLine: 20, endLine: 40, startByte: 300, endByte: 500, nextLine: 41, nextByte: 500 }
        : { startLine: 1, endLine: 10, startByte: 0, endByte: 120, nextLine: 11, nextByte: 120 };
    h.call("shell_read", callId, input);
    h.result("shell_read", callId, {
      input,
      structuredContent: {
        id: "sh_1",
        status: "running",
        stream: "combined",
        text: "static",
        truncated: mode === "tail",
        range,
      },
    });
  }
  const pending = h.observer.takePending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.kind, "polling");
  assert.equal(pending[0]?.evidence.count, POLL_THRESHOLD);
});

test("real log growth stays progress for tail reads and status byte counts", () => {
  const h = harness();
  h.observer.beginTurn();
  const tail = (callId: string, endByte: number) => {
    const input = { id: "sh_1", stream: "combined", mode: "tail" };
    h.call("shell_read", callId, input);
    h.result("shell_read", callId, {
      input,
      structuredContent: {
        id: "sh_1",
        status: "running",
        stream: "combined",
        text: "growing",
        truncated: false,
        range: { startLine: 1, endLine: 3, startByte: 0, endByte, nextLine: 4, nextByte: endByte },
      },
    });
  };
  const statusWithBytes = (callId: string, combined: number) => {
    const input = { id: "sh_1" };
    h.call("shell_status", callId, input);
    h.result("shell_status", callId, {
      input,
      structuredContent: {
        handles: [
          {
            id: "sh_1",
            status: "running",
            bytes: { stdout: combined, stderr: 0, combined, capReached: false },
          },
        ],
        running: 1,
        ready: 0,
        workspaceOwner: true,
      },
    });
  };
  tail("grow-1", 100);
  tail("grow-2", 200);
  statusWithBytes("grow-status-1", 200);
  statusWithBytes("grow-status-2", 300);
  statusWithBytes("grow-status-3", 300);
  assert.deepEqual(h.observer.takePending(), []);
  // Without growth resets these same status reads would have reached three
  // unchanged inspections and reported polling earlier.
  statusWithBytes("grow-status-4", 300);
  assert.deepEqual(h.observer.takePending(), []);
  statusWithBytes("grow-status-5", 300);
  assert.equal(h.observer.takePending()[0]?.kind, "polling");
});

test("a single deliberate inspection is never a signal", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  status(h, "sh_1", true);
  assert.deepEqual(h.observer.takePending(), []);
});

// --------------------------------------------------------------- pty blindness

test("repeated sends that left the screen unchanged and ended in a cancel are pty blindness", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "Loading... 0%");
  send(h, "sh_1", "Loading... 0%");
  assert.deepEqual(h.observer.takePending(), [], "the cancel is what closes the story");
  cancel(h, "sh_1");
  const pending = h.observer.takePending().filter((event) => event.kind === "pty-blindness");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.evidence.count, PTY_BLIND_SENDS);
  assert.equal(pending[0]?.evidence.screenChanged, false);
});

test("pty evidence counts only the latest unchanged run after the screen advances", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "Loading 10%");
  send(h, "sh_1", "Loading 40%");
  send(h, "sh_1", "Loading 40%");
  cancel(h, "sh_1");
  const event = h.observer.takePending().find((candidate) => candidate.kind === "pty-blindness");
  assert.ok(event);
  assert.equal(event.evidence.count, 2, "the earlier advancing send is not unchanged evidence");
  assert.match(event.summary, /^2 shell_send calls/);
});

test("a new pty episode after cancel does not reuse the previous screen digest", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "same");
  send(h, "sh_1", "same");
  cancel(h, "sh_1");
  h.observer.beginTurn();
  send(h, "sh_1", "same");
  send(h, "sh_1", "same");
  cancel(h, "sh_1");
  const events = h.observer.takePending().filter((candidate) => candidate.kind === "pty-blindness");
  assert.equal(events.length, 2);
  assert.equal(events[1]?.evidence.count, 2);
});

test("a screen that advances between sends is a normal interactive session", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "Loading... 10%");
  send(h, "sh_1", "Loading... 40%");
  cancel(h, "sh_1");
  assert.deepEqual(h.observer.takePending().filter((event) => event.kind === "pty-blindness"), []);
});

test("one send and a cancel is not repeated interaction", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "same");
  cancel(h, "sh_1");
  assert.deepEqual(h.observer.takePending().filter((event) => event.kind === "pty-blindness"), []);
});

test("unchanged sends with no cancel are not reported on their own", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  send(h, "sh_1", "same");
  send(h, "sh_1", "same");
  send(h, "sh_1", "same");
  assert.deepEqual(h.observer.takePending().filter((event) => event.kind === "pty-blindness"), []);
});

// --------------------------------------------------------------------- buffer

test("the trace is a bounded ring: the newest rows survive, in order", () => {
  const h = harness(8);
  h.observer.beginTurn();
  for (let index = 0; index < 20; index += 1) {
    h.call("bash", "bash-" + index, { command: "true" });
    h.result("bash", "bash-" + index, {});
  }
  const trace = h.observer.trace();
  assert.equal(trace.length, 8);
  assert.equal(trace[0]?.index, 13);
  assert.equal(trace.at(-1)?.index, 20);
});

test("Ring overwrites the oldest value and keeps capacity", () => {
  const ring = new Ring<number>(3);
  ring.push(1);
  ring.push(2);
  ring.push(3);
  ring.push(4);
  assert.deepEqual(ring.toArray(), [2, 3, 4]);
  assert.equal(ring.size, 3);
  ring.clear();
  assert.deepEqual(ring.toArray(), []);
});

test("the trace keeps shape flags and never the payload that produced them", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1");
  read(h, "sh_1");
  const trace = h.observer.trace();
  const serialized = JSON.stringify(trace);
  for (const payload of [
    "pnpm test --filter private-app",
    "/home/example/private-repo",
    "sk-live-123",
    "SECRET OUTPUT",
  ]) {
    assert.equal(serialized.includes(payload), false, "the trace leaked: " + payload);
  }
  assert.deepEqual(Object.keys(trace[0]?.shape ?? {}).sort(), ["binding", "scope"]);
  assert.equal(trace[0]?.shape.binding, "pipe");
  assert.equal(trace[1]?.shape.mode, "tail");
  assert.equal(trace[1]?.result.status, "running");
});

test("every tool reduces its own numeric and enum shapes to bounded values", () => {
  const h = harness();
  h.observer.beginTurn();
  const startInput = {
    binding: "pty",
    scope: "workspace",
    timeoutSeconds: 90_000,
    inlineSettleMs: 10_001,
    command: "secret",
  };
  h.call("shell_start", "shape-start", startInput);
  h.result("shell_start", "shape-start", { input: startInput });
  const awaitInput = {
    ids: Array.from({ length: 20 }, (_, index) => "sh_" + index),
    mode: "any",
    until: { kind: "output", pattern: "secret", stream: "stderr" },
    waitMs: 600_001,
  };
  h.call("shell_await", "shape-await", awaitInput);
  h.result("shell_await", "shape-await", { input: awaitInput });
  const readInput = { id: "sh_1", mode: "grep", pattern: "secret", stream: "ptyView" };
  h.call("shell_read", "shape-read", readInput);
  h.result("shell_read", "shape-read", { input: readInput });
  const sendInput = { id: "sh_1", settleMs: 10_001, text: "secret" };
  h.call("shell_send", "shape-send", sendInput);
  h.result("shell_send", "shape-send", { input: sendInput });
  const cancelInput = { ids: "sh_1", ladder: "force", graceMs: 30_001 };
  h.call("shell_cancel", "shape-cancel", cancelInput);
  h.result("shell_cancel", "shape-cancel", { input: cancelInput });

  const shapes = h.observer.trace().map((entry) => entry.shape);
  assert.deepEqual(shapes[0], { binding: "pty", scope: "workspace", timeoutSeconds: 86_400, inlineSettleMs: 10_000 });
  assert.deepEqual(shapes[1], { mode: "any", until: "output", stream: "stderr", waitMs: 600_000, hasRegex: true, ids: 16 });
  assert.deepEqual(shapes[2], { mode: "grep", stream: "ptyView", hasRegex: true, ids: 1 });
  assert.deepEqual(shapes[3], { settleMs: 10_000, ids: 1 });
  assert.deepEqual(shapes[4], { ladder: "force", graceMs: 30_000, ids: 1 });
  assert.equal(JSON.stringify(shapes).includes("secret"), false);
});

test("the observer keeps only allowlisted result enums and booleans", () => {
  const h = harness();
  const input = { ids: "sh_1" };
  h.call("shell_await", "result-shape", input);
  h.result("shell_await", "result-shape", {
    input,
    structuredContent: {
      settled: false,
      status: "running",
      exitSource: "last-command",
      truncated: true,
      stdout: "secret output",
    },
  });
  assert.deepEqual(h.observer.trace()[0]?.result, {
    status: "running",
    exitSource: "last-command",
    truncated: true,
    settled: false,
  });
});

test("a wait's own facts are kept: what it got, whether it expired, and how much settled", () => {
  const h = harness();
  h.observer.beginTurn();
  const input = { ids: "sh_1", waitMs: 55_000 };
  h.call("shell_await", "await-1", input);
  h.result("shell_await", "await-1", {
    input,
    structuredContent: {
      settled: false,
      timedOutWaiting: true,
      waitMs: 50_000,
      outcomes: [],
      stillRunning: [{ id: "sh_1", status: "running" }],
    },
  });
  assert.deepEqual(h.observer.trace()[0]?.result, {
    settled: false,
    timedOutWaiting: true,
    waitedMs: 50_000,
    waitClamped: true,
    outcomeCount: 0,
    stillRunningCount: 1,
  });
});

test("mode all is a real read mode and reaches the trace", () => {
  const h = harness();
  h.observer.beginTurn();
  const input = { id: "sh_1", mode: "all", lines: 40 };
  h.call("shell_read", "read-all", input);
  h.result("shell_read", "read-all", { input, structuredContent: { id: "sh_1", status: "completed" } });
  assert.equal(h.observer.trace()[0]?.shape.mode, "all");
});

test("a pattern wait records that a regex was used, not the regex", () => {
  const h = harness();
  h.observer.beginTurn();
  const input = { ids: "sh_1", until: { kind: "output", pattern: "SECRET_[A-Z]+", stream: "stdout" } };
  h.call("shell_await", "await-1", input);
  h.result("shell_await", "await-1", { input, structuredContent: { settled: true } });
  const shape = h.observer.trace()[0]?.shape ?? {};
  assert.equal(shape.hasRegex, true);
  assert.equal(shape.until, "output");
  assert.equal(shape.stream, "stdout");
  assert.equal(JSON.stringify(shape).includes("SECRET_"), false);
});

// ----------------------------------------------------------------------- turn

test("a signal recorded in an aborted turn is dropped, not asked about", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  assert.equal(h.observer.takePending().length, 1);
  h.observer.discardTurn();
  assert.deepEqual(h.observer.takePending(), []);
  assert.equal(h.observer.signals().length, 1, "the signal stays readable for a manual report");
  h.call("bash", "bash-1", { command: "x" });
  assert.deepEqual(h.observer.takePending(), [], "the aborted turn left no fallback marker behind");
});

test("pending signals from an earlier turn survive the next turn boundary", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  h.observer.beginTurn();
  assert.equal(h.observer.takePending().length, 1);
});

test("markPrompted clears only the signals it names", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  fail(h, "shell_status");
  const first = h.observer.takePending()[0];
  h.observer.markPrompted([first?.id ?? ""]);
  const remaining = h.observer.takePending();
  assert.equal(remaining.length, 1);
  assert.notEqual(remaining[0]?.id, first?.id);
});

test("bash alone never marks the extension as used", () => {
  const h = harness();
  assert.equal(h.observer.usedShellTools, false);
  h.call("bash", "bash-1", { command: "true" });
  h.result("bash", "bash-1", {});
  assert.equal(h.observer.usedShellTools, false);
  h.call("shell_status", "status-1", {});
  h.result("shell_status", "status-1", { structuredContent: { handles: [] } });
  assert.equal(h.observer.usedShellTools, true);
});

test("reset forgets the session", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_read");
  h.observer.reset();
  assert.deepEqual(h.observer.takePending(), []);
  assert.deepEqual(h.observer.trace(), []);
  assert.equal(h.observer.turn, 0);
  assert.equal(h.observer.usedShellTools, false);
});

test("fnv1a separates two screens and matches known vectors", () => {
  assert.equal(fnv1a("same"), fnv1a("same"));
  assert.notEqual(fnv1a("Loading 1%"), fnv1a("Loading 2%"));
  assert.equal(fnv1a(""), "811c9dc5");
  assert.equal(fnv1a("hello"), "4f9f2cab");
});

test("trace entries carry a duration measured from the call", () => {
  const h = harness();
  h.call("bash", "bash-1", { command: "sleep 1" });
  h.advance(1_234);
  h.result("bash", "bash-1", {});
  const entry: TraceEntry | undefined = h.observer.trace()[0];
  assert.equal(entry?.durationMs, 1_234);
});

// ------------------------------------------- reported issue regression sequences

/** A live read with the exact view and byte count from a reported sequence. */
function readView(
  h: Harness,
  options: { mode?: "tail" | "all"; stream?: "combined" | "stdout" | "ptyView"; totalBytes?: number } = {},
): void {
  const { mode = "tail", stream, totalBytes = 100 } = options;
  const callId = "issue-read-" + ++readSequence;
  const input = { id: "sh_1", mode, ...(stream === undefined ? {} : { stream }) };
  h.call("shell_read", callId, input);
  h.result("shell_read", callId, {
    input,
    structuredContent: { id: "sh_1", status: "running", totalBytes },
  });
}

/** An await that reached its own deadline while the handle stayed live. */
function expireAwait(h: Harness, waitMs = 50_000, pattern = true): void {
  const callId = "issue-await-" + ++readSequence;
  const waitedMs = Math.min(waitMs, 50_000);
  const input = {
    ids: "sh_1",
    waitMs,
    ...(pattern ? { until: { kind: "output", pattern: "done", stream: "combined" } } : {}),
  };
  h.call("shell_await", callId, input);
  h.advance(waitedMs);
  h.result("shell_await", callId, {
    input,
    structuredContent: {
      settled: false,
      timedOutWaiting: true,
      waitMs: waitedMs,
      outcomes: [],
      stillRunning: [{ id: "sh_1", status: "running" }],
    },
  });
}

/** A successful same-tool retry, used to resolve an earlier await failure. */
function succeedAwait(h: Harness): void {
  const callId = "issue-await-ok-" + ++readSequence;
  const input = { ids: "sh_1", waitMs: 50_000 };
  h.call("shell_await", callId, input);
  h.result("shell_await", callId, {
    input,
    structuredContent: { settled: true, outcomes: [{ id: "sh_1", status: "completed" }], stillRunning: [] },
  });
}

/** Complete a synchronous call after its reported duration. */
function runBash(h: Harness, durationMs = 0, isError = false): void {
  const callId = "issue-bash-" + ++readSequence;
  const input = { command: "private command" };
  h.call("bash", callId, input);
  h.advance(durationMs);
  h.result("bash", callId, { input, isError });
}

test("#2 two successful shell_await retries resolve the failure and suppress bash fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  fail(h, "shell_await", "issue-2-failed-await", "unknown handle: sh_old");
  status(h, "sh_1", true);
  succeedAwait(h);
  succeedAwait(h);
  h.advance(28_500);
  runBash(h);

  const signals = h.observer.signals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.kind, "hard-failure");
  assert.equal(signals[0]?.evidence.errorKind, "unknown-handle");
  assert.equal(signals[0]?.resolved, true);
  assert.equal(signals.some((event) => event.kind === "bash-fallback"), false);
});

test("#3 log growth resets polling while unchanged bytes still trigger it", () => {
  const growing = harness();
  growing.observer.beginTurn();
  readView(growing, { totalBytes: 100 });
  readView(growing, { totalBytes: 200 });
  status(growing, "sh_1", true);
  expireAwait(growing, 50_000, false);
  assert.deepEqual(growing.observer.signals(), []);
  assert.equal(growing.observer.trace().at(-1)?.result.timedOutWaiting, true);

  const unchanged = harness();
  unchanged.observer.beginTurn();
  readView(unchanged, { totalBytes: 100 });
  readView(unchanged, { totalBytes: 100 });
  status(unchanged, "sh_1", true);
  const signals = unchanged.observer.signals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.kind, "polling");
  assert.deepEqual(signals[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[0]?.trace, [1, 3]);
});

test("#4 read status read follows byte growth across surrounding expired waits", () => {
  const unchanged = harness();
  unchanged.observer.beginTurn();
  expireAwait(unchanged, 45_000, false);
  readView(unchanged, { totalBytes: 100 });
  status(unchanged, "sh_1", true);
  readView(unchanged, { totalBytes: 100 });
  expireAwait(unchanged, 50_000, false);
  const signals = unchanged.observer.signals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.kind, "polling");
  assert.deepEqual(signals[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[0]?.trace, [2, 4]);
  assert.equal(unchanged.observer.trace()[0]?.result.waitedMs, 45_000);
  assert.equal(unchanged.observer.trace().at(-1)?.result.waitedMs, 50_000);

  const growing = harness();
  growing.observer.beginTurn();
  expireAwait(growing, 45_000, false);
  readView(growing, { totalBytes: 100 });
  status(growing, "sh_1", true);
  readView(growing, { totalBytes: 200 });
  assert.deepEqual(growing.observer.signals(), []);
});

test("#5 graceful cleanup alone does not imply fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  cancel(h, "sh_1", { ladder: "graceful", graceMs: 1_000, durationMs: 1_100 });
  h.advance(10);
  runBash(h, 31_600);

  assert.deepEqual(h.observer.signals(), []);
  assert.equal(h.observer.trace()[1]?.durationMs, 31_600);
});

test("#6 polling counts tail default and stdout views together before a 9ms cancel fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  expireAwait(h, 240_000, false);
  readView(h, { totalBytes: 100 });
  status(h, "sh_1", true);
  readView(h, { stream: "stdout", totalBytes: 100 });
  cancel(h, "sh_1", { ladder: "force", durationMs: 50 });
  h.advance(9);
  runBash(h, 88_000);

  const signals = h.observer.signals();
  assert.deepEqual(signals.map((event) => event.kind), ["polling", "bash-fallback"]);
  assert.deepEqual(signals[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[0]?.trace, [2, 4]);
  assert.deepEqual(signals[1]?.evidence, { after: "cancelled", gapMs: 9 });
  assert.deepEqual(signals[1]?.trace, [5, 6]);
  assert.equal(h.observer.trace()[3]?.shape.stream, "stdout");
});

test("#7 polling counts tail and all views together before a 2ms force-cancel fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  readView(h, { totalBytes: 100 });
  status(h, "sh_1", true);
  readView(h, { mode: "all", totalBytes: 100 });
  cancel(h, "sh_1", { ladder: "force", durationMs: 69 });
  h.advance(2);
  runBash(h, 296_000);

  const signals = h.observer.signals();
  assert.deepEqual(signals.map((event) => event.kind), ["polling", "bash-fallback"]);
  assert.deepEqual(signals[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[0]?.trace, [1, 3]);
  assert.deepEqual(signals[1]?.evidence, { after: "cancelled", gapMs: 2 });
  assert.deepEqual(signals[1]?.trace, [4, 5]);
  assert.equal(signals[0]?.turn, 1);
  assert.equal(signals[1]?.turn, 1);
  assert.equal(h.observer.trace()[2]?.shape.mode, "all");
});

test("#8 repeated expired pattern waits stay silent because an await resets the polling count", () => {
  const h = harness();
  h.observer.beginTurn();
  for (let index = 0; index < 6; index += 1) expireAwait(h);

  assert.deepEqual(h.observer.signals(), []);
  assert.equal(h.observer.trace().length, 6);
  for (const row of h.observer.trace()) {
    assert.equal(row.result.settled, false);
    assert.equal(row.result.timedOutWaiting, true);
    assert.equal(row.result.waitedMs, 50_000);
    assert.equal(row.result.outcomeCount, 0);
    assert.equal(row.result.stillRunningCount, 1);
  }
});

test("#8 cancel followed by bash after 4.7s retains fallback evidence after expired waits", () => {
  const h = harness();
  h.observer.beginTurn();
  expireAwait(h);
  expireAwait(h);
  runBash(h, 17);
  cancel(h, "sh_1", { durationMs: 3_100 });
  h.advance(4_700);
  runBash(h, 60_000, true);

  const signals = h.observer.signals();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.kind, "bash-fallback");
  assert.deepEqual(signals[0]?.evidence, { after: "cancelled", gapMs: 4_700 });
  assert.deepEqual(signals[0]?.trace, [4, 5]);
  assert.equal(h.observer.trace().at(-1)?.durationMs, 60_000);
  assert.equal(h.observer.trace().at(-1)?.result.isError, true);
});

test("#9 invalid pattern and repeated ptyView reads produce hard failure and polling", () => {
  const h = harness();
  h.observer.beginTurn();
  start(h, "sh_1", "pty");
  const input = {
    ids: "sh_1",
    waitMs: 30_000,
    until: { kind: "output", pattern: "(", stream: "ptyView" },
  };
  h.call("shell_await", "issue-9-invalid-pattern", input);
  h.result("shell_await", "issue-9-invalid-pattern", {
    input,
    isError: true,
    errorText: "invalid shell_await pattern: Invalid regular expression: /(/: Unterminated group",
  });
  status(h, "sh_1", true);
  readView(h, { mode: "all", stream: "ptyView", totalBytes: 100 });
  readView(h, { mode: "all", stream: "ptyView", totalBytes: 100 });
  send(h, "sh_1", "recovered screen");

  const signals = h.observer.signals();
  assert.deepEqual(signals.map((event) => event.kind), ["hard-failure", "polling"]);
  assert.equal(signals[0]?.evidence.errorKind, "invalid-pattern");
  assert.notEqual(signals[0]?.resolved, true);
  assert.deepEqual(signals[0]?.trace, [2]);
  assert.deepEqual(signals[1]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[1]?.trace, [3, 5]);
  assert.equal(h.observer.trace()[1]?.shape.stream, "ptyView");
  assert.equal(h.observer.trace()[1]?.shape.until, "output");
  assert.equal(h.observer.trace()[1]?.shape.hasRegex, true);
});

test("#13 same-view inspections and a second cancel reproduce polling and 5ms fallback", () => {
  const h = harness();
  h.observer.beginTurn();
  status(h, "sh_1", true);
  readView(h, { stream: "combined", totalBytes: 100 });
  runBash(h, 31);
  readView(h, { stream: "combined", totalBytes: 100 });
  cancel(h, "sh_1", { ladder: "graceful", graceMs: 1_000, durationMs: 1_000 });
  h.advance(5);
  runBash(h, 526_000);

  const signals = h.observer.signals();
  assert.deepEqual(signals.map((event) => event.kind), ["polling", "bash-fallback"]);
  assert.deepEqual(signals[0]?.evidence, { count: 3, readCount: 2, statusCount: 1 });
  assert.deepEqual(signals[0]?.trace, [1, 4]);
  assert.deepEqual(signals[1]?.evidence, { after: "cancelled", gapMs: 5 });
  assert.deepEqual(signals[1]?.trace, [5, 6]);
  assert.equal(signals[0]?.turn, 1);
  assert.equal(signals[1]?.turn, 1);
});

test("#13 a cancel fallback marker does not cross a turn boundary", () => {
  const h = harness();
  h.observer.beginTurn();
  cancel(h, "sh_1", { ladder: "graceful", graceMs: 1_000, durationMs: 1_000 });
  h.observer.beginTurn();
  runBash(h, 16, true);
  assert.deepEqual(h.observer.signals(), []);
});
