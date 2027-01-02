// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import piAsyncShell from "../src/extension.ts";
import { identityAlive, processIdentity } from "../src/core/platform/identity.ts";
import { assertSupported, capabilities } from "../src/core/platform/capabilities.ts";
import { WINDOWS_CONTAINMENT_NOTE, WINDOWS_JOB_CONTAINMENT_NOTE } from "../src/core/platform/win32.ts";
import { ShellRegistry } from "../src/core/registry.ts";
import { resolveShell } from "../src/core/shell-policy.ts";
import type { ShellHandle } from "../src/core/types.ts";
import { acquireWorkspaceLockAsync } from "../src/core/workspace-lock.ts";
import { tempCwd, testShell, waitFor } from "./helpers.ts";

const windows = {
  skip: process.platform !== "win32" || (!capabilities.supported && "Windows runtime is not enabled"),
  timeout: 110_000,
};

test("win32 platform support is enabled for registry creation", windows, async () => {
  assert.doesNotThrow(() => assertSupported("win32"));
  const registry = new ShellRegistry({ cwd: tempCwd("pas-win-supported-"), sessionId: "supported-win32" });
  try {
    assert.equal(registry.status().running, 0);
  } finally {
    await registry.shutdown("quit");
  }
});

async function runCancelNoteProbe(sessionId: string): Promise<{ text: string; verifiedGone: boolean; status: string; containmentMode: string; containmentReason?: string }> {
  const handlers = new Map<string, ((event: any, ctx: ExtensionContext) => unknown)[]>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const fakePi = {
    on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(definition: { name: string; execute: (...args: any[]) => Promise<any> }) {
      tools.set(definition.name, definition);
    },
    registerCommand() {},
    getSettings() {
      return { codemode: { mode: "on" } };
    },
    getActiveTools() {
      return ["tool_search"];
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;
  piAsyncShell(fakePi);

  const sessionManager = { getSessionId: () => sessionId };
  const ctx = {
    cwd: tempCwd("pas-cancel-note-"),
    sessionManager,
    mode: "tui",
    hasUI: false,
    ui: {
      setStatus() {},
      notify() {},
      async select() {
        return undefined;
      },
    },
  } as unknown as ExtensionContext;
  const emit = async (event: { type: string; [key: string]: unknown }) => {
    for (const handler of handlers.get(event.type) ?? []) await handler(event, ctx);
  };

  await emit({ type: "session_start" });
  let handleId: string | undefined;
  try {
    const started = await tools.get("shell_start")!.execute(
      "start-cancel-note",
      { command: "Start-Sleep -Seconds 30", scope: "session", notify: false },
      undefined,
      undefined,
      ctx,
    );
    handleId = started.structuredContent.id as string;
    assert.match(handleId, /^sh_[0-9a-f]{8}$/);
    const statusBefore = await tools.get("shell_status")!.execute("status-before", { id: handleId }, undefined, undefined, ctx);
    const containmentPath = join(statusBefore.structuredContent.handles[0].log.dir as string, "containment.json");
    assert.equal(await waitFor(() => lstatSync(containmentPath, { throwIfNoEntry: false }) !== undefined, 5000), true);

    const cancelled = await tools.get("shell_cancel")!.execute(
      "cancel-note",
      { ids: handleId, ladder: "force" },
      undefined,
      undefined,
      ctx,
    );
    const text = (cancelled.content as { type: string; text?: string }[])
      .map((block) => block.text ?? "")
      .join("\n");
    const record = JSON.parse(readFileSync(containmentPath, "utf8")) as { mode: string; reason?: string };
    return {
      text,
      verifiedGone: cancelled.structuredContent.results[0].verifiedGone,
      status: cancelled.structuredContent.results[0].status,
      containmentMode: record.mode,
      containmentReason: record.reason,
    };
  } finally {
    if (handleId) {
      const alive = await tools.get("shell_status")!.execute("status-after", { id: handleId }, undefined, undefined, ctx);
      if (alive.structuredContent.handles[0]?.status === "running") {
        await tools.get("shell_cancel")!.execute("cleanup-cancel", { ids: handleId, ladder: "force" }, undefined, undefined, ctx);
      }
    }
    await emit({ type: "session_shutdown", reason: "quit" });
  }
}

test("shell_cancel tool output text states the Windows Job Object containment guarantee", windows, async () => {
  const result = await runCancelNoteProbe("cancel-job-note");
  assert.equal(result.containmentMode, "job", result.containmentReason);
  assert.equal(result.status, "cancelled");
  assert.equal(result.verifiedGone, true);
  assert.match(result.text, /windows/i);
  assert.match(result.text, /Job Object/i);
  assert.ok(result.text.includes(WINDOWS_JOB_CONTAINMENT_NOTE), result.text);
  assert.doesNotMatch(result.text, /detached descendants may survive/i);
});

test("shell_cancel tool output text states the Windows weak containment note when Job Objects are disabled", windows, async () => {
  const previous = process.env.PI_ASYNC_SHELL_DISABLE_JOB_OBJECT;
  process.env.PI_ASYNC_SHELL_DISABLE_JOB_OBJECT = "1";
  try {
    const result = await runCancelNoteProbe("cancel-taskkill-note");
    assert.equal(result.containmentMode, "taskkill", result.containmentReason);
    assert.equal(result.status, "cancelled");
    assert.equal(result.verifiedGone, true);
    assert.match(result.text, /windows/i);
    assert.match(result.text, /observed processes/i);
    assert.match(result.text, /detached descendants may survive/i);
    assert.ok(result.text.includes(WINDOWS_CONTAINMENT_NOTE), result.text);
  } finally {
    if (previous === undefined) delete process.env.PI_ASYNC_SHELL_DISABLE_JOB_OBJECT;
    else process.env.PI_ASYNC_SHELL_DISABLE_JOB_OBJECT = previous;
  }
});

test("a post-launch meta.json persist failure retries, reports a diagnostic and keeps the execution cancellable", windows, async () => {
  const diagnostics: string[] = [];
  const registry = new ShellRegistry({
    cwd: tempCwd("pas-persist-fail-"),
    sessionId: "persist-fail",
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const originalRename = fs.promises.rename;
  let renameCalls = 0;
  fs.promises.rename = (async (from: unknown, to: unknown) => {
    if (String(to).endsWith("meta.json")) {
      renameCalls += 1;
      const error = new Error("EPERM: operation not permitted, rename '" + String(to) + "'") as NodeJS.ErrnoException;
      error.code = "EPERM";
      error.syscall = "rename";
      throw error;
    }
    return (originalRename as (from: unknown, to: unknown) => Promise<void>)(from, to);
  }) as typeof fs.promises.rename;
  syncBuiltinESMExports();

  let handle: ShellHandle | undefined;
  try {
    handle = await registry.start({ command: "Start-Sleep -Seconds 30", scope: "session" });
    assert.equal(handle.status, "running");
    assert.equal(renameCalls, 7, "post-launch persist exhausts its bounded Windows rename retries");
    assert.match(diagnostics.join("\n"), /could not persist .* after launch/);
    assert.ok(diagnostics.join("\n").includes(handle.id));
    assert.equal(readdirSync(handle.log.dir).some((name) => name.endsWith(".tmp")), false, "failed persist leaves no tmp files");
  } finally {
    fs.promises.rename = originalRename;
    syncBuiltinESMExports();
  }
  try {
    const cancelled = await registry.cancel({ ids: handle!.id, ladder: "force" });
    assert.equal(cancelled[0]?.status, "cancelled");
    assert.equal(cancelled[0]?.verifiedGone, true);
  } finally {
    await registry.shutdown("quit");
  }
});

const fixture = fileURLToPath(new URL("./fixtures/windows-owner.ts", import.meta.url));

for (const scope of ["session", "workspace"] as const) {
  test("Windows hard owner exit with a " + scope + " pipe", windows, async () => {
    const cwd = tempCwd("pas-windows-");
    const shell = resolveShell();
    assert.equal(shell.dialect, "powershell");
    assert.match(shell.shell, /pwsh\.exe$/i);
    const owner = spawn(process.execPath, [fixture, cwd, scope], { stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(owner, "close");
    let stdout = "";
    let stderr = "";
    let root: ReturnType<typeof processIdentity>;
    owner.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    owner.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    const reader = new ShellRegistry({ cwd, sessionId: "adopter" });
    try {
      assert.equal(await waitFor(() => stdout.includes("\n") || owner.exitCode !== null, 45_000), true, stderr);
      assert.ok(stdout.includes("\n"), stderr);
      const handle = JSON.parse(stdout.trim()) as ShellHandle;
      root = processIdentity(handle.pid!);
      assert.ok(root, "the supervisor must have a verifiable identity");
      owner.kill("SIGKILL");
      await closed;
      if (scope === "session") {
        assert.equal(await waitFor(() => !identityAlive(root!), 45_000, 500), true, "owner EOF must stop the session supervisor");
        return;
      }
      assert.ok(lstatSync(join(reader.paths.workspaceDir, handle.id)).isSymbolicLink(), "promotion uses a junction");
      const lock = await acquireWorkspaceLockAsync(reader.paths, "adopter");
      assert.equal(lock.owned, true);
      reader.setWorkspaceOwner(lock.owned, lock.holder?.pid);
      assert.deepEqual((await reader.adoptWorkspace()).adopted, [handle.id]);
      const grep = await reader.read({ id: handle.id, mode: "grep", pattern: "^RFC_READY$" });
      assert.match(grep.text, /RFC_READY/);
      const [result] = await reader.cancel({ ids: handle.id, graceMs: 100 });
      assert.equal(result?.verifiedGone, true);
      assert.match(result?.note ?? "", /windows/i);
      assert.match(result?.note ?? "", /Job Object|observ|track/i);
    } finally {
      owner.kill("SIGKILL");
      await closed;
      if (root && identityAlive(root)) {
        try { execFileSync("taskkill.exe", ["/PID", String(root.pid), "/T", "/F"], { stdio: "ignore" }); }
        catch {}
      }
      await reader.shutdown("quit");
    }
  });
}

test("ConPTY redraw recording produces the expected fixture viewport", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-conpty-replay-"), sessionId: "conpty-replay" });
  try {
    const handle = await registry.start({ binding: "pty", command: "[Console]::Out.Write('progress 10%' + [string][char]13 + 'progress 99%' + [string][char]10); [Console]::Out.Write([string][char]27 + '[1;1Hfinal frame' + [string][char]27 + '[K' + [string][char]10)" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(result.outcomes[0]?.status, "completed");

    const recording = readFileSync(handle.log.combined, "utf8");
    assert.match(recording, /progress 99%/);
    assert.match(recording, /final frame/);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.equal(screen.text.trim(), "final frame", "only the final frame remains on the live ConPTY screen");
    assert.doesNotMatch(screen.text, /progress 10%/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("ConPTY accepts input and renders the recorded terminal", windows, async () => {
  const cwd = tempCwd("pas-conpty-");
  const registry = new ShellRegistry({ cwd, sessionId: "conpty" });
  try {
    const handle = await registry.start({ binding: "pty", command: "Write-Output 'RFC_READY'; $line = Read-Host 'input'; Write-Output ('got:' + $line)" });
    const ready = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000, until: { kind: "output", pattern: "RFC_READY" } });
    assert.ok(ready.matched);
    assert.equal((await registry.send({ id: handle.id, text: "test" })).wrote, true);
    assert.equal((await registry.send({ id: handle.id, keys: ["Enter"] })).wrote, true);
    const exit = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(exit.outcomes[0]?.status, "completed");
    const recording = await registry.read({ id: handle.id, stripAnsi: false });
    assert.match(recording.text, /got:test/);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(screen.text, /got:test/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("Git Bash runs multiline and quoted scripts intact", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-bash-multi-"), sessionId: "bash-multi", env: { ...process.env, PI_ASYNC_SHELL: testShell() } });
  try {
    const command = [
      "set -euo pipefail",
      "value='single \"double\" $literal'",
      "printf 'ML_BEGIN\\n'",
      "printf 'value=%s\\n' \"$value\"",
      'if [ -n "$value" ]; then',
      "  cat <<'EOF'",
      'heredoc "quoted" $HOME',
      "  second line",
      "EOF",
      "fi",
      "printf 'ML_END\\n'",
    ].join("\n");
    const handle = await registry.start({ command, scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(result.outcomes[0]?.status, "completed", result.outcomes[0]?.error);
    const output = await registry.read({ id: handle.id, stream: "combined", stripAnsi: true });
    assert.match(output.text, /value=single "double" \$literal/);
    assert.match(output.text, /heredoc "quoted" \$HOME/);
    assert.match(output.text, /  second line/);
    assert.match(output.text, /ML_END/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("Git Bash runs commands longer than 16 KB intact on pipe and PTY", windows, async () => {
  const registry = new ShellRegistry({ cwd: tempCwd("pas-bash-long-"), sessionId: "bash-long", env: { ...process.env, PI_ASYNC_SHELL: testShell() } });
  const tokens = Array.from({ length: 280 }, (_, i) => `tok${String(i).padStart(3, "0")}_${"x".repeat(40)}`);
  const command = [
    "if [ -n \"" + '${PI_ASYNC_SHELL_COMMAND+x}' + "\" ]; then printf 'ENV_LEAK\\n'; exit 7; fi",
    ...tokens.map((token) => `printf '%s\\n' '${token}'`),
  ].join("\n");
  assert.ok(command.length > 16_000);
  try {
    for (const binding of ["pipe", "pty"] as const) {
      const handle = await registry.start({ command, binding, scope: "session" });
      const result = await registry.awaitHandles({ ids: handle.id, waitMs: 45_000 });
      assert.equal(result.outcomes[0]?.status, "completed", `${binding}: ${result.outcomes[0]?.error}`);
      const output = await registry.read({ id: handle.id, stream: "combined", mode: "tail", lines: 2000, maxBytes: 51_200, stripAnsi: true });
      assert.doesNotMatch(output.text, /ENV_LEAK/);
      for (const token of tokens) assert.ok(output.text.includes(token), `${binding} lost token ${token}`);
    }
  } finally {
    await registry.shutdown("quit");
  }
});
