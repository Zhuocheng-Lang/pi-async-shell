// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  bootId,
  lockHolderLiveness,
  lockHolderLivenessAsync,
  processIdentity,
  processIdentityAsync,
} from "./platform/identity.ts";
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

interface GateIdentity {
  pid: number;
  start: number;
  bootId: string;
}

const TICKET_NAME = /^t-(\d{10})-([0-9a-f]{24})$/;
const CHOOSING_NAME = /^c-([0-9a-f]{24})$/;
const TRANSIENT_LOCK_FAILURES = new Set([
  "cannot read own process identity",
  "cannot verify workspace lock holder liveness",
  "could not acquire the workspace lock",
]);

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

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const found = readLockEntry(paths);
    let expectedRaw: string | undefined;
    if (found) {
      if (!found.holder) {
        expectedRaw = found.raw;
      } else {
        const liveness = lockHolderLiveness(found.holder);
        if (liveness === "alive") {
          return { owned: false, holder: found.holder, reason: "another process owns this workspace" };
        }
        if (liveness === "unknown") {
          return { owned: false, reason: "cannot verify workspace lock holder liveness" };
        }
        expectedRaw = found.raw;
      }
    }

    const gate = acquireGate(paths.lockFile, holder);
    if (!gate.ticketPath) {
      if (gate.unknown) return { owned: false, reason: "cannot verify workspace lock holder liveness" };
      continue;
    }
    try {
      try {
        writeFileSync(paths.lockFile, JSON.stringify(holder), { flag: "wx" });
        return { owned: true, holder };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") return { owned: false, reason: String(error) };
        if (expectedRaw !== undefined && readRawFile(paths.lockFile) === expectedRaw) {
          safeUnlink(paths.lockFile);
        }
      }
    } finally {
      releaseGate(gate.ticketPath);
    }
  }
  return { owned: false, reason: "could not acquire the workspace lock" };
}

export async function acquireWorkspaceLockAsync(
  paths: RegistryPaths,
  sessionId: string,
  options?: { timeoutMs?: number; retryDelayMs?: number },
): Promise<LockResult> {
  const deadline = Date.now() + (options?.timeoutMs ?? 8_000);
  const retryDelayMs = options?.retryDelayMs ?? 250;
  let result = await acquireWorkspaceLockAttemptAsync(paths, sessionId);
  while (!result.owned && result.reason && TRANSIENT_LOCK_FAILURES.has(result.reason) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    result = await acquireWorkspaceLockAttemptAsync(paths, sessionId);
  }
  return result;
}

async function acquireWorkspaceLockAttemptAsync(paths: RegistryPaths, sessionId: string): Promise<LockResult> {
  const start = (await processIdentityAsync(process.pid))?.start;
  if (start === undefined) return { owned: false, reason: "cannot read own process identity" };
  const holder: LockHolder = {
    bootId: bootId(),
    pid: process.pid,
    start,
    sessionId,
    acquiredAt: Date.now(),
    ownerToken: randomBytes(16).toString("hex"),
  };

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const found = readLockEntry(paths);
    let expectedRaw: string | undefined;
    if (found) {
      if (!found.holder) {
        expectedRaw = found.raw;
      } else {
        const liveness = await lockHolderLivenessAsync(found.holder);
        if (liveness === "alive") {
          return { owned: false, holder: found.holder, reason: "another process owns this workspace" };
        }
        if (liveness === "unknown") {
          return { owned: false, reason: "cannot verify workspace lock holder liveness" };
        }
        expectedRaw = found.raw;
      }
    }

    const gate = await acquireGateAsync(paths.lockFile, holder);
    if (!gate.ticketPath) {
      if (gate.unknown) return { owned: false, reason: "cannot verify workspace lock holder liveness" };
      continue;
    }
    try {
      try {
        writeFileSync(paths.lockFile, JSON.stringify(holder), { flag: "wx" });
        return { owned: true, holder };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") return { owned: false, reason: String(error) };
        if (expectedRaw !== undefined && readRawFile(paths.lockFile) === expectedRaw) {
          safeUnlink(paths.lockFile);
        }
      }
    } finally {
      releaseGate(gate.ticketPath);
    }
  }
  return { owned: false, reason: "could not acquire the workspace lock" };
}

export function readLock(paths: RegistryPaths): LockHolder | undefined {
  return readLockEntry(paths)?.holder;
}

export function releaseWorkspaceLock(paths: RegistryPaths, ownerToken: string): void {
  if (!ownerToken) return;
  const me: GateIdentity = { pid: process.pid, start: readStart(process.pid) ?? 0, bootId: bootId() };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const gate = acquireGate(paths.lockFile, me);
    if (!gate.ticketPath) return;
    try {
      const existing = readLock(paths);
      if (existing && existing.pid === process.pid && existing.ownerToken === ownerToken) {
        safeUnlink(paths.lockFile);
      }
      return;
    } finally {
      releaseGate(gate.ticketPath);
    }
  }
}

function acquireGate(lockFile: string, me: GateIdentity): { ticketPath?: string; unknown: boolean } {
  const gateDir = join(dirname(lockFile), ".lock-gate");
  mkdirSync(gateDir, { recursive: true });
  const token = randomBytes(12).toString("hex");
  const choosingPath = join(gateDir, `c-${token}`);
  const deadline = performance.now() + 150;
  let ticketPath: string | undefined;
  let granted = false;

  try {
    writeFileSync(choosingPath, JSON.stringify(me), { flag: "wx" });
    let maxTicket = 0;
    for (const name of readdirSync(gateDir)) {
      const match = TICKET_NAME.exec(name);
      if (match) maxTicket = Math.max(maxTicket, Number(match[1]));
    }
    const ticket = maxTicket + 1;
    const myTicketName = `t-${String(ticket).padStart(10, "0")}-${token}`;
    ticketPath = join(gateDir, myTicketName);
    writeFileSync(ticketPath, JSON.stringify(me), { flag: "wx" });
    safeUnlink(choosingPath);

    while (performance.now() < deadline) {
      let blocked = false;
      let unknown = false;
      let cleanedDead = false;

      for (const name of readdirSync(gateDir)) {
        if (name === myTicketName) continue;
        const entryPath = join(gateDir, name);
        const choosing = CHOOSING_NAME.test(name);
        const match = TICKET_NAME.exec(name);
        if (!choosing && !match) {
          blocked = true;
          unknown = true;
          break;
        }
        if (match) {
          const otherTicket = Number(match[1]);
          if (otherTicket > ticket || (otherTicket === ticket && name > myTicketName)) continue;
        }

        const other = readGateIdentity(entryPath);
        const liveness = other ? lockHolderLiveness(other, false) : "unknown";
        if (liveness === "dead") {
          safeUnlink(entryPath);
          cleanedDead = true;
          continue;
        }
        if (liveness === "unknown") {
          blocked = true;
          unknown = true;
          break;
        }
        blocked = true;
        break;
      }

      if (unknown) return { unknown: true };
      if (!blocked) {
        granted = true;
        return { ticketPath, unknown: false };
      }
      if (cleanedDead) continue;
      spinBriefly(2);
    }
    return { unknown: false };
  } catch {
    return { unknown: false };
  } finally {
    safeUnlink(choosingPath);
    if (!granted && ticketPath) safeUnlink(ticketPath);
  }
}

async function acquireGateAsync(lockFile: string, me: GateIdentity): Promise<{ ticketPath?: string; unknown: boolean }> {
  const gateDir = join(dirname(lockFile), ".lock-gate");
  mkdirSync(gateDir, { recursive: true });
  const token = randomBytes(12).toString("hex");
  const choosingPath = join(gateDir, `c-${token}`);
  const deadline = performance.now() + 150;
  let ticketPath: string | undefined;
  let granted = false;

  try {
    writeFileSync(choosingPath, JSON.stringify(me), { flag: "wx" });
    let maxTicket = 0;
    for (const name of readdirSync(gateDir)) {
      const match = TICKET_NAME.exec(name);
      if (match) maxTicket = Math.max(maxTicket, Number(match[1]));
    }
    const ticket = maxTicket + 1;
    const myTicketName = `t-${String(ticket).padStart(10, "0")}-${token}`;
    ticketPath = join(gateDir, myTicketName);
    writeFileSync(ticketPath, JSON.stringify(me), { flag: "wx" });
    safeUnlink(choosingPath);

    while (performance.now() < deadline) {
      let blocked = false;
      let unknown = false;
      let cleanedDead = false;

      for (const name of readdirSync(gateDir)) {
        if (name === myTicketName) continue;
        const entryPath = join(gateDir, name);
        const choosing = CHOOSING_NAME.test(name);
        const match = TICKET_NAME.exec(name);
        if (!choosing && !match) {
          blocked = true;
          unknown = true;
          break;
        }
        if (match) {
          const otherTicket = Number(match[1]);
          if (otherTicket > ticket || (otherTicket === ticket && name > myTicketName)) continue;
        }

        const other = readGateIdentity(entryPath);
        const liveness = other ? await lockHolderLivenessAsync(other, false) : "unknown";
        if (liveness === "dead") {
          safeUnlink(entryPath);
          cleanedDead = true;
          continue;
        }
        if (liveness === "unknown") {
          blocked = true;
          unknown = true;
          break;
        }
        blocked = true;
        break;
      }

      if (unknown) return { unknown: true };
      if (!blocked) {
        granted = true;
        return { ticketPath, unknown: false };
      }
      if (cleanedDead) continue;
      spinBriefly(2);
    }
    return { unknown: false };
  } catch {
    return { unknown: false };
  } finally {
    safeUnlink(choosingPath);
    if (!granted && ticketPath) safeUnlink(ticketPath);
  }
}

function spinBriefly(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
}

function readGateIdentity(path: string): GateIdentity | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<GateIdentity>;
    if (typeof parsed.pid !== "number" || typeof parsed.start !== "number" || typeof parsed.bootId !== "string") {
      return undefined;
    }
    return { pid: parsed.pid, start: parsed.start, bootId: parsed.bootId };
  } catch {
    return undefined;
  }
}

function releaseGate(ticketPath: string): void {
  safeUnlink(ticketPath);
}

function readLockEntry(paths: RegistryPaths): { raw: string; holder?: LockHolder } | undefined {
  try {
    const raw = readFileSync(paths.lockFile, "utf8");
    return { raw, holder: parseLock(raw) };
  } catch {
    return undefined;
  }
}

function readRawFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function parseLock(raw: string): LockHolder | undefined {
  try {
    const parsed = JSON.parse(raw) as LockHolder | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    if (typeof parsed.pid !== "number" || typeof parsed.start !== "number") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function readStart(pid: number): number | undefined {
  return processIdentity(pid)?.start;
}
