// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Focused mutation testing for the feedback subsystem.
 *
 * Every mutant is applied to a disposable copy of src/ and tests/. The real
 * working copy is never edited. A mutant passes this harness only when the
 * focused Node tests exit non-zero; a surviving mutant or a broken harness
 * makes the command fail.
 */

import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const observer = "tests/feedback-observer.test.ts";
const card = "tests/feedback-card.test.ts";
const controller = "tests/feedback-controller.test.ts";
const delivery = "tests/feedback-delivery.test.ts";
const mount = "tests/feedback-mount.test.ts";
const preferences = "tests/feedback-preferences.test.ts";

/**
 * Each replacement is deliberately small and syntactically valid.
 * The test field limits execution to the file that owns the contract.
 */
const mutations = [
  {
    name: "polling fires below its threshold",
    file: "src/feedback/observer.ts",
    from: "if (state.polls < POLL_THRESHOLD || state.pollTurn === this.turnValue) return;",
    to: "if (state.polls <= POLL_THRESHOLD || state.pollTurn === this.turnValue) return;",
    tests: [observer],
  },
  {
    name: "log growth no longer resets polling",
    file: "src/feedback/observer.ts",
    from: "      const grew = previous !== undefined && totalBytes > previous;\n      state.lastLogBytes[view] = totalBytes;\n      if (grew) {\n        this.resetPolls(key);\n        return;\n      }",
    to: "      const grew = previous !== undefined && totalBytes > previous;\n      state.lastLogBytes[view] = totalBytes;\n      if (false) {\n        this.resetPolls(key);\n        return;\n      }",
    tests: [observer],
  },
  {
    name: "mixed polling drops tool counts",
    file: "src/feedback/observer.ts",
    from: "const evidence = { count, readCount: state.readCount, statusCount: state.statusCount };",
    to: "const evidence = { count };",
    tests: [observer],
  },
  {
    name: "polling claims to know intent",
    file: "src/feedback/types.ts",
    from: "polling: \"possible polling pattern\",",
    to: "polling: \"polling anti-pattern\",",
    tests: [card],
  },
  {
    name: "shell_send no longer resets polling",
    file: "src/feedback/observer.ts",
    from: "if (call.tool === \"shell_await\" || call.tool === \"shell_send\" || call.tool === \"shell_cancel\") {",
    to: "if (call.tool === \"shell_await\" || call.tool === \"shell_cancel\") {",
    tests: [observer],
  },
  {
    name: "offset reads no longer reset polling",
    file: "src/feedback/observer.ts",
    from: "if (tool === \"shell_read\" && isPaging(input)) {",
    to: "if (tool === \"shell_read\" && false) {",
    tests: [observer],
  },
  {
    name: "fallback excludes its exact time boundary",
    file: "src/feedback/observer.ts",
    from: "if (gapMs < 0 || gapMs > FALLBACK_WINDOW_MS) return;",
    to: "if (gapMs < 0 || gapMs >= FALLBACK_WINDOW_MS) return;",
    tests: [observer],
  },
  {
    name: "a fallback marker survives its turn",
    file: "src/feedback/observer.ts",
    from: "if (marker.turn !== this.turnValue) {\n      this.fallback = undefined;\n      return;\n    }",
    to: "if (false) {\n      this.fallback = undefined;\n      return;\n    }",
    tests: [observer],
  },
  {
    name: "a recovery is keyed on the last marker",
    file: "src/feedback/observer.ts",
    from: "    if (event) event.resolved = true;",
    to: "    if (event && this.fallback?.eventId === event.id) event.resolved = true;",
    tests: [observer],
  },
  {
    name: "a second bash call steals the pending anchor",
    file: "src/feedback/observer.ts",
    from: "    this.pendingFallbackAnchors.set(callId, eventId);",
    to: "    this.pendingFallbackAnchors.clear();\n    this.pendingFallbackAnchors.set(callId, eventId);",
    tests: [observer],
  },
  {
    name: "a reopened failure keeps the first row",
    file: "src/feedback/observer.ts",
    from: "event.summary = \`\${tool} returned \${ERROR_KIND_LABELS[errorKind]}\`;\n    // The dedupe keeps one signal per tool and turn, so the row of the failure\n    // that is still open has to be added here or the card names the first one.\n    event.trace = [...new Set([...(event.trace ?? []), index])].sort((left, right) => left - right);",
    to: "event.summary = \`\${tool} returned \${ERROR_KIND_LABELS[errorKind]}\`;\n    event.trace = [...new Set([...(event.trace ?? [])])].sort((left, right) => left - right);",
    tests: [observer],
  },
  {
    name: "an anchored row is not kept past the ring",
    file: "src/feedback/observer.ts",
    from: "      if (row) this.pinned.set(index, row);",
    to: "      if (false) this.pinned.set(index, row);",
    tests: [observer],
  },
  {
    name: "a session's snapshots become separate incidents",
    file: "src/feedback/preferences.ts",
    from: "    const existing = session === undefined ? undefined : bySession.get(session);",
    to: "    const existing = undefined;",
    tests: [preferences],
  },
  {
    name: "a legacy signal loses its incident tail",
    file: "src/feedback/preferences.ts",
    from: "anchors.length === 0\n          ? tail\n          : anchors",
    to: "anchors.length === 0\n          ? []\n          : anchors",
    tests: [preferences],
  },
  {
    name: "the budget counts selected rows instead of printed lines",
    file: "src/feedback/card.ts",
    from: "    if (foldOther(trace, positions, anchors).length <= MAX_TRACE_ROWS) return positions;",
    to: "    if (positions.length <= MAX_TRACE_ROWS) return positions;",
    tests: [card],
  },
  {
    name: "a gap counts array steps instead of calls",
    file: "src/feedback/card.ts",
    from: "if (position - previous > 1) items.push({ kind: \"gap\", count: span(trace, previous, position) });",
    to: "if (position - previous > 1) items.push({ kind: \"gap\", count: position - previous - 1 });",
    tests: [card],
  },
  {
    name: "a fallback names the row after its call",
    file: "src/feedback/observer.ts",
    from: "this.anchorFallback(result.toolCallId, index);",
    to: "",
    tests: [observer],
  },
  {
    name: "a repeated failure keeps the first classification",
    file: "src/feedback/observer.ts",
    from: "event.evidence = { ...event.evidence, errorKind };",
    to: "",
    tests: [observer],
  },
  {
    name: "any successful shell call clears a failure marker",
    file: "src/feedback/observer.ts",
    from: "if (marker.tool !== tool) return;",
    to: "if (false) return;",
    tests: [observer],
  },
  {
    name: "one unchanged send is enough for pty blindness",
    file: "src/feedback/observer.ts",
    from: "state.unchanged >= PTY_BLIND_SENDS - 1",
    to: "state.unchanged > PTY_BLIND_SENDS - 1",
    tests: [observer],
  },
  {
    name: "pty evidence counts historical sends",
    file: "src/feedback/observer.ts",
    from: "{ count, screenChanged: false }",
    to: "{ count: state.sends, screenChanged: false }",
    tests: [observer],
  },
  {
    name: "pty digest survives cancellation",
    file: "src/feedback/observer.ts",
    from: "state.digest = undefined;",
    to: "",
    tests: [observer],
  },
  {
    name: "output waits lose their regex shape flag",
    file: "src/feedback/observer.ts",
    from: "if (kind === \"output\" && typeof until?.pattern === \"string\") shape.hasRegex = true;",
    to: "if (kind === \"output\" && false) shape.hasRegex = true;",
    tests: [observer],
  },
  {
    name: "a failed user command becomes a hard failure",
    file: "src/feedback/observer.ts",
    from: "if (result.isError) {",
    to: "if (result.isError || data?.status === \"failed\") {",
    tests: [observer],
  },
  {
    name: "the trace ring stops overwriting its oldest slot",
    file: "src/feedback/observer.ts",
    from: "else this.start = (this.start + 1) % this.capacity;",
    to: "",
    tests: [observer],
  },
  {
    name: "numeric shape values are no longer clamped",
    file: "src/feedback/observer.ts",
    from: "return Math.min(Math.round(value), max, MAX_NUMBER);",
    to: "return Math.round(value);",
    tests: [observer],
  },
  {
    name: "an unsuccessful await loses its result flag",
    file: "src/feedback/observer.ts",
    from: "if (typeof data?.settled === \"boolean\") result.settled = data.settled;",
    to: "if (data?.settled === true) result.settled = data.settled;",
    tests: [observer],
  },
  {
    name: "unknown tool names reach the card",
    file: "src/feedback/card.ts",
    from: "return typeof value === \"string\" && TRACE_TOOL_NAMES.includes(value) ? value : \"other\";",
    to: "return String(value);",
    tests: [card],
  },
  {
    name: "environment scalars bypass their character allowlist",
    file: "src/feedback/card.ts",
    from: "return /^[A-Za-z0-9 ._+~()-]+$/.test(text) ? text : \"unknown\";",
    to: "return text;",
    tests: [card],
  },
  {
    name: "the card no longer caps signal rows",
    file: "src/feedback/card.ts",
    from: "const frictions = input.frictions.slice(-MAX_SIGNAL_ROWS);",
    to: "const frictions = input.frictions.slice(0);",
    tests: [card],
  },
  {
    name: "an unanchored trace keeps every row instead of the tail",
    file: "src/feedback/card.ts",
    from: "for (let index = Math.max(0, size - MAX_TRACE_ROWS); index < size; index += 1) positions.push(index);",
    to: "for (let index = 0; index < size; index += 1) positions.push(index);",
    tests: [card],
  },
  {
    name: "signal anchors are ignored when the trace is selected",
    file: "src/feedback/card.ts",
    from: "if (anchors.length === 0) {",
    to: "if (false) {",
    tests: [card],
  },
  {
    name: "a run of unnamed tools is never folded",
    file: "src/feedback/card.ts",
    from: "for (let index = run.length - 1; index >= 0 && fold.size < MAX_OTHER_RUN; index -= 1) {\n      fold.add(run[index] as number);\n    }",
    to: "for (let index = run.length - 1; index >= 0; index -= 1) {\n      fold.add(run[index] as number);\n    }",
    tests: [card],
  },
  {
    name: "the budget drops a signal's own row before the rows beside it",
    file: "src/feedback/card.ts",
    from: "firstIndex(positions, (position) => position < tailStart && !evidence.has(position)) ??",
    to: "firstIndex(positions, (position) => position < tailStart) ??",
    tests: [card],
  },
  {
    name: "the tail outlives a signal's own row",
    file: "src/feedback/card.ts",
    from: "      firstIndex(positions, (position) => position >= tailStart && !evidence.has(position)) ??\n",
    to: "",
    tests: [card],
  },
  {
    name: "an anchor cell prints every row it names",
    file: "src/feedback/card.ts",
    from: "    .slice(0, MAX_ANCHOR_ROWS)\n",
    to: "",
    tests: [card],
  },
  {
    name: "an anchor the trace does not print is named plainly",
    file: "src/feedback/card.ts",
    from: '      printed && !printed.has(value) ? "#" + count(value) + " (not printed)" : "#" + count(value),',
    to: '      "#" + count(value),',
    tests: [card],
  },
  {
    name: "a card from two stacks names only the spool",
    file: "src/feedback/controller.ts",
    from: '      source: live > 0 && earlier > 0 ? "mixed" : earlier > 0 ? "spool" : "session",',
    to: '      source: earlier > 0 ? "spool" : "session",',
    tests: [controller],
  },
  {
    name: "only the first line of a failure message is classified",
    file: "src/feedback/observer.ts",
    from: "  for (const line of text.split(\"\\n\")) {",
    to: "  for (const line of [text]) {",
    tests: [observer, mount],
  },
  {
    name: "only the first text block of a failure is read",
    file: "src/feedback/mount.ts",
    from: '    text = text === "" ? record.text : `${text}\\n${record.text}`;',
    to: '    text = text === "" ? record.text : text;',
    tests: [mount],
  },
  {
    name: "folding an unnamed run drops the row a signal names",
    file: "src/feedback/card.ts",
    from: "const fold = new Set(run.filter((item) => anchorPositions.has(item)));",
    to: "const fold = new Set<number>();",
    tests: [card],
  },
  {
    name: "a later snapshot keeps the signal state it first saw",
    file: "src/feedback/preferences.ts",
    from: "      existing.signals[position] = signal;",
    to: "      continue;",
    tests: [preferences],
  },
  {
    name: "oversized issue URLs are not shortened",
    file: "src/feedback/card.ts",
    from: "while (body.length > 0 && build(body + marker).length > MAX_URL_LENGTH) {",
    to: "while (false) {",
    tests: [card],
  },
  {
    name: "the per-session prompt guard is disabled",
    file: "src/feedback/preferences.ts",
    from: "if (preferences.lastPromptSessionId !== undefined && preferences.lastPromptSessionId === sessionId) {",
    to: "if (false) {",
    tests: [preferences, controller],
  },
  {
    name: "the cooldown excludes its exact boundary",
    file: "src/feedback/preferences.ts",
    from: "return now - preferences.lastPromptAt >= cooldownMs;",
    to: "return now - preferences.lastPromptAt > cooldownMs;",
    tests: [preferences],
  },
  {
    name: "the spool keeps entries beyond its capacity",
    file: "src/feedback/preferences.ts",
    from: "const entries = [...loadSpool(path), entry].slice(-Math.max(1, Math.trunc(capacity)));",
    to: "const entries = [...loadSpool(path), entry].slice(Math.max(1, Math.trunc(capacity)));",
    tests: [preferences],
  },
  {
    name: "spool replacement no longer repairs permissions",
    file: "src/feedback/preferences.ts",
    from: "writeJsonAtomic(path, payload);",
    to: "writeFileSync(path, JSON.stringify(payload, null, 2) + \"\\n\", { mode: 0o600 });",
    tests: [preferences],
  },
  {
    name: "spool cleanup errors escape the lifecycle",
    file: "src/feedback/preferences.ts",
    from: "export function clearSpool(path: string): void {\n  try {\n    rmSync(path, { force: true });\n  } catch {\n    // Cleanup must not turn a filed issue or a preference change into a failed\n    // lifecycle hook. A later manual report can still show the stale entry.\n  }\n}",
    to: "export function clearSpool(path: string): void {\n  rmSync(path, { force: true });\n}",
    tests: [controller],
  },
  {
    name: "a failed cooldown write still prompts",
    file: "src/feedback/controller.ts",
    from: "if (!this.persist(recordPrompt(preferences, this.now(), this.sessionId))) return;",
    to: "this.persist(recordPrompt(preferences, this.now(), this.sessionId));",
    tests: [controller],
  },
  {
    name: "a recovered failure still interrupts",
    file: "src/feedback/controller.ts",
    from: "const promptable = pending.filter((event) => event.resolved !== true);",
    to: "const promptable = pending;",
    tests: [controller],
  },
  {
    name: "headless settlement skips the spool",
    file: "src/feedback/controller.ts",
    from: "if (!this.hasUI || !this.ui) {",
    to: "if (false) {",
    tests: [controller, mount],
  },
  {
    name: "a missing issue label is not retried",
    file: "src/feedback/delivery.ts",
    from: "if (/label/i.test(labelled.stderr)) {",
    to: "if (false) {",
    tests: [delivery, controller],
  },
  {
    name: "the reviewed report is never renamed into place",
    file: "src/feedback/delivery.ts",
    from: "renameSync(temporary, path);",
    to: "",
    tests: [delivery],
  },
  {
    name: "reload shutdown drops the observer",
    file: "src/feedback/mount.ts",
    from: "if (event.reason !== \"reload\") controller = undefined;",
    to: "controller = undefined;",
    tests: [mount],
  },
];

const work = mkdtempSync(join(tmpdir(), "pas-feedback-mutation-"));

/**
 * Run Node tests in the disposable copy.
 * @param {string[]} tests
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function runTests(tests) {
  return spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...tests], {
    cwd: work,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
}

/**
 * Print enough output to diagnose a survivor or an invalid harness.
 * @param {import("node:child_process").SpawnSyncReturns<string>} result
 */
function printOutput(result) {
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  console.error(output.slice(-8_000));
}

try {
  for (const entry of ["src", "tests"]) {
    cpSync(join(root, entry), join(work, entry), { recursive: true });
  }
  cpSync(join(root, "package.json"), join(work, "package.json"));
  symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "dir");

  const testFiles = readdirSync(join(work, "tests"))
    .filter((name) => /^feedback-.*[.]test[.]ts$/.test(name))
    .map((name) => "tests/" + name)
    .sort();
  const baseline = runTests(testFiles);
  if (baseline.status !== 0) {
    console.error("Mutation baseline failed before any source was changed.");
    printOutput(baseline);
    process.exitCode = 1;
  } else {
    console.log("Baseline: " + testFiles.length + " feedback test files passed.");
    let killed = 0;
    let failed = 0;
    for (const [index, mutant] of mutations.entries()) {
      const path = join(work, mutant.file);
      const original = readFileSync(path, "utf8");
      const occurrences = original.split(mutant.from).length - 1;
      if (occurrences !== 1) {
        console.error("ERROR " + mutant.name + ": expected one mutation site, found " + occurrences);
        failed += 1;
        continue;
      }
      writeFileSync(path, original.replace(mutant.from, mutant.to));
      const result = runTests(mutant.tests);
      writeFileSync(path, original);
      const label = String(index + 1).padStart(2, "0") + "/" + mutations.length;
      if (result.status === 1 && !result.error) {
        killed += 1;
        console.log("KILLED " + label + " " + mutant.name);
      } else if (result.status === 0) {
        failed += 1;
        console.error("SURVIVED " + label + " " + mutant.name);
        printOutput(result);
      } else {
        failed += 1;
        console.error("ERROR " + label + " " + mutant.name + ": mutant did not produce an ordinary test failure");
        printOutput(result);
      }
    }
    const score = (killed / mutations.length) * 100;
    console.log("Mutation score: " + killed + "/" + mutations.length + " (" + score.toFixed(1) + "%)");
    if (failed > 0) process.exitCode = 1;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
