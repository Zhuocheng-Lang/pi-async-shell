// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export function writeJsonAtomicSync(path: string, value: unknown): void;
export function receivePipeInput(socket: import("node:net").Socket, write: (text: string) => void): void;

export function exitRecord(
  code: number | null | undefined,
  signal: number | string | null | undefined,
  endedAt?: number,
): { exitCode: number | null; signal?: string; endedAt: number };
