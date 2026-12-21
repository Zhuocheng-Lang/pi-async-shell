// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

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
import { exitRecord } from "./supervisor/supervisor-io.mjs";

export { exitRecord, writeJsonAtomicSync } from "./supervisor/supervisor-io.mjs";

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export interface SealedExitRecord {
  exitCode: number | null;
  signal?: string;
  endedAt?: number;
  status?: TerminalShellStatus;
  error?: string;
}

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
