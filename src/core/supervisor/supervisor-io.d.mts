// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export function writeJsonAtomicSync(
  path: string,
  value: unknown,
  options?: {
    platform?: NodeJS.Platform;
    renameImpl?: (from: string, to: string) => void;
    unlinkImpl?: (target: string) => void;
  },
): void;
export function isTransientAtomicRenameError(error: unknown, platform?: NodeJS.Platform): boolean;
export function writeJsonAtomicAsync(
  path: string,
  value: unknown,
  sync?: boolean,
  options?: {
    platform?: NodeJS.Platform;
    renameImpl?: (from: string, to: string) => Promise<void>;
    unlinkImpl?: (target: string) => Promise<void>;
    sleepImpl?: (ms: number) => Promise<void>;
  },
): Promise<void>;
export function receivePipeInput(socket: import("node:net").Socket, write: (text: string) => void): void;

export function exitRecord(
  code: number | null | undefined,
  signal: number | string | null | undefined,
  endedAt?: number,
): { exitCode: number | null; signal?: string; endedAt: number };
