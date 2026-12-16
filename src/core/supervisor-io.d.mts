// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Declarations for `supervisor-io.mjs`.
 *
 * The implementation is plain JavaScript because the supervisors import it under
 * a bare `node`, which cannot strip types from an installed package. This file is
 * what lets a consumer whose `tsconfig` does not set `allowJs` type-check the
 * runtime it installed; without it the import is an implicit `any` (TS7016). It
 * ships with `src/`, so the published package carries it.
 */

/**
 * Write JSON so that a reader sees the old file or the new one, never a partial
 * one.
 */
export function writeJsonAtomicSync(path: string, value: unknown): void;
export function receivePipeInput(socket: import("node:net").Socket, write: (text: string) => void): void;

/**
 * Normalize a child outcome into the exit record every supervisor seals.
 */
export function exitRecord(
  code: number | null | undefined,
  signal: number | string | null | undefined,
  endedAt?: number,
): { exitCode: number | null; signal?: string; endedAt: number };