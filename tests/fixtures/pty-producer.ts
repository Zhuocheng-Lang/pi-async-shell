// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { ShellRegistry } from "../../src/core/registry.ts";
import { acquireWorkspaceLockAsync } from "../../src/core/workspace-lock.ts";
import { resolveShell } from "../../src/core/shell-policy.ts";

const cwd = process.argv[2];
const command = process.argv[3];
const mode = process.argv[4];
const promote = mode === "promote";
const binding = process.argv[5] === "pipe" ? "pipe" : "pty";
if (!cwd || !command) throw new Error("usage: pty-producer.ts <cwd> <command> [workspace|promote|session|exit] [pipe|pty]");

const registry = new ShellRegistry({
  cwd,
  sessionId: "producer",
  env: { ...process.env, PI_ASYNC_SHELL: process.platform === "win32" ? resolveShell({ PI_ASYNC_SHELL: "git-bash" }).shell : "/bin/sh" },
});
const lock = await acquireWorkspaceLockAsync(registry.paths, "producer");
registry.setWorkspaceOwner(lock.owned, lock.holder?.pid);

const started = await registry.start({
  command,
  binding,
  scope: promote || mode === "session" ? "session" : "workspace",
});

const handle = promote ? await registry.promote({ id: started.id, to: "workspace" }) : started;
process.stdout.write(`${JSON.stringify({ id: handle.id, dir: handle.log.dir, scope: handle.scope })}\n`);

if (mode === "exit") process.exit(0);
setInterval(() => {}, 1000);
