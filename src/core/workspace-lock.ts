// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { bootId, identityAlive, processIdentity } from "./platform/identity.ts";
import type { RegistryPaths } from "./paths.ts";

export interface LockHolder {
  pid: number;
  start: number;
  bootId: string;
  sessionId: string;
  acquiredAt: number;
  ownerToken: string;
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
  const holder: LockHolder = {
    ...identity,
    start,
    sessionId,
    acquiredAt: Date.now(),
    ownerToken: randomBytes(16).toString("hex"),
  };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      writeFileSync(paths.lockFile, JSON.stringify(holder), { flag: "wx" });
      return { owned: true, holder };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return { owned: false, reason: String(error) };
      const existing = readLock(paths);
      if (existing && identityAlive({ bootId: existing.bootId, pid: existing.pid, start: existing.start })) {
        return { owned: false, holder: existing, reason: "another process owns this workspace" };
      }
      if (!removeStaleLock(paths)) {
        const current = readLock(paths);
        if (current && identityAlive({ bootId: current.bootId, pid: current.pid, start: current.start })) {
          return { owned: false, holder: current, reason: "another process owns this workspace" };
        }
      }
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

export function releaseWorkspaceLock(paths: RegistryPaths, ownerToken: string): void {
  if (!ownerToken) return;
  const temporary = `${paths.lockFile}.release-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(paths.lockFile, temporary);
  } catch {
    return;
  }
  const existing = readLockFile(temporary);
  if (existing && existing.pid === process.pid && existing.ownerToken === ownerToken) {
    safeUnlink(temporary);
    return;
  }
  restoreLock(temporary, paths.lockFile);
}

function removeStaleLock(paths: RegistryPaths): boolean {
  const temporary = `${paths.lockFile}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    renameSync(paths.lockFile, temporary);
  } catch {
    return false;
  }
  const moved = readLockFile(temporary);
  if (moved && identityAlive({ bootId: moved.bootId, pid: moved.pid, start: moved.start })) {
    restoreLock(temporary, paths.lockFile);
    return false;
  }
  safeUnlink(temporary);
  return true;
}

function readLockFile(path: string): LockHolder | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LockHolder;
  } catch {
    return undefined;
  }
}

function restoreLock(temporary: string, lockFile: string): void {
  try {
    linkSync(temporary, lockFile);
  } catch {}
  safeUnlink(temporary);
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function readStart(pid: number): number | undefined {
  return processIdentity(pid)?.start;
}
