// Count what Pi sends to a local faux provider. No shell command or paid model runs.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { candidates, type CandidateTool } from "./exposure.ts";

// Optional benchmark dependency lives outside the package and its lockfile.
// js-tiktoken ships the vocabulary, so the count needs no network at run time.
const { getEncoding } = createRequire(new URL("./out/tokenizer/package.json", import.meta.url))("js-tiktoken");
const encoding = getEncoding("o200k_base");
const count = (text: string): number => encoding.encode(text).length;

async function capture(cwd: string, only: boolean, tools: readonly CandidateTool[]) {
  const faux = createFauxCore({ models: [{ id: "probe", contextWindow: 128000, maxTokens: 4096 }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json") });
  let sample:
    | { prompt: number; declarations: number; visible: string[]; registered: string[]; namespace: boolean }
    | undefined;
  modelRuntime.registerProvider("faux", {
    apiKey: "local",
    baseUrl: "http://localhost:0",
    api: faux.api,
    models: [{ ...faux.getModel(), type: "chat" }],
    streamSimple(model, context, options) {
      const system = context.messages.find((message) => message.role === "system");
      if (!system) throw new Error("Pi did not send a system message");
      const prompt = getSystemMessageText(system);
      const declarations = system.toolsAdded ?? [];
      sample = {
        prompt: count(prompt),
        declarations: count(JSON.stringify(declarations)),
        visible: tools.map((tool) => tool.name).filter((name) =>
          declarations.some((tool) => tool.name === name) || prompt.includes("### `" + name + "`")),
        registered: inspected.map((tool) => `${tool.name}:${tool.exposure}`),
        namespace: tools.some((tool) => tool.namespace && prompt.includes(tool.namespace.name)),
      };
      return faux.streamSimple(model, context, options);
    },
  });
  await modelRuntime.setRuntimeApiKey("faux", "local");
  const settingsManager = SettingsManager.inMemory({
    defaultTools: only ? ["+codemode", "+tool_search"] : ["+tool_search"],
  });

  let inspected: { name: string; exposure?: string }[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noSkills: true,
    extensionFactories: [
      createToolSearchExtension(),
      ...(only ? [createCodemodeExtension({ mode: "only" })] : []),
      (pi) => {
        for (const tool of tools) {
          pi.registerTool({
            ...tool,
            label: tool.name,
            exposure: tool.exposure,
            ...(tool.namespace ? { namespace: tool.namespace } : {}),
            async execute() {
              throw new Error("Declaration-only benchmark");
            },
          } as unknown as ToolDefinition);
        }
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(),
    model: faux.getModel(),
    thinkingLevel: "off",
  });
  try {
    await session.bindExtensions({});
    // The runner owns the registration table; the extension API is not a
    // reliable inventory during extension loading. Benchmark-only: this reads
    // Pi's private runner and the peer floor is Pi >=1.10.0.
    const runner = (session as unknown as { _extensionRunner: { getAllRegisteredTools(): { definition: { name: string; exposure?: string } }[] } })
      ._extensionRunner;
    inspected = runner.getAllRegisteredTools()
      .map((tool) => tool.definition)
      .filter((definition) => tools.some((item) => item.name === definition.name));
    faux.setResponses([fauxAssistantMessage("ok")]);
    await session.prompt("ping");
    if (!sample) throw new Error("No provider context captured");
    return sample;
  } finally {
    session.dispose();
  }
}

const variants = await candidates();
const cwd = mkdtempSync(join(tmpdir(), "shell-exposure-"));
try {
  for (const only of [false, true]) {
    const empty = await capture(cwd, only, []);
    for (const [name, tools] of Object.entries(variants)) {
      const sample = await capture(cwd, only, tools);
      const prompt = sample.prompt - empty.prompt;
      const declarations = sample.declarations - empty.declarations;
      console.log(JSON.stringify({
        pi: VERSION, mode: only ? "only" : "direct", name, prompt, declarations,
        tokens: prompt + declarations,
        visible: sample.visible,
        registered: sample.registered,
        namespace: sample.namespace,
      }));
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
