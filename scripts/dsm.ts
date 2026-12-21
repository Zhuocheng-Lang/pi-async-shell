// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE_EXTENSIONS = [".ts", ".mjs", ".js"];

interface Options {
  root: string;
  format: "text" | "markdown" | "json";
  failOnCycle: boolean;
  quiet: boolean;
}

interface UnresolvedSpecifier {
  from: string;
  specifier: string;
}

interface Graph {
  nodes: string[];
  index: Map<string, number>;
  edges: number[][];
  loc: Map<string, number>;
  unresolved: UnresolvedSpecifier[];
}

interface Metrics {
  n: number;
  edges: number;
  density: number;
  propagationCost: number;
  feedbackEdges: number;
  cycles: number;
  largestComponent: number;
  depth: number;
  reach: number[];
  closure: boolean[][];
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  /^\s*import\s+["']([^"']+)["']/gm,
];

function parseArgs(): Options {
  const options: Options = { root: "src", format: "text", failOnCycle: false, quiet: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const value: string | undefined = argv[i + 1];
      if (value === undefined) throw new Error("--root needs a directory");
      options.root = value;
      i += 1;
    } else if (arg.startsWith("--root=")) {
      options.root = arg.slice("--root=".length);
    } else if (arg === "--format") {
      const value: string | undefined = argv[i + 1];
      if (value !== "text" && value !== "markdown" && value !== "json") {
        throw new Error("--format is text, markdown or json");
      }
      options.format = value;
      i += 1;
    } else if (arg.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value !== "text" && value !== "markdown" && value !== "json") {
        throw new Error("--format is text, markdown or json");
      }
      options.format = value as "text" | "markdown" | "json";
    } else if (arg === "--fail-on-cycle") {
      options.failOnCycle = true;
    } else if (arg === "--quiet") {
      options.quiet = true;
    } else {
      throw new Error(`unknown argument "${arg}"`);
    }
  }
  return options;
}

function collectFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(".d.ts")) {
        found.push(path);
      }
    }
  };
  walk(root.replace(/\/+$/, ""));
  return found.sort();
}

function parseSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.push(specifier);
      match = pattern.exec(text);
    }
  }
  return specifiers;
}

function resolveSpecifier(fromFile: string, specifier: string, known: Set<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  const candidates = [base];
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}${extension}`);
  for (const extension of SOURCE_EXTENSIONS) candidates.push(posix.join(base, `index${extension}`));
  return candidates.find((candidate) => known.has(candidate));
}

function lineCount(path: string): number {
  const text = readFileSync(join(REPO_ROOT, path), "utf8");
  return text.split("\n").length;
}

function buildGraph(root: string): Graph {
  const nodes = collectFiles(root);
  const index = new Map<string, number>(nodes.map((node, i): [string, number] => [node, i]));
  const known = new Set(nodes);
  const edges: number[][] = nodes.map((): number[] => []);
  const loc = new Map<string, number>();
  const unresolved: UnresolvedSpecifier[] = [];

  nodes.forEach((from, i) => {
    loc.set(from, lineCount(from));
    const text = readFileSync(join(REPO_ROOT, from), "utf8");
    for (const specifier of parseSpecifiers(text)) {
      const target = resolveSpecifier(from, specifier, known);
      if (target === undefined) {
        if (specifier.startsWith(".")) unresolved.push({ from, specifier });
        continue;
      }
      const j = index.get(target);
      if (j === undefined || j === i) continue;
      const list = edges[i];
      if (list !== undefined && !list.includes(j)) list.push(j);
    }
  });

  for (const list of edges) list.sort((a, b) => a - b);
  return { nodes, index, edges, loc, unresolved };
}

function stronglyConnected(graph: Graph): number[][] {
  const n = graph.nodes.length;
  const order: number[] = new Array<number>(n).fill(-1);
  const low: number[] = new Array<number>(n).fill(0);
  const onStack: boolean[] = new Array<boolean>(n).fill(false);
  const stack: number[] = [];
  const components: number[][] = [];
  let counter = 0;

  const visit = (v: number): void => {
    order[v] = counter;
    low[v] = counter;
    counter += 1;
    stack.push(v);
    onStack[v] = true;
    for (const w of graph.edges[v] ?? []) {
      const orderW = order[w] ?? -1;
      if (orderW === -1) {
        visit(w);
        low[v] = Math.min(low[v] ?? 0, low[w] ?? 0);
      } else if (onStack[w] === true) {
        low[v] = Math.min(low[v] ?? 0, orderW);
      }
    }
    if (low[v] === order[v]) {
      const component: number[] = [];
      let w = -1;
      while (w !== v) {
        const top = stack.pop();
        if (top === undefined) throw new Error("stack underflow in Tarjan");
        w = top;
        onStack[w] = false;
        component.push(w);
      }
      components.push(component.sort((a, b) => a - b));
    }
  };

  for (let v = 0; v < n; v += 1) {
    if ((order[v] ?? -1) === -1) visit(v);
  }
  return components;
}

function partition(graph: Graph, components: number[][]): number[] {
  const order = components.flat();
  if (order.length !== graph.nodes.length) throw new Error("partition lost a module");
  return order;
}

function measure(graph: Graph, order: number[], components: number[][]): Metrics {
  const n = graph.nodes.length;
  const position = new Map<number, number>(order.map((node, i): [number, number] => [node, i]));
  const edgeCount = graph.edges.reduce((sum, list) => sum + list.length, 0);

  const closure: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  for (let source = 0; source < n; source += 1) {
    const queue: number[] = [source];
    const seen = new Set<number>([source]);
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const next of graph.edges[current] ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        closure[source][next] = true;
        queue.push(next);
      }
    }
  }
  const reach = closure.map((row) => row.filter(Boolean).length);
  const propagated = closure.reduce((sum, row) => sum + row.filter(Boolean).length, 0);

  let feedbackEdges = 0;
  for (let from = 0; from < n; from += 1) {
    for (const to of graph.edges[from] ?? []) {
      if ((position.get(to) ?? 0) > (position.get(from) ?? 0)) feedbackEdges += 1;
    }
  }

  const depthOf = new Map<number, number>();
  const depth = (node: number): number => {
    const memo = depthOf.get(node);
    if (memo !== undefined) return memo;
    depthOf.set(node, 0);
    let best = 0;
    for (const next of graph.edges[node] ?? []) best = Math.max(best, 1 + depth(next));
    depthOf.set(node, best);
    return best;
  };

  return {
    n,
    edges: edgeCount,
    density: n > 1 ? edgeCount / (n * (n - 1)) : 0,
    propagationCost: n > 0 ? propagated / (n * n) : 0,
    feedbackEdges,
    cycles: components.filter((component) => component.length > 1).length,
    largestComponent: components.reduce((largest, component) => Math.max(largest, component.length), 0),
    depth: graph.nodes.reduce((largest, _node, i) => Math.max(largest, depth(i)), 0),
    reach,
    closure,
  };
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function pad(name: string, width: number): string {
  return name.length >= width ? name : name + " ".repeat(width - name.length);
}

function renderText(graph: Graph, order: number[], metrics: Metrics): string {
  const position = new Map<number, number>(order.map((node, i): [number, number] => [node, i]));
  const labels: string[] = order.map((node) => graph.nodes[node] ?? "?");
  const width = Math.max(...labels.map((label) => label.length));
  const lines: string[] = [];

  lines.push(`DSM ${labels.length} modules, ${metrics.edges} edges, density ${percent(metrics.density)}`);
  lines.push("x = row depends on column, below the diagonal. F = feedback edge, above it. . = none.");
  lines.push("");

  const digits = (value: number): string => String(value + 1).padStart(2, "0");
  lines.push(`${pad("", width)}  ${labels.map((_label, i) => digits(i)).join("")}`);
  labels.forEach((label, row) => {
    const cells = labels.map((_other, column) => {
      if (row === column) return "::";
      const source = order[row] ?? 0;
      const target = order[column] ?? 0;
      const depends = (graph.edges[source] ?? []).includes(target);
      if (!depends) return " .";
      return (position.get(target) ?? 0) > row ? " F" : " x";
    });
    lines.push(`${pad(label, width)}  ${cells.join("")}`);
  });
  lines.push("");
  lines.push(`${pad("", width)}  ${labels.map((_label, i) => digits(i)).join("")}`);
  lines.push("");

  lines.push(
    `propagation cost ${percent(metrics.propagationCost)}: the share of module pairs a change can reach. ` +
      `longest chain ${metrics.depth}. feedback edges ${metrics.feedbackEdges}. cycles ${metrics.cycles}.`,
  );
  lines.push("");
  const header = `${pad("#", 3)}  ${pad("module", width)}  ${pad("loc", 5)}  ${pad("fanout", 6)}  ${pad("fanin", 5)}  ${pad("reach", 5)}`;
  lines.push(header);
  lines.push("-".repeat(header.length));
  labels.forEach((label, i) => {
    const node = order[i] ?? 0;
    const fanout = (graph.edges[node] ?? []).length;
    let fanin = 0;
    graph.edges.forEach((list, other) => {
      if (other !== node && list.includes(node)) fanin += 1;
    });
    const loc = graph.loc.get(graph.nodes[node] ?? "") ?? 0;
    lines.push(
      `${String(i + 1).padStart(2, "0")}   ${pad(label, width)}  ${String(loc).padStart(5)}  ` +
        `${String(fanout).padStart(6)}  ${String(fanin).padStart(5)}  ${String(metrics.reach[node] ?? 0).padStart(5)}`,
    );
  });

  if (metrics.cycles > 0) {
    lines.push("");
    lines.push("cycles:");
    for (const component of measureComponents(graph)) {
      if (component.length > 1) {
        lines.push(`  ${component.map((node) => graph.nodes[node] ?? "?").join(" <-> ")}`);
      }
    }
  }

  if (graph.unresolved.length > 0) {
    lines.push("");
    lines.push(`unresolved local specifiers (${graph.unresolved.length}):`);
    for (const { from, specifier } of graph.unresolved) lines.push(`  ${from} -> ${specifier}`);
  }
  return lines.join("\n");
}

function measureComponents(graph: Graph): number[][] {
  return stronglyConnected(graph);
}

function renderMarkdown(graph: Graph, order: number[], metrics: Metrics): string {
  const position = new Map<number, number>(order.map((node, i): [number, number] => [node, i]));
  const labels: string[] = order.map((node) => graph.nodes[node] ?? "?");
  const lines: string[] = [];
  lines.push(`> ${labels.length} modules, ${metrics.edges} edges, density ${percent(metrics.density)}, ` +
    `propagation cost ${percent(metrics.propagationCost)}, ` +
    `${metrics.feedbackEdges} feedback edges, ${metrics.cycles} cycles.`);
  lines.push("");
  lines.push(`| | ${labels.map((_label, i) => i + 1).join(" | ")} |`);
  lines.push(`|---|${labels.map(() => "---").join("|")}|`);
  labels.forEach((label, row) => {
    const cells = labels.map((_other, column) => {
      if (row === column) return "\\";
      const source = order[row] ?? 0;
      const target = order[column] ?? 0;
      if (!(graph.edges[source] ?? []).includes(target)) return "";
      return (position.get(target) ?? 0) > row ? "**F**" : "x";
    });
    lines.push(`| ${row + 1}. ${label} | ${cells.join(" | ")} |`);
  });
  return lines.join("\n");
}

function renderJson(graph: Graph, order: number[], metrics: Metrics): string {
  const labels: string[] = order.map((node) => graph.nodes[node] ?? "?");
  const position = new Map<number, number>(order.map((node, i): [number, number] => [node, i]));
  return JSON.stringify(
    {
      nodes: labels,
      rows: labels.map((label, row) => ({
        module: label,
        loc: graph.loc.get(label) ?? 0,
        dependsOn: (graph.edges[order[row] ?? 0] ?? []).map((node) => graph.nodes[node] ?? "?"),
        reach: metrics.reach[order[row] ?? 0] ?? 0,
      })),
      metrics: {
        modules: metrics.n,
        edges: metrics.edges,
        density: metrics.density,
        propagationCost: metrics.propagationCost,
        feedbackEdges: metrics.feedbackEdges,
        cycles: metrics.cycles,
        largestComponent: metrics.largestComponent,
        depth: metrics.depth,
      },
      feedback: graph.edges.flatMap((list, from) =>
        list
          .filter((to) => (position.get(to) ?? 0) > (position.get(from) ?? 0))
          .map((to) => `${graph.nodes[from]} -> ${graph.nodes[to]}`),
      ),
    },
    null,
    2,
  );
}

const options = parseArgs();
const graph = buildGraph(options.root);
const components = stronglyConnected(graph);
const order = partition(graph, components);
const metrics = measure(graph, order, components);

if (options.format === "json") {
  console.log(renderJson(graph, order, metrics));
} else if (options.format === "markdown") {
  console.log(renderMarkdown(graph, order, metrics));
} else {
  console.log(renderText(graph, order, metrics));
}

if (options.failOnCycle && metrics.cycles > 0) {
  if (!options.quiet) console.error(`${metrics.cycles} cycle(s) in ${options.root}`);
  process.exitCode = 1;
}
