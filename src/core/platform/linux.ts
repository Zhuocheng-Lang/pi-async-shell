// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { readFileSync, readdirSync } from "node:fs";
import { createContainment, sleep, type ContainmentIdentity } from "./containment-core.ts";
import type {
  ProcEntry,
  ProcIdentity,
  ProcStat,
  ProcessGroupRef,
  ProcessIdentity,
} from "../types.ts";

let cachedBootId: string | undefined;

function procfsFailure(error: unknown): Error {
  return new Error("pi-async-shell requires a readable /proc filesystem on Linux", { cause: error });
}

export function bootId(): string {
  if (cachedBootId) return cachedBootId;
  try {
    cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch (error) {
    throw procfsFailure(error);
  }
  return cachedBootId;
}

export function parseProcStat(pid: number, raw: string): (ProcStat & { pgid: number }) | undefined {
  const close = raw.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const start = Number(fields[19]);
  if (!Number.isFinite(ppid) || !Number.isFinite(pgid) || !Number.isFinite(start)) return undefined;
  return { pid, state, ppid, pgid, start };
}

export function readProcess(pid: number): (ProcStat & { pgid: number }) | undefined {
  let raw: string;
  try {
    raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  return parseProcStat(pid, raw);
}

export const readProcStat = readProcess;

export function processIdentity(pid: number): ProcIdentity | undefined {
  const stat = readProcess(pid);
  if (!stat) return undefined;
  return { bootId: bootId(), pid, start: stat.start, pgid: stat.pgid };
}

export function pgidOf(pid: number): number | undefined {
  return readProcess(pid)?.pgid;
}

export function identityAlive(identity: ProcessIdentity | undefined): boolean {
  if (!identity) return false;
  if (identity.bootId !== bootId()) return false;
  const stat = readProcess(identity.pid);
  if (!stat) return false;
  if (stat.state === "Z" || stat.state === "X") return false;
  return stat.start === identity.start;
}

export function listProcesses(): (ProcEntry & { pgid: number })[] {
  const out: (ProcEntry & { pgid: number })[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch (error) {
    throw procfsFailure(error);
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readProcess(Number(name));
    if (!stat) continue;
    out.push({ pid: stat.pid, ppid: stat.ppid, pgid: stat.pgid, start: stat.start, state: stat.state });
  }
  return out;
}

export function descendantsOf(roots: readonly ProcessIdentity[]): number[] {
  const procs = listProcesses();
  const byParent = new Map<number, ProcEntry[]>();
  for (const proc of procs) {
    const list = byParent.get(proc.ppid);
    if (list) list.push(proc);
    else byParent.set(proc.ppid, [proc]);
  }
  const seen = new Set<number>();
  const queue: number[] = [];
  for (const root of roots) {
    if (root.bootId !== bootId()) continue;
    const stat = readProcess(root.pid);
    if (!stat || stat.start !== root.start) continue;
    queue.push(root.pid);
  }
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of byParent.get(pid) ?? []) {
      if (child.state === "Z" || child.state === "X") continue;
      queue.push(child.pid);
    }
  }
  return [...seen];
}

export function groupMembers(groups: readonly ProcessGroupRef[]): number[] {
  const wanted = new Map<number, number>();
  const own = pgidOf(process.pid);
  for (const group of groups) {
    if (!Number.isFinite(group.pgid) || group.pgid <= 1) continue;
    if (own !== undefined && group.pgid === own) continue;
    const seen = wanted.get(group.pgid);
    if (seen === undefined || group.since < seen) wanted.set(group.pgid, group.since);
  }
  if (wanted.size === 0) return [];
  const out: number[] = [];
  for (const proc of listProcesses()) {
    if (proc.pid === process.pid) continue;
    if (proc.state === "Z" || proc.state === "X") continue;
    const since = wanted.get(proc.pgid);
    if (since === undefined) continue;
    if (proc.start < since) continue;
    out.push(proc.pid);
  }
  return out;
}

export function taggedPids(tag: string): number[] {
  const needle = `PI_ASYNC_SHELL_EXEC=${tag}`;
  const out: number[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch (error) {
    throw procfsFailure(error);
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let env: string;
    try {
      env = readFileSync(`/proc/${name}/environ`, "utf8");
    } catch {
      continue;
    }
    if (env.split("\u0000").includes(needle)) out.push(Number(name));
  }
  return out;
}

const identity: ContainmentIdentity = {
  bootId,
  readProcess,
  processIdentity,
  pgidOf,
  identityAlive,
  listProcesses,
  descendantsOf,
  groupMembers,
  taggedPids,
};

export const { fence, signalGroup, verifyGone } = createContainment(identity);
export { sleep };
