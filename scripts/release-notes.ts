// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface PackageManifest {
  name?: string;
  repository?: { url?: string } | string;
}

export function repositorySlug(repositoryUrl: string): string {
  const match = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/.exec(repositoryUrl);
  if (!match) throw new Error("package.json repository is not a GitHub URL: " + repositoryUrl);
  return match[1] + "/" + match[2];
}

export function releaseNotes(tag: string, changelog: string, manifest: PackageManifest): string {
  const version = tag.replace(/^v/, "");
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith("## [" + version + "]"));
  if (start < 0) throw new Error("CHANGELOG.md has no section for " + version);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("## [") || /^\[[^\]]+\]:\s/.test(line)) {
      end = index;
      break;
    }
  }
  const section = lines.slice(start + 1, end).join("\n").trim();
  if (!section) throw new Error("CHANGELOG.md section for " + version + " is empty");
  if (!manifest.name) throw new Error("package.json has no name");
  const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  if (!repository) throw new Error("package.json has no repository URL");
  const slug = repositorySlug(repository);
  return [
    section,
    "",
    "**Full changelog:** https://github.com/" + slug + "/blob/" + tag + "/CHANGELOG.md",
    "**npm:** https://www.npmjs.com/package/" + manifest.name + "/v/" + version,
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  if (!tag) {
    console.error("usage: node scripts/release-notes.ts <tag>");
    process.exitCode = 1;
  } else {
    const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as PackageManifest;
    process.stdout.write(releaseNotes(tag, changelog, manifest));
  }
}
