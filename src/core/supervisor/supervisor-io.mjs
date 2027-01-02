// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { constants as osConstants } from "node:os";

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_BACKOFF_MS = [10, 20, 40, 80, 160, 200];

/**
 * Antivirus and indexer handles briefly lock freshly closed files on Windows (ERROR_ACCESS_DENIED).
 * @param {unknown} error
 * @param {NodeJS.Platform} platform
 */
export function isTransientAtomicRenameError(error, platform = process.platform) {
  if (platform !== "win32") return false;
  const code = /** @type {NodeJS.ErrnoException | null | undefined} */ (error)?.code;
  return typeof code === "string" && TRANSIENT_RENAME_CODES.has(code);
}

/**
 * @param {string} path
 * @param {unknown} value
 * @param {{ platform?: NodeJS.Platform; renameImpl?: (from: string, to: string) => void; unlinkImpl?: (target: string) => void }} [options]
 */
export function writeJsonAtomicSync(path, value, options = {}) {
  const platform = options.platform ?? process.platform;
  const doRename = options.renameImpl ?? renameSync;
  const doUnlink = options.unlinkImpl ?? unlinkSync;
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, JSON.stringify(value, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        doRename(tmp, path);
        renamed = true;
        return;
      } catch (error) {
        if (attempt >= 4 || !isTransientAtomicRenameError(error, platform)) throw error;
      }
    }
  } finally {
    if (!renamed) {
      try { doUnlink(tmp); } catch {}
    }
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 * @param {boolean} [sync]
 * @param {{
 *   platform?: NodeJS.Platform;
 *   renameImpl?: (from: string, to: string) => Promise<void>;
 *   unlinkImpl?: (target: string) => Promise<void>;
 *   sleepImpl?: (ms: number) => Promise<void>;
 * }} [options]
 * @returns {Promise<void>}
 */
export async function writeJsonAtomicAsync(path, value, sync = true, options = {}) {
  const platform = options.platform ?? process.platform;
  const renameFile = options.renameImpl ?? ((from, to) => rename(from, to));
  const unlinkFile = options.unlinkImpl ?? ((target) => unlink(target));
  const sleep = options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(value, null, 2));
      if (sync) await handle.sync();
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFile(tmp, path);
        renamed = true;
        return;
      } catch (error) {
        if (attempt >= RENAME_BACKOFF_MS.length || !isTransientAtomicRenameError(error, platform)) throw error;
        await sleep(RENAME_BACKOFF_MS[attempt]);
      }
    }
  } finally {
    if (!renamed) {
      await unlinkFile(tmp).catch(() => {});
    }
  }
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
