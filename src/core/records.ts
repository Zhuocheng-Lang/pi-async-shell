// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The files a registry keeps on disk: atomic JSON, size and delta reads, the
 * PTY stdin socket, and the names that answer a replay key.
 *
 * Nothing here reads registry state. Each function takes a path and returns a
 * value, which is what lets the registry, the adoption path and a test share one
 * definition of "atomic" instead of three. Keeping the definition here is also
 * what keeps `registry.ts` about the state machine rather than about fs.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { open, rename } from "node:fs/promises";
import { connect } from "node:net";
import type { TerminalShellStatus } from "./types.ts";
import { completeUtf8Length } from "./utf8.ts";
import { exitRecord } from "./supervisor-io.mjs";

// The two records a supervisor writes are defined in plain JavaScript, because a
// supervisor's whole import graph has to be JavaScript. Re-exported here so the
// registry keeps one import site and one implementation.
export { exitRecord, writeJsonAtomicSync } from "./supervisor-io.mjs";

/**
 * A record that cannot be read is absent, not fatal. Every caller has an answer
 * for a missing record, and none of them has one for a throw on the read path.
 */
export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Normalize a child outcome into the exit record every supervisor seals.
 *
 * A `ChildProcess` names a signal; node-pty numbers it, and node-pty keeps
 * `exitCode: 0` beside a fatal signal. Writing either form straight to disk made
 * the live status path read a signal and the adoption path read a success, so
 * the two disagreed about the same execution. Normalizing here gives one record
 * shape, and keeps `ShellHandle.signal` a name rather than a number.
 */
export interface SealedExitRecord {
  exitCode: number | null;
  signal?: string;
  endedAt?: number;
  status?: TerminalShellStatus;
  error?: string;
}

/**
 * Read a sealed exit record through the same normalization that wrote it.
 *
 * A record on disk can predate the normalizer or be written by an older
 * release, so `signal` may still be a number next to a success exit code. Both
 * readers of this file go through here, because two readings of one record
 * produced two verdicts about one execution.
 */
export function readExitRecord(path: string): SealedExitRecord | undefined {
  const raw = readJson<{
    exitCode?: number | null;
    signal?: number | string | null;
    endedAt?: number;
    status?: TerminalShellStatus;
    error?: string;
  }>(path);
  if (!raw) return undefined;
  const { exitCode, signal } = exitRecord(raw.exitCode, raw.signal, raw.endedAt ?? 0);
  return {
    exitCode,
    ...(signal === undefined ? {} : { signal }),
    ...(raw.endedAt === undefined ? {} : { endedAt: raw.endedAt }),
    ...(raw.status === undefined ? {} : { status: raw.status }),
    ...(raw.error === undefined ? {} : { error: raw.error }),
  };
}

export function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * The bytes appended since an offset, cut on a character boundary.
 *
 * The next call resumes where this one stopped, so a character split by the
 * window would be lost for good. Stop on a boundary instead, and let the
 * following poll pick up the rest.
 */
export function readDeltaSync(path: string, offset: number): { text: string; nextOffset: number } {
  try {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return { text: "", nextOffset: offset };
      const length = Math.min(size - offset, 256 * 1024);
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, offset);
      const usable = completeUtf8Length(buffer.subarray(0, read));
      return { text: buffer.subarray(0, usable).toString("utf8"), nextOffset: offset + usable };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { text: "", nextOffset: offset };
  }
}

/** Write input and wait for the supervisor to acknowledge it. */
export async function writePtyInput(path: string, text: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const finish = (written: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(written);
    };
    socket.once("connect", () => {
      if (process.platform === "win32") socket.write(JSON.stringify(text) + "\n");
      else socket.end(text, "utf8");
    });
    socket.once("data", (chunk) => finish(chunk[0] === 1));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

export function sanitizeRequest(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
}

/**
 * Name the file that answers a replay key.
 *
 * Two problems share one file name, so it answers both. The sanitized form is
 * lossy: `"build one"` and `"build/one"` both become `build_one`, so the second
 * start would find the first one's record, return its handle, and never run its
 * command while reporting success. A key the sanitizer changed therefore carries
 * a digest of the exact string the caller passed. The kind is in the name too,
 * because one request key used by both `shell_start` and `shell_send` would
 * otherwise let a start replay answer with the id minted for a keystroke.
 */
export function requestFileName(request: string, kind: "start" | "send"): string {
  const safe = sanitizeRequest(request);
  const digest =
    safe === request ? "" : `.${createHash("sha256").update(request).digest("hex").slice(0, 12)}`;
  return `${safe}${digest}.${kind}.json`;
}

export async function writeJsonAtomic(path: string, value: unknown, sync = true): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(JSON.stringify(value, null, 2));
    if (sync) await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
}
