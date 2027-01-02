// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";

export interface UnpackagedPwshResult {
  shell: string;
  jobObjectsDisabled?: boolean;
}

export interface RuntimeDeps {
  pwshHome(shell: string): string;
  cacheRoot(env: NodeJS.ProcessEnv): string;
  isDir(path: string): boolean;
  isFile(path: string): boolean;
  copyDir(src: string, dst: string): void;
  mkdirp(dir: string): void;
  readText(path: string): string;
  writeText(path: string, text: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  removeOlderStaging(root: string, nowMs: number): void;
}

const COMPLETE_FILE = "runtime-complete.json";
const runtimeMemo = new Map<string, UnpackagedPwshResult>();
const homeMemo = new Map<string, string>();

export function isPackagedWindowsPath(path: string): boolean {
  return /(?:^|[\\/])windowsapps[\\/]/i.test(path);
}

function defaultPwshHome(shell: string): string {
  const cached = homeMemo.get(shell.toLowerCase());
  if (cached) return cached;
  const out = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSHOME"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
  }).trim();
  if (!out) throw new Error("pwsh returned an empty $PSHOME");
  homeMemo.set(shell.toLowerCase(), out);
  return out;
}

function defaultCopyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dst, entry.name);
    if (entry.isDirectory()) defaultCopyDir(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

const defaultDeps: RuntimeDeps = {
  pwshHome: defaultPwshHome,
  cacheRoot(env) {
    const local = Object.entries(env).find(([k]) => k.toLowerCase() === "localappdata")?.[1];
    return local ? join(local, "pi-async-shell", "pwsh-runtime") : join(tmpdir(), "pi-async-shell", "pwsh-runtime");
  },
  isDir(path) {
    try { return statSync(path).isDirectory(); } catch { return false; }
  },
  isFile(path) {
    try { return statSync(path).isFile(); } catch { return false; }
  },
  copyDir: defaultCopyDir,
  mkdirp(dir) { mkdirSync(dir, { recursive: true }); },
  readText(path) { return readFileSync(path, "utf8"); },
  writeText(path, text) { writeFileSync(path, text, { encoding: "utf8" }); },
  rename(from, to) { renameSync(from, to); },
  remove(path) { rmSync(path, { recursive: true, force: true, maxRetries: 3 }); },
  removeOlderStaging(root, nowMs) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(".staging-")) continue;
      const full = join(root, entry.name);
      try {
        if (nowMs - statSync(full).mtimeMs > 60 * 60 * 1000) rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  },
};

function completeMarkerMatches(deps: RuntimeDeps, dir: string, sourceDir: string): boolean {
  const exe = join(dir, "pwsh.exe");
  const marker = join(dir, COMPLETE_FILE);
  if (!deps.isFile(exe) || !deps.isFile(marker)) return false;
  try {
    const parsed = JSON.parse(deps.readText(marker)) as { sourceDir?: unknown };
    return parsed.sourceDir === sourceDir;
  } catch {
    return false;
  }
}

export function ensureUnpackagedPowerShell7(
  shellPath: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; deps?: Partial<RuntimeDeps> } = {},
): UnpackagedPwshResult {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !isPackagedWindowsPath(shellPath)) return { shell: shellPath };
  const env = options.env ?? process.env;
  const deps: RuntimeDeps = { ...defaultDeps, ...options.deps };
  const memoKey = shellPath.toLowerCase() + "|" + (deps.cacheRoot(env));
  if (!options.deps) {
    const memo = runtimeMemo.get(memoKey);
    if (memo) return { ...memo };
  }

  let result: UnpackagedPwshResult;
  try {
    const sourceDir = deps.pwshHome(shellPath);
    if (!isPackagedWindowsPath(sourceDir) || !deps.isFile(join(sourceDir, "pwsh.exe"))) {
      result = { shell: shellPath };
    } else {
      const root = deps.cacheRoot(env);
      const key = basename(sourceDir).toLowerCase().replace(/[^a-z0-9._-]/g, "_") || "pwsh";
      const destDir = join(root, key);
      if (completeMarkerMatches(deps, destDir, sourceDir)) {
        result = { shell: join(destDir, "pwsh.exe") };
      } else {
        deps.mkdirp(root);
        deps.removeOlderStaging(root, Date.now());
        const staging = join(root, ".staging-" + process.pid + "-" + randomBytes(4).toString("hex"));
        try {
          deps.copyDir(sourceDir, staging);
          deps.writeText(join(staging, COMPLETE_FILE), JSON.stringify({ sourceDir }) + "\n");
          try {
            deps.rename(staging, destDir);
          } catch (error) {
            if (completeMarkerMatches(deps, destDir, sourceDir)) {
              deps.remove(staging);
            } else {
              deps.remove(destDir);
              deps.rename(staging, destDir);
            }
          }
        } finally {
          if (deps.isDir(staging)) deps.remove(staging);
        }
        if (!completeMarkerMatches(deps, destDir, sourceDir)) {
          throw new Error("unpackaged PowerShell 7 runtime cache was not completed at " + destDir);
        }
        result = { shell: join(destDir, "pwsh.exe") };
      }
    }
  } catch {
    result = { shell: shellPath, jobObjectsDisabled: true };
  }

  if (!options.deps) runtimeMemo.set(memoKey, result);
  return { ...result };
}

