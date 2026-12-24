// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { issueLogCursor, resolveLogCursor } from "../src/core/log-cursor.ts";
import { pty } from "../src/core/platform/capabilities.ts";
import { makeRegistry, tempCwd, waitFor } from "./helpers.ts";

const identity = (path: string) => ({ id: "sh_cursor", stream: "combined" as const, path });
const tamper = (token: string): string => token.slice(0, -1) + (token.endsWith("x") ? "y" : "x");

test("a cursor resumes appended bytes and survives a consumer restart", async () => {
  const path = join(tempCwd("pas-cursor-"), "combined.log");
  writeFileSync(path, "");
  const start = await issueLogCursor(path, { ...identity(path), byteOffset: 0, consumer: "agent-a" });
  appendFileSync(path, "one\n");
  assert.equal(await resolveLogCursor(start, { ...identity(path), consumer: "agent-a" }), 0);
  const afterOne = await issueLogCursor(path, { ...identity(path), byteOffset: 4, consumer: "agent-a" });
  appendFileSync(path, "two\n");
  assert.equal(await resolveLogCursor(afterOne, { ...identity(path), consumer: "agent-a" }), 4);

  assert.equal(await resolveLogCursor(afterOne, { ...identity(path), consumer: "agent-a" }), 4);
});

test("cursor position is independent per consumer and binds identity and stream", async () => {
  const path = join(tempCwd("pas-cursor-"), "combined.log");
  writeFileSync(path, "one\ntwo\n");
  const a = await issueLogCursor(path, { ...identity(path), byteOffset: 0, consumer: "a" });
  const b = await issueLogCursor(path, { ...identity(path), byteOffset: 4, consumer: "b" });
  assert.equal(await resolveLogCursor(a, { ...identity(path), consumer: "a" }), 0);
  assert.equal(await resolveLogCursor(b, { ...identity(path), consumer: "b" }), 4);
  await assert.rejects(resolveLogCursor(a, { ...identity(path), consumer: "b" }), /consumer/);
  await assert.rejects(resolveLogCursor(a, { id: "sh_other", stream: "combined", path, consumer: "a" }), /execution/);
  await assert.rejects(resolveLogCursor(a, { id: "sh_cursor", stream: "stdout", path, consumer: "a" }), /stream/);
  await assert.rejects(resolveLogCursor(tamper(a), { ...identity(path), consumer: "a" }), /invalid|checksum/);
});

test("registry cursor reads only newly appended output and rejects another consumer", async () => {
  const cwd = tempCwd("pas-cursor-reg-");
  const gate = join(cwd, "go");
  const registry = makeRegistry(cwd);
  try {
    const handle = await registry.start({
      command: `echo first; while [ ! -f "${gate}" ]; do sleep 0.02; done; echo second`,
      scope: "session",
    });
    assert.equal(await waitFor(async () => (await registry.read({ id: handle.id, stream: "stdout" })).text.includes("first")), true);
    const first = await registry.read({ id: handle.id, stream: "stdout" });
    assert.ok(first.nextCursor);
    writeFileSync(gate, "");
    await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    const next = await registry.read({ id: handle.id, stream: "stdout", cursor: first.nextCursor });
    assert.equal(next.text, "second");
    assert.equal(next.range.startByte, 6);
    await assert.rejects(
      registry.read({ id: handle.id, cursor: first.nextCursor, consumer: "other" }),
      /consumer/,
    );
  } finally {
    await registry.shutdown("quit");
  }
});

test("truncation and file replacement fail closed instead of reading the wrong position", async () => {
  const dir = tempCwd("pas-cursor-");
  const path = join(dir, "combined.log");
  writeFileSync(path, "a complete line\n");
  const cursor = await issueLogCursor(path, { ...identity(path), byteOffset: 15, consumer: "a" });
  writeFileSync(path, "x\n");
  await assert.rejects(resolveLogCursor(cursor, { ...identity(path), consumer: "a" }), /truncated|position/);
  writeFileSync(path, "a complete line\n");
  const replacement = join(dir, "replacement.log");
  writeFileSync(replacement, "a complete line\n");
  renameSync(replacement, path);
  await assert.rejects(resolveLogCursor(cursor, { ...identity(path), consumer: "a" }), /generation|replaced/);
});

test("a ptyView cursor survives a restart and rejects truncation, roll, and tampering", async () => {
  const dir = tempCwd("pas-pty-cursor-");
  const path = join(dir, "combined.log");
  const ptyIdentity = (file = path) => ({ id: "sh_pty", stream: "ptyView" as const, path: file });
  writeFileSync(path, "first screen\r\n");
  const token = await issueLogCursor(path, { ...ptyIdentity(), byteOffset: 14, consumer: "view" });
  appendFileSync(path, "second screen\r\n");
  assert.equal(await resolveLogCursor(token, { ...ptyIdentity(), consumer: "view" }), 14);
  const moduleUrl = new URL("../src/core/log-cursor.ts", import.meta.url).href;
  const script = `import { resolveLogCursor } from ${JSON.stringify(moduleUrl)}; const offset = await resolveLogCursor(${JSON.stringify(token)}, ${JSON.stringify({ ...ptyIdentity(), consumer: "view" })}); process.stdout.write(String(offset));`;
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }), "14");
  await assert.rejects(resolveLogCursor(token, { ...ptyIdentity(), consumer: "other" }), /consumer/);
  await assert.rejects(resolveLogCursor(token, { id: "sh_other", stream: "ptyView", path, consumer: "view" }), /execution/);
  await assert.rejects(resolveLogCursor(token, { id: "sh_pty", stream: "combined", path, consumer: "view" }), /stream/);
  await assert.rejects(resolveLogCursor(tamper(token), { ...ptyIdentity(), consumer: "view" }), /invalid|checksum/);
  writeFileSync(path, "x\r\n");
  await assert.rejects(resolveLogCursor(token, { ...ptyIdentity(), consumer: "view" }), /truncated|position/);
  writeFileSync(path, "rolled".repeat(8));
  await assert.rejects(resolveLogCursor(token, { ...ptyIdentity(), consumer: "view" }), /generation|truncated|rolled/);
});

test("registry ptyView reads resume with a generation-checked cursor and reject a rolled recording", { skip: !pty }, async () => {
  const cwd = tempCwd("pas-pty-cursor-reg-");
  const gate = join(cwd, "go");
  const registry = makeRegistry(cwd);
  try {
    const handle = await registry.start({
      command: `printf "first-frame\\n"; while [ ! -f "${gate}" ]; do sleep 0.02; done; printf "second-frame\\n"`,
      binding: "pty",
      scope: "session",
    });
    assert.equal(
      await waitFor(async () => (await registry.read({ id: handle.id, stream: "ptyView" })).text.includes("first-frame")),
      true,
    );
    const first = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.ok(first.nextCursor, "a ptyView read returns a generation-checked cursor");
    const cursor = first.nextCursor!;
    writeFileSync(gate, "");
    const matched = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "second-frame", stream: "ptyView", from: cursor },
      waitMs: 5000,
    });
    assert.equal(matched.condition, "output");
    assert.match(matched.matched?.line ?? "", /second-frame/);
    await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    const resumed = await registry.read({ id: handle.id, stream: "ptyView", cursor });
    assert.equal(resumed.stream, "ptyView");
    assert.match(resumed.text, /second-frame/);
    assert.ok(resumed.nextCursor);
    await assert.rejects(registry.read({ id: "sh_other", stream: "ptyView", cursor }), /execution|unknown/);
    await assert.rejects(registry.read({ id: handle.id, stream: "combined", cursor }), /stream/);
    await assert.rejects(registry.read({ id: handle.id, stream: "ptyView", cursor, consumer: "other" }), /consumer/);
    await assert.rejects(
      registry.read({ id: handle.id, stream: "ptyView", cursor: tamper(cursor) }),
      /invalid|checksum/,
    );
    writeFileSync(handle.log.ptyView!, "rolled".repeat(16));
    await assert.rejects(
      registry.read({ id: handle.id, stream: "ptyView", cursor }),
      /generation|truncated|rolled/,
    );
  } finally {
    await registry.shutdown("quit");
  }
});
