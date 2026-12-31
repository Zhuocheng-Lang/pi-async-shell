// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { clearIndexCache, recordingLogPaths } from "./log-manager.ts";
import { isTerminal, type ShellMeta } from "./types.ts";

export interface RegistryPaths {
  root: string;

  sessionDir: string;

  workspaceDir: string;

  requestsDir: string;
  lockFile: string;
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
}

export function expandAgentDir(agentDir: string | undefined): string {
  const raw = agentDir || join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))) return join(homedir(), raw.slice(2));
  return resolve(raw);
}

export function resolveAgentDir(options: { agentDir?: string; env?: NodeJS.ProcessEnv }): string {
  return expandAgentDir(options.agentDir ?? options.env?.PI_CODING_AGENT_DIR);
}

export function preferredRegistryRoot(cwd: string): string {
  return join(resolve(cwd), ".pi", "async-shell");
}

export function fallbackRegistryRoot(cwd: string, agentDir: string): string {
  const base = resolve(cwd);
  const digest = createHash("sha256").update(base).digest("hex").slice(0, 12);
  return join(expandAgentDir(agentDir), "pi-async-shell", `${safeSegment(base).slice(0, 48)}-${digest}`);
}

export function registryPathsForRoot(root: string, sessionId: string, pid: number): RegistryPaths {
  return {
    root,
    sessionDir: join(root, "sessions", `${safeSegment(sessionId)}-${pid}`),
    workspaceDir: join(root, "workspace"),
    requestsDir: join(root, "requests"),
    lockFile: join(root, "workspace", ".lock"),
  };
}

export function registryPaths(
  cwd: string,
  sessionId: string,
  pid: number,
  agentDir: string = resolveAgentDir({ env: process.env }),
): RegistryPaths {
  const fallback = fallbackRegistryRoot(cwd, agentDir);
  return registryPathsForRoot(hasRelocatedRoot(fallback) ? fallback : preferredRegistryRoot(cwd), sessionId, pid);
}

export type RegistryRelocation = "moved" | "sticky";

export interface RegistryInit {
  paths: RegistryPaths;
  preferredRoot: string;
  relocation: RegistryRelocation | undefined;
}

export function initializeRegistry(cwd: string, sessionId: string, pid: number, agentDir: string): RegistryInit {
  const preferredRoot = preferredRegistryRoot(cwd);
  const preferred = registryPathsForRoot(preferredRoot, sessionId, pid);
  const fallback = registryPathsForRoot(fallbackRegistryRoot(cwd, agentDir), sessionId, pid);
  if (hasRelocatedRoot(fallback.root)) {
    ensureRegistryDirs(fallback);
    return { paths: fallback, preferredRoot, relocation: "sticky" };
  }
  try {
    ensureRegistryDirs(preferred);
    return { paths: preferred, preferredRoot, relocation: undefined };
  } catch (error) {
    if (!isUnwritable(error)) throw error;
    ensureRelocatedRegistryDirs(preferred, fallback, error);
    return { paths: fallback, preferredRoot, relocation: "moved" };
  }
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {}
}

function isUnwritable(error: unknown): boolean {
  const { code } = (error ?? {}) as NodeJS.ErrnoException;
  return code === "EPERM" || code === "EACCES" || code === "EROFS";
}

function hasRelocatedRoot(fallbackRoot: string): boolean {
  return existsSync(join(fallbackRoot, "requests"));
}

function ensureRelocatedRegistryDirs(preferred: RegistryPaths, fallback: RegistryPaths, cause: unknown): void {
  try {
    ensureRegistryDirs(fallback);
  } catch (error) {
    if (!isUnwritable(error)) throw error;
    const code = (failure: unknown) => (failure as NodeJS.ErrnoException).code;
    throw new Error(
      `registry root ${preferred.root} is not writable (${code(cause)}) and the relocated root ${fallback.root} is not writable either (${code(error)})`,
      { cause: error },
    );
  }
}

export function ensureRegistryDirs(paths: RegistryPaths): void {
  ensurePrivateDir(paths.root);

  try {
    writeFileSync(join(paths.root, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  ensurePrivateDir(join(paths.root, "sessions"));
  ensurePrivateDir(paths.sessionDir);
  ensurePrivateDir(paths.workspaceDir);
  ensurePrivateDir(paths.requestsDir);
}

export function execDirFor(paths: RegistryPaths, scope: string, id: string): string {
  const base = scope === "workspace" ? paths.workspaceDir : paths.sessionDir;
  return join(base, id);
}

export function logPathsFor(dir: string, binding: string): {
  dir: string;
  stdout: string;
  stderr: string;
  combined: string;
  ptyView?: string;
} {
  return recordingLogPaths(dir, binding);
}

export const DEFAULT_GC_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GC_MAX_RECORDS = 100;
const COUNT_EVICTION_GRACE_MS = 5 * 60 * 1000;

export interface GarbageCollectionOptions {
  now?: number;
  retentionMs?: number;
  maxTerminalRecords?: number;

  protectedIds?: ReadonlySet<string>;
}

export interface GarbageCollectionResult {
  removedExecutions: string[];
  removedRequests: number;
  removedSessionDirs: number;
}

interface StoredRecord {
  id: string;
  dir: string;
  timestamp: number;
}

function readMeta(dir: string): ShellMeta | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as ShellMeta;
    return meta.version === 1 && meta.id ? meta : undefined;
  } catch {
    return undefined;
  }
}

function directories(path: string): string[] {
  try {
    return readdirSync(path)
      .filter((name) => !name.startsWith("."))
      .map((name) => join(path, name))
      .filter((entry) => {
        try {
          return lstatSync(entry).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

function storedRecords(paths: RegistryPaths): StoredRecord[] {
  const dirs = [
    ...directories(join(paths.root, "sessions")).flatMap((session) => directories(session)),
    ...directories(paths.workspaceDir),
  ];
  const seen = new Set<string>();
  const records: StoredRecord[] = [];
  for (const dir of dirs) {
    const meta = readMeta(dir);
    if (!meta || seen.has(meta.id)) continue;
    seen.add(meta.id);
    if (!isTerminal(meta.status)) continue;
    const timestamp = meta.endedAt ?? meta.updatedAt ?? meta.createdAt;
    if (!Number.isFinite(timestamp)) continue;
    records.push({ id: meta.id, dir, timestamp });
  }
  return records;
}

export function resolvePromotedTarget(base: string, target: string, platform = process.platform): string {
  if (platform !== "win32") return resolve(base, target);
  if (/^\\\\\?\\UNC\\/i.test(target)) target = "\\\\" + target.slice(8);
  else if (target.startsWith("\\\\?\\")) target = target.slice(4);
  return win32.resolve(base, target);
}

function removePromotedLink(paths: RegistryPaths, id: string, removedDir: string): void {
  const link = join(paths.workspaceDir, id);
  try {
    if (!lstatSync(link).isSymbolicLink()) return;
    const target = resolvePromotedTarget(paths.workspaceDir, readlinkSync(link));
    if (target === removedDir || !existsSync(link)) unlinkSync(link);
  } catch {}
}

export function collectRegistryGarbage(
  paths: RegistryPaths,
  options: GarbageCollectionOptions = {},
): GarbageCollectionResult {
  const now = options.now ?? Date.now();
  const requestedRetention = options.retentionMs ?? DEFAULT_GC_RETENTION_MS;
  const requestedMax = options.maxTerminalRecords ?? DEFAULT_GC_MAX_RECORDS;
  const retentionMs = Number.isFinite(requestedRetention) ? Math.max(0, requestedRetention) : DEFAULT_GC_RETENTION_MS;
  const maxRecords = Number.isFinite(requestedMax) ? Math.max(0, Math.trunc(requestedMax)) : DEFAULT_GC_MAX_RECORDS;
  const protectedIds = options.protectedIds ?? new Set<string>();
  const records = storedRecords(paths);
  const knownIds = new Set(records.map((record) => record.id));

  for (const dir of [
    ...directories(join(paths.root, "sessions")).flatMap((session) => directories(session)),
    ...directories(paths.workspaceDir),
  ]) {
    const id = readMeta(dir)?.id;
    if (id) knownIds.add(id);
  }

  const eligible = records
    .filter((record) => dirname(record.dir) !== paths.sessionDir && !protectedIds.has(record.id))
    .sort((a, b) => b.timestamp - a.timestamp);
  const removedExecutions: string[] = [];
  eligible.forEach((record, index) => {
    const age = Math.max(0, now - record.timestamp);
    const expired = age > retentionMs;
    const overCount = index >= maxRecords && age > COUNT_EVICTION_GRACE_MS;
    if (!expired && !overCount) return;
    try {
      rmSync(record.dir, { recursive: true, force: false });
      clearIndexCache(record.dir);
      removedExecutions.push(record.id);
      knownIds.delete(record.id);
      removePromotedLink(paths, record.id, record.dir);
      const parent = resolve(record.dir, "..");
      if (parent !== paths.workspaceDir && parent !== paths.sessionDir && readdirSync(parent).length === 0) {
        rmdirSync(parent);
      }
    } catch {}
  });

  let removedSessionDirs = 0;
  for (const session of directories(join(paths.root, "sessions"))) {
    if (session === paths.sessionDir) continue;
    try {
      if (readdirSync(session).length > 0) continue;
      if (now - statSync(session).mtimeMs <= retentionMs) continue;
      rmdirSync(session);
      removedSessionDirs += 1;
    } catch {}
  }

  let removedRequests = 0;
  let requestNames: string[] = [];
  try {
    requestNames = readdirSync(paths.requestsDir).filter((name) => name.endsWith(".json"));
  } catch {}
  for (const name of requestNames) {
    const path = join(paths.requestsDir, name);
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as { id?: string; createdAt?: number };
      const timestamp = record.createdAt ?? statSync(path).mtimeMs;
      if (now - timestamp <= retentionMs || (record.id && knownIds.has(record.id))) continue;
      unlinkSync(path);
      removedRequests += 1;
    } catch {}
  }
  return { removedExecutions, removedRequests, removedSessionDirs };
}
