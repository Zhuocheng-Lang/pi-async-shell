// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseNotes, repositorySlug } from "../scripts/release-notes.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  name: string;
  version: string;
  repository: { url: string };
};
const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");

test("release notes take the matching changelog section and link the tag", () => {
  const tag = "v" + manifest.version;
  const notes = releaseNotes(tag, changelog, manifest);
  assert.ok(notes.includes("### "), "the release section should contain a changelog heading");
  assert.ok(notes.includes("**Full changelog:** https://github.com/" + repositorySlug(manifest.repository.url) + "/blob/" + tag + "/CHANGELOG.md"));
  assert.ok(notes.includes("**npm:** https://www.npmjs.com/package/" + manifest.name + "/v/" + manifest.version));
  assert.ok(!notes.includes("## [" + manifest.version + "]"));
});

test("a tag without a changelog section fails instead of creating an empty release", () => {
  assert.throws(() => releaseNotes("v0.0.0", changelog, manifest), /has no section for 0\.0\.0/);
});
