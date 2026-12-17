import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  LIMITS,
  TOOL_ORDER,
  captureToolDefinitions,
  loadCatalogueRenderer,
  measureCatalogue,
  measureDefinitions,
  measureSkillSurface,
} from "../scripts/prompt-surface.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const definitions = await captureToolDefinitions();
const byName = new Map(definitions.map((definition) => [definition.name, definition]));

test("registered tool prompt surface stays within RFC 0003 ceilings", async (t) => {
  assert.deepEqual(definitions.map((definition) => definition.name), TOOL_ORDER);
  const metrics = measureDefinitions(definitions.filter((definition) => (definition.exposure ?? "direct") === "direct"));
  assert.ok(
    metrics.defaultTotal <= LIMITS.defaultTotal,
    "default-mode surface is " + metrics.defaultTotal + "; ceiling is " + LIMITS.defaultTotal,
  );
  assert.ok(
    metrics.prose <= LIMITS.prose,
    "model-facing prose is " + metrics.prose + "; ceiling is " + LIMITS.prose,
  );
  assert.ok(
    metrics.modelFacingText <= LIMITS.modelFacingText,
    "E2E text is " + metrics.modelFacingText + "; ceiling is " + LIMITS.modelFacingText,
  );
  assert.ok(
    metrics.maxSchemaDescriptions <= LIMITS.schemaDescriptions,
    "largest schema description surface is " + metrics.maxSchemaDescriptions +
      "; ceiling is " + LIMITS.schemaDescriptions,
  );
  assert.equal(metrics.guidelineCount, 2);
  assert.equal(metrics.guidelineTools, 1);
  assert.ok(metrics.guidelines <= LIMITS.guidelines);

  const renderer = await loadCatalogueRenderer();
  const catalogue = measureCatalogue(definitions, renderer);
  if (!catalogue) {
    // A missing renderer must not hide the catalogue goal: a Pi upgrade would
    // otherwise drop a tool from the default catalogue with a green suite.
    assert.equal(
      process.env.PI_SURFACE_ALLOW_UNAVAILABLE,
      "1",
      "codemode catalogue unavailable in Pi " + renderer.version +
        "; set PI_SURFACE_ALLOW_UNAVAILABLE=1 to measure the rest without it",
    );
    t.diagnostic("codemode catalogue unavailable in Pi " + renderer.version);
    return;
  }
  assert.ok(
    catalogue.total <= LIMITS.codemodeTotal,
    "codemode surface is " + catalogue.total + "; ceiling is " + LIMITS.codemodeTotal,
  );
  assert.deepEqual(catalogue.listed, ["shell_start"], "only shell_start has a direct codemode declaration");
  assert.deepEqual(catalogue.namespaces, ["jobs"], "deferred operations share one discoverable namespace");
});

test("the package advertises only its consumer skill, within budget", () => {
  const skills = measureSkillSurface();
  assert.ok(
    skills.characters <= LIMITS.visibleSkillEntries,
    "visible skill entries are " + skills.characters + "; ceiling is " + LIMITS.visibleSkillEntries,
  );
  assert.deepEqual(skills.visible, ["async-shell"], "the maintainer skill stays out of automatic discovery");
});

test("prompt guidelines do not duplicate the consumer skill", () => {
  const skill = readFileSync(join(ROOT, "skills", "async-shell", "SKILL.md"), "utf8");
  for (const definition of definitions) {
    for (const guideline of definition.promptGuidelines ?? []) {
      assert.ok(
        !skill.includes(guideline.trim()),
        definition.name + " guideline is duplicated in async-shell: " + guideline,
      );
    }
  }
});

type Schema = Record<string, any>;

function propertyFields(schema: Schema, prefix = ""): string[] {
  const fields: string[] = [];
  for (const [name, child] of Object.entries(schema.properties ?? {}) as [string, Schema][]) {
    const path = prefix + name;
    fields.push(path, ...propertyFields(child, path + "."));
  }
  for (const variant of schema.anyOf ?? []) fields.push(...propertyFields(variant, prefix));
  if (schema.items) fields.push(...propertyFields(schema.items, prefix));
  return [...new Set(fields)].sort();
}

const sorted = (fields: string[]): string[] => [...new Set(fields)].sort();
const prefixed = (fields: string[], prefix: string): string[] =>
  fields.map((field) => prefix + "." + field);

const EXECUTION_VIEW_FIELDS = sorted([
  "id", "name", "status", "exitCode", "signal", "error", "output", "truncated", "ready",
]);

const HANDLE_FIELDS = sorted([
  "id", "name", "command", "cwd", "scope", "binding", "status", "pid", "pgid",
  "startedAt", "readyAt", "endedAt", "exitCode", "signal", "error", "exitSource",
  "consumedByAwait", "notifyOnCompletion", "triggerOnCompletion", "delivery", "timeoutSeconds",
  "log", "log.dir", "log.stdout", "log.stderr", "log.combined", "log.ptyView",
  "bytes", "bytes.stdout", "bytes.stderr", "bytes.combined", "bytes.capReached",
]);

const EXPECTED_PARAMETER_FIELDS: Record<string, string[]> = {
  shell_start: ["command", "name", "cwd", "env", "scope", "binding", "ready", "timeoutSeconds", "notifyOnCompletion", "triggerOnCompletion", "delivery", "request", "inlineSettleMs"],
  shell_await: ["ids", "mode", "until", "waitMs", "includeOutputPreview"],
  shell_read: ["id", "stream", "mode", "lines", "maxBytes", "lineOffset", "byteOffset", "pattern", "context", "stripAnsi", "cursor", "consumer"],
  shell_promote: ["id", "to", "adopterNotification"],
  shell_send: ["id", "text", "keys", "settleMs", "request"],
  shell_cancel: ["ids", "ladder", "graceMs"],
  shell_status: ["id"],
};

test("declaration diet preserves parameter and result field contracts", () => {
  for (const [name, fields] of Object.entries(EXPECTED_PARAMETER_FIELDS)) {
    assert.deepEqual(Object.keys(byName.get(name)?.parameters.properties ?? {}), fields);
  }

  const expected = new Map<string, string[]>([
    ["shell_promote", EXECUTION_VIEW_FIELDS],
    ["shell_start", sorted([...EXECUTION_VIEW_FIELDS, "settledInline", "note"])],
    ["shell_await", sorted([
      "condition", "settled", "timedOutWaiting", "waitMs", "note",
      "matched", "matched.id", "matched.line", "matched.byteOffset",
      "outcomes", ...prefixed(EXECUTION_VIEW_FIELDS, "outcomes"),
      "stillRunning", ...prefixed(EXECUTION_VIEW_FIELDS, "stillRunning"),
    ])],
    ["shell_read", sorted([
      "id", "status", "stream", "text", "truncated",
      "range", "range.startLine", "range.endLine", "range.startByte", "range.endByte",
      "range.nextLine", "range.nextByte", "nextCursor", "note",
    ])],
    ["shell_send", sorted(["id", "wrote", "screen"])],
    ["shell_cancel", sorted([
      "results", "results.id", "results.status", "results.verifiedGone",
      "results.leaked", "results.note",
    ])],
    ["shell_status", sorted([
      "handles", ...prefixed(HANDLE_FIELDS, "handles"),
      "running", "ready", "workspaceOwner",
    ])],
  ]);
  for (const [name, fields] of expected) {
    const outputSchema = byName.get(name)?.outputSchema;
    assert.ok(outputSchema, name + " lost its output schema");
    assert.deepEqual(propertyFields(outputSchema), fields, name + " result fields changed");
  }
});
