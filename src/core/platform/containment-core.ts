// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type {
  ProcEntry,
  ProcIdentity,
  ProcStat,
  ProcessGroupRef,
  ProcessIdentity,
} from "../types.ts";

export const EXEC_TAG_ENV = "PI_ASYNC_SHELL_EXEC";

export interface ContainmentIdentity {
  bootId(): string;
  readProcess(pid: number): ProcStat | undefined;
  processIdentity(pid: number): ProcIdentity | undefined;
  pgidOf(pid: number): number | undefined;
  identityAlive(identity: ProcessIdentity | undefined): boolean;
  listProcesses(): ProcEntry[];
  descendantsOf(roots: readonly ProcessIdentity[]): number[];
  groupMembers(groups: readonly ProcessGroupRef[]): number[];
  taggedPids(tag: string): number[];
  readProcessAsync?(pid: number): Promise<ProcStat | undefined>;
  processIdentityAsync?(pid: number): Promise<ProcIdentity | undefined>;
  identityAliveAsync?(identity: ProcessIdentity | undefined): Promise<boolean>;
  descendantsOfAsync?(roots: readonly ProcessIdentity[]): Promise<number[]>;
}

export interface FenceOptions {
  tag: string;
  identities: readonly ProcessIdentity[];

  groups?: readonly ProcessGroupRef[];
  jobName?: string;
  deadlineMs?: number;
  pollMs?: number;
  signal?: NodeJS.Signals;
}

interface ContainmentOptions {
  processGroups?: boolean;
  postKill?: (roots: readonly ProcessIdentity[]) => void;
  postKillAsync?: (roots: readonly ProcessIdentity[]) => Promise<void>;
  verificationNote?: string;
  refresh?: () => void;
  refreshAsync?: () => Promise<void>;
  snapshotVerified?: () => boolean;
}

export interface FenceResult {
  ok: boolean;
  remaining: number[];
  rounds: number;
}

export interface VerifyResult {
  gone: boolean;
  remaining: number[];
  note?: string;
  jobVerified?: boolean;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export function guardUnrootedContainment(
  result: VerifyResult,
  options: { platform: NodeJS.Platform; hasRoots: boolean; confirmedExit: boolean; note?: string; jobVerified?: boolean },
): VerifyResult {
  if (options.platform !== "win32" || options.hasRoots || options.confirmedExit || options.jobVerified) return result;
  const reason = "no process identity roots were captured, so cancellation cannot prove unobserved processes are gone";
  return {
    gone: false,
    remaining: result.remaining,
    note: [options.note, reason].filter(Boolean).join("; "),
  };
}

export function createContainment(identity: ContainmentIdentity, platform: ContainmentOptions = {}): {
  fence(options: FenceOptions): Promise<FenceResult>;
  signalGroup(pgid: number | undefined, signal: NodeJS.Signals): boolean;
  verifyGone(
    tag: string,
    identities: readonly ProcessIdentity[],
    groups?: readonly ProcessGroupRef[],
    jobName?: string,
  ): Promise<VerifyResult>;
} {
  const useAsyncIdentity = platform.refreshAsync !== undefined;

  function readProcessFor(pid: number): Promise<ProcStat | undefined> {
    return useAsyncIdentity && identity.readProcessAsync
      ? identity.readProcessAsync(pid)
      : Promise.resolve(identity.readProcess(pid));
  }

  function processIdentityFor(pid: number): Promise<ProcIdentity | undefined> {
    return useAsyncIdentity && identity.processIdentityAsync
      ? identity.processIdentityAsync(pid)
      : Promise.resolve(identity.processIdentity(pid));
  }

  function identityAliveFor(target: ProcessIdentity | undefined): Promise<boolean> {
    return useAsyncIdentity && identity.identityAliveAsync
      ? identity.identityAliveAsync(target)
      : Promise.resolve(identity.identityAlive(target));
  }

  function descendantsOfFor(roots: readonly ProcessIdentity[]): Promise<number[]> {
    return useAsyncIdentity && identity.descendantsOfAsync
      ? identity.descendantsOfAsync(roots)
      : Promise.resolve(identity.descendantsOf(roots));
  }

  async function fence(options: FenceOptions): Promise<FenceResult> {
    const deadline = Date.now() + (options.deadlineMs ?? 5000);
    const pollMs = options.pollMs ?? 50;
    const signal = options.signal ?? "SIGKILL";
    let rounds = 0;
    let remaining: number[] = [];
    const roots = [...options.identities];

    while (Date.now() < deadline) {
      rounds += 1;
      if (platform.refreshAsync) await platform.refreshAsync();
      const candidates = new Map<number, ProcessIdentity | undefined>();
      for (const pid of identity.taggedPids(options.tag)) {
        candidates.set(pid, await processIdentityFor(pid));
      }
      for (const pid of await descendantsOfFor(roots)) {
        if (!candidates.has(pid)) candidates.set(pid, await processIdentityFor(pid));
      }

      for (const pid of identity.groupMembers(options.groups ?? [])) {
        if (!candidates.has(pid)) candidates.set(pid, await processIdentityFor(pid));
      }

      const taggedIdentities = [...candidates.values()].filter(
        (candidate): candidate is ProcessIdentity => Boolean(candidate),
      );
      for (const pid of await descendantsOfFor(taggedIdentities)) {
        if (!candidates.has(pid)) candidates.set(pid, await processIdentityFor(pid));
      }

      remaining = [];
      if (platform.postKill || platform.postKillAsync) {
        const live: ProcessIdentity[] = [];
        for (const candidate of candidates.values()) {
          if (candidate && (await identityAliveFor(candidate))) live.push(candidate);
        }
        if (live.length === 0) return { ok: true, remaining: [], rounds };

        for (const candidate of live) {
          if (!roots.some((root) => root.pid === candidate.pid && root.start === candidate.start)) roots.push(candidate);
        }
        remaining = live.map(({ pid }) => pid);
        if (platform.postKillAsync) await platform.postKillAsync(roots);
        else platform.postKill?.(roots);
        await sleep(pollMs);
        continue;
      }
      for (const [pid, captured] of candidates) {
        const current = await readProcessFor(pid);
        if (!current || current.state === "Z" || current.state === "X") continue;
        if (captured && current.start !== captured.start) continue;
        if (captured && captured.bootId !== identity.bootId()) continue;
        try {
          process.kill(pid, signal);
        } catch {
          continue;
        }
        remaining.push(pid);
      }

      if (remaining.length === 0) return { ok: true, remaining: [], rounds };
      await sleep(pollMs);
    }

    return { ok: remaining.length === 0, remaining, rounds };
  }

  function signalGroup(pgid: number | undefined, signal: NodeJS.Signals): boolean {
    if (platform.processGroups === false || !pgid || pgid <= 1) return false;
    if (pgid === process.pid) return false;
    if (pgid === identity.pgidOf(process.pid)) return false;
    try {
      process.kill(-pgid, signal);
      return true;
    } catch {
      return false;
    }
  }

  async function verifyGone(
    tag: string,
    identities: readonly ProcessIdentity[],
    groups: readonly ProcessGroupRef[] = [],
  ): Promise<VerifyResult> {
    if (platform.refreshAsync) await platform.refreshAsync();
    else platform.refresh?.();
    const alive = new Set<number>();
    for (const pid of identity.taggedPids(tag)) {
      const stat = await readProcessFor(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const pid of await descendantsOfFor(identities)) {
      const stat = await readProcessFor(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const pid of identity.groupMembers(groups)) {
      const stat = await readProcessFor(pid);
      if (stat && stat.state !== "Z" && stat.state !== "X") alive.add(pid);
    }
    for (const known of identities) {
      if (await identityAliveFor(known)) alive.add(known.pid);
    }
    const verified = (identities.length === 0 && groups.length === 0) || !platform.snapshotVerified ? true : platform.snapshotVerified();
    return { gone: alive.size === 0 && verified, remaining: [...alive], ...(platform.verificationNote ? { note: platform.verificationNote } : {}) };
  }

  return { fence, signalGroup, verifyGone };
}
