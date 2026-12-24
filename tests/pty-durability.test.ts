// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ShellRegistry } from "../src/core/registry.ts";
import { taggedPids } from "../src/core/platform/identity.ts";
import { pty, signals } from "../src/core/platform/capabilities.ts";
import { acquireWorkspaceLock } from "../src/core/workspace-lock.ts";
import { sleep, tempCwd, waitFor } from "./helpers.ts";

const producer = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "pty-producer.ts");

const command = "( while :; do echo tick; sleep 0.15; done ) & while read -r line; do echo got:$line; done";
const pipeCommand = "while :; do echo tick; sleep 0.15; done";

interface Record {
  id: string;
  dir: string;
  scope: string;
}

async function startProducer(
  cwd: string,
  mode?: "promote" | "session",
  binding: "pipe" | "pty" = "pty",
): Promise<{ child: ReturnType<typeof spawn>; record: Record; logPath: string }> {
  const child = spawn(process.execPath, [producer, cwd, binding === "pipe" ? pipeCommand : command, ...(mode ? [mode] : []), binding], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (data: Buffer) => {
    output += data.toString("utf8");
  });
  assert.equal(await waitFor(() => output.includes("\n"), 30_000), true, `the producer must report a handle: ${output}`);
  const record = JSON.parse(output.trim().split("\n")[0] as string) as Record;
  return { child, record, logPath: join(record.dir, "combined.log") };
}

function countTicks(path: string): number {
  try {
    return readFileSync(path, "utf8").split("\n").filter((line) => line.includes("tick")).length;
  } catch {
    return 0;
  }
}

async function adoptAndDrive(cwd: string, record: Record, logPath: string, binding: "pipe" | "pty" = "pty"): Promise<void> {
  const adopter = new ShellRegistry({
    cwd,
    sessionId: "adopter",
    env: { ...process.env, PI_ASYNC_SHELL: process.platform === "win32" ? undefined : "/bin/sh" },
  });
  try {
    const lock = acquireWorkspaceLock(adopter.paths, "adopter");
    assert.equal(lock.owned, true, "a dead owner's lock is stale, not held");
    adopter.setWorkspaceOwner(lock.owned, lock.holder?.pid);

    const adopted = await adopter.adoptWorkspace();
    assert.deepEqual(adopted.adopted, [record.id], "the execution must be re-adoptable");
    assert.deepEqual(adopted.lost, []);

    if (binding === "pty") {
      const sent = await adopter.send({ id: record.id, text: "after-restart\n", settleMs: 400 });
      assert.equal(sent.wrote, true, "stdin must still reach the child through the socket");
      assert.equal(
        await waitFor(() => readFileSync(logPath, "utf8").includes("got:after-restart"), 10_000),
        true,
        "the adopted handle must be able to drive the terminal",
      );
    } else {
      const before = countTicks(logPath);
      assert.equal(await waitFor(() => countTicks(logPath) > before, 10_000), true);
    }

    const cancelled = await adopter.cancel({ ids: record.id, ladder: "force" });
    assert.equal(cancelled[0]?.verifiedGone, true, "the adopted tree must be reapable");
  } finally {
    await adopter.shutdown("quit");
  }
}

test("a workspace pty survives a hard Pi exit and is re-adopted", { timeout: 90_000, skip: !pty }, async () => {
  const cwd = tempCwd("pas-pty-durable-");
  const { child, record, logPath } = await startProducer(cwd);
  assert.equal(record.scope, "workspace");
  assert.equal(await waitFor(() => countTicks(logPath) >= 3, 15_000), true, "the pty must produce output");

  child.kill("SIGKILL");
  const before = countTicks(logPath);
  assert.equal(await waitFor(() => countTicks(logPath) > before, 10_000), true, "output must keep landing in the log");

  await adoptAndDrive(cwd, record, logPath);
});

test("a promoted pty survives the Pi that promoted it", { timeout: 90_000, skip: !pty }, async () => {
  const cwd = tempCwd("pas-pty-promote-");
  const { child, record, logPath } = await startProducer(cwd, "promote");
  assert.equal(record.scope, "workspace", "promotion widened the scope");
  assert.equal(await waitFor(() => countTicks(logPath) >= 3, 15_000), true, "the pty must produce output");

  child.kill("SIGKILL");
  const before = countTicks(logPath);
  assert.equal(await waitFor(() => countTicks(logPath) > before, 10_000), true, "a promoted pty must outlive its promoter");

  await adoptAndDrive(cwd, record, logPath);
});

test("a promoted default pipe survives the Pi that promoted it", { timeout: 90_000, skip: !signals }, async () => {
  const cwd = tempCwd("pas-pipe-promote-");
  const { child, record, logPath } = await startProducer(cwd, "promote", "pipe");
  assert.equal(record.scope, "workspace");
  assert.equal(await waitFor(() => countTicks(logPath) >= 3, 15_000), true);

  child.kill("SIGKILL");
  const before = countTicks(logPath);
  assert.equal(await waitFor(() => countTicks(logPath) > before, 10_000), true, "the released pipe supervisor must keep writing");

  await adoptAndDrive(cwd, record, logPath, "pipe");
});

test("an unpromoted session pty stops when its owner is killed", { timeout: 30_000, skip: !pty }, async () => {
  const cwd = tempCwd("pas-pty-owner-loss-");
  const { child, record, logPath } = await startProducer(cwd, "session", "pty");
  assert.equal(record.scope, "session");
  assert.equal(await waitFor(() => countTicks(logPath) >= 3, 20_000), true);

  child.kill("SIGKILL");

  assert.equal(await waitFor(() => taggedPids(record.id).length === 0, 15_000), true, "stdin EOF must tear down the terminal tree");
  const before = countTicks(logPath);
  await sleep(150);
  assert.equal(countTicks(logPath), before, "a dead terminal must not keep recording ticks");
});

test("an unpromoted session pipe stops when its owner is killed", { timeout: 30_000, skip: !signals }, async () => {
  const cwd = tempCwd("pas-pipe-owner-loss-");
  const { child, record, logPath } = await startProducer(cwd, "session", "pipe");
  assert.equal(record.scope, "session");
  assert.equal(await waitFor(() => countTicks(logPath) >= 3, 15_000), true);

  child.kill("SIGKILL");
  assert.equal(await waitFor(() => taggedPids(record.id).length === 0, 15_000), true, "stdin EOF must tear down the pipe tree");
  const before = countTicks(logPath);
  await sleep(150);
  assert.equal(countTicks(logPath), before, "a dead pipe execution must not keep recording ticks");
});
