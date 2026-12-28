// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  analyze,
  buildReport,
  capFor,
  clip,
  countPairs,
  describeStructure,
  generated,
  inScope,
  pairKey,
  parseArgs,
  percent,
  readHistory,
  readStructure,
  readTip,
  readTracked,
  renderJson,
  renderText,
  tipOf,
} from "../scripts/cochange.ts";
import type { Commit, Options, Pair, Structure } from "../scripts/cochange.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, "scripts", "cochange.ts");

function options(overrides: Partial<Options> = {}): Options {
  return { scopes: ["src/"], format: "json", threshold: 2, maxShare: 0.3, rev: "HEAD", ...overrides };
}

function graph(overrides: Partial<Structure> = {}): Structure {
  return { available: true, nodes: new Set(), distance: new Map(), edge: new Map(), ...overrides };
}

function commit(subject: string, files: string[]): Commit {
  return { hash: subject.padEnd(40, "0").slice(0, 40), date: "2026-01-01", subject, files, renames: [] };
}

function findPair(pairs: Pair[], a: string, b: string): Pair {
  const found = pairs.filter((entry) => pairKey(entry.a, entry.b) === pairKey(a, b));
  assert.equal(found.length, 1, a + " and " + b + " should be one pair");
  return found[0] as Pair;
}

function compareCoupling(left: Pair, right: Pair): number {
  return (
    right.n - left.n || right.jaccard - left.jaccard || left.a.localeCompare(right.a) || left.b.localeCompare(right.b)
  );
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runNode(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): RunResult {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number | null; stdout?: string; stderr?: string };
    return { status: failure.status ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

function runCli(args: string[]): RunResult {
  return runNode(SCRIPT, args, ROOT);
}

type Payload = {
  rev: string;
  tip: string;
  scopes: string[];
  threshold: number;
  maxShare: number;
  structureAvailable: boolean;
  counts: {
    commits: number;
    files: number;
    multiFileCommits: number;
    droppedBySize: number;
    singleFileCommits: number;
  };
  dropped: Array<{ hash: string; subject: string; files: number }>;
  files: Array<{ file: string; commits: number; partners: number; strongest: string | null; strongestN: number }>;
  pairs: Pair[];
  dormant: Array<{ a: string; b: string; commitsA: number; commitsB: number }>;
};

function reportJson(args: string[] = []): Payload {
  const run = runCli(["--format", "json", ...args]);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as Payload;
}

function repositoryHasHead(): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface Fixture {
  root: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  hooks: string;
  git(args: string[], overrides?: NodeJS.ProcessEnv): string;
  write(relativePath: string, content: string): void;
  commit(message: string): string;
  installScript(name: string): string;
  run(args: string[]): RunResult;
}

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
  ]) {
    delete env[key];
  }
  const emptyGlobalConfig = join(root, "empty-gitconfig");
  writeFileSync(emptyGlobalConfig, "");
  return {
    ...env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "xdg"),
    LC_ALL: "C",
    LANG: "C",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyGlobalConfig,
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Cochange Fixture",
    GIT_AUTHOR_EMAIL: "cochange@example.com",
    GIT_COMMITTER_NAME: "Cochange Fixture",
    GIT_COMMITTER_EMAIL: "cochange@example.com",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

function gitConfigArgs(hooks: string): string[] {
  return [
    "-c",
    "user.name=Cochange Fixture",
    "-c",
    "user.email=cochange@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "core.hooksPath=" + hooks,
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.pager=cat",
    "-c",
    "log.showSignature=false",
    "-c",
    "color.ui=false",
    "-c",
    "init.defaultBranch=main",
  ];
}

function makeFixture(t: { after(fn: () => void): void }): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pas-cochange-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const hooks = join(root, "hooks");
  mkdirSync(repo);
  mkdirSync(hooks);
  const env = isolatedEnv(root);
  let dateTick = 0;

  const fixture: Fixture = {
    root,
    repo,
    env,
    hooks,
    git(args, overrides = {}) {
      return execFileSync("git", [...gitConfigArgs(hooks), ...args], {
        cwd: repo,
        env: { ...env, ...overrides },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
    write(relativePath, content) {
      const path = join(repo, relativePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    },
    commit(message) {
      dateTick += 1;
      const date = "2026-01-01T00:" + String(dateTick).padStart(2, "0") + ":00Z";
      fixture.git(["add", "--all"]);
      fixture.git(["commit", "--quiet", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
      return fixture.git(["rev-parse", "HEAD"]).trim();
    },
    installScript(name) {
      const target = join(repo, "scripts", name);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(ROOT, "scripts", name), target);
      return target;
    },
    run(args) {
      return runNode(join(repo, "scripts", "cochange.ts"), args, repo, env);
    },
  };

  fixture.git(["init", "--quiet"]);
  for (const [key, value] of [
    ["user.name", "Cochange Fixture"],
    ["user.email", "cochange@example.com"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
    ["core.hooksPath", hooks],
    ["core.autocrlf", "false"],
    ["core.safecrlf", "false"],
    ["core.pager", "cat"],
    ["log.showSignature", "false"],
    ["color.ui", "false"],
  ]) {
    fixture.git(["config", key, value]);
  }
  return fixture;
}

test("a pair is counted once per commit and the file counts follow the same commits", () => {
  const { perFile, perPair } = countPairs([
    ["src/a.ts", "src/b.ts"],
    ["src/a.ts", "src/b.ts"],
    ["src/a.ts", "src/c.ts"],
  ]);
  assert.equal(perFile.get("src/a.ts"), 3);
  assert.equal(perFile.get("src/b.ts"), 2);
  assert.equal(perFile.get("src/c.ts"), 1);
  assert.equal(perPair.get(pairKey("src/a.ts", "src/b.ts")), 2);
  assert.equal(perPair.get(pairKey("src/a.ts", "src/c.ts")), 1);
  assert.equal(perPair.get(pairKey("src/b.ts", "src/c.ts")), undefined);
  assert.equal(pairKey("src/b.ts", "src/a.ts"), pairKey("src/a.ts", "src/b.ts"));
});

test("P(B|A), P(A|B) and Jaccard all follow from the one count", () => {
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts"];
  const report = buildReport(
    options(),
    [commit("one", ["src/a.ts", "src/b.ts"]), commit("two", ["src/a.ts", "src/b.ts"]), commit("three", ["src/a.ts", "src/c.ts"])],
    tracked,
    graph(),
    "tip",
  );
  assert.deepEqual(report.universe, [3, 3, 0, 0]);
  const ab = findPair(report.pairs, "src/a.ts", "src/b.ts");
  assert.equal(ab.n, 2);
  assert.equal(ab.commitsA, 3);
  assert.equal(ab.commitsB, 2);
  assert.equal(ab.pBA, 2 / 3);
  assert.equal(ab.pAB, 1);
  assert.equal(ab.jaccard, 2 / 3);
  const ac = findPair(report.pairs, "src/a.ts", "src/c.ts");
  assert.equal(ac.n, 1);
  assert.equal(ac.pBA, 1 / 3);
  assert.equal(ac.pAB, 1);
  assert.equal(ac.jaccard, 1 / 3);
});

test("a file is ordered first in its pair, so the two rates never swap silently", () => {
  const report = buildReport(
    options(),
    [commit("one", ["src/b.ts", "src/a.ts"])],
    ["src/a.ts", "src/b.ts"],
    graph(),
    "tip",
  );
  const pair = report.pairs[0] as Pair;
  assert.ok(pair.a < pair.b);
  assert.equal(pair.a, "src/a.ts");
});

test("pairs are ranked by co-changes, then Jaccard, then file names", () => {
  const tracked = [
    "src/a.ts",
    "src/b.ts",
    "src/c.ts",
    "src/d.ts",
    "src/e.ts",
    "src/f.ts",
    "src/g.ts",
    "src/h.ts",
    "src/i.ts",
    "src/j.ts",
  ];
  const report = buildReport(
    options({ maxShare: 1, threshold: 1 }),
    [
      commit("one", ["src/a.ts", "src/b.ts"]),
      commit("two", ["src/a.ts", "src/b.ts"]),
      commit("three", ["src/c.ts", "src/d.ts"]),
      commit("four", ["src/c.ts", "src/d.ts"]),
      commit("five", ["src/c.ts", "src/e.ts"]),
      commit("six", ["src/g.ts", "src/h.ts"]),
      commit("seven", ["src/i.ts", "src/j.ts"]),
      commit("eight", ["src/a.ts", "src/c.ts"]),
    ],
    tracked,
    graph(),
    "tip",
  );
  assert.deepEqual(
    report.pairs.map((pair) => [pair.a, pair.b]),
    [
      ["src/a.ts", "src/b.ts"],
      ["src/c.ts", "src/d.ts"],
      ["src/g.ts", "src/h.ts"],
      ["src/i.ts", "src/j.ts"],
      ["src/c.ts", "src/e.ts"],
      ["src/a.ts", "src/c.ts"],
    ],
  );
  for (let index = 1; index < report.pairs.length; index += 1) {
    const previous = report.pairs[index - 1] as Pair;
    const current = report.pairs[index] as Pair;
    assert.ok(compareCoupling(previous, current) <= 0);
  }
  for (const pair of report.pairs) assert.ok(pair.a < pair.b);
});

test("a one-file commit is counted and makes no pair", () => {
  const report = buildReport(
    options(),
    [commit("pair", ["src/a.ts", "src/b.ts"]), commit("solo", ["src/a.ts"])],
    ["src/a.ts", "src/b.ts"],
    graph(),
    "tip",
  );
  assert.deepEqual(report.universe, [2, 1, 0, 1]);
  assert.equal(report.pairs.length, 1);
  assert.equal(report.dropped.length, 0);
});

test("a commit above the size cap is dropped instead of becoming a pair factory", () => {
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
  const report = buildReport(
    options(),
    [commit("wide", tracked.slice(0, 5)), commit("fits", tracked.slice(0, 4))],
    tracked,
    graph(),
    "tip",
  );
  assert.deepEqual(report.universe, [6, 1, 1, 0]);
  assert.deepEqual(report.dropped, [{ hash: "wide" + "0".repeat(36), subject: "wide", files: 5 }]);
  assert.equal(findPair(report.pairs, "src/a.ts", "src/d.ts").n, 1);
  assert.equal(report.pairs.some((pair) => pair.a === "src/e.ts" || pair.b === "src/e.ts"), false);
});

test("the size cap has a floor of four files and no ceiling", () => {
  assert.equal(capFor(options({ maxShare: 0.01 }), 100), 4);
  assert.equal(capFor(options({ maxShare: 0.3 }), 22), 6);
  assert.equal(capFor(options({ maxShare: 0.3 }), 10), 4);
  assert.equal(capFor(options({ maxShare: 1 }), 5), Number.POSITIVE_INFINITY);
});

test("--max-share 1 keeps the whole-tree commit", () => {
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
  const report = buildReport(options({ maxShare: 1 }), [commit("all", tracked)], tracked, graph(), "tip");
  assert.deepEqual(report.universe, [6, 1, 0, 0]);
  assert.equal(report.dropped.length, 0);
  assert.equal(report.pairs.length, 15);
  assert.equal(report.pairs[0]?.n, 1);
});

test("a generated path is recognised by its shape, not by a list of names", () => {
  for (const path of [
    "pnpm-lock.yaml",
    "bench/out/results.json",
    "bench/vendors/library.js",
    "docs/assets/logo.png",
    "node_modules/pkg/index.js",
    ".pi/async-shell/state.json",
  ]) {
    assert.equal(generated(path), true, path + " is a tool's output");
  }
  for (const path of [
    "src/extension.ts",
    "src/core/supervisor/pipe-supervisor.mjs",
    "tests/cochange.test.ts",
    "docs/adr/0009-read-change-coupling-from-the-history.md",
    "scripts/cochange.ts",
    "bench/REPORT.md",
  ]) {
    assert.equal(generated(path), false, path + " is a decision");
  }
});

test("a generated file neither pairs nor joins the file count", () => {
  const tracked = ["src/a.ts", "src/b.ts", "pnpm-lock.yaml"];
  const report = buildReport(options(), [commit("bump", tracked)], tracked, graph(), "tip");
  assert.deepEqual(report.universe, [2, 1, 0, 0]);
  assert.equal(findPair(report.pairs, "src/a.ts", "src/b.ts").n, 1);
});

test("a path that is no longer in the tree cannot make a pair", () => {
  const report = buildReport(options(), [commit("gone", ["src/a.ts", "src/removed.ts"])], ["src/a.ts"], graph(), "tip");
  assert.deepEqual(report.universe, [1, 0, 0, 1]);
  assert.equal(report.pairs.length, 0);
});

test("a scope is a path prefix and the whole tree is the empty one", () => {
  assert.equal(inScope("src/extension.ts", ["src/"]), true);
  assert.equal(inScope("tests/cochange.test.ts", ["src/"]), false);
  assert.equal(inScope("tests/cochange.test.ts", ["src/", "tests/"]), true);
  assert.equal(inScope("README.md", [""]), true);
});

test("scope prefixes filter both the universe and every commit's file list", () => {
  const tracked = ["src/a.ts", "src/b.ts", "tests/a.test.ts", "docs/note.md"];
  const commits = [
    commit("src", ["src/a.ts", "src/b.ts", "tests/a.test.ts", "docs/note.md"]),
    commit("docs", ["tests/a.test.ts", "docs/note.md"]),
  ];
  const scoped = buildReport(options({ scopes: ["src/"] }), commits, tracked, graph(), "tip");
  assert.deepEqual(scoped.universe, [2, 1, 0, 0]);
  assert.equal(scoped.pairs.length, 1);
  assert.equal(findPair(scoped.pairs, "src/a.ts", "src/b.ts").n, 1);

  const whole = buildReport(options({ scopes: [""] }), commits, tracked, graph(), "tip");
  assert.deepEqual(whole.universe, [4, 2, 0, 0]);
  assert.equal(findPair(whole.pairs, "tests/a.test.ts", "docs/note.md").n, 2);
});

function classified(): Pair[] {
  const structure = graph({
    nodes: new Set(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]),
    edge: new Map([[pairKey("src/a.ts", "src/b.ts"), ["src/b.ts", "src/a.ts"]]]),
    distance: new Map([
      [pairKey("src/a.ts", "src/b.ts"), 1],
      [pairKey("src/a.ts", "src/c.ts"), 2],
    ]),
  });
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/f.ts"];
  return buildReport(options({ maxShare: 1 }), [commit("all", tracked)], tracked, structure, "tip").pairs;
}

test("an import edge either way makes a pair structural, and names the importer", () => {
  const pair = findPair(classified(), "src/a.ts", "src/b.ts");
  assert.equal(pair.structure, "structural");
  assert.deepEqual(pair.edge, { from: "src/b.ts", to: "src/a.ts" });
  assert.equal(pair.hops, 1);
  assert.equal(describeStructure(pair), "structural, b.ts imports a.ts");
});

test("a path with no edge makes a pair indirect, and carries the hop count", () => {
  const pair = findPair(classified(), "src/a.ts", "src/c.ts");
  assert.equal(pair.structure, "indirect");
  assert.equal(pair.edge, null);
  assert.equal(pair.hops, 2);
  assert.equal(describeStructure(pair), "indirect, 2 hops apart");
});

test("two nodes the graph knows but does not connect are hidden coupling", () => {
  const pair = findPair(classified(), "src/a.ts", "src/d.ts");
  assert.equal(pair.structure, "hidden");
  assert.equal(pair.edge, null);
  assert.equal(pair.hops, null);
  assert.equal(describeStructure(pair), "hidden, no import edge");
});

test("a pair the graph never saw is outside it, not hidden", () => {
  const pair = findPair(classified(), "src/a.ts", "src/f.ts");
  assert.equal(pair.structure, "outside");
  assert.equal(pair.edge, null);
  assert.equal(pair.hops, null);
  assert.equal(describeStructure(pair), "outside the import graph");
});

test("an unreadable import graph degrades every pair to outside and says so", () => {
  const tracked = ["src/a.ts", "src/b.ts"];
  const report = buildReport(options(), [commit("one", tracked)], tracked, graph({ available: false }), "tip");
  assert.equal(report.structureAvailable, false);
  assert.equal(report.pairs[0]?.structure, "outside");
  assert.equal(report.dormant.length, 0);
  const text = renderText(report);
  assert.match(text, /Dormant structure[^\n]*\n {2}\(the import graph could not be read\)/);
});

test("the dormant section lists only import edges whose two ends changed apart", () => {
  const structure = graph({
    nodes: new Set(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]),
    edge: new Map([
      [pairKey("src/a.ts", "src/b.ts"), ["src/a.ts", "src/b.ts"]],
      [pairKey("src/b.ts", "src/c.ts"), ["src/b.ts", "src/c.ts"]],
      [pairKey("src/c.ts", "src/d.ts"), ["src/d.ts", "src/c.ts"]],
    ]),
  });
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
  const report = buildReport(
    options({ threshold: 1, maxShare: 1 }),
    [commit("pair", ["src/a.ts", "src/b.ts"]), commit("other", ["src/c.ts", "src/d.ts"])],
    tracked,
    structure,
    "tip",
  );
  assert.deepEqual(report.dormant, [{ a: "src/b.ts", b: "src/c.ts", commitsA: 1, commitsB: 1 }]);
  const text = renderText(report);
  assert.match(text, /Dormant structure/);
  assert.match(text, /src\/b\.ts \(1 commits\) -> src\/c\.ts \(1\)/);
  assert.match(text, /One end of each of these has a single commit/);
});

test("a pair is the strongest partner of every file it touches", () => {
  const report = buildReport(
    options(),
    [commit("one", ["src/a.ts", "src/b.ts"]), commit("two", ["src/a.ts", "src/b.ts"])],
    ["src/a.ts", "src/b.ts"],
    graph(),
    "tip",
  );
  assert.deepEqual(
    report.files.map((entry) => [entry.file, entry.commits, entry.partners, entry.strongest, entry.strongestN]),
    [
      ["src/a.ts", 2, 1, "src/b.ts", 2],
      ["src/b.ts", 2, 1, "src/a.ts", 2],
    ],
  );
});

test("the defaults are a text report over src/ at the threshold of two", () => {
  assert.deepEqual(parseArgs([]), { scopes: ["src/"], format: "text", threshold: 2, maxShare: 0.3, rev: "HEAD" });
});

test("--scope turns all and . into the whole tree and a bare name into a prefix", () => {
  assert.deepEqual(parseArgs(["--scope", "all"]).scopes, [""]);
  assert.deepEqual(parseArgs(["--scope", "."]).scopes, [""]);
  assert.deepEqual(parseArgs(["--scope", "src"]).scopes, ["src/"]);
  assert.deepEqual(parseArgs(["--scope", "src/"]).scopes, ["src/"]);
  assert.deepEqual(parseArgs(["--scope", "src,tests"]).scopes, ["src/", "tests/"]);
});

test("an inline value is the same option as a separate one", () => {
  assert.deepEqual(
    parseArgs(["--scope=src,tests", "--threshold=3", "--max-share=0.5", "--format=json", "--rev=HEAD~2.."]),
    parseArgs(["--scope", "src,tests", "--threshold", "3", "--max-share", "0.5", "--format", "json", "--rev", "HEAD~2.."]),
  );
});

test("an argument that cannot be honoured stops the parse instead of being ignored", () => {
  assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
  assert.throws(() => parseArgs(["-scope"]), /unknown argument/);
  assert.throws(() => parseArgs(["--threshold", "0"]), /at least 1/);
  assert.throws(() => parseArgs(["--threshold", "1.5"]), /at least 1/);
  assert.throws(() => parseArgs(["--max-share", "0"]), /positive number/);
  assert.throws(() => parseArgs(["--max-share", "-1"]), /positive number/);
  assert.throws(() => parseArgs(["--max-share", "wide"]), /positive number/);
  assert.throws(() => parseArgs(["--format", "yaml"]), /text or json/);
  assert.throws(() => parseArgs(["--scope"]), /needs a value/);
  assert.equal(parseArgs(["--threshold", "1"]).threshold, 1);
});

test("the command line exits non-zero on a rejected argument", () => {
  for (const args of [["--nope"], ["--threshold", "0"], ["--max-share", "0"], ["--format", "yaml"], ["--scope"]]) {
    const run = runCli(args);
    assert.notEqual(run.status, 0, args.join(" ") + " should exit non-zero");
    assert.equal(run.stdout, "", args.join(" ") + " should print no report");
  }
});

test("a range is read at its end and an open range ends at HEAD", () => {
  assert.equal(tipOf("HEAD"), "HEAD");
  assert.equal(tipOf("HEAD~8.."), "HEAD");
  assert.equal(tipOf("HEAD~8..HEAD"), "HEAD");
  assert.equal(tipOf("main...feature"), "feature");
  assert.equal(tipOf("HEAD~8.. "), "HEAD");
  assert.equal(tipOf(""), "HEAD");
});

test("a renamed file keeps one history under the name it carries today", (t) => {
  const fixture = makeFixture(t);
  fixture.write("src/old.ts", "export const moved = 1;\n");
  fixture.write("src/keep.ts", "export const kept = 1;\n");
  fixture.commit("feat: add the two files");

  fixture.git(["mv", "src/old.ts", "src/new.ts"]);
  fixture.write("src/keep.ts", "export const kept = 2;\n");
  fixture.commit("refactor: rename the moved file and touch the kept one");

  const commits = readHistory("HEAD", fixture.repo, fixture.env);
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[0]?.renames, [["src/old.ts", "src/new.ts"]]);
  assert.deepEqual([...(commits[0]?.files ?? [])].sort(), ["src/keep.ts", "src/new.ts"]);
  assert.deepEqual([...(commits[1]?.files ?? [])].sort(), ["src/keep.ts", "src/new.ts"]);

  const tracked = readTracked("HEAD", fixture.repo, fixture.env);
  assert.deepEqual([...tracked].sort(), ["src/keep.ts", "src/new.ts"]);

  fixture.installScript("dsm.ts");
  const report = analyze(options(), fixture.repo, fixture.env);
  assert.equal(report.structureAvailable, true);
  const pair = findPair(report.pairs, "src/keep.ts", "src/new.ts");
  assert.equal(pair.n, 2);
  assert.equal(pair.structure, "hidden");
  assert.equal(pair.edge, null);
  assert.equal(pair.hops, null);
});

test("a revision range reads the history up to its end and reports the tip commit", (t) => {
  const fixture = makeFixture(t);
  fixture.write("src/a.ts", "v1\n");
  fixture.commit("first");
  fixture.write("src/a.ts", "v2\n");
  fixture.write("src/b.ts", "v1\n");
  const second = fixture.commit("second");
  const tip = fixture.git(["rev-parse", "--short", "HEAD"]).trim();

  assert.equal(readTip("HEAD", fixture.repo, fixture.env), tip);
  assert.equal(readTip("HEAD~1..HEAD", fixture.repo, fixture.env), tip);
  assert.equal(readTip("HEAD~1..", fixture.repo, fixture.env), tip);

  const commits = readHistory("HEAD~1..HEAD", fixture.repo, fixture.env);
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.hash, second);
  assert.deepEqual([...(commits[0]?.files ?? [])].sort(), ["src/a.ts", "src/b.ts"]);

  const tracked = readTracked("HEAD~1..HEAD", fixture.repo, fixture.env);
  assert.deepEqual([...tracked].sort(), ["src/a.ts", "src/b.ts"]);

  fixture.installScript("dsm.ts");
  const report = analyze(options({ rev: "HEAD~1..HEAD" }), fixture.repo, fixture.env);
  assert.equal(report.rev, "HEAD~1..HEAD");
  assert.equal(report.tip, tip);
  assert.deepEqual(report.universe, [2, 1, 0, 0]);
  assert.equal(findPair(report.pairs, "src/a.ts", "src/b.ts").n, 1);
});

test("readHistory skips a deleted path while the report drops a generated one", (t) => {
  const fixture = makeFixture(t);
  fixture.write("src/a.ts", "a1\n");
  fixture.write("src/b.ts", "b1\n");
  fixture.write("src/gone.ts", "gone\n");
  fixture.write("pnpm-lock.yaml", "lock\n");
  fixture.commit("add files");

  fixture.git(["rm", "--quiet", "src/gone.ts"]);
  fixture.write("src/a.ts", "a2\n");
  fixture.write("src/b.ts", "b2\n");
  fixture.write("pnpm-lock.yaml", "lock2\n");
  fixture.commit("touch a and b");

  const commits = readHistory("HEAD", fixture.repo, fixture.env);
  assert.deepEqual(
    [...(commits[0]?.files ?? [])].sort(),
    ["pnpm-lock.yaml", "src/a.ts", "src/b.ts"],
  );
  const tracked = readTracked("HEAD", fixture.repo, fixture.env);
  assert.deepEqual([...tracked].sort(), ["pnpm-lock.yaml", "src/a.ts", "src/b.ts"]);

  const report = buildReport(options(), commits, tracked, graph(), "tip");
  assert.deepEqual(report.universe, [2, 2, 0, 0]);
  assert.equal(findPair(report.pairs, "src/a.ts", "src/b.ts").n, 2);
  assert.equal(report.pairs.some((pair) => pair.a === "pnpm-lock.yaml" || pair.b === "pnpm-lock.yaml"), false);
});

test("readStructure reads nodes, edges and shortest hops from the DSM payload", (t) => {
  const fixture = makeFixture(t);
  const payload = {
    nodes: ["src/a.ts", "src/b.ts", "src/c.ts"],
    rows: [
      { module: "src/a.ts", dependsOn: ["src/b.ts"] },
      { module: "src/b.ts", dependsOn: ["src/c.ts"] },
      { module: "src/c.ts", dependsOn: [] },
    ],
  };
  mkdirSync(join(fixture.repo, "scripts"), { recursive: true });
  writeFileSync(
    join(fixture.repo, "scripts", "dsm.ts"),
    "process.stdout.write(" + JSON.stringify(JSON.stringify(payload)) + ");\n",
  );

  const structure = readStructure(fixture.repo, fixture.env);
  assert.equal(structure.available, true);
  assert.deepEqual([...structure.nodes].sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.deepEqual(structure.edge.get(pairKey("src/a.ts", "src/b.ts")), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(structure.edge.get(pairKey("src/b.ts", "src/c.ts")), ["src/b.ts", "src/c.ts"]);
  assert.equal(structure.distance.get(pairKey("src/a.ts", "src/b.ts")), 1);
  assert.equal(structure.distance.get(pairKey("src/b.ts", "src/c.ts")), 1);
  assert.equal(structure.distance.get(pairKey("src/a.ts", "src/c.ts")), 2);
  assert.equal(structure.distance.size, 3);

  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts"];
  const report = buildReport(
    options({ maxShare: 1 }),
    [commit("one", ["src/a.ts", "src/b.ts"]), commit("two", ["src/a.ts", "src/c.ts"])],
    tracked,
    structure,
    "tip",
  );
  const direct = findPair(report.pairs, "src/a.ts", "src/b.ts");
  assert.equal(direct.structure, "structural");
  assert.deepEqual(direct.edge, { from: "src/a.ts", to: "src/b.ts" });
  assert.equal(direct.hops, 1);
  const indirect = findPair(report.pairs, "src/a.ts", "src/c.ts");
  assert.equal(indirect.structure, "indirect");
  assert.equal(indirect.edge, null);
  assert.equal(indirect.hops, 2);
});

test("readStructure degrades to unavailable when the DSM script fails or is unreadable", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.repo, "scripts"), { recursive: true });
  writeFileSync(join(fixture.repo, "scripts", "dsm.ts"), "process.exit(1);\n");
  const failed = readStructure(fixture.repo, fixture.env);
  assert.equal(failed.available, false);
  assert.equal(failed.nodes.size, 0);
  assert.equal(failed.distance.size, 0);
  assert.equal(failed.edge.size, 0);

  writeFileSync(join(fixture.repo, "scripts", "dsm.ts"), 'process.stdout.write("not json");\n');
  const malformed = readStructure(fixture.repo, fixture.env);
  assert.equal(malformed.available, false);
  assert.equal(malformed.nodes.size, 0);
});

test("the fixture CLI renders JSON and text deterministically and matches the exported pipeline", (t) => {
  const fixture = makeFixture(t);
  fixture.write("src/a.ts", "export const a = 1;\n");
  fixture.write("src/b.ts", 'import { a } from "./a.ts";\nexport const b = a;\n');
  fixture.write("src/gone.ts", "gone\n");
  fixture.write("pnpm-lock.yaml", "lock\n");
  fixture.commit("add files");
  fixture.git(["rm", "--quiet", "src/gone.ts"]);
  fixture.write("src/a.ts", "export const a = 2;\n");
  fixture.write("src/b.ts", 'import { a } from "./a.ts";\nexport const b = a + 1;\n');
  fixture.write("pnpm-lock.yaml", "lock2\n");
  fixture.commit("touch a and b");
  fixture.write("src/a.ts", "export const a = 3;\n");
  fixture.write("src/c.ts", "export const c = 3;\n");
  fixture.commit("touch a and c");
  fixture.write("src/a.ts", "export const a = 4;\n");
  fixture.commit("touch only a");
  fixture.installScript("dsm.ts");
  fixture.installScript("cochange.ts");

  const run = fixture.run(["--format", "json"]);
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout) as Payload;
  assert.equal(payload.rev, "HEAD");
  assert.equal(payload.tip, fixture.git(["rev-parse", "--short", "HEAD"]).trim());
  assert.deepEqual(payload.scopes, ["src/"]);
  assert.equal(payload.structureAvailable, true);
  assert.deepEqual(payload.counts, {
    commits: 4,
    files: 3,
    multiFileCommits: 3,
    droppedBySize: 0,
    singleFileCommits: 1,
  });
  assert.deepEqual(
    payload.pairs.map((pair) => [pair.a, pair.b, pair.n, pair.structure, pair.hops]),
    [
      ["src/a.ts", "src/b.ts", 2, "structural", 1],
      ["src/a.ts", "src/c.ts", 1, "hidden", null],
    ],
  );
  const firstPair = payload.pairs[0] as Pair;
  assert.equal(firstPair.pBA, 2 / 3);
  assert.equal(firstPair.pAB, 1);
  assert.equal(firstPair.jaccard, 2 / 3);
  assert.deepEqual(firstPair.edge, { from: "src/b.ts", to: "src/a.ts" });
  assert.deepEqual(payload.dormant, []);

  const text = fixture.run([]);
  assert.equal(text.status, 0, text.stderr);
  const expectedText = renderText(analyze(parseArgs([]), fixture.repo, fixture.env)) + "\n";
  assert.equal(text.stdout, expectedText);
  assert.equal(fixture.run([]).stdout, expectedText);

  const optionArgs = ["--scope", "all", "--max-share", "1", "--threshold", "1"];
  const loose = fixture.run([...optionArgs, "--format", "json"]);
  assert.equal(loose.status, 0, loose.stderr);
  assert.equal(
    loose.stdout,
    renderJson(analyze(parseArgs([...optionArgs, "--format", "json"]), fixture.repo, fixture.env)) + "\n",
  );
});

test("an empty history prints a table with no rows and no claim", () => {
  const report = buildReport(options(), [], [], graph(), "tip");
  const text = renderText(report);
  assert.match(text, /^Change coupling over 0 commits of HEAD \(tip\), scope src\/\./);
  assert.equal(text.match(/^ {2}\(none\)$/gm)?.length, 3);
  assert.doesNotMatch(text, /single commit|coincidence/);
});

test("the text report counts what it holds back and names what it excluded", () => {
  const tracked = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
  const report = buildReport(
    options(),
    [commit("wide", tracked), commit("one", ["src/a.ts", "src/b.ts"]), commit("solo", ["src/a.ts"])],
    tracked,
    graph(),
    "tip",
  );
  const text = renderText(report);
  assert.match(text, /excluded by size\./);
  assert.match(text, /Excluded by size, more than 4 of 6 files touched/);
  assert.match(text, /^ {2}wide0+ +6 files {2}wide$/m);
  assert.match(text, /\(1 below the threshold are counted, not printed\):/);
});

test("the text report names the whole-tree scope and keeps its section headers", () => {
  const report = buildReport(
    options({ scopes: [""] }),
    [commit("one", ["src/a.ts", "src/b.ts"])],
    ["src/a.ts", "src/b.ts"],
    graph(),
    "tip",
  );
  const text = renderText(report);
  assert.match(text, /^Change coupling over 1 commits of HEAD \(tip\), scope the whole tree\./);
  assert.match(text, /^ {2}n +A +B +P\(B\|A\) +P\(A\|B\) +J +structure$/m);
  assert.match(text, /^Hidden coupling, co-changed with no import edge in either direction:$/m);
  assert.match(text, /^Dormant structure, /m);
  assert.match(text, /^Per file:$/m);
});

test("a list longer than the section limit defers to --format json", () => {
  const tracked: string[] = [];
  const commits: Commit[] = [];
  const nodes = new Set<string>();
  const edge = new Map<string, [string, string]>();
  for (let index = 0; index < 25; index += 1) {
    const left = "src/p" + String(index) + ".ts";
    const right = "src/q" + String(index) + ".ts";
    tracked.push(left, right);
    nodes.add(left);
    nodes.add(right);
    commits.push(commit("pair " + String(index), [left, right]));

    edge.set(pairKey(left, "src/q" + String((index + 1) % 25) + ".ts"), [left, "src/q" + String((index + 1) % 25) + ".ts"]);
  }
  const report = buildReport(options(), commits, tracked, graph({ nodes, edge }), "tip");
  assert.equal(report.pairs.length, 25);
  assert.equal(report.dormant.length, 25);
  const text = renderText(report);
  assert.equal(text.match(/and 5 more, all in --format json/g)?.length, 2);
  assert.match(text, /Every one of these is a single commit\. 25 commits cannot separate a rule from a coincidence/);
});

test("the JSON payload carries every pair and leaves the cut to the caller", () => {
  const report = buildReport(
    options(),
    [commit("one", ["src/a.ts", "src/b.ts"])],
    ["src/a.ts", "src/b.ts"],
    graph(),
    "tip",
  );
  const payload = JSON.parse(renderJson(report)) as Payload;
  assert.deepEqual(Object.keys(payload), [
    "rev",
    "tip",
    "scopes",
    "threshold",
    "maxShare",
    "structureAvailable",
    "counts",
    "dropped",
    "files",
    "pairs",
    "dormant",
  ]);
  assert.deepEqual(Object.keys(payload.counts), [
    "commits",
    "files",
    "multiFileCommits",
    "droppedBySize",
    "singleFileCommits",
  ]);
  assert.equal(payload.pairs.length, 1);
  assert.equal(payload.pairs[0]?.n, 1);
  assert.doesNotMatch(renderText(report), /src\/a\.ts +src\/b\.ts/);
});

test("percent and clip keep a value inside its column", () => {
  assert.equal(percent(2 / 3), "66.7%");
  assert.equal(percent(1), "100.0%");
  assert.equal(percent(0), "0.0%");
  assert.equal(clip("abc", 4), "abc");
  assert.equal(clip("abcdef", 4), "abc…");
  assert.equal(clip("abcdef", 4).length, 4);
});

test("importing the report prints nothing", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", "import " + JSON.stringify(pathToFileURL(SCRIPT).href) + ";"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(output, "");
});

test("the report on this repository obeys its own contract", (t) => {
  if (!repositoryHasHead()) {
    t.skip("the checkout has no readable git history");
    return;
  }
  const payload = reportJson();
  assert.equal(payload.rev, "HEAD");
  assert.deepEqual(payload.scopes, ["src/"]);
  assert.equal(typeof payload.tip, "string");
  assert.ok(payload.tip.length > 0);
  assert.equal(typeof payload.structureAvailable, "boolean");
  for (const value of Object.values(payload.counts)) {
    assert.ok(Number.isInteger(value) && value >= 0);
  }
  assert.ok(
    payload.counts.multiFileCommits + payload.counts.droppedBySize + payload.counts.singleFileCommits <=
      payload.counts.commits,
  );

  const cap = Math.max(4, Math.floor(payload.counts.files * payload.maxShare));
  for (const dropped of payload.dropped) {
    assert.ok(dropped.files > cap, dropped.subject + " was wider than the cap");
    assert.equal(typeof dropped.hash, "string");
    assert.equal(typeof dropped.subject, "string");
  }

  const fileCommits = new Map<string, number>();
  for (const entry of payload.files) {
    assert.equal(typeof entry.file, "string");
    assert.ok(Number.isInteger(entry.commits) && entry.commits >= 0);
    assert.ok(Number.isInteger(entry.partners) && entry.partners >= 0);
    if (entry.partners === 0) {
      assert.equal(entry.strongest, null);
      assert.equal(entry.strongestN, 0);
    } else {
      assert.equal(typeof entry.strongest, "string");
      assert.ok(entry.strongestN > 0);
    }
    assert.equal(fileCommits.has(entry.file), false);
    fileCommits.set(entry.file, entry.commits);
  }
  for (let index = 1; index < payload.files.length; index += 1) {
    const previous = payload.files[index - 1]!;
    const current = payload.files[index]!;
    assert.ok(
      previous.commits > current.commits ||
        (previous.commits === current.commits && previous.file.localeCompare(current.file) <= 0),
    );
  }

  const structure = readStructure(ROOT);
  assert.equal(payload.structureAvailable, structure.available);
  assert.equal(structure.available, true);

  const pairKeys = new Set<string>();
  for (const pair of payload.pairs) {
    assert.ok(pair.a < pair.b, "a pair is keyed in one order: " + pair.a + " and " + pair.b);
    assert.ok(Number.isInteger(pair.n) && pair.n >= 1);
    assert.ok(pair.commitsA >= pair.n && pair.commitsB >= pair.n);
    assert.equal(pair.pBA, pair.n / pair.commitsA);
    assert.equal(pair.pAB, pair.n / pair.commitsB);
    assert.equal(pair.jaccard, pair.n / (pair.commitsA + pair.commitsB - pair.n));
    assert.ok(pair.jaccard > 0 && pair.jaccard <= 1);

    const key = pairKey(pair.a, pair.b);
    assert.equal(pairKeys.has(key), false);
    pairKeys.add(key);

    const expected = structure.edge.has(key)
      ? "structural"
      : structure.distance.has(key)
        ? "indirect"
        : structure.nodes.has(pair.a) && structure.nodes.has(pair.b)
          ? "hidden"
          : "outside";
    assert.equal(pair.structure, expected);
    const edge = structure.edge.get(key) ?? null;
    assert.deepEqual(pair.edge, edge === null ? null : { from: edge[0], to: edge[1] });
    assert.equal(pair.hops, structure.distance.get(key) ?? null);
    if (pair.structure === "structural") {
      assert.notEqual(pair.edge, null);
      assert.equal(pair.hops, 1);
    } else {
      assert.equal(pair.edge, null);
    }
    if (pair.structure === "indirect") assert.ok((pair.hops ?? 0) > 1);
    if (pair.structure === "hidden" || pair.structure === "outside") assert.equal(pair.hops, null);
  }
  for (let index = 1; index < payload.pairs.length; index += 1) {
    const previous = payload.pairs[index - 1] as Pair;
    const current = payload.pairs[index] as Pair;
    assert.ok(compareCoupling(previous, current) <= 0);
  }

  for (const entry of payload.dormant) {
    const key = pairKey(entry.a, entry.b);
    assert.equal(pairKeys.has(key), false);
    assert.ok(structure.edge.has(key));
    assert.equal(entry.commitsA, fileCommits.get(entry.a));
    assert.equal(entry.commitsB, fileCommits.get(entry.b));
    assert.ok(entry.commitsA >= 1 && entry.commitsB >= 1);
  }
  for (let index = 1; index < payload.dormant.length; index += 1) {
    const previous = payload.dormant[index - 1]!;
    const current = payload.dormant[index]!;
    assert.ok(
      previous.a.localeCompare(current.a) < 0 ||
        (previous.a.localeCompare(current.a) === 0 && previous.b.localeCompare(current.b) <= 0),
    );
  }
});
