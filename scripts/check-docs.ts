// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DESIGN = join(ROOT, "docs", "design");
const DESIGN_ZH = join(DESIGN, "zh-CN");
const NOTES = join(ROOT, "docs", "implementation-notes.md");
const TESTS = join(ROOT, "tests");
const EXTENSION = join(ROOT, "src", "extension.ts");
const PACKAGE = join(ROOT, "package.json");

const HISTORICAL = "<!-- historical -->";

const EXTERNAL_DOCS = new Set([
  "background-task-runtime.md",
  "docs/concepts/completion-delivery.md",
  "docs/codemode.md",
  ".instructions.md",
  "packages/durable/README.md",
]);

const RENAMED_DOCS = new Set([
  "00-overview.md",
  "01-ecosystem-survey-and-value.md",
  "02-execution-model-and-primitives.md",
  "03-carrier-and-runtime-architecture.md",
  "04-durability-and-containment.md",
]);

const RETIRED_TOOLS = new Set(["shell_attach"]);

const FENCE = /^ {0,3}([\x60~]{3,})(.*)$/;
const INLINE_CODE = /[\x60]([^\x60\n]+)[\x60]/g;
const DOC_CITATION = /[\x60]([^\x60\n]*\.md)[\x60]/g;
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/;
const HEADING_NUMBER = /^(\d+(?:\.\d+)*[a-z]?)\.?(?:\s|$)/;
const SECTION_REF = /§(\d+(?:\.\d+)*[a-z]?)/g;
const RULE_REF = /\b([RC])(\d{1,2})\b/g;
const PRERELEASE = /(?<![@\w.])0\.\d+\.\d+-(?:alpha|beta|rc)\.\d+/g;
const TEST_DECLARATION = /^test\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\x60([^\x60]*)\x60)/gm;

interface Frontmatter {
  kind: string;
  applies_to: string;
  tracks: string[];
}

interface Doc {
  path: string;
  rel: string;
  lines: string[];
  fences: string[];
  front: Frontmatter | null;
  narrative: boolean;
}

interface Failure {
  where: string;
  message: string;
}

const read = (path: string): string => readFileSync(path, "utf8");

const isLocalPath = (name: string): boolean =>
  name.startsWith("/") ||
  name.startsWith("~/") ||
  name.startsWith(".pi/") ||
  name.startsWith("bench/out/");

const isTemplateCitation = (name: string): boolean => /[<>]/.test(name);

function resolveCitation(doc: Doc, name: string): string | undefined {
  if (isLocalPath(name) || EXTERNAL_DOCS.has(name) || RENAMED_DOCS.has(name)) return undefined;
  for (const root of [dirname(doc.path), ROOT, join(ROOT, "docs"), DESIGN]) {
    const candidate = join(root, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function parseFrontmatter(raw: string[]): { front: Frontmatter | null; endLine: number; error: string | null } {
  if (raw.length === 0 || raw[0].trim() !== "---") {
    return { front: null, endLine: -1, error: "no frontmatter: the file must open with a --- line" };
  }
  let end = -1;
  for (let index = 1; index < raw.length; index += 1) {
    if (raw[index].trim() === "---") {
      end = index;
      break;
    }
  }
  if (end === -1) return { front: null, endLine: -1, error: "unterminated frontmatter" };

  const fields = new Map<string, string | string[]>();
  let listKey: string | null = null;
  for (let index = 1; index < end; index += 1) {
    const line = raw[index];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const existing = fields.get(listKey);
      if (Array.isArray(existing)) existing.push(item[1].trim());
      continue;
    }
    const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    if (pair[2].trim() === "") {
      fields.set(pair[1], []);
      listKey = pair[1];
    } else {
      fields.set(pair[1], pair[2].trim().replace(/^["'](.*)["']$/, "$1"));
      listKey = null;
    }
  }

  const kind = fields.get("kind");
  const appliesTo = fields.get("applies_to");
  const tracks = fields.get("tracks");
  return {
    front: {
      kind: typeof kind === "string" ? kind : "",
      applies_to: typeof appliesTo === "string" ? appliesTo : "",
      tracks: Array.isArray(tracks) ? tracks : [],
    },
    endLine: end,
    error: null,
  };
}

function stripFences(lines: string[]): { lines: string[]; fences: string[] } {
  const kept: string[] = [];
  const fences: string[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of lines) {
    const fence = FENCE.exec(line);
    if (open) {
      if (fence && fence[1][0] === open.char && fence[1].length >= open.length && fence[2].trim() === "") {
        open = null;
      }
      kept.push("");
      continue;
    }
    if (fence) {
      open = { char: fence[1][0], length: fence[1].length };
      fences.push(fence[2].trim());
      kept.push("");
      continue;
    }
    kept.push(line);
  }
  return { lines: kept, fences };
}

function loadDoc(path: string, rel: string, narrative = false): Doc {
  const raw = read(path).split("\n");
  const { front, endLine } = parseFrontmatter(raw);
  const body = raw.map((line, index) => (index <= endLine ? "" : line));
  const { lines, fences } = stripFences(body);
  return { path, rel, lines, fences, front, narrative };
}

function isCodeIdent(span: string): boolean {
  if (!/^[\x21-\x7E]+$/.test(span)) return false;
  if (/^[a-z]+$/.test(span)) return false;
  return true;
}

function headingNumbers(doc: Doc): Map<string, number[]> {
  const numbers = new Map<string, number[]>();
  doc.lines.forEach((line, index) => {
    const heading = HEADING.exec(line);
    if (!heading) return;
    const numbered = HEADING_NUMBER.exec(heading[2]);
    if (!numbered) return;
    const seen = numbers.get(numbered[1]);
    if (seen) seen.push(index + 1);
    else numbers.set(numbered[1], [index + 1]);
  });
  return numbers;
}

function headingSkeleton(doc: Doc): string[] {
  const skeleton: string[] = [];
  for (const line of doc.lines) {
    const heading = HEADING.exec(line);
    if (!heading) continue;
    const numbered = HEADING_NUMBER.exec(heading[2]);
    skeleton.push(heading[1].length + ":" + (numbered ? numbered[1] : "-"));
  }
  return skeleton;
}

function codeIdents(doc: Doc): string[] {
  const spans = new Set<string>();
  for (const line of doc.lines) {
    for (const match of line.matchAll(INLINE_CODE)) {
      if (isCodeIdent(match[1])) spans.add(match[1]);
    }
  }
  return [...spans].sort();
}

function tableShape(doc: Doc): number[] {
  const shape: number[] = [];
  for (const line of doc.lines) {
    if (!/^\s*\|/.test(line)) continue;
    shape.push(line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").length);
  }
  return shape;
}

function testTitles(file: string): Set<string> {
  const path = join(TESTS, file);
  const titles = new Set<string>();
  if (!existsSync(path)) return titles;
  for (const match of read(path).matchAll(TEST_DECLARATION)) {
    const title = match[1] ?? match[2] ?? match[3];
    if (title) titles.add(title.replace(/\\"/g, '"'));
  }
  return titles;
}

function registeredTools(): Set<string> {
  const names = new Set<string>();
  for (const match of read(EXTENSION).matchAll(/\bname:\s*"(shell_[a-z_]+)"/g)) names.add(match[1]);
  return names;
}

const listMarkdown = (dir: string): string[] =>
  readdirSync(dir)
    .filter((entry) => entry.endsWith(".md"))
    .sort();

const failures: Failure[] = [];
const warnings: Failure[] = [];

function fail(where: string, message: string): void {
  failures.push({ where, message });
}
function warn(where: string, message: string): void {
  warnings.push({ where, message });
}

const version = (JSON.parse(read(PACKAGE)) as { version: string }).version;
const englishFiles = listMarkdown(DESIGN);
const chineseFiles = listMarkdown(DESIGN_ZH);

const docs: Doc[] = [];
for (const file of englishFiles) docs.push(loadDoc(join(DESIGN, file), "docs/design/" + file));
for (const file of chineseFiles) docs.push(loadDoc(join(DESIGN_ZH, file), "docs/design/zh-CN/" + file));
if (existsSync(NOTES)) docs.push(loadDoc(NOTES, "docs/implementation-notes.md"));

for (const folder of ["adr", "rfcs"]) {
  const dir = join(ROOT, "docs", folder);
  if (!existsSync(dir)) continue;
  for (const file of listMarkdown(dir)) docs.push(loadDoc(join(dir, file), "docs/" + folder + "/" + file, true));
}

const byRel = new Map<string, Doc>();
const byPath = new Map<string, Doc>();
for (const doc of docs) {
  byRel.set(doc.rel, doc);
  byPath.set(doc.path, doc);
}

for (const doc of docs) {
  if (doc.narrative) continue;
  const { front, error } = parseFrontmatter(read(doc.path).split("\n"));
  if (error) {
    fail(doc.rel, error);
    continue;
  }
  if (!front) continue;
  if (!front.kind) fail(doc.rel, "frontmatter is missing kind");
  else if (!["normative", "empirical", "notes"].includes(front.kind)) {
    fail(doc.rel, "frontmatter kind " + front.kind + " is not normative, empirical or notes");
  }
  if (!front.applies_to) fail(doc.rel, "frontmatter is missing applies_to");
  else if (front.applies_to !== version) {
    fail(doc.rel, "frontmatter applies_to " + front.applies_to + " is not the package.json version " + version);
  }
  if (front.tracks.length === 0) fail(doc.rel, "frontmatter is missing tracks");
  for (const track of front.tracks) {
    if (!existsSync(join(ROOT, track))) fail(doc.rel, "frontmatter tracks a missing path: " + track);
  }
}

for (const doc of docs) {
  doc.lines.forEach((line, index) => {
    if (line.includes(HISTORICAL)) return;
    for (const match of line.matchAll(PRERELEASE)) {
      if (match[0] === version) continue;
      fail(doc.rel + ":" + (index + 1), "version " + match[0] + " is not the current " + version + "; end the line with " + HISTORICAL + " if it records the past");
    }
  });
}

for (const file of englishFiles) {
  const english = byRel.get("docs/design/" + file);
  const chinese = byRel.get("docs/design/zh-CN/" + file);
  if (!chinese) {
    fail("docs/design/" + file, "has no zh-CN counterpart");
    continue;
  }
  if (!english) continue;

  const pairs: [string, string[], string[]][] = [
    ["heading skeleton", headingSkeleton(english), headingSkeleton(chinese)],
    ["fenced blocks", english.fences, chinese.fences],
    ["code identifiers", codeIdents(english), codeIdents(chinese)],
    ["table shape", tableShape(english).map(String), tableShape(chinese).map(String)],
  ];
  for (const [label, left, right] of pairs) {
    if (left.length !== right.length) {
      fail("docs/design/" + file, label + ": " + left.length + " in English, " + right.length + " in zh-CN");
      continue;
    }
    const onlyEnglish = left.filter((entry) => !right.includes(entry));
    const onlyChinese = right.filter((entry) => !left.includes(entry));
    if (onlyEnglish.length > 0 || onlyChinese.length > 0) {
      fail(
        "docs/design/" + file,
        label + ": only English " + JSON.stringify(onlyEnglish) + ", only zh-CN " + JSON.stringify(onlyChinese),
      );
    }
  }
  if (english.front && chinese.front) {
    if (english.front.kind !== chinese.front.kind) fail("docs/design/" + file, "frontmatter kind differs from zh-CN");
    if (english.front.applies_to !== chinese.front.applies_to) {
      fail("docs/design/" + file, "frontmatter applies_to differs from zh-CN");
    }
    if (english.front.tracks.join(",") !== chinese.front.tracks.join(",")) {
      fail("docs/design/" + file, "frontmatter tracks differs from zh-CN");
    }
  }
}
for (const file of chineseFiles) {
  if (!englishFiles.includes(file)) fail("docs/design/zh-CN/" + file, "has no English counterpart");
}

const registered = registeredTools();
const ruleDefinitions = new Set<string>();
const overview = byRel.get("docs/design/01-overview.md");
if (overview) {
  for (const line of overview.lines) {
    const heading = HEADING.exec(line);
    if (!heading) continue;
    for (const match of heading[2].matchAll(RULE_REF)) ruleDefinitions.add(match[1] + match[2]);
  }
}

for (const doc of docs) {
  doc.lines.forEach((line, index) => {
    const where = doc.rel + ":" + (index + 1);

    for (const match of line.matchAll(DOC_CITATION)) {
      const name = match[1];
      if (isLocalPath(name) || EXTERNAL_DOCS.has(name) || RENAMED_DOCS.has(name)) continue;
      if (isTemplateCitation(name)) continue;
      if (!resolveCitation(doc, name)) {
        fail(where, "cites " + name + ", which does not exist; add it to EXTERNAL_DOCS when another package owns it");
      }
    }

    for (const match of line.matchAll(INLINE_CODE)) {
      const span = match[1];
      if (!/^shell_[a-z_]+$/.test(span)) continue;
      if (registered.has(span) || RETIRED_TOOLS.has(span)) continue;
      fail(where, span + " is not a registered tool; RETIRED_TOOLS lists the names the design records as removed");
    }

    let anchor: Doc | undefined;
    let cursor = 0;
    for (const ref of line.matchAll(SECTION_REF)) {
      const start = ref.index ?? 0;
      const cited = [...line.slice(cursor, start).matchAll(DOC_CITATION)].pop();
      cursor = start + ref[0].length;
      if (cited) {
        const target = resolveCitation(doc, cited[1]);
        anchor = target ? byPath.get(target) : undefined;
      }
      const owner = anchor ?? doc;
      const numbers = byPath.has(owner.path) ? headingNumbers(owner) : null;
      if (!numbers) continue;
      if (!numbers.has(ref[1])) {
        fail(where, "section " + ref[1] + " does not exist in " + owner.rel);
      }
    }

    for (const match of line.matchAll(RULE_REF)) {
      const id = match[1] + match[2];
      if (!ruleDefinitions.has(id)) fail(where, id + " is not a rule or contract defined in 01-overview.md");
    }
  });
}

for (const doc of docs) {
  doc.lines.forEach((line, index) => {
    if (!line.startsWith("Evidence:")) return;
    const where = doc.rel + ":" + (index + 1);
    let file: string | undefined;
    for (const match of line.matchAll(/[\x60]([\w.-]+\.test\.ts)[\x60]|"([^"]+)"/g)) {
      if (match[1]) {
        file = match[1];
        if (!existsSync(join(TESTS, file))) fail(where, "cites " + file + ", which does not exist");
        continue;
      }
      const title = match[2];
      if (!file) {
        warn(where, 'test title "' + title + '" has no file before it on the line');
        continue;
      }
      if (!testTitles(file).has(title)) fail(where, file + ' has no test titled "' + title + '"');
    }
  });
}

for (const entry of warnings) console.log("warning  " + entry.where + "  " + entry.message);
for (const entry of failures) console.error("error    " + entry.where + "  " + entry.message);

if (failures.length > 0) {
  console.error("");
  console.error("check-docs: " + failures.length + " failure(s) across " + docs.length + " documents");
  process.exit(1);
}
console.log("check-docs: " + docs.length + " documents against version " + version + ", " + warnings.length + " warning(s)");
