// Paired real-provider workflow trial: legacy flow vs Phase 6 workflow.
// Usage: node bench/workflow-tasks.ts [--task dev|suite|interactive] [--repeat 1]
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime,
  SessionManager, SettingsManager, VERSION, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "bench", "out");
const extensionPath = join(ROOT, "src", "extension.ts");
const PROVIDER = "deepseek";
const MODEL = "deepseek-flash";
type Variant = "legacy" | "workflow";
interface EventRow { toolName: string; input: Record<string, unknown>; isError?: boolean; content?: unknown; structuredContent?: unknown }
interface RunRecord {
  task: string; variant: Variant; repeat: number; order: number; pi: string; provider: string; model: string;
  elapsedMs: number; taskSuccess: boolean; calls: number; retries: number;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  checks: Record<string, boolean>; error?: string; events: EventRow[]; results: EventRow[];
}
interface TaskSpec {
  legacy: string;
  workflow: string;
  checks: (events: EventRow[], results: EventRow[], cwd: string, variant: Variant) => Record<string, boolean>;
}
const hasTool = (events: EventRow[], name: string) => events.some((event) => event.toolName === name && !event.isError);
const fileText = (cwd: string, name: string) => {
  try { return readFileSync(join(cwd, name), "utf8").trim(); } catch { return ""; }
};

const TASKS: Record<string, TaskSpec> = {
  dev: {
    legacy: "Use async shell tools, never bash. Run 'node ready.mjs' with shell_start but do NOT declare ready on start. Wait for READY using shell_await with until kind output, verify the execution is still running with shell_status, then cancel it with shell_cancel and finish.",
    workflow: "Use async shell tools, never bash. Run 'node ready.mjs' with shell_start and declare ready: { pattern: 'READY' }. Wait specifically with shell_await until kind ready (not exit), verify the execution is still running with shell_status, then cancel it with shell_cancel and finish.",
    checks: (events, _results, _cwd, variant) => {
      const start = events.find((event) => event.toolName === "shell_start" && String(event.input.command).includes("ready.mjs"));
      const awaited = events.find((event) => event.toolName === "shell_await" && !event.isError);
      const kind = String((awaited?.input.until as any)?.kind ?? "");
      const readyDeclared = Boolean((start?.input.ready as any)?.pattern);
      return {
        started: Boolean(start),
        conditionMatches: variant === "workflow" ? readyDeclared && kind === "ready" : !readyDeclared && kind === "output",
        inspected: hasTool(events, "shell_status"), cancelled: hasTool(events, "shell_cancel"),
      };
    },
  },
  suite: {
    legacy: "Use async shell tools, never bash. Run 'node tests.mjs' with shell_start, wait for exit using shell_await, read the tail output with shell_read, and report whether DONE appears.",
    workflow: "Use async shell tools, never bash. Run 'node tests.mjs' with shell_start, wait for exit using shell_await, read the final output with shell_read, and report whether DONE appears.",
    checks: (events, _results, cwd) => ({
      started: events.some((event) => event.toolName === "shell_start" && String(event.input.command).includes("tests.mjs")),
      waited: hasTool(events, "shell_await"),
      read: hasTool(events, "shell_read"),
      done: fileText(cwd, "tests-done.txt") === "done",
    }),
  },
  interactive: {
    legacy: "Use async shell tools, never bash. Run 'node interactive.mjs' with a pty, wait for the Proceed? prompt with shell_await until kind output, send y followed by Enter with shell_send, read the rendered screen with shell_read stream ptyView, and finish.",
    workflow: "Use async shell tools, never bash. Run 'node interactive.mjs' with a pty and declare ready: { pattern: 'Proceed\\?' }. Wait with shell_await until kind ready. Do not read the screen before sending. Send y followed by Enter with shell_send, then read the rendered screen once with shell_read stream ptyView, and finish.",
    checks: (events, _results, cwd) => {
      const start = events.find((event) => event.toolName === "shell_start" && String(event.input.command).includes("interactive.mjs"));
      return {
        pty: start?.input.binding === "pty",
        readyWait: events.some((event) => event.toolName === "shell_await" && ["ready", "output"].includes(String((event.input.until as any)?.kind))),
        sent: hasTool(events, "shell_send"),
        screen: events.some((event) => event.toolName === "shell_read" && event.input.stream === "ptyView"),
        answered: fileText(cwd, "pty-answer.txt") === "y",
      };
    },
  },
};

function fixtures(cwd: string): void {
  writeFileSync(join(cwd, "ready.mjs"), `console.log("READY");
const timer = setInterval(() => {}, 1000);
process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });
`);
  writeFileSync(join(cwd, "tests.mjs"), `import { writeFileSync } from "node:fs";
console.log("running suite");
setTimeout(() => { writeFileSync("tests-done.txt", "done"); console.log("DONE tests"); process.exit(0); }, 1500);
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

async function runOne(task: string, variant: Variant, repeat: number, order: number, runtime: ModelRuntime, model: NonNullable<ReturnType<ModelRuntime["getModel"]>>): Promise<RunRecord> {
  const cwd = mkdtempSync(join(tmpdir(), "pas-workflow-task-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pas-workflow-agent-"));
  fixtures(cwd);
  process.env.PI_ASYNC_SHELL_EXPOSURE = "direct";
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  process.env.PI_ASYNC_SHELL_FEEDBACK_DIR = join(agentDir, "feedback");
  const events: EventRow[] = [];
  const results: EventRow[] = [];
  const started = performance.now();
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let error: string | undefined;
  const observer = (pi: ExtensionAPI) => {
    pi.on("tool_call", async (event) => {
      events.push({ toolName: event.toolName, input: { ...event.input } });
    });
    pi.on("tool_result", async (event) => {
      results.push({ toolName: event.toolName, input: { ...event.input }, isError: event.isError, content: event.content, structuredContent: event.structuredContent });
    });
  };
  try {
    const settingsManager = SettingsManager.inMemory({ defaultTools: ["tool_search"] });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noSkills: true, additionalExtensionPaths: [extensionPath],
      extensionFactories: [observer],
    });
    await resourceLoader.reload();
    ({ session } = await createAgentSession({
      cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: "off", resourceLoader, settingsManager,
      sessionManager: SessionManager.inMemory(),
    }));
    await session.bindExtensions({ mode: "print", shutdownHandler: () => {} });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        session.prompt(TASKS[task]![variant]),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("workflow task timed out")), 60_000); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    if (session) await session.abort().catch(() => undefined);
  }
  const messages = session ? [...session.messages] : [];
  const providerError = messages.find((message: any) => message.role === "assistant" && message.errorMessage) as any;
  if (!error && providerError?.errorMessage) error = providerError.errorMessage;
  const stats = session?.getSessionStats();
  const checks = TASKS[task]!.checks(events, results, cwd, variant);
  const record: RunRecord = {
    task, variant, repeat, order, pi: VERSION, provider: PROVIDER, model: MODEL,
    elapsedMs: Math.round(performance.now() - started),
    taskSuccess: Object.values(checks).every(Boolean) && !error,
    calls: events.filter((event) => event.toolName.startsWith("shell_")).length,
    retries: results.filter((event) => event.isError).length,
    usage: stats?.tokens, checks, error, events, results,
  };
  session?.dispose();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `workflow-task-${task}-${variant}-${repeat}.json`), JSON.stringify(record, null, 2));
  return record;
}

const args = process.argv.slice(2);
const option = (name: string) => args.includes("--" + name) ? args[args.indexOf("--" + name) + 1] : undefined;
const selected = option("task");
const repeat = Number(option("repeat") ?? "1");
const tasks = selected ? [selected] : Object.keys(TASKS);
if (tasks.some((name) => !TASKS[name])) throw new Error("unknown task");
const runtime = await ModelRuntime.create({ authPath: join(getAgentDir(), "auth.json") });
const model = runtime.getModel(PROVIDER, MODEL);
if (!model) throw new Error("configured workflow model is unavailable");
const records: RunRecord[] = [];
let order = 0;
for (const task of tasks) {
  for (let run = 1; run <= repeat; run += 1) {
    const pair: Variant[] = order % 2 === 0 ? ["legacy", "workflow"] : ["workflow", "legacy"];
    for (const variant of pair) {
      const record = await runOne(task, variant, run, order++, runtime, model);
      records.push(record);
      console.log(JSON.stringify({
        task, variant, success: record.taskSuccess, calls: record.calls, retries: record.retries,
        tokens: record.usage?.total, elapsedMs: record.elapsedMs, checks: record.checks, error: record.error,
      }));
    }
  }
}
mkdirSync(OUT, { recursive: true });
const summary = join(OUT, "workflow-tasks-latest.json");
writeFileSync(summary, JSON.stringify({ method: {
  pi: VERSION, provider: PROVIDER, model: MODEL, thinking: "off",
  note: "Paired legacy/workflow prompts with fresh sessions and identical fixtures. Calls count shell_* operations; discovery is not needed because exposure is direct for both.",
}, records }, null, 2));
console.log(summary);
if (records.some((record) => !record.taskSuccess)) process.exitCode = 1;
