// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";

export interface LogCursorIdentity {
  id: string;
  stream: "combined" | "stdout" | "stderr" | "ptyView";
  path: string;
  consumer?: string;
}

interface CursorPayload {
  v: 1;
  id: string;
  stream: "combined" | "stdout" | "stderr" | "ptyView";
  offset: number;
  dev: string;
  ino: string;
  consumer: string;
  fingerprint: string;
}

const FINGERPRINT_BYTES = 4096;

function consumerOf(identity: LogCursorIdentity): string {
  return identity.consumer ?? "default";
}

function checksum(payload: string): string {
  return createHash("sha256").update(payload).digest("base64url").slice(0, 22);
}

async function readSlice(path: string, start: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Hash a bounded immutable sample of the prefix before a cursor position. */
async function fileFingerprint(path: string, offset: number): Promise<string> {
  const head = await readSlice(path, 0, Math.min(offset, FINGERPRINT_BYTES));
  const tailStart = Math.max(0, offset - FINGERPRINT_BYTES);
  const tail = await readSlice(path, tailStart, offset - tailStart);
  return createHash("sha256").update(head).update("|").update(tail).digest("base64url").slice(0, 22);
}

function encode(payload: CursorPayload): string {
  const json = JSON.stringify(payload);
  return `lc1.${Buffer.from(json, "utf8").toString("base64url")}.${checksum(json)}`;
}

function decode(token: string): CursorPayload {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "lc1") throw new Error("invalid log cursor");
  const json = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
  if (checksum(json) !== parts[2]) throw new Error("invalid log cursor checksum");
  const value = JSON.parse(json) as Partial<CursorPayload>;
  if (
    value.v !== 1 || typeof value.id !== "string" ||
    !["combined", "stdout", "stderr", "ptyView"].includes(value.stream ?? "") ||
    !Number.isSafeInteger(value.offset) || (value.offset ?? -1) < 0 ||
    typeof value.dev !== "string" || typeof value.ino !== "string" || typeof value.consumer !== "string" ||
    typeof value.fingerprint !== "string"
  ) throw new Error("invalid log cursor payload");
  return value as CursorPayload;
}

/** Issue a position whose generation can be checked again after a Pi restart. */
export async function issueLogCursor(
  path: string,
  identity: LogCursorIdentity & { byteOffset: number },
): Promise<string> {
  const info = await stat(path, { bigint: true });
  if (!Number.isSafeInteger(identity.byteOffset) || identity.byteOffset < 0 || identity.byteOffset > info.size) {
    throw new Error(`log cursor position ${identity.byteOffset} is outside the retained log`);
  }
  return encode({
    v: 1, id: identity.id, stream: identity.stream, offset: identity.byteOffset,
    dev: String(info.dev), ino: String(info.ino), consumer: consumerOf(identity),
    fingerprint: await fileFingerprint(path, identity.byteOffset),
  });
}

/** Read the checked execution, stream and consumer carried by a cursor token. */
export function logCursorTarget(token: string): { id: string; stream: CursorPayload["stream"]; consumer: string } {
  const payload = decode(token);
  return { id: payload.id, stream: payload.stream, consumer: payload.consumer };
}

/** Resolve only the exact execution, stream, consumer and log generation issued earlier. */
export async function resolveLogCursor(token: string, identity: LogCursorIdentity): Promise<number> {
  const payload = decode(token);
  if (payload.id !== identity.id) throw new Error("log cursor belongs to a different execution");
  if (payload.stream !== identity.stream) throw new Error("log cursor belongs to a different stream");
  if (payload.consumer !== consumerOf(identity)) throw new Error("log cursor belongs to a different consumer");
  const info = await stat(identity.path, { bigint: true });
  if (payload.dev !== String(info.dev) || payload.ino !== String(info.ino)) {
    throw new Error("log cursor generation changed because the log was replaced");
  }
  if (info.size < payload.offset) {
    throw new Error(`log was truncated below cursor position ${payload.offset}; start a new read instead`);
  }
  if (await fileFingerprint(identity.path, payload.offset) !== payload.fingerprint) {
    throw new Error("log cursor generation changed because the log was truncated or rolled");
  }
  return payload.offset;
}
