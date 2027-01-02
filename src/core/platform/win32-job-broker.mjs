// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { writeJsonAtomicSync } from "../supervisor/supervisor-io.mjs";
import { JOB_BROKER_CSHARP, JOB_BROKER_PROTOCOL_PREFIX } from "./win32-job-source.mjs";

export const CONTAINMENT_RECORD_FILE = "containment.json";
export const JOB_NAME_PATTERN = /^Local\\pi-async-shell-[0-9a-f]{32}$/;
export const JOB_NAME_PREFIX = "Local\\pi-async-shell-";

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100];

/** @param {unknown} value */
export function isJobName(value) {
  return typeof value === "string" && JOB_NAME_PATTERN.test(value);
}

export function newJobObjectName() {
  return JOB_NAME_PREFIX + randomBytes(16).toString("hex");
}

/** @param {NodeJS.ProcessEnv} [env] */
export function jobObjectsDisabled(env = process.env) {
  const raw = env.PI_ASYNC_SHELL_DISABLE_JOB_OBJECT?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * @param {string} arg
 * @returns {string}
 */
export function quoteWindowsArgument(arg) {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
    } else {
      out += "\\".repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  return out + "\\".repeat(backslashes * 2) + '"';
}

/**
 * @param {string} applicationName
 * @param {readonly string[]} args
 * @param {boolean} [verbatim]
 * @returns {string}
 */
export function buildWindowsCommandLine(applicationName, args, verbatim = false) {
  const head = quoteWindowsArgument(applicationName);
  const tail = verbatim ? args.join(" ") : args.map((arg) => quoteWindowsArgument(arg)).join(" ");
  return tail.length > 0 ? head + " " + tail : head;
}

/** @param {NodeJS.ProcessEnv} [env] */
export function jobBrokerCompilerCandidates(env = process.env) {
  const root = win32.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "Microsoft.NET");
  return [
    win32.join(root, "Framework64", "v4.0.30319", "csc.exe"),
    win32.join(root, "Framework", "v4.0.30319", "csc.exe"),
  ];
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [tempDir]
 */
export function jobBrokerCacheDirectory(env = process.env, tempDir = tmpdir()) {
  const local = env.LOCALAPPDATA || env.localappdata;
  return local ? join(local, "pi-async-shell", "job-broker") : join(tempDir, "pi-async-shell", "job-broker");
}

/**
 * @param {string} [source]
 */
export function jobBrokerSourceHash(source = JOB_BROKER_CSHARP) {
  return createHash("sha256").update(source, "utf8").digest("hex").slice(0, 16);
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function defaultCompile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || error.message).trim().slice(0, 600);
        reject(new Error("csc.exe failed: " + detail, { cause: error }));
      } else {
        resolve(String(stdout));
      }
    });
  });
}

const binaryBuilds = new Map();

/**
 * @param {{
 *   env?: NodeJS.ProcessEnv;
 *   cacheDir?: string;
 *   cscPath?: string;
 *   source?: string;
 *   compile?: (file: string, args: string[]) => Promise<string>;
 *   exists?: (path: string) => boolean;
 *   sleep?: (ms: number) => Promise<void>;
 *   renameImpl?: (from: string, to: string) => void;
 *   platform?: NodeJS.Platform;
 * }} [options]
 * @returns {Promise<string>}
 */
export function ensureJobBrokerBinary(options = {}) {
  const env = options.env ?? process.env;
  const source = options.source ?? JOB_BROKER_CSHARP;
  const hash = jobBrokerSourceHash(source);
  const dir = options.cacheDir ?? jobBrokerCacheDirectory(env);
  const target = join(dir, `job-broker-${hash}.exe`);
  const key = win32.normalize(target).toLowerCase() + "|" + String(options.compile !== undefined);
  const existing = binaryBuilds.get(key);
  if (existing) return existing;

  const promise = buildJobBrokerBinary({ ...options, env, source, dir, target });
  binaryBuilds.set(key, promise);
  promise.catch(() => {
    if (binaryBuilds.get(key) === promise) binaryBuilds.delete(key);
  });
  return promise;
}

/**
 * @param {NonNullable<Parameters<typeof ensureJobBrokerBinary>[0]> & { env: NodeJS.ProcessEnv; source: string; dir: string; target: string }} options
 * @returns {Promise<string>}
 */
async function buildJobBrokerBinary(options) {
  const exists = options.exists ?? existsSync;
  if (exists(options.target)) return options.target;
  const sleep = options.sleep ?? delay;
  const compile = options.compile ?? defaultCompile;
  const doRename = options.renameImpl ?? renameSync;
  const hostPlatform = options.platform ?? process.platform;
  const csc = options.cscPath ?? jobBrokerCompilerCandidates(options.env).find((candidate) => exists(candidate));
  if (!csc) throw new Error("no inbox .NET Framework csc.exe compiler was found under SystemRoot");

  mkdirSync(options.dir, { recursive: true });
  const token = randomBytes(6).toString("hex");
  const sourcePath = join(options.dir, `broker-${token}.cs`);
  const outputPath = join(options.dir, `broker-${token}.exe`);
  const args = [
    "/nologo",
    "/target:exe",
    "/platform:anycpu",
    "/optimize+",
    "/langversion:5",
    "/codepage:65001",
    "/utf8output",
    "/reference:System.dll",
    "/reference:System.Core.dll",
    "/reference:System.Web.Extensions.dll",
    "/out:" + outputPath,
    sourcePath,
  ];
  try {
    writeFileSync(sourcePath, "\uFEFF" + options.source, { encoding: "utf8" });
    await compile(csc, args);
    if (!exists(outputPath) && !exists(options.target)) {
      throw new Error("csc.exe completed without producing the job broker binary");
    }
    if (exists(options.target)) return options.target;

    let lastError = /** @type {unknown} */ (new Error("atomic broker rename failed"));
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
      try {
        doRename(outputPath, options.target);
        return options.target;
      } catch (error) {
        lastError = error;
        if (exists(options.target)) return options.target;
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (hostPlatform !== "win32" || !code || !TRANSIENT_RENAME_CODES.has(code)) throw error;
        if (attempt === RENAME_RETRY_DELAYS_MS.length) break;
        await sleep(RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
    if (exists(options.target)) return options.target;
    throw lastError;
  } finally {
    try { unlinkSync(sourcePath); } catch {}
    try { unlinkSync(outputPath); } catch {}
  }
}

/**
 * @param {string} dir
 * @param {{ version: 1, mode: "job" | "taskkill", jobName?: string, pid?: number, binding?: string, reason?: string }} record
 */
export function writeContainmentRecord(dir, record) {
  writeJsonAtomicSync(join(dir, CONTAINMENT_RECORD_FILE), record);
}

/**
 * Returns a job name when job containment was published, null when the supervisor recorded
 * an explicit taskkill fallback, or undefined while the supervisor has not decided yet.
 *
 * @param {string} dir
 * @returns {string | null | undefined}
 */
export function readContainmentJobName(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, CONTAINMENT_RECORD_FILE), "utf8"));
    if (!raw || typeof raw !== "object" || raw.version !== 1) return undefined;
    if (raw.mode === "job" && isJobName(raw.jobName)) return raw.jobName;
    if (raw.mode === "taskkill") return null;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * @typedef {{ resolve: (value: Record<string, any>) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }} PendingCall
 */

export class JobBrokerClient {
  /**
   * @param {import("node:child_process").ChildProcess} child
   * @param {{ requestTimeoutMs?: number; keepAlive?: boolean }} [options]
   */
  constructor(child, options = {}) {
    this.child = child;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 2000;
    this.keepAlive = options.keepAlive ?? true;
    /** @type {Map<string, PendingCall>} */
    this.pending = new Map();
    this.buffer = "";
    this.nextId = 1;
    this.closed = false;
    this.disposed = false;
    this.readyDone = false;
    this.spawnError = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.killTimer = undefined;
    this.emitter = new EventEmitter();
    /** @type {() => void} */
    this.markReady = () => {};
    /** @type {(error: Error) => void} */
    this.failReady = () => {};
    this.readyState = new Promise((resolve, reject) => {
      this.markReady = () => resolve(undefined);
      this.failReady = reject;
    });
    this.readyState.catch(() => {});

    this.onProcessExit = () => {
      this.dispose();
    };
    process.once("exit", this.onProcessExit);
    child.unref();

    child.stdin?.on("error", (error) => {
      this.failSession(new Error("job broker stdin error: " + error.message));
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => this.onStdout(String(chunk)));
    child.stdout?.on("error", (error) => {
      this.failSession(new Error("job broker stdout error: " + error.message));
    });
    child.once("error", (error) => {
      this.spawnError = error;
    });
    child.once("close", (code, signal) => {
      if (this.killTimer) clearTimeout(this.killTimer);
      process.removeListener("exit", this.onProcessExit);
      this.closed = true;
      const detail = this.spawnError
        ? "job broker failed to start: " + this.spawnError.message
        : `job broker exited (code ${code ?? "null"}, signal ${signal ?? "none"})`;
      const error = new Error(detail);
      if (!this.disposed) {
        this.failReady(error);
        this.rejectAll(error);
      }
      this.syncRefs();
      this.emitter.emit("close", { code, signal });
    });
    this.syncRefs();
  }

  /**
   * @param {{ exePath?: string; env?: NodeJS.ProcessEnv; spawnImpl?: typeof spawn; requestTimeoutMs?: number; startupTimeoutMs?: number; keepAlive?: boolean }} [options]
   * @returns {Promise<JobBrokerClient>}
   */
  static async start(options = {}) {
    const spawnFn = options.spawnImpl ?? spawn;
    const exe = options.exePath ?? (await ensureJobBrokerBinary({ env: options.env }));
    const child = spawnFn(exe, [], {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    const client = new JobBrokerClient(child, options);
    const timeoutMs = options.startupTimeoutMs ?? 10_000;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    try {
      await Promise.race([
        client.readyState,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("job broker did not become ready in time")), timeoutMs);
        }),
      ]);
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return client;
  }

  /** @returns {Promise<void>} */
  ready() {
    return this.readyState;
  }

  /** @param {boolean} value */
  setKeepAlive(value) {
    this.keepAlive = value;
    this.syncRefs();
  }

  syncRefs() {
    const active = !this.disposed && !this.closed && (!this.readyDone || this.keepAlive || this.pending.size > 0);
    for (const stream of [this.child.stdin, this.child.stdout]) {
      const refable = /** @type {{ ref?: () => void; unref?: () => void } | null} */ (stream);
      if (!refable) continue;
      if (active) refable.ref?.();
      else refable.unref?.();
    }
  }

  /** @param {string} chunk */
  onStdout(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.failSession(new Error("job broker line buffer exceeded limit"));
      return;
    }
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.startsWith(JOB_BROKER_PROTOCOL_PREFIX)) continue;
      /** @type {Record<string, any> | undefined} */
      let message;
      try {
        const parsed = JSON.parse(line.slice(JOB_BROKER_PROTOCOL_PREFIX.length));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) message = parsed;
      } catch {
        continue;
      }
      if (!message) continue;
      if (message.type === "ready") {
        this.readyDone = true;
        this.syncRefs();
        this.markReady();
        continue;
      }
      const id = typeof message.id === "string" ? message.id : undefined;
      if (id) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          this.syncRefs();
          entry.resolve(message);
          continue;
        }
      }
      this.emitter.emit("event", message);
    }
  }

  /**
   * @param {string} op
   * @param {Record<string, unknown>} [fields]
   * @param {number} [timeoutMs]
   * @returns {Promise<Record<string, any>>}
   */
  call(op, fields = {}, timeoutMs) {
    const stdin = this.child.stdin;
    if (this.disposed || this.closed || !stdin || !stdin.writable) {
      return Promise.reject(new Error("job broker is closed"));
    }
    const id = String(this.nextId++);
    const budget = timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.syncRefs();
        const error = new Error(`job broker ${op} timed out after ${budget}ms`);
        reject(error);
        this.dispose();
      }, budget);
      this.pending.set(id, { resolve, reject, timer });
      this.syncRefs();
      const payload = JSON.stringify({ ...fields, op, id }) + "\n";
      stdin.write(payload, "utf8", (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        this.syncRefs();
        entry.reject(error);
      });
    });
  }

  /**
   * @param {(message: Record<string, any>) => void} listener
   */
  onEvent(listener) {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  /**
   * @param {(info: { code: number | null, signal: NodeJS.Signals | null }) => void} listener
   */
  onClose(listener) {
    this.emitter.on("close", listener);
    return () => this.emitter.off("close", listener);
  }

  /** @param {Error} error */
  failSession(error) {
    if (this.closed || this.disposed) return;
    this.closed = true;
    this.failReady(error);
    this.rejectAll(error);
    try { this.child.kill("SIGKILL"); } catch {}
  }

  /** @param {Error} error */
  rejectAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.syncRefs();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    process.removeListener("exit", this.onProcessExit);
    this.rejectAll(new Error("job broker client closed"));
    try { this.child.stdin?.end(); } catch {}
    try { this.child.unref(); } catch {}
    this.syncRefs();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.killTimer = setTimeout(() => {
        try { if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL"); } catch {}
      }, 1500);
      this.killTimer.unref?.();
    }
  }
}

/**
 * @typedef {{ ok: true, exists: boolean, activeProcesses: number, pids: number[], totalProcesses?: number } | { ok: false }} JobQueryResult
 * @typedef {{ terminateJob: (jobName: string, timeoutMs?: number) => Promise<boolean>, queryJob: (jobName: string, timeoutMs?: number) => Promise<JobQueryResult>, dispose: () => void }} Win32JobControl
 */

/**
 * @param {{
 *   platform?: NodeJS.Platform;
 *   env?: NodeJS.ProcessEnv;
 *   exePath?: string;
 *   spawnImpl?: typeof spawn;
 *   requestTimeoutMs?: number;
 *   cooldownMs?: number;
 *   clientFactory?: () => Promise<JobBrokerClient>;
 * }} [options]
 * @returns {Win32JobControl}
 */
export function createJobControl(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cooldownMs = options.cooldownMs ?? 1000;
  const timeoutMs = options.requestTimeoutMs ?? 2000;
  /** @type {JobBrokerClient | undefined} */
  let client;
  /** @type {Promise<JobBrokerClient> | undefined} */
  let starting;
  let cooldownUntil = 0;
  let disposed = false;

  function dropClient() {
    cooldownUntil = Date.now() + cooldownMs;
    if (client) {
      const old = client;
      client = undefined;
      old.dispose();
    }
  }

  async function getClient() {
    if (disposed || platform !== "win32" || jobObjectsDisabled(env)) {
      throw new Error("job control is disabled");
    }
    if (client && !client.disposed && !client.closed) return client;
    if (starting) return starting;
    if (Date.now() < cooldownUntil) throw new Error("job control is cooling down after a failure");
    const promise = options.clientFactory
      ? options.clientFactory()
      : JobBrokerClient.start({
          env,
          exePath: options.exePath,
          spawnImpl: options.spawnImpl,
          requestTimeoutMs: timeoutMs,
          keepAlive: false,
        });
    starting = promise;
    try {
      const created = await promise;
      if (disposed) {
        created.dispose();
        throw new Error("job control was disposed");
      }
      client = created;
      created.onClose(() => {
        if (client === created) {
          client = undefined;
          cooldownUntil = Date.now() + cooldownMs;
        }
      });
      return created;
    } catch (error) {
      cooldownUntil = Date.now() + cooldownMs;
      throw error;
    } finally {
      starting = undefined;
    }
  }

  return {
    async terminateJob(jobName, callTimeoutMs) {
      if (!isJobName(jobName)) return false;
      try {
        const c = await getClient();
        const result = await c.call("terminate", { name: jobName, exitCode: 1 }, callTimeoutMs ?? timeoutMs);
        return result.ok === true;
      } catch {
        dropClient();
        return false;
      }
    },
    async queryJob(jobName, callTimeoutMs) {
      if (!isJobName(jobName)) return { ok: false };
      try {
        const c = await getClient();
        const result = await c.call("query", { name: jobName }, callTimeoutMs ?? timeoutMs);
        if (result.ok !== true || typeof result.activeProcesses !== "number") return { ok: false };
        const pids = Array.isArray(result.pids)
          ? result.pids.filter((/** @type {unknown} */ pid) => typeof pid === "number" && Number.isInteger(pid) && pid > 0)
          : [];
        return {
          ok: true,
          exists: result.exists !== false,
          activeProcesses: Math.max(0, Math.trunc(result.activeProcesses)),
          pids,
          ...(typeof result.totalProcesses === "number" ? { totalProcesses: Math.max(0, Math.trunc(result.totalProcesses)) } : {}),
        };
      } catch {
        dropClient();
        return { ok: false };
      }
    },
    dispose() {
      disposed = true;
      if (client) {
        client.dispose();
        client = undefined;
      }
      starting = undefined;
    },
  };
}
