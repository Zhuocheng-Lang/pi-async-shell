// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { uptime } from "node:os";
import { createContainment, type ContainmentIdentity } from "./containment-core.ts";
import type { ProcEntry, ProcIdentity, ProcessIdentity } from "../types.ts";

export type ExecFile = (file: string, args: readonly string[]) => string;
const nodeExec: ExecFile = (file, args) => execFileSync(file, [...args], {
  encoding: "utf8", windowsHide: true, timeout: 2500, maxBuffer: 16 * 1024 * 1024,
});

const query = [
  "$ErrorActionPreference = 'Stop'",
  "$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,@{Name='CreationDate';Expression={ if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } }})",
  "ConvertTo-Json -InputObject $rows -Compress",
].join("; ");

export function parseCreationDate(value: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{6})([+-])(\d{3})$/.exec(value);
  if (m) {
    const utc = parseCreationDate(m.slice(1, 4).join("-") + "T" + m.slice(4, 7).join(":") + "." + m[7] + "Z");
    return utc === undefined ? undefined : utc - (m[8] === "+" ? 1 : -1) * Number(m[9]) * 60_000;
  }
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{3,7}Z$/.exec(value);
  if (!iso) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(iso[1] + ".")) return undefined;
  return date.getTime();
}

export function parseCimProcesses(raw: string): ProcEntry[] {
  const value: unknown = JSON.parse(raw.trim() || "[]");
  const rows = Array.isArray(value) ? value : [value];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const { ProcessId: pid, ParentProcessId: ppid, CreationDate } = row as Record<string, unknown>;
    const start = typeof CreationDate === "string" ? parseCreationDate(CreationDate) : undefined;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 ||
        typeof ppid !== "number" || !Number.isInteger(ppid) || ppid < 0 || start === undefined) return [];
    return [{ pid, ppid, start, state: "?" }];
  });
}

export type LockLiveness = "alive" | "dead" | "unknown";

export function createWin32Identity(exec: ExecFile = nodeExec, now = () => performance.now()): ContainmentIdentity & {
  refresh(): void;
  lockLiveness(identity: ProcessIdentity, fresh?: boolean): LockLiveness;
  snapshotVerified(): boolean;
} {
  let cachedBootId: string | undefined;
  let snapshot: ProcEntry[] = [];
  let byPid = new Map<number, ProcEntry>();
  const history = new Map<number, ProcEntry & { seenAt: number }>();
  let loadedOnce = false;
  let lastQueryOk = false;
  let expires = -Infinity;
  let retryAfter = -Infinity;

  function queryProcesses(): ProcEntry[] {
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query];
    return parseCimProcesses(exec("powershell.exe", args));
  }

  function bootId(): string {
    return cachedBootId ??= String(Math.round((Date.now() - uptime() * 1000) / 10_000));
  }

  function loadSnapshot(force: boolean): boolean {
    if (now() < retryAfter) return false;
    if (!force && now() < expires) return false;
    try {
      snapshot = queryProcesses();
      byPid = new Map(snapshot.map((row) => [row.pid, row]));
      const seenNow = now();
      for (const row of snapshot) history.set(row.pid, { ...row, seenAt: seenNow });
      for (const [pid, entry] of history) {
        if (seenNow - entry.seenAt > 60_000) history.delete(pid);
      }
      loadedOnce = true;
      lastQueryOk = true;
      expires = now() + 250;
      retryAfter = -Infinity;
    } catch {
      lastQueryOk = false;
      retryAfter = now() + 1000;
      expires = now() + 1000;
    }
    return true;
  }

  function listProcesses(): ProcEntry[] {
    loadSnapshot(false);
    return snapshot;
  }

  function readProcess(pid: number): ProcEntry | undefined {
    const queried = loadSnapshot(false);
    const cached = byPid.get(pid);
    if (cached || queried) return cached;
    loadSnapshot(true);
    return byPid.get(pid);
  }

  function refresh(): void {
    expires = -Infinity;
  }

  function processIdentity(pid: number): ProcIdentity | undefined {
    const row = readProcess(pid);
    return row && { bootId: bootId(), pid, start: row.start };
  }

  function identityAlive(identity: ProcessIdentity | undefined): boolean {
    return !!identity && identity.bootId === bootId() && readProcess(identity.pid)?.start === identity.start;
  }

  function lockLiveness(identity: ProcessIdentity, fresh = true): LockLiveness {
    if (fresh) loadSnapshot(true);
    else listProcesses();
    if (!loadedOnce || !lastQueryOk) return "unknown";
    if (identity.bootId !== bootId()) return "dead";
    return byPid.get(identity.pid)?.start === identity.start ? "alive" : "dead";
  }

  function snapshotVerified(): boolean {
    return loadedOnce && lastQueryOk;
  }

  function descendantsOf(roots: readonly ProcessIdentity[]): number[] {
    if (!roots.length) return [];
    listProcesses();
    const byParent = new Map<number, ProcEntry[]>();
    for (const row of history.values()) {
      let children = byParent.get(row.ppid);
      if (!children) byParent.set(row.ppid, children = []);
      children.push(row);
    }
    const seen = new Set<number>();
    const queue: ProcessIdentity[] = [];
    for (const root of roots) {
      if (root.bootId !== bootId()) continue;
      const live = byPid.get(root.pid);
      if (live && live.start !== root.start) continue;
      queue.push(root);
    }
    for (const parent of queue) {
      if (seen.has(parent.pid)) continue;
      seen.add(parent.pid);
      for (const child of byParent.get(parent.pid) ?? []) {
        if (child.start >= parent.start && child.pid !== parent.pid && !seen.has(child.pid)) {
          queue.push({ bootId: parent.bootId, pid: child.pid, start: child.start });
        }
      }
    }
    return [...seen].filter((pid) => byPid.has(pid));
  }

  return { bootId, readProcess, processIdentity, pgidOf: () => undefined, identityAlive,
    listProcesses, descendantsOf, groupMembers: () => [], taggedPids: () => [],
    refresh, lockLiveness, snapshotVerified };
}

const defaultIdentity = createWin32Identity();
export const { bootId, readProcess, processIdentity, pgidOf, identityAlive, listProcesses,
  descendantsOf, groupMembers, taggedPids, refresh, lockLiveness } = defaultIdentity;

export const WINDOWS_CONTAINMENT_NOTE = "Windows containment only verifies observed processes; detached descendants may survive.";

export function createWin32Containment(identity = createWin32Identity(), exec: ExecFile = nodeExec) {
  return createContainment(identity, {
    processGroups: false,
    verificationNote: WINDOWS_CONTAINMENT_NOTE,
    refresh: identity.refresh,
    snapshotVerified: identity.snapshotVerified,
    postKill(roots) {
      const covered = new Set<number>();
      for (const root of roots) {
        if (root.pid === process.pid || covered.has(root.pid) || !identity.identityAlive(root)) continue;
        const tree = identity.descendantsOf([root]);

        for (const pid of tree) covered.add(pid);
        if (tree.includes(process.pid)) continue;
        try {
          exec("taskkill.exe", ["/PID", String(root.pid), "/T", "/F"]);
        } catch {}
      }
      identity.refresh();
    },
  });
}

export const { fence, signalGroup, verifyGone } = createWin32Containment(defaultIdentity);
