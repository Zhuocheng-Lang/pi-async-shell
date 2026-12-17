/**
 * Exposure contracts for RFC 0005.
 *
 * These assertions are about an interface, not about an implementation: every
 * candidate that replaces the shipped seven tools has to satisfy them. The
 * shipped candidate is the control, so a failure here is either a regression in
 * today's behaviour or a candidate that cannot carry the same seven operations.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { candidates, measureCandidates, type CandidateTool } from "../bench/exposure.ts";
import { captureToolDefinitions, LIMITS } from "../scripts/prompt-surface.mjs";

const OPERATIONS = ["start", "await", "read", "promote", "send", "cancel", "status"] as const;
type Operation = (typeof OPERATIONS)[number];

/** Where a facade field has to end up, per operation contract. */
const FORWARDED = Object.freeze({
  id: ["id", "ids"],
  command: ["command"],
  text: ["text"],
});

function topLevelProperties(tool: CandidateTool): string[] {
  const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
  return Object.keys(properties);
}

/** The operations a candidate exposes, however it names them. */
function operationsOf(tools: readonly CandidateTool[]): Operation[] {
  const found = new Set<Operation>();
  for (const tool of tools) {
    const fromName = tool.name.replace(/^shell_/, "");
    if ((OPERATIONS as readonly string[]).includes(fromName)) found.add(fromName as Operation);
    const enumValues = (tool.parameters as { properties?: { op?: { enum?: string[] } } }).properties
      ?.op?.enum;
    for (const value of enumValues ?? []) {
      if ((OPERATIONS as readonly string[]).includes(value)) found.add(value as Operation);
    }
  }
  return [...found].sort();
}

/** Field names the candidate asks the model for, ignoring the dispatcher. */
function facadeFields(tools: readonly CandidateTool[]): string[] {
  return tools
    .flatMap((tool) => topLevelProperties(tool))
    .filter((name) => name !== "op" && name !== "input");
}

/** Parameter names the runtime tools actually accept. */
function runtimeParameters(tools: readonly CandidateTool[]): Set<string> {
  const names = new Set<string>();
  for (const tool of tools) for (const name of topLevelProperties(tool)) names.add(name);
  return names;
}

test("production uses native progressive exposure with seven independent schemas", async () => {
  const registered = await captureToolDefinitions();
  assert.deepEqual(registered.map((tool) => tool.name), [
    "shell_start", "shell_await", "shell_read", "shell_promote", "shell_send", "shell_cancel", "shell_status",
  ]);
  for (const tool of registered) {
    assert.ok(tool.outputSchema, `${tool.name} lost its output schema`);
    if (tool.name === "shell_start") {
      assert.equal(tool.exposure ?? "direct", "direct");
      assert.equal(tool.namespace, undefined);
    } else {
      assert.equal(tool.exposure, "deferred", tool.name);
      assert.equal(tool.namespace?.name, "jobs", tool.name);
    }
  }
});

test("codemode-only keeps every operation directly visible to scripts", async () => {
  const registered = await captureToolDefinitions("only");
  for (const tool of registered) {
    assert.equal(tool.exposure ?? "direct", "direct", tool.name);
    assert.equal(tool.namespace, undefined, tool.name);
  }
});

test("the Direct benchmark control changes only exposure metadata", async () => {
  const native = await captureToolDefinitions();
  const previous = process.env.PI_ASYNC_SHELL_EXPOSURE;
  process.env.PI_ASYNC_SHELL_EXPOSURE = "direct";
  let direct: typeof native;
  try { direct = await captureToolDefinitions(); } finally {
    if (previous === undefined) delete process.env.PI_ASYNC_SHELL_EXPOSURE;
    else process.env.PI_ASYNC_SHELL_EXPOSURE = previous;
  }
  assert.equal(direct.length, native.length);
  for (let index = 0; index < native.length; index += 1) {
    const left = direct[index]!;
    const right = native[index]!;
    assert.deepEqual(left.parameters, right.parameters, left.name);
    assert.deepEqual(left.outputSchema, right.outputSchema, left.name);
    assert.equal(left.description, right.description, left.name);
    assert.deepEqual(left.promptGuidelines, right.promptGuidelines, left.name);
    assert.equal(left.exposure ?? "direct", "direct");
    assert.equal(left.namespace, undefined);
  }
});

test("every candidate exposes the same seven operations", async () => {
  const variants = await candidates();
  for (const [name, tools] of Object.entries(variants)) {
    assert.deepEqual(operationsOf(tools), [...OPERATIONS].sort(), name);
  }
});

test("a facade field always has a documented destination in the runtime", async () => {
  const variants = await candidates();
  const runtime = runtimeParameters(variants.direct);
  const forwards = FORWARDED as Record<string, readonly string[]>;
  // Read the runtime names from the facade field list, not from a table of the
  // facade's own design: a field with no destination is the failure this pins.
  const facade = facadeFields(variants.lean);
  for (const field of facade) {
    const destinations = forwards[field];
    assert.ok(destinations, `facade field has no documented destination: ${field}`);
    assert.ok(
      destinations.some((candidate) => runtime.has(candidate)),
      `facade field ${field} maps to nothing the runtime accepts`,
    );
  }
  // A forward table entry that no longer exists in the runtime, or that the
  // facade dropped, is dead weight that hides the next mismatch.
  for (const field of Object.keys(forwards)) {
    assert.ok(facade.includes(field), `documented destination for a missing field: ${field}`);
  }
});

test("an operation the model cannot see is reachable through a namespace", async () => {
  const variants = await candidates();
  for (const [name, tools] of Object.entries(variants)) {
    for (const tool of tools) {
      if (tool.exposure === "direct") continue;
      assert.ok(tool.namespace, `${name}: ${tool.name} is hidden with no namespace`);
      assert.notEqual(
        tool.namespace.name.trim(),
        "",
        `${name}: ${tool.name} has an empty namespace`,
      );
    }
  }
});

test("no candidate costs more than the shipped interface", async (t) => {
  let report: Awaited<ReturnType<typeof measureCandidates>>;
  try {
    report = await measureCandidates();
  } catch (error) {
    t.skip(`Pi's codemode renderer is unavailable: ${String(error)}`);
    return;
  }
  const control = report.candidates.direct;
  // The control's own budget is a separate gate (tests/prompt-surface.test.ts).
  // Here the control anchors the comparison, so drift in the renderer is visible.
  assert.ok(control.defaultTotal > 0, "the control must declare a surface");
  for (const [name, measured] of Object.entries(report.candidates)) {
    if (name === "direct") continue;
    assert.ok(
      measured.defaultTotal <= control.defaultTotal,
      `${name} declares ${measured.defaultTotal} characters, above the control`,
    );
    assert.ok(
      measured.codemode.characters <= control.codemode.characters,
      `${name} costs ${measured.codemode.characters} catalogue characters, above the control`,
    );
  }
  // A candidate may be smaller than the control; the control may not exceed its
  // own recorded budget while every comparison is anchored to it.
  assert.ok(
    control.defaultTotal <= LIMITS.defaultTotal,
    `the shipped declarations grew to ${control.defaultTotal} characters`,
  );
});
