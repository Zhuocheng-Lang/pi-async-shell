import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellRegistry, type RegistryOptions } from "../src/core/registry.ts";
import { resolveShell } from "../src/core/shell-policy.ts";
import type { FeedbackUiPort } from "../src/feedback/controller.ts";

const temporaryDirectories = new Set<string>();

/** Every fixture directory belongs to the test file that created it. */
export function tempCwd(prefix = "pas-test-"): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(path);
  return path;
}

// Registry finalization deliberately outlives individual tool calls. Clean at
// process exit, after those fire-and-forget persistence writes have finished.
process.once("exit", () => {
  for (const path of temporaryDirectories) rmSync(path, { recursive: true, force: true });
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

/** Bound the wait so a failed test cannot strand a workspace command. */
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

export interface UiNotification {
  message: string;
  type?: "info" | "warning" | "error";
}

/** Everything a policy asked the person for, in the order it asked. */
export interface UiLog {
  selects: { title: string; choices: string[] }[];
  confirms: { title: string; message: string }[];
  editors: { title: string; prefill: string }[];
  notifications: UiNotification[];
}

export interface FakeUiOptions {
  select?: (title: string, choices: string[]) => string | undefined | Promise<string | undefined>;
  confirm?: boolean;
  editor?: (prefill: string) => string | undefined;
}

/**
 * A `ctx.ui` stand-in that records what was asked.
 *
 * The defaults are the "dismissed everything" case: a select that returns
 * undefined, a confirm that says no, and an editor that is closed. A test that
 * wants consent has to ask for it explicitly, which is the same bar the real
 * policy has.
 */
export function fakeUi(options: FakeUiOptions = {}): { ui: FeedbackUiPort; log: UiLog } {
  const log: UiLog = { selects: [], confirms: [], editors: [], notifications: [] };
  const ui: FeedbackUiPort = {
    async select(title, choices) {
      log.selects.push({ title, choices });
      return options.select ? options.select(title, choices) : undefined;
    },
    async confirm(title, message) {
      log.confirms.push({ title, message });
      return options.confirm ?? false;
    },
    async editor(title, prefill) {
      log.editors.push({ title, prefill: prefill ?? "" });
      return options.editor ? options.editor(prefill ?? "") : undefined;
    },
    notify(message, type) {
      log.notifications.push({ message, type });
    },
  };
  return { ui, log };
}
