// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLicense } from "../scripts/check-license.ts";
import { generateSbom, normalizeLicense } from "../scripts/sbom.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the repository satisfies the local license coverage check", () => {
  assert.deepEqual(checkLicense(ROOT), []);
  assert.equal(
    readFileSync(join(ROOT, "LICENSES", "MPL-2.0.txt")).compare(readFileSync(join(ROOT, "LICENSE"))),
    0,
  );
});

test("upstream license strings normalize to SPDX identifiers", () => {
  assert.equal(normalizeLicense("MIT"), "MIT");
  assert.equal(normalizeLicense("Apache 2.0"), "Apache-2.0");
  assert.equal(normalizeLicense({ type: "ISC" }), "ISC");
  assert.equal(normalizeLicense(undefined), "NOASSERTION");
  assert.equal(normalizeLicense("SEE LICENSE IN LICENSE.md"), "NOASSERTION");
});

test("the SPDX 2.3 SBOM describes the package and its transitive licenses", () => {
  const sbom = generateSbom(ROOT, "2026-01-01T00:00:00Z");
  assert.equal(sbom.spdxVersion, "SPDX-2.3");
  assert.equal(sbom.dataLicense, "CC0-1.0");
  assert.equal(sbom.creationInfo.created, "2026-01-01T00:00:00Z");

  const root = sbom.packages.find((entry) => entry.name === "pi-async-shell");
  assert.ok(root, "the SBOM is missing the package itself");
  assert.equal(root.licenseDeclared, "MPL-2.0");
  assert.equal(sbom.documentDescribes[0], root.SPDXID);

  const ids = new Set(["SPDXRef-DOCUMENT", ...sbom.packages.map((entry) => entry.SPDXID)]);
  assert.equal(ids.size, sbom.packages.length + 1, "package SPDX identifiers are not unique");
  for (const relationship of sbom.relationships) {
    assert.ok(ids.has(relationship.spdxElementId), relationship.spdxElementId);
    assert.ok(ids.has(relationship.relatedSpdxElement), relationship.relatedSpdxElement);
  }

  const licenses = new Set(sbom.packages.map((entry) => entry.licenseDeclared));
  assert.ok(licenses.has("MPL-2.0"));
  assert.ok(licenses.has("MIT"));
  assert.ok(licenses.has("Apache-2.0"));
  assert.ok(sbom.packages.length > 1, "the SBOM lists no dependencies");
  for (const entry of sbom.packages) {
    assert.ok(entry.licenseDeclared.length > 0, entry.name + " has no license expression");
    assert.equal(entry.filesAnalyzed, false);
  }
});
