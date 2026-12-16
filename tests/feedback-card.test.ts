import assert from "node:assert/strict";
import { test } from "node:test";
import {
  feedbackIssueUrl,
  formatAnchors,
  formatEvidence,
  formatResult,
  formatShape,
  frictionIssueLabels,
  frictionTitle,
  MAX_OTHER_RUN,
  MAX_SIGNAL_ROWS,
  MAX_TRACE_ROWS,
  MAX_URL_LENGTH,
  renderFeedbackCard,
  REPORT_MARKER,
  selectTrace,
  signalLabels,
  signalSummary,
  TRACE_TAIL_ROWS,
} from "../src/feedback/card.ts";
import type {
  FeedbackEnvironment,
  FrictionEvent,
  TraceEntry,
  TraceResult,
  TraceShape,
} from "../src/feedback/types.ts";

/**
 * The card, and the property that matters more than its wording.
 *
 * The card is the only artefact this package sends off the machine, so these
 * tests are written as an adversary: a trace entry and a signal whose fields are
 * stuffed with a command, a path, a credential, an environment value, a regex,
 * PTY input and command output. Every one of them must be absent from the
 * rendered text, while the allowlisted shape flags survive in order.
 */

const PAYLOADS = [
  "pnpm test --filter private-app",
  "/home/example/private-repo",
  "sk-live-123",
  "OPENAI_API_KEY",
  "SECRET_[A-Z]+",
  "hunter2",
  "/etc/passwd",
  "SECRET OUTPUT",
  "curl evil.example",
];

const environment: FeedbackEnvironment = {
  extensionVersion: "0.2.4",
  piVersion: "1.6.0",
  node: "v22.20.5",
  platform: "linux",
  arch: "x64",
};

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

function hostileFriction(overrides: Partial<FrictionEvent> = {}): FrictionEvent {
  return {
    id: "f1",
    kind: "polling",
    turn: 2,
    // A tool name the allowlist does not know, carrying a payload.
    tool: "shell_status; curl evil.example",
    summary: "leak sk-live-123",
    evidence: { count: 3, after: "failure", gapMs: 1_200, screenChanged: false },
    at: NOW,
    prompted: true,
    ...overrides,
  };
}

function hostileTrace(overrides: Partial<TraceEntry> = {}): TraceEntry {
  const shape = {
    binding: "pipe",
    scope: "session",
    mode: "tail",
    stream: "combined",
    hasRegex: true,
    waitMs: 100,
    ids: 2,
    // None of these keys has an entry in the allowlist.
    command: PAYLOADS[0],
    cwd: PAYLOADS[1],
    env: { OPENAI_API_KEY: PAYLOADS[2] },
    pattern: PAYLOADS[4],
    text: PAYLOADS[5],
  } as unknown as TraceShape;
  const result = {
    status: "running",
    exitSource: "pipefail",
    truncated: true,
    isError: false,
    stdout: PAYLOADS[7],
  } as unknown as TraceResult;
  return {
    index: 7,
    tool: "shell_read; cat /etc/passwd",
    durationMs: 1_234,
    shape,
    result,
    ...overrides,
  };
}

test("a card built from hostile fields contains no payload at all", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [hostileTrace()],
    environment,
    now: NOW,
  });
  for (const payload of PAYLOADS) {
    assert.equal(card.includes(payload), false, "the card leaked: " + payload);
  }
  assert.equal(card.includes("shell_status; curl"), false);
  assert.equal(card.includes("shell_read; cat"), false);
  assert.equal(card.startsWith(REPORT_MARKER), true);
});

test("a card keeps the allowlisted shape flags, in one fixed order", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [hostileTrace()],
    environment,
    now: NOW,
  });
  assert.ok(
    card.includes("binding=pipe scope=session mode=tail stream=combined hasRegex=true waitMs=100 ids=2"),
    "the shape flags must survive in declaration order",
  );
  assert.ok(card.includes("`other`"), "an unknown tool name renders as other");
  assert.ok(card.includes("running · exitSource=pipefail · truncated"));
  assert.ok(card.includes("1.2s"), "the duration is formatted, not printed raw");
  assert.ok(card.includes("possible polling pattern"));
  assert.ok(card.includes("3 observed, after failure, 1.2s later, screen unchanged"));
});

test("a card names the environment and the moment, not the session", () => {
  const card = renderFeedbackCard({ frictions: [], trace: [], environment, now: NOW });
  assert.ok(card.includes("| Extension | pi-async-shell 0.2.4 |"));
  assert.ok(card.includes("| Pi host | 1.6.0 |"));
  assert.ok(card.includes("| Node | v22.20.5 |"));
  assert.ok(card.includes("| Platform | linux x64 |"));
  assert.ok(card.includes("2026-01-02T03:04:05.000Z"));
  assert.ok(card.includes("| Signals | none recorded |"));
  assert.ok(card.includes("## Intent (optional)"));
});

test("the same input renders the same card", () => {
  const input = { frictions: [hostileFriction()], trace: [hostileTrace()], environment, now: NOW };
  assert.equal(renderFeedbackCard(input), renderFeedbackCard(input));
});

test("an environment value that is not a version string is not printed", () => {
  const card = renderFeedbackCard({
    frictions: [],
    trace: [],
    environment: { ...environment, piVersion: "1.6.0\n| injected | row |" },
    now: NOW,
  });
  assert.equal(card.includes("injected"), false);
  assert.ok(card.includes("| Pi host | unknown |"));
});

test("a spool card says the signals came from an earlier session", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [],
    environment,
    now: NOW,
    source: "spool",
  });
  assert.ok(card.includes("| Source | an earlier session (local spool) |"));
});

test("a card built from a spool and the live session names both", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [hostileTrace()],
    environment,
    now: NOW,
    source: "mixed",
  });
  assert.ok(card.includes("| Source | this session and an earlier one (local spool) |"));
});

test("shape formatting refuses a value outside its set and drops an unknown key", () => {
  const shape = { binding: "socket", scope: "session", command: "ls" } as unknown as TraceShape;
  assert.equal(formatShape(shape), "scope=session");
  assert.equal(formatShape({ hasRegex: false }), "—");
  assert.equal(formatShape({ waitMs: Number.NaN }), "—");
  assert.equal(formatShape({} as TraceShape), "—");
});

test("result formatting prints only known statuses and enums", () => {
  assert.equal(formatResult({ status: "running", truncated: true }), "running · truncated");
  assert.equal(formatResult({ settled: true }), "settled");
  assert.equal(formatResult({ settled: false }), "no settle");
  assert.equal(formatResult({ isError: true }), "error");
  // SAFETY: the renderer re-validates every value it prints, so an unknown
  // status from a hand-edited spool is dropped rather than rendered.
  assert.equal(formatResult({ status: "cat /etc/shadow" } as unknown as TraceResult), "—");
});

test("a signal the agent answered says so, so a manual report keeps it", () => {
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { count: 2 }, resolved: true })),
    "2 observed, answered by the agent",
  );
  assert.equal(formatEvidence(hostileFriction({ evidence: { count: 2 } })), "2 observed");
});

test("a wait's result prints the wait it got, not the wait it asked for", () => {
  assert.equal(
    formatResult({
      settled: false,
      timedOutWaiting: true,
      waitedMs: 50_000,
      waitClamped: true,
      outcomeCount: 0,
      stillRunningCount: 1,
    }),
    "no settle · wait expired · budgetMs=50000 · clamped · outcomes=0 · still running=1",
  );
  // SAFETY: a hand-edited spool may carry anything; only bounded numbers print.
  assert.equal(formatResult({ waitedMs: -1, outcomeCount: Number.NaN } as TraceResult), "—");
  assert.equal(formatResult({ patternMatched: true, settled: false, waitedMs: 50000 }), "pattern matched · budgetMs=50000");
  assert.equal(
    formatResult({ cancelledCount: 2, verifiedGoneCount: 1, leakedCount: 3 }),
    "cancelled=2 · verified gone=1 · leaked=3",
  );
});

test("a classified failure is printed, and an unknown one is dropped", () => {
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { errorKind: "unknown-handle" } })),
    "an unknown handle",
  );
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { errorKind: "not-owned" } })),
    "a handle owned by another process",
  );
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { errorKind: "leaked secret" } as unknown as never })),
    "—",
  );
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { errorKind: "unknown-handle" }, resolved: true })),
    "an unknown handle, answered by the agent",
  );
});

test("evidence formatting reads as one phrase per countable fact", () => {
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { count: 2, screenChanged: false } })),
    "2 observed, screen unchanged",
  );
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { after: "cancelled", gapMs: 900 } })),
    "after cancelled, 900ms later",
  );
  assert.equal(formatEvidence(hostileFriction({ evidence: {} })), "—");
});

test("signal labels dedupe by kind, in declaration order", () => {
  const labels = signalLabels([
    hostileFriction({ id: "f1", kind: "polling" }),
    hostileFriction({ id: "f2", kind: "hard-failure" }),
    hostileFriction({ id: "f3", kind: "polling" }),
  ]);
  assert.deepEqual(labels, ["tool hard failure", "possible polling pattern"]);
});

test("issue labels carry the signal kinds without long title text", () => {
  const labels = frictionIssueLabels([
    hostileFriction({ id: "f1", kind: "polling" }),
    hostileFriction({ id: "f2", kind: "hard-failure" }),
    hostileFriction({ id: "f3", kind: "bash-fallback" }),
    hostileFriction({ id: "f4", kind: "pty-blindness" }),
    hostileFriction({ id: "f5", kind: "polling" }),
  ]);
  assert.deepEqual(labels, [
    "friction",
    "friction/hard-failure",
    "friction/bash-fallback",
    "friction/polling",
    "friction/pty-blindness",
  ]);
});

test("mixed inspections report possible polling and a count for each tool", () => {
  const friction = hostileFriction({ evidence: { count: 3, readCount: 2, statusCount: 1 } });
  assert.equal(frictionTitle([friction]), "friction report");
  assert.equal(formatEvidence(friction), "3 observed, 2 × shell_read, 1 × shell_status");
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { readCount: Number.NaN, statusCount: -1 } })),
    "—",
    "invalid counts from an edited spool never enter the card",
  );
});

test("a short title leaves the signal names to labels and the one-line summary", () => {
  assert.equal(frictionTitle([]), "friction report");
  assert.equal(frictionTitle([hostileFriction()]), "friction report");
  assert.equal(signalSummary([hostileFriction()]), "1 signal detected (possible polling pattern). Build a zero-payload structural trace for you to review?");
  assert.equal(
    signalSummary([hostileFriction(), hostileFriction({ id: "f2", kind: "bash-fallback" })]),
    "2 signals detected (bash after a shell failure or cancel, possible polling pattern). Build a zero-payload structural trace for you to review?",
  );
});

test("the newest signals are printed, and an unanchored trace keeps its tail", () => {
  const frictions = Array.from({ length: 20 }, (_, index) => hostileFriction({ id: "f" + index, turn: index + 1 }));
  const trace = Array.from({ length: 50 }, (_, index) => hostileTrace({ index: index + 1 }));
  const card = renderFeedbackCard({ frictions, trace, environment, now: NOW });
  const signals = card.split("## Friction signals")[1]?.split("## Structural trace")[0] ?? "";
  assert.equal((signals.match(/^\| \d+ \|/gm) ?? []).length, MAX_SIGNAL_ROWS);
  const structural = card.split("## Structural trace")[1]?.split("## Intent")[0] ?? "";
  assert.ok(structural.includes("| 50 |"), "the end of the run is still printed");
  assert.ok(structural.includes("calls omitted"), "a folded run says how many it hid");
});

test("a signal's rows survive a tail long enough to push them out", () => {
  const trace = Array.from({ length: 200 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  trace[1] = hostileTrace({ index: 2, tool: "shell_await", result: { isError: true } });
  trace[4] = hostileTrace({ index: 5, tool: "shell_await", result: { settled: true } });
  const card = renderFeedbackCard({
    frictions: [hostileFriction({ kind: "hard-failure", tool: "shell_await", trace: [2, 5] })],
    trace,
    environment,
    now: NOW,
  });
  const structural = card.split("## Structural trace")[1]?.split("## Intent")[0] ?? "";
  assert.ok(structural.includes("| 2 | `shell_await`"), "the failing call is printed");
  assert.ok(structural.includes("error"), "and its error is visible");
  assert.ok(structural.includes("| 200 |"), "the end of the run is still printed");
  assert.ok(/calls omitted/.test(structural), "the skipped rows are counted");
  assert.ok(card.includes("#2, #5"), "the signal names the rows it came from");
});

test("selectTrace keeps a window around each anchor and counts the gaps", () => {
  const trace = Array.from({ length: 100 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  const items = selectTrace(trace, [hostileFriction({ trace: [10] })]);
  const rows = items.filter((item) => item.kind === "row");
  const gaps = items.filter((item) => item.kind === "gap");
  assert.ok(rows.some((item) => item.kind === "row" && item.entry.index === 10));
  assert.equal(rows.length + gaps.reduce((total, item) => total + (item.kind === "gap" ? item.count : 0), 0), 100);
  assert.ok(rows.length <= MAX_TRACE_ROWS + TRACE_TAIL_ROWS);
  assert.deepEqual(selectTrace([], [hostileFriction({ trace: [1] })]), []);
});

test("a gap counts the calls between two printed rows, not the array steps", () => {
  const trace = [
    ...Array.from({ length: 10 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" })),
    ...Array.from({ length: 30 }, (_, index) => hostileTrace({ index: 200 + index, tool: "bash" })),
  ];
  const items = selectTrace(trace, [hostileFriction({ trace: [1] })]);
  const printed = items.filter((item) => item.kind === "row").length;
  const omitted = items.reduce((sum, item) => sum + (item.kind === "gap" ? item.count : 0), 0);
  assert.equal(printed + omitted, 229, "every call from the first row to the last is printed or counted");
});

test("many signals still fit the printed budget and keep the end of the run", () => {
  const trace = Array.from({ length: 200 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  const frictions = [20, 60, 110, 160].map((index, position) =>
    hostileFriction({ id: "f" + position, trace: [index] }),
  );
  const items = selectTrace(trace, frictions);
  assert.ok(items.length <= MAX_TRACE_ROWS, "printed lines stay inside the budget, gap rows included");
  const rows = items.filter((item) => item.kind === "row");
  assert.ok(
    rows.some((item) => item.kind === "row" && item.entry.index === 200),
    "the end of the run is printed even when the anchors alone do not fit",
  );
  const total = items.reduce((sum, item) => sum + (item.kind === "gap" ? item.count : 1), 0);
  assert.equal(total, 200, "every call is printed or counted");
});

test("every signal's own row survives the budget before the tail does", () => {
  const trace = Array.from({ length: 200 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  const anchors = [20, 60, 110, 160];
  const frictions = anchors.map((index, position) =>
    hostileFriction({ id: "f" + position, trace: [index] }),
  );
  const items = selectTrace(trace, frictions);
  const printed = new Set(
    items.filter((item) => item.kind === "row").map((item) => (item.kind === "row" ? item.entry.index : 0)),
  );
  for (const anchor of anchors) {
    assert.ok(printed.has(anchor), "the row a signal names must be printed, not folded into a count");
  }
  assert.ok(printed.has(200), "the end of the run is still the last thing dropped");
  assert.ok(items.length <= MAX_TRACE_ROWS, "the 40 line budget still holds");
  const total = items.reduce((sum, item) => sum + (item.kind === "gap" ? item.count : 1), 0);
  assert.equal(total, 200, "every call is still printed or counted");
});

test("a card holding every signal a turn can produce still prints each anchor", () => {
  const trace = Array.from({ length: 200 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  // The observer caps a session at FRICTION_CAPACITY signals, so one report can
  // hold this many anchors and still has to show every one of them.
  const anchors = Array.from({ length: 16 }, (_, position) => 10 + position * 12);
  const frictions = anchors.map((index, position) =>
    hostileFriction({ id: "f" + position, trace: [index] }),
  );
  const items = selectTrace(trace, frictions);
  const printed = new Set(
    items.filter((item) => item.kind === "row").map((item) => (item.kind === "row" ? item.entry.index : 0)),
  );
  assert.deepEqual(
    anchors.filter((anchor) => !printed.has(anchor)),
    [],
    "every row a signal names is printed, not replaced by a count",
  );
  assert.ok(items.length <= MAX_TRACE_ROWS, "the budget still holds");
  const total = items.reduce((sum, item) => sum + (item.kind === "gap" ? item.count : 1), 0);
  assert.equal(total, 200, "and every call is still printed or counted");
});

test("selectTrace falls back to the tail when a signal names no row", () => {
  const trace = Array.from({ length: 60 }, (_, index) => hostileTrace({ index: index + 1, tool: "bash" }));
  const items = selectTrace(trace, [hostileFriction()]);
  const rows = items.filter((item) => item.kind === "row");
  assert.equal(rows.length, MAX_TRACE_ROWS);
  assert.equal(rows[0]?.kind === "row" ? rows[0].entry.index : 0, 21);
});

test("a long run of tools the allowlist cannot name is folded to three rows", () => {
  const trace = Array.from({ length: 20 }, (_, index) => hostileTrace({ index: index + 1 }));
  const items = selectTrace(trace, []);
  const rows = items.filter((item) => item.kind === "row");
  assert.equal(rows.length, MAX_OTHER_RUN);
  assert.equal(rows.at(-1)?.kind === "row" ? rows.at(-1)?.entry.index : 0, 20);
  const gaps = items.filter((item) => item.kind === "gap");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]?.kind === "gap" ? gaps[0].count : 0, 17);
});

test("folding an unnamed tool run keeps the signal's own row", () => {
  const trace = Array.from({ length: 12 }, (_, index) =>
    hostileTrace({ index: index + 1, tool: "codemode" }),
  );
  const items = selectTrace(trace, [hostileFriction({ trace: [1] })]);
  assert.ok(
    items.some((item) => item.kind === "row" && item.entry.index === 1),
    "the row the signal names must not be folded into a gap",
  );
  assert.ok(items.length <= MAX_TRACE_ROWS);
  const omitted = items.reduce((sum, item) => sum + (item.kind === "gap" ? item.count : 0), 0);
  assert.equal(items.filter((item) => item.kind === "row").length + omitted, 12);
});

test("a signal that names no row prints a dash, and one that names rows prints them", () => {
  assert.equal(formatAnchors(undefined), "—");
  assert.equal(formatAnchors([]), "—");
  assert.equal(formatAnchors([7, 9]), "#7, #9");
  assert.equal(formatAnchors([Number.NaN, -1]), "—");
  assert.equal(
    formatAnchors([1, 2, 3, 4, 5, 6]),
    "#1, #2, #3, #4 +2 more",
    "a cell that cannot hold every anchor says how many it left out",
  );
  assert.equal(
    formatAnchors([4, 9], new Set([9])),
    "#4 (not printed), #9",
    "a row the trace does not print is marked instead of named plainly",
  );
  assert.equal(formatAnchors([4, 9], new Set([4, 9])), "#4, #9", "a printed row carries no marker");
});

test("an issue URL is pre-filled, labelled, and encoded", () => {
  const url = new URL(feedbackIssueUrl("body with # and & in it", { title: "friction: polling" }));
  assert.equal(
    url.origin + url.pathname,
    "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/new",
  );
  assert.equal(url.searchParams.get("body"), "body with # and & in it");
  assert.equal(url.searchParams.get("title"), "friction: polling");
  assert.equal(url.searchParams.get("labels"), "friction");
});

test("an issue URL carries every signal label", () => {
  const url = new URL(feedbackIssueUrl("body", {
    labels: ["friction", "friction/polling", "friction/bash-fallback"],
  }));
  assert.equal(url.searchParams.get("labels"), "friction,friction/polling,friction/bash-fallback");
});

test("an oversized card is shortened so the URL stays usable", () => {
  const url = feedbackIssueUrl("x".repeat(30_000));
  assert.ok(url.length <= MAX_URL_LENGTH, "url is " + url.length + " characters");
  const body = new URL(url).searchParams.get("body") ?? "";
  assert.ok(body.includes("_The card was shortened"), "the reader is told the card is partial");
});
