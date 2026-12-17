// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";

export interface LogCursorIdentity {
  id: string;
  stream: "combined" | "stdout" | "stderr";
  path: string;
  consumer?: string;
}

interface CursorPayload {
  v: 1;
  id: string;
  stream: "combined" | "stdout" | "stderr";
  offset: number;
  dev: string;
  ino: string;
  consumer: string;
}

function consumerOf(identity: LogCursorIdentity): string {
  return identity.consumer ?? "default";
}

function checksum(payload: string): string {
  return createHash("sha256").update(payload).digest("base64url").slice(0, 22);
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
    !["combined", "stdout", "stderr"].includes(value.stream ?? "") ||
    !Number.isSafeInteger(value.offset) || (value.offset ?? -1) < 0 ||
    typeof value.dev !== "string" || typeof value.ino !== "string" || typeof value.consumer !== "string"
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
  return payload.offset;
}
