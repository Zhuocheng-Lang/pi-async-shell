// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { bootId, processIdentity } from "../src/core/platform/identity.ts";
import { pty } from "../src/core/platform/capabilities.ts";
import { acquireWorkspaceLock, acquireWorkspaceLockAsync, readLock, releaseWorkspaceLock } from "../src/core/workspace-lock.ts";
import { makeRegistry, releaseGate, tempCwd, waitFor } from "./helpers.ts";

const producerPath = fileURLToPath(new URL("./fixtures/pty-producer.ts", import.meta.url));
const producerCommand = "sh -c 'sleep 0.8; echo workspace-done'";

function writeRunningWorkspaceRecord(
  registry: ReturnType<typeof makeRegistry>,
  id: string,
  adoptAttempts = 0,
): void {
  const dir = join(registry.paths.workspaceDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      version: 1,
      id,
      name: "ghost",
      command: "sleep 999",
      cwd: registry.cwd,
      scope: "workspace",
      binding: "pipe",
      status: "running",
      startedAt: Date.now() - 60_000,
      log: {
        dir,
        stdout: join(dir, "stdout.log"),
        stderr: join(dir, "stderr.log"),
        combined: join(dir, "combined.log"),
      },
      bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
      identity: { bootId: bootId(), pid: 999_999, start: 1 },
      durable: true,
      adoptAttempts,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    }),
  );
}

test("a signal in the exit record outranks its exit code on adoption", async () => {
  const cwd = tempCwd("pas-ws-signal-");
  const registry = makeRegistry(cwd, { sessionId: "adopter" });
  registry.setWorkspaceOwner(true);
  const id = "sh_51a1a11e";
  try {
    writeRunningWorkspaceRecord(registry, id);
    writeFileSync(
      join(registry.paths.workspaceDir, id, "exit.json"),
      JSON.stringify({ exitCode: 0, signal: "SIGTERM", endedAt: Date.now() }),
    );
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted.finalized, [id]);
    const handle = registry.status({ id }).handles[0];
    assert.equal(handle?.status, "failed", "a signal death is not a completion");
    assert.equal(handle?.signal, "SIGTERM");
    assert.equal(handle?.exitCode, null, "a signal death has no exit code to report");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a workspace execution survives its parent and is re-adopted", async () => {
  const cwd = tempCwd("pas-ws-");
  const command = `${releaseGate}; echo workspace-done`;
  const produced = spawnSync(process.execPath, [producerPath, cwd, command, "exit", "pipe"], { encoding: "utf8", timeout: 30000 });
  assert.equal(produced.status, 0, produced.stderr);
  const record = JSON.parse(produced.stdout.trim()) as { id: string; dir: string };
  assert.match(record.id, /^sh_[0-9a-f]{8}$/);

  const registry = makeRegistry(cwd, { sessionId: "adopter" });
  registry.setWorkspaceOwner(true);
  try {
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted.adopted, [record.id]);
    writeFileSync(join(record.dir, "release"), "");

    assert.equal(
      await waitFor(() => registry.status({ id: record.id }).handles[0]?.status === "completed", 10000),
      true,
    );
    const read = await registry.read({ id: record.id, stream: "combined" });
    assert.match(read.text, /workspace-done/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a workspace execution that exited while Pi was away is finalized on adoption", async () => {
  const cwd = tempCwd("pas-ws-");
  const command = `${releaseGate}; echo finalized-workspace`;
  const produced = spawnSync(process.execPath, [producerPath, cwd, command, "exit", "pipe"], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(produced.status, 0, produced.stderr);
  const record = JSON.parse(produced.stdout.trim()) as { id: string; dir: string };

  const meta = JSON.parse(readFileSync(join(record.dir, "meta.json"), "utf8"));
  assert.ok(["starting", "running"].includes(meta.status), `unexpected producer status: ${meta.status}`);
  writeFileSync(join(record.dir, "release"), "");
  assert.equal(await waitFor(() => existsSync(join(record.dir, "exit.json")), 10_000), true);

  const registry = makeRegistry(cwd, { sessionId: "adopter" });
  registry.setWorkspaceOwner(true);
  try {
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted.finalized, [record.id]);
    assert.deepEqual(adopted.adopted, []);
    assert.equal(registry.status({ id: record.id }).handles[0]?.status, "completed");
    assert.match((await registry.read({ id: record.id })).text, /finalized-workspace/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an unprovable workspace record becomes lost, never completed", async () => {
  const cwd = tempCwd("pas-ws-");
  const registry = makeRegistry(cwd, { sessionId: "adopter" });
  registry.setWorkspaceOwner(true);
  try {
    writeRunningWorkspaceRecord(registry, "sh_deadbeef");
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted.lost, ["sh_deadbeef"]);
    assert.equal(registry.status({ id: "sh_deadbeef" }).handles[0]?.status, "lost");
  } finally {
    await registry.shutdown("quit");
  }
});

test("adoption stops at the restart limit and records the reason", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-"), { sessionId: "adopter" });
  registry.setWorkspaceOwner(true);
  try {
    writeRunningWorkspaceRecord(registry, "sh_restart", 5);
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted.lost, ["sh_restart"]);
    const handle = registry.status({ id: "sh_restart" }).handles[0];
    assert.equal(handle?.status, "lost");
    assert.match(handle?.error ?? "", /restart limit exceeded/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("one writer owns the workspace; a second process is read-only", async () => {
  const cwd = tempCwd("pas-ws-");
  const owner = makeRegistry(cwd, { sessionId: "owner" });
  const observer = makeRegistry(cwd, { sessionId: "observer" });
  let ownerToken = "";
  try {
    const first = acquireWorkspaceLock(owner.paths, "owner");
    ownerToken = first.holder?.ownerToken ?? "";
    assert.equal(first.owned, true);
    assert.equal(readLock(owner.paths)?.pid, process.pid);

    const second = acquireWorkspaceLock(observer.paths, "observer");
    assert.equal(second.owned, false);
    assert.equal(second.holder?.sessionId, "owner");
    observer.setWorkspaceOwner(second.owned, second.holder?.pid);
    assert.equal(observer.status().workspaceOwner, false);
  } finally {
    releaseWorkspaceLock(owner.paths, ownerToken);
    await owner.shutdown("quit");
    await observer.shutdown("quit");
  }
});

test("workspace locks recover stale or corrupt holders and never release another pid", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-"), { sessionId: "lock-test" });
  try {
    writeFileSync(
      registry.paths.lockFile,
      JSON.stringify({ bootId: bootId(), pid: 999_999, start: 1, sessionId: "dead", acquiredAt: 1 }),
    );
    const stale = acquireWorkspaceLock(registry.paths, "lock-test");
    assert.equal(stale.owned, true, "a dead holder cannot keep the lock");
    releaseWorkspaceLock(registry.paths, stale.holder?.ownerToken ?? "");

    writeFileSync(registry.paths.lockFile, "{");
    const corrupt = acquireWorkspaceLock(registry.paths, "lock-test");
    assert.equal(corrupt.owned, true, "a torn lock is stale by definition");

    const foreignPid = process.pid + 1;
    writeFileSync(
      registry.paths.lockFile,
      JSON.stringify({ bootId: bootId(), pid: foreignPid, start: 1, sessionId: "other", acquiredAt: 1 }),
    );
    releaseWorkspaceLock(registry.paths, "not-a-token");
    assert.equal(readLock(registry.paths)?.pid, foreignPid, "a non-holder must not unlink the lock");
    releaseWorkspaceLock(registry.paths, corrupt.holder?.ownerToken ?? "");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a read-only observer never adopts workspace handles", async () => {
  const cwd = tempCwd("pas-ws-");
  const producer = spawnSync(process.execPath, [producerPath, cwd, producerCommand, "exit", "pipe"], { encoding: "utf8", timeout: 30000 });
  assert.equal(producer.status, 0, producer.stderr);
  const registry = makeRegistry(cwd, { sessionId: "observer" });
  registry.setWorkspaceOwner(false, 999);
  try {
    const adopted = await registry.adoptWorkspace();
    assert.deepEqual(adopted, { adopted: [], lost: [], finalized: [] });

    const records = registry.status().handles;
    assert.equal(records.length, 1);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a read-only observer can inspect but cannot mutate workspace executions", { skip: !pty }, async () => {
  const cwd = tempCwd("pas-ws-");
  const owner = makeRegistry(cwd, { sessionId: "owner" });
  owner.setWorkspaceOwner(true);
  const observer = makeRegistry(cwd, { sessionId: "observer" });
  observer.setWorkspaceOwner(false, process.pid);
  try {
    const handle = await owner.start({ command: "sleep 60", binding: "pty", scope: "workspace" });
    await assert.rejects(
      () => observer.start({ command: "echo must-not-run", scope: "workspace" }),
      /writer lock|read-only/,
    );

    const ownSession = await observer.start({ command: "sleep 60", scope: "session" });
    await assert.rejects(() => observer.promote({ id: ownSession.id }), /writer lock|read-only/);
    await assert.rejects(() => observer.send({ id: handle.id, text: "x" }), /writer lock|read-only/);
    await assert.rejects(() => observer.cancel({ ids: handle.id, ladder: "force" }), /writer lock|read-only/);
    await assert.doesNotReject(() => observer.read({ id: handle.id }));

    observer.setWorkspaceOwner(true);
    await observer.cancel({ ids: ownSession.id, ladder: "force" });
    await owner.cancel({ ids: handle.id, ladder: "force" });
  } finally {
    await observer.shutdown("quit");
    await owner.shutdown("quit");
  }
});

test("a workspace completion an await reported is not surfaced again", async () => {
  const cwd = tempCwd("pas-ws-");
  const registry = makeRegistry(cwd, { sessionId: "awaiter" });
  registry.setWorkspaceOwner(true);
  try {
    const awaited = await registry.start({
      command: "echo awaited-workspace",
      scope: "workspace",
      notify: true,
    });
    const outcome = await registry.awaitHandles({ ids: awaited.id, waitMs: 20_000 });
    assert.equal(outcome.settled, true);

    const metaPath = join(registry.paths.workspaceDir, awaited.id, "meta.json");
    assert.equal(
      await waitFor(() => {
        try {
          return JSON.parse(readFileSync(metaPath, "utf8")).consumedByAwait === true;
        } catch {
          return false;
        }
      }, 10_000),
      true,
      "the consumed flag must be persisted",
    );
    assert.deepEqual(registry.workspaceCompletions(), [], "an awaited record is not offered again");
    const marker = JSON.parse(
      readFileSync(join(registry.paths.workspaceDir, awaited.id, ".surfaced"), "utf8"),
    ) as { reason?: string };
    assert.equal(marker.reason, "consumedByAwait");

    const unwatched = await registry.start({
      command: "echo unwatched-workspace",
      scope: "workspace",
      notify: true,
    });
    let surfaced: string[] = [];
    assert.equal(
      await waitFor(() => {
        surfaced = registry.workspaceCompletions().map((record) => record.id);
        return surfaced.length > 0;
      }, 20_000),
      true,
      "an unawaited record must still be surfaced",
    );
    assert.deepEqual(surfaced, [unwatched.id]);
    assert.deepEqual(registry.workspaceCompletions(), [], "a surfaced record is not offered twice");
  } finally {
    await registry.shutdown("quit");
  }
});

test("releasing with an old owner token cannot remove a newer lock", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-token-"), { sessionId: "token-test" });
  try {
    const first = acquireWorkspaceLock(registry.paths, "token-test");
    assert.equal(first.owned, true);
    const token1 = first.holder?.ownerToken;
    assert.ok(token1);
    const replacement = { ...first.holder!, ownerToken: "replacement-token-2", acquiredAt: Date.now() + 1 };
    writeFileSync(registry.paths.lockFile, JSON.stringify(replacement));

    releaseWorkspaceLock(registry.paths, token1);
    assert.equal(readLock(registry.paths)?.ownerToken, replacement.ownerToken);
    releaseWorkspaceLock(registry.paths, replacement.ownerToken);
    assert.equal(readLock(registry.paths), undefined);
  } finally {
    await registry.shutdown("quit");
  }
});

test("releaseWorkspaceLock requires both the current pid and the matching ownerToken", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-pid-token-"), { sessionId: "pid-token-test" });
  try {
    const acquired = acquireWorkspaceLock(registry.paths, "pid-token-test");
    assert.equal(acquired.owned, true);
    const holder = acquired.holder;
    assert.ok(holder);

    const foreignPid = process.pid + 10_000;
    writeFileSync(
      registry.paths.lockFile,
      JSON.stringify({ ...holder, pid: foreignPid, start: holder.start + 1 }),
    );
    releaseWorkspaceLock(registry.paths, holder.ownerToken);
    assert.equal(
      readLock(registry.paths)?.pid,
      foreignPid,
      "a lock record for another pid is not unlinked even when the token matches",
    );

    writeFileSync(registry.paths.lockFile, JSON.stringify(holder));
    releaseWorkspaceLock(registry.paths, "different-token");
    assert.ok(readLock(registry.paths), "the same pid with a different token still holds the lock");

    releaseWorkspaceLock(registry.paths, holder.ownerToken);
    assert.equal(readLock(registry.paths), undefined, "matching pid and token release the lock");
  } finally {
    await registry.shutdown("quit");
  }
});

test("stale lock cleanup never removes or overwrites a lock a competitor wrote after inspection", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-reclaim-"), { sessionId: "reclaim-test" });
  const gateDir = join(dirname(registry.paths.lockFile), ".lock-gate");
  try {
    writeFileSync(registry.paths.lockFile, "{");
    const first = acquireWorkspaceLock(registry.paths, "reclaim-test");
    assert.equal(first.owned, true, "a torn lock is reclaimed without removing another owner");
    const token = first.holder?.ownerToken ?? "";

    const blocked = acquireWorkspaceLock(registry.paths, "competitor");
    assert.equal(blocked.owned, false);
    assert.equal(blocked.reason, "another process owns this workspace");
    releaseWorkspaceLock(registry.paths, "wrong-token");
    assert.equal(readLock(registry.paths)?.ownerToken, token);

    releaseWorkspaceLock(registry.paths, token);
    assert.equal(readLock(registry.paths), undefined);
    const second = acquireWorkspaceLock(registry.paths, "next-owner");
    assert.equal(second.owned, true);
    releaseWorkspaceLock(registry.paths, second.holder?.ownerToken ?? "");
    assert.deepEqual(readdirSync(gateDir), [], "gate tickets and choosing markers are cleaned up");
  } finally {
    await registry.shutdown("quit");
  }
});

test("async workspace lock acquisition returns immediately when a live owner holds the lock", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-async-lock-"), { sessionId: "async-lock" });
  try {
    const first = acquireWorkspaceLock(registry.paths, "async-lock");
    assert.equal(first.owned, true);
    const started = Date.now();
    const second = await acquireWorkspaceLockAsync(registry.paths, "other", { timeoutMs: 5_000, retryDelayMs: 200 });
    assert.equal(second.owned, false);
    assert.equal(second.reason, "another process owns this workspace");
    assert.ok(Date.now() - started < 3_000, "a confirmed live owner is not retried for the timeout budget");
    releaseWorkspaceLock(registry.paths, first.holder?.ownerToken ?? "");
  } finally {
    await registry.shutdown("quit");
  }
});

test("workspace lock gate recovers dead tickets and never removes live or unknown tickets", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-gate-"), { sessionId: "gate-test" });
  const gateDir = join(dirname(registry.paths.lockFile), ".lock-gate");
  const start = processIdentity(process.pid)?.start ?? 0;
  try {
    const deadName = `t-0000000001-${"a".repeat(24)}`;
    mkdirSync(gateDir, { recursive: true });
    writeFileSync(join(gateDir, deadName), JSON.stringify({ pid: 999_999, start: 1, bootId: bootId() }));
    const first = acquireWorkspaceLock(registry.paths, "gate-test");
    assert.equal(first.owned, true, "a dead gate ticket is cleaned and never blocks a new owner");
    releaseWorkspaceLock(registry.paths, first.holder?.ownerToken ?? "");
    assert.deepEqual(readdirSync(gateDir), []);

    const liveName = `t-0000000001-${"b".repeat(24)}`;
    const livePath = join(gateDir, liveName);
    writeFileSync(livePath, JSON.stringify({ pid: process.pid, start, bootId: bootId() }));
    const blocked = acquireWorkspaceLock(registry.paths, "second-owner");
    assert.equal(blocked.owned, false, "an earlier live gate ticket blocks lock acquisition");
    assert.ok(existsSync(livePath), "a live ticket file is never removed by a contender");
    unlinkSync(livePath);

    const unknownName = `t-0000000001-${"c".repeat(24)}`;
    const unknownPath = join(gateDir, unknownName);
    writeFileSync(unknownPath, "not json");
    const unknownBlocked = acquireWorkspaceLock(registry.paths, "third-owner");
    assert.equal(unknownBlocked.owned, false, "an unreadable gate ticket fails closed");
    assert.ok(existsSync(unknownPath), "an unknown ticket is never deleted");
    unlinkSync(unknownPath);

    const after = acquireWorkspaceLock(registry.paths, "after-cleanup");
    assert.equal(after.owned, true);
    releaseWorkspaceLock(registry.paths, after.holder?.ownerToken ?? "");
    assert.deepEqual(readdirSync(gateDir), []);
  } finally {
    await registry.shutdown("quit");
  }
});

test("concurrent contenders never acquire one dead lock simultaneously", { timeout: 90_000 }, async () => {
  const cwd = tempCwd("pas-ws-race-");
  const sessionId = "race-session";
  const lockDir = join(cwd, ".pi", "async-shell", "workspace");
  mkdirSync(lockDir, { recursive: true });
  const fixture = fileURLToPath(new URL("./fixtures/lock-contender.ts", import.meta.url));
  const agentDir = tempCwd("pas-agent-dir-");
  const rounds = 4;
  for (let round = 0; round < rounds; round += 1) {
    writeFileSync(
      join(lockDir, ".lock"),
      JSON.stringify({ bootId: bootId(), pid: 999_999, start: 1, sessionId: "dead", acquiredAt: 1, ownerToken: `dead-${round}` }),
    );
    const runs = await Promise.all(
      Array.from({ length: 8 }, () =>
        new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(process.execPath, [fixture, cwd, sessionId, agentDir], {
            timeout: 15_000,
            killSignal: "SIGKILL",
          });
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
          child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
          child.once("error", reject);
          child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
        })),
    );
    const results = runs.map((run) => {
      assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
      assert.equal(run.signal, null, "contender must finish before its timeout kills it");
      return JSON.parse(run.stdout.trim()) as { acquired: boolean; overlap: boolean };
    });
    assert.ok(results.some((result) => result.acquired), `round ${round} must acquire the stale lock at least once`);
    assert.equal(results.filter((result) => result.overlap).length, 0, `round ${round} must never overlap holders`);
  }
  assert.deepEqual(readdirSync(join(lockDir, ".lock-gate")), [], "no gate tickets remain after all contenders exit");
});
