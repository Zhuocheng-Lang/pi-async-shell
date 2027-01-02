// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import piAsyncShell from "../src/extension.ts";
import { tempCwd, testShell, waitFor } from "./helpers.ts";

interface ToolExposureView {
  name: string;
  exposure?: string;
  namespace?: { name: string };
}

interface FakeHost {
  pi: ExtensionAPI;
  activeTools: string[];
  settings: { codemode: { mode: "on" | "only" } };
  emit(event: Record<string, unknown>, ctx: ExtensionContext): Promise<unknown[]>;
  callTool(name: string, params: Record<string, unknown>, ctx: ExtensionContext): Promise<any>;
  toolDefinition(name: string): ToolExposureView;
}

function createFakeHost(options: { activeTools?: string[] } = {}): FakeHost {
  const handlers = new Map<string, ((event: never, ctx: ExtensionContext) => unknown)[]>();
  const tools = new Map<string, ToolExposureView & { execute: (...args: any[]) => Promise<any> }>();
  const host: FakeHost = {
    activeTools: options.activeTools ?? ["read", "bash", "tool_search"],
    settings: { codemode: { mode: "on" } },
    pi: {
      on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => undefined;
      },
      registerTool(definition: ToolExposureView & { execute: (...args: any[]) => Promise<any> }) {
        tools.set(definition.name, definition);
      },
      registerCommand() {},
      getSettings() {
        return host.settings;
      },
      getActiveTools() {
        return [...host.activeTools];
      },
      sendMessage() {},
    } as unknown as ExtensionAPI,
    async emit(event, ctx) {
      const results: unknown[] = [];
      for (const handler of handlers.get(event.type as string) ?? []) {
        results.push(await handler(event as never, ctx));
      }
      return results;
    },
    async callTool(name, params, ctx) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool.execute(`call-${name}`, params, undefined, undefined, ctx);
    },
    toolDefinition(name) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} is registered`);
      return tool;
    },
  };
  return host;
}

function fakeContext(cwd: string, sessionId: string): ExtensionContext {
  return {
    cwd,
    sessionManager: { getSessionId: () => sessionId },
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
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startSleep(host: FakeHost, ctx: ExtensionContext): Promise<{ id: string; pid: number }> {
  const started = await host.callTool(
    "shell_start",
    {
      command: "sleep 30",
      scope: "session",
      notify: false,
    },
    ctx,
  );
  const id = started.structuredContent.id as string;
  assert.match(id, /^sh_[0-9a-f]{8}$/);
  const status = await host.callTool("shell_status", { id }, ctx);
  const handle = status.structuredContent.handles.find((entry: { id: string }) => entry.id === id);
  assert.ok(handle?.pid);
  assert.equal(isAlive(handle.pid), true);
  return { id, pid: handle.pid };
}

async function statusIds(host: FakeHost, ctx: ExtensionContext): Promise<string[]> {
  const status = await host.callTool("shell_status", {}, ctx);
  return status.structuredContent.handles.map((handle: { id: string }) => handle.id);
}

test("two extension factory activations sharing one module keep registries and shutdowns isolated", { timeout: 60_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const cwd = tempCwd("pas-concurrent-factories-");
  const first = createFakeHost();
  const second = createFakeHost();
  piAsyncShell(first.pi);
  piAsyncShell(second.pi);
  const firstCtx = fakeContext(cwd, `first-${Date.now()}`);
  const secondCtx = fakeContext(cwd, `second-${Date.now()}`);
  const pids: number[] = [];
  try {
    await first.emit({ type: "session_start", reason: "startup" }, firstCtx);
    await second.emit({ type: "session_start", reason: "startup" }, secondCtx);

    const firstWork = await startSleep(first, firstCtx);
    const secondWork = await startSleep(second, secondCtx);
    pids.push(firstWork.pid, secondWork.pid);

    assert.deepEqual(await statusIds(first, firstCtx), [firstWork.id]);
    assert.deepEqual(await statusIds(second, secondCtx), [secondWork.id]);

    await first.emit({ type: "session_shutdown", reason: "quit" }, firstCtx);
    assert.equal(await waitFor(() => !isAlive(firstWork.pid)), true, "first session process exits");

    assert.deepEqual(await statusIds(second, secondCtx), [secondWork.id]);
    assert.equal(isAlive(secondWork.pid), true, "second session process survives first shutdown");

    await second.emit({ type: "session_shutdown", reason: "quit" }, secondCtx);
    assert.equal(await waitFor(() => !isAlive(secondWork.pid)), true, "second session process exits on its own shutdown");
  } finally {
    for (const pid of pids) {
      if (!isAlive(pid)) continue;
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await first.emit({ type: "session_shutdown", reason: "quit" }, firstCtx);
    await second.emit({ type: "session_shutdown", reason: "quit" }, secondCtx);
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("concurrent sessions sharing one loaded extension are routed by their own contexts", { timeout: 60_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const cwd = tempCwd("pas-shared-extension-");
  const shared = createFakeHost();
  piAsyncShell(shared.pi);
  const firstCtx = fakeContext(cwd, `shared-first-${Date.now()}`);
  const secondCtx = fakeContext(cwd, `shared-second-${Date.now()}`);
  const pids: number[] = [];
  try {
    await shared.emit({ type: "session_start", reason: "startup" }, firstCtx);
    await shared.emit({ type: "session_start", reason: "startup" }, secondCtx);

    const firstWork = await startSleep(shared, firstCtx);
    const secondWork = await startSleep(shared, secondCtx);
    pids.push(firstWork.pid, secondWork.pid);

    assert.deepEqual(await statusIds(shared, firstCtx), [firstWork.id]);
    assert.deepEqual(await statusIds(shared, secondCtx), [secondWork.id]);

    await shared.emit({ type: "session_shutdown", reason: "quit" }, firstCtx);
    assert.equal(await waitFor(() => !isAlive(firstWork.pid)), true);

    assert.deepEqual(await statusIds(shared, secondCtx), [secondWork.id]);
    assert.equal(isAlive(secondWork.pid), true);

    await shared.emit({ type: "session_shutdown", reason: "quit" }, secondCtx);
    assert.equal(await waitFor(() => !isAlive(secondWork.pid)), true);
  } finally {
    for (const pid of pids) {
      if (!isAlive(pid)) continue;
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await shared.emit({ type: "session_shutdown", reason: "quit" }, firstCtx);
    await shared.emit({ type: "session_shutdown", reason: "quit" }, secondCtx);
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("a reloaded session keeps and releases the workspace writer lock", { timeout: 60_000 }, async () => {
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = testShell();
  const cwd = tempCwd("pas-reload-lock-");
  const host = createFakeHost();
  piAsyncShell(host.pi);
  const sessionId = `reload-lock-${Date.now()}`;
  const firstCtx = fakeContext(cwd, sessionId);
  const lockFile = join(cwd, ".pi", "async-shell", "workspace", ".lock");
  try {
    await host.emit({ type: "session_start", reason: "startup" }, firstCtx);
    const initial = await host.callTool("shell_status", {}, firstCtx);
    assert.equal(initial.structuredContent.workspaceOwner, true);
    assert.equal(existsSync(lockFile), true);

    await host.emit({ type: "session_shutdown", reason: "reload" }, firstCtx);
    assert.equal(existsSync(lockFile), true, "the reload handoff keeps the lock");

    const reloadedCtx = fakeContext(cwd, sessionId);
    await host.emit({ type: "session_start", reason: "reload" }, reloadedCtx);
    const reloaded = await host.callTool("shell_status", {}, reloadedCtx);
    assert.equal(reloaded.structuredContent.workspaceOwner, true);

    await host.emit({ type: "session_shutdown", reason: "new" }, reloadedCtx);
    assert.equal(existsSync(lockFile), false, "shutdown after a reload releases the inherited workspace lock");

    const nextCtx = fakeContext(cwd, `next-${Date.now()}`);
    await host.emit({ type: "session_start", reason: "startup" }, nextCtx);
    const next = await host.callTool("shell_status", {}, nextCtx);
    assert.equal(next.structuredContent.workspaceOwner, true, "the next session can own the workspace");
    await host.emit({ type: "session_shutdown", reason: "quit" }, nextCtx);
  } finally {
    await host.emit({ type: "session_shutdown", reason: "quit" }, firstCtx);
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});

test("deferred tools are used only while tool_search is active to discover them", async () => {
  const previousExposure = process.env.PI_ASYNC_SHELL_EXPOSURE;
  const previousShell = process.env.PI_ASYNC_SHELL;
  delete process.env.PI_ASYNC_SHELL_EXPOSURE;
  process.env.PI_ASYNC_SHELL = testShell();
  const cwd = tempCwd("pas-exposure-gate-");
  const deferredNames = ["shell_await", "shell_read", "shell_promote", "shell_send", "shell_cancel", "shell_status"];
  const allNames = ["shell_start", ...deferredNames];
  const freshHost = createFakeHost({ activeTools: ["read", "bash", "edit", "write"] });
  const searchHost = createFakeHost({ activeTools: ["read", "bash", "tool_search"] });
  piAsyncShell(freshHost.pi);
  piAsyncShell(searchHost.pi);
  const freshCtx = fakeContext(cwd, `fresh-${Date.now()}`);
  const searchCtx = fakeContext(cwd, `search-${Date.now()}`);
  const exposureOf = (host: FakeHost, name: string) => host.toolDefinition(name).exposure ?? "direct";
  try {
    await freshHost.emit({ type: "session_start", reason: "startup" }, freshCtx);
    for (const name of allNames) {
      assert.equal(exposureOf(freshHost, name), "direct", `${name} is direct without tool_search`);
      assert.equal(freshHost.toolDefinition(name).namespace, undefined);
    }

    await searchHost.emit({ type: "session_start", reason: "startup" }, searchCtx);
    assert.equal(exposureOf(searchHost, "shell_start"), "direct");
    for (const name of deferredNames) {
      assert.equal(exposureOf(searchHost, name), "deferred", `${name} is deferred with tool_search`);
    }

    searchHost.activeTools.splice(searchHost.activeTools.indexOf("tool_search"), 1);
    await searchHost.emit({ type: "before_agent_start" }, searchCtx);
    for (const name of allNames) {
      assert.equal(exposureOf(searchHost, name), "direct", `${name} becomes direct when tool_search turns off`);
    }

    freshHost.activeTools.push("tool_search");
    await freshHost.emit({ type: "before_agent_start" }, freshCtx);
    for (const name of deferredNames) {
      assert.equal(exposureOf(freshHost, name), "deferred", `${name} defers once tool_search is active`);
    }

    freshHost.settings.codemode.mode = "only";
    await freshHost.emit({ type: "before_agent_start" }, freshCtx);
    for (const name of allNames) {
      assert.equal(exposureOf(freshHost, name), "direct", `${name} stays direct in codemode-only mode`);
    }
  } finally {
    await freshHost.emit({ type: "session_shutdown", reason: "quit" }, freshCtx);
    await searchHost.emit({ type: "session_shutdown", reason: "quit" }, searchCtx);
    if (previousExposure === undefined) delete process.env.PI_ASYNC_SHELL_EXPOSURE;
    else process.env.PI_ASYNC_SHELL_EXPOSURE = previousExposure;
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
});
