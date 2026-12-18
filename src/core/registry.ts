// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import type { ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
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
import { fence, signalGroup, verifyGone, type VerifyResult } from "./containment.ts";
import {
  bootId,
  identityAlive,
  processIdentity,
  sleep,
  type ProcIdentity,
  type ProcessGroupRef,
} from "./identity.ts";
import { assertSupported } from "./platform.ts";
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
  DEFAULT_MAX_LOG_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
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
  ensureRegistryDirs,
  execDirFor,
  logPathsFor,
  registryPaths,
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
import { applyPipelineStatus, resolveShell, shellArguments, shellPtyArguments, type ShellPolicy } from "./shell-policy.ts";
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
/** A grace period bounds a wait, so it gets the same treatment as every other one. */
export const MAX_GRACE_MS = 30_000;
const MAX_ADOPT_ATTEMPTS = 5;

export interface RegistryOptions {
  cwd: string;
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  maxLogBytes?: number;
  shell?: ShellPolicy;
  onSettle?: (handle: ShellHandle, record: CompletionRecord) => void;
  onReady?: (handle: ShellHandle) => void;
  onChange?: () => void;
  /** Diagnostics that must not be silent, such as an R2 coercion. */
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
  identities: ProcIdentity[];
  lifecycle: ExecutionLifecycleState;
  timeoutTimer?: NodeJS.Timeout;
  exitWatcher?: FSWatcher;
  exitPoll?: NodeJS.Timeout;
  /** The unsealed-exit cleanup owner, shared with cancellation and timeout. */
  unsealedExit?: UnsealedSupervisorExit;
  /** The control pipe whose EOF tells a supervisor that its owner is gone. */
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

export class ShellRegistry {
  readonly cwd: string;
  readonly sessionId: string;
  readonly paths: RegistryPaths;
  readonly shell: ShellPolicy;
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
    this.shell = options.shell ?? resolveShell(this.env);
    this.maxLogBytes = options.maxLogBytes ?? Number(this.env.PI_ASYNC_SHELL_MAX_LOG_BYTES ?? DEFAULT_MAX_LOG_BYTES);
    this.paths = registryPaths(this.cwd, this.sessionId, process.pid);
    ensureRegistryDirs(this.paths);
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

  // ---------------------------------------------------------------- lifecycle

  get handles(): ShellHandle[] {
    return [...this.executions.values()].map((exec) => ({ ...exec.handle }));
  }

  get(id: string): ShellHandle | undefined {
    const exec = this.executions.get(id);
    if (exec) return { ...exec.handle };
    return this.readMeta(id)?.handle;
  }

  private emit(): void {
    this.options.onChange?.();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* a broken listener must not break the registry */
      }
    }
  }

  private subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The only write path for an owned handle's public and durable status. */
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

  /** Check metadata before requireExecution so an observer gets the C10 reason. */
  private requireExecutionForWorkspaceWrite(id: string, action: string): Execution {
    const scope = this.executions.get(id)?.handle.scope ?? this.readMeta(id)?.handle.scope;
    if (scope === "workspace") this.assertWorkspaceWriter(action);
    return this.requireExecution(id);
  }

  // -------------------------------------------------------------------- start

  async start(params: ShellStartParams): Promise<ShellHandle> {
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

    if (params.request) {
      const replay = this.findRequest(params.request);
      if (replay) return replay;
    }

    // The handle keeps the caller's command; only the launch receives the
    // prefix, so logs and metadata still describe what the caller asked for.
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
      notifyOnCompletion: params.notifyOnCompletion ?? scope !== "workspace",
      triggerOnCompletion: params.triggerOnCompletion ?? true,
      delivery: params.delivery ?? "steer",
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
    // The intent record is written and fsynced before the effect (C8).
    writeJsonAtomicSync(join(dir, "meta.json"), meta);
    if (params.request) this.writeRequestRecord(params.request, id);

    const exec: Execution = {
      handle,
      meta,
      tag: id,
      durable,
      identities: [],
      lifecycle: createExecutionLifecycle(),
    };
    this.executions.set(id, exec);
    this.initializeReadyState(exec);

    try {
      const launchParams = { ...params, command: launch.command };
      if (binding === "pipe") await this.startPipe(exec, launchParams, durable);
      else await this.startPty(exec, launchParams, durable);
    } catch (error) {
      await this.forceKill(exec);
      await this.finalize(exec, "failed", { error: (error as Error).message });
      throw error;
    }

    this.transitionLifecycle(exec, { type: "launched" });
    exec.meta.pid = exec.handle.pid;
    exec.meta.pgid = exec.handle.pgid;
    exec.meta.identity = exec.identity;
    // The intent record was fsynced before the effect (C8). This update only
    // refines it with the pid, so it does not need a second fsync on the
    // admission path; a crash here leaves a record the liveness check classifies.
    await this.persist(exec, { sync: false });

    if (!isExecutionSettled(exec.lifecycle) && params.timeoutSeconds && params.timeoutSeconds > 0) {
      exec.timeoutTimer = setTimeout(() => {
        // A timer cannot await, and a rejected `enforceTimeout` would reach the
        // host process as an unhandled rejection.
        void this.enforceTimeout(exec).catch((error: unknown) => {
          this.options.onDiagnostic?.(
            `could not enforce the timeout on ${exec.handle.id}: ${(error as Error).message}`,
            exec.handle,
          );
        });
      }, params.timeoutSeconds * 1000);
      exec.timeoutTimer.unref?.();
    }
    this.emit();
    return { ...exec.handle };
  }

  private async startPipe(exec: Execution, params: ShellStartParams, durable: boolean): Promise<void> {
    const ctx = {
      id: exec.handle.id,
      command: params.command,
      cwd: params.cwd ?? this.cwd,
      env: this.env,
      envOverrides: params.env,
      shell: this.shell.shell,
      shellArgs: shellArguments(this.shell.shell, params.command),
      dir: exec.handle.log.dir,
      maxLogBytes: this.maxLogBytes,
    };
    const spawned = spawnPipe(ctx, durable);
    exec.child = spawned.child;
    exec.owner = spawned.owner;
    exec.durable = durable;
    exec.handle.pid = spawned.child.pid;
    if (spawned.child.pid) {
      exec.identity = processIdentity(spawned.child.pid);
      if (exec.identity) exec.identities.push(exec.identity);
      exec.handle.pgid = exec.identity?.pgid;
    }
    exec.meta.identity = exec.identity;
    spawned.child.on("error", (error) => {
      this.finalizeLater(exec, "failed", { error: error.message });
    });
    this.watchSupervisorExit(exec, spawned.child);
    this.watchExitRecord(exec);
  }

  /**
   * `pty` at every scope. A detached node-pty supervisor holds the PTY, the
   * recording goes straight to the log file, and stdin is an IPC socket. Nothing in the
   * data path belongs to this process, so the execution survives Pi (R2).
   *
   * A non-workspace execution must still die with its owner, so it is given a
   * pipe whose EOF means "Pi is gone"; a workspace execution is adopted instead
   * and gets no such pipe.
   */
  private async startPty(exec: Execution, params: ShellStartParams, durable: boolean): Promise<void> {
    const dir = exec.handle.log.dir;
    const size = resolvePtySize(this.env);
    const ctx = {
      id: exec.handle.id,
      command: params.command,
      cwd: params.cwd ?? this.cwd,
      env: this.env,
      envOverrides: params.env,
      shell: this.shell.shell,
      shellArgs: shellPtyArguments(this.shell.shell, params.command),
      dir,
      maxLogBytes: this.maxLogBytes,
    };
    const spawned = spawnPty(ctx, { watch: !durable, size });
    exec.child = spawned.child;
    exec.owner = spawned.owner;
    exec.handle.pid = spawned.child.pid;
    if (spawned.child.pid) {
      exec.identity = processIdentity(spawned.child.pid);
      if (exec.identity) exec.identities.push(exec.identity);
      exec.handle.pgid = exec.identity?.pgid;
    }
    const child = spawned.child;
    let startupError: Error | undefined;
    let startupExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const onStartupError = (error: Error) => {
      startupError = error;
    };
    const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
      startupExit = { code, signal };
    };
    // Module-loading failures can settle the child before the readiness loop's
    // first await. Capture both events now; startup still owns its cleanup.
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
      // A short-lived command can finish between publishing readiness and the
      // normal listener registration. Its sealed record is a valid outcome.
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
    // The bytes land in the file, not in a pipe we hold, so there is no data
    // event to subscribe to. The exit record is the durable half of completion.
    this.watchExitRecord(exec);
  }

  /**
   * Settle the execution when the supervisor it belongs to stops.
   *
   * The supervisor is the only writer of `exit.json`, and it is detached: no
   * stream this process holds ends when it does. Without this, an unsealed
   * supervisor death could leave a handle reading `running` forever.
   *
   * A record is the ordinary path and settles the execution the same way the
   * poll would, one tick sooner. No record means the command's outcome is
   * unknown. Cleanup must finish before the execution settles; `supervisor.log`
   * holds whatever the supervisor said on the way out.
   */
  private watchSupervisorExit(exec: Execution, child: ChildProcess): void {
    child.on("exit", (code, signal) => {
      if (isExecutionSettled(exec.lifecycle)) return;
      const exit = readExitRecord(join(exec.handle.log.dir, "exit.json"));
      if (exit) {
        this.finalizeSealedExit(exec, exit);
        return;
      }
      // A cancellation or timeout that is already stopping the execution owns
      // its ladder. Otherwise this callback becomes the single cleanup owner.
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
    });
  }

  private finalizeSealedExit(exec: Execution, exit: SealedExitRecord): void {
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
    const how = signal ? `was killed by ${signal}` : `exited with ${code ?? "no status"}`;
    let verification = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
    if (!verification.gone) {
      await this.forceKill(exec);
      verification = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
    }
    pending.verification = verification;
    if (isExecutionSettled(exec.lifecycle)) return;
    const stopping = exec.lifecycle.phase === "running" && exec.lifecycle.stop;
    const status = stopping && verification.gone ? executionStatusForExit(exec.lifecycle, null, null) : "failed";
    await this.finalize(exec, status, {
      exitCode: null,
      signal: null,
      error: !verification.gone
        ? `the supervisor ${how}; descendant cleanup could not be verified: ${verification.remaining.join(", ")}`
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
    } catch {
      // The log may not be created or readable yet; the next poll retries.
    }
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
    const delta = readDeltaSync(path, state.offset);
    const available = delta.text;
    const nextOffset = delta.nextOffset;
    if (available.length > 0) {
      const base = state.offset - Buffer.byteLength(state.carry, "utf8");
      state.offset = nextOffset;
      const text = state.carry + available;
      const lines = text.split("\n");
      state.carry = lines.pop() ?? "";
      let cursor = base;
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (line && state.regex.test(line)) {
          return { line, byteOffset: cursor, ended: false };
        }
        cursor += Buffer.byteLength(rawLine, "utf8") + 1;
      }
    }
    const tail = state.carry.replace(/\r$/, "");
    if (tail && state.regex.test(tail)) {
      return {
        line: tail,
        byteOffset: state.offset - Buffer.byteLength(state.carry, "utf8"),
        ended: false,
      };
    }
    return { ended: isExecutionSettled(exec.lifecycle) };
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
    await this.graceful(exec);
    const settled = await this.waitForSettle(exec, DEFAULT_GRACE_MS);
    if (!settled) await this.forceKill(exec);
    let verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
    if (!verify.gone) {
      await this.forceKill(exec);
      verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
    }
    await this.finalize(exec, "timed-out", {
      error: verify.gone ? undefined : `descendant leak after timeout: ${verify.remaining.join(", ")}`,
    });
  }

  // ----------------------------------------------------------------- finalize

  /**
   * Finalize from a callback that cannot await, without leaking a rejection.
   *
   * `finalize` writes durable records, and a write can fail — a full disk, a
   * record directory removed from under it, a permission change. An unhandled
   * rejection from here reaches the host process and takes every other
   * execution down with it, so the failure is reported and the run continues.
   */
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
    // Closing the owner pipe tells either supervisor that its owner is gone.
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

    // The exit record is the durable half of completion; write it even when the
    // process was reaped by us, so a later Pi process can classify the record.
    const exitPath = join(exec.handle.log.dir, "exit.json");
    if (!existsSync(exitPath)) {
      try {
        writeJsonAtomicSync(exitPath, {
          exitCode: exec.handle.exitCode ?? null,
          endedAt: exec.handle.endedAt,
          status,
          signal: exec.handle.signal ?? null,
        });
      } catch {
        /* the sealed meta record still carries the outcome */
      }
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
    } catch {
      /* ignore */
    }

    // Announce before the first await: transitionLifecycle makes the terminal
    // state visible to status and awaiters, so onSettle must have the record
    // before a sibling's emit can wake a waiter. Persisting meta.json follows
    // and cannot change the completion record that is already on disk.
    this.options.onSettle?.({ ...exec.handle }, record);
    try {
      await this.persist(exec);
    } catch (error) {
      // The completion record is already on disk, so the outcome is durable even
      // when the metadata update is not. Losing the update is not worth a crash.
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

  // -------------------------------------------------------------------- await

  async awaitHandles(
    params: ShellAwaitParams,
    signal?: AbortSignal,
    options?: { consumeSettles?: boolean },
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
      if (until.from !== undefined && until.since !== undefined) {
        throw new Error("shell_await output accepts either from or since, not both");
      }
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
        if (until.since === "now") offset = sizeOf(this.streamPath(exec, normalized.stream));
        else if (typeof until.since === "number") offset = Math.max(0, until.since);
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

    return await new Promise<ShellAwaitResult>((resolve) => {
      let done = false;
      // A wait that was aborted is not a delivery: its result may never reach
      // the model, so it takes ownership of nothing. Only a wait that finishes
      // on its own consumes the terminal state it reports.
      let aborted = false;
      const finish = (timedOutWaiting: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        const outcomes: ShellHandle[] = [];
        const stillRunning: ShellHandle[] = [];
        for (const exec of execs) {
          if (isExecutionSettled(exec.lifecycle)) {
            outcomes.push({ ...exec.handle });
            if (!aborted && options?.consumeSettles !== false) {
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
          timedOutWaiting,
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
        // Aborting a wait detaches the waiter only. It never enters the
        // cancellation ladder: cancelling a consumer is not cancelling a producer.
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

  // --------------------------------------------------------------------- read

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
    // "all" arrived in real sessions as an agent assumption. It is a bounded
    // head read, not an unbounded dump, and the note says how to page the rest.
    const allNote =
      params.mode === "all"
        ? `mode all is a bounded head read (up to ${MAX_READ_LINES} lines / ${MAX_READ_BYTES / 1024} KiB); use mode offset with nextByte/nextLine to page`
        : undefined;
    // A viewport has no page to continue: its lines are screen rows, not file
    // lines, and there is no next byte. Promising the byte-stream paging advice
    // here sent callers to an offset that is already EOF.
    const screenNote =
      params.mode === "all"
        ? `mode all is a bounded head read of the viewport (up to ${MAX_READ_LINES} lines); read again for the current screen, or stream "combined" to page the bytes`
        : undefined;
    const effective: ShellReadParams =
      params.mode === "all"
        ? { ...params, mode: "head", lines: params.lines ?? MAX_READ_LINES, maxBytes: params.maxBytes ?? MAX_READ_BYTES }
        : params;
    const exec = this.executions.get(params.id);
    const handle = exec?.handle ?? this.readMeta(params.id)?.handle;
    if (!handle) throw new Error(`unknown handle: ${params.id}`);
    const requestedStream = cursorTarget?.stream ?? params.stream ?? "combined";
    let note: string | undefined;

    if (requestedStream === "ptyView" && handle.log.ptyView) {
      // A terminal recording is replayed into a viewport: the caller asked what
      // is on the screen, not which bytes the program wrote to get there.
      const consumer = params.consumer ?? cursorTarget?.consumer ?? "default";
      if (params.cursor) {
        await resolveLogCursor(params.cursor, { id: handle.id, stream: "ptyView", path: handle.log.ptyView, consumer });
      }
      const outcome = await this.screenOutcome(handle, effective);
      let nextCursor: string | undefined;
      try {
        nextCursor = await issueLogCursor(handle.log.ptyView, {
          id: handle.id, stream: "ptyView", path: handle.log.ptyView, consumer,
          byteOffset: outcome.totalBytes,
        });
      } catch {
        // The viewport remains readable when a recording disappears during shutdown.
      }
      return {
        id: handle.id,
        status: handle.status,
        stream: "ptyView",
        text: outcome.text,
        truncated: outcome.truncated,
        range: outcome.range,
        nextCursor,
        note: [screenNote, outcome.note].filter(Boolean).join("; ") || undefined,
      };
    }
    let stream: "combined" | "stdout" | "stderr" =
      requestedStream === "ptyView" ? "combined" : requestedStream;
    if (requestedStream === "ptyView") {
      note = "this binding has no terminal view; returning combined";
    }
    const normalized = this.normalizeStream(handle, stream);
    if (normalized.note) {
      // Read and await have to agree. An empty stderr file on a pty is a fact
      // about the binding, not an empty stream, so both name it as one stream.
      stream = normalized.stream as "combined" | "stdout" | "stderr";
      note = normalized.note;
    }
    if (handle.scope === "workspace" && handle.binding === "pipe" && (stream === "stdout" || stream === "stderr")) {
      const own = sizeOf(stream === "stdout" ? handle.log.stdout : handle.log.stderr);
      if (own === 0) {
        note = "workspace pipe binds both streams to combined.log; returning combined";
        stream = "combined";
      }
    }

    const path = this.streamPathFromHandle(handle, stream);
    if (signal?.aborted) throw new Error("shell_read aborted before opening the log");
    const consumer = params.consumer ?? cursorTarget?.consumer ?? "default";
    let effectiveRead: ShellReadParams = effective;
    if (params.cursor) {
      const offset = await resolveLogCursor(params.cursor, { id: handle.id, stream, path, consumer });
      effectiveRead = { ...effective, mode: "offset", byteOffset: offset, lineOffset: undefined, cursor: undefined };
    }
    const outcome: ReadOutcome = await readLog(path, { ...effectiveRead, stream });
    let nextCursor: string | undefined;
    try {
      const nextOffset = outcome.range.nextByte ?? outcome.totalBytes;
      nextCursor = await issueLogCursor(path, {
        id: handle.id, stream, path, consumer, byteOffset: nextOffset,
      });
    } catch {
      // A cursor is an optional convenience for the next read, not a result contract.
    }
    return {
      id: handle.id,
      status: handle.status,
      stream,
      text: outcome.text,
      truncated: outcome.truncated,
      range: outcome.range,
      nextCursor,
      note: [note, allNote, outcome.note].filter(Boolean).join("; ") || undefined,
    };
  }

  /**
   * Turn a recording into the viewport a caller asked for.
   *
   * One place reads the geometry the child ran at and hands it to the replay, so
   * a read and the screen that `shell_send` reports cannot disagree about the
   * width, and neither of them invents its own.
   */
  private screenOutcome(handle: ShellHandle, params: ShellReadParams): Promise<ReadOutcome> {
    const path = handle.log.ptyView ?? handle.log.combined;
    return readScreenLog(path, params, { size: readPtySize(handle.log.dir) });
  }

  private streamPath(exec: Execution, stream: string): string {
    return this.streamPathFromHandle(exec.handle, stream);
  }

  /**
   * Map a requested stream onto one this binding records.
   *
   * A terminal binding is one stream: node-pty writes everything the program
   * printed, stderr included, into the recording, and `stderr.log` stays empty. A
   * read of it returns nothing and a pattern wait spends its whole budget on a
   * file that can never grow, both without saying why. Reads and waits share this
   * mapping, so the two answers agree instead of one silently timing out.
   */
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

  // ------------------------------------------------------------------- cancel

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
        const verification = exec.unsealedExit?.verification;
        const verifiedGone = verification?.gone ?? !exec.unsealedExit;
        results.push({
          id,
          status: exec.handle.status,
          verifiedGone,
          leaked: verifiedGone ? undefined : verification?.remaining,
          note: verifiedGone ? undefined : "supervisor exit cleanup could not prove the tree is gone",
        });
        continue;
      }
      if (exec.handle.scope === "workspace") this.assertWorkspaceWriter("shell_cancel");
      this.transitionLifecycle(exec, { type: "cancel-requested" });
      if (exec.unsealedExit) {
        const pending = exec.unsealedExit;
        await pending.done;
        const verification = pending.verification;
        const verifiedGone = verification?.gone ?? false;
        results.push({
          id,
          status: exec.handle.status,
          verifiedGone,
          leaked: verifiedGone ? undefined : verification?.remaining,
          note: verification?.note ?? (verifiedGone ? undefined : "supervisor exit cleanup could not prove the tree is gone"),
        });
        continue;
      }
      const ladder = params.ladder ?? "graceful";
      // Every other wait in this runtime is clamped; a grace period that could be
      // an hour is a hang with a supported spelling.
      const graceMs = Math.max(0, Math.min(MAX_GRACE_MS, params.graceMs ?? DEFAULT_GRACE_MS));
      if (ladder === "graceful") {
        await this.graceful(exec);
        const settled = await this.waitForSettle(exec, graceMs);
        if (!settled) await this.forceKill(exec);
      } else {
        await this.forceKill(exec);
      }
      let verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
      if (!verify.gone) {
        await this.forceKill(exec);
        verify = await verifyGone(exec.tag, exec.identities, this.groupsOf(exec));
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

  private async graceful(exec: Execution): Promise<void> {
    // A terminal binding gets the interrupt a human would type. It reaches the
    // child through the PTY line discipline, which is the only path that also
    // works when a later Pi process owns the execution.
    if (exec.handle.binding === "pty" && (await writePtyInput(this.ptyInputEndpoint(exec), "\u0003"))) return;
    signalGroup(exec.handle.pgid, "SIGTERM");
  }

  /**
   * The input endpoint the supervisor published in `pid.json`.
   *
   * The name is a hash of the directory, so a second process that normalizes
   * that path differently derives a different name and every write silently
   * reports `wrote: false`. The published value is the authority; derivation
   * stays only for a record that predates it.
   */
  private ptyInputEndpoint(exec: Execution): string {
    const record = readJson<{ input?: string }>(join(exec.handle.log.dir, "pid.json"));
    return record?.input ?? ptyInputPath(exec.handle.log.dir, exec.handle.id);
  }

  /**
   * The process groups this execution owns, bounded by the leader's start time.
   * The group is the detached wrapper, so it can reach neither Pi's group nor a
   * stranger's reused id.
   */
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

  // ------------------------------------------------------------------ promote

  async promote(params: ShellPromoteParams): Promise<ShellHandle> {
    const exec = this.requireExecutionForWorkspaceWrite(params.id, "shell_promote");
    if (isTerminal(exec.handle.status)) throw new Error("cannot promote a settled execution");
    // `to: "session"` named a direction promotion never had. The tool schema
    // offers `"workspace"` alone; a caller that reaches the registry directly
    // gets the reason rather than a silent no-op (ADR 0006).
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
    // Both bindings use an owner watch. Promotion releases that watch without
    // respawning the command or changing its log files.
    this.releaseOwnerWatch(exec);
    if (params.adopterNotification !== undefined) {
      exec.handle.notifyOnCompletion = params.adopterNotification;
      exec.meta.notifyOnCompletion = params.adopterNotification;
    }
    // The record must be visible to the workspace adoption scan without moving
    // the directory the child is already writing into.
    const link = join(this.paths.workspaceDir, exec.handle.id);
    if (!existsSync(link)) {
      try {
        symlinkSync(exec.handle.log.dir, link, process.platform === "win32" ? "junction" : "dir");
      } catch {
        /* adoption also scans session directories for workspace records */
      }
    }
    await this.persist(exec);
    this.emit();
    return { ...exec.handle };
  }

  /**
   * Hand an execution over to the workspace. The supervisor's watchdog reads one
   * line from the owner pipe: "release" means the PTY keeps running, EOF means
   * the owner died and the PTY must be torn down. Nothing else can tell those
   * two events apart, so the release is explicit.
   */
  private releaseOwnerWatch(exec: Execution): void {
    const owner = exec.owner;
    if (!owner) return;
    try {
      owner.end("release\n");
    } catch {
      /* the wrapper is already gone; the execution is settling anyway */
    }
    exec.owner = undefined;
  }

  // --------------------------------------------------------------------- send

  async send(params: ShellSendParams): Promise<ShellSendResult> {
    const exec = this.requireExecutionForWorkspaceWrite(params.id, "shell_send");
    if (exec.handle.binding === "pipe") {
      throw new Error("shell_send refuses on pipe: there is no terminal and no stdin");
    }
    if (isTerminal(exec.handle.status)) throw new Error("execution has settled");
    if (params.request) {
      const replay = this.readRequestRecord(params.request, "send");
      if (replay) {
        // A second answer is a second keystroke. Return the first result instead.
        return { id: exec.handle.id, wrote: false };
      }
    }
    // The PTY supervisor owns its socket, so input works after adoption too.
    const input = this.ptyInputEndpoint(exec);
    let wrote = true;
    if (params.text) wrote = (await writePtyInput(input, params.text)) && wrote;
    for (const key of params.keys ?? []) {
      wrote = (await writePtyInput(input, keyToBytes(key))) && wrote;
    }
    await sleep(Math.max(0, Math.min(10_000, params.settleMs ?? 500)));
    if (params.request) this.writeRequestRecord(params.request, params.id, "send");
    let screen: string | undefined;
    try {
      // The whole viewport, from the one path that knows how a recording becomes
      // a screen. This used to re-enter the public `read`, which tied the write
      // path to a tool-facing mode, note and range it never used.
      const outcome = await this.screenOutcome(exec.handle, { id: exec.handle.id, mode: "tail" });
      screen = outcome.text;
    } catch {
      /* the screen is a convenience, not the contract */
    }
    return { id: params.id, wrote, screen };
  }

  // ------------------------------------------------------------------- status

  status(params?: { id?: string }): ShellStatusResult {
    let handles: ShellHandle[];
    if (params?.id) {
      const handle = this.get(params.id);
      handles = handle ? [handle] : [];
    } else {
      handles = [...this.handles, ...this.workspaceRecords()];
    }
    return {
      handles,
      running: handles.filter((handle) => handle.status === "running" || handle.status === "starting").length,
      ready: handles.filter((handle) => Boolean(handle.readyAt)).length,
      workspaceOwner: this.workspaceOwned,
    };
  }

  /**
   * Completion records that settled while no Pi process was watching. Each one
   * is surfaced once: a marker file records that it has been delivered.
   */
  workspaceCompletions(): CompletionRecord[] {
    // Surfacing writes a marker, so only the writer does it (C10).
    if (!this.workspaceOwned) return [];
    const out: CompletionRecord[] = [];
    for (const record of this.scanWorkspaceRecords()) {
      const { dir, meta } = record;
      if (meta.notifyOnCompletion === false) continue;
      const completionPath = join(dir, "completion.json");
      const surfacedPath = join(dir, ".surfaced");
      if (existsSync(surfacedPath)) continue;
      // A settle that an await reported already reached the model as a tool
      // result. Marking it records that delivery, so no later process offers
      // the same outcome as news from an unwatched execution.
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
    } catch {
      /* the record stays on disk */
    }
  }

  private workspaceRecords(): ShellHandle[] {
    const out: ShellHandle[] = [];
    for (const record of this.scanWorkspaceRecords()) {
      if (this.executions.has(record.handle.id)) continue;
      out.push(record.handle);
    }
    return out;
  }

  // -------------------------------------------------------------- turn scope

  // ------------------------------------------------------- workspace adoption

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
    // Promoted handles keep their directory under sessions/ and link into
    // workspace/. Scan session records too, so a promotion is never invisible.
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
      // C10: a process that cannot take the writer lock never becomes an owner
      // by accident. It may still read status and logs.
      return { adopted: [], lost: [], finalized: [] };
    }
    const adopted: string[] = [];
    const lost: string[] = [];
    const finalized: string[] = [];
    for (const record of this.scanWorkspaceRecords()) {
      const { handle, dir, meta } = record;
      if (this.executions.has(handle.id)) continue;
      if (isTerminal(handle.status)) continue;

      const exit = readExitRecord(join(dir, "exit.json"));
      if (exit) {
        const status: TerminalShellStatus = exit.status ?? statusFromExitRecord(exit.exitCode, exit.signal);
        const exec = this.restoreExecution(handle, meta, dir);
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
        // The child holding the log fd corroborates liveness even when /proc is
        // unreadable or the identity check is inconclusive.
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

  /**
   * Poll the durable half of an execution.
   *
   * A file-backed binding has no data event: the bytes reach the log without
   * passing through this process. This one timer therefore does both jobs — it
   * keeps the byte counts, the readiness milestone and the UI in step with a file
   * only the child is writing, and it notices the exit record. A second timer at
   * the same interval repeated the first half of that work for nothing.
   */
  private watchExitRecord(exec: Execution): void {
    const exitPath = join(exec.handle.log.dir, "exit.json");
    const pidPath = join(exec.handle.log.dir, "pid.json");
    const check = () => {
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
        }
      }
      this.refreshBytesFromFiles(exec);
      this.observeReady(exec);
      const exit = readExitRecord(exitPath);
      if (exit) {
        // The supervisor writes exit.json just before it exits. Do not let an
        // await or a cancellation ladder finish while that identity is live.
        if (exec.identity && identityAlive(exec.identity)) {
          this.emit();
          return;
        }
        this.finalizeSealedExit(exec, exit);
      } else {
        this.emit();
      }
    };
    try {
      exec.exitWatcher = watch(exec.handle.log.dir, () => check());
      exec.exitWatcher.on("error", () => undefined);
    } catch {
      /* the poll fallback is enough */
    }
    exec.exitPoll = setInterval(check, 250);
    exec.exitPoll.unref?.();
    check();
  }

  // ----------------------------------------------------------------- shutdown

  async shutdown(reason: "quit" | "reload" | "new" | "resume" | "fork"): Promise<void> {
    if (this.closed) return;
    if (reason === "reload") return; // the handoff keeps everything alive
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
    this.listeners.clear();
  }

  /** Called when a reload handoff is never claimed. */
  async abandonHandoff(): Promise<void> {
    // Workspace handles have no owner exit that fences them; they stay
    // adoptable. Only the in-process scopes follow the cancellation ladder.
    const ids = [...this.executions.values()]
      .filter((exec) => exec.handle.scope !== "workspace" && !isTerminal(exec.handle.status))
      .map((exec) => exec.handle.id);
    if (ids.length > 0) await this.cancel({ ids, ladder: "graceful", graceMs: 1000 });
    this.closed = true;
    if (this.gcTimer) clearInterval(this.gcTimer);
    this.listeners.clear();
  }

  /** Rebind callbacks after a /reload claim. */
  rebind(options: Partial<RegistryOptions>): void {
    Object.assign(this.options, options);
  }

  // ------------------------------------------------------------------ helpers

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

  /**
   * Resolve a replay key to the record that answered it.
   *
   * The record has to match on two axes, not just on its file name. `request` is
   * the caller's own key, so a record written under a colliding name is refused
   * rather than replayed. `kind` keeps `shell_start` and `shell_send` in separate
   * namespaces: one request key used by both tools would otherwise let a start
   * replay answer with an id that was minted for a keystroke.
   */
  private readRequestRecord(
    request: string,
    kind: "start" | "send",
  ): { id: string; kind?: string } | undefined {
    const record = readJson<{ id: string; request?: string; kind?: string }>(
      join(this.paths.requestsDir, requestFileName(request, kind)),
    );
    if (!record?.id) return undefined;
    if (record.request !== undefined && record.request !== request) return undefined;
    if ((record.kind ?? "start") !== kind) return undefined;
    return record;
  }

  private findRequest(request: string): ShellHandle | undefined {
    const record = this.readRequestRecord(request, "start");
    if (!record) return undefined;
    return this.get(record.id);
  }

  private writeRequestRecord(request: string, id: string, kind: "start" | "send" = "start"): void {
    const path = join(this.paths.requestsDir, requestFileName(request, kind));
    if (existsSync(path)) return; // no-replace publication
    try {
      writeJsonAtomicSync(path, { id, request, kind, createdAt: now() });
    } catch {
      /* a replay record is best-effort; the handle id is still authoritative */
    }
  }
}

function defaultName(command: string): string {
  const first = command.trim().split(/\s+/).slice(0, 3).join(" ");
  return first.length > 40 ? `${first.slice(0, 37)}...` : first;
}

/**
 * A sealed exit record names an outcome even when no process classifies it.
 *
 * A record carrying a signal names a death by that signal, whatever the exit
 * code says. Reading the code alone made adoption disagree with the live path
 * about the same execution.
 */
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