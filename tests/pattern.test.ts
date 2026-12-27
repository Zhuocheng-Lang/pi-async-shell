// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePattern, MAX_PATTERN_LENGTH } from "../src/core/pattern.ts";

test("the pattern guard rejects nested repetition and oversized sources", () => {
  for (const source of ["(x+)+y", "(a*b)+", "((a+))?", "(a+){2}"]) {
    assert.throws(() => compilePattern(source, "test pattern"), /nested quantifiers/, source);
  }
  assert.throws(
    () => compilePattern("a".repeat(MAX_PATTERN_LENGTH + 1), "test pattern"),
    new RegExp(`the limit is ${MAX_PATTERN_LENGTH}`),
  );
});

test("escaped syntax and character classes do not create false nested groups", () => {
  for (const source of [String.raw`\[a+b+\]+`, String.raw`[(a+)+]`, String.raw`\(x+\)+`, "(ab|cd)+e", "a{2,4}"]) {
    assert.doesNotThrow(() => compilePattern(source, "test pattern"), source);
  }
  assert.equal(compilePattern("ready", "test pattern").test("ready"), true);
});

test("an optional quantifier inside a repeated group is rejected", () => {
  for (const source of [
    "^(a|a?)+$",
    "^(a?|a)+$",
    "(a?)+",
    "(a?)*",
    "(a?){2,4}",
    "((a?))+",
    "(?:a|b?)+",
    "(?<part>a?)+",
    "(a??)+",
    String.raw`(\(?)+`,
  ]) {
    assert.throws(() => compilePattern(source, "test pattern"), /nested quantifiers/, source);
  }
});

test("group syntax and literal question marks do not count as inner quantifiers", () => {
  for (const source of [
    "(?:ab)+",
    "(?:ab)+?",
    "(?=ab)a+",
    "(?!ab)a+",
    "(?<word>ab)+",
    "(?<=ab)c+",
    "(?<!ab)c+",
    "([a?])+",
    String.raw`(a\?)+`,
    "^https?://(?:[a-z]+)$",
    "^(foo|bar)?$",
  ]) {
    assert.doesNotThrow(() => compilePattern(source, "test pattern"), source);
  }
});

test("invalid regular expressions identify the argument that rejected them", () => {
  assert.throws(() => compilePattern("[unclosed", "shell_read pattern"), /invalid shell_read pattern/);
});
