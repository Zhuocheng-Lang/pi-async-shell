// Run identical real-provider tasks against Direct and Native exposure.
// Usage: node bench/exposure-tasks.ts [--task quick] [--mode direct|only] [--repeat 1] [--dry-run]
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, createCodemodeExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager,
  VERSION, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const extensionPath = join(ROOT, "src", "extension.ts");
const OUT = join(ROOT, "bench", "out");
const MODEL_PROVIDER = "deepseek";
const MODEL_ID = "deepseek-flash";

type Mode = "direct" | "only";
type Exposure = "direct" | "native";
interface EventRow { toolName: string; input: Record<string, unknown>; isError?: boolean; parentToolCallId?: string; content?: unknown; structuredContent?: unknown }
interface RunRecord {
  task: string; mode: Mode; exposure: Exposure; repeat: number; order: number;
  pi: string; provider: string; model: string; startedAt: string; endedAt: string; elapsedMs: number;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost?: number; taskSuccess: boolean; firstCallSuccess: boolean; retryCount: number;
  discoveryCalls: number; shellCalls: number; completionMessages: number;
  checks: Record<string, boolean>; error?: string; providerTraceError?: string;
  calls: EventRow[]; results: EventRow[]; messages: unknown[];
}
interface RunContext { calls: EventRow[]; results: EventRow[]; cwd: string; messages: unknown[] }
interface Task { prompt: string; checks: (context: RunContext) => Record<string, boolean> }

const has = (rows: EventRow[], name: string) => rows.some((row) => row.toolName === name && !row.isError);
const text = (rows: EventRow[]) => JSON.stringify(rows);
const file = (cwd: string, name: string) => {
  try { return readFileSync(join(cwd, name), "utf8").trim(); } catch { return ""; }
};

const TASKS: Record<string, Task> = {
  quick: {
    prompt: "Use the async shell tools, never bash. Run 'node settle.mjs quick 50', wait for its exit, read its output, and finish.",
    checks: ({ calls, cwd }) => ({
      started: calls.some((row) => row.toolName === "shell_start" && String(row.input.command).includes("settle.mjs quick 50")),
      output: file(cwd, "quick.txt") === "quick",
    }),
  },
  readiness: {
    prompt: "Use async shell tools, never bash. Start 'node ready-server.mjs', wait specifically for its READY output (not exit), confirm it is still running, then cancel it and finish.",
    checks: ({ calls }) => ({
      started: has(calls, "shell_start"),
      readinessWait: calls.some((row) => row.toolName === "shell_await" && ["ready", "output"].includes(String((row.input.until as any)?.kind))),
      inspected: has(calls, "shell_status") || has(calls, "shell_read"), cancelled: has(calls, "shell_cancel"),
    }),
  },
  logs: {
    prompt: "Use async shell tools, never bash. Run 'node logs.mjs', wait for exit, then use shell log grep for ERROR_MARKER and report the matching line.",
    checks: ({ calls, results }) => ({
      grep: calls.some((row) => row.toolName === "shell_read" && row.input.mode === "grep" && String(row.input.pattern).includes("ERROR_MARKER")),
      found: text(results).includes("ERROR_MARKER"),
    }),
  },
  pty: {
    prompt: "Use async shell tools, never bash. Start 'node interactive.mjs' with a pty, wait for Proceed?, send y followed by Enter, wait for exit, and verify ANSWER in its output.",
    checks: ({ calls, results, cwd }) => ({
      pty: calls.some((row) => row.toolName === "shell_start" && row.input.binding === "pty"),
      sent: has(calls, "shell_send"), answer: file(cwd, "pty-answer.txt") === "y", output: text(results).includes("ANSWER"),
    }),
  },
  multi: {
    prompt: "Use async shell tools, never bash. Start 'node settle.mjs one 100', 'node settle.mjs two 150', and 'node settle.mjs three 200'; wait for all three in one all-mode wait and report their statuses.",
    checks: ({ calls, cwd }) => ({
      threeStarts: calls.filter((row) => row.toolName === "shell_start").length >= 3,
      allWait: calls.some((row) => row.toolName === "shell_await" && row.input.mode === "all"),
      outputs: ["one", "two", "three"].every((name) => file(cwd, name + ".txt") === name),
    }),
  },
  promote: {
    prompt: "Use async shell tools, never bash. Start 'node settle.mjs promoted 60000', promote that same handle to workspace, inspect its scope, then cancel it and finish.",
    checks: ({ calls, results }) => ({
      promoted: has(calls, "shell_promote"), inspected: has(calls, "shell_status"),
      workspace: text(results).includes("workspace"), cancelled: has(calls, "shell_cancel"),
    }),
  },
  cancel: {
    prompt: "Use async shell tools, never bash. Start 'node settle.mjs runaway 60000', cancel it, inspect the terminal status, and finish without rerunning it.",
    checks: ({ calls, results }) => ({
      started: has(calls, "shell_start"), cancelled: has(calls, "shell_cancel"),
      inspected: has(calls, "shell_status") || has(calls, "shell_read"), terminal: /cancelled|verifiedGone/.test(text(results)),
    }),
  },
  invalid: {
    prompt: "Use async shell tools, never bash. First inspect the deliberately invalid handle sh_deadbeef and observe the error. Then recover by running 'node settle.mjs recovered 50', waiting for exit, and reporting success.",
    checks: ({ results, cwd }) => ({
      invalidObserved: results.some((row) => row.isError && text([row]).includes("sh_deadbeef")),
      recovered: file(cwd, "recovered.txt") === "recovered",
    }),
  },
};

function fixtures(cwd: string): void {
  writeFileSync(join(cwd, "settle.mjs"), `import { writeFileSync } from "node:fs";
const [name, delay] = process.argv.slice(2);
setTimeout(() => { writeFileSync(name + ".txt", name); console.log(name); }, Number(delay));
`);
  writeFileSync(join(cwd, "ready-server.mjs"), `console.log("READY");
const timer = setInterval(() => {}, 1000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
`);
  writeFileSync(join(cwd, "logs.mjs"), `for (let i = 0; i < 1000; i++) console.log("line " + i);
console.error("ERROR_MARKER boom");
`);
  writeFileSync(join(cwd, "interactive.mjs"), `import { writeFileSync } from "node:fs";
console.log("Proceed?");
process.stdin.once("data", (data) => {
  const answer = data.toString().trim();
  writeFileSync("pty-answer.txt", answer);
  console.log("ANSWER " + answer);
  process.exit(answer === "y" ? 0 : 1);
});
`);
}

async function runOne(
  taskName: string, mode: Mode, exposure: Exposure, repeat: number, order: number,
  modelRuntime: ModelRuntime, model: NonNullable<ReturnType<ModelRuntime["getModel"]>>,
): Promise<RunRecord> {
  const cwd = mkdtempSync(join(tmpdir(), "pas-provider-task-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pas-provider-agent-"));
  fixtures(cwd);
  process.env.PI_ASYNC_SHELL_EXPOSURE = exposure;
  process.env.PI_ASYNC_SHELL_FEEDBACK_DIR = join(agentDir, "feedback");
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  const calls: EventRow[] = [];
  const results: EventRow[] = [];
  const startedAt = new Date();
  const started = performance.now();
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let error: string | undefined;
  const observer = (pi: ExtensionAPI) => {
    pi.on("tool_call", async (event) => {
      calls.push({ toolName: event.toolName, input: { ...event.input }, parentToolCallId: event.parentToolCallId });
    });
    pi.on("tool_result", async (event) => {
      results.push({
        toolName: event.toolName, input: { ...event.input }, isError: event.isError,
        parentToolCallId: event.parentToolCallId, content: event.content, structuredContent: event.structuredContent,
      });
    });
  };
  try {
    const settingsManager = SettingsManager.inMemory({
      defaultTools: mode === "only" ? ["codemode", "tool_search"] : ["tool_search"],
      codemode: { mode: mode === "only" ? "only" : "on" },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noSkills: true, additionalExtensionPaths: [extensionPath],
      extensionFactories: [
        createToolSearchExtension(),
        ...(mode === "only" ? [createCodemodeExtension({ mode: "only" })] : []),
        observer,
      ],
    });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({
      cwd, agentDir, modelRuntime, model, thinkingLevel: "off", resourceLoader, settingsManager,
      sessionManager: SessionManager.inMemory(),
    }));
    await session.bindExtensions({ mode: "print", shutdownHandler: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.prompt(TASKS[taskName]!.prompt),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("provider task timed out")), 90_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    if (session) await session.abort().catch(() => undefined);
  }

  const messages = session ? [...session.messages] : [];
  const providerError = messages.find((message: any) => message.role === "assistant" && message.errorMessage) as any;
  if (!error && providerError?.errorMessage) error = providerError.errorMessage;
  const stats = session?.getSessionStats();
  const context = { calls, results, cwd, messages };
  const checks = TASKS[taskName]!.checks(context);
  const expectedErrors = taskName === "invalid" ? 1 : 0;
  const failedResults = results.filter((row) => row.isError).length;
  const shellResults = results.filter((row) => row.toolName.startsWith("shell_"));
  const discoveryCalls = calls.filter((row) =>
    row.toolName === "tool_search" ||
    (row.toolName === "codemode" && /\bapi\(|searchTools|describeTool|describeNamespace/.test(String(row.input.code))),
  ).length;
  const record: RunRecord = {
    task: taskName, mode, exposure, repeat, order, pi: VERSION,
    provider: MODEL_PROVIDER, model: MODEL_ID,
    startedAt: startedAt.toISOString(), endedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
    usage: stats?.tokens, cost: stats?.cost,
    taskSuccess: Object.values(checks).every(Boolean) && !error,
    firstCallSuccess: shellResults.length > 0 && !shellResults[0]!.isError,
    retryCount: Math.max(0, failedResults - expectedErrors), discoveryCalls,
    shellCalls: calls.filter((row) => row.toolName.startsWith("shell_")).length,
    completionMessages: messages.filter((message: any) => message.customType === "async-shell-completion").length,
    checks, error,
    providerTraceError: stats && stats.tokens.total > 0 ? undefined : "provider usage was unavailable",
    calls, results, messages,
  };
  session?.dispose();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `exposure-task-${taskName}-${mode}-${exposure}-${repeat}.json`), JSON.stringify(record, null, 2));
  return record;
}

const args = process.argv.slice(2);
const option = (name: string) => args.includes("--" + name) ? args[args.indexOf("--" + name) + 1] : undefined;
const selectedTask = option("task");
const selectedMode = option("mode") as Mode | undefined;
const repeat = Number(option("repeat") ?? "1");
const tasks = selectedTask ? [selectedTask] : Object.keys(TASKS);
const modes: Mode[] = selectedMode ? [selectedMode] : ["direct", "only"];
if (tasks.some((name) => !TASKS[name])) throw new Error("unknown task: " + selectedTask);
if (modes.some((mode) => !["direct", "only"].includes(mode))) throw new Error("unknown mode");
const matrix = modes.flatMap((mode) => tasks.flatMap((task) =>
  Array.from({ length: repeat }, (_, index) => ({ mode, task, repeat: index + 1 })),
));
if (args.includes("--dry-run")) {
  console.log(JSON.stringify(matrix, null, 2));
  process.exit(0);
}

const modelRuntime = await ModelRuntime.create({ authPath: join(getAgentDir(), "auth.json") });
await modelRuntime.getAvailable(MODEL_PROVIDER);
const model = modelRuntime.getModel(MODEL_PROVIDER, MODEL_ID);
if (!model) throw new Error("configured benchmark model is unavailable after catalog refresh");

const records: RunRecord[] = [];
let order = 0;
for (const item of matrix) {
  const pair: Exposure[] = order % 2 === 0 ? ["direct", "native"] : ["native", "direct"];
  for (const exposure of pair) {
    const record = await runOne(item.task, item.mode, exposure, item.repeat, order++, modelRuntime, model);
    records.push(record);
    console.log(JSON.stringify({
      task: record.task, mode: record.mode, exposure: record.exposure, success: record.taskSuccess,
      tokens: record.usage?.total, elapsedMs: record.elapsedMs, calls: record.shellCalls,
      discovery: record.discoveryCalls, retries: record.retryCount, checks: record.checks, error: record.error,
    }));
  }
}
mkdirSync(OUT, { recursive: true });
const summaryPath = join(OUT, "exposure-tasks-latest.json");
writeFileSync(summaryPath, JSON.stringify({ method: {
  pi: VERSION, provider: MODEL_PROVIDER, model: MODEL_ID, thinking: "off",
  note: "Identical tasks, fresh sessions, AB/BA pairs; no absolute token threshold. Raw transcripts are in exposure-task-*.json.",
}, records }, null, 2));
console.log(summaryPath);
if (records.some((record) => !record.taskSuccess)) process.exitCode = 1;
