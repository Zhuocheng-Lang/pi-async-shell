// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { join } from "node:path";
import { containmentJobName, fence, guardContainmentVerification, signalGroup, verifyGone, type VerifyResult } from "./platform/containment.ts";
import {
  bootId,
  identityAlive,
  processIdentity,
  refreshProcessCache,
  sleep,
  type ProcIdentity,
  type ProcessGroupRef,
} from "./platform/identity.ts";
import { assertSupported } from "./platform/capabilities.ts";
import {
  createExecutionLifecycle,
  executionLifecycleStatus,
  executionStatusForExit,
  isExecutionSettled,
  transitionExecutionLifecycle,
  type ExecutionLifecycleEvent,
  type ExecutionLifecycleState,
} from "./execution-lifecycle.ts";
import {
  clearIndexCache,
  DEFAULT_MAX_LOG_BYTES,
  MAX_READ_BYTES,
  readLog,
  readScreenLog,
  replayViewport,
  SCREEN_REPLAY_BYTES,
  type ReadOutcome,
} from "./log-manager.ts";
import { compilePattern } from "./pattern.ts";
import { issueLogCursor, logCursorTarget, resolveLogCursor } from "./log-cursor.ts";
import {
  collectRegistryGarbage,
  DEFAULT_GC_MAX_RECORDS,
  DEFAULT_GC_RETENTION_MS,
  execDirFor,
  initializeRegistry,
  logPathsFor,
  resolveAgentDir,
  type RegistryPaths,
} from "./paths.ts";
import { keyToBytes } from "./keys.ts";
import { readinessMarkerExists } from "./readiness.ts";
import {
  readDeltaSync,
  readExitRecord,
  readJson,
  requestFileName,
  sizeOf,
  writePtyInput,
  writeJsonAtomic,
  writeJsonAtomicSync,
  type SealedExitRecord,
} from "./records.ts";
import { UnsupportedShellError, applyPipelineStatus, resolveShell, shellArguments, shellCommandEnvironment, shellPtyArguments, writePowerShellLaunchFiles, type ShellPolicy } from "./shell-policy.ts";
import { ptyInputPath, readPtySize, resolvePtySize, spawnPipe, spawnPty } from "./spawn.ts";
import {
  isTerminal,
  type Binding,
  type CompletionRecord,
  type Scope,
  type ShellAwaitParams,
  type ShellAwaitResult,
  type ShellCancelParams,
  type ShellCancelResult,
  type ShellHandle,
  type ShellMeta,
  type ShellPromoteParams,
  type ShellReadParams,
  type ShellReadResult,
  type ShellSendParams,
  type ShellSendResult,
  type ShellStartParams,
  type ShellStatusResult,
  type TerminalShellStatus,
  type ReadinessSpec,
} from "./types.ts";

type StreamName = "combined" | "stdout" | "stderr";

interface PatternState {
  regex: RegExp;
  stream: StreamName | "ptyView";
  offset: number;
  carry: string;
  screenBytes?: number;
}

interface PatternScan {
  line?: string;
  byteOffset?: number;
  ended: boolean;
}

export const DEFAULT_WAIT_MS = 30_000;
export const MAX_WAIT_MS = 50_000;
const GC_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_GRACE_MS = 3_000;

export const MAX_GRACE_MS = 30_000;
const MAX_ADOPT_ATTEMPTS = 5;

export interface RegistryOptions {
  cwd: string;
  sessionId: string;
  /** Pi's agent config directory as `getAgentDir()` returns it; defaults to `env.PI_CODING_AGENT_DIR` with `~` expanded, else `~/.pi/agent`. */
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  maxLogBytes?: number;
  shell?: ShellPolicy;
  onSettle?: (handle: ShellHandle, record: CompletionRecord) => void;
  onReady?: (handle: ShellHandle) => void;
  onChange?: () => void;

  onDiagnostic?: (message: string, handle?: ShellHandle) => void;
}

interface UnsealedSupervisorExit {
  done: Promise<void>;
  verification?: VerifyResult;
}

interface Execution {
  handle: ShellHandle;
  meta: ShellMeta;
  tag: string;
  durable: boolean;
  child?: ChildProcess;
  identity?: ProcIdentity;
  identityReady?: Promise<void>;
  identities: ProcIdentity[];
  lifecycle: ExecutionLifecycleState;
  timeoutTimer?: NodeJS.Timeout;
  exitWatcher?: FSWatcher;
  exitPoll?: NodeJS.Timeout;

  jobName?: string | null;
  unsealedExit?: UnsealedSupervisorExit;
  sealedExitObserved?: boolean;
  admitting?: boolean;

  owner?: Writable;
  readyState?: PatternState;
}

function now(): number {
  return Date.now();
}

function nextId(): string {
  return `sh_${randomBytes(4).toString("hex")}`;
}

function normalizeIds(ids: string | string[]): string[] {
  return Array.isArray(ids) ? ids : [ids];
}

function scopedRequestKey(request: string, namespace?: string): string {
  if (namespace === undefined) return request;
  return `${createHash("sha256").update(namespace).digest("hex").slice(0, 12)}-${request}`;
}

function tailWithinBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

function matchPartialTail(text: string, byteOffset: number, regex: RegExp): PatternScan | undefined {
  if (!text) return undefined;
  const match = regex.exec(text);
  if (!match) return undefined;
  const buffer = Buffer.from(text, "utf8");
  const matchStart = Math.min(buffer.length, Buffer.byteLength(text.slice(0, match.index), "utf8"));
  const matchEnd = Math.min(buffer.length, matchStart + Buffer.byteLength(match[0], "utf8"));
  const fitsInTail = buffer.length - matchEnd <= MAX_READ_BYTES - (matchEnd - matchStart);
  const end = fitsInTail ? buffer.length : matchEnd;
  let start = Math.max(0, Math.min(matchStart, end - MAX_READ_BYTES));
  let boundedEnd = end;
  while (start < boundedEnd && (buffer[start] & 0xc0) === 0x80) start += 1;
  while (boundedEnd > start && boundedEnd < buffer.length && (buffer[boundedEnd] & 0xc0) === 0x80) boundedEnd -= 1;
  const line = buffer.subarray(start, boundedEnd).toString("utf8").replace(/\r$/, "");
  return line ? { line, byteOffset: byteOffset + start, ended: false } : undefined;
}

export class ShellRegistry {
  readonly cwd: string;
  readonly sessionId: string;
  readonly agentDir: string;
  readonly paths: RegistryPaths;
  readonly shell: ShellPolicy;
  private readonly shellError?: Error;
  readonly maxLogBytes: number;
  readonly env: NodeJS.ProcessEnv;
  readonly options: RegistryOptions;

  private executions = new Map<string, Execution>();
  private listeners = new Set<() => void>();
  private closed = false;
  private workspaceOwned = false;
  private workspaceHolderPid?: number;
  private gcTimer?: NodeJS.Timeout;

  constructor(options: RegistryOptions) {
    assertSupported();
    this.options = options;
    this.cwd = options.cwd;
    this.sessionId = options.sessionId;
    this.env = options.env ?? process.env;
    if (options.shell) {
      this.shell = options.shell;
    } else {
      try {
        this.shell = resolveShell(this.env);
      } catch (error) {
        if (!(error instanceof UnsupportedShellError)) throw error;
        this.shellError = error;
        this.shell = process.platform === "win32"
          ? { shell: "cmd.exe", source: "fallback", posix: false, dialect: "cmd" }
          : { shell: "/bin/sh", source: "fallback", posix: true, dialect: "posix" };
      }
    }
    this.maxLogBytes = options.maxLogBytes ?? Number(this.env.PI_ASYNC_SHELL_MAX_LOG_BYTES ?? DEFAULT_MAX_LOG_BYTES);
    this.agentDir = resolveAgentDir({ agentDir: options.agentDir, env: this.env });
    const registry = initializeRegistry(this.cwd, this.sessionId, process.pid, this.agentDir);
    this.paths = registry.paths;
    if (registry.relocation === "moved") {
      this.options.onDiagnostic?.(`registry root ${registry.preferredRoot} is not writable: moved to ${this.paths.root}`);
    } else if (registry.relocation === "sticky") {
      this.options.onDiagnostic?.(`registry root stays at ${this.paths.root}: it was moved there because ${registry.preferredRoot} was not writable`);
    }
    this.collectGarbage();
    this.gcTimer = setInterval(() => this.collectGarbage(), GC_INTERVAL_MS);
    this.gcTimer.unref?.();
  }

  private collectGarbage(): void {
    try {
      collectRegistryGarbage(this.paths, {
        retentionMs: Number(this.env.PI_ASYNC_SHELL_GC_RETENTION_MS ?? DEFAULT_GC_RETENTION_MS),
        maxTerminalRecords: Number(this.env.PI_ASYNC_SHELL_GC_MAX_RECORDS ?? DEFAULT_GC_MAX_RECORDS),
        protectedIds: new Set([...this.executions.keys()]),
      });
    } catch (error) {
      this.options.onDiagnostic?.(`registry GC failed: ${(error as Error).message}`);
    }
  }

  get handles(): ShellHandle[] {
    return [...this.executions.values()].map((exec) => ({ ...exec.handle }));
  }

  get(id: string): ShellHandle | undefined {
    const exec = this.executions.get(id);
    if (exec) return { ...exec.handle };
    return this.readMeta(id)?.handle;
  }

  isAdmitting(id: string): boolean {
    return this.executions.get(id)?.admitting === true;
  }

  private emit(): void {
    this.options.onChange?.();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {}
    }
  }

  private subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private transitionLifecycle(exec: Execution, event: ExecutionLifecycleEvent): void {
    exec.lifecycle = transitionExecutionLifecycle(exec.lifecycle, event);
    const status = executionLifecycleStatus(exec.lifecycle);
    exec.handle.status = status;
    exec.meta.status = status;
  }

  private assertWorkspaceWriter(action: string): void {
    if (this.workspaceOwned) return;
    throw new Error(`${action} requires the workspace writer lock; this process is read-only`);
  }

  private requireExecutionForWorkspaceWrite(id: string, action: string): Execution {
    const scope = this.executions.get(id)?.handle.scope ?? this.readMeta(id)?.handle.scope;
    if (scope === "workspace") this.assertWorkspaceWriter(action);
    return this.requireExecution(id);
  }

  async start(params: ShellStartParams): Promise<ShellHandle> {
    if (this.shellError) throw this.shellError;
    if (this.closed) throw new Error("registry is closed");
    if (!params.command || !params.command.trim()) throw new Error("shell_start requires a command");

    const scope: Scope = params.scope ?? "session";
    if (scope !== "session" && scope !== "workspace") {
      throw new Error("shell_start scope must be session or workspace");
    }
    if (scope === "workspace") this.assertWorkspaceWriter("shell_start");
    const binding: Binding = params.binding ?? "pipe";
    let readySpec: ReadinessSpec | undefined;
    if (params.ready) {
      const streams = ["combined", "stdout", "stderr", "ptyView"];
      if (!params.ready.pattern || typeof params.ready.pattern !== "string") {
        throw new Error("shell_start ready requires a non-empty pattern");
      }
      if (params.ready.stream !== undefined && !streams.includes(params.ready.stream)) {
        throw new Error("shell_start ready stream is invalid");
      }
      compilePattern(params.ready.pattern, "shell_start ready pattern");
      readySpec = { pattern: params.ready.pattern, stream: params.ready.stream };
    }

    const requestNamespace = scope === "session" ? `session:${this.sessionId}:${process.pid}` : undefined;
    if (params.request) {
      const replay = this.findRequest(params.request, requestNamespace);
      if (replay) return replay;
    }

    const launch = applyPipelineStatus(this.shell, params.command);
    const id = nextId();
    const dir = execDirFor(this.paths, scope, id);
    mkdirSync(dir, { recursive: true });
    const log = logPathsFor(dir, binding);
    const startedAt = now();
    const name = params.name?.trim() || defaultName(params.command);
    const durable = scope === "workspace";

    const handle: ShellHandle = {
      id,
      name,
      command: params.command,
      cwd: params.cwd ?? this.cwd,
      scope,
      binding,
      status: "starting",
      startedAt,
      exitSource: launch.exitSource,
      log,
      bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
      consumedByAwait: false,
      notifyOnCompletion: params.notify ?? scope !== "workspace",
      triggerOnCompletion: true,
      delivery: "steer",
      timeoutSeconds: params.timeoutSeconds,
      ready: readySpec,
    };

    const meta: ShellMeta = {
      ...handle,
      version: 1,
      durable,
      request: params.request,
      adoptAttempts: 0,
      createdAt: startedAt,
      updatedAt: startedAt,
    };

    writeJsonAtomicSync(join(dir, "meta.json"), meta);
    if (params.request) this.writeRequestRecord(params.request, id, "start", requestNamespace);

    const exec: Execution = {
      handle,
      meta,
      tag: id,
      durable,
      identities: [],
      lifecycle: createExecutionLifecycle(),
      admitting: true,
    };
    this.executions.set(id, exec);
    this.initializeReadyState(exec);

    try {
      const launchParams = { ...params, command: launch.command };
      if (binding === "pipe") await this.startPipe(exec, launchParams, durable);
      else await this.startPty(exec, launchParams, durable);
    } catch (error) {
      if (exec.identityReady) await exec.identityReady;
      await this.forceKill(exec);
      await this.finalize(exec, "failed", { error: (error as Error).message });
      exec.admitting = false;
      throw error;
    }

    this.transitionLifecycle(exec, { type: "launched" });
    exec.meta.pid = exec.handle.pid;
    exec.meta.pgid = exec.handle.pgid;
    exec.meta.identity = exec.identity;

    try {
      await this.persist(exec, { sync: false });
    } catch (error) {
      this.options.onDiagnostic?.(
        `could not persist ${exec.handle.id} after launch: ${(error as Error).message}`,
        exec.handle,
      );
    }

    if (!isExecutionSettled(exec.lifecycle) && params.timeoutSeconds && params.timeoutSeconds > 0) {
      exec.timeoutTimer = setTimeout(() => {
        void this.enforceTimeout(exec).catch((error: unknown) => {
          this.options.onDiagnostic?.(
            `could not enforce the timeout on ${exec.handle.id}: ${(error as Error).message}`,
            exec.handle,
          );
        });
      }, params.timeoutSeconds * 1000);
      exec.timeoutTimer.unref?.();
    }
    exec.admitting = false;
    this.emit();
    return { ...exec.handle };
  }

  private async startPipe(exec: Execution, params: ShellStartParams, durable: boolean): Promise<void> {
    const scriptPath = this.shell.dialect === "powershell"
      ? writePowerShellLaunchFiles(exec.handle.log.dir, params.command)
      : undefined;
    const ctx = {
      id: exec.handle.id,
      command: params.command,
      cwd: params.cwd ?? this.cwd,
      env: this.env,
      envOverrides: {
        ...params.env,
        ...(this.shell.jobObjectsDisabled ? { PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "1" } : {}),
        ...shellCommandEnvironment(this.shell.shell, params.command, process.platform),
      },
      shell: this.shell.shell,
      shellArgs: shellArguments(this.shell.shell, params.command, process.platform, scriptPath),
      dir: exec.handle.log.dir,
      maxLogBytes: this.maxLogBytes,
    };
    const spawned = spawnPipe(ctx, durable);
    exec.child = spawned.child;
    exec.owner = spawned.owner;
    exec.durable = durable;
    exec.handle.pid = spawned.child.pid;
    spawned.child.on("error", (error) => {
      this.finalizeLater(exec, "failed", { error: error.message });
    });
    this.watchSupervisorExit(exec, spawned.child);
    await this.trackSupervisorIdentity(exec, spawned.identityReady);
    this.watchExitRecord(exec);
  }

  private trackSupervisorIdentity(exec: Execution, identityReady: Promise<ProcIdentity | undefined>): Promise<void> {
    const ready = identityReady.then((identity) => {
      exec.identity = identity;
      if (identity && !exec.identities.some((known) => known.pid === identity.pid && known.start === identity.start)) {
        exec.identities.push(identity);
      }
      exec.handle.pgid = identity?.pgid;
      exec.meta.identity = identity;
    });
    exec.identityReady = ready;
    return ready;
  }

  private async startPty(exec: Execution, params: ShellStartParams, durable: boolean): Promise<void> {
    const dir = exec.handle.log.dir;
    const size = resolvePtySize(this.env);
    const scriptPath = this.shell.dialect === "powershell"
      ? writePowerShellLaunchFiles(dir, params.command)
      : undefined;
    const ctx = {
      id: exec.handle.id,
      command: params.command,
      cwd: params.cwd ?? this.cwd,
      env: this.env,
      envOverrides: {
        ...params.env,
        ...(this.shell.jobObjectsDisabled ? { PI_ASYNC_SHELL_DISABLE_JOB_OBJECT: "1" } : {}),
        ...shellCommandEnvironment(this.shell.shell, params.command, process.platform),
      },
      shell: this.shell.shell,
      shellArgs: shellPtyArguments(this.shell.shell, params.command, process.platform, scriptPath),
      dir,
      maxLogBytes: this.maxLogBytes,
    };
    const spawned = spawnPty(ctx, { watch: !durable, size });
    exec.child = spawned.child;
    exec.owner = spawned.owner;
    exec.handle.pid = spawned.child.pid;
    const identityReady = this.trackSupervisorIdentity(exec, spawned.identityReady);
    const child = spawned.child;
    let startupError: Error | undefined;
    let startupExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const onStartupError = (error: Error) => {
      startupError = error;
    };
    const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
      startupExit = { code, signal };
    };

    child.on("error", onStartupError);
    child.on("exit", onStartupExit);
    const readyPath = join(dir, "supervisor-ready.json");
    const exitPath = join(dir, "exit.json");
    const deadline = Date.now() + 10_000;
    try {
      while (!existsSync(readyPath)) {
        if (startupError) throw startupError;
        const failure = readExitRecord(exitPath);
        if (failure) {
          throw new Error(
            `PTY supervisor failed before startup: ${failure.error ?? "no reason recorded"}; see supervisor.log. ` +
              'Install a working optional node-pty dependency or use binding "pipe".',
          );
        }
        if (startupExit || child.exitCode !== null || child.signalCode !== null) {
          const how = startupExit?.signal ?? child.signalCode ?? startupExit?.code ?? child.exitCode;
          throw new Error(`PTY supervisor exited before it became ready (${how}); see supervisor.log`);
        }
        if (Date.now() >= deadline) throw new Error("PTY supervisor did not start within 10 seconds");
        await sleep(10);
      }
      if (startupError) throw startupError;

      if ((startupExit || child.exitCode !== null || child.signalCode !== null) && !readExitRecord(exitPath)) {
        const how = startupExit?.signal ?? child.signalCode ?? startupExit?.code ?? child.exitCode;
        throw new Error(
          `PTY supervisor exited (${how}) before writing an exit record; the command's outcome is unknown; see supervisor.log`,
        );
      }
    } finally {
      child.off("error", onStartupError);
      child.off("exit", onStartupExit);
    }
    child.on("error", (error) => {
      this.finalizeLater(exec, "failed", { error: error.message });
    });
    this.watchSupervisorExit(exec, child);
    await identityReady;

    this.watchExitRecord(exec);
  }

  private watchSupervisorExit(exec: Execution, child: ChildProcess): void {
    let handled = false;
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (handled) return;
      handled = true;
      if (isExecutionSettled(exec.lifecycle)) return;
      const exit = readExitRecord(join(exec.handle.log.dir, "exit.json"));
      if (exit) {
        this.finalizeSealedExit(exec, exit);
        return;
      }

      if (exec.lifecycle.phase === "running" && exec.lifecycle.stop) return;
      const pending: UnsealedSupervisorExit = { done: Promise.resolve() };
      exec.unsealedExit = pending;
      pending.done = this.handleUnsealedSupervisorExit(exec, pending, code, signal).catch(
        (error: unknown) => {
          this.options.onDiagnostic?.(
            `could not clean up ${exec.handle.id} after its supervisor exited: ${(error as Error).message}`,
            exec.handle,
          );
          this.finalizeLater(exec, "failed", {
            exitCode: null,
            signal: null,
            error: `the supervisor exited before writing an exit record; cleanup failed: ${(error as Error).message}; the command's outcome is unknown; see supervisor.log`,
          });
        },
      );
    };
    child.on("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      queueMicrotask(() => onExit(child.exitCode, child.signalCode));
    }
  }

  private finalizeSealedExit(exec: Execution, exit: SealedExitRecord): void {
    exec.sealedExitObserved = true;
    this.observeReady(exec);
    const status = exit.status ?? executionStatusForExit(exec.lifecycle, exit.exitCode, exit.signal ?? null);
    this.finalizeLater(exec, status, {
      exitCode: exit.exitCode,
      signal: exit.signal ?? null,
      error: exit.error,
    });
  }

  private async handleUnsealedSupervisorExit(
    exec: Execution,
    pending: UnsealedSupervisorExit,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (isExecutionSettled(exec.lifecycle)) return;
    if (exec.identityReady) await exec.identityReady;
    if (isExecutionSettled(exec.lifecycle)) return;
    const how = signal ? `was killed by ${signal}` : `exited with ${code ?? "no status"}`;
    const checkGone = async () => guardContainmentVerification(
      await verifyGone(exec.tag, exec.identities, this.groupsOf(exec), this.jobNameOf(exec)),
      { hasRoots: exec.identities.length > 0, confirmedExit: false },
    );
    let verification = await checkGone();
    if (!verification.gone) {
      await this.forceKill(exec);
      verification = await checkGone();
    }
    pending.verification = verification;
    if (isExecutionSettled(exec.lifecycle)) return;
    const stopping = exec.lifecycle.phase === "running" && exec.lifecycle.stop;
    const status = stopping && verification.gone ? executionStatusForExit(exec.lifecycle, null, null) : "failed";
    await this.finalize(exec, status, {
      exitCode: null,
      signal: null,
      error: !verification.gone
        ? `the supervisor ${how} before writing an exit record; descendant cleanup could not be verified${verification.remaining.length ? `: ${verification.remaining.join(", ")}` : ""}; the command's outcome is unknown; see supervisor.log`
        : stopping
          ? undefined
          : `the supervisor ${how} before writing an exit record; the command's outcome is unknown; see supervisor.log`,
    });
  }

  private initializeReadyState(exec: Execution): void {
    if (!exec.handle.ready || exec.readyState) return;
    const normalized = this.normalizeStream(exec.handle, exec.handle.ready.stream ?? "combined");
    exec.readyState = {
      regex: compilePattern(exec.handle.ready.pattern, "shell_start ready pattern"),
      stream: normalized.stream as StreamName | "ptyView",
      offset: 0,
      carry: "",
    };
  }

  private observeReady(exec: Execution): void {
    if (exec.handle.readyAt) return;
    if (readinessMarkerExists(exec.handle.log.dir)) {
      this.markReady(exec);
      return;
    }
    if (!exec.handle.ready || !exec.readyState) return;
    try {
      const scan = this.scanPattern(exec, exec.readyState);
      if (scan.line !== undefined) this.markReady(exec);
    } catch {}
  }

  private scanPattern(exec: Execution, state: PatternState): PatternScan {
    const path = this.streamPath(exec, state.stream);
    if (state.stream === "ptyView" && exec.handle.log.ptyView) {
      const end = sizeOf(path);
      if (end > state.offset && end !== state.screenBytes) {
        const start = Math.max(state.offset, end - SCREEN_REPLAY_BYTES);
        const frame = readDeltaSync(path, start);
        state.screenBytes = frame.nextOffset;
        const size = readPtySize(exec.handle.log.dir);
        const { snapshot } = replayViewport(frame.text, start - state.offset, size);
        const line = snapshot.lines.find((row) => row && state.regex.test(row));
        if (line !== undefined) return { line, byteOffset: frame.nextOffset, ended: false };
      }
      return { ended: isExecutionSettled(exec.lifecycle) };
    }
    let chunks = 0;
    for (;;) {
      const delta = readDeltaSync(path, state.offset);
      if (delta.text.length === 0) {
        return (
          matchPartialTail(
            state.carry,
            state.offset - Buffer.byteLength(state.carry, "utf8"),
            state.regex,
          ) ?? { ended: isExecutionSettled(exec.lifecycle) }
        );
      }
      const base = state.offset - Buffer.byteLength(state.carry, "utf8");
      state.offset = delta.nextOffset;
      const text = state.carry + delta.text;
      const lines = text.split("\n");
      const tail = lines.pop() ?? "";
      state.carry = tailWithinBytes(tail, MAX_READ_BYTES);
      let cursor = base;
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (line && state.regex.test(line)) {
          return { line, byteOffset: cursor, ended: false };
        }
        cursor += Buffer.byteLength(rawLine, "utf8") + 1;
      }
      const partial = matchPartialTail(tail, cursor, state.regex);
      if (partial) return partial;
      if (!isExecutionSettled(exec.lifecycle)) {
        chunks += 1;
        if (chunks >= 32) return { ended: false };
      }
    }
  }

  private persistLater(exec: Execution): void {
    void this.persist(exec).catch((error: unknown) => {
      this.options.onDiagnostic?.(
        `could not persist ${exec.handle.id}: ${(error as Error).message}`,
        exec.handle,
      );
    });
  }

  private markReady(exec: Execution): void {
    if (exec.handle.readyAt || isTerminal(exec.handle.status)) return;
    exec.handle.readyAt = now();
    exec.meta.readyAt = exec.handle.readyAt;
    this.persistLater(exec);
    this.options.onReady?.({ ...exec.handle });
    this.emit();
  }

  private async enforceTimeout(exec: Execution): Promise<void> {
    if (isExecutionSettled(exec.lifecycle) || isTerminal(exec.handle.status)) return;
    this.transitionLifecycle(exec, { type: "timeout-requested" });
    if (exec.unsealedExit) {
      await exec.unsealedExit.done;
      return;
    }
    if (!(await this.graceful(exec)) || !(await this.waitForSettle(exec, DEFAULT_GRACE_MS))) {
      await this.forceKill(exec);
    }
    let verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec), this.jobNameOf(exec));
    if (!verify.gone) {
      await this.forceKill(exec);
      verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec), this.jobNameOf(exec));
    }
    await this.finalize(exec, "timed-out", {
      error: verify.gone ? undefined : `descendant leak after timeout: ${verify.remaining.join(", ")}`,
    });
  }

  private finalizeLater(
    exec: Execution,
    status: TerminalShellStatus,
    detail: { exitCode?: number | null; signal?: string | null; error?: string } = {},
  ): void {
    void this.finalize(exec, status, detail).catch((error: unknown) => {
      this.options.onDiagnostic?.(
        `could not seal ${exec.handle.id}: ${(error as Error).message}`,
        exec.handle,
      );
    });
  }

  private async finalize(
    exec: Execution,
    status: TerminalShellStatus,
    detail: { exitCode?: number | null; signal?: string | null; error?: string } = {},
  ): Promise<void> {
    if (isExecutionSettled(exec.lifecycle)) return;
    this.transitionLifecycle(exec, { type: "settled", status });
    if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);
    exec.exitWatcher?.close();
    if (exec.exitPoll) clearInterval(exec.exitPoll);

    exec.owner?.end();
    exec.owner = undefined;

    exec.handle.endedAt = exec.handle.endedAt ?? now();
    if (detail.exitCode !== undefined) exec.handle.exitCode = detail.exitCode;
    if (detail.signal !== undefined) exec.handle.signal = detail.signal;
    if (detail.error) exec.handle.error = detail.error;
    exec.meta.endedAt = exec.handle.endedAt;
    exec.meta.exitCode = exec.handle.exitCode ?? null;
    exec.meta.signal = exec.handle.signal ?? null;
    exec.meta.error = exec.handle.error;

    this.refreshBytesFromFiles(exec);

    const exitPath = join(exec.handle.log.dir, "exit.json");
    if (!existsSync(exitPath)) {
      try {
        writeJsonAtomicSync(exitPath, {
          exitCode: exec.handle.exitCode ?? null,
          endedAt: exec.handle.endedAt,
          status,
          signal: exec.handle.signal ?? null,
        });
      } catch {}
    }

    const record: CompletionRecord = {
      id: exec.handle.id,
      name: exec.handle.name,
      status,
      exitCode: exec.handle.exitCode ?? null,
      signal: exec.handle.signal ?? null,
      exitSource: exec.handle.exitSource,
      scope: exec.handle.scope,
      binding: exec.handle.binding,
      startedAt: exec.handle.startedAt,
      endedAt: exec.handle.endedAt ?? now(),
      durationMs: (exec.handle.endedAt ?? now()) - exec.handle.startedAt,
      log: exec.handle.log,
      bytes: exec.handle.bytes,
      error: exec.handle.error,
      triggerOnCompletion: exec.handle.triggerOnCompletion,
      delivery: exec.handle.delivery,
    };
    try {
      writeJsonAtomicSync(join(exec.handle.log.dir, "completion.json"), record);
    } catch {}

    this.options.onSettle?.({ ...exec.handle }, record);
    try {
      await this.persist(exec);
    } catch (error) {
      this.options.onDiagnostic?.(
        `could not persist ${exec.handle.id}: ${(error as Error).message}`,
        exec.handle,
      );
    }
    this.emit();
  }

  private refreshBytesFromFiles(exec: Execution): void {
    const combined = sizeOf(exec.handle.log.combined);
    exec.handle.bytes = {
      stdout: sizeOf(exec.handle.log.stdout),
      stderr: sizeOf(exec.handle.log.stderr),
      combined,
      capReached: existsSync(join(exec.handle.log.dir, "log-cap.json")),
    };
    exec.meta.bytes = exec.handle.bytes;
  }

  private async persist(exec: Execution, options: { sync?: boolean } = {}): Promise<void> {
    exec.meta.updatedAt = now();
    exec.meta.bytes = exec.handle.bytes;
    exec.meta.readyAt = exec.handle.readyAt;
    exec.meta.identity = exec.identity;
    await writeJsonAtomic(join(exec.handle.log.dir, "meta.json"), exec.meta, options.sync !== false);
  }

  async awaitHandles(
    params: ShellAwaitParams,
    signal?: AbortSignal,
    options?: { consumeSettles?: boolean; consumeOnTimeout?: boolean },
  ): Promise<ShellAwaitResult> {
    const ids = normalizeIds(params.ids);
    const execs = ids.map((id) => this.requireExecution(id));
    const mode = params.mode ?? "all";
    const until = params.until ?? { kind: "exit" };
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, params.waitMs ?? DEFAULT_WAIT_MS));
    const includePreview = params.includeOutputPreview !== false;

    let streamNote: string | undefined;
    const satisfied = new Map<string, { line?: string; byteOffset?: number }>();
    const patternState = new Map<string, PatternState>();

    if (until.kind === "output") {
      if (until.from !== undefined && execs.length !== 1) {
        throw new Error("a cursor wait accepts exactly one handle");
      }
      for (const exec of execs) {
        const regex = compilePattern(until.pattern, "shell_await output pattern");
        let requestedStream: "combined" | "stdout" | "stderr" | "ptyView" = until.stream ?? "combined";
        let offset = 0;
        if (until.from !== undefined) {
          const target = logCursorTarget(until.from);
          if (target.id !== exec.handle.id) throw new Error("log cursor belongs to a different execution");
          if (until.stream !== undefined && until.stream !== target.stream) {
            throw new Error("log cursor belongs to a different stream");
          }
          requestedStream = target.stream;
          const normalized = this.normalizeStream(exec.handle, requestedStream);
          streamNote = streamNote ?? normalized.note;
          const stream = normalized.stream;
          const path = this.streamPath(exec, stream);
          offset = await resolveLogCursor(until.from, {
            id: exec.handle.id, stream, path, consumer: target.consumer,
          });
          patternState.set(exec.handle.id, { regex, stream, offset, carry: "" });
          continue;
        }
        const normalized = this.normalizeStream(exec.handle, requestedStream);
        streamNote = streamNote ?? normalized.note;
        patternState.set(exec.handle.id, {
          regex, stream: normalized.stream as StreamName | "ptyView", offset, carry: "",
        });
      }
    }

    const check = (exec: Execution): boolean => {
      const id = exec.handle.id;
      if (satisfied.has(id)) return true;
      this.observeReady(exec);
      if (until.kind === "ready") {
        if (exec.handle.readyAt || isExecutionSettled(exec.lifecycle)) {
          satisfied.set(id, {});
          return true;
        }
        return false;
      }
      if (until.kind === "output") {
        const state = patternState.get(id);
        if (!state) return false;
        const scan = this.scanPattern(exec, state);
        if (scan.line !== undefined) {
          satisfied.set(id, { line: scan.line, byteOffset: scan.byteOffset });
          return true;
        }
        if (scan.ended) {
          satisfied.set(id, {});
          return true;
        }
        return false;
      }
      if (isExecutionSettled(exec.lifecycle)) {
        satisfied.set(id, {});
        return true;
      }
      return false;
    };

    const deadlineAt = performance.now() + waitMs;

    return await new Promise<ShellAwaitResult>((resolve) => {
      let done = false;

      let aborted = false;
      const finish = (timedOutWaiting: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        const timedOut = timedOutWaiting || (waitMs > 0 && performance.now() > deadlineAt);
        const outcomes: ShellHandle[] = [];
        const stillRunning: ShellHandle[] = [];
        for (const exec of execs) {
          if (isExecutionSettled(exec.lifecycle)) {
            outcomes.push({ ...exec.handle });
            if (!aborted && options?.consumeSettles !== false && (options?.consumeOnTimeout !== false || !timedOut)) {
              exec.handle.consumedByAwait = true;
              exec.meta.consumedByAwait = true;
              this.persistLater(exec);
            }
          } else {
            stillRunning.push({ ...exec.handle });
          }
        }
        let matched: ShellAwaitResult["matched"];
        for (const [id, value] of satisfied) {
          if (value.line !== undefined) {
            matched = { id, line: value.line, byteOffset: value.byteOffset ?? 0 };
            break;
          }
        }
        resolve({
          condition: until.kind,
          settled: outcomes.length === execs.length,
          timedOutWaiting: timedOut,
          matched,
          outcomes,
          stillRunning,
          ...(streamNote ? { note: streamNote } : {}),
        });
      };

      const evaluate = () => {
        if (done) return;
        for (const exec of execs) check(exec);
        const allSatisfied =
          mode === "all" ? execs.every((exec) => satisfied.has(exec.handle.id)) : satisfied.size > 0;
        if (allSatisfied) finish(false);
      };

      const onAbort = () => {
        aborted = true;
        finish(true);
      };

      const unsubscribe = this.subscribe(evaluate);
      const timer = setTimeout(() => finish(true), waitMs);
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          aborted = true;
          finish(true);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      evaluate();
      void includePreview;
    });
  }

  async read(params: ShellReadParams, signal?: AbortSignal): Promise<ShellReadResult> {
    if (signal?.aborted) throw new Error("shell_read aborted before opening the log");
    const cursorTarget = params.cursor === undefined ? undefined : logCursorTarget(params.cursor);
    if (cursorTarget) {
      if (cursorTarget.id !== params.id) throw new Error("log cursor belongs to a different execution");
      if (
        params.mode !== undefined || params.lineOffset !== undefined || params.byteOffset !== undefined ||
        params.pattern !== undefined || params.context !== undefined
      ) {
        throw new Error("a cursor read cannot also set mode, lineOffset, byteOffset, pattern or context");
      }
      if (params.stream !== undefined && params.stream !== cursorTarget.stream) {
        throw new Error("log cursor belongs to a different stream");
      }
    }

    const exec = this.executions.get(params.id);
    const handle = exec?.handle ?? this.readMeta(params.id)?.handle;
    if (!handle) throw new Error(`unknown handle: ${params.id}`);
    const requestedStream = cursorTarget?.stream ?? params.stream ?? "combined";
    let note: string | undefined;

    if (requestedStream === "ptyView" && handle.log.ptyView) {
      const consumer = params.consumer ?? cursorTarget?.consumer ?? "default";
      if (params.cursor) {
        await resolveLogCursor(params.cursor, { id: handle.id, stream: "ptyView", path: handle.log.ptyView, consumer });
      }
      const outcome = await this.screenOutcome(handle, params);
      let nextCursor: string | undefined;
      try {
        nextCursor = await issueLogCursor(handle.log.ptyView, {
          id: handle.id, stream: "ptyView", path: handle.log.ptyView, consumer,
          byteOffset: outcome.totalBytes,
        });
      } catch {}
      return {
        id: handle.id,
        status: handle.status,
        stream: "ptyView",
        text: outcome.text,
        truncated: outcome.truncated,
        range: outcome.range,
        nextCursor,
        ...this.logFailure(handle),
        note: outcome.note,
      };
    }
    let stream: "combined" | "stdout" | "stderr" =
      requestedStream === "ptyView" ? "combined" : requestedStream;
    if (requestedStream === "ptyView") {
      note = "this binding has no terminal view; returning combined";
    }
    const normalized = this.normalizeStream(handle, stream);
    if (normalized.note) {
      stream = normalized.stream as "combined" | "stdout" | "stderr";
      note = normalized.note;
    }
    const path = this.streamPathFromHandle(handle, stream);
    if (signal?.aborted) throw new Error("shell_read aborted before opening the log");
    const consumer = params.consumer ?? cursorTarget?.consumer ?? "default";
    let effectiveRead: ShellReadParams = params;
    if (params.cursor) {
      const offset = await resolveLogCursor(params.cursor, { id: handle.id, stream, path, consumer });
      effectiveRead = { ...params, mode: "offset", byteOffset: offset, lineOffset: undefined, cursor: undefined };
    }
    const outcome: ReadOutcome = await readLog(path, { ...effectiveRead, stream });
    let nextCursor: string | undefined;
    try {
      const nextOffset = outcome.range.nextByte ?? outcome.totalBytes;
      nextCursor = await issueLogCursor(path, {
        id: handle.id, stream, path, consumer, byteOffset: nextOffset,
      });
    } catch {}
    return {
      id: handle.id,
      status: handle.status,
      stream,
      text: outcome.text,
      truncated: outcome.truncated,
      range: outcome.range,
      nextCursor,
      ...this.logFailure(handle),
      note: [note, outcome.note].filter(Boolean).join("; ") || undefined,
    };
  }

  private logFailure(handle: ShellHandle): { logIncomplete?: true; logError?: string } {
    const record = readJson<{ error?: string }>(join(handle.log.dir, "log-error.json"));
    if (!record) return {};
    return { logIncomplete: true, logError: record.error || "log write failed" };
  }

  private screenOutcome(handle: ShellHandle, params: ShellReadParams): Promise<ReadOutcome> {
    const path = handle.log.ptyView ?? handle.log.combined;
    return readScreenLog(path, params, { size: readPtySize(handle.log.dir) });
  }

  private streamPath(exec: Execution, stream: string): string {
    return this.streamPathFromHandle(exec.handle, stream);
  }

  private normalizeStream(
    handle: ShellHandle,
    stream: StreamName | "ptyView",
  ): { stream: StreamName | "ptyView"; note?: string } {
    if (handle.binding !== "pipe" && stream === "stderr") {
      return {
        stream: "combined",
        note: "this binding has no separate stderr; stderr is merged into combined",
      };
    }
    return { stream };
  }

  private streamPathFromHandle(handle: ShellHandle, stream: string): string {
    switch (stream) {
      case "stdout":
        return handle.log.stdout;
      case "stderr":
        return handle.log.stderr;
      case "ptyView":
        return handle.log.ptyView ?? handle.log.combined;
      default:
        return handle.log.combined;
    }
  }

  async cancel(params: ShellCancelParams): Promise<ShellCancelResult[]> {
    const ids = normalizeIds(params.ids);
    const results: ShellCancelResult[] = [];
    for (const id of ids) {
      const exec = this.executions.get(id);
      if (!exec) {
        const meta = this.readMeta(id);
        if (meta) {
          if (meta.handle.scope === "workspace" && !isTerminal(meta.handle.status)) {
            this.assertWorkspaceWriter("shell_cancel");
          }
          results.push({
            id,
            status: meta.handle.status,
            verifiedGone: true,
            note: "not owned by this process; nothing to cancel",
          });
          continue;
        }
        throw new Error(`unknown handle: ${id}`);
      }
      if (isTerminal(exec.handle.status)) {
        const verification = guardContainmentVerification(
          exec.unsealedExit?.verification ?? { gone: !exec.unsealedExit, remaining: [] },
          { hasRoots: exec.identities.length > 0, confirmedExit: exec.sealedExitObserved === true },
        );
        const verifiedGone = verification.gone;
        results.push({
          id,
          status: exec.handle.status,
          verifiedGone,
          leaked: verifiedGone ? undefined : verification.remaining,
          note: verification.note ?? (verifiedGone ? undefined : "supervisor exit cleanup could not prove the tree is gone"),
        });
        continue;
      }
      if (exec.handle.scope === "workspace") this.assertWorkspaceWriter("shell_cancel");
      this.transitionLifecycle(exec, { type: "cancel-requested" });
      if (exec.unsealedExit) {
        const pending = exec.unsealedExit;
        await pending.done;
        const verification = guardContainmentVerification(
          pending.verification ?? { gone: false, remaining: [] },
          { hasRoots: exec.identities.length > 0, confirmedExit: exec.sealedExitObserved === true },
        );
        const verifiedGone = verification.gone;
        results.push({
          id,
          status: exec.handle.status,
          verifiedGone,
          leaked: verifiedGone ? undefined : verification.remaining,
          note: verification.note ?? (verifiedGone ? undefined : "supervisor exit cleanup could not prove the tree is gone"),
        });
        continue;
      }
      const ladder = params.ladder ?? "graceful";

      const graceMs = Math.max(0, Math.min(MAX_GRACE_MS, params.graceMs ?? DEFAULT_GRACE_MS));
      if (ladder === "graceful") {
        if (!(await this.graceful(exec)) || !(await this.waitForSettle(exec, graceMs))) {
          await this.forceKill(exec);
        }
      } else {
        await this.forceKill(exec);
      }
      const checkGone = async () => guardContainmentVerification(
        await verifyGone(exec.tag, exec.identities, this.groupsOf(exec), this.jobNameOf(exec)),
        { hasRoots: exec.identities.length > 0, confirmedExit: exec.sealedExitObserved === true },
      );
      let verify = await checkGone();
      if (!verify.gone) {
        await this.forceKill(exec);
        verify = await checkGone();
      }
      if (!isTerminal(exec.handle.status)) {
        await this.finalize(exec, verify.gone ? "cancelled" : "failed", {
          error: verify.gone ? undefined : `descendant leak: ${verify.remaining.join(", ")}`,
        });
      }
      results.push({
        id,
        status: exec.handle.status,
        verifiedGone: verify.gone,
        leaked: verify.gone ? undefined : verify.remaining,
        note: verify.note ?? (verify.gone ? undefined : "cancellation could not prove the tree is gone"),
      });
    }
    return results;
  }

  private async graceful(exec: Execution): Promise<boolean> {
    if (exec.handle.binding === "pty" && (await writePtyInput(this.ptyInputEndpoint(exec), "\u0003"))) return true;
    return signalGroup(exec.handle.pgid, "SIGTERM");
  }

  private ptyInputEndpoint(exec: Execution): string {
    const record = readJson<{ input?: string }>(join(exec.handle.log.dir, "pid.json"));
    return record?.input ?? ptyInputPath(exec.handle.log.dir, exec.handle.id);
  }

  private jobNameOf(exec: Execution): string | undefined {
    if (exec.jobName !== undefined) return exec.jobName ?? undefined;
    const found = containmentJobName(join(exec.handle.log.dir));
    if (found !== undefined) exec.jobName = found;
    return found ?? undefined;
  }

  private groupsOf(exec: Execution): ProcessGroupRef[] {
    if (!exec.handle.pgid) return [];
    return [{ pgid: exec.handle.pgid, since: exec.identities[0]?.start ?? 0 }];
  }

  private async forceKill(exec: Execution): Promise<void> {
    signalGroup(exec.handle.pgid, "SIGKILL");
    await fence({
      tag: exec.tag,
      identities: exec.identities,
      groups: this.groupsOf(exec),
      jobName: this.jobNameOf(exec),
      deadlineMs: 5000,
    });
  }

  private waitForSettle(exec: Execution, ms: number): Promise<boolean> {
    if (isExecutionSettled(exec.lifecycle)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      };
      const unsubscribe = this.subscribe(() => {
        if (isExecutionSettled(exec.lifecycle)) finish(true);
      });
      const timer = setTimeout(() => finish(isExecutionSettled(exec.lifecycle)), ms);
      timer.unref?.();
    });
  }

  async promote(params: ShellPromoteParams): Promise<ShellHandle> {
    const exec = this.requireExecutionForWorkspaceWrite(params.id, "shell_promote");
    if (isTerminal(exec.handle.status)) throw new Error("cannot promote a settled execution");

    if (params.to === "session") {
      throw new Error(
        "promotion is one-directional: to must be \"workspace\". A session execution is already at the narrow scope, and a workspace execution cannot narrow.",
      );
    }

    this.assertWorkspaceWriter("shell_promote");
    if (exec.handle.scope === "workspace") return { ...exec.handle };
    exec.handle.scope = "workspace";
    exec.meta.scope = "workspace";
    exec.durable = true;
    exec.meta.durable = true;

    this.releaseOwnerWatch(exec);
    if (params.adopterNotification !== undefined) {
      exec.handle.notifyOnCompletion = params.adopterNotification;
      exec.meta.notifyOnCompletion = params.adopterNotification;
    }

    const link = join(this.paths.workspaceDir, exec.handle.id);
    if (!existsSync(link)) {
      try {
        symlinkSync(exec.handle.log.dir, link, process.platform === "win32" ? "junction" : "dir");
      } catch {}
    }
    await this.persist(exec);
    this.emit();
    return { ...exec.handle };
  }

  private releaseOwnerWatch(exec: Execution): void {
    const owner = exec.owner;
    if (!owner) return;
    try {
      owner.end("release\n");
    } catch {}
    exec.owner = undefined;
  }

  async send(params: ShellSendParams): Promise<ShellSendResult> {
    const exec = this.requireExecutionForWorkspaceWrite(params.id, "shell_send");
    if (exec.handle.binding === "pipe") {
      throw new Error("shell_send refuses on pipe: there is no terminal and no stdin");
    }
    if (isTerminal(exec.handle.status)) throw new Error("execution has settled");
    const requestNamespace = `handle:${exec.handle.id}`;
    if (params.request) {
      const replay = this.readRequestRecord(params.request, "send", requestNamespace);
      if (replay && replay.id === exec.handle.id) {
        return { id: exec.handle.id, wrote: false };
      }
    }

    const keys = (params.keys ?? []).map((key) => keyToBytes(key));
    const input = this.ptyInputEndpoint(exec);
    let wrote = true;
    if (params.text) wrote = (await writePtyInput(input, params.text)) && wrote;
    for (const bytes of keys) {
      wrote = (await writePtyInput(input, bytes)) && wrote;
    }
    await sleep(Math.max(0, Math.min(10_000, params.settleMs ?? 500)));
    if (params.request) this.writeRequestRecord(params.request, params.id, "send", requestNamespace);
    let screen: string | undefined;
    try {
      const outcome = await this.screenOutcome(exec.handle, { id: exec.handle.id, mode: "tail" });
      screen = outcome.text;
    } catch {}
    return { id: params.id, wrote, screen };
  }

  status(params?: { id?: string }): ShellStatusResult {
    let handles: ShellHandle[];
    if (params?.id) {
      const handle = this.get(params.id);
      handles = handle ? [handle] : [];
    } else {
      handles = [...this.handles, ...this.workspaceRecords()];
    }
    let failure: { logIncomplete?: true; logError?: string } = {};
    for (const handle of handles) {
      const candidate = this.logFailure(handle);
      if (candidate.logIncomplete) {
        failure = candidate;
        break;
      }
    }
    return {
      handles,
      running: handles.filter((handle) => handle.status === "running" || handle.status === "starting").length,
      ready: handles.filter((handle) => Boolean(handle.readyAt)).length,
      workspaceOwner: this.workspaceOwned,
      ...failure,
    };
  }

  workspaceCompletions(): CompletionRecord[] {
    if (!this.workspaceOwned) return [];
    const out: CompletionRecord[] = [];
    for (const record of this.scanWorkspaceRecords()) {
      const { dir, meta } = record;
      if (meta.notifyOnCompletion === false) continue;
      const completionPath = join(dir, "completion.json");
      const surfacedPath = join(dir, ".surfaced");
      if (existsSync(surfacedPath)) continue;

      if (meta.consumedByAwait) {
        this.markSurfaced(surfacedPath, "consumedByAwait");
        continue;
      }
      const completion = readJson<CompletionRecord>(completionPath);
      if (!completion) continue;
      out.push(completion);
      this.markSurfaced(surfacedPath, "surfaced");
    }
    return out;
  }

  private markSurfaced(surfacedPath: string, reason: "surfaced" | "consumedByAwait"): void {
    try {
      writeJsonAtomicSync(surfacedPath, { surfacedAt: now(), by: process.pid, reason });
    } catch {}
  }

  private workspaceRecords(): ShellHandle[] {
    const out: ShellHandle[] = [];
    for (const record of this.scanWorkspaceRecords()) {
      if (this.executions.has(record.handle.id)) continue;
      out.push(record.handle);
    }
    return out;
  }

  setWorkspaceOwner(owned: boolean, holderPid?: number): void {
    this.workspaceOwned = owned;
    this.workspaceHolderPid = holderPid;
  }

  get workspaceOwnerPid(): number | undefined {
    return this.workspaceHolderPid;
  }

  private scanWorkspaceRecords(): { handle: ShellHandle; dir: string; meta: ShellMeta }[] {
    const records: { handle: ShellHandle; dir: string; meta: ShellMeta }[] = [];
    const seen = new Set<string>();
    const add = (dir: string) => {
      const meta = readJson<ShellMeta>(join(dir, "meta.json"));
      if (!meta || meta.version !== 1) return;
      if (seen.has(meta.id)) return;
      seen.add(meta.id);
      records.push({ handle: metaToHandle(meta), dir, meta });
    };
    for (const entry of safeReaddir(this.paths.workspaceDir)) {
      if (entry.startsWith(".")) continue;
      add(join(this.paths.workspaceDir, entry));
    }

    for (const session of safeReaddir(join(this.paths.root, "sessions"))) {
      for (const entry of safeReaddir(join(this.paths.root, "sessions", session))) {
        const dir = join(this.paths.root, "sessions", session, entry);
        const meta = readJson<ShellMeta>(join(dir, "meta.json"));
        if (meta?.scope === "workspace") add(dir);
      }
    }
    return records;
  }

  async adoptWorkspace(): Promise<{ adopted: string[]; lost: string[]; finalized: string[] }> {
    if (!this.workspaceOwned) {
      return { adopted: [], lost: [], finalized: [] };
    }
    const adopted: string[] = [];
    const lost: string[] = [];
    const finalized: string[] = [];
    refreshProcessCache();
    for (const record of this.scanWorkspaceRecords()) {
      const { handle, dir, meta } = record;
      if (this.executions.has(handle.id)) continue;
      if (isTerminal(handle.status)) continue;

      const exit = readExitRecord(join(dir, "exit.json"));
      if (exit) {
        const status: TerminalShellStatus = exit.status ?? statusFromExitRecord(exit.exitCode, exit.signal);
        const exec = this.restoreExecution(handle, meta, dir);
        exec.sealedExitObserved = true;
        await this.finalize(exec, status, { exitCode: exit.exitCode, signal: exit.signal ?? null });
        finalized.push(handle.id);
        continue;
      }

      meta.adoptAttempts = (meta.adoptAttempts ?? 0) + 1;
      if (meta.adoptAttempts > MAX_ADOPT_ATTEMPTS) {
        const exec = this.restoreExecution(handle, meta, dir);
        await this.finalize(exec, "lost", { error: "restart limit exceeded while re-adopting" });
        lost.push(handle.id);
        continue;
      }

      let alive = false;
      if (meta.identity) alive = identityAlive(meta.identity);
      if (!alive) {
        alive = await this.logIsAdvancing(handle);
      }

      if (!alive) {
        const exec = this.restoreExecution(handle, meta, dir);
        await this.finalize(exec, "lost", {
          error: "liveness could not be proven after a Pi restart",
        });
        lost.push(handle.id);
        continue;
      }

      const exec = this.restoreExecution(handle, meta, dir);
      this.transitionLifecycle(exec, { type: "adopted" });
      await this.persist(exec);
      this.watchExitRecord(exec);
      adopted.push(handle.id);
    }
    if (adopted.length > 0 || lost.length > 0 || finalized.length > 0) this.emit();
    return { adopted, lost, finalized };
  }

  private restoreExecution(handle: ShellHandle, meta: ShellMeta, dir: string): Execution {
    const exec: Execution = {
      handle: { ...handle },
      meta: { ...meta },
      tag: handle.id,
      durable: true,
      identities: meta.identity ? [meta.identity] : [],
      identity: meta.identity,
      lifecycle: createExecutionLifecycle(),
    };
    this.executions.set(handle.id, exec);
    this.initializeReadyState(exec);
    void dir;
    return exec;
  }

  private async logIsAdvancing(handle: ShellHandle): Promise<boolean> {
    const path = handle.log.combined;
    try {
      const first = statSync(path);
      await sleep(120);
      const second = statSync(path);
      return second.size > first.size || second.mtimeMs > first.mtimeMs;
    } catch {
      return false;
    }
  }

  private supervisorAlive(identity: ProcIdentity): boolean {
    return identityAlive(identity);
  }

  private watchExitRecord(exec: Execution): void {
    if (this.closed || isExecutionSettled(exec.lifecycle)) return;
    const check = () => this.checkExitRecord(exec);
    try {
      exec.exitWatcher = watch(exec.handle.log.dir, () => check());
      exec.exitWatcher.on("error", () => undefined);
    } catch {}
    exec.exitPoll = setInterval(check, 250);
    exec.exitPoll.unref?.();
    check();
  }

  private checkExitRecord(exec: Execution): void {
    const exitPath = join(exec.handle.log.dir, "exit.json");
    const pidPath = join(exec.handle.log.dir, "pid.json");
    if (isExecutionSettled(exec.lifecycle)) return;
    if (!exec.identity) {
      const pidRecord = readJson<{ pid: number; pgid: number; starttime: number; bootId?: string }>(
        pidPath,
      );
      if (pidRecord) {
        exec.handle.pid = pidRecord.pid;
        exec.handle.pgid = pidRecord.pgid;
        exec.identity = {
          bootId: pidRecord.bootId ?? bootId(),
          pid: pidRecord.pid,
          start: pidRecord.starttime,
        };
        exec.identities.push(exec.identity);
        exec.meta.identity = exec.identity;
      } else if (exec.handle.pid) {
        const identity = processIdentity(exec.handle.pid);
        if (identity) {
          exec.identity = identity;
          exec.meta.identity = identity;
          if (!exec.identities.some((known) => known.pid === identity.pid && known.start === identity.start)) {
            exec.identities.push(identity);
          }
          try {
            writeJsonAtomicSync(pidPath, {
              pid: identity.pid,
              pgid: identity.pgid,
              starttime: identity.start,
              bootId: identity.bootId,
              ...(exec.handle.binding === "pty" ? { input: ptyInputPath(exec.handle.log.dir, exec.handle.id) } : {}),
            });
          } catch {}
        }
      }
    }
    this.refreshBytesFromFiles(exec);
    this.observeReady(exec);
    const exit = readExitRecord(exitPath);
    if (exit) {
      if (exec.child) {
        if (exec.child.exitCode !== null || exec.child.signalCode !== null) {
          this.finalizeSealedExit(exec, exit);
        } else {
          this.emit();
        }
        return;
      }
      if (exec.identity && this.supervisorAlive(exec.identity)) {
        this.emit();
        return;
      }
      this.finalizeSealedExit(exec, exit);
    } else {
      this.emit();
    }
  }

  async shutdown(reason: "quit" | "reload" | "new" | "resume" | "fork"): Promise<void> {
    if (this.closed) return;
    if (reason === "reload") return;
    this.closed = true;
    const ids = [...this.executions.values()]
      .filter((exec) => exec.handle.scope !== "workspace" && !isTerminal(exec.handle.status))
      .map((exec) => exec.handle.id);
    if (ids.length > 0) {
      await this.cancel({ ids, ladder: "graceful", graceMs: 1500 });
    }
    for (const exec of this.executions.values()) {
      exec.exitWatcher?.close();
      if (exec.exitPoll) clearInterval(exec.exitPoll);
      if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);
    }
    if (this.gcTimer) clearInterval(this.gcTimer);
    clearIndexCache(this.paths.sessionDir);
    clearIndexCache(this.paths.workspaceDir);
    this.listeners.clear();
  }

  async abandonHandoff(): Promise<void> {
    const ids = [...this.executions.values()]
      .filter((exec) => exec.handle.scope !== "workspace" && !isTerminal(exec.handle.status))
      .map((exec) => exec.handle.id);
    if (ids.length > 0) await this.cancel({ ids, ladder: "graceful", graceMs: 1000 });
    this.closed = true;
    for (const exec of this.executions.values()) {
      exec.exitWatcher?.close();
      if (exec.exitPoll) clearInterval(exec.exitPoll);
      if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);
    }
    if (this.gcTimer) clearInterval(this.gcTimer);
    clearIndexCache(this.paths.sessionDir);
    clearIndexCache(this.paths.workspaceDir);
    this.listeners.clear();
  }

  rebind(options: Partial<RegistryOptions>): void {
    Object.assign(this.options, options);
  }

  requireExecution(id: string): Execution {
    const exec = this.executions.get(id);
    if (exec) return exec;
    const record = this.readMeta(id);
    if (record) {
      throw new Error(`handle ${id} is not owned by this Pi process (status: ${record.handle.status})`);
    }
    throw new Error(`unknown handle: ${id}`);
  }

  private readMeta(id: string): { handle: ShellHandle; meta: ShellMeta } | undefined {
    for (const record of this.scanWorkspaceRecords()) {
      if (record.handle.id === id) return { handle: record.handle, meta: record.meta };
    }
    const dir = join(this.paths.sessionDir, id);
    const meta = readJson<ShellMeta>(join(dir, "meta.json"));
    if (meta) return { handle: metaToHandle(meta), meta };
    return undefined;
  }

  private readRequestRecord(
    request: string,
    kind: "start" | "send",
    namespace?: string,
  ): { id: string; kind?: string } | undefined {
    const record = readJson<{ id: string; request?: string; kind?: string }>(
      join(this.paths.requestsDir, requestFileName(scopedRequestKey(request, namespace), kind)),
    );
    if (!record?.id) return undefined;
    if (record.request !== undefined && record.request !== request) return undefined;
    if ((record.kind ?? "start") !== kind) return undefined;
    return record;
  }

  private findRequest(request: string, namespace?: string): ShellHandle | undefined {
    const record = this.readRequestRecord(request, "start", namespace);
    if (!record) return undefined;
    return this.get(record.id);
  }

  private writeRequestRecord(
    request: string,
    id: string,
    kind: "start" | "send" = "start",
    namespace?: string,
  ): void {
    const path = join(this.paths.requestsDir, requestFileName(scopedRequestKey(request, namespace), kind));
    try {
      writeJsonAtomicSync(path, { id, request, kind, createdAt: now() });
    } catch {}
  }
}

function defaultName(command: string): string {
  const first = command.trim().split(/\s+/).slice(0, 3).join(" ");
  return first.length > 40 ? `${first.slice(0, 37)}...` : first;
}

function statusFromExitRecord(exitCode: number | null, signal?: string | null): TerminalShellStatus {
  if (signal) return "failed";
  if (exitCode === 0) return "completed";
  if (exitCode === null) return "lost";
  return "failed";
}

function metaToHandle(meta: ShellMeta): ShellHandle {
  const { version, identity, durable, request, adoptAttempts, createdAt, updatedAt, ...handle } = meta;
  void version;
  void identity;
  void durable;
  void request;
  void adoptAttempts;
  void createdAt;
  void updatedAt;
  return handle;
}

function safeReaddir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
