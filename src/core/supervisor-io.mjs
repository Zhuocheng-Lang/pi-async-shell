// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";

/** @param {string} path @param {unknown} value */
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

/** @type {Map<number, string>} */
const SIGNAL_NAMES = new Map();
for (const [name, number] of Object.entries(osConstants.signals)) {
  if (!SIGNAL_NAMES.has(number)) SIGNAL_NAMES.set(number, name);
}

/** @param {number | null | undefined} code @param {number | string | null | undefined} signal @param {number} [endedAt] @returns {{ exitCode: number | null, signal?: string, endedAt: number }} */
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
