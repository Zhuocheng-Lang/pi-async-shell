// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { bootId, identityAlive, processIdentity } from "./platform/identity.ts";
import type { RegistryPaths } from "./paths.ts";

export interface LockHolder {
  pid: number;
  start: number;
  bootId: string;
  sessionId: string;
  acquiredAt: number;
}

export interface LockResult {
  owned: boolean;
  holder?: LockHolder;
  reason?: string;
}

export function acquireWorkspaceLock(paths: RegistryPaths, sessionId: string): LockResult {
  const identity = { bootId: bootId(), pid: process.pid };
  const start = readStart(process.pid);
  if (start === undefined) return { owned: false, reason: "cannot read own process identity" };
  const holder: LockHolder = { ...identity, start, sessionId, acquiredAt: Date.now() };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(paths.lockFile, JSON.stringify(holder), { flag: "wx" });
      return { owned: true, holder };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return { owned: false, reason: String(error) };
      const existing = readLock(paths);
      if (!existing) {
        safeUnlink(paths.lockFile);
        continue;
      }
      if (identityAlive({ bootId: existing.bootId, pid: existing.pid, start: existing.start })) {
        return { owned: false, holder: existing, reason: "another process owns this workspace" };
      }
      safeUnlink(paths.lockFile);
    }
  }
  return { owned: false, reason: "could not acquire the workspace lock" };
}

export function readLock(paths: RegistryPaths): LockHolder | undefined {
  try {
    const raw = readFileSync(paths.lockFile, "utf8");
    const parsed = JSON.parse(raw) as LockHolder;
    if (typeof parsed.pid !== "number" || typeof parsed.start !== "number") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function releaseWorkspaceLock(paths: RegistryPaths): void {
  const existing = readLock(paths);
  if (!existing) return;
  if (existing.pid !== process.pid) return;
  safeUnlink(paths.lockFile);
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function readStart(pid: number): number | undefined {
  return processIdentity(pid)?.start;
}
