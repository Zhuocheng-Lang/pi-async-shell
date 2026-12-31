// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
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
  assert.throws(() => releaseNotes("v0.0.0", "## [0.0.0] - 2026-01-01\n\n## [0.4.0] - 2025-01-01\n", manifest), /section for 0\.0\.0 is empty/);
});

test("the publish workflow renders release notes before publishing to npm", () => {
  const workflow = parse(readFileSync(join(ROOT, ".github/workflows/publish.yml"), "utf8")) as {
    jobs: { publish: { steps: Array<{ if?: string; run?: string }> } };
  };
  const steps = workflow.jobs.publish.steps;
  const renderIndices = steps
    .map((step, index) => (step.run?.includes("scripts/release-notes.ts") ? index : -1))
    .filter((index) => index >= 0);
  const publishIndex = steps.findIndex((step) => step.run?.includes("pnpm publish"));
  assert.equal(renderIndices.length, 1, "expected exactly one release-notes render step");
  assert.ok(publishIndex > 0, "expected a pnpm publish step");
  const renderIndex = renderIndices[0] ?? -1;
  assert.ok(renderIndex < publishIndex, "release notes must render before pnpm publish");
  assert.ok(steps[renderIndex]?.if?.includes("refs/tags/"));
  assert.ok(steps[publishIndex]?.if?.includes("published == 'false'"));
});
