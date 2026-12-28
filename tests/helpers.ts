// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellRegistry, type RegistryOptions } from "../src/core/registry.ts";
import { resolveShell } from "../src/core/shell-policy.ts";

const temporaryDirectories = new Set<string>();

export function tempCwd(prefix = "pas-test-"): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(path);
  return path;
}

process.once("exit", () => {
  if (process.env.PI_ASYNC_SHELL_KEEP_TEST_DIRS === "1") return;
  for (const path of temporaryDirectories) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
  temporaryDirectories.clear();
});

export function makeRegistry(cwd: string, options: Partial<RegistryOptions> = {}): ShellRegistry {
  return new ShellRegistry({
    cwd,
    sessionId: options.sessionId ?? "test-session",
    env: { ...process.env, PI_ASYNC_SHELL: process.platform === "win32" ? resolveShell().shell : "/bin/sh", ...(options.env ?? {}) },
    ...options,
  });
}

export function shellPath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function testShell(): string {
  return process.platform === "win32" ? resolveShell().shell : "/bin/sh";
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}

export const releaseGate = [
  "i=0",
  'until test -f "$PI_ASYNC_SHELL_EXEC_DIR/release"; do',
  "  i=$((i+1))",
  '  test "$i" -lt 500 || exit 124',
  "  sleep 0.02",
  "done",
].join("\n");

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
