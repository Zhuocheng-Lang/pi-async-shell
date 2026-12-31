// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { mkdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { registryPaths } from "../../src/core/paths.ts";
import { acquireWorkspaceLock, releaseWorkspaceLock } from "../../src/core/workspace-lock.ts";

const [cwd, sessionId, agentDir] = process.argv.slice(2);
if (!cwd || !sessionId) throw new Error("missing cwd or sessionId");
const paths = registryPaths(cwd, sessionId, process.pid, agentDir);
const guard = join(dirname(paths.lockFile), "active-holder-guard");
let result = { acquired: false, overlap: false };
const lock = acquireWorkspaceLock(paths, sessionId);
if (lock.owned && lock.holder) {
  result.acquired = true;
  try {
    mkdirSync(guard);
    await new Promise((resolve) => setTimeout(resolve, 150));
  } catch {
    result.overlap = true;
  } finally {
    try { rmdirSync(guard); } catch {}
    releaseWorkspaceLock(paths, lock.holder.ownerToken);
  }
}
process.stdout.write(JSON.stringify(result) + "\n");
