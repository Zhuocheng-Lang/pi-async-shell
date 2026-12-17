// @ts-check
/**
 * Offline Phase 0 comparison of Direct, Lean (PR #12) and Native exposure.
 *
 * Uses Pi's real codemode section renderer, subtracts the empty catalogue on
 * the same host, and reports character counts only. The 3000 value is Pi's
 * inline-budget parameter; it is not a measured provider token count.
 *
 * Usage: node bench/exposure.ts [--json]
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  captureToolDefinitions,
  loadCatalogueRenderer,
  measureDefinitions,
  measureSkillSurface,
} from "../scripts/prompt-surface.mjs";
import {
  LEAN_FACADE_DESCRIPTION,
  LEAN_FACADE_GUIDELINES,
  LEAN_FACADE_NAME,
  LEAN_FACADE_PARAMETERS,
  LEAN_FACADE_SNIPPET,
  LEAN_PR12_REVISION,
} from "./lean-pr12.ts";

const BUDGET = 3_000;
const UNLIMITED_BUDGET = 1_000_000;
const JOBS_NAMESPACE = Object.freeze({ name: "jobs" });

type JsonSchema = Record<string, unknown>;
type ToolExposure = "direct" | "codemode" | "deferred";

export interface CandidateNamespace {
  name: string;
  aliases?: readonly string[];
  description?: string;
  instructions?: string;
}

export interface CandidateTool {
  name: string;
  description: string;
  parameters: JsonSchema;
  outputSchema?: JsonSchema;
  promptSnippet?: string;
  promptGuidelines?: string[];
  exposure: ToolExposure;
  namespace?: CandidateNamespace;
}

export interface Candidates {
  direct: CandidateTool[];
  lean: CandidateTool[];
  native: CandidateTool[];
  deferred: CandidateTool[];
}

interface CatalogueRenderer {
  available: boolean;
  version: string;
  error?: string;
  attempted?: string[];
  createCodemodeSection?: (
    tools: readonly CandidateTool[],
    pending: readonly unknown[],
    active: ReadonlySet<string>,
    mode: "only",
    budget: number,
  ) => string | undefined;
}

function combinedOutputSchema(definitions: readonly CandidateTool[]): JsonSchema | undefined {
  const schemas = definitions
    .map((definition) => definition.outputSchema)
    .filter((schema): schema is JsonSchema => schema !== undefined);
  if (schemas.length === 0) return undefined;
  if (schemas.length === 1) return schemas[0];
  // SAFETY: the registered output schemas are JSON schemas accepted by TypeBox.
  return Type.Union(schemas as any) as unknown as JsonSchema;
}

/**
 * Tool definitions for the three exposure candidates. Exported so offline
 * checks can feed the same declarations to another counter.
 */
export async function candidates(): Promise<Candidates> {
  const registered = await captureToolDefinitions();
  const direct: CandidateTool[] = registered.map((definition) => ({
    ...definition,
    exposure: "direct",
    namespace: undefined,
  }));

  const lean: CandidateTool[] = [
    {
      name: LEAN_FACADE_NAME,
      description: LEAN_FACADE_DESCRIPTION,
      // SAFETY: the fixture holds the plain JSON schema TypeBox produces for PR #12.
      parameters: LEAN_FACADE_PARAMETERS as unknown as JsonSchema,
      outputSchema: combinedOutputSchema(direct),
      promptSnippet: LEAN_FACADE_SNIPPET,
      promptGuidelines: [...LEAN_FACADE_GUIDELINES],
      exposure: "direct",
    },
  ];

  const native: CandidateTool[] = registered.map((definition) => {
    if (definition.name === "shell_start") {
      return { ...definition, exposure: "direct" as const };
    }
    return {
      ...definition,
      exposure: "deferred" as const,
      namespace: JOBS_NAMESPACE,
    };
  });

  // The alternative from RFC 0005: no operation stays declared, so startup
  // pays only for the namespace summary.
  const deferred: CandidateTool[] = registered.map((definition) => ({
    ...definition,
    exposure: "deferred" as const,
    namespace: JOBS_NAMESPACE,
  }));

  return { direct, lean, native, deferred };
}

function renderSection(
  renderer: CatalogueRenderer,
  tools: readonly CandidateTool[],
  active: ReadonlySet<string>,
  budget: number,
): string {
  return renderer.createCodemodeSection?.(tools, [], active, "only", budget) ?? "";
}

function listedTools(section: string, tools: readonly CandidateTool[]): string[] {
  const tick = String.fromCharCode(96);
  return tools
    .map((tool) => tool.name)
    .filter((name) => section.includes(`### ${tick}${name}${tick}`));
}

function listedNamespaces(section: string, tools: readonly CandidateTool[]): string[] {
  const names = [
    ...new Set(
      tools
        .map((tool) => tool.namespace?.name)
        .filter((name): name is string => name !== undefined),
    ),
  ];
  return names.filter((name) =>
    new RegExp(`^- ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "m").test(section),
  );
}

export interface CandidateMeasurement {
  visibleTools: string[];
  visibleNamespaces: string[];
  defaultTotal: number;
  definitions: ReturnType<typeof measureDefinitions>;
  codemode: {
    budget: number;
    characters: number;
    listedTools: string[];
    listedNamespaces: string[];
    fullCharacters: number;
    fullListedTools: string[];
    fullListedNamespaces: string[];
  };
}

export interface ExposureReport {
  method: {
    piVersion: string;
    countingUnit: "characters";
    budgetUnit: "Pi inline-budget parameter (estimated internally as chars/4, not measured tokens)";
    measuredProviderTokens: null;
    leanSourceRevision: string;
    emptyCharacters: number;
  };
  candidates: Record<keyof Candidates, CandidateMeasurement>;
  commonSkill: ReturnType<typeof measureSkillSurface>;
}

export async function measureCandidates(): Promise<ExposureReport> {
  const candidateTools = await candidates();
  // SAFETY: the renderer export shape is structurally checked immediately below.
  const renderer = (await loadCatalogueRenderer()) as unknown as CatalogueRenderer;
  if (!renderer.available || typeof renderer.createCodemodeSection !== "function") {
    throw new Error(
      `Pi ${renderer.version} codemode renderer unavailable: ${renderer.error ?? "unknown error"}`,
    );
  }

  const empty = renderSection(renderer, [], new Set(), UNLIMITED_BUDGET);
  const measureOne = (tools: CandidateTool[]): CandidateMeasurement => {
    const visible = tools.filter((tool) => tool.exposure === "direct");
    const active = new Set(visible.map((tool) => tool.name));
    // SAFETY: CandidateTool carries every field measureDefinitions reads.
    const definitions = measureDefinitions(visible as any);
    const full = renderSection(renderer, tools, active, UNLIMITED_BUDGET);
    const budgeted = renderSection(renderer, tools, active, BUDGET);
    return {
      visibleTools: visible.map((tool) => tool.name),
      visibleNamespaces: [...new Set(tools.flatMap((tool) =>
        tool.exposure !== "direct" && tool.namespace ? [tool.namespace.name] : [],
      ))],
      defaultTotal: definitions.defaultTotal,
      definitions,
      codemode: {
        budget: BUDGET,
        characters: budgeted.length - empty.length,
        listedTools: listedTools(budgeted, tools),
        listedNamespaces: listedNamespaces(budgeted, tools),
        fullCharacters: full.length - empty.length,
        fullListedTools: listedTools(full, tools),
        fullListedNamespaces: listedNamespaces(full, tools),
      },
    };
  };

  return {
    method: {
      piVersion: renderer.version,
      countingUnit: "characters",
      budgetUnit: "Pi inline-budget parameter (estimated internally as chars/4, not measured tokens)",
      measuredProviderTokens: null,
      leanSourceRevision: LEAN_PR12_REVISION,
      emptyCharacters: empty.length,
    },
    candidates: {
      direct: measureOne(candidateTools.direct),
      lean: measureOne(candidateTools.lean),
      native: measureOne(candidateTools.native),
      deferred: measureOne(candidateTools.deferred),
    },
    commonSkill: measureSkillSurface(),
  };
}

export async function main(): Promise<ExposureReport> {
  const report = await measureCandidates();
  if (process.argv.slice(2).includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }

  console.log(`Shell exposure Phase 0 (characters; Pi ${report.method.piVersion})`);
  console.log(`Lean PR #12 revision: ${report.method.leanSourceRevision}`);
  console.log(`Empty catalogue characters subtracted: ${report.method.emptyCharacters}`);
  console.log("");
  console.log(
    "Candidate  Default chars  Codemode chars @3000  Full codemode chars  Visible tools  Listed tools  Listed namespaces",
  );
  for (const name of ["direct", "lean", "native", "deferred"] as const) {
    const row = report.candidates[name];
    console.log(
      name.padEnd(10) +
        String(row.defaultTotal).padStart(13) +
        String(row.codemode.characters).padStart(22) +
        String(row.codemode.fullCharacters).padStart(21) +
        "  " + row.visibleTools.join(",") +
        "  " + row.codemode.listedTools.join(",") +
        "  " + (row.codemode.listedNamespaces.join(",") || "-"),
    );
  }
  console.log("");
  console.log(
    `Common skill (kept separate): ${report.commonSkill.characters} chars; visible: ${report.commonSkill.visible.join(", ")}`,
  );
  console.log(
    `Budget: ${report.candidates.direct.codemode.budget} passed to Pi's codemode renderer; characters are not measured provider tokens.`,
  );
  console.log("Measured provider tokens: unavailable (offline comparison, no provider trace)");
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
