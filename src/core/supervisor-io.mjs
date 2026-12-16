// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The two records a supervisor writes, in plain JavaScript.
 *
 * A supervisor is spawned with a bare `node`, from wherever the package was
 * installed, which is always under `node_modules`. Node refuses to strip types
 * there (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and a static import of a
 * `.ts` module fails at link time — before any code runs, so nothing can catch
 * it. Every module in a supervisor's import graph must therefore be JavaScript.
 *
 * These functions live here rather than in `records.ts` so that the registry and
 * the supervisors share one implementation instead of two copies that drift.
 * `records.ts` re-exports them.
 */

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";

/**
 * Write JSON so that a reader sees the old file or the new one, never a partial
 * one. A crash between the write and the rename leaves the previous contents in
 * place and a stray `.tmp` beside the record, and the suffix names the failure.
 *
 * @param {string} path
 * @param {unknown} value
 */
export function writeJsonAtomicSync(path, value) {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(value, null, 2));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Number to name, first name wins so SIGABRT beats its SIGIOT alias.
 *
 * `os.constants.signals` is the same table every platform reports through, so
 * one inversion serves Linux, macOS and Windows.
 *
 * @type {Map<number, string>}
 */
const SIGNAL_NAMES = new Map();
for (const [name, number] of Object.entries(osConstants.signals)) {
  if (!SIGNAL_NAMES.has(number)) SIGNAL_NAMES.set(number, name);
}

/**
 * Normalize a child outcome into the exit record every supervisor seals.
 *
 * A `ChildProcess` names a signal; node-pty numbers it, and node-pty keeps
 * `exitCode: 0` beside a fatal signal. Writing either form straight to disk made
 * the live status path read a signal and the adoption path read a success, so
 * the two disagreed about the same execution. Normalizing here gives one record
 * shape, and keeps `ShellHandle.signal` a name rather than a number.
 *
 * @param {number | null | undefined} code
 * @param {number | string | null | undefined} signal
 * @param {number} [endedAt]
 * @returns {{ exitCode: number | null, signal?: string, endedAt: number }}
 */
export function exitRecord(code, signal, endedAt = Date.now()) {
  const name =
    typeof signal === "string"
      ? signal
      : typeof signal === "number" && signal > 0
        ? SIGNAL_NAMES.get(signal)
        : undefined;
  return name ? { exitCode: null, signal: name, endedAt } : { exitCode: code ?? null, endedAt };
}

/**
 * Windows named pipes cannot half-close before receiving the acknowledgement.
 * One JSON line frames one request, including embedded newlines and NULs.
 * @param {import("node:net").Socket} socket
 * @param {(text: string) => void} write
 */
export function receivePipeInput(socket, write) {
  let frame = "";
  socket.setEncoding("utf8");
  socket.on("data", function receive(chunk) {
    frame += chunk;
    if (!frame.includes("\n")) return;
    socket.off("data", receive);
    try {
      const input = JSON.parse(frame);
      if (typeof input !== "string") throw new TypeError("Expected PTY input text");
      write(input);
    } catch {
      socket.end(Buffer.from([0]));
      return;
    }
    socket.end(Buffer.from([1]));
  });
}