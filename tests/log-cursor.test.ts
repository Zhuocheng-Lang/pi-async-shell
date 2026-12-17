import assert from "node:assert/strict";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { issueLogCursor, resolveLogCursor } from "../src/core/log-cursor.ts";
import { makeRegistry, tempCwd, waitFor } from "./helpers.ts";

const identity = (path: string) => ({ id: "sh_cursor", stream: "combined" as const, path });

test("a cursor resumes appended bytes and survives a consumer restart", async () => {
  const path = join(tempCwd("pas-cursor-"), "combined.log");
  writeFileSync(path, "");
  const start = await issueLogCursor(path, { ...identity(path), byteOffset: 0, consumer: "agent-a" });
  appendFileSync(path, "one\n");
  assert.equal(await resolveLogCursor(start, { ...identity(path), consumer: "agent-a" }), 0);
  const afterOne = await issueLogCursor(path, { ...identity(path), byteOffset: 4, consumer: "agent-a" });
  appendFileSync(path, "two\n");
  assert.equal(await resolveLogCursor(afterOne, { ...identity(path), consumer: "agent-a" }), 4);
  // Resolving in another process has no in-memory last-read position to share.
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
  await assert.rejects(resolveLogCursor(a.slice(0, -1) + "x", { ...identity(path), consumer: "a" }), /invalid|checksum/);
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
