// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { EXEC_TAG_ENV } from "./platform/containment.ts";
import { processIdentityAsync, type ProcIdentity } from "./platform/identity.ts";
import { assertSupported } from "./platform/capabilities.ts";
import { writeJsonAtomicSync } from "./supervisor/supervisor-io.mjs";
import { clampPtySize, type PtySize } from "./types.ts";

export type { PtySize } from "./types.ts";

const DEFAULT_PTY_LOG_BYTES = 100 * 1024 * 1024;
const WINDOWS_PIPE_HASH_CHARS = 24;
const MAX_UNIX_SOCKET_PATH_BYTES = 104;

export function resolvePtySize(env: NodeJS.ProcessEnv = process.env): PtySize {
  const fromTty = process.stdout.isTTY;
  return clampPtySize({
    cols: fromTty ? Number(process.stdout.columns) : Number(env.COLUMNS),
    rows: fromTty ? Number(process.stdout.rows) : Number(env.LINES),
  });
}

export const PTY_SIZE_FILE = "pty-size";

export function writePtySize(dir: string, size: PtySize): void {
  writeFileSync(join(dir, PTY_SIZE_FILE), `${size.rows} ${size.cols}\n`);
}

export function readPtySize(dir: string): PtySize | undefined {
  try {
    const [rows, cols] = readFileSync(join(dir, PTY_SIZE_FILE), "utf8").trim().split(/\s+/).map(Number);
    if (!Number.isFinite(rows) || !Number.isFinite(cols)) return undefined;
    return clampPtySize({ cols, rows });
  } catch {
    return undefined;
  }
}

export function ptyInputPath(dir: string, id: string, platform = process.platform): string {
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, WINDOWS_PIPE_HASH_CHARS);
  if (platform === "win32") return "\\\\.\\pipe\\pi-async-shell-" + id + "-" + hash;
  const path = join(dir, "stdin.sock");
  return Buffer.byteLength(path) < MAX_UNIX_SOCKET_PATH_BYTES ? path : join(tmpdir(), `pas-${hash}.sock`);
}

export interface SpawnContext {
  id: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;

  envOverrides?: NodeJS.ProcessEnv;
  shell: string;
  shellArgs?: readonly string[] | string;
  dir: string;
  maxLogBytes?: number;
}

const SENSITIVE_SUFFIX = /(?:^|_)(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|SESSION_TOKEN|PRIVATE_KEY)$/;
const SENSITIVE_EXACT = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_CLIENT_SECRET",
  "DOCKER_AUTH_CONFIG",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "HF_TOKEN",
  "NPM_TOKEN",
]);

export function isSensitiveEnvironmentKey(key: string): boolean {
  const normalized = key.toUpperCase();
  return SENSITIVE_SUFFIX.test(normalized) || SENSITIVE_EXACT.has(normalized);
}

export function filterEnvironment(
  env: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !isSensitiveEnvironmentKey(key)) filtered[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete filtered[key];
    else filtered[key] = value;
  }
  return filtered;
}

function childEnv(ctx: SpawnContext): NodeJS.ProcessEnv {
  return {
    ...filterEnvironment(ctx.env, ctx.envOverrides),
    [EXEC_TAG_ENV]: ctx.id,
    PI_ASYNC_SHELL_EXEC_DIR: ctx.dir,
  };
}

export interface SpawnedPipe {
  child: ChildProcess;
  owner?: Writable;
  identityReady: Promise<ProcIdentity | undefined>;
}

type LookupIdentity = (pid: number) => Promise<ProcIdentity | undefined>;

function spawnSupervisor(
  ctx: SpawnContext,
  entry: string,
  watch: boolean,
  args: string[],
  published: Record<string, unknown>,
  lookupIdentity: LookupIdentity,
): SpawnedPipe {
  const supervisor = fileURLToPath(new URL(entry, import.meta.url));
  const shellArgs = ctx.shellArgs ?? ["-c", ctx.command];
  const stderr = supervisorStderr(ctx.dir);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [supervisor, ctx.dir, ctx.shell, JSON.stringify(shellArgs), watch ? "1" : "0", ...args], {
      cwd: ctx.cwd,
      env: childEnv(ctx),
      detached: true,
      stdio: [watch ? "pipe" : "ignore", "ignore", stderr],
      windowsHide: true,
    });
  } finally {
    if (typeof stderr === "number") closeSync(stderr);
  }
  child.unref();
  const identityReady = writePidRecord(ctx.dir, child.pid, published, lookupIdentity);
  const owner = child.stdin ?? undefined;
  owner?.on("error", () => undefined);
  return { child, owner, identityReady };
}

async function writePidRecord(
  dir: string,
  pid: number | undefined,
  published: Record<string, unknown>,
  lookupIdentity: LookupIdentity,
): Promise<ProcIdentity | undefined> {
  if (!pid) return undefined;
  try {
    const own = await lookupIdentity(pid);
    if (!own) throw new Error("cannot read the supervisor's process identity");
    writeJsonAtomicSync(join(dir, "pid.json"), {
      ...readExistingPidRecord(dir),
      pid: own.pid,
      pgid: own.pgid,
      starttime: own.start,
      bootId: own.bootId,
      ...published,
    });
    return own;
  } catch (error) {
    try {
      writeJsonAtomicSync(join(dir, "identity-error.json"), { error: String(error), at: Date.now() });
    } catch {}
    return undefined;
  }
}

function readExistingPidRecord(dir: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, "pid.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function supervisorStderr(dir: string): number | "ignore" {
  try {
    return openSync(join(dir, "supervisor.log"), "a", 0o600);
  } catch {
    return "ignore";
  }
}

export function spawnPipe(ctx: SpawnContext, durable: boolean, lookupIdentity?: LookupIdentity): SpawnedPipe {
  assertSupported();
  return spawnSupervisor(
    ctx,
    "./supervisor/pipe-supervisor.mjs",
    !durable,
    [String(ctx.maxLogBytes ?? 10 * 1024 * 1024)],
    {},
    lookupIdentity ?? processIdentityAsync,
  );
}

export function spawnPty(ctx: SpawnContext, options: { watch: boolean; size?: PtySize }, lookupIdentity?: LookupIdentity): SpawnedPipe {
  assertSupported();
  const size = options.size ?? resolvePtySize(ctx.env);
  writePtySize(ctx.dir, size);
  const endpoint = ptyInputPath(ctx.dir, ctx.id);
  return spawnSupervisor(
    ctx,
    "./supervisor/pty-supervisor.mjs",
    options.watch,
    [String(ctx.maxLogBytes ?? DEFAULT_PTY_LOG_BYTES), endpoint, String(size.cols), String(size.rows)],
    { input: endpoint },
    lookupIdentity ?? processIdentityAsync,
  );
}
