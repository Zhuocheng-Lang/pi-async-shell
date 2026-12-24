// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { logPathsFor, resolvePromotedTarget } from "../src/core/paths.ts";

test("junction targets normalize extended drive and UNC prefixes", () => {
  const base = "C:\\project\\workspace";
  assert.equal(resolvePromotedTarget(base, "\\\\?\\C:\\project\\sessions\\sh_test", "win32"), "C:\\project\\sessions\\sh_test");
  assert.equal(resolvePromotedTarget(base, "\\\\?\\UNC\\server\\share\\sh_test", "win32"), "\\\\server\\share\\sh_test");
});

test("pty paths share the combined recording while stderr stays separate", () => {
  const pty = logPathsFor("execution", "pty");
  assert.equal(pty.stdout, pty.combined);
  assert.equal(pty.ptyView, pty.combined);
  assert.notEqual(pty.stderr, pty.combined);
  const pipe = logPathsFor("execution", "pipe");
  assert.notEqual(pipe.stdout, pipe.combined);
  assert.equal(pipe.ptyView, undefined);
});
