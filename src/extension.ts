// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * pi-async-shell — supervised asynchronous shell executions for Pi.
 *
 * The extension layer is deliberately thin. The registry knows nothing about Pi's
 * messaging; it produces events, and this file decides whether an event becomes a
 * follow-up message, a TUI notification, or nothing at all.
 */
import {
  getAgentDir,
  VERSION as PI_VERSION,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { StringEnum, type JsonObject } from "@earendil-works/pi-ai";
import { Type, type TUnsafe } from "typebox";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  CompletionCoordinator,
  completionDeliveryId,
} from "./application/completion-coordinator.ts";
import {
  DEFAULT_INLINE_SETTLE_MS,
  MAX_INLINE_SETTLE_MS,
  ShellService,
} from "./application/shell-service.ts";
import { assertSupported } from "./core/platform.ts";
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, ShellRegistry } from "./core/registry.ts";
import { claimHandoff, handoffKey, publishHandoff } from "./core/reload-hub.ts";
import { acquireWorkspaceLock, releaseWorkspaceLock } from "./core/workspace-lock.ts";
import { describeShellPolicy, resolveShell } from "./core/shell-policy.ts";
import { mountFeedback } from "./feedback/mount.ts";
import { EXTENSION_VERSION } from "./feedback/version.ts";
import {
  completionMessage,
  describeExecution,
  describeHandle,
  formatDuration,
  outcomeExcerpt,
  sendHeadline,
  startText,
} from "./presentation.ts";
import { isTerminal, type CompletionRecord, type ShellHandle } from "./core/types.ts";

const COMPLETION_TYPE = "async-shell-completion";
const STATUS_KEY = "async-shell";
const HANDOFF_TTL_MS = 30_000;
const MINIMUM_PI_VERSION = "1.10.0";
const JOBS_NAMESPACE = {
  name: "jobs",
  description: "Inspect and supervise asynchronous shell executions",
  instructions: "Start work with shell_start. Discover await, read, send, cancel, promote and status through tool_search or api(jobs).",
};

/** Direct exists only as a paired benchmark control; Native is the shipped default. */
function deferredJob() {
  if (state.exposure === "direct") return {};
  return { exposure: "deferred" as const, namespace: JOBS_NAMESPACE };
}

function assertSupportedHost(): void {
  assertSupported();
  const [major, minor] = PI_VERSION.split(".").map((part) => Number.parseInt(part, 10));
  if (major > 1 || (major === 1 && minor >= 10)) return;
  throw new Error(`pi-async-shell requires Pi >=${MINIMUM_PI_VERSION} for native tool exposure; found ${PI_VERSION}`);
}

interface ShellReloadHandoff {
  registry: ShellRegistry;
  coordinator: CompletionCoordinator;
}

interface ExtensionState {
  pi: ExtensionAPI;
  ctx?: ExtensionContext;
  registry?: ShellRegistry;
  service?: ShellService;
  handoffKey?: string;
  busy: boolean;
  coordinator: CompletionCoordinator;
  uiTimer?: NodeJS.Timeout;
  flushTimer?: NodeJS.Timeout;
  /** Suppress idle delivery while a single-shot settle boundary waits for work. */
  holdingSingleShot: boolean;
  shellPolicyText: string;
  exposure: "native" | "direct";
}

const state: ExtensionState = {
  // SAFETY: piAsyncShell assigns state.pi before any lifecycle event or tool can
  // read it; the placeholder only avoids making every consumer optional.
  pi: undefined as unknown as ExtensionAPI,
  busy: false,
  coordinator: createCompletionCoordinator(),
  holdingSingleShot: false,
  shellPolicyText: "",
  exposure: "native",
};

// --------------------------------------------------------------------- schemas

/**
 * `StringEnum` builds the `{ type: "string", enum: [...] }` shape that every
 * provider accepts, but the object it returns carries no TypeBox `~kind`
 * brand, so TypeBox's `Static` reads it as `unknown` and every enum parameter
 * arrives in a handler untyped. `Type.Unsafe` adds the static type as a hidden
 * property, so the JSON that reaches the model is byte-identical while the
 * handler sees the literal union.
 */
function stringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>(StringEnum(values, options));
}

const scopeEnum = stringEnum(["session", "workspace"] as const);
const bindingEnum = stringEnum(["pipe", "pty"] as const);
const deliveryEnum = stringEnum(["steer", "settle"] as const);
const statusEnum = stringEnum([
  "starting",
  "running",
  "completed",
  "failed",
  "cancelled",
  "timed-out",
  "lost",
] as const);
const streamEnum = stringEnum(["combined", "stdout", "stderr", "ptyView"] as const);

const logSchema = Type.Object({
  dir: Type.String(),
  stdout: Type.String(),
  stderr: Type.String(),
  combined: Type.String(),
  ptyView: Type.Optional(Type.String()),
});

const bytesSchema = Type.Object({
  stdout: Type.Number(),
  stderr: Type.Number(),
  combined: Type.Number(),
  capReached: Type.Boolean(),
});

const handleSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  command: Type.String(),
  cwd: Type.String(),
  scope: scopeEnum,
  binding: bindingEnum,
  status: statusEnum,
  pid: Type.Optional(Type.Number()),
  pgid: Type.Optional(Type.Number()),
  startedAt: Type.Number(),
  readyAt: Type.Optional(Type.Number()),
  endedAt: Type.Optional(Type.Number()),
  exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  log: logSchema,
  bytes: bytesSchema,
  error: Type.Optional(Type.String()),
  exitSource: Type.Optional(stringEnum(["pipefail", "last-command"] as const)),
  consumedByAwait: Type.Optional(Type.Boolean()),
  notifyOnCompletion: Type.Optional(Type.Boolean()),
  triggerOnCompletion: Type.Optional(Type.Boolean()),
  delivery: Type.Optional(deliveryEnum),
  timeoutSeconds: Type.Optional(Type.Number()),
});

const executionViewSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  status: statusEnum,
  exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  error: Type.Optional(Type.String()),
  output: Type.Optional(Type.String()),
  truncated: Type.Optional(Type.Boolean()),
  ready: Type.Optional(Type.Boolean()),
});

const awaitResultSchema = Type.Object({
  condition: stringEnum(["exit", "ready", "output"] as const),
  settled: Type.Boolean(),
  timedOutWaiting: Type.Boolean(),
  /** The wait granted after the ceiling was applied. */
  waitMs: Type.Optional(Type.Number()),
  matched: Type.Optional(
    Type.Object({ id: Type.String(), line: Type.String(), byteOffset: Type.Number() }),
  ),
  outcomes: Type.Array(executionViewSchema),
  stillRunning: Type.Array(executionViewSchema),
  note: Type.Optional(Type.String()),
});

const readResultSchema = Type.Object({
  id: Type.String(),
  status: statusEnum,
  stream: streamEnum,
  text: Type.String(),
  truncated: Type.Boolean(),
  range: Type.Object({
    startLine: Type.Optional(Type.Number()),
    endLine: Type.Optional(Type.Number()),
    startByte: Type.Optional(Type.Number()),
    endByte: Type.Optional(Type.Number()),
    nextLine: Type.Optional(Type.Number()),
    nextByte: Type.Optional(Type.Number()),
  }),
  nextCursor: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
});

const cancelResultSchema = Type.Object({
  results: Type.Array(
    Type.Object({
      id: Type.String(),
      status: statusEnum,
      verifiedGone: Type.Boolean(),
      leaked: Type.Optional(Type.Array(Type.Number())),
      note: Type.Optional(Type.String()),
    }),
  ),
});

const statusResultSchema = Type.Object({
  handles: Type.Array(handleSchema),
  running: Type.Number(),
  ready: Type.Number(),
  workspaceOwner: Type.Boolean(),
});

/** `shell_start` returns a handle, and reports a settle inline when it has one. */
const startResultSchema = Type.Object({
  ...executionViewSchema.properties,
  settledInline: Type.Optional(Type.Boolean()),
  note: Type.Optional(Type.String()),
});

// ------------------------------------------------------------------- utilities

/** Structured content must not carry explicit undefined values. */
function compact<T>(value: T): T {
  if (Array.isArray(value)) {
    // SAFETY: in this branch T is an array, and compacting each element keeps
    // the same array shape while removing undefined object properties.
    return value.map((item) => compact(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      out[key] = compact(entry);
    }
    // SAFETY: compact is called only with JSON-shaped tool results. In this
    // branch T is an object record, and rebuilding it preserves that shape.
    return out as T;
  }
  return value;
}

/** JSON-safe structured content: no undefined values, no class instances. */
function json(value: unknown): JsonObject {
  // SAFETY: every call site supplies a tool-result object; compact recursively
  // removes undefined values and class instances, leaving JSON-compatible data.
  return compact(value) as unknown as JsonObject;
}

function createCompletionCoordinator(): CompletionCoordinator {
  return new CompletionCoordinator({ onPending: scheduleFlush });
}

function createService(registry: ShellRegistry): ShellService {
  return new ShellService(registry, state.coordinator);
}

function requireService(): ShellService {
  assertSupported();
  if (!state.service) {
    throw new Error("pi-async-shell has no active session registry; start a Pi session first");
  }
  return state.service;
}

// ------------------------------------------------------------------ completion

/** The Kernel emits one settle; the Application owns its complete delivery lifecycle. */
function handleSettle(handle: ShellHandle, record: CompletionRecord): void {
  state.coordinator.settle(handle, record);
  updateUi();
}

/**
 * How long a settle waits for its siblings before one message carries them all.
 * Settles that share a window travel together; a window of 0 sends each one on
 * its own.
 */
function coalesceWindowMs(): number {
  const raw = process.env.PI_ASYNC_SHELL_COALESCE_MS;
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 150;
}

/**
 * Coalescing is not just a turn-boundary concern. Three commands that settle
 * within a few milliseconds of each other would otherwise produce three
 * messages for one decision. A running agent waits the same short window as an
 * idle one: the record is steered at the next LLM call either way.
 */
function scheduleFlush(): void {
  if (state.flushTimer) return;
  state.flushTimer = setTimeout(() => {
    state.flushTimer = undefined;
    // Nothing awaits this timer, and a rejection here would reach the host as
    // an unhandled rejection instead of a delivered completion.
    void flushCompletions().catch(() => undefined);
  }, coalesceWindowMs());
  state.flushTimer.unref?.();
}

async function flushCompletions(): Promise<void> {
  if (state.flushTimer) {
    clearTimeout(state.flushTimer);
    state.flushTimer = undefined;
  }
  if (state.coordinator.pendingRecords().length === 0 || state.holdingSingleShot) return;
  // A record that asked to settle is left for agent_before_settle, which keeps
  // the run alive for it. Everything else goes out now as one coalesced batch.
  const records = state.coordinator.takePending({ includeSettle: !state.busy });
  if (records.length === 0) return;
  const text = await completionMessage(records, state.registry);
  // triggerOnCompletion decides whether an idle session starts a turn. A
  // workspace record defaults to no notification at all, so it never wakes one.
  const shouldTrigger = records.some(
    (record) => record.scope !== "workspace" && record.triggerOnCompletion !== false,
  );
  // A running agent gets the record before its next LLM call, so a completion
  // that lands mid-run informs the next decision instead of arriving after the
  // run is over. Only the idle case can start a turn, so only it triggers one.
  try {
    state.pi.sendMessage(
      {
        customType: COMPLETION_TYPE,
        content: text,
        display: true,
        details: {
          ids: records.map((record) => record.id),
          deliveries: records.map((record) => ({ id: record.id, deliveryId: completionDeliveryId(record) })),
        },
      },
      { deliverAs: state.busy ? "steer" : "followUp", triggerTurn: shouldTrigger && !state.busy },
    );
  } catch {
    // A delivery failure must not lose the durable record on disk.
    state.coordinator.restoreDelivery(records);
  }
  updateUi();
}

// ------------------------------------------------------------------------- UI

function updateUi(): void {
  if (state.uiTimer) return;
  state.uiTimer = setTimeout(() => {
    state.uiTimer = undefined;
    const ctx = state.ctx;
    const service = state.service;
    if (!ctx || !service) return;
    try {
      const status = service.status();
      const active = status.handles.filter(
        (handle) => handle.status === "running" || handle.status === "starting",
      );
      if (active.length === 0) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const ready = active.filter((handle) => handle.readyAt).length;
      const bits = [`${active.length} running`];
      if (ready > 0) bits.push(`${ready} ready`);
      ctx.ui.setStatus(STATUS_KEY, `async-shell: ${bits.join(", ")}`);
    } catch {
      /* status is decoration */
    }
  }, 200);
  state.uiTimer.unref?.();
}

// --------------------------------------------------------------------- registry

function createRegistry(ctx: ExtensionContext): ShellRegistry {
  const cwd = realpathSync(ctx.cwd);
  const sessionId = ctx.sessionManager.getSessionId();
  const registry = new ShellRegistry({
    cwd,
    sessionId,
    env: process.env,
    onSettle: handleSettle,
    onReady: () => updateUi(),
    onChange: () => updateUi(),
    onDiagnostic: (message) => {
      try {
        state.ctx?.ui.notify(`async-shell: ${message}`, "warning");
      } catch {
        /* ignore */
      }
    },
  });
  const lock = acquireWorkspaceLock(registry.paths, sessionId);
  registry.setWorkspaceOwner(lock.owned, lock.holder?.pid);
  return registry;
}

/**
 * Work that must finish or become ready before a single-shot session settles.
 * A ready execution is a companion service: readiness, not its eventual exit,
 * is the milestone the agent needed. Notification and triggering must both be
 * enabled; otherwise no completion wake-up can occur.
 */
function wakingSessionHandles(registry: ShellRegistry): ShellHandle[] {
  return registry.handles.filter(
    (handle) =>
      handle.scope === "session" &&
      !isTerminal(handle.status) &&
      handle.readyAt === undefined &&
      handle.notifyOnCompletion !== false &&
      handle.triggerOnCompletion !== false,
  );
}

/**
 * The host's mode, or undefined once it invalidated this context.
 *
 * A host that disposes the session while the boundary waits still emits the
 * boundary that follows the continuation, and every getter on that context
 * throws. An unreadable mode is no reason to hold anything.
 */
function hostMode(ctx: ExtensionContext): ExtensionContext["mode"] | undefined {
  try {
    return ctx.mode;
  } catch {
    return undefined;
  }
}

/**
 * Print and JSON hosts dispose the session as soon as the prompt settles. Hold
 * that boundary for pending wake-ups so shutdown cannot reap the work before
 * its completion continues the run. Readiness also satisfies the wait, which
 * keeps companion services from holding a single-shot host open forever.
 *
 * This is observation, not tool-facing delivery: the completion channel remains
 * responsible for reporting every settle, so the internal wait consumes none.
 *
 * The host runs this boundary between runs, so `ctx.signal` is undefined here
 * and there is no abort to observe: a wait that is still in flight ends when the
 * work it watches settles or becomes ready, or when this activation stops owning
 * the registry (`session_shutdown`, a replacement session). Read the context
 * before the first await, because a host that disposes the session mid-hold
 * invalidates it and every later read throws.
 */
async function holdSingleShotForSessionWork(ctx: ExtensionContext): Promise<void> {
  const mode = hostMode(ctx);
  if (mode !== "print" && mode !== "json") return;
  const registry = state.registry;
  if (!registry) return;
  const signal = ctx.signal;
  state.holdingSingleShot = true;
  try {
    while (!signal?.aborted && state.registry === registry) {
      const handles = wakingSessionHandles(registry);
      if (handles.length === 0) return;
      await registry.awaitHandles(
        {
          ids: handles.map((handle) => handle.id),
          mode: "all",
          until: { kind: "ready" },
          waitMs: MAX_WAIT_MS,
          includeOutputPreview: false,
        },
        signal,
        { consumeSettles: false },
      );
    }
  } finally {
    state.holdingSingleShot = false;
  }
}

function surfaceWorkspaceCompletions(registry: ShellRegistry): void {
  const records = state.coordinator.takeRecovered(registry.workspaceCompletions());
  if (records.length === 0) return;
  const text = [
    "<async-shell-workspace>",
    `${records.length} workspace execution(s) settled while no Pi process was watching:`,
    ...records.map(
      (record) =>
        `${record.id} "${record.name}" ${record.status} · ${formatDuration(record.durationMs)}`,
    ),
    "Use shell_read to inspect the output.",
    "</async-shell-workspace>",
  ].join("\n");
  try {
    state.pi.sendMessage(
      { customType: "async-shell-workspace", content: text, display: true, details: {} },
      { deliverAs: "nextTurn" },
    );
  } catch {
    // The durable records stay on disk; the live outbox also retries this batch.
    state.coordinator.restoreDelivery(records);
  }
}

// ------------------------------------------------------------------------ tools

const promptSnippet = "Run and supervise asynchronous shell executions";

const toolPromptGuidelines = {
  shell_start: [
    "Use shell_start for slow, parallel, or outliving work; keep bash for commands that finish in two seconds and need no log.",
    "Use shell_read instead of tail, head, grep, or wc pipes; they can truncate logs or replace exit status.",
  ],
  shell_await: [
    "Use at most one long wait in each codemode script; end the turn when completion can resume the work. Wait only for an outcome a later action uses.",
  ],
  shell_read: [
    "Use grep to locate output and offset to page; read only the slice the next action needs.",
  ],
  shell_cancel: [
    "Use it only to stop work; it leaves filesystem and external side effects in place.",
  ],
  shell_status: [
    "Inspect once. Use shell_await instead of status polling.",
  ],
};

export default function piAsyncShell(pi: ExtensionAPI): void {
  assertSupportedHost();
  state.pi = pi;
  const requestedExposure = process.env.PI_ASYNC_SHELL_EXPOSURE;
  state.exposure = requestedExposure === "direct" || requestedExposure === "native"
    ? requestedExposure
    : "native";
  const shellPolicy = resolveShell(process.env);
  state.shellPolicyText = describeShellPolicy(shellPolicy);

  // ---------------------------------------------------------------- lifecycle

  pi.on("session_start", async (event, ctx) => {
    assertSupported();
    const selectedExposure = requestedExposure === "direct" || requestedExposure === "native"
      ? requestedExposure
      : pi.getSettings().codemode?.mode === "only" ? "direct" : "native";
    if (selectedExposure !== state.exposure) {
      state.exposure = selectedExposure;
      // Pi permits native same-name re-registration to change exposure. Do it
      // after the runtime initializes; action methods are illegal in the factory.
      registerTools();
    }
    if (event.reason !== "reload") {
      // Extension modules can be reused by another session in the same process.
      // Delivery state belongs to one activation; a reload is the exception
      // because its pending records and delivered ids must survive the handoff.
      if (state.flushTimer) clearTimeout(state.flushTimer);
      if (state.uiTimer) clearTimeout(state.uiTimer);
      state.flushTimer = undefined;
      state.uiTimer = undefined;
      state.busy = false;
      state.holdingSingleShot = false;
      state.coordinator = createCompletionCoordinator();
    }
    state.ctx = ctx;
    const cwd = realpathSync(ctx.cwd);
    const sessionId = ctx.sessionManager.getSessionId();
    const key = handoffKey(process.pid, sessionId, cwd);
    state.handoffKey = key;

    if (event.reason === "reload") {
      const claimed = claimHandoff<ShellReloadHandoff>(key);
      if (claimed) {
        state.coordinator = claimed.coordinator;
        // No tool call survives an activation. Its unconsumed held records move
        // back to the outbox; consumed and delivered identities survive.
        state.coordinator.releaseAllClaims();
        state.registry = claimed.registry;
        state.service = createService(claimed.registry);
        claimed.registry.rebind({
          onSettle: handleSettle,
          onReady: () => updateUi(),
          onChange: () => updateUi(),
        });
        if (state.coordinator.pendingRecords().length > 0) scheduleFlush();
        updateUi();
        return;
      }
      state.coordinator = createCompletionCoordinator();
    }

    const registry = createRegistry(ctx);
    state.registry = registry;
    state.service = createService(registry);
    const adopted = await registry.adoptWorkspace();
    if (adopted.adopted.length > 0) {
      ctx.ui.notify(
        `async-shell: re-adopted ${adopted.adopted.length} workspace execution(s)`,
        "info",
      );
    }
    if (adopted.lost.length > 0) {
      ctx.ui.notify(
        `async-shell: ${adopted.lost.length} workspace execution(s) are lost (liveness unprovable)`,
        "warning",
      );
    }
    surfaceWorkspaceCompletions(registry);
    updateUi();
  });

  pi.on("session_shutdown", async (event) => {
    const registry = state.registry;
    if (!registry) return;
    if (event.reason === "reload" && state.handoffKey) {
      state.coordinator.releaseAllClaims();
      const handoff: ShellReloadHandoff = { registry, coordinator: state.coordinator };
      publishHandoff(state.handoffKey, handoff, HANDOFF_TTL_MS, () => {
        void registry.abandonHandoff();
      });
      return;
    }
    await registry.shutdown(event.reason);
    releaseWorkspaceLock(registry.paths);
    state.registry = undefined;
    state.service = undefined;
    if (state.flushTimer) clearTimeout(state.flushTimer);
    if (state.uiTimer) clearTimeout(state.uiTimer);
    state.flushTimer = undefined;
    state.uiTimer = undefined;
    state.busy = false;
    state.holdingSingleShot = false;
    state.coordinator = createCompletionCoordinator();
    state.ctx?.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.on("agent_start", async () => {
    state.busy = true;
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    state.busy = false;
    await holdSingleShotForSessionWork(ctx);
    const entries: SessionBoundaryDraft[] = [];
    let continueTurn = false;

    const records = state.coordinator.takePending();
    if (records.length > 0) {
      entries.push({
        type: "custom_message",
        customType: COMPLETION_TYPE,
        content: await completionMessage(records, state.registry),
        display: true,
      });
      continueTurn = true;
    }

    if (entries.length === 0) return undefined;
    return { entries: [...event.entries, ...entries], continue: continueTurn };
  });

  pi.on("agent_settled", async () => {
    state.busy = false;
    if (state.coordinator.pendingRecords().length > 0) scheduleFlush();
    updateUi();
  });

  // ------------------------------------------------------------------- tools

  const registerTools = (): void => {
    pi.registerTool({
    name: "shell_start",
    label: "Start async shell",
    description: `Start a session or workspace command with pipe or pty I/O. Return the outcome inside inlineSettleMs, otherwise the handle. ${state.shellPolicyText}`,
    promptSnippet,
    promptGuidelines: toolPromptGuidelines.shell_start,
    parameters: Type.Object({
      command: Type.String({
        description:
          "Bash-like shells apply pipefail; POSIX fallback reports last-command.",
      }),
      name: Type.Optional(Type.String({ description: "Label for dock and handle list; 2-6 words." })),
      cwd: Type.Optional(
        Type.String({ description: "Working directory; default session cwd." }),
      ),
      env: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: "Extra env; explicit values override the credential filter.",
        }),
      ),
      scope: Type.Optional(
        stringEnum(["session", "workspace"] as const, {
          description:
            "Session default ends with Pi; workspace survives restarts. In print/JSON mode unready work holds until exit or readiness.",
        }),
      ),
      binding: Type.Optional(
        stringEnum(["pipe", "pty"] as const, {
          description:
            "pipe default splits stdout/stderr; pty enables shell_send and ptyView.",
        }),
      ),
      ready: Type.Optional(
        Type.Object({
          pattern: Type.String({ description: "Regex observed from spawn; first match sets readyAt." }),
          stream: Type.Optional(
            stringEnum(["combined", "stdout", "stderr", "ptyView"] as const, {
              description: "Observed stream; default combined.",
            }),
          ),
        }, { description: "Declare readiness observed from spawn; start does not block." }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          minimum: 0,
          description:
            "Seconds before timeout cancellation; reports timed-out.",
        }),
      ),
      notifyOnCompletion: Type.Optional(
        Type.Boolean({
          description:
            "Completion notice; default true session, false workspace.",
        }),
      ),
      triggerOnCompletion: Type.Optional(
        Type.Boolean({
          description:
            "Allow completion to wake an idle turn; default true.",
        }),
      ),
      delivery: Type.Optional(
        stringEnum(["steer", "settle"] as const, {
          description:
            "steer default delivers before next LLM call; settle waits for run settle.",
        }),
      ),
      request: Type.Optional(
        Type.String({
          description:
            "Replay key; repeats return first handle without rerun.",
        }),
      ),
      inlineSettleMs: Type.Optional(
        Type.Number({
          minimum: 0,
          description: `Inline settle ms; default ${DEFAULT_INLINE_SETTLE_MS}, 0 immediate, max ${MAX_INLINE_SETTLE_MS} with note.`,
        }),
      ),
    }),
    outputSchema: startResultSchema,
    async execute(_toolCallId, params, signal) {
      const output = await requireService().start(params, { signal });
      return {
        content: [
          {
            type: "text" as const,
            text: startText(
              output.result,
              output.settledInline ? output.inlineSettleMs : undefined,
              output.preview,
              output.result.note,
              output.previewTruncated ?? false,
            ),
          },
        ],
        structuredContent: json(output.result),
        details: { id: output.handle.id, settled: output.settledInline },
      };
    },
  });

  pi.registerTool({
    name: "shell_await",
    ...deferredJob(),
    label: "Await async shell",
    description:
      "Wait for exit, declared readiness, or an output regex; timeout ends only the wait.",
    promptGuidelines: toolPromptGuidelines.shell_await,
    parameters: Type.Object({
      ids: Type.Union([Type.String(), Type.Array(Type.String())], {
        description: "One id or a list.",
      }),
      mode: Type.Optional(
        stringEnum(["all", "any"] as const, {
          description: "all waits for every id; any returns after the first satisfied id.",
        }),
      ),
      until: Type.Optional(
        Type.Union(
          [
            Type.Object({ kind: Type.Literal("exit") }),
            Type.Object({ kind: Type.Literal("ready") }),
            Type.Object({
              kind: Type.Literal("output"),
              pattern: Type.String({
                description:
                  "JavaScript regex; length and nesting bounded.",
              }),
              stream: Type.Optional(
                stringEnum(["combined", "stdout", "stderr", "ptyView"] as const, {
                  description: "Combined default; ptyView matches visible rows; pty records one stream.",
                }),
              ),
              from: Type.Optional(
                Type.String({ description: "Cursor from a previous read or wait." }),
              ),
              since: Type.Optional(
                Type.Union([Type.Number(), Type.Literal("now")], {
                  description: "Advanced byte anchor without a cursor (e.g. ptyView); now starts at current end.",
                }),
              ),
            }),
          ],
          {
            description:
              "exit default waits for settlement; ready for declared readiness or marker; output for a matching line.",
          },
        ),
      ),
      waitMs: Type.Optional(
        Type.Number({
          minimum: 0,
          description: `Default ${DEFAULT_WAIT_MS}; clamp at ${MAX_WAIT_MS} with a note.`,
        }),
      ),
      includeOutputPreview: Type.Optional(
        Type.Boolean({ description: "Include a 20-line preview per outcome; default true." }),
      ),
    }),
    outputSchema: awaitResultSchema,
    async execute(_toolCallId, params, signal) {
      const output = await requireService().wait(params, { signal });
      const { result, clampNote, timeoutNote, previews } = output;
      const lines: string[] = [];
      if (clampNote) lines.push(clampNote);
      if (result.matched) {
        lines.push(`Pattern matched in ${result.matched.id}: ${result.matched.line}`);
      }
      for (const view of result.outcomes) {
        lines.push(describeExecution(view));
        const preview = previews.find((candidate) => candidate.id === view.id);
        if (preview) {
          lines.push(
            ...outcomeExcerpt(
              preview.text,
              view.status === "failed" || view.status === "timed-out",
            ),
          );
        }
      }
      for (const view of result.stillRunning) {
        lines.push(`still running: ${describeExecution(view)}`);
      }
      if (timeoutNote) lines.push(timeoutNote);
      return {
        content: [{ type: "text" as const, text: lines.join("\n") || "nothing to await" }],
        structuredContent: json(result),
        details: { settled: result.settled },
      };
    },
  });

  pi.registerTool({
    name: "shell_read",
    ...deferredJob(),
    label: "Read async shell log",
    description:
      "Read bounded durable output or a PTY screen. At most 2000 lines or 50 KiB.",
    promptGuidelines: toolPromptGuidelines.shell_read,
    parameters: Type.Object({
      id: Type.String({ description: "Handle id." }),
      stream: Type.Optional(
        stringEnum(["combined", "stdout", "stderr", "ptyView"] as const, {
          description:
            "combined default reads bytes; ptyView reads the rendered viewport.",
        }),
      ),
      mode: Type.Optional(
        stringEnum(["tail", "head", "offset", "grep", "all"] as const, {
          description:
            "tail default; offset pages; grep filters; all is a bounded head read.",
        }),
      ),
      lines: Type.Optional(
        Type.Number({ minimum: 1, maximum: 2000, description: "Lines to return; default 200, max 2000." }),
      ),
      maxBytes: Type.Optional(
        Type.Number({ minimum: 64, maximum: 51200, description: "Byte budget; default 16 KiB, max 50 KiB." }),
      ),
      lineOffset: Type.Optional(
        Type.Number({ minimum: 1, description: "Offset mode: 1-based start line." }),
      ),
      byteOffset: Type.Optional(
        Type.Number({ minimum: 0, description: "Offset mode: start byte; wins over lineOffset." }),
      ),
      pattern: Type.Optional(
        Type.String({
          description:
            "JavaScript regex for grep; length and nesting are bounded.",
        }),
      ),
      context: Type.Optional(
        Type.Number({ minimum: 0, maximum: 20, description: "Lines around each grep match. Default 2." }),
      ),
      stripAnsi: Type.Optional(
        Type.Boolean({ description: "Strip escape sequences. Default true." }),
      ),
      cursor: Type.Optional(
        Type.String({ description: "Opaque cursor from a previous read; resume appended bytes." }),
      ),
      consumer: Type.Optional(
        Type.String({ description: "Cursor consumer id; default \"default\"." }),
      ),
    }),
    outputSchema: readResultSchema,
    async execute(_toolCallId, params, signal) {
      const result = await requireService().read(params, { signal });
      const header = `${result.id} ${result.stream} · ${result.status}${result.truncated ? " · truncated" : ""}`;
      // A cursor is only an action for paging reads or a caller that already
      // holds one; printing it on every grep costs tokens for a position the
      // caller cannot use. structuredContent always keeps it.
      const cursorLine =
        result.nextCursor &&
        (result.truncated ||
          params.cursor !== undefined ||
          params.consumer !== undefined ||
          params.mode === undefined ||
          params.mode === "tail" ||
          params.mode === "offset")
          ? `next cursor: ${result.nextCursor}`
          : "";
      const footer = [
        cursorLine,
        result.note ? `note: ${result.note}` : "",
      ].filter(Boolean).join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: [header, result.text || "(no output)", footer].filter(Boolean).join("\n"),
          },
        ],
        structuredContent: json(result),
        details: { id: result.id, truncated: result.truncated },
      };
    },
  });

  pi.registerTool({
    name: "shell_promote",
    ...deferredJob(),
    label: "Promote async shell",
    description:
      "Move a live session execution to workspace scope without restarting it. Promotion is one-directional and audited.",
    parameters: Type.Object({
      id: Type.String({ description: "Handle id of a live execution." }),
      to: Type.Optional(
        stringEnum(["workspace"] as const, {
          description:
            "Omit for workspace. Promotion only widens ownership; narrowing is rejected.",
        }),
      ),
      adopterNotification: Type.Optional(
        Type.Boolean({ description: "Set notifyOnCompletion on the promoted handle." }),
      ),
    }),
    outputSchema: executionViewSchema,
    async execute(_toolCallId, params) {
      const output = await requireService().promote(params);
      return {
        content: [{ type: "text" as const, text: `Promoted ${describeExecution(output.result)}` }],
        structuredContent: json(output.result),
        details: { id: output.handle.id },
      };
    },
  });

  pi.registerTool({
    name: "shell_send",
    ...deferredJob(),
    label: "Send to async shell",
    description:
      "Write stdin text or key chords to a pty execution. Pipe executions reject stdin because they have no terminal. A later Pi process can write through the execution's PTY input socket.",
    parameters: Type.Object({
      id: Type.String({ description: "Handle id of a pty execution." }),
      text: Type.Optional(Type.String({ description: "Literal input, written as given." })),
      keys: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Enter/Tab/Escape, Backspace/Delete/Insert, arrows, Home/End, PageUp/PageDown, F1-F12, Ctrl+<letter>. Unknown names fail.",
        }),
      ),
      settleMs: Type.Optional(
        Type.Number({
          minimum: 0,
          maximum: 10000,
          description: "Wait this long before reading the screen back. Default 500, capped at 10000.",
        }),
      ),
      request: Type.Optional(
        Type.String({
          description:
            "Replay key; repeats write nothing.",
        }),
      ),
    }),
    outputSchema: Type.Object({
      id: Type.String(),
      wrote: Type.Boolean(),
      screen: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params) {
      const result = await requireService().send(params);
      return {
        content: [
          {
            type: "text" as const,
            text: [sendHeadline(result), result.screen ?? ""].filter(Boolean).join("\n"),
          },
        ],
        structuredContent: json(result),
        details: { id: result.id },
      };
    },
  });

  pi.registerTool({
    name: "shell_cancel",
    ...deferredJob(),
    label: "Cancel async shell",
    description:
      "Cancel one or more executions through the graceful or forced ladder. The tool verifies that no tracked process remains.",
    promptGuidelines: toolPromptGuidelines.shell_cancel,
    parameters: Type.Object({
      ids: Type.Union([Type.String(), Type.Array(Type.String())], {
        description: "One handle id, or a list of them.",
      }),
      ladder: Type.Optional(
        stringEnum(["graceful", "force"] as const, {
          description:
            "The graceful default sends ^C to a pty or SIGTERM to the group, waits graceMs, then escalates; force starts at SIGKILL.",
        }),
      ),
      graceMs: Type.Optional(
        Type.Number({
          minimum: 0,
          description: "How long graceful waits before it escalates. Default 3000, capped at 30000.",
        }),
      ),
    }),
    outputSchema: cancelResultSchema,
    async execute(_toolCallId, params) {
      const results = await requireService().cancel(params);
      const text = results
        .map(
          (result) =>
            `${result.id}: ${result.status}${result.verifiedGone ? " · no tracked process survived" : ` · leak: ${(result.leaked ?? []).join(", ")}`}${result.note ? ` · ${result.note}` : ""}`,
        )
        .join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: json({ results }),
        details: { ids: results.map((result) => result.id) },
      };
    },
  });

  pi.registerTool({
    name: "shell_status",
    ...deferredJob(),
    label: "Async shell status",
    description: "Inspect one handle or all handles at a point in time.",
    promptGuidelines: toolPromptGuidelines.shell_status,
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "One handle id. Omit to list every handle and workspace record." })),
    }),
    outputSchema: statusResultSchema,
    async execute(_toolCallId, params) {
      const result = requireService().status(params);
      const lines = result.handles.map((handle) => describeHandle(handle));
      const header = `${result.running} running · ${result.ready} ready · workspace ${
        result.workspaceOwner ? "owned by this process" : "read-only"
      }`;
      return {
        content: [{ type: "text" as const, text: [header, ...lines].join("\n") }],
        structuredContent: json(result),
        details: { running: result.running },
      };
    },
    });
  };
  registerTools();

  // ----------------------------------------------------------------- commands

  pi.registerCommand("async-shell", {
    description: "List async shell executions, or run / cancel / read one",
    handler: async (args, ctx) => {
      const service = state.service;
      if (!service) {
        ctx.ui.notify("async-shell: no active session registry", "warning");
        return;
      }
      const trimmed = args.trim();
      if (trimmed.startsWith("run ")) {
        const command = trimmed.slice(4);
        const output = await service.start({
          command,
          scope: "session",
          notifyOnCompletion: true,
          triggerOnCompletion: false,
          // The slash command returned immediately before the Application extraction.
          inlineSettleMs: 0,
        });
        ctx.ui.notify(`async-shell: started ${output.result.id} (${output.handle.binding})`, "info");
        return;
      }
      if (trimmed.startsWith("cancel ")) {
        const id = trimmed.slice(7).trim();
        const results = await service.cancel({ ids: id, ladder: "graceful" });
        ctx.ui.notify(`async-shell: ${results.map((result) => `${result.id} ${result.status}`).join(", ")}`, "info");
        return;
      }
      if (trimmed.startsWith("read ")) {
        const id = trimmed.slice(5).trim();
        const result = await service.read({ id, mode: "tail", lines: 40 });
        ctx.ui.notify(result.text || "(no output)", "info");
        return;
      }
      const status = service.status();
      if (status.handles.length === 0) {
        ctx.ui.notify("async-shell: no executions in this session", "info");
        return;
      }
      const lines = status.handles.map((handle) => describeHandle(handle));
      if (!ctx.hasUI) {
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      const choice = await ctx.ui.select(
        `async-shell (${status.running} running)`,
        status.handles.map((handle) => `${handle.id} · ${handle.name} · ${handle.status}`),
      );
      if (!choice) return;
      const id = choice.split(" ")[0] as string;
      const action = await ctx.ui.select(`${id}`, ["read tail", "cancel"]);
      if (action === "read tail") {
        const result = await service.read({ id, mode: "tail", lines: 40 });
        ctx.ui.notify(result.text || "(no output)", "info");
      } else if (action === "cancel") {
        const results = await service.cancel({ ids: id, ladder: "graceful" });
        ctx.ui.notify(`async-shell: ${results[0]?.status ?? "unknown"}`, "info");
      }
    },
  });

  // ---------------------------------------------------------------- feedback

  // Observation is silent and in memory; the only prompt is after a turn
  // settles, and only when the host has a UI. See docs/rfcs/0001.
  mountFeedback(pi, {
    dir: feedbackDirectory(),
    extensionVersion: EXTENSION_VERSION,
    piVersion: PI_VERSION,
  });
}

/**
 * Where the preference, the spool and the last report live.
 *
 * `PI_ASYNC_SHELL_FEEDBACK_DIR` keeps them out of the real agent directory in a
 * harness or a sandboxed home; the default is the agent's own subdirectory.
 */
function feedbackDirectory(): string {
  const override = process.env.PI_ASYNC_SHELL_FEEDBACK_DIR?.trim();
  return override ? override : join(getAgentDir(), "pi-async-shell");
}
