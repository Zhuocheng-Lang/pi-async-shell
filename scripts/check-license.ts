// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXEMPT = new Set(["LICENSE", "REUSE.toml"]);
const INLINE_COPYRIGHT = new RegExp("SPDX-" + "FileCopyrightText:" + "\\s*(\\S.*)");
const INLINE_LICENSE = new RegExp("SPDX-" + "License-Identifier:" + "\\s*(\\S.*)");

interface Annotation {
  paths: string[];
  copyright: string[];
  license: string[];
  patterns: RegExp[];
}

function asStringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        out += ".*";
        index += 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(out + "$");
}

function parseAnnotations(text: string, failures: string[]): Annotation[] {
  let document: Record<string, unknown>;
  try {
    document = parse(text) as Record<string, unknown>;
  } catch (error) {
    failures.push("REUSE.toml cannot be parsed: " + (error instanceof Error ? error.message : String(error)));
    return [];
  }
  if (document.version !== 1) failures.push("REUSE.toml must declare version = 1");
  const raw = document.annotations;
  if (!Array.isArray(raw)) {
    failures.push("REUSE.toml has no [[annotations]] tables");
    return [];
  }
  const annotations: Annotation[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      failures.push(`REUSE.toml annotation ${index + 1} is not a table`);
      return;
    }
    const table = entry as Record<string, unknown>;
    const paths = asStringList(table.path);
    const copyright = asStringList(table["SPDX-FileCopyrightText"]);
    const license = asStringList(table["SPDX-License-Identifier"]);
    if (paths.length === 0) failures.push(`REUSE.toml annotation ${index + 1} has no path`);
    if (copyright.length === 0) failures.push(`REUSE.toml annotation ${index + 1} has no SPDX-FileCopyrightText`);
    if (license.length === 0) failures.push(`REUSE.toml annotation ${index + 1} has no SPDX-License-Identifier`);
    annotations.push({ paths, copyright, license, patterns: paths.map(globToRegExp) });
  });
  return annotations;
}

function annotationFor(annotations: Annotation[], file: string): Annotation | undefined {
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const annotation = annotations[index];
    if (annotation?.patterns.some((pattern) => pattern.test(file))) return annotation;
  }
  return undefined;
}

function walkFiles(directory: string, root: string, files: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const rel = relative(root, path).split(sep).join("/");
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".jj" || entry.name === ".pi") continue;
    if (rel === "bench/out" || rel === "dist") continue;
    if (entry.isDirectory()) walkFiles(path, root, files);
    else if (entry.isFile()) files.push(rel);
  }
}

function listedFiles(root: string): { files: string[]; fromGit: boolean } {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "buffer",
  });
  if (result.status === 0) {
    const files = result.stdout
      .toString("utf8")
      .split("\0")
      .filter((file) => file.length > 0);
    return { files, fromGit: true };
  }
  const files: string[] = [];
  walkFiles(root, root, files);
  return { files, fromGit: false };
}

function licenseIds(expression: string): string[] {
  return expression
    .replace(/[()]/g, " ")
    .split(/\s+(?:AND|OR|WITH)\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function checkExpression(expression: string, where: string, licenseDir: string, failures: string[]): void {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    failures.push(`${where}: empty SPDX license expression`);
    return;
  }
  const tokens = licenseIds(trimmed);
  if (tokens.length === 0) {
    failures.push(`${where}: unreadable SPDX license expression ${trimmed}`);
    return;
  }
  for (const id of tokens) {
    if (!/^[A-Za-z0-9.+-]+$/.test(id)) {
      failures.push(`${where}: invalid SPDX license token ${id}`);
      continue;
    }
    if (!existsSync(join(licenseDir, id + ".txt"))) {
      failures.push(`${where}: LICENSES/${id}.txt is missing`);
    }
  }
}

export function checkLicense(root = ROOT): string[] {
  const failures: string[] = [];
  const reusePath = join(root, "REUSE.toml");
  const licenseDir = join(root, "LICENSES");

  if (!existsSync(reusePath)) failures.push("REUSE.toml is missing");
  const annotations = existsSync(reusePath)
    ? parseAnnotations(readFileSync(reusePath, "utf8"), failures)
    : [];

  const mpl = join(licenseDir, "MPL-2.0.txt");
  if (!existsSync(mpl)) failures.push("LICENSES/MPL-2.0.txt is missing");
  else if (readFileSync(mpl).compare(readFileSync(join(root, "LICENSE"))) !== 0) {
    failures.push("LICENSES/MPL-2.0.txt differs from LICENSE");
  }

  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    license?: string;
    files?: string[];
  };
  if (manifest.license !== "MPL-2.0") failures.push("package.json license must stay MPL-2.0");
  for (const entry of ["LICENSE", "LICENSES/", "REUSE.toml"]) {
    if (!manifest.files?.includes(entry)) failures.push(`package.json files is missing ${entry}`);
  }

  for (const annotation of annotations) {
    for (const expression of annotation.license) {
      checkExpression(expression, `REUSE.toml ${annotation.paths.join(", ")}`, licenseDir, failures);
    }
    if (annotation.paths.some((path) => path.startsWith("bench/vendors/"))) {
      for (const expression of annotation.license) {
        if (licenseIds(expression).includes("MPL-2.0")) {
          failures.push("bench/vendors annotations must not claim MPL-2.0");
        }
      }
    }
  }

  const { files, fromGit } = listedFiles(root);
  let covered = 0;
  for (const file of files) {
    if (EXEMPT.has(file) || file.startsWith("LICENSES/")) continue;
    if (file === "dist" || file.startsWith("dist/")) continue;
    const path = join(root, file);
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    const annotation = annotationFor(annotations, file);
    if (annotation) {
      covered += 1;
      continue;
    }
    const text = readFileSync(path, "utf8");
    const copyright = INLINE_COPYRIGHT.exec(text);
    const license = INLINE_LICENSE.exec(text);
    if (!copyright) failures.push(`${file}: missing SPDX-FileCopyrightText or REUSE.toml entry`);
    if (!license) failures.push(`${file}: missing SPDX-License-Identifier or REUSE.toml entry`);
    if (license) checkExpression(license[1] ?? "", file, licenseDir, failures);
    covered += 1;
  }

  const source = fromGit ? "git file list" : "directory walk";
  if (failures.length > 0) return failures;
  console.log(`check-license: ${covered} files covered across inline headers and REUSE.toml (${source})`);
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkLicense();
  if (failures.length > 0) {
    for (const failure of failures) console.error("error: " + failure);
    process.exitCode = 1;
  }
}
