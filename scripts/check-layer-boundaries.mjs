// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

// @ts-check
/**
 * Fail when Kernel or Application imports outside its layer.
 *
 * The check is an allowlist, not a list of known offenders: Kernel may import
 * Node builtins and files under src/core, and Application may also import
 * src/core. A new Adapter module or runtime dependency therefore fails without
 * a corresponding name edit in this script.
 */

import { builtinModules } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LAYER_ROOTS = ["src/core", "src/application"];
const SOURCE_EXTENSIONS = [".ts", ".mjs", ".js"];
const HOST_PACKAGES = ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"];
/** The one declared optional native dependency, loaded only by the Kernel pty supervisor. */
const KERNEL_NATIVE_PACKAGES = new Set(["node-pty"]);
const BUILTINS = new Set(builtinModules);
const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  /^\s*import\s+["']([^"']+)["']/gm,
];

/**
 * @param {string} filePath repo-relative POSIX source path
 * @returns {"Kernel" | "Application" | undefined}
 */
function layerOf(filePath) {
  if (filePath.startsWith("src/core/")) return "Kernel";
  if (filePath.startsWith("src/application/")) return "Application";
  return undefined;
}

/** @param {string} specifier */
function isBuiltin(specifier) {
  return specifier.startsWith("node:") || BUILTINS.has(specifier);
}

/**
 * @param {string} filePath repo-relative POSIX source path
 * @param {string} specifier import specifier as written
 */
function resolveLocal(filePath, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  return posix.normalize(posix.join(posix.dirname(filePath), specifier));
}

/** @param {string | undefined} local resolved repo-relative path */
function isAdapter(local) {
  return (
    local === "src/extension.ts" ||
    local === "src/presentation.ts" ||
    local?.startsWith("src/feedback/") === true
  );
}

/**
 * @param {string} filePath repo-relative POSIX source path
 * @param {string} text source text
 * @returns {string[]} human-readable dependency violations
 */
export function auditLayerSource(filePath, text) {
  const layer = layerOf(filePath);
  if (!layer) return [];
  const violations = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const specifier = match[1];
      if (specifier === undefined) {
        match = pattern.exec(text);
        continue;
      }
      if (HOST_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
        violations.push(`${filePath} imports Pi host API ${specifier}`);
        match = pattern.exec(text);
        continue;
      }
      if (isBuiltin(specifier) || (layer === "Kernel" && KERNEL_NATIVE_PACKAGES.has(specifier))) {
        match = pattern.exec(text);
        continue;
      }
      const local = resolveLocal(filePath, specifier);
      if (local === undefined) {
        violations.push(`${filePath} imports external package ${specifier}, outside the ${layer} layer`);
      } else if (isAdapter(local)) {
        violations.push(`${filePath} imports Pi adapter ${specifier}`);
      } else if (layer === "Kernel" && local.startsWith("src/application/")) {
        violations.push(`${filePath} imports Application ${specifier}`);
      } else {
        const allowed =
          local.startsWith("src/core/") ||
          (layer === "Application" && local.startsWith("src/application/"));
        if (!allowed) violations.push(`${filePath} imports ${specifier}, outside the ${layer} layer`);
      }
      match = pattern.exec(text);
    }
  }
  return violations;
}

/** @param {string} directory absolute directory */
function sourceFiles(directory) {
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension)) && !entry.name.endsWith(".d.ts")) {
      files.push(path);
    }
  }
  return files;
}

/**
 * @param {string} [root] repository root
 * @returns {string[]} every forbidden dependency in Kernel and Application
 */
export function auditLayers(root = REPO_ROOT) {
  const violations = [];
  for (const layer of LAYER_ROOTS) {
    for (const absolutePath of sourceFiles(join(root, layer))) {
      const filePath = relative(root, absolutePath).split("\\").join("/");
      violations.push(...auditLayerSource(filePath, readFileSync(absolutePath, "utf8")));
    }
  }
  return violations.sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = auditLayers();
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation);
    process.exitCode = 1;
  } else {
    console.log("Layer boundaries: src/core and src/application import only Node builtins and their own layers.");
  }
}
