// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { constants, tmpdir } from "node:os";
import { receivePipeInput } from "../src/core/supervisor/supervisor-io.mjs";
import { ptyInputPath } from "../src/core/spawn.ts";
import { createServer } from "node:net";
import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { rename as renameAsyncFs } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  exitRecord,
  readDeltaSync,
  readJson,
  requestFileName,
  sanitizeRequest,
  sizeOf,
  writePtyInput,
  writeJsonAtomic,
  writeJsonAtomicSync,
} from "../src/core/records.ts";
import { tempCwd } from "./helpers.ts";

test("the exit record names a signal and drops a contradictory exit code", () => {
  assert.deepEqual(exitRecord(0, constants.signals.SIGTERM, 7), { exitCode: null, signal: "SIGTERM", endedAt: 7 });
  assert.deepEqual(exitRecord(0, "SIGKILL", 7), { exitCode: null, signal: "SIGKILL", endedAt: 7 });

  assert.deepEqual(exitRecord(0, 0, 7), { exitCode: 0, endedAt: 7 });
  assert.deepEqual(exitRecord(0, null, 7), { exitCode: 0, endedAt: 7 });
  assert.deepEqual(exitRecord(0, undefined, 7), { exitCode: 0, endedAt: 7 });
  assert.deepEqual(exitRecord(2, undefined, 7), { exitCode: 2, endedAt: 7 });
  assert.deepEqual(exitRecord(null, undefined, 7), { exitCode: null, endedAt: 7 });

  assert.deepEqual(exitRecord(0, constants.signals.SIGABRT, 7), { exitCode: null, signal: "SIGABRT", endedAt: 7 });
});

const WINDOW = 256 * 1024;

function writeFixture(text: string): string {
  const dir = tempCwd("pas-records-");
  const path = join(dir, "combined.log");
  writeFileSync(path, text);
  return path;
}

function digestOf(name: string): string {
  const parts = name.split(".");
  assert.equal(parts.length, 4, "expected <key>.<digest>.<kind>.json, got " + name);
  return parts[1] as string;
}

test("a request key the sanitizer changed carries a digest of the key it was given", () => {
  assert.equal(sanitizeRequest("build one"), "build_one");
  assert.equal(sanitizeRequest("build/one"), "build_one");
  const spaced = requestFileName("build one", "start");
  const slashed = requestFileName("build/one", "start");
  assert.notEqual(spaced, slashed, "two requests with one sanitized spelling must not share a file");
  assert.match(spaced, /^build_one\.[0-9a-f]{12}\.start\.json$/);
  assert.match(slashed, /^build_one\.[0-9a-f]{12}\.start\.json$/);
  assert.equal(digestOf(spaced).length, 12, "the digest is twelve hex characters");
  assert.match(digestOf(spaced), /^[0-9a-f]{12}$/);
});

test("a request key that needed no sanitizing carries no digest", () => {
  assert.equal(requestFileName("build_one", "start"), "build_one.start.json");
  assert.equal(requestFileName("sh_1.cwd", "send"), "sh_1.cwd.send.json");
});

test("a start request and a send request with one key are two file names", () => {
  assert.equal(requestFileName("shared-key", "start"), "shared-key.start.json");
  assert.equal(requestFileName("shared-key", "send"), "shared-key.send.json");

  assert.equal(
    requestFileName("build one", "send"),
    "build_one." + digestOf(requestFileName("build one", "start")) + ".send.json",
  );
});

test("two request keys sharing their first ninety-six characters get different files", () => {
  const shared = "x".repeat(96);
  assert.equal(sanitizeRequest(shared + "left").length, 96, "the sanitizer keeps ninety-six characters and no more");
  const left = requestFileName(shared + "left", "start");
  const right = requestFileName(shared + "right", "start");
  assert.notEqual(left, right, "truncation is part of the sanitizer, so the digest has to cover the whole key");
  assert.match(left, /^x{96}\.[0-9a-f]{12}\.start\.json$/);
});

test("the sanitizer keeps the characters a file name may hold and replaces the rest", () => {
  assert.equal(sanitizeRequest("build_one.start-9"), "build_one.start-9");
  assert.equal(sanitizeRequest("a b"), "a_b");
  assert.equal(sanitizeRequest("a/b:c"), "a_b_c");
  assert.equal(sanitizeRequest("a\u0000b"), "a_b");
});

test("a delta read of a missing file reports nothing and keeps the offset", () => {
  const dir = tempCwd("pas-records-");
  assert.deepEqual(readDeltaSync(join(dir, "absent.log"), 7), { text: "", nextOffset: 7 });
});

test("a delta read at or past the end reports nothing and keeps the offset", () => {
  const text = "héllo 中";
  const path = writeFixture(text);
  const size = Buffer.byteLength(text);
  assert.deepEqual(readDeltaSync(path, size), { text: "", nextOffset: size });
  assert.deepEqual(readDeltaSync(path, size + 10), { text: "", nextOffset: size + 10 });
});

test("a delta read smaller than the window returns the file whole", () => {
  const text = "héllo 中 🙂\n";
  const path = writeFixture(text);
  assert.ok(Buffer.byteLength(text) < WINDOW);
  assert.deepEqual(readDeltaSync(path, 0), { text, nextOffset: Buffer.byteLength(text) });
});

test("a window that cuts a character loses no byte across two reads", () => {
  const text = "中".repeat(90_000);
  const path = writeFixture(text);
  const size = Buffer.byteLength(text);
  assert.ok(size > WINDOW, "the fixture must exceed one read window");

  const first = readDeltaSync(path, 0);
  assert.equal(first.nextOffset, Buffer.byteLength(first.text), "the text is exactly the bytes the offset consumed");
  assert.ok(first.text.length > 0);
  assert.ok(first.text.length < text.length, "one read must not return the whole file");
  assert.equal(first.text.includes("\ufffd"), false, "a character split by the window decoded to U+FFFD");

  const second = readDeltaSync(path, first.nextOffset);
  assert.equal(second.text.includes("\ufffd"), false);
  assert.equal(first.text + second.text, text, "the second read resumes where the first stopped");
  assert.equal(second.nextOffset, size);
});

test("an atomic write leaves the record and no temporary file beside it", async () => {
  const dir = tempCwd("pas-records-");
  const record = join(dir, "sh_1.json");
  writeJsonAtomicSync(record, { id: "sh_1", status: "running" });
  assert.deepEqual(readdirSync(dir), ["sh_1.json"], "a completed write leaves no .tmp behind");
  assert.deepEqual(readJson(record), { id: "sh_1", status: "running" });

  await writeJsonAtomic(record, { id: "sh_1", status: "completed" });
  assert.deepEqual(readdirSync(dir), ["sh_1.json"]);
  assert.deepEqual(readJson(record), { id: "sh_1", status: "completed" });
  assert.equal(sizeOf(record), Buffer.byteLength(JSON.stringify({ id: "sh_1", status: "completed" }, null, 2)));
});

function transientError(code: string): NodeJS.ErrnoException {
  const error = new Error("simulated lock: " + code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

test("async atomic rename retries EPERM, EACCES and EBUSY on Windows and leaves no temporary file", async () => {
  const dir = tempCwd("pas-records-retry-");
  const record = join(dir, "meta.json");
  writeJsonAtomicSync(record, { status: "starting" });
  const codes = ["EPERM", "EACCES", "EBUSY"];
  let attempts = 0;
  const delays: number[] = [];
  await writeJsonAtomic(record, { status: "running" }, true, {
    platform: "win32",
    sleepImpl: async (ms) => { delays.push(ms); },
    renameImpl: async (from, to) => {
      const code = codes[attempts];
      attempts += 1;
      if (code) throw transientError(code);
      await renameAsyncFs(from, to);
    },
  });
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [10, 20, 40]);
  assert.deepEqual(readJson(record), { status: "running" });
  assert.deepEqual(readdirSync(dir), ["meta.json"]);
});

test("async atomic rename does not retry non-Windows locks or non-transient codes and cleans up tmp", async () => {
  const dir = tempCwd("pas-records-noretry-");
  const record = join(dir, "meta.json");
  let attempts = 0;
  await assert.rejects(writeJsonAtomic(record, { x: 1 }, false, {
    platform: "linux",
    renameImpl: async () => { attempts += 1; throw transientError("EPERM"); },
  }), /EPERM/);
  assert.equal(attempts, 1);
  assert.deepEqual(readdirSync(dir), []);

  attempts = 0;
  await assert.rejects(writeJsonAtomic(record, { x: 1 }, false, {
    platform: "win32",
    renameImpl: async () => { attempts += 1; throw transientError("ENOENT"); },
  }), /ENOENT/);
  assert.equal(attempts, 1);
  assert.deepEqual(readdirSync(dir), []);
});

test("async and sync atomic writers keep the last error after exhausting retries and remove tmp", async () => {
  const dir = tempCwd("pas-records-exhaust-");
  const record = join(dir, "meta.json");
  const delays: number[] = [];
  await assert.rejects(writeJsonAtomic(record, { x: 1 }, true, {
    platform: "win32",
    sleepImpl: async (ms) => { delays.push(ms); },
    renameImpl: async () => { throw transientError("EPERM"); },
  }), (error: unknown) => (error as NodeJS.ErrnoException).code === "EPERM" && /simulated lock/.test((error as Error).message));
  assert.deepEqual(delays, [10, 20, 40, 80, 160, 200]);
  assert.deepEqual(readdirSync(dir), []);

  let syncAttempts = 0;
  writeJsonAtomicSync(record, { ok: true }, {
    platform: "win32",
    renameImpl: (from, to) => {
      syncAttempts += 1;
      if (syncAttempts < 5) throw transientError("EACCES");
      renameSync(from, to);
    },
  });
  assert.equal(syncAttempts, 5);
  assert.deepEqual(readJson(record), { ok: true });

  syncAttempts = 0;
  assert.throws(() => writeJsonAtomicSync(record, { ok: false }, {
    platform: "win32",
    renameImpl: () => { syncAttempts += 1; throw transientError("EBUSY"); },
  }), /EBUSY/);
  assert.equal(syncAttempts, 5);
  assert.deepEqual(readdirSync(dir), ["meta.json"]);
  assert.deepEqual(readJson(record), { ok: true });
});

test("a record that is not valid JSON reads as absent", () => {
  const dir = tempCwd("pas-records-");
  writeFileSync(join(dir, "truncated.json"), '{"id": "sh_1", "status":');
  writeFileSync(join(dir, "plain.json"), "not json at all");
  writeFileSync(join(dir, "empty.json"), "");
  assert.equal(readJson(join(dir, "truncated.json")), undefined);
  assert.equal(readJson(join(dir, "plain.json")), undefined);
  assert.equal(readJson(join(dir, "empty.json")), undefined);
  assert.equal(readJson(join(dir, "absent.json")), undefined);
});

test("sizeOf reports zero for a path that does not exist", () => {
  const dir = tempCwd("pas-records-");
  assert.equal(sizeOf(join(dir, "absent.log")), 0);
});

test("pty input endpoints scope Windows pipe names and shorten long POSIX socket paths", () => {
  const a = tempCwd("pas-sock-a-");
  const b = tempCwd("pas-sock-b-");
  const winA = ptyInputPath(a, "records", "win32");
  const winB = ptyInputPath(b, "records", "win32");
  assert.match(winA, /^\\\\.\\pipe\\pi-async-shell-records-[0-9a-f]{24}$/);
  assert.notEqual(winA, winB);
  const longDir = join(a, "x".repeat(120));
  const fallback = ptyInputPath(longDir, "records", "linux");
  assert.equal(Buffer.byteLength(fallback) < 104, true);
  assert.equal(dirname(fallback), tmpdir());
});

test("writePtyInput reports false when no supervisor is listening", { timeout: 15_000 }, async () => {
  const endpoint = ptyInputPath(tempCwd("pas-records-"), "records");
  assert.equal(await writePtyInput(endpoint, "nobody is listening"), false);
});

test("writePtyInput delivers bytes and waits for the supervisor acknowledgement", { timeout: 15_000 }, async () => {
  const endpoint = ptyInputPath(tempCwd("pas-records-"), "records");
  let received = "";
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (process.platform === "win32") {
      return receivePipeInput(socket, (text) => { received = text; });
    }
    socket.setEncoding("utf8");
    socket.on("data", (data) => { received += data; });
    socket.on("end", () => socket.end(Buffer.from([1])));
  });
  server.listen(endpoint);
  await once(server, "listening");
  try {
    const input = "hello-socket\n终端\0";
    assert.equal(await writePtyInput(endpoint, input), true);
    assert.equal(received, input);
  } finally {
    server.close();
    await once(server, "close");
  }
});
