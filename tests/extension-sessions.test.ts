// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import piAsyncShell from "../src/extension.ts";
import { tempCwd, waitFor } from "./helpers.ts";

interface FakeHost {
  pi: ExtensionAPI;
  emit(event: Record<string, unknown>, ctx: ExtensionContext): Promise<unknown[]>;
  callTool(name: string, params: Record<string, unknown>, ctx: ExtensionContext): Promise<any>;
}

function createFakeHost(): FakeHost {
  const handlers = new Map<string, ((event: never, ctx: ExtensionContext) => unknown)[]>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  const host: FakeHost = {
    pi: {
      on(event: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => undefined;
      },
      registerTool(definition: { name: string; execute: (...args: any[]) => Promise<any> }) {
        tools.set(definition.name, definition);
      },
      registerCommand() {},
      getSettings() {
        return { codemode: { mode: "on" } };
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
      inlineSettleMs: 0,
      notifyOnCompletion: false,
      triggerOnCompletion: false,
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
  process.env.PI_ASYNC_SHELL = "/bin/sh";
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
