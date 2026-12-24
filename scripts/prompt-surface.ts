// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  VERSION as PI_VERSION,
  formatSkillsForPrompt,
  loadSkillsFromDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const LIMITS = Object.freeze({
  defaultTotal: 8_300,
  codemodeTotal: 11_800,
  prose: 4_700,
  schemaDescriptions: 1_300,
  guidelines: 620,
  modelFacingText: 5_000,
  visibleSkillEntries: 440,
});

export const TOOL_ORDER = Object.freeze([
  "shell_start",
  "shell_await",
  "shell_read",
  "shell_promote",
  "shell_send",
  "shell_cancel",
  "shell_status",
]);

export interface JsonSchema {
  [key: string]: unknown;
  description?: string;
  properties?: Record<string, JsonSchema>;
  anyOf?: JsonSchema[];
  items?: JsonSchema;
}

export interface ShellToolNamespace {
  name: string;
  aliases?: string[];
  description?: string;
  instructions?: string;
}

export interface ShellToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
  outputSchema?: JsonSchema;
  promptSnippet?: string;
  promptGuidelines?: string[];
  exposure?: "direct" | "codemode" | "deferred";
  namespace?: ShellToolNamespace;
}

export type CodemodeSection = (
  tools: readonly unknown[],
  pending: readonly unknown[],
  active: ReadonlySet<string>,
  mode: "only",
  inlineBudget: number,
) => string | undefined;

export interface CatalogueRendererAvailable {
  available: true;
  version: string;
  createCodemodeSection: CodemodeSection;
}

export interface CatalogueRendererUnavailable {
  available: false;
  version: string;
  error: string;
  attempted: string[];
}

export type CatalogueRenderer = CatalogueRendererAvailable | CatalogueRendererUnavailable;

export async function captureToolDefinitions(codemodeMode?: "on" | "only"): Promise<ShellToolDefinition[]> {
  const { default: piAsyncShell } = await import("../src/extension.ts");
  const definitions: ShellToolDefinition[] = [];
  const previousShell = process.env.PI_ASYNC_SHELL;
  const previousExposure = process.env.PI_ASYNC_SHELL_EXPOSURE;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  if (codemodeMode) process.env.PI_ASYNC_SHELL_EXPOSURE = codemodeMode === "only" ? "direct" : "native";
  try {
    piAsyncShell({
      on() {},
      getSettings() { return { codemode: { mode: codemodeMode } }; },
      registerTool(definition: ShellToolDefinition) {
        definitions.push(definition);
      },
      registerCommand() {},
      sendMessage() {},
    } as unknown as ExtensionAPI);
  } finally {
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
    if (previousExposure === undefined) delete process.env.PI_ASYNC_SHELL_EXPOSURE;
    else process.env.PI_ASYNC_SHELL_EXPOSURE = previousExposure;
  }
  return definitions;
}

export function schemaDescriptions(schema: unknown): string[] {
  const descriptions: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.description === "string") descriptions.push(record.description);
    Object.values(record).forEach(visit);
  };
  visit(schema);
  return descriptions;
}

type MetricKey =
  | "declaration"
  | "schemaDescriptions"
  | "guidelines"
  | "snippet"
  | "prose"
  | "modelFacingText"
  | "guidelineCount";

export function measureDefinitions(definitions: ShellToolDefinition[]) {
  const rows = definitions.map((definition) => {
    const guidelinesText = (definition.promptGuidelines ?? []).join("\n");
    const descriptions = schemaDescriptions(definition.parameters);
    const schemaDescriptionChars = descriptions.reduce((total, text) => total + text.length, 0);
    const modelFacingParts = [
      definition.description,
      ...(definition.promptGuidelines ?? []),
      ...descriptions,
    ];
    return {
      name: definition.name,
      declaration: JSON.stringify({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }).length,
      schemaDescriptions: schemaDescriptionChars,
      guidelines: guidelinesText.length,
      guidelineCount: definition.promptGuidelines?.length ?? 0,
      snippet: definition.promptSnippet?.length ?? 0,
      prose:
        definition.description.length +
        schemaDescriptionChars +
        guidelinesText.length +
        (definition.promptSnippet?.length ?? 0),
      modelFacingText: modelFacingParts.join("\n").length,
    };
  });
  const sum = (key: MetricKey) =>
    rows.reduce((total, row) => total + Number(row[key]), 0);
  const guidelineCount = sum("guidelineCount");
  return {
    rows,
    defaultTotal: sum("declaration") + sum("guidelines") + sum("snippet"),
    prose: sum("prose"),
    guidelines: sum("guidelines"),
    guidelineCount,
    guidelineTools: rows.filter((row) => row.guidelineCount > 0).length,
    modelFacingText:
      sum("modelFacingText") + Math.max(0, definitions.length - 1),
    maxSchemaDescriptions: Math.max(...rows.map((row) => row.schemaDescriptions)),
  };
}

export async function loadCatalogueRenderer(): Promise<CatalogueRenderer> {
  const attempted: string[] = [];
  try {
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const packageRoot = dirname(dirname(entry));
    const direct = join(packageRoot, "dist", "extensions", "codemode", "tool.js");
    const candidates = [direct];
    const chunks = join(packageRoot, "dist", "bundle", "chunks");
    try {
      for (const name of readdirSync(chunks)) {
        if (!name.endsWith(".js")) continue;
        const path = join(chunks, name);
        const source = readFileSync(path, "utf8");
        if (
          source.includes("createCodemodeSection") &&
          source.includes("prepareCodemodeLoadout")
        ) {
          candidates.push(path);
        }
      }
    } catch {
    }

    for (const candidate of candidates) {
      attempted.push(candidate);
      try {
        const loaded = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
        if (typeof loaded.createCodemodeSection === "function") {
          return {
            available: true,
            version: PI_VERSION,
            createCodemodeSection: loaded.createCodemodeSection as CodemodeSection,
          };
        }
      } catch {
      }
    }
  } catch {
  }
  return {
    available: false,
    version: PI_VERSION,
    error: "Pi's codemode catalogue renderer is not exported in a reachable layout",
    attempted,
  };
}

export function measureCatalogue(definitions: ShellToolDefinition[], renderer: CatalogueRenderer, budget = 3_000) {
  if (!renderer.available) return undefined;
  const infos = definitions.map((definition) => ({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    outputSchema: definition.outputSchema,
    promptGuidelines: definition.promptGuidelines,
    exposure: definition.exposure ?? "direct",
    namespace: definition.namespace,
  }));
  const section = (tools: readonly unknown[], active: ReadonlySet<string>, inlineBudget: number): string =>
    renderer.createCodemodeSection(tools, [], active, "only", inlineBudget) ?? "";
  const empty = section([], new Set<string>(), 1_000_000);
  const rows = infos.map((info) => ({
    name: info.name,
    section: section([info], new Set([info.name]), 1_000_000).length - empty.length,
  }));
  const active = new Set(infos.filter((info) => info.exposure === "direct").map((info) => info.name));
  const selected = section(infos, active, budget);
  const full = section(infos, active, 1_000_000);
  const tick = String.fromCharCode(96);
  const listed = definitions
    .map((definition) => definition.name)
    .filter((name) => selected.includes("### " + tick + name + tick));
  const namespaces = [
    ...new Set(
      infos
        .map((info) => info.namespace?.name)
        .filter((name): name is string => Boolean(name)),
    ),
  ].filter((name) => new RegExp(`^- ${name}\\b`, "m").test(selected));
  return {
    rows,
    total: full.length - empty.length,
    listed,
    namespaces,
    budget,
  };
}

export function measureSkillSurface() {
  const { skills } = loadSkillsFromDir({ dir: join(ROOT, "skills"), source: "package" });
  const rendered = formatSkillsForPrompt(skills);
  const match = /<available_skills>\n([\s\S]*)\n<\/available_skills>/.exec(rendered);
  return {
    characters: match?.[1].length ?? 0,
    visible: skills.filter((skill) => !skill.disableModelInvocation).map((skill) => skill.name),
  };
}

function readBudget(args: string[]): number {
  const equals = args.find((arg) => arg.startsWith("--budget="));
  const index = args.indexOf("--budget");
  const raw = equals?.slice("--budget=".length) ?? (index >= 0 ? args[index + 1] : undefined);
  if (raw === undefined) {
    if (equals !== undefined || index >= 0) throw new Error("--budget needs a value");
    return 3_000;
  }
  const budget = Number(raw);
  if (!Number.isFinite(budget) || budget < 0) throw new Error("budget must be a non-negative number");
  return budget;
}

function verdict(value: number, limit: number): string {
  return value + " / " + limit + (value <= limit ? " OK" : " OVER");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const budget = readBudget(args);
  const definitions = await captureToolDefinitions();
  const directDefinitions = definitions.filter((definition) => (definition.exposure ?? "direct") === "direct");
  const metrics = measureDefinitions(directDefinitions);
  const onlyDefinitions = await captureToolDefinitions("only");
  const onlyMetrics = measureDefinitions(onlyDefinitions);
  const renderer = await loadCatalogueRenderer();
  const catalogue = measureCatalogue(definitions, renderer, budget);
  const catalogueOnly = measureCatalogue(onlyDefinitions, renderer, budget);
  const skills = measureSkillSurface();

  console.log("Prompt surface in characters (Pi " + PI_VERSION + ")");
  console.log("Tool           Declaration  Schema prose  Guidelines  Snippet  Codemode section");
  for (const row of onlyMetrics.rows) {
    const section = catalogueOnly?.rows.find((candidate) => candidate.name === row.name);
    console.log(
      row.name.padEnd(14) +
        String(row.declaration).padStart(11) +
        String(row.schemaDescriptions).padStart(14) +
        String(row.guidelines).padStart(12) +
        String(row.snippet).padStart(9) +
        String(section?.section ?? "unavailable").padStart(18),
    );
  }
  console.log("Default mode:             " + verdict(metrics.defaultTotal, LIMITS.defaultTotal));
  console.log("Codemode-only decls:      " + verdict(onlyMetrics.defaultTotal, LIMITS.defaultTotal));
  console.log(
    "Codemode catalogue default: " +
      (catalogue ? verdict(catalogue.total, LIMITS.codemodeTotal) : "unavailable (Pi " + renderer.version + ")"),
  );
  console.log(
    "Codemode catalogue only:    " +
      (catalogueOnly ? verdict(catalogueOnly.total, LIMITS.codemodeTotal) : "unavailable (Pi " + renderer.version + ")"),
  );
  console.log("Model-facing prose:       " + verdict(metrics.prose, LIMITS.prose));
  console.log("E2E model-facing text:    " + verdict(metrics.modelFacingText, LIMITS.modelFacingText));
  console.log(
    "Max schema prose per tool: " + verdict(metrics.maxSchemaDescriptions, LIMITS.schemaDescriptions),
  );
  console.log(
    "Guidelines:               " +
      metrics.guidelineCount +
      " bullets over " +
      metrics.guidelineTools +
      " tools; " +
      verdict(metrics.guidelines, LIMITS.guidelines),
  );
  console.log(
    "Visible skill entries:    " +
      verdict(skills.characters, LIMITS.visibleSkillEntries) +
      "; visible: " +
      skills.visible.join(", "),
  );
  if (catalogue && catalogueOnly) {
    console.log(
      "Catalogue at inlineBudget " + budget + ": " +
        catalogue.listed.length + "/" + directDefinitions.length + " default direct listed (" +
        catalogue.listed.join(", ") + "); namespaces (" + catalogue.namespaces.join(", ") + "); " +
        catalogueOnly.listed.length + "/" + onlyDefinitions.length + " codemode-only listed",
    );
  } else {
    console.log("Catalogue at inlineBudget " + budget + ": unavailable (Pi " + renderer.version + ")");
  }

  if (!check) return;
  const failures: string[] = [];
  const cap = (label: string, value: number, limit: number) => {
    if (value > limit) failures.push(label + " is " + value + "; ceiling is " + limit);
  };
  cap("default mode", metrics.defaultTotal, LIMITS.defaultTotal);
  cap("codemode-only declarations", onlyMetrics.defaultTotal, LIMITS.defaultTotal);
  cap("model-facing prose", metrics.prose, LIMITS.prose);
  cap("E2E model-facing text", metrics.modelFacingText, LIMITS.modelFacingText);
  cap("maximum schema prose", metrics.maxSchemaDescriptions, LIMITS.schemaDescriptions);
  cap("guidelines", metrics.guidelines, LIMITS.guidelines);
  cap("visible skill entries", skills.characters, LIMITS.visibleSkillEntries);
  if (metrics.guidelineCount !== 2 || metrics.guidelineTools !== 1) {
    failures.push("expected 2 guidelines on the direct start tool");
  }
  if (catalogue && catalogueOnly) {
    cap("codemode catalogue default", catalogue.total, LIMITS.codemodeTotal);
    cap("codemode catalogue only", catalogueOnly.total, LIMITS.codemodeTotal);
    if (budget === 3_000 && catalogue.listed.length !== directDefinitions.length) {
      failures.push("catalogue lists " + catalogue.listed.length + " of " + directDefinitions.length + " direct tools");
    }
    if (budget === 3_000 && !catalogue.namespaces.includes("jobs")) {
      failures.push("catalogue does not expose the jobs namespace");
    }
    if (budget === 3_000 && catalogueOnly.listed.length !== onlyDefinitions.length) {
      failures.push("codemode-only catalogue lists " + catalogueOnly.listed.length + " of " + onlyDefinitions.length + " tools");
    }
  } else if (process.env.PI_SURFACE_ALLOW_UNAVAILABLE !== "1") {
    failures.push(
      "codemode catalogue unavailable in Pi " + renderer.version +
        "; set PI_SURFACE_ALLOW_UNAVAILABLE=1 to report without it",
    );
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error("FAIL: " + failure);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
