// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureUnpackagedPowerShell7, isPackagedWindowsPath, type RuntimeDeps } from "../src/core/platform/win32-pwsh-runtime.ts";

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "pas-pwsh-runtime-test-"));
  const sourceDir = join(root, "Program Files", "WindowsApps", "Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe");
  mkdirSync(join(sourceDir, "Modules", "Foo"), { recursive: true });
  writeFileSync(join(sourceDir, "pwsh.exe"), "fake-pwsh-v1");
  writeFileSync(join(sourceDir, "System.Management.Automation.dll"), "fake-sma");
  writeFileSync(join(sourceDir, "Modules", "Foo", "Foo.psd1"), "module");
  const cacheRoot = join(root, "cache");
  const shellPath = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe";
  return { root, sourceDir, cacheRoot, shellPath, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

test("MSIX detection matches only WindowsApps path segments", () => {
  assert.equal(isPackagedWindowsPath("C:\\Program Files\\WindowsApps\\Foo\\pwsh.exe"), true);
  assert.equal(isPackagedWindowsPath("C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe"), true);
  assert.equal(isPackagedWindowsPath("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), false);
  assert.equal(isPackagedWindowsPath("D:\\MyWindowsAppsTools\\pwsh.exe"), false);
});

test("non-MSIX PowerShell paths and non-Windows platforms pass through without copying", () => {
  let called = 0;
  const deps = { pwshHome: () => { called++; throw new Error("must not run"); } };
  assert.deepEqual(ensureUnpackagedPowerShell7("C:\\Program Files\\PowerShell\\7\\pwsh.exe", { platform: "win32", deps }), {
    shell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  });
  assert.deepEqual(ensureUnpackagedPowerShell7("C:\\Program Files\\WindowsApps\\Foo\\pwsh.exe", { platform: "linux", deps }), {
    shell: "C:\\Program Files\\WindowsApps\\Foo\\pwsh.exe",
  });
  assert.equal(called, 0);
});

test("MSIX PowerShell runtime is copied atomically, cached and reused on later calls", () => {
  const f = makeFixture();
  try {
    let homeCalls = 0;
    const deps: Partial<RuntimeDeps> = {
      pwshHome: () => { homeCalls++; return f.sourceDir; },
      cacheRoot: () => f.cacheRoot,
    };
    const first = ensureUnpackagedPowerShell7(f.shellPath, { env: {}, platform: "win32", deps });
    assert.equal(first.jobObjectsDisabled, undefined);
    assert.ok(first.shell.startsWith(f.cacheRoot));
    assert.notEqual(first.shell, f.shellPath);
    const mirrorDir = join(first.shell, "..");
    assert.equal(readFileSync(join(first.shell), "utf8"), "fake-pwsh-v1");
    assert.equal(readFileSync(join(mirrorDir, "Modules", "Foo", "Foo.psd1"), "utf8"), "module");
    assert.ok(!readdirSync(f.cacheRoot).some((name) => name.startsWith(".staging-")), "staging dir cleaned after rename");

    writeFileSync(join(f.sourceDir, "pwsh.exe"), "fake-pwsh-v2-updated-source");
    const second = ensureUnpackagedPowerShell7(f.shellPath, { env: {}, platform: "win32", deps });
    assert.equal(second.shell, first.shell);
    assert.equal(readFileSync(second.shell, "utf8"), "fake-pwsh-v1", "cached copy reused rather than recopied");
    assert.ok(homeCalls >= 1);
  } finally {
    f.cleanup();
  }
});

test("an incomplete destination directory is replaced and concurrent winners are reused", () => {
  const f = makeFixture();
  try {
    const baseDeps: Partial<RuntimeDeps> = { pwshHome: () => f.sourceDir, cacheRoot: () => f.cacheRoot };
    const first = ensureUnpackagedPowerShell7(f.shellPath, { env: {}, platform: "win32", deps: baseDeps });
    const destDir = join(first.shell, "..");
    writeFileSync(join(destDir, "stale-partial.tmp"), "junk");
    rmSync(join(destDir, "runtime-complete.json"));

    const rebuilt = ensureUnpackagedPowerShell7(f.shellPath, { env: {}, platform: "win32", deps: baseDeps });
    assert.equal(rebuilt.shell, first.shell);
    assert.equal(readFileSync(rebuilt.shell, "utf8"), "fake-pwsh-v1");
    assert.equal(readdirSync(destDir).includes("stale-partial.tmp"), false, "stale partial replaced atomically");
  } finally {
    f.cleanup();
  }
  const raceFixture = makeFixture();
  try {
    let races = 0;
    const winnerDeps: Partial<RuntimeDeps> = {
      pwshHome: () => raceFixture.sourceDir,
      cacheRoot: () => raceFixture.cacheRoot,
      rename: (from, to) => {
        races++;
        cpSync(raceFixture.sourceDir, to, { recursive: true });
        writeFileSync(join(to, "runtime-complete.json"), JSON.stringify({ sourceDir: raceFixture.sourceDir }) + "\n");
        writeFileSync(join(to, "winner-marker.txt"), "winner");
        const err = new Error("destination exists") as NodeJS.ErrnoException;
        err.code = "EEXIST";
        throw err;
      },
    };
    const won = ensureUnpackagedPowerShell7(raceFixture.shellPath, { env: {}, platform: "win32", deps: winnerDeps });
    assert.equal(won.jobObjectsDisabled, undefined);
    assert.equal(races, 1);
    assert.ok(existsSync(join(won.shell, "..", "winner-marker.txt")), "winner output kept, loser staging discarded");
    assert.equal(readdirSync(raceFixture.cacheRoot).filter((n) => n.startsWith(".staging-")).length, 0);
  } finally {
    raceFixture.cleanup();
  }
});

test("a failed MSIX runtime materialization disables job objects rather than claiming false containment", () => {
  const f = makeFixture();
  try {
    const deps: Partial<RuntimeDeps> = {
      pwshHome: () => f.sourceDir,
      cacheRoot: () => f.cacheRoot,
      copyDir: () => { throw new Error("simulated disk full"); },
    };
    const result = ensureUnpackagedPowerShell7(f.shellPath, { env: {}, platform: "win32", deps });
    assert.deepEqual(result, { shell: f.shellPath, jobObjectsDisabled: true });
  } finally {
    f.cleanup();
  }
});

