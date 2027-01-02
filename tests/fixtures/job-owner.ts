// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { ShellRegistry } from "../../src/core/registry.ts";
import { acquireWorkspaceLockAsync } from "../../src/core/workspace-lock.ts";

const [cwd, command] = process.argv.slice(2);
if (!cwd || !command) throw new Error("missing test cwd or command");
const registry = new ShellRegistry({ cwd, sessionId: "job-owner-producer" });
const lock = await acquireWorkspaceLockAsync(registry.paths, "job-owner-producer");
registry.setWorkspaceOwner(lock.owned, lock.holder?.pid);
const handle = await registry.start({
  command,
  scope: "workspace",
  env: { NODE_EXE: process.execPath },
  ready: { pattern: "ESCAPEES_READY", stream: "combined" },
});
const ready = await registry.awaitHandles({
  ids: handle.id,
  until: { kind: "ready" },
  waitMs: 20_000,
});
if (ready.timedOutWaiting || !registry.get(handle.id)?.readyAt) throw new Error("workspace command did not become ready");
process.stdout.write(JSON.stringify(handle) + "\n");
setInterval(() => {}, 1000);
