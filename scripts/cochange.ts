// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const GENERATED: RegExp[] = [
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)bench\/out\//,
  /(^|\/)bench\/vendors\//,
  /(^|\/)docs\/assets\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.pi\//,
];

const RECORD = "@@";






export interface Commit {
  hash: string;
  date: string;
  subject: string;
  files: string[];
  renames: Array<[string, string]>;
}

export interface Options {
  scopes: string[];
  format: "text" | "json";
  threshold: number;
  maxShare: number;
  rev: string;
}

export interface Structure {
  available: boolean;
  nodes: Set<string>;
  distance: Map<string, number>;
  edge: Map<string, [string, string]>;
}

export interface Pair {
  a: string;
  b: string;
  n: number;
  commitsA: number;
  commitsB: number;
  pBA: number;
  pAB: number;
  jaccard: number;
  structure: "structural" | "indirect" | "hidden" | "outside";
  edge: { from: string; to: string } | null;
  hops: number | null;
}

export interface Report {
  options: Options;
  rev: string;
  tip: string;
  structureAvailable: boolean;
  commits: number;
  universe: number[];
  dropped: Array<{ hash: string; subject: string; files: number }>;
  files: Array<{ file: string; commits: number; partners: number; strongest: string | null; strongestN: number }>;
  pairs: Pair[];
  dormant: Array<{ a: string; b: string; commitsA: number; commitsB: number }>;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = { scopes: ["src/"], format: "text", threshold: 2, maxShare: 0.3, rev: "HEAD" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const value = (name: string): string => {
      if (inline !== undefined) return inline;
      const next: string | undefined = argv[i + 1];
      if (next === undefined) throw new Error(name + " needs a value");
      i += 1;
      return next;
    };
    if (flag === "--scope") {
      options.scopes = scopesOf(value("--scope"));
    } else if (flag === "--format") {
      options.format = formatOf(value("--format"));
    } else if (flag === "--threshold") {
      options.threshold = count("--threshold", value("--threshold"));
    } else if (flag === "--max-share") {
      options.maxShare = shareOf(value("--max-share"));
    } else if (flag === "--rev") {
      options.rev = value("--rev");
    } else {
      throw new Error('unknown argument "' + arg + '"');
    }
  }
  return options;
}

function scopesOf(raw: string): string[] {
  return raw.split(",").map((entry) => {
    if (entry === "all" || entry === ".") return "";
    return entry.endsWith("/") ? entry : entry + "/";
  });
}

function formatOf(raw: string): "text" | "json" {
  if (raw !== "text" && raw !== "json") throw new Error("--format is text or json");
  return raw as "text" | "json";
}

function shareOf(raw: string): number {
  const share = Number(raw);
  if (!Number.isFinite(share) || share <= 0) throw new Error("--max-share is a positive number");
  return share;
}

export function count(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(name + " is a whole number of at least 1");
  return value;
}

export function tipOf(rev: string): string {
  const parts = rev.split(/\.{2,3}/);
  const last = (parts[parts.length - 1] ?? "").trim();
  return last === "" ? "HEAD" : last;
}

function git(args: string[], cwd = REPO_ROOT, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function readTip(rev: string, cwd = REPO_ROOT, env?: NodeJS.ProcessEnv): string {
  return git(["rev-parse", "--short", tipOf(rev)], cwd, env).trim();
}

export function readHistory(rev: string, cwd = REPO_ROOT, env?: NodeJS.ProcessEnv): Commit[] {
  const format = "--format=" + RECORD + "%H|%ad|%s";
  const output = git(["log", rev, "--no-merges", "--name-status", "-M", "--date=short", format], cwd, env);
  const commits: Commit[] = [];
  let current: Commit | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith(RECORD)) {
      const [hash, date, ...rest] = line.slice(RECORD.length).split("|");
      current = { hash: hash ?? "", date: date ?? "", subject: rest.join("|"), files: [], renames: [] };
      commits.push(current);
      continue;
    }
    if (line.trim() === "" || current === null) continue;
    const [status, first, second]: Array<string | undefined> = line.split("\t");
    if (status === undefined || first === undefined) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      if (second === undefined) continue;
      current.files.push(second);
      if (status.startsWith("R")) current.renames.push([first, second]);
    } else if (status !== "D") {
      current.files.push(first);
    }
  }
  return resolveRenames(commits);
}

function resolveRenames(commits: Commit[]): Commit[] {
  for (const commit of commits) commit.files = [...new Set(commit.files)];

  const alias = new Map<string, string>();
  for (const commit of commits) {
    for (const [from, to] of commit.renames) {
      const survivor = alias.get(to) ?? to;
      if (survivor !== from) alias.set(from, survivor);
    }
  }
  for (const commit of commits) commit.files = [...new Set(commit.files.map((file) => alias.get(file) ?? file))];
  return commits;
}

export function readTracked(rev: string, cwd = REPO_ROOT, env?: NodeJS.ProcessEnv): string[] {
  return git(["ls-tree", "-r", "--name-only", tipOf(rev)], cwd, env)
    .split("\n")
    .filter((line) => line !== "");
}

export function inScope(file: string, scopes: string[]): boolean {
  return scopes.some((prefix) => prefix === "" || file.startsWith(prefix));
}

export function generated(file: string): boolean {
  return GENERATED.some((pattern) => pattern.test(file));
}

export function readStructure(root = REPO_ROOT, env?: NodeJS.ProcessEnv): Structure {
  const structure: Structure = {
    available: false,
    nodes: new Set<string>(),
    distance: new Map<string, number>(),
    edge: new Map<string, [string, string]>(),
  };
  let output: string;
  try {
    output = execFileSync(process.execPath, [join(root, "scripts", "dsm.ts"), "--format", "json"], {
      cwd: root,
      env,
      encoding: "utf8",
    });
  } catch {
    return structure;
  }
  let payload: { nodes: string[]; rows: Array<{ module: string; dependsOn: string[] }> };
  try {
    payload = JSON.parse(output);
  } catch {
    return structure;
  }
  structure.available = true;
  for (const node of payload.nodes) structure.nodes.add(node);
  const out = new Map<string, Set<string>>(
    payload.nodes.map((node): [string, Set<string>] => [node, new Set<string>()]),
  );
  for (const row of payload.rows) {
    for (const dependency of row.dependsOn) {
      out.get(row.module)?.add(dependency);
      structure.edge.set(pairKey(row.module, dependency), [row.module, dependency]);
    }
  }
  for (const source of payload.nodes) {
    const hops = new Map<string, number>([[source, 0]]);
    const queue: string[] = [source];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const next of out.get(current) ?? []) {
        if (hops.has(next)) continue;
        hops.set(next, (hops.get(current) ?? 0) + 1);
        queue.push(next);
      }
    }
    for (const [target, distance] of hops) {
      if (target === source) continue;
      const key = pairKey(source, target);
      const known = structure.distance.get(key);
      if (known === undefined || distance < known) structure.distance.set(key, distance);
    }
  }
  return structure;
}

export function pairKey(a: string, b: string): string {
  const [first, second] = a < b ? [a, b] : [b, a];
  return first + "\u0000" + second;
}

export function countPairs(kept: string[][]): { perFile: Map<string, number>; perPair: Map<string, number> } {
  const perFile = new Map<string, number>();
  const perPair = new Map<string, number>();
  for (const files of kept) {
    for (const file of files) perFile.set(file, (perFile.get(file) ?? 0) + 1);
    for (let i = 0; i < files.length; i += 1) {
      for (let j = i + 1; j < files.length; j += 1) {
        const key = pairKey(files[i] ?? "", files[j] ?? "");
        perPair.set(key, (perPair.get(key) ?? 0) + 1);
      }
    }
  }
  return { perFile, perPair };
}

export function capFor(options: Options, scopeFiles: number): number {
  if (options.maxShare >= 1) return Number.POSITIVE_INFINITY;
  return Math.max(4, Math.floor(scopeFiles * options.maxShare));
}

function countedFiles(commit: Commit, options: Options, known: Set<string>): string[] {
  return commit.files.filter((file) => inScope(file, options.scopes) && !generated(file) && known.has(file));
}

function partition(
  commits: Commit[],
  options: Options,
  known: Set<string>,
  cap: number,
): { kept: string[][]; dropped: Report["dropped"]; singles: number } {
  const dropped: Report["dropped"] = [];
  const kept: string[][] = [];
  let singles = 0;
  for (const commit of commits) {
    const files = countedFiles(commit, options, known);
    if (files.length < 2) {
      if (files.length === 1) singles += 1;
      continue;
    }
    if (files.length > cap) {
      dropped.push({ hash: commit.hash, subject: commit.subject, files: files.length });
      continue;
    }
    kept.push(files);
  }
  return { kept, dropped, singles };
}

function classify(key: string, a: string, b: string, structure: Structure): Pair["structure"] {
  if (structure.edge.has(key)) return "structural";
  if (structure.distance.has(key)) return "indirect";
  if (structure.nodes.has(a) && structure.nodes.has(b)) return "hidden";
  return "outside";
}

function byCoupling(left: Pair, right: Pair): number {
  return (
    right.n - left.n || right.jaccard - left.jaccard || left.a.localeCompare(right.a) || left.b.localeCompare(right.b)
  );
}

function splitKey(key: string): [string, string] {
  return key.split("\u0000") as [string, string];
}

function buildPairs(perPair: Map<string, number>, perFile: Map<string, number>, structure: Structure): Pair[] {
  const pairs: Pair[] = [];
  for (const [key, n] of perPair) {
    const [a, b] = splitKey(key);
    const commitsA = perFile.get(a) ?? 0;
    const commitsB = perFile.get(b) ?? 0;
    const imports = structure.edge.get(key) ?? null;
    pairs.push({
      a,
      b,
      n,
      commitsA,
      commitsB,
      pBA: n / commitsA,
      pAB: n / commitsB,
      jaccard: n / (commitsA + commitsB - n),
      structure: classify(key, a, b, structure),
      edge: imports === null ? null : { from: imports[0], to: imports[1] },
      hops: structure.distance.get(key) ?? null,
    });
  }
  pairs.sort(byCoupling);
  return pairs;
}

function buildDormant(
  perPair: Map<string, number>,
  perFile: Map<string, number>,
  structure: Structure,
): Report["dormant"] {
  const dormant: Report["dormant"] = [];
  for (const key of structure.edge.keys()) {
    if (perPair.has(key)) continue;
    const [a, b] = splitKey(key);
    const commitsA = perFile.get(a);
    const commitsB = perFile.get(b);
    if (commitsA === undefined || commitsB === undefined) continue;
    dormant.push({ a, b, commitsA, commitsB });
  }
  dormant.sort((left, right) => left.a.localeCompare(right.a) || left.b.localeCompare(right.b));
  return dormant;
}

function buildFiles(perFile: Map<string, number>, pairs: Pair[]): Report["files"] {
  const files: Report["files"] = [];
  for (const [file, touched] of perFile) {
    const partners = pairs.filter((pair) => pair.a === file || pair.b === file);
    let best: Pair | null = null;
    for (const pair of partners) if (best === null || pair.n > best.n) best = pair;
    files.push({
      file,
      commits: touched,
      partners: partners.length,
      strongest: best === null ? null : best.a === file ? best.b : best.a,
      strongestN: best === null ? 0 : best.n,
    });
  }
  files.sort((left, right) => right.commits - left.commits || left.file.localeCompare(right.file));
  return files;
}

export function buildReport(
  options: Options,
  commits: Commit[],
  tracked: string[],
  structure: Structure,
  tip: string,
): Report {
  const known = new Set(tracked);
  const universe = tracked.filter((file) => inScope(file, options.scopes) && !generated(file));
  const { kept, dropped, singles } = partition(commits, options, known, capFor(options, universe.length));
  const { perFile, perPair } = countPairs(kept);
  const pairs = buildPairs(perPair, perFile, structure);
  return {
    options,
    rev: options.rev,
    tip,
    structureAvailable: structure.available,
    commits: commits.length,
    universe: [universe.length, kept.length, dropped.length, singles],
    dropped,
    files: buildFiles(perFile, pairs),
    pairs,
    dormant: buildDormant(perPair, perFile, structure),
  };
}

const SECTION_LIMIT = 20;

export function percent(value: number): string {
  return (value * 100).toFixed(1) + "%";
}

function base(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1);
}

export function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export function clip(text: string, width: number): string {
  return text.length <= width ? text : text.slice(0, width - 1) + "…";
}

export function describeStructure(pair: Pair): string {
  if (pair.structure === "structural") {
    return pair.edge === null ? "structural" : "structural, " + base(pair.edge.from) + " imports " + base(pair.edge.to);
  }
  if (pair.structure === "indirect") return "indirect, " + String(pair.hops) + " hops apart";
  if (pair.structure === "hidden") return "hidden, no import edge";
  return "outside the import graph";
}

function scopeLabel(scopes: string[]): string {
  return scopes.map((scope) => (scope === "" ? "the whole tree" : scope)).join(", ");
}

function renderHead(report: Report): string[] {
  const [scopeFiles, kept, dropped, singles] = report.universe;
  return [
    "Change coupling over " + String(report.commits) + " commits of " + report.rev + " (" + report.tip + "), scope " +
      scopeLabel(report.options.scopes) + ".",
    String(scopeFiles) + " files in scope: " + String(kept) + " commits with two or more of them, " +
      String(singles) + " with one, " + String(dropped) + " excluded by size.",
  ];
}

function renderDropped(report: Report, scopeFiles: number): string[] {
  if (report.dropped.length === 0) return [];
  const lines = [
    "",
    "Excluded by size, more than " + String(capFor(report.options, scopeFiles)) + " of " + String(scopeFiles) +
      " files touched (--max-share 1 keeps them):",
  ];
  for (const commit of report.dropped) {
    lines.push("  " + commit.hash.slice(0, 12) + "  " + String(commit.files).padStart(3) + " files  " + commit.subject);
  }
  return lines;
}

function pairWidth(pairs: Pair[]): number {
  return Math.min(48, Math.max(12, ...pairs.map((pair) => Math.max(pair.a.length, pair.b.length))));
}

function pairRow(pair: Pair, width: number): string {
  return (
    "  " + pad(String(pair.n), 2) + "  " + pad(clip(pair.a, width), width) + "  " +
    pad(clip(pair.b, width), width) + "  " + pad(percent(pair.pBA), 6) + "  " +
    pad(percent(pair.pAB), 6) + "  " + pad(pair.jaccard.toFixed(2), 5) + "  " + describeStructure(pair)
  );
}

function renderPairs(report: Report): string[] {
  const width = pairWidth(report.pairs);
  const suppressed = report.pairs.filter((pair) => pair.n < report.options.threshold).length;
  const header =
    "  " + pad("n", 2) + "  " + pad("A", width) + "  " + pad("B", width) + "  " +
    pad("P(B|A)", 6) + "  " + pad("P(A|B)", 6) + "  " + pad("J", 5) + "  structure";
  const printed = report.pairs.filter((pair) => pair.n >= report.options.threshold);
  const lines = [
    "",
    "Pairs with at least " + String(report.options.threshold) + " co-changes" +
      (suppressed > 0 ? " (" + String(suppressed) + " below the threshold are counted, not printed)" : "") + ":",
    "",
    header,
    "  " + "-".repeat(header.length - 2),
  ];
  if (printed.length === 0) lines.push("  (none)");
  for (const pair of printed) lines.push(pairRow(pair, width));
  return lines;
}

function hiddenRow(pair: Pair): string {
  const distance =
    pair.structure === "indirect"
      ? String(pair.hops) + " hops apart in the import graph"
      : "disconnected in the import graph";
  return "  " + String(pair.n) + "  " + pair.a + " x " + pair.b + "  " + distance + ", J " + pair.jaccard.toFixed(2);
}

function renderHidden(report: Report): string[] {
  const hidden = report.pairs.filter((pair) => pair.structure === "hidden" || pair.structure === "indirect");
  const lines = ["", "Hidden coupling, co-changed with no import edge in either direction:"];
  if (hidden.length === 0) lines.push("  (none)");
  for (const pair of hidden.slice(0, SECTION_LIMIT)) lines.push(hiddenRow(pair));
  if (hidden.length > SECTION_LIMIT) {
    lines.push("  and " + String(hidden.length - SECTION_LIMIT) + " more, all in --format json");
  }
  if (hidden.length > 0 && hidden.every((pair) => pair.n < 3)) {
    lines.push(
      "  Every one of these is a single commit. " + String(report.universe[1]) +
        " commits cannot separate a rule from a coincidence, so read them as a hypothesis.",
    );
  }
  return lines;
}

function renderDormant(report: Report): string[] {
  const lines = ["", "Dormant structure, an import edge whose two ends the kept commits changed, never together:"];
  if (!report.structureAvailable) lines.push("  (the import graph could not be read)");
  else if (report.dormant.length === 0) lines.push("  (none)");
  for (const entry of report.dormant.slice(0, SECTION_LIMIT)) {
    lines.push(
      "  " + entry.a + " (" + String(entry.commitsA) + " commits) -> " + entry.b + " (" + String(entry.commitsB) + ")",
    );
  }
  if (report.dormant.length > SECTION_LIMIT) {
    lines.push("  and " + String(report.dormant.length - SECTION_LIMIT) + " more, all in --format json");
  }
  if (report.dormant.length > 0 && report.dormant.every((entry) => Math.min(entry.commitsA, entry.commitsB) < 2)) {
    lines.push("  One end of each of these has a single commit, and one observation cannot show independence.");
  }
  return lines;
}

function renderFiles(report: Report): string[] {
  const width = Math.min(44, Math.max(12, ...report.files.map((entry) => entry.file.length)));
  const lines = [
    "",
    "Per file:",
    "",
    "  " + pad("file", width) + "  " + pad("commits", 7) + "  " + pad("partners", 8) + "  strongest",
    "  " + "-".repeat(width) + "  -------  --------  ---------",
  ];
  for (const entry of report.files) {
    const strongest = entry.strongest === null ? "-" : entry.strongest + " (" + String(entry.strongestN) + ")";
    lines.push(
      "  " + pad(clip(entry.file, width), width) + "  " + pad(String(entry.commits), 7) + "  " +
        pad(String(entry.partners), 8) + "  " + strongest,
    );
  }
  return lines;
}

export function renderText(report: Report): string {
  return [
    ...renderHead(report),
    ...renderDropped(report, report.universe[0]),
    ...renderPairs(report),
    ...renderHidden(report),
    ...renderDormant(report),
    ...renderFiles(report),
  ].join("\n");
}

export function renderJson(report: Report): string {
  const [scopeFiles, kept, dropped, singles] = report.universe;
  return JSON.stringify(
    {
      rev: report.rev,
      tip: report.tip,
      scopes: report.options.scopes,
      threshold: report.options.threshold,
      maxShare: report.options.maxShare,
      structureAvailable: report.structureAvailable,
      counts: {
        commits: report.commits,
        files: scopeFiles,
        multiFileCommits: kept,
        droppedBySize: dropped,
        singleFileCommits: singles,
      },
      dropped: report.dropped,
      files: report.files,
      pairs: report.pairs,
      dormant: report.dormant,
    },
    null,
    2,
  );
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isEntryPoint(): boolean {
  const entry: string | undefined = process.argv[1];
  if (entry === undefined) return false;
  return real(entry) === real(fileURLToPath(import.meta.url));
}

export function analyze(options: Options, root = REPO_ROOT, env?: NodeJS.ProcessEnv): Report {
  const commits = readHistory(options.rev, root, env);
  const tracked = readTracked(options.rev, root, env);
  const structure = readStructure(root, env);
  return buildReport(options, commits, tracked, structure, readTip(options.rev, root, env));
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const report = analyze(options);
  console.log(options.format === "json" ? renderJson(report) : renderText(report));
}

if (isEntryPoint()) main();
