/**
 * Runs the comparison benchmark and writes bench/out/results.json and
 * bench/REPORT.md.
 *
 * Usage:
 *   node bench/run-bench.ts                # full run
 *   node bench/run-bench.ts --quick        # fewer admission samples
 *   node bench/run-bench.ts --only=async-shell,bg-tasks
 *   node bench/run-bench.ts --render-only  # re-render from bench/out/results.json
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Impl } from "./adapters.ts";
import { installGuard, takeIncidents, type Incident } from "./guard.ts";
import { createBenchSession } from "./harness.ts";
import { IMPLS, specFor, type ImplSpec } from "./impls.ts";
import { SCENARIOS, admissionLatency, restartRecovery, type ScenarioResult } from "./scenarios.ts";
import { survival } from "./survival.ts";

installGuard();
// Every implementation reads the ambient shell. Pin one POSIX shell so they all
// run byte-identical commands; pi-exec-command defaults to $SHELL, which here is
// Nushell, and would otherwise be measured on a different language.
process.env.SHELL = "/bin/sh";
process.env.PI_ASYNC_SHELL = "/bin/sh";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "bench", "out");
const quick = process.argv.includes("--quick");
const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
const only = onlyArg ? onlyArg.slice("--only=".length).split(",") : undefined;

function environment(): Record<string, string> {
  const run = (command: string): string => {
    try {
      return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "unavailable";
    }
  };
  return {
    target: process.argv.find((arg) => arg.startsWith("--target="))?.slice(9) ?? "local checkout",
    packages: JSON.stringify(Object.fromEntries(specs.map((spec) => [spec.key, spec.packageName]))),
    date: new Date().toISOString(),
    node: process.version,
    // The CLI on PATH is not necessarily the SDK in node_modules, and the SDK is
    // what every session in this run actually loaded.
    sdk: HOST_PACKAGES.map((name) => `${name}@${installedVersion(name)}`).join(", "),
    pi: run("pi --version"),
    shell: process.env.SHELL ?? "unknown",
    kernel: run("uname -sr"),
    cpus: run("nproc"),
    // Admission latency follows machine load, so the load at the start of the
    // run belongs beside the numbers it produced.
    loadAvg: loadavg()
      .map((value) => value.toFixed(2))
      .join(" "),
  };
}

const HOST_PACKAGES = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"];

function installedVersion(name: string): string {
  try {
    const pkg = JSON.parse(
      readFileSync(join(root, "node_modules", name, "package.json"), "utf8"),
    ) as { version: string };
    return pkg.version;
  } catch {
    return "not installed";
  }
}

// --------------------------------------------------------------------- runner

async function runInProcess(spec: ImplSpec, scenarios = SCENARIOS): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  let session;
  try {
    session = await createBenchSession({ extension: spec.extension });
  } catch (error) {
    return [
      {
        scenario: "load",
        title: "Extension load",
        group: "mechanism",
        impl: spec.key,
        notExpressible: true,
        metrics: {},
        notes: [`the extension did not load: ${String(error).slice(0, 300)}`],
      },
    ];
  }
  const impl: Impl = spec.create(session);
  try {
    for (const scenario of scenarios) {
      const started = Date.now();
      try {
        const result =
          scenario.key === "admission"
            ? await admissionLatency(impl, quick ? 3 : 10)
            : await scenario.run(impl);
        results.push(result);
      } catch (error) {
        results.push({
          scenario: scenario.key,
          title: scenario.key,
          group: ["answer-cost", "interactive", "dev-server", "cancel-cleanup"].includes(scenario.key) ? "outcome" : "mechanism",
          impl: spec.key,
          notExpressible: true,
          metrics: {},
          notes: [`scenario threw: ${String(error).slice(0, 300)}`],
        });
      }
      process.stderr.write(`  ${spec.key}/${scenario.key} ${Date.now() - started}ms\n`);
    }
  } finally {
    try {
      session.dispose();
    } catch {
      /* a disposal race is recorded as an incident, not thrown */
    }
  }
  return results;
}

// --------------------------------------------------------------------- report

const CELL_NA = "—";

function value(results: ScenarioResult[], scenario: string, impl: string, key: string): number | string | boolean | null {
  const found = results.find((result) => result.scenario === scenario && result.impl === impl);
  if (!found || found.notExpressible) return null;
  return found.metrics[key] ?? null;
}

function fmt(raw: number | string | boolean | null): string {
  if (raw === null || raw === undefined) return CELL_NA;
  if (typeof raw === "number") return Number.isInteger(raw) ? String(raw) : raw.toFixed(1);
  if (typeof raw === "boolean") return raw ? "yes" : "no";
  return String(raw);
}

function table(header: string[], rows: string[][]): string {
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function capabilityMatrix(keys: string[]): string {
  const caps: { label: string; flag: keyof Impl["caps"] }[] = [
    { label: "In-turn await", flag: "inTurnAwait" },
    { label: "Output-pattern wait", flag: "readiness" },
    { label: "Log search", flag: "grep" },
    { label: "stdin to a running command", flag: "stdin" },
    { label: "PTY", flag: "pty" },
    { label: "Rendered screen", flag: "screen" },
    { label: "Cancel", flag: "cancel" },
    { label: "Completion notification", flag: "notify" },
  ];
  // The capability flags are static per implementation, so they are read from a
  // throwaway adapter rather than from a scenario result.
  const session = { cwd: "", callTool: async () => ({ text: "", ms: 0 }) } as never;
  const impls = new Map(keys.map((key) => [key, specFor(key).create(session)]));
  return table(
    ["Adapter", ...caps.map((cap) => cap.label)],
    keys.map((key) => [key, ...caps.map((cap) => (impls.get(key)!.caps[cap.flag] ? "yes" : "no"))]),
  );
}

function outcomeTable(results: ScenarioResult[], keys: string[], packages: Record<string, string>): string {
  const baseline = value(results, "answer-cost", "bash", "bytesIntoModel");
  const costs = table(
    ["Implementation", "Answer found", "Time (ms)", "Tool calls", "Text (B)", "vs Bash (B/B)"],
    keys.map((key) => {
      const metric = (name: string) => value(results, "answer-cost", key, name);
      const bytes = metric("bytesIntoModel");
      const found = metric("answerFound");
      const ratio = found === true && typeof bytes === "number" && typeof baseline === "number" && baseline > 0
        && value(results, "answer-cost", "bash", "answerFound") === true
        ? (bytes / baseline).toFixed(3) + "×" : CELL_NA;
      return [packages[key] ?? key, fmt(found), fmt(metric("answerMs")), fmt(metric("toolCalls")), fmt(bytes), ratio];
    }),
  );
  const jobs = table(
    ["Adapter", "Ready checks", "HTTP next turn", "Prompt answered", "Cancel + logs", "Parent exit /25", "Restart /40"],
    keys.map((key) => {
      const get = (scenario: string, name: string) => value(results, scenario, key, name);
      const server = (name: string) => get("dev-server", name);
      const cancel = (name: string) => get("cancel-cleanup", name);
      const checks = server("ready") === true && server("servedAtReady") === true ? fmt(server("readyCalls"))
        : server("ready") === null ? CELL_NA : "failed";
      const cleanup = cancel("cancelSupported") === true
        ? fmt(cancel("leakedAfter") === 0 && cancel("outputPreserved") === true) : CELL_NA;
      return [key, checks, server("turnBoundary") === true ? fmt(server("reachableAfterTurn")) : CELL_NA,
        fmt(get("interactive", "answered")), cleanup, fmt(get("survival", "lines")), fmt(get("restart-recovery", "lines"))];
    }),
  );
  return [
    "## Find one answer in 1,000 lines of noise", "", costs, "",
    "A Node timer delays output by 2.5 s. Compare text volume only for successful answers. A ratio below 1 means less text than Bash, not faster execution.",
    "The adapter uses a compact wait followed by search for pi-async-shell, not the default output preview. Passive notifications add text but no tool call.",
    "", "## Keep working across turns and restarts", "", jobs, "",
    "Ready checks exclude startup and require a successful HTTP probe. Cancel + logs requires no marked process left and readable output. The last two columns count lines, not trials.",
  ].join("\n");
}

function mechanismTable(results: ScenarioResult[], keys: string[]): string {
  const claims = [
    ["In-turn wait", "barrier", "inTurnAwait"],
    ["30 MiB end marker", "log-cap", "tailSawFinished"],
    ["Found middle line", "retrieval", "found"],
    ["Parallel", "fan-out", "parallel"],
    ["Notified", "notification", "delivered"],
  ] as const;
  return table(
    ["Adapter", ...claims.map(([label]) => label)],
    keys.map((key) => [key, ...claims.map(([, scenario, metric]) => fmt(value(results, scenario, key, metric)))]),
  );
}

function metricRows(results: ScenarioResult[], scenario: string, keys: string[]): string {
  const present = keys.filter((key) => {
    const found = results.find((result) => result.scenario === scenario && result.impl === key);
    return found && !found.notExpressible;
  });
  if (present.length === 0) return "_(no implementation could express this scenario)_";
  const metricNames = [
    ...new Set(
      results
        .filter((result) => result.scenario === scenario && !result.notExpressible)
        .flatMap((result) => Object.keys(result.metrics)),
    ),
  ];
  return table(
    ["Adapter", ...metricNames],
    present.map((key) => [key, ...metricNames.map((name) => fmt(value(results, scenario, key, name)))]),
  );
}

function renderSections(results: ScenarioResult[], group: "outcome" | "mechanism", keys: string[]): string {
  const order = [...new Set(results.filter((result) => result.group === group).map((result) => result.scenario))];
  return order
    .map((scenario) => {
      const first = results.find((result) => result.scenario === scenario)!;
      const notes = results
        .filter((result) => result.scenario === scenario && result.notes.length > 0)
        .flatMap((result) => result.notes.map((note) => `- \`${result.impl}\`: ${note.split("\n")[0]}`));
      return [
        `#### ${first.title}`,
        "",
        ...(first.rationale ? [`*${first.rationale}*`, ""] : []),
        metricRows(results, scenario, keys),
        "",
        ...(notes.length > 0 ? [...notes, ""] : []),
      ].join("\n");
    })
    .join("\n");
}

function renderReport(
  results: ScenarioResult[],
  env: Record<string, string>,
  keys: string[],
  incidents: Incident[],
): string {
  const packages: Record<string, string> = JSON.parse(env.packages ?? "{}");
  const failures = results.filter((r) => r.notes.some((note) => /^(scenario threw|the extension did not load)/.test(note)));
  return [
    `# pi-async-shell ${env.target ?? "(unlabelled)"} · background shell benchmarks`,
    "",
    `${env.date.slice(0, 10)} · ${env.kernel} · Node ${env.node} · ${keys.length} implementations. Local source, not an npm release.`,
    "",
    "This is a pinned comparison set, not a popularity ranking. Each reported row reflects one run, except admission at ten samples. A dash means unavailable, never zero.",
    "",
    ...(failures.length ? [`**Run errors:** ${failures.map((r) => r.impl + "/" + r.scenario).join(", ")}. See scenario notes.`, ""] : []),
    outcomeTable(results, keys, packages),
    "",
    ...(env.resampled ? ["Answer cost and fan-out were remeasured for the full field at " + env.resampled + ".", ""] : []),
    "## Test setup",
    "",
    "Answer cost and fan-out use fresh SDK sessions and Node timers to isolate notifications and avoid shell sleep restrictions.",
    "",
    "pi-better-background-tasks runs in Direct mode, not Managed. The scripted turn has a 10 s budget; a timeout leaves next-turn HTTP unmeasured.",
    "",
    "Generated by `node bench/run-bench.ts`. Every call goes through a real Pi SDK",
    "session with exactly one implementation loaded; model latency is excluded by",
    "invoking the registered tools directly. The dev-server scenario crosses a real",
    "turn boundary, driven by a scripted model, because the question there is what",
    "happens at the boundary rather than inside one tool call.",
    "",
    `**Platform scope:** this committed run executed on ${env.kernel ?? "an unrecorded platform"}.`,
    "Cancellation and zero-leftover measurements apply only to that platform. Windows",
    "phase 1 verifies only observed processes; a detached descendant can survive.",
    "",
    "## Environment",
    "",
    ...Object.entries(env).filter(([key]) => key !== "packages").map(([key, value]) => `- ${key}: \`${value}\``),
    "",
    "## The field",
    "",
    table(["Adapter", "Package tested"], keys.map((key) => [key, packages[key] ?? CELL_NA])),
    "",
    "## Adapter capabilities",
    "",
    capabilityMatrix(keys),
    "",
    "These flags describe the tool paths exercised by the adapters, not every feature of each package.",
    "",
    "## Mechanisms behind those outcomes",
    "",
    mechanismTable(results, keys),
    "",
    "## Measurements",
    "",
    "### What a user gets",
    "",
    renderSections(results, "outcome", keys),
    "",
    "### Mechanisms",
    "",
    renderSections(results, "mechanism", keys),
    "",
    "## Reading the numbers",
    "",
    "- Text bytes count adapter-returned UTF-8 text, including observed notifications. They exclude prompts, model tokens, discovery and bookkeeping. They are not billed tokens.",
    "- `readyMs` in `dev-server` includes the fixture's 1.2 s startup and, for",
    "  implementations without a readiness signal, up to one 200 ms poll interval.",
    "  The shared 1.2 s is a floor; `readyCalls` is the part that differs.",
    "- `interactive.promptVisible` and `interactive.answered` are separate on",
    "  purpose: an implementation can show the prompt in its log and still be unable",
    "  to answer it. A single yes/no would hide which half failed.",
    "- `cancel-cleanup.leakedAfter` counts live processes whose command line still",
    "  carries the scenario's marker after the cancel returns. Anything left over is",
    "  killed by the benchmark after it is counted, so the run leaves no strays.",
    "- `restart-recovery` starts the job from a child process that SIGKILLs itself,",
    "  waits for the job to finish, then opens a fresh session in the same directory.",
    "- `survival` starts the task from a child process that exits after 300 ms, then",
    "  counts the lines written over the next 2.8 s.",
    "- `barrier.timeToResultMs` includes the turn boundary for implementations with",
    "  no await: the notification has to wake a new turn before the result is",
    "  reachable. The model's own latency is not modelled, so this understates the",
    "  cost of a turn boundary rather than overstating it.",
    "- The 30 MiB test checks whether the final marker is visible. A missing marker can mean truncated logs, not necessarily a killed process. The raw killedByCap flag reflects a failed status, not a proven cause.",
    "- `retrieval.bytesReturned` is the context cost of the best available call.",
    "  Without a search, the reader reads both ends and still misses the middle.",
    "- `admission` times start only. The scenario warmup is excluded. With ten samples the nearest-rank p95 equals the maximum.",
    ...(incidents.length > 0
      ? [
          "",
          "## Process-level incidents",
          "",
          "Extensions that deliver a completion callback after the session was disposed",
          "throw inside Pi's loader. Each one is caught by the benchmark guard and",
          "recorded here; none of them aborted the run.",
          "",
          ...incidents.map((incident) => `- ${incident.kind}: ${incident.message.split("\n")[0]}`),
        ]
      : []),
    "",
  ].join("\n");
}

// ----------------------------------------------------------------------- main

if (process.argv.includes("--render-only")) {
  const saved = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as {
    env: Record<string, string>;
    partial?: boolean;
    keys: string[];
    results: ScenarioResult[];
    incidents: Incident[];
  };
  const path = saved.partial || !saved.env.packages || saved.keys.length !== IMPLS.length
    ? join(outDir, "preview.md") : join(root, "bench", "REPORT.md");
  writeFileSync(path, renderReport(saved.results, saved.env, saved.keys, saved.incidents ?? []));
  console.log(`re-rendered ${path}`);
  process.exit(0);
}

const specs = only ? IMPLS.filter((spec) => only.includes(spec.key)) : IMPLS;
if (only?.some((key) => !specs.some((spec) => spec.key === key))) throw new Error("Unknown --only key");
const keys = specs.map((spec) => spec.key);
// The recovery producers inherit the same isolated configuration.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pas-field-"));
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({
  piBetterHarness: { backgroundTasks: { executionMode: "direct" } },
}));
const env = environment();
const isolated = SCENARIOS.filter(({ key }) => key === "answer-cost" || key === "fan-out");
const shared = SCENARIOS.filter((scenario) => !isolated.includes(scenario));
const results: ScenarioResult[] = [];

for (const scenario of isolated) {
  for (const spec of specs) results.push(...await runInProcess(spec, [scenario]));
}

if (process.argv.includes("--refresh-isolated")) {
  const file = join(outDir, "results.json");
  const saved = JSON.parse(readFileSync(file, "utf8")) as {
    partial?: boolean; env: Record<string, string>; results: ScenarioResult[]; incidents: Incident[];
  };
  if (saved.partial || quick || only || ["packages", "node", "sdk", "kernel", "target"].some((key) => saved.env[key] !== env[key])) {
    throw new Error("Isolated refresh requires a matching full run");
  }
  for (const row of results) {
    const index = saved.results.findIndex((r) => r.impl === row.impl && r.scenario === row.scenario);
    if (index < 0 || row.notes.some((note) => note.startsWith("scenario threw"))) throw new Error(JSON.stringify(row));
    saved.results[index] = row;
  }
  saved.env.resampled = env.date!;
  saved.incidents.push(...takeIncidents());
  writeFileSync(file, JSON.stringify(saved, null, 2));
  writeFileSync(join(root, "bench", "REPORT.md"), renderReport(saved.results, saved.env, keys, saved.incidents));
  process.exit(0);
}

for (const spec of specs) {
  process.stderr.write(`\n== ${spec.key} (${spec.packageName})\n`);
  results.push(...(await runInProcess(spec, shared)));
}

process.stderr.write("\n== cross-process scenarios\n");
for (const spec of specs) {
  process.stderr.write(`  ${spec.key}/survival\n`);
  results.push(await survival(spec.key));
  process.stderr.write(`  ${spec.key}/restart-recovery\n`);
  results.push(await restartRecovery(spec.key));
}

const incidents = takeIncidents();
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "results.json"), JSON.stringify({ partial: quick || !!only, env, keys, results, incidents }, null, 2));
const reportPath = quick || only ? join(outDir, "preview.md") : join(root, "bench", "REPORT.md");
writeFileSync(reportPath, renderReport(results, env, keys, incidents));
console.log(`\nwrote ${join(outDir, "results.json")} and ${reportPath}`);
process.exit(0);
