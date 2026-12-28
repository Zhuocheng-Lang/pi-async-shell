// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type Manifest = {
  name?: string;
  repository?: { url?: string };
  pi?: { image?: string };
  os?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};

function manifest(): Manifest {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Manifest;
}

function githubRepo(url: string): { owner: string; repo: string } | null {
  const match = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/.exec(url);
  return match ? { owner: match[1], repo: match[2] } : null;
}

test("Linux, macOS and Windows installs are allowed and the native PTY backend is optional and range-declared", () => {
  const pkg = manifest();

  assert.deepEqual(pkg.os, ["linux", "darwin", "win32"]);
  assert.equal(pkg.optionalDependencies?.["node-pty"], "^1.1.0");
  assert.equal(pkg.peerDependencies?.["@earendil-works/pi-ai"], ">=1.10.0");
  assert.equal(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"], ">=1.10.0");
  for (const hook of ["preinstall", "install", "postinstall"]) {
    assert.equal(pkg.scripts?.[hook], undefined, `${hook} must not download a binary`);
  }
});

test("each dependency is declared in one section", () => {
  const pkg = manifest();
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
  const seen = new Map<string, string>();
  for (const section of sections) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      const previous = seen.get(name);
      assert.equal(previous, undefined, `${name} is declared in both ${previous} and ${section}`);
      seen.set(name, section);
    }
  }
});

test("the manifest declares a gallery preview for pi.dev", (t) => {
  const image = manifest().pi?.image;

  assert.equal(typeof image, "string", "package.json declares no pi.image, so pi.dev draws the placeholder frame");
  const url = image as string;
  assert.ok(URL.canParse(url), "pi.image is not an absolute URL: " + url);

  const parsed = new URL(url);
  assert.equal(parsed.protocol, "https:", "pi.image must be an https URL: " + url);

  if (parsed.hostname !== "raw.githubusercontent.com") {
    t.diagnostic("pi.image is served from " + parsed.hostname + ", not checked against the checkout");
    return;
  }

  const [owner, repo, , ...file] = parsed.pathname.split("/").slice(1);
  const self = githubRepo(manifest().repository?.url ?? "");
  if (!self || owner !== self.owner || repo !== self.repo) return;

  assert.notEqual(file.length, 0, "pi.image names no file: " + url);
  const path = file.join("/");
  assert.ok(existsSync(join(ROOT, path)), "pi.image points at " + path + ", which is not in the checkout");
});
