// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
  type MakeDirectoryOptions,
  type PathLike,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { capabilitiesFor } from "../src/core/platform/capabilities.ts";
import {
  collectRegistryGarbage,
  ensureRegistryDirs,
  execDirFor,
  fallbackRegistryRoot,
  registryPaths,
  type RegistryPaths,
} from "../src/core/paths.ts";
import type { ShellRegistry } from "../src/core/registry.ts";
import { describeShellPolicy, resolveShell } from "../src/core/shell-policy.ts";
import { acquireWorkspaceLock, releaseWorkspaceLock } from "../src/core/workspace-lock.ts";
import { filterEnvironment, isSensitiveEnvironmentKey } from "../src/core/spawn.ts";
import { makeRegistry, tempCwd, testShell } from "./helpers.ts";

test("the default command shell is bash, not the ambient non-POSIX login shell", { skip: process.platform === "win32" ? "POSIX default shell test" : false }, async () => {
  const policy = resolveShell({ SHELL: "/usr/bin/nu" }, process.platform);
  assert.equal(policy.shell, "/bin/bash");
  assert.equal(policy.source, "fallback");
  assert.equal(policy.posix, true);
  assert.match(describeShellPolicy(policy), /ignores ambient \$SHELL/);
  assert.equal(resolveShell({ PI_ASYNC_SHELL: "/usr/bin/fish" }).posix, false);
  assert.equal(resolveShell({ PI_ASYNC_SHELL: "/bin/sh" }).shell, "/bin/sh");

  const registry = makeRegistry(tempCwd(), {
    env: { ...process.env, SHELL: "/usr/bin/nu", PI_ASYNC_SHELL: undefined },
  });
  try {
    assert.equal(registry.shell.shell, "/bin/bash");
    const handle = await registry.start({ command: "[[ value == value ]] && echo bash-ok" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    assert.equal((await registry.read({ id: handle.id })).text, "bash-ok");
  } finally {
    await registry.shutdown("quit");
  }
});

test("sensitive ambient variables are filtered and explicit env values win", async () => {
  assert.equal(isSensitiveEnvironmentKey("OPENAI_API_KEY"), true);
  assert.equal(isSensitiveEnvironmentKey("openai_api_key"), true);
  assert.equal(isSensitiveEnvironmentKey("PATH"), false);
  const filtered = filterEnvironment(
    { PATH: "/bin", OPENAI_API_KEY: "ambient", GITHUB_TOKEN: "ambient", NODE_ENV: "test" },
    { OPENAI_API_KEY: "explicit" },
  );
  assert.equal(filtered.PATH, "/bin");
  assert.equal(filtered.NODE_ENV, "test");
  assert.equal(filtered.OPENAI_API_KEY, "explicit");
  assert.equal(filtered.GITHUB_TOKEN, undefined);

  const registry = makeRegistry(tempCwd(), {
    env: { ...process.env, PI_ASYNC_SHELL: testShell(), OPENAI_API_KEY: "ambient-test", GITHUB_TOKEN: "ambient-test" },
  });
  try {
    const handle = await registry.start({
      command: 'if [ -z "$OPENAI_API_KEY" ] && [ -z "$GITHUB_TOKEN" ]; then echo filtered; else echo exposed; fi',
    });
    await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal((await registry.read({ id: handle.id })).text, "filtered");

    const explicit = await registry.start({
      command: 'if [ "$OPENAI_API_KEY" = explicit-test ]; then echo explicit; else echo missing; fi',
      env: { OPENAI_API_KEY: "explicit-test" },
    });
    await registry.awaitHandles({ ids: explicit.id, waitMs: 5000 });
    assert.equal((await registry.read({ id: explicit.id })).text, "explicit");
  } finally {
    await registry.shutdown("quit");
  }
});

test("runtime directories are owner-only", {
  skip: process.platform === "win32" ? "Windows uses NTFS ACLs, not POSIX 0700 mode bits (RFC 0004 §7)" : false,
}, () => {
  const paths = registryPaths(tempCwd(), "private", 7);
  ensureRegistryDirs(paths);
  for (const dir of [paths.root, paths.sessionDir, paths.workspaceDir, paths.requestsDir]) {
    assert.equal(
      statSync(dir).mode & 0o777,
      0o700,
      `${dir} must not be enterable by another local user`,
    );
  }
});

test("registry initialization creates a non-destructive gitignore", () => {
  const paths = registryPaths(tempCwd(), "gitignore", 123);
  ensureRegistryDirs(paths);
  const path = join(paths.root, ".gitignore");
  assert.equal(readFileSync(path, "utf8"), "*\n");
  writeFileSync(path, "custom\n");
  ensureRegistryDirs(paths);
  assert.equal(readFileSync(path, "utf8"), "custom\n", "an existing user rule is never replaced");
});

function makeUnwritable(dir: string): () => void {
  if (process.platform === "win32") {
    const user = userInfo().username;
    const deny = spawnSync("icacls", [dir, "/deny", `${user}:(W)`]);
    assert.equal(deny.status, 0, "icacls /deny should succeed");
    return () => {
      spawnSync("icacls", [dir, "/remove:d", user]);
    };
  }
  chmodSync(dir, 0o500);
  return () => {
    chmodSync(dir, 0o700);
  };
}

function denyMkdir(deniedDir: string): () => void {
  const realMkdirSync = fs.mkdirSync.bind(fs);
  const handle = mock.method(fs, "mkdirSync", (target: PathLike, options?: MakeDirectoryOptions) => {
    if (String(target) === deniedDir) {
      throw Object.assign(new Error(`EACCES: permission denied, mkdir '${String(target)}'`), {
        code: "EACCES",
        errno: -13,
        syscall: "mkdir",
        path: String(target),
      });
    }
    return realMkdirSync(target, options as MakeDirectoryOptions);
  });
  // paths.ts imports mkdirSync as an ESM named binding, which refreshes only via syncBuiltinESMExports.
  syncBuiltinESMExports();
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    handle.mock.restore();
    syncBuiltinESMExports();
  };
}

const modeBitsIgnored = process.getuid?.() === 0 ? "root ignores mode bits" : false;

test("the registry root moves under the agent directory when the working directory cannot hold it", { skip: modeBitsIgnored }, async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-unwritable-");
  const allowWrites = makeUnwritable(cwd);
  const registry = makeRegistry(cwd, { agentDir, sessionId: "relocated" });
  try {
    assert.equal(registry.paths.root, fallbackRegistryRoot(cwd, agentDir));
    assert.equal(dirname(registry.paths.root), join(agentDir, "pi-async-shell"));
    assert.equal(registryPaths(cwd, "relocated", process.pid, agentDir).root, registry.paths.root, "the same working directory maps to one root");
    assert.notEqual(fallbackRegistryRoot(join(cwd, "sibling"), agentDir), registry.paths.root, "another working directory maps to another root");
    for (const dir of [registry.paths.root, registry.paths.sessionDir, registry.paths.workspaceDir, registry.paths.requestsDir]) {
      assert.equal(existsSync(dir), true, `${dir} should exist`);
      if (process.platform !== "win32") {
        assert.equal(statSync(dir).mode & 0o777, 0o700, `${dir} must not be enterable by another local user`);
      }
    }
    assert.equal(readFileSync(join(registry.paths.root, ".gitignore"), "utf8"), "*\n");
    assert.equal(existsSync(join(cwd, ".pi")), false, "nothing is written into the working directory");
  } finally {
    await registry.shutdown("quit");
    allowWrites();
  }
});

test("the registry root stays under a working directory that can hold it", async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-writable-");
  const registry = makeRegistry(cwd, { agentDir, sessionId: "preferred" });
  try {
    assert.equal(registry.paths.root, join(cwd, ".pi", "async-shell"));
    assert.equal(existsSync(registry.paths.root), true);
    assert.equal(registryPaths(cwd, "preferred", process.pid, agentDir).root, registry.paths.root);
    assert.equal(existsSync(join(agentDir, "pi-async-shell")), false, "a working directory that can hold its registry writes nothing under the agent directory");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a registry root that already exists but cannot be written into also moves", async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-existing-root-");
  const preferredRoot = join(cwd, ".pi", "async-shell");
  mkdirSync(preferredRoot, { recursive: true });
  const restoreMkdir = denyMkdir(preferredRoot);
  let registry: ShellRegistry | undefined;
  try {
    registry = makeRegistry(cwd, { agentDir, sessionId: "existing" });
    restoreMkdir();
    assert.equal(registry.paths.root, fallbackRegistryRoot(cwd, agentDir));
    assert.equal(existsSync(join(preferredRoot, "sessions")), false, "a failed preferred root does not gain session directories");
  } finally {
    restoreMkdir();
    await registry?.shutdown("quit");
  }
});

test("a registry root whose sessions directory cannot be written into also moves", async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-existing-sessions-");
  const preferredSessions = join(cwd, ".pi", "async-shell", "sessions");
  mkdirSync(preferredSessions, { recursive: true });
  const restoreMkdir = denyMkdir(preferredSessions);
  let registry: ShellRegistry | undefined;
  try {
    registry = makeRegistry(cwd, { agentDir, sessionId: "sessions" });
    restoreMkdir();
    assert.equal(registry.paths.root, fallbackRegistryRoot(cwd, agentDir));
    assert.deepEqual(readdirSync(preferredSessions), [], "nothing is created inside the unwritable preferred sessions directory");
  } finally {
    restoreMkdir();
    await registry?.shutdown("quit");
  }
});

test("a registry root failure that is not about permissions still raises", () => {
  const cwd = tempCwd("pas-notdir-");
  writeFileSync(join(cwd, ".pi"), "not a directory");
  assert.throws(() => makeRegistry(cwd, { agentDir: tempCwd("pas-agent-dir-"), sessionId: "notdir" }), { code: "ENOTDIR" });
});

test("a relocated registry root is reported as a diagnostic", { skip: modeBitsIgnored }, async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-unwritable-");
  const allowWrites = makeUnwritable(cwd);
  const diagnostics: string[] = [];
  let registry: ShellRegistry | undefined;
  try {
    registry = makeRegistry(cwd, { agentDir, sessionId: "diagnostic", onDiagnostic: (message) => diagnostics.push(message) });
    assert.deepEqual(diagnostics, [`registry root ${join(resolve(cwd), ".pi", "async-shell")} is not writable: moved to ${registry.paths.root}`]);
  } finally {
    await registry?.shutdown("quit");
    allowWrites();
  }
});

test("a relocated registry root stays in use after the working directory becomes writable", { skip: modeBitsIgnored }, async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-unwritable-");
  const allowWrites = makeUnwritable(cwd);
  const diagnostics: string[] = [];
  let first: ShellRegistry | undefined;
  let second: ShellRegistry | undefined;
  let ownerToken = "";
  try {
    first = makeRegistry(cwd, { agentDir, sessionId: "first" });
    allowWrites();
    const lock = acquireWorkspaceLock(first.paths, "first");
    assert.equal(lock.owned, true);
    ownerToken = lock.holder?.ownerToken ?? "";
    second = makeRegistry(cwd, { agentDir, sessionId: "second", onDiagnostic: (message) => diagnostics.push(message) });
    assert.equal(second.paths.root, first.paths.root, "the relocated root stays in use");
    assert.equal(second.paths.lockFile, first.paths.lockFile);
    const denied = acquireWorkspaceLock(second.paths, "second");
    assert.equal(denied.owned, false, "a second registry for one working directory cannot own the workspace lock");
    assert.equal(denied.holder?.sessionId, "first");
    assert.deepEqual(diagnostics, [
      `registry root stays at ${second.paths.root}: it was moved there because ${join(resolve(cwd), ".pi", "async-shell")} was not writable`,
    ]);
  } finally {
    if (ownerToken && first) releaseWorkspaceLock(first.paths, ownerToken);
    await second?.shutdown("quit");
    await first?.shutdown("quit");
    allowWrites();
  }
});

test("an incomplete relocated directory is not treated as a sticky registry root", async () => {
  const agentDir = tempCwd("pas-incomplete-agent-");
  const cwd = tempCwd("pas-incomplete-cwd-");
  const fallbackRoot = fallbackRegistryRoot(cwd, agentDir);
  mkdirSync(join(fallbackRoot, "sessions"), { recursive: true });
  writeFileSync(join(fallbackRoot, ".gitignore"), "*\n");
  const diagnostics: string[] = [];

  assert.equal(registryPaths(cwd, "incomplete", process.pid, agentDir).root, join(cwd, ".pi", "async-shell"));
  const registry = makeRegistry(cwd, {
    agentDir,
    sessionId: "incomplete",
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    assert.equal(registry.paths.root, join(cwd, ".pi", "async-shell"));
    assert.deepEqual(diagnostics, [], "ignoring an incomplete fallback emits no relocation diagnostic");
    assert.equal(existsSync(fallbackRoot), true);
    assert.equal(existsSync(join(fallbackRoot, "requests")), false);
    assert.equal(registryPaths(cwd, "incomplete", process.pid, agentDir).root, registry.paths.root);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an unwritable fallback root raises an error naming both roots", { skip: modeBitsIgnored }, () => {
  const agentDir = tempCwd("pas-both-agent-");
  const cwd = tempCwd("pas-both-cwd-");
  const fallbackParent = join(agentDir, "pi-async-shell");
  mkdirSync(fallbackParent, { recursive: true });
  const allowCwdWrites = makeUnwritable(cwd);
  const allowAgentWrites = makeUnwritable(fallbackParent);
  const preferredRoot = join(resolve(cwd), ".pi", "async-shell");
  const fallbackRoot = fallbackRegistryRoot(cwd, agentDir);
  try {
    assert.throws(
      () => makeRegistry(cwd, { agentDir, sessionId: "both-unwritable" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(preferredRoot), error.message);
        assert.ok(error.message.includes(fallbackRoot), error.message);
        const causeCode = (error.cause as NodeJS.ErrnoException | undefined)?.code;
        assert.ok(causeCode && ["EPERM", "EACCES", "EROFS"].includes(causeCode), `unexpected cause: ${String(error.cause)}`);
        return true;
      },
    );
  } finally {
    allowAgentWrites();
    allowCwdWrites();
  }
});

test("a lock contender resolves the relocated root", { skip: modeBitsIgnored }, async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-unwritable-");
  const allowWrites = makeUnwritable(cwd);
  let registry: ShellRegistry | undefined;
  let ownerToken = "";
  try {
    registry = makeRegistry(cwd, { agentDir, sessionId: "holder" });
    allowWrites();
    const lock = acquireWorkspaceLock(registry.paths, "holder");
    ownerToken = lock.holder?.ownerToken ?? "";
    const fixture = fileURLToPath(new URL("./fixtures/lock-contender.ts", import.meta.url));
    const child = spawnSync(process.execPath, [fixture, cwd, "contender", agentDir], { encoding: "utf8", timeout: 20_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim()), { acquired: false, overlap: false });
  } finally {
    if (ownerToken && registry) releaseWorkspaceLock(registry.paths, ownerToken);
    await registry?.shutdown("quit");
    allowWrites();
  }
});

test("a relocated registry records executions under its root and stays observable", { skip: modeBitsIgnored }, async () => {
  const agentDir = tempCwd("pas-agent-dir-");
  const cwd = tempCwd("pas-unwritable-");
  const allowWrites = makeUnwritable(cwd);
  let owner: ShellRegistry | undefined;
  let observer: ShellRegistry | undefined;
  let ownerToken = "";
  try {
    owner = makeRegistry(cwd, { agentDir, sessionId: "owner" });
    const lock = acquireWorkspaceLock(owner.paths, "owner");
    ownerToken = lock.holder?.ownerToken ?? "";
    owner.setWorkspaceOwner(lock.owned, lock.holder?.pid);
    const handle = await owner.start({ command: "echo relocated-ok", scope: "workspace" });
    const result = await owner.awaitHandles({ ids: handle.id, waitMs: 10_000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    const dir = execDirFor(owner.paths, "workspace", handle.id);
    assert.equal(existsSync(join(dir, "meta.json")), true, "the record lives under the relocated root");
    assert.equal(existsSync(join(dir, "exit.json")), true, "the exit record lives under the relocated root");
    assert.equal(existsSync(join(cwd, ".pi")), false, "nothing is written into the working directory");
    observer = makeRegistry(cwd, { agentDir, sessionId: "observer" });
    assert.equal(observer.paths.root, owner.paths.root);
    const denied = acquireWorkspaceLock(observer.paths, "observer");
    assert.equal(denied.owned, false);
    observer.setWorkspaceOwner(denied.owned, denied.holder?.pid);
    assert.equal(observer.status().workspaceOwner, false);
    assert.equal((await observer.read({ id: handle.id })).text.trim(), "relocated-ok");
  } finally {
    if (ownerToken && owner) releaseWorkspaceLock(owner.paths, ownerToken);
    await observer?.shutdown("quit");
    await owner?.shutdown("quit");
    allowWrites();
  }
});

test("PI_CODING_AGENT_DIR tilde expands like Pi's getAgentDir()", async () => {
  const cwd = tempCwd("pas-tilde-");
  const custom = `pas-custom-agent-${process.pid}`;
  const registries: ShellRegistry[] = [];
  try {
    const tilde = makeRegistry(cwd, { env: { ...process.env, PI_CODING_AGENT_DIR: `~/${custom}` }, sessionId: "tilde" });
    registries.push(tilde);
    assert.equal(tilde.agentDir, join(homedir(), custom));
    assert.equal(dirname(fallbackRegistryRoot(cwd, tilde.agentDir)), join(homedir(), custom, "pi-async-shell"));
    const bare = makeRegistry(cwd, { env: { ...process.env, PI_CODING_AGENT_DIR: "~" }, sessionId: "bare" });
    registries.push(bare);
    assert.equal(bare.agentDir, homedir());
    const explicitDir = tempCwd("pas-explicit-agent-");
    const explicit = makeRegistry(cwd, { env: { ...process.env, PI_CODING_AGENT_DIR: `~/${custom}` }, agentDir: explicitDir, sessionId: "explicit" });
    registries.push(explicit);
    assert.equal(explicit.agentDir, resolve(explicitDir), "an explicit agentDir wins over the environment");
    assert.equal(existsSync(join(process.cwd(), "~")), false, "a literal ~ directory is never created in the working directory");
    assert.equal(existsSync(join(homedir(), custom)), false, "a working directory that can hold its registry writes nothing under the agent directory");
  } finally {
    for (const registry of registries.reverse()) await registry.shutdown("quit");
  }
});

test("registryPaths expands tilde in an explicit agentDir argument", () => {
  const cwd = tempCwd("pas-tilde-arg-");
  const custom = `pas-explicit-tilde-${process.pid}`;
  assert.equal(fallbackRegistryRoot(cwd, `~/${custom}`), fallbackRegistryRoot(cwd, join(homedir(), custom)));
  assert.equal(fallbackRegistryRoot(cwd, "~"), fallbackRegistryRoot(cwd, homedir()));
  assert.equal(
    registryPaths(cwd, "tilde-arg", process.pid, `~/${custom}`).root,
    registryPaths(cwd, "tilde-arg", process.pid, join(homedir(), custom)).root,
  );
});

function writeExecution(
  _paths: RegistryPaths,
  parent: string,
  id: string,
  status: "running" | "completed",
  timestamp: number,
  scope: "session" | "workspace" = "session",
): string {
  const dir = join(parent, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "combined.log"), `${id}\n`);
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      version: 1,
      id,
      name: id,
      command: "true",
      cwd: "/tmp",
      scope,
      binding: "pipe",
      status,
      startedAt: timestamp - 1000,
      endedAt: status === "completed" ? timestamp : undefined,
      log: {
        dir,
        stdout: join(dir, "stdout.log"),
        stderr: join(dir, "stderr.log"),
        combined: join(dir, "combined.log"),
      },
      bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
      durable: scope === "workspace",
      adoptAttempts: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  );
  return dir;
}

function writeRequest(paths: RegistryPaths, id: string, createdAt: number): string {
  const path = join(paths.requestsDir, `${id}.json`);
  writeFileSync(path, JSON.stringify({ id, request: id, kind: "start", createdAt }));
  return path;
}

test("GC removes expired terminal history but never running or current-session records", () => {
  const now = Date.now();
  const old = now - 10 * 24 * 60 * 60 * 1000;
  const paths = registryPaths(tempCwd(), "current", 123);
  ensureRegistryDirs(paths);
  const otherSession = join(paths.root, "sessions", "old-999");
  const expiredSession = writeExecution(paths, otherSession, "sh_expired", "completed", old);
  const expiredWorkspace = writeExecution(paths, paths.workspaceDir, "sh_workold", "completed", old, "workspace");
  const runningWorkspace = writeExecution(paths, paths.workspaceDir, "sh_running", "running", old, "workspace");
  const current = writeExecution(paths, paths.sessionDir, "sh_current", "completed", old);
  const requests = [
    writeRequest(paths, "sh_expired", old),
    writeRequest(paths, "sh_workold", old),
    writeRequest(paths, "sh_running", old),
    writeRequest(paths, "sh_current", old),
    writeRequest(paths, "sh_orphan", old),
  ];

  const result = collectRegistryGarbage(paths, { now, retentionMs: 24 * 60 * 60 * 1000 });
  assert.deepEqual(new Set(result.removedExecutions), new Set(["sh_expired", "sh_workold"]));
  assert.equal(existsSync(expiredSession), false);
  assert.equal(existsSync(expiredWorkspace), false);
  assert.equal(existsSync(runningWorkspace), true, "old metadata does not make a running process garbage");
  assert.equal(existsSync(current), true, "the active session keeps its loaded history");
  assert.equal(existsSync(requests[0]), false);
  assert.equal(existsSync(requests[1]), false);
  assert.equal(existsSync(requests[2]), true);
  assert.equal(existsSync(requests[3]), true);
  assert.equal(existsSync(requests[4]), false, "an old orphan request expires");
});

test("GC reclaims a session directory that never ran a command", () => {
  const now = Date.now();
  const paths = registryPaths(tempCwd(), "current", 123);
  ensureRegistryDirs(paths);
  const stale = join(paths.root, "sessions", "old-999");
  const old = new Date(now - 10 * 24 * 60 * 60 * 1000);
  mkdirSync(stale, { recursive: true });
  utimesSync(stale, old, old);

  const result = collectRegistryGarbage(paths, { now, retentionMs: 24 * 60 * 60 * 1000 });
  assert.equal(existsSync(stale), false, "an empty session directory is not history worth keeping");
  assert.equal(result.removedSessionDirs, 1);
  assert.equal(existsSync(paths.sessionDir), true, "the running session keeps its own directory");
});

test("GC count eviction keeps the newest terminal records and observes a grace period", () => {
  const now = Date.now();
  const paths = registryPaths(tempCwd(), "current", 123);
  ensureRegistryDirs(paths);
  const history = join(paths.root, "sessions", "old-999");
  const older = writeExecution(paths, history, "sh_older", "completed", now - 20 * 60 * 1000);
  const newer = writeExecution(paths, history, "sh_newer", "completed", now - 10 * 60 * 1000);
  const fresh = writeExecution(paths, history, "sh_fresh", "completed", now - 1000);

  const result = collectRegistryGarbage(paths, {
    now,
    retentionMs: 24 * 60 * 60 * 1000,
    maxTerminalRecords: 2,
  });
  assert.deepEqual(result.removedExecutions, ["sh_older"]);
  assert.equal(existsSync(older), false);
  assert.equal(existsSync(newer), true);
  assert.equal(existsSync(fresh), true, "count pressure never deletes a fresh record");
});
