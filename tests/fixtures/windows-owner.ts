// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { ShellRegistry } from "../../src/core/registry.ts";
import { acquireWorkspaceLockAsync } from "../../src/core/workspace-lock.ts";

const [cwd, scope] = process.argv.slice(2);
if (!cwd || (scope !== "session" && scope !== "workspace")) throw new Error("missing test cwd or scope");
const registry = new ShellRegistry({ cwd, sessionId: "producer" });
const lock = await acquireWorkspaceLockAsync(registry.paths, "producer");
registry.setWorkspaceOwner(lock.owned, lock.holder?.pid);
const handle = await registry.start({ command: "echo RFC_READY; while :; do sleep 1; done", scope: "session" });
const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000, until: { kind: "output", pattern: "^RFC_READY$" } });
if (!result.matched) throw new Error("Git Bash did not report readiness");
if (scope === "workspace") await registry.promote({ id: handle.id, to: "workspace" });
process.stdout.write(JSON.stringify(handle) + "\n");
setInterval(() => {}, 1000);
