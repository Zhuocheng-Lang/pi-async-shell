// Compare model-visible result and completion tokens for one scripted workflow.
// Usage: node bench/result-cost.ts --extension src/extension.ts --label current
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, wrapRegisteredTool,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { getEncoding } = createRequire(new URL("./out/tokenizer/package.json", import.meta.url))("js-tiktoken");
const encoding = getEncoding("o200k_base");
const count = (value: unknown): number => encoding.encode(typeof value === "string" ? value : JSON.stringify(value)).length;
const args = process.argv.slice(2);
const option = (name: string) => args.includes("--" + name) ? args[args.indexOf("--" + name) + 1] : undefined;
const extensionPath = resolve(ROOT, option("extension") ?? "src/extension.ts");
const label = option("label") ?? "current";
const cwd = mkdtempSync(join(tmpdir(), "pas-result-cost-"));
const agentDir = mkdtempSync(join(tmpdir(), "pas-result-agent-"));
writeFileSync(join(agentDir, "auth.json"), "{}");
process.env.PI_ASYNC_SHELL = "/bin/sh";
process.env.PI_ASYNC_SHELL_EXPOSURE = "direct";
process.env.PI_ASYNC_SHELL_FEEDBACK_DIR = join(agentDir, "feedback");
const faux = createFauxCore({ models: [{ id: "probe", contextWindow: 128000, maxTokens: 4096 }] });
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json") });
modelRuntime.registerProvider("faux", {
  apiKey: "local",
  baseUrl: "http://localhost:0",
  api: faux.api,
  models: [{ ...faux.getModel(), type: "chat" }],
  streamSimple: faux.streamSimple,
});
await modelRuntime.setRuntimeApiKey("faux", "local");
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, noSkills: true, additionalExtensionPaths: [extensionPath],
});
await resourceLoader.reload();
const { session } = await createAgentSession({
  cwd, agentDir, modelRuntime, model: faux.getModel(), thinkingLevel: "off",
  resourceLoader, sessionManager: SessionManager.inMemory(),
});
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(20);
  }
  return false;
}
const lastHandleId = (context: TranscriptContext): string => {
  // SAFETY: the faux provider receives Pi transcript messages with these fields.
  const messages = context.messages as unknown as { role?: string; content?: unknown }[];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "toolResult") continue;
    const raw = Array.isArray(message.content)
      ? message.content.map((block: any) => block?.text ?? "").join("\n")
      : String(message.content ?? "");
    const match = raw.match(/sh_[0-9a-f]{8}/);
    if (match) return match[0];
  }
  throw new Error("no handle id in the transcript");
};
try {
  await session.bindExtensions({ mode: "print", shutdownHandler: () => {} });
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("shell_start", {
        command: "echo alpha; sleep 0.15; echo omega",
        scope: "session", inlineSettleMs: 0, notifyOnCompletion: false, triggerOnCompletion: false,
      })],
      { stopReason: "toolUse" },
    ),
    (context) => fauxAssistantMessage(
      [fauxToolCall("shell_await", { ids: lastHandleId(context), waitMs: 5000 })],
      { stopReason: "toolUse" },
    ),
    (context) => fauxAssistantMessage(
      [fauxToolCall("shell_read", { id: lastHandleId(context), mode: "tail", lines: 20 })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("workflow done"),
  ]);
  await session.prompt("run one deterministic async shell workflow");

  // SAFETY: the real Pi session owns this runner; the test harness reads its registered tools.
  const runner = (session as unknown as { _extensionRunner: any })._extensionRunner;
  const startRegistration = runner.getAllRegisteredTools().find(
    (tool: any) => tool.definition.name === "shell_start",
  );
  // SAFETY: wrapRegisteredTool returns the real callable extension tool shape.
  const startTool = wrapRegisteredTool(startRegistration, runner) as unknown as {
    execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  };
  await startTool.execute("result-cost-start", {
    command: "sleep 0.1; echo notify",
    name: "notify",
    scope: "session", inlineSettleMs: 0, notifyOnCompletion: true, triggerOnCompletion: false,
  });
  if (!await waitFor(() => session.messages.some((message: any) => message.customType === "async-shell-completion"))) {
    throw new Error("completion notification did not arrive");
  }

  // SAFETY: Pi session messages expose role, content and customType on custom messages.
  const messages = session.messages as unknown as { role?: string; customType?: string; content?: unknown }[];
  const toolResults = messages.filter((message) => message.role === "toolResult");
  const completions = messages.filter((message) => message.customType === "async-shell-completion");
  const report = {
    label,
    extension: extensionPath,
    counts: {
      toolResults: toolResults.length,
      completionMessages: completions.length,
      resultTokens: toolResults.reduce((total, message) => total + count(message.content), 0),
      completionTokens: completions.reduce((total, message) => total + count(message.content), 0),
    },
    totalTokens: [...toolResults, ...completions].reduce((total, message) => total + count(message.content), 0),
    contents: {
      toolResults: toolResults.map((message) => message.content),
      completions: completions.map((message) => message.content),
    },
  };
  mkdirSync(join(ROOT, "bench", "out"), { recursive: true });
  writeFileSync(join(ROOT, "bench", "out", "result-cost-" + label + ".json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ label, ...report.counts, totalTokens: report.totalTokens }));
} finally {
  session.dispose();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
}
