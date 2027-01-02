// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { clearIndexCache, lineIndex, readLog, readScreenLog } from "../src/core/log-manager.ts";
import { tempCwd } from "./helpers.ts";

function fixture(lines: number): string {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");
  const body = Array.from({ length: lines }, (_, index) => `line-${index + 1}`).join("\n") + "\n";
  writeFileSync(path, body);
  clearIndexCache();
  return path;
}

test("line index counts lines and checkpoints every 256", async () => {
  const path = fixture(1000);
  const index = await lineIndex(path);
  assert.equal(index.totalLines, 1000);
  assert.equal(index.checkpoints.length, Math.floor(1000 / 256) + 1);
});

test("head returns the first lines", async () => {
  const path = fixture(300);
  const result = await readLog(path, { id: "x", mode: "head", lines: 5 });
  assert.equal(result.text, "line-1\nline-2\nline-3\nline-4\nline-5");
  assert.equal(result.totalLines, 300);
  assert.equal(result.range.startLine, 1);
});

test("tail returns the last lines", async () => {
  const path = fixture(300);
  const result = await readLog(path, { id: "x", mode: "tail", lines: 3 });
  assert.equal(result.text, "line-298\nline-299\nline-300");
  assert.equal(result.range.endLine, 300);
  assert.equal(result.range.nextLine, 301);
});

test("tail and offset paging handle a final line without a newline", async () => {
  const dir = tempCwd("pas-log-tail-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "l1\nl2\nl3");
  clearIndexCache();
  assert.equal((await lineIndex(path)).totalLines, 3);

  const tail = await readLog(path, { id: "x", mode: "tail", lines: 2 });
  assert.equal(tail.text, "l2\nl3");
  assert.equal(tail.range.startLine, 2);
  assert.equal(tail.range.endLine, 3);
  assert.equal(tail.range.nextLine, 4);

  const next = await readLog(path, {
    id: "x",
    mode: "offset",
    lineOffset: tail.range.nextLine,
    lines: 2,
  });
  assert.equal(next.text, "");
  assert.ok(!next.text.includes("l3"));

  writeFileSync(path, "l1\nl2\nl3\n");
  clearIndexCache(dir);
  const newlineTail = await readLog(path, { id: "x", mode: "tail", lines: 2 });
  assert.equal(newlineTail.totalLines, 3);
  assert.equal(newlineTail.text, "l2\nl3");
  assert.equal(newlineTail.range.endLine, 3);
});

test("offset by line number returns the requested slice", async () => {
  const path = fixture(300);
  const result = await readLog(path, { id: "x", mode: "offset", lineOffset: 100, lines: 3 });
  assert.equal(result.text, "line-100\nline-101\nline-102");
  assert.equal(result.range.startLine, 100);
  assert.equal(result.range.nextLine, 103);
});

test("offset by byte number continues from that byte", async () => {
  const path = fixture(300);
  const first = await readLog(path, { id: "x", mode: "offset", byteOffset: 0, lines: 2 });
  const next = await readLog(path, { id: "x", mode: "offset", byteOffset: first.range.nextByte, lines: 2 });
  assert.equal(first.text, "line-1\nline-2");
  assert.equal(next.text, "line-3\nline-4");
});

test("grep returns matches with context and line numbers", async () => {
  const path = fixture(300);
  const result = await readLog(path, { id: "x", mode: "grep", pattern: "^line-299$", context: 1 });
  assert.match(result.text, /298: line-298/);
  assert.match(result.text, /299: line-299/);
  assert.match(result.text, /300: line-300/);
  assert.equal(result.note?.includes("1 matching line"), true);
});

test("grep matches a character that straddles a chunk boundary", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");

  const filler = `${"a".repeat(1024 * 1024 - 6)}\n`;
  writeFileSync(path, `${filler}中文-answer\ntail\n`);
  clearIndexCache();

  const result = await readLog(path, { id: "x", mode: "grep", pattern: "中文", context: 0 });
  assert.match(result.text, /中文-answer/, "a split character must not hide the line that holds it");
});

test("a pattern that could backtrack catastrophically is refused before it runs", async () => {
  const path = fixture(10);
  await assert.rejects(
    () => readLog(path, { id: "x", mode: "grep", pattern: "(x+)+y" }),
    /nested quantifiers/,
  );
  await assert.rejects(
    () => readLog(path, { id: "x", mode: "grep", pattern: "a".repeat(600) }),
    /the limit is 512/,
  );
});

test("grep reports no match without throwing", async () => {
  const path = fixture(10);
  const result = await readLog(path, { id: "x", mode: "grep", pattern: "nope" });
  assert.equal(result.text, "");
  assert.equal(result.note, "no lines matched");
});

test("maxBytes truncates from the correct end", async () => {
  const path = fixture(300);
  const tail = await readLog(path, { id: "x", mode: "tail", lines: 300, maxBytes: 64 });
  assert.equal(tail.truncated, true);
  assert.ok(Buffer.byteLength(tail.text, "utf8") <= 64);
  assert.match(tail.text, /line-300$/);
  const head = await readLog(path, { id: "x", mode: "head", lines: 300, maxBytes: 64 });
  assert.equal(head.truncated, true);
  assert.match(head.text, /^line-1\n/);
});

test("stripAnsi removes escapes by default and keeps them on request", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "\u001b[31mred\u001b[0m plain\n");
  clearIndexCache();
  const stripped = await readLog(path, { id: "x", mode: "tail" });
  assert.equal(stripped.text, "red plain");
  const raw = await readLog(path, { id: "x", mode: "tail", stripAnsi: false });
  assert.match(raw.text, /\u001b\[31m/);
});

test("an empty log returns an empty result", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "");
  clearIndexCache();
  const result = await readLog(path, { id: "x", mode: "tail" });
  assert.equal(result.text, "");
  assert.equal(result.totalBytes, 0);
});

test("maxBytes truncation keeps UTF-8 characters intact and stays under the byte budget", async () => {
  const dir = tempCwd("pas-log-utf8-budget-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "ab" + "中文".repeat(30) + "\n");
  clearIndexCache();

  for (const mode of ["head", "tail"] as const) {
    const result = await readLog(path, { id: "x", mode, maxBytes: 64 });
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.text, "utf8") <= 64, mode + " exceeded 64 bytes: " + Buffer.byteLength(result.text, "utf8"));
    assert.equal(result.text.includes("\uFFFD"), false, mode + " split a UTF-8 character");
  }

  const grep = await readLog(path, { id: "x", mode: "grep", pattern: "中", maxBytes: 64 });
  assert.equal(grep.truncated, true);
  assert.ok(Buffer.byteLength(grep.text, "utf8") <= 64);
  assert.equal(grep.text.includes("\uFFFD"), false, "grep split a UTF-8 character");
});

test("a byte-truncated line read reports the lines it actually returned", async () => {
  const dir = tempCwd("pas-log-range-");
  const path = join(dir, "combined.log");
  const all = Array.from({ length: 100 }, (_, index) => "line-" + String(index + 1).padStart(3, "0"));
  const body = all.join("\n") + "\n";
  writeFileSync(path, body);
  clearIndexCache();

  for (const request of [
    { mode: "head" as const, lines: 100, maxBytes: 64 },
    { mode: "offset" as const, lineOffset: 1, lines: 100, maxBytes: 64 },
  ]) {
    const page = await readLog(path, { id: "x", ...request });
    const returned = page.text.split("\n");
    assert.ok(returned.length > 1 && returned.length < 100, "the byte budget must stop before all lines");
    assert.equal(page.range.startLine, 1);
    assert.equal(page.range.endLine, returned.length, "endLine must name the last returned line");
    assert.equal(page.range.nextLine, returned.length + 1, "nextLine must follow the last returned line");
    assert.equal(
      page.range.nextByte,
      Buffer.byteLength(page.text, "utf8") + 1,
      "nextByte must skip the line break after the last returned line",
    );
    const next = await readLog(path, { id: "x", mode: "offset", lineOffset: page.range.nextLine, lines: 1 });
    assert.equal(next.text, "line-" + String(returned.length + 1).padStart(3, "0"));
  }

  const tail = await readLog(path, { id: "x", mode: "tail", lines: 100, maxBytes: 64 });
  const tailReturned = tail.text.split("\n");
  const firstLine = 100 - tailReturned.length + 1;
  assert.equal(tail.range.startLine, firstLine);
  assert.equal(tail.range.endLine, 100);
  assert.equal(tail.range.startByte, Buffer.byteLength(all.slice(0, firstLine - 1).map((line) => line + "\n").join("")));
  const raw = Buffer.from(body, "utf8").subarray(tail.range.startByte, tail.range.endByte).toString("utf8");
  assert.equal(raw.replace(/\n$/, ""), tail.text);
});

test("reads remain pageable across a line longer than the read window", async () => {
  const dir = tempCwd("pas-log-longline-");
  const path = join(dir, "combined.log");
  const line = "x".repeat(70_000) + "END-MARK";
  writeFileSync(path, "header\n" + line + "\nfooter\n");
  clearIndexCache();

  const head = await readLog(path, { id: "x", mode: "head", lines: 10, maxBytes: 1024 });
  assert.equal(head.text, "header");
  assert.equal(head.range.nextLine, 2);

  const second = await readLog(path, { id: "x", mode: "offset", lineOffset: 2, lines: 10, maxBytes: 1024 });
  assert.equal(second.text, "x".repeat(1024));
  assert.equal(second.truncated, true);
  const headNext = head.range.nextByte ?? -1;
  const secondNext = second.range.nextByte ?? -1;
  assert.ok(secondNext > headNext, "offset paging must enter the long line");
  const third = await readLog(path, { id: "x", mode: "offset", byteOffset: secondNext, lines: 10, maxBytes: 1024 });
  assert.equal(third.text, "x".repeat(1024));

  writeFileSync(path, line);
  clearIndexCache();
  const tail = await readLog(path, { id: "x", mode: "tail", lines: 10, maxBytes: 1024 });
  assert.ok(tail.text.endsWith("END-MARK"), "tail must reach the end of a long line");
  assert.ok(Buffer.byteLength(tail.text, "utf8") <= 1024);
});

test("a truncated log rebuilds its cached line index", async () => {
  const path = fixture(600);
  await lineIndex(path);
  writeFileSync(path, "new-1\nnew-2\n");
  const index = await lineIndex(path);
  assert.equal(index.totalLines, 2);
  assert.deepEqual(index.checkpoints, [0]);
  assert.equal((await readLog(path, { id: "x", mode: "tail" })).text, "new-1\nnew-2");
});

test("grep returns a match on a final line without a trailing newline", async () => {
  const dir = tempCwd("pas-log-grep-tail-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "first line\nsecond target line");
  clearIndexCache();

  const withContext = await readLog(path, { id: "x", mode: "grep", pattern: "target", context: 1 });
  assert.equal(withContext.text, "1: first line\n2: second target line");
  assert.equal(withContext.range.startLine, 1);
  assert.equal(withContext.range.endLine, 2);
  assert.equal(withContext.range.nextLine, 3);
  assert.match(withContext.note ?? "", /1 matching line/);

  const noContext = await readLog(path, { id: "x", mode: "grep", pattern: "target", context: 0 });
  assert.equal(noContext.text, "2: second target line");
  assert.equal(noContext.truncated, false);

  writeFileSync(path, "single target line");
  clearIndexCache();
  const single = await readLog(path, { id: "x", mode: "grep", pattern: "target", context: 0 });
  assert.equal(single.text, "1: single target line");
  assert.equal(single.range.startLine, 1);
  assert.equal(single.range.endLine, 1);
});

test("a fractional grep context is floored instead of dropping lines", async () => {
  const dir = tempCwd("pas-log-grep-fraction-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "alpha\nbeta target\ngamma\n");
  clearIndexCache();

  const result = await readLog(path, { id: "x", mode: "grep", pattern: "target", context: 1.5 });
  assert.equal(result.text, "1: alpha\n2: beta target\n3: gamma");
});

test("line-limited head, offset, and tail reads report truncation", async () => {
  const path = fixture(10);

  const head = await readLog(path, { id: "x", mode: "head", lines: 5 });
  assert.equal(head.truncated, true);
  assert.equal(head.range.nextLine, 6);

  const offset = await readLog(path, { id: "x", mode: "offset", lineOffset: 6, lines: 2 });
  assert.equal(offset.text, "line-6\nline-7");
  assert.equal(offset.truncated, true);

  const tail = await readLog(path, { id: "x", mode: "tail", lines: 5 });
  assert.equal(tail.truncated, true);

  const completeHead = await readLog(path, { id: "x", mode: "head", lines: 10 });
  assert.equal(completeHead.truncated, false);
  const completeTail = await readLog(path, { id: "x", mode: "tail", lines: 10 });
  assert.equal(completeTail.truncated, false);
});

test("grep separates disjoint context blocks", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "before\nmatch-a\nmiddle\nmatch-b\nafter\n");
  clearIndexCache();
  const result = await readLog(path, { id: "x", mode: "grep", pattern: "match", context: 0 });
  assert.equal(result.text, "2: match-a\n--\n4: match-b");
  assert.match(result.note ?? "", /2 matching line/);
});

test("UTF-8 byte offsets page whole characters without repetition", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "零\n一\n二\n三\n");
  clearIndexCache();
  const first = await readLog(path, { id: "x", mode: "head", lines: 2 });
  const next = await readLog(path, { id: "x", mode: "offset", byteOffset: first.range.nextByte, lines: 2 });
  assert.equal(first.text, "零\n一");
  assert.equal(first.range.nextByte, 8);
  assert.equal(next.text, "二\n三");
  assert.doesNotMatch(`${first.text}${next.text}`, /�/);
});

test("screen reads support head, offset, and grep on the rendered viewport", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "ptyView.log");
  writeFileSync(path, "alpha\r\nbeta\r\nalpha target\r\n");
  const head = await readScreenLog(path, { id: "x", mode: "head", lines: 2 });
  assert.equal(head.text, "alpha\nbeta");
  const offset = await readScreenLog(path, { id: "x", mode: "offset", lineOffset: 2, lines: 2 });
  assert.equal(offset.text, "beta\nalpha target");
  const grep = await readScreenLog(path, { id: "x", mode: "grep", pattern: "target", context: 1 });
  assert.equal(grep.text, "2: beta\n3: alpha target");
  assert.match(grep.note ?? "", /1 matching line/);
});

test("screen grep floors a fractional context and never prints undefined rows", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "ptyView.log");
  writeFileSync(path, "alpha\r\nbeta target\r\ngamma\r\n");
  const result = await readScreenLog(
    path,
    { id: "x", mode: "grep", pattern: "target", context: 1.5 },
    { size: { cols: 40, rows: 6 } },
  );
  assert.equal(result.text, "1: alpha\n2: beta target\n3: gamma");
  assert.equal(result.range.startLine, 1);
  assert.equal(result.range.endLine, 3);
});

test("a replay window aligns on a carriage return, so a redrawn screen is not empty", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "ptyView.log");

  writeFileSync(path, `${"filler ".repeat(43_000)}\rprogress: 99%\r`);
  const outcome = await readScreenLog(path, { id: "x" }, { size: { cols: 40, rows: 6 } });
  assert.equal(outcome.text, "progress: 99%");
  assert.equal(outcome.truncated, true, "a windowed replay is not the whole recording");
  assert.match(outcome.note ?? "", /the replay covered the last \d+ of \d+ bytes/);
});

test("an unreconstructable replay window reports truncation instead of an empty viewport", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "ptyView.log");
  writeFileSync(path, "y".repeat(300 * 1024));
  const outcome = await readScreenLog(path, { id: "x" }, {});
  assert.equal(outcome.text, "");
  assert.equal(outcome.truncated, true, "an unreconstructable viewport is not a successful empty read");
  assert.match(outcome.note ?? "", /could not be reconstructed/);
});

test("a screen read names no next page, and a missing size is reported as assumed", async () => {
  const dir = tempCwd("pas-log-");
  const path = join(dir, "ptyView.log");
  writeFileSync(path, "alpha\r\nbeta\r\n");
  const fallback = await readScreenLog(path, { id: "x", mode: "head" }, {});
  assert.equal(fallback.range.nextByte, undefined, "viewport rows are not a pageable byte range");
  assert.equal(fallback.range.nextLine, undefined);
  assert.match(fallback.note ?? "", /default 80x24 was assumed/);

  const sized = await readScreenLog(path, { id: "x" }, { size: { cols: 200, rows: 50 } });
  assert.match(sized.note ?? "", /rendered 200x50 terminal screen/);
  assert.doesNotMatch(sized.note ?? "", /was assumed/);
});
