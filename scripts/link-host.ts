#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeModules = join(root, "node_modules");

const wanted = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox"];

const searchRoots = [
  ...(process.env.NODE_PATH ?? "").split(":").filter(Boolean),
  nodeModules,
];

function declaredNames(): Set<string> {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of Object.keys((manifest[field] ?? {}) as Record<string, unknown>)) names.add(name);
  }
  return names;
}

const owned = declaredNames();

function present(name: string): boolean {
  return existsSync(join(nodeModules, name, "package.json"));
}

function wouldSelfLink(link: string, target: string): boolean {
  if (link === target) return true;
  try {
    const realLink = realpathSync(link);
    const realTarget = realpathSync(target);
    if (realLink === realTarget) return true;
    if (realLink.startsWith(realTarget + "/")) return true;
    if (realTarget.startsWith(realLink + "/")) return true;
  } catch {
  }
  return false;
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function link(name: string, target: string): boolean {
  const linkPath = join(nodeModules, name);
  if (wouldSelfLink(linkPath, target)) return false;
  mkdirSync(dirname(linkPath), { recursive: true });
  if (entryExists(linkPath)) rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(target, linkPath, "dir");
  return true;
}

function findPackage(name: string): string | undefined {
  for (const base of searchRoots) {
    const candidate = join(base, name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return undefined;
}

mkdirSync(nodeModules, { recursive: true });

let linked = 0;
const missing: string[] = [];
const kept: string[] = [];
for (const name of wanted) {
  if (present(name)) {
    kept.push(name);
    continue;
  }
  const target = findPackage(name);
  if (!target) {
    missing.push(name);
    continue;
  }
  if (link(name, target)) linked += 1;
}

let mirrored = 0;
for (const base of searchRoots) {
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    continue;
  }
  for (const entry of entries) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    if (entry.startsWith("@")) {
      const scopeDir = join(base, entry);
      let scoped: string[];
      try {
        scoped = readdirSync(scopeDir);
      } catch {
        continue;
      }
      for (const name of scoped) {
        const full = `${entry}/${name}`;
        if (owned.has(full) || present(full)) continue;
        const target = join(scopeDir, name);
        if (!existsSync(join(target, "package.json"))) continue;
        if (link(full, target)) mirrored += 1;
      }
      continue;
    }
    if (owned.has(entry) || present(entry)) continue;
    const target = join(base, entry);
    if (!existsSync(join(target, "package.json"))) continue;
    if (link(entry, target)) mirrored += 1;
  }
}

const parts = [];
if (kept.length > 0) parts.push(`${kept.length} host packages already installed by pnpm`);
if (linked > 0) parts.push(`${linked} host packages linked from NODE_PATH`);
if (mirrored > 0) parts.push(`${mirrored} packages mirrored from Pi's store`);
console.log(parts.length > 0 ? `${parts.join(", ")} in ${nodeModules}` : `nothing to do in ${nodeModules}`);

if (missing.length > 0) {
  console.error(
    `missing host packages: ${missing.join(", ")}\n` +
      `run \`pnpm install\` first, or run this from a shell that has Pi's NODE_PATH`,
  );
  process.exitCode = 1;
}
