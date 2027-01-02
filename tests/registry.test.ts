// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import cp, { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fence, verifyGone } from "../src/core/platform/containment.ts";
import { identityAlive, processIdentity, readProcStat, refreshProcessCache, taggedPids } from "../src/core/platform/identity.ts";
import { pty, signals } from "../src/core/platform/capabilities.ts";
import { MAX_READ_BYTES } from "../src/core/log-manager.ts";
import { logPathsFor } from "../src/core/paths.ts";
import { ptyInputPath, spawnPipe, spawnPty, type SpawnContext } from "../src/core/spawn.ts";

const setsidAvailable = signals && spawnSync("setsid", ["true"], { stdio: "ignore" }).status === 0;
import { makeRegistry, releaseGate, sleep, tempCwd, testShell, waitFor } from "./helpers.ts";
import type { CompletionRecord, ProcIdentity, ShellHandle, ShellMeta } from "../src/core/types.ts";

test("a supervisor that dies before it seals an outcome fails the execution", async () => {
  const registry = makeRegistry(tempCwd(), {
    env: {
      ...process.env,
      PI_ASYNC_SHELL: testShell(),
      NODE_OPTIONS: "--pi-async-shell-no-such-option",
    },
  });
  try {
    const handle = await registry.start({ command: "echo never-runs", scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "failed");
    assert.match(String(result.outcomes[0]?.error), /supervisor .* before writing an exit record/);

    assert.equal((await registry.read({ id: handle.id })).text, "");
    assert.match(readFileSync(join(handle.log.dir, "supervisor.log"), "utf8"), /NODE_OPTIONS|bad option/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an unexpected supervisor exit cleans up the command without claiming it never ran", async () => {
  const registry = makeRegistry(tempCwd());
  let commandIdentity: ReturnType<typeof processIdentity>;
  try {
    const command = process.platform === "win32"
      ? `node -e 'const fs = require("fs"); const d = process.env.PI_ASYNC_SHELL_EXEC_DIR; fs.writeFileSync(d + "/command.pid", String(process.pid)); fs.writeFileSync(d + "/ready", ""); setInterval(() => {}, 1000);'`
      : [
          'echo $$ > "$PI_ASYNC_SHELL_EXEC_DIR/command.pid"',
          'touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"',
          "exec sleep 30",
        ].join(" && ");
    const handle = await registry.start({
      command,
      binding: "pipe",
      scope: "session",
    });
    const ready = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 10_000 });
    assert.equal(ready.timedOutWaiting, false, "the command must signal readiness before killing its supervisor");
    const commandPid = Number(readFileSync(join(handle.log.dir, "command.pid"), "utf8").trim());
    assert.ok(commandPid > 1);
    commandIdentity = processIdentity(commandPid);
    assert.ok(commandIdentity, "capture the command identity before killing its supervisor");
    assert.ok(handle.pid);

    process.kill(handle.pid, "SIGKILL");
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 10000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "failed");
    assert.doesNotMatch(result.outcomes[0]?.error ?? "", /command never ran/i);
    assert.match(result.outcomes[0]?.error ?? "", /command's outcome is unknown/i);
    assert.equal(result.outcomes[0]?.exitCode, null, "the supervisor's exit code is not the command's");
    assert.equal(result.outcomes[0]?.signal, null, "the supervisor's signal is not the command's");
    assert.equal(await waitFor(() => {
      refreshProcessCache();
      return !identityAlive(commandIdentity);
    }, 10_000, 250), true, "the real command is gone, including zombie and pid-reuse checks");
  } finally {
    if (commandIdentity && identityAlive(commandIdentity)) {
      try {
        process.kill(commandIdentity.pid, "SIGKILL");
      } catch {}
    }
    await registry.shutdown("quit");
  }
});

test("pipe separates stdout and stderr and records the exit code", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "echo out-line; echo err-line >&2; exit 3",
      scope: "session",
    });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "failed");
    assert.equal(result.outcomes[0]?.exitCode, 3);

    const stdout = await registry.read({ id: handle.id, stream: "stdout" });
    const stderr = await registry.read({ id: handle.id, stream: "stderr" });
    const combined = await registry.read({ id: handle.id, stream: "combined" });
    assert.equal(stdout.text, "out-line");
    assert.equal(stderr.text, "err-line");
    assert.equal(combined.text, "out-line\nerr-line");
  } finally {
    await registry.shutdown("quit");
  }
});

for (const scope of ["session", "workspace"] as const) {
test(`the ${scope} pipe log cap drains instead of killing or blocking the child`, async () => {
  const cwd = tempCwd();
  const registry = makeRegistry(cwd, {
    env: { ...process.env, PI_ASYNC_SHELL: testShell(), PI_ASYNC_SHELL_MAX_LOG_BYTES: "65536" },
  });
  registry.setWorkspaceOwner(true);
  try {
    const handle = await registry.start({
      command: "yes x | head -c 300000; echo finished",
      scope,
    });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 15000 });
    assert.equal(result.settled, true, "the child must not hang on a full pipe");
    assert.equal(result.outcomes[0]?.status, "completed");
    assert.equal(result.outcomes[0]?.bytes.capReached, true);
    assert.ok((result.outcomes[0]?.bytes.combined ?? 0) <= 65536);

    const tail = await registry.read({ id: handle.id, mode: "tail", lines: 5 });
    assert.ok((tail.range.endByte ?? 0) <= 65536, "the durable log stops at the cap");
    assert.match(tail.text, /x/, "the retained bytes are the start of the stream");
  } finally {
    await registry.shutdown("quit");
  }
});
}

test("await mode=all waits for every handle", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const fast = await registry.start({ command: "sleep 0.1; echo fast", scope: "session" });
    const slow = await registry.start({ command: `${releaseGate}; echo slow`, scope: "session" });
    let resolved = false;
    const pending = registry.awaitHandles({ ids: [fast.id, slow.id], mode: "all", waitMs: 5000 });
    void pending.then(() => { resolved = true; });

    assert.equal(await waitFor(() => registry.get(fast.id)?.status === "completed", 10_000), true, "the fast handle settles on its own");
    assert.equal(resolved, false, "mode=all does not settle while the slow handle is still running");

    writeFileSync(join(slow.log.dir, "release"), "");
    const result = await pending;
    assert.equal(result.settled, true);
    assert.equal(result.outcomes.length, 2);
    assert.deepEqual(result.outcomes.map((outcome) => outcome.id).sort(), [fast.id, slow.id].sort());
  } finally {
    await registry.shutdown("quit");
  }
});

test("await mode=any returns on the first settlement", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const fast = await registry.start({ command: "sleep 0.1; echo fast", scope: "session" });
    const slow = await registry.start({ command: "sleep 5; echo slow", scope: "session" });
    const started = Date.now();
    const result = await registry.awaitHandles({ ids: [fast.id, slow.id], mode: "any", waitMs: 5000 });
    const elapsed = Date.now() - started;
    assert.equal(result.outcomes.length, 1);
    assert.equal(result.outcomes[0]?.id, fast.id);
    assert.equal(result.stillRunning.length, 1);
    assert.ok(elapsed < 2000, `expected an early return, waited ${elapsed}ms`);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an expired await does not kill the work", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });
    const supervisor = process.platform === "win32" && handle.pid ? processIdentity(handle.pid) : undefined;
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 300 });
    assert.equal(result.timedOutWaiting, true);
    assert.equal(result.settled, false);
    assert.equal(result.stillRunning.length, 1);
    if (process.platform === "win32") {
      refreshProcessCache();
      assert.equal(identityAlive(supervisor), true, "the supervisor must still be running");
    } else {
      assert.ok(taggedPids(handle.id).length > 0, "the process must still be running");
    }
  } finally {
    await registry.shutdown("quit");
  }
});

test("aborting an await detaches the waiter only", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const supervisor = process.platform === "win32" && handle.pid ? processIdentity(handle.pid) : undefined;
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 }, controller.signal);
    assert.equal(result.timedOutWaiting, true);
    if (process.platform === "win32") {
      refreshProcessCache();
      assert.equal(identityAlive(supervisor), true, "aborting a wait must not cancel the supervisor");
    } else {
      assert.ok(taggedPids(handle.id).length > 0, "aborting a wait must not cancel the producer");
    }
    const status = registry.status({ id: handle.id });
    assert.equal(status.handles[0]?.status, "running");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait deadline holds after an event-loop stall instead of reporting a late inline settle", async () => {
  const registry = makeRegistry(tempCwd("pas-await-stall-"));
  let helper: ReturnType<typeof spawn> | undefined;
  try {
    const handle = await registry.start({ command: `${releaseGate}; echo done`, scope: "session" });
    const releasePath = join(handle.log.dir, "release");
    helper = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(releasePath)}, ""), 150)`], { stdio: "ignore" });
    const pending = registry.awaitHandles(
      { ids: handle.id, waitMs: 50 },
      undefined,
      { consumeOnTimeout: false },
    );
    const busyUntil = performance.now() + 700;
    while (performance.now() < busyUntil) {}
    const result = await pending;
    assert.equal(result.timedOutWaiting, true, "a deadline that elapsed during an event-loop stall is timed out");
    assert.equal(Boolean(registry.status({ id: handle.id }).handles[0]?.consumedByAwait), false, "the late settle is not marked consumedByAwait");
  } finally {
    if (helper && helper.exitCode === null) helper.kill("SIGKILL");
    await registry.shutdown("quit");
  }
});

test("awaitHandles measures a late settle by monotonic time and separates timeout consumption modes", async () => {
  const registry = makeRegistry(tempCwd("pas-monotonic-deadline-"));
  const realNow = performance.now.bind(performance);
  try {
    const lateDefault = await registry.start({ command: `${releaseGate}; echo late-default`, scope: "session" });
    const lateNoConsume = await registry.start({ command: `${releaseGate}; echo late-no-consume`, scope: "session" });

    let fakeNow = realNow();
    performance.now = () => fakeNow;
    try {
      const defaultPending = registry.awaitHandles({ ids: lateDefault.id, waitMs: 30_000 });
      const noConsumePending = registry.awaitHandles(
        { ids: lateNoConsume.id, waitMs: 30_000 },
        undefined,
        { consumeOnTimeout: false },
      );
      fakeNow += 60_000;
      writeFileSync(join(lateDefault.log.dir, "release"), "");
      writeFileSync(join(lateNoConsume.log.dir, "release"), "");
      const [defaultResult, noConsumeResult] = await Promise.all([defaultPending, noConsumePending]);

      assert.equal(defaultResult.timedOutWaiting, true, "default await also reports a past-deadline settle as timed out");
      assert.equal(noConsumeResult.timedOutWaiting, true, "monotonic deadline overrides a non-timeout finish signal");
      assert.equal(Boolean(registry.status({ id: lateDefault.id }).handles[0]?.consumedByAwait), true, "default await consumes a terminal outcome it returns");
      assert.equal(Boolean(registry.status({ id: lateNoConsume.id }).handles[0]?.consumedByAwait), false, "consumeOnTimeout: false leaves a timed-out settle unconsumed");
    } finally {
      performance.now = realNow;
    }

    const onTime = await registry.start({ command: `${releaseGate}; echo on-time`, scope: "session" });
    const onTimePending = registry.awaitHandles(
      { ids: onTime.id, waitMs: 30_000 },
      undefined,
      { consumeOnTimeout: false },
    );
    writeFileSync(join(onTime.log.dir, "release"), "");
    const onTimeResult = await onTimePending;
    assert.equal(onTimeResult.timedOutWaiting, false, "a settle inside the deadline is not marked timed out");
    assert.equal(onTimeResult.settled, true);
    assert.equal(Boolean(registry.status({ id: onTime.id }).handles[0]?.consumedByAwait), true, "an on-time settle is consumed even with consumeOnTimeout: false");
  } finally {
    performance.now = realNow;
    await registry.shutdown("quit");
  }
});

test("cancel and timeout fall through to the fence without waiting graceMs when graceful delivery fails", async () => {
  const registry = makeRegistry(tempCwd("pas-no-grace-"));
  try {
    const cancelHandle = await registry.start({ command: "sleep 30", scope: "session" });
    const timeoutHandle = await registry.start({ command: "sleep 30", scope: "session" });
    const internals = registry as unknown as {
      graceful(exec: unknown): Promise<boolean>;
      waitForSettle(exec: unknown, ms: number): Promise<boolean>;
      enforceTimeout(exec: unknown): Promise<void>;
      executions: Map<string, unknown>;
    };
    let gracefulCalls = 0;
    let waitForSettleCalls = 0;
    internals.graceful = async () => {
      gracefulCalls += 1;
      return false;
    };
    const realWaitForSettle = internals.waitForSettle.bind(registry);
    internals.waitForSettle = async (exec, ms) => {
      waitForSettleCalls += 1;
      return realWaitForSettle(exec, ms);
    };

    const startedAt = Date.now();
    const results = await registry.cancel({ ids: cancelHandle.id, ladder: "graceful", graceMs: 3000 });
    assert.equal(gracefulCalls, 1);
    assert.equal(waitForSettleCalls, 0, "an undeliverable cancel signal never waits out graceMs");
    assert.equal(results[0]?.status, "cancelled");
    assert.equal(results[0]?.verifiedGone, true);

    const timeoutExec = internals.executions.get(timeoutHandle.id);
    assert.ok(timeoutExec);
    await internals.enforceTimeout(timeoutExec);
    assert.equal(gracefulCalls, 2);
    assert.equal(waitForSettleCalls, 0, "an undeliverable timeout signal never waits out DEFAULT_GRACE_MS");
    assert.equal(registry.status({ id: timeoutHandle.id }).handles[0]?.status, "timed-out");
    assert.ok(Date.now() - startedAt < 8_000, "immediate fences finish well inside one grace budget plus CIM overhead");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an await pattern observes only the selected stream", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const onStderr = await registry.start({ command: "echo STREAM-READY >&2; sleep 60", scope: "session" });
    const matched = await registry.awaitHandles({
      ids: onStderr.id,
      until: { kind: "output", pattern: "STREAM-READY", stream: "stderr" },
      waitMs: 5000,
    });
    assert.equal(matched.matched?.line, "STREAM-READY");

    const wrongStream = await registry.awaitHandles({
      ids: onStderr.id,
      until: { kind: "output", pattern: "STREAM-READY", stream: "stdout" },
      waitMs: 300,
    });
    assert.equal(wrongStream.timedOutWaiting, true, "stderr does not satisfy a stdout pattern");

    const onStdout = await registry.start({ command: "echo STREAM-READY; sleep 60", scope: "session" });
    const stdout = await registry.awaitHandles({
      ids: onStdout.id,
      until: { kind: "output", pattern: "STREAM-READY", stream: "stdout" },
      waitMs: 5000,
    });
    assert.equal(stdout.matched?.line, "STREAM-READY");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait from a cursor cannot re-match an answered prompt", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "echo ready-one; sleep 0.3; echo ready-two; sleep 60",
      scope: "session",
    });
    const first = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "ready-two" },
      waitMs: 5000,
    });
    assert.equal(first.matched?.line, "ready-two");

    const seen = await registry.read({ id: handle.id, stream: "stdout" });
    const second = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "ready-two", from: seen.nextCursor },
      waitMs: 400,
    });
    assert.equal(second.matched, undefined);
    assert.equal(second.timedOutWaiting, true);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait from an earlier cursor matches later output once", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "sleep 0.8; echo old-line; sleep 60",
      scope: "session",
    });
    assert.equal(
      await waitFor(async () => (await registry.read({ id: handle.id, stream: "stdout" })).nextCursor !== undefined, 5000),
      true,
    );
    const empty = await registry.read({ id: handle.id, stream: "stdout" });
    assert.equal(empty.text, "");
    assert.ok(empty.nextCursor, "an empty log read still issues a byte-0 cursor");
    assert.equal(await waitFor(async () => (await registry.read({ id: handle.id, stream: "stdout" })).text.includes("old-line")), true);

    const fromCursor = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "old-line", stream: "stdout", from: empty.nextCursor },
      waitMs: 1000,
    });
    assert.equal(fromCursor.matched?.line, "old-line");
    const seen = await registry.read({ id: handle.id, stream: "stdout" });
    const afterSeen = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "old-line", stream: "stdout", from: seen.nextCursor },
      waitMs: 200,
    });
    assert.equal(afterSeen.matched, undefined);
    assert.equal(afterSeen.timedOutWaiting, true);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait finds a match beyond the first scan chunk in a settled log", async () => {
  const cwd = tempCwd("pas-await-backlog-");
  const script = join(cwd, "emit.mjs");
  writeFileSync(script, "process.stdout.write('x'.repeat(300000) + 'NEEDLE\\n');\n");
  const registry = makeRegistry(cwd);
  try {
    const handle = await registry.start({
      command: `"${process.execPath}" "${script}"`,
      scope: "session",
    });
    const exited = await registry.awaitHandles({ ids: handle.id, waitMs: 20_000 });
    assert.equal(exited.outcomes[0]?.status, "completed");

    const result = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "NEEDLE" },
      waitMs: 500,
    });
    assert.equal(result.timedOutWaiting, false);
    assert.ok(result.matched?.line.endsWith("NEEDLE"), "a settled log must still satisfy an output wait");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an await pattern matches a prompt before a newline arrives", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: 'printf "Proceed? "; sleep 60', binding: "pty" });
    const result = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "Proceed\\?" },
      waitMs: 2000,
    });
    assert.equal(result.timedOutWaiting, false);
    if (process.platform === "win32") {
      assert.match(result.matched?.line ?? "", /Proceed\?/);
      assert.doesNotMatch(result.matched?.line ?? "", /\n/);
    } else {
      assert.equal(result.matched?.line, "Proceed? ");
    }
    assert.equal(result.stillRunning.length, 1);
  } finally {
    await registry.shutdown("quit");
  }
});

test("cancel proves the tree is gone, including a setsid escapee", {
  skip: !setsidAvailable ? "requires POSIX setsid(1) session escape" : false,
}, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "setsid sleep 60 & echo escapee-started; sleep 60",
      scope: "session",
    });
    assert.equal(await waitFor(() => taggedPids(handle.id).length >= 2, 5000), true);
    const results = await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(results[0]?.status, "cancelled");
    assert.equal(results[0]?.verifiedGone, true);
    assert.deepEqual(taggedPids(handle.id), []);
  } finally {
    await registry.shutdown("quit");
  }
});

test("the fence reaches a child that cleared its env and lost its parent", {
  skip: !signals ? "requires POSIX environment-tag process lookup" : false,
}, async () => {
  const pidFile = join(tempCwd("pas-fence-"), "escapee.pid");
  const child = spawn("/bin/sh", ["-c", `env -i /bin/sh -c 'echo $$ > ${pidFile}; sleep 60' &`], {
    detached: true,
    stdio: "ignore",
  });
  let escapee = 0;
  try {
    const identity = processIdentity(child.pid as number);
    assert.ok(identity);
    assert.equal(await waitFor(() => existsSync(pidFile), 5000), true, "the escapee reported its pid");
    escapee = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(escapee > 1);

    assert.equal(
      await waitFor(() => {
        const stat = readProcStat(escapee);
        return Boolean(stat) && stat?.ppid !== identity.pid;
      }, 5000),
      true,
      "the ppid edge is gone",
    );
    assert.deepEqual(taggedPids("pas-no-such-tag"), []);

    const groups = [{ pgid: identity.pgid as number, since: identity.start }];
    const before = await verifyGone("pas-no-such-tag", [identity], groups);
    assert.equal(before.gone, false, "an env-cleared, reparented child is still visible");
    assert.ok(before.remaining.includes(escapee));

    const result = await fence({ tag: "pas-no-such-tag", identities: [identity], groups, deadlineMs: 3000 });
    assert.equal(result.ok, true);
    const after = readProcStat(escapee);
    assert.ok(after === undefined || after.state === "Z" || after.state === "X", "the escapee was killed");
  } finally {
    if (escapee > 1) {
      try {
        process.kill(escapee, "SIGKILL");
      } catch {}
    }
    try {
      child.kill("SIGKILL");
    } catch {}
  }
});

test("graceful cancel uses SIGTERM before the fence", {
  skip: !signals ? "requires POSIX SIGTERM graceful ladder" : false,
}, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "trap 'echo got-term; exit 0' TERM; sleep 60 & : > \"$PI_ASYNC_SHELL_EXEC_DIR/ready\"; wait",
      scope: "session",
    });
    const ready = await registry.awaitHandles({
      ids: [handle.id],
      until: { kind: "ready" },
      waitMs: 5000,
    });
    assert.equal(ready.timedOutWaiting, false, "the trap must be installed before cancel");
    const results = await registry.cancel({ ids: handle.id, ladder: "graceful", graceMs: 3000 });
    assert.equal(results[0]?.status, "cancelled");
    assert.equal(results[0]?.verifiedGone, true);
    const log = await registry.read({ id: handle.id, stream: "combined" });
    assert.match(log.text, /got-term/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("the ready marker works without any shell_start readiness declaration", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    for (const binding of ["pipe", "pty"] as const) {
      const handle = await registry.start({
        command: 'touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"; sleep 60',
        binding,
      });
      const result = await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 5000 });
      assert.equal(result.timedOutWaiting, false, binding);
      assert.ok(result.stillRunning[0]?.readyAt, binding);
      await registry.cancel({ ids: handle.id, ladder: "force" });
    }
  } finally {
    await registry.shutdown("quit");
  }
});

test("turn scope is rejected instead of acquiring settle-time semantics", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    await assert.rejects(
      () => registry.start({ command: "sleep 60", scope: "turn" as never }),
      /scope must be session or workspace/,
    );
    assert.equal(registry.status().running, 0);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a request id makes shell_start replay-safe", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const first = await registry.start({ command: "echo once", request: "req-1", scope: "session" });
    const second = await registry.start({ command: "echo twice", request: "req-1", scope: "session" });
    assert.equal(second.id, first.id);
    assert.equal(registry.status().handles.filter((handle) => handle.command.includes("echo")).length, 1);
    await registry.awaitHandles({ ids: first.id, waitMs: 5000 });
  } finally {
    await registry.shutdown("quit");
  }
});

test("two sessions in one workspace keep start replay keys separate", async () => {
  const cwd = tempCwd("pas-request-sessions-");
  const first = makeRegistry(cwd, { sessionId: "replay-a" });
  const second = makeRegistry(cwd, { sessionId: "replay-b" });
  try {
    const a1 = await first.start({ command: "sleep 5", request: "build", scope: "session" });
    const a2 = await first.start({ command: "sleep 5", request: "build", scope: "session" });
    const b1 = await second.start({ command: "sleep 5", request: "build", scope: "session" });
    const b2 = await second.start({ command: "sleep 5", request: "build", scope: "session" });
    assert.equal(a2.id, a1.id, "the first session replays its own handle");
    assert.equal(b2.id, b1.id, "the second session replays its own handle instead of missing another session's record");
    assert.notEqual(a1.id, b1.id, "each session gets its own execution");
    assert.equal(first.status().handles.length, 1);
    assert.equal(second.status().handles.length, 1);
  } finally {
    await first.shutdown("quit");
    await second.shutdown("quit");
  }
});

test("two request keys that sanitize alike stay two executions", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const first = await registry.start({ command: "echo AAA", request: "build one", scope: "session" });
    const second = await registry.start({ command: "echo BBB", request: "build/one", scope: "session" });
    assert.notEqual(second.id, first.id, "a lossy key must not answer for a different key");
    await registry.awaitHandles({ ids: [first.id, second.id], waitMs: 5000 });
    assert.equal((await registry.read({ id: second.id })).text, "BBB");
  } finally {
    await registry.shutdown("quit");
  }
});

test("an unwritable record directory only reports a diagnostic", async () => {
  const records: CompletionRecord[] = [];
  const diagnostics: string[] = [];
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  const registry = makeRegistry(tempCwd(), {
    onSettle: (_handle, record) => records.push(record),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });

    rmSync(handle.log.dir, { recursive: true, force: true });
    writeFileSync(handle.log.dir, "");
    await registry.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(records.length, 1, "the settle still reaches its channel");
    await sleep(300);
    assert.deepEqual(rejections, [], "an unwritable record must not surface as an unhandled rejection");
    assert.match(diagnostics.join("\n"), /could not (seal|persist)/);
  } finally {
    process.off("unhandledRejection", onRejection);
    await registry.shutdown("quit");
  }
});

test("timeoutSeconds settles as timed-out through the ladder", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 60", timeoutSeconds: 1, scope: "session" });
    const supervisor = process.platform === "win32" && handle.pid ? processIdentity(handle.pid) : undefined;
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 15000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "timed-out");
    if (process.platform === "win32") {
      refreshProcessCache();
      assert.equal(identityAlive(supervisor), false, "a timed-out supervisor must not survive");
    }
    const tagged = taggedPids(handle.id);
    assert.deepEqual(
      tagged,
      [],
      JSON.stringify({
        tagged: tagged.map((pid) => ({ pid, stat: readProcStat(pid) })),
        meta: JSON.parse(readFileSync(join(handle.log.dir, "meta.json"), "utf8")),
        exit: JSON.parse(readFileSync(join(handle.log.dir, "exit.json"), "utf8")),
      }),
    );
  } finally {
    await registry.shutdown("quit");
  }
});

test("promotion refuses the retired to: session direction", async () => {
  const registry = makeRegistry(tempCwd());
  registry.setWorkspaceOwner(true);
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });

    await assert.rejects(
      () => registry.promote({ id: handle.id, to: "session" }),
      /one-directional: to must be "workspace"/,
    );
    const still = registry.status({ id: handle.id }).handles[0];
    assert.equal(still?.scope, "session");
    const promoted = await registry.promote({ id: handle.id });
    assert.equal(promoted.scope, "workspace");
    await registry.cancel({ ids: [handle.id], ladder: "force" });
  } finally {
    await registry.shutdown("quit");
  }
});

test("promotion widens default pipe and pty sessions to workspace", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd());
  registry.setWorkspaceOwner(true);
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });
    const promoted = await registry.promote({ id: handle.id, to: "workspace" });
    assert.equal(promoted.binding, "pipe");
    assert.equal(promoted.scope, "workspace");
    assert.equal(registry.status({ id: handle.id }).handles[0]?.scope, "workspace");
    assert.equal(registry.status().handles.filter((record) => record.id === handle.id).length, 1);
    assert.equal(existsSync(join(registry.paths.workspaceDir, handle.id)), true);

    const pty = await registry.start({ command: "sleep 60", binding: "pty", scope: "session" });
    const widened = await registry.promote({ id: pty.id, to: "workspace" });
    assert.equal(widened.scope, "workspace");
    assert.equal(existsSync(join(registry.paths.workspaceDir, pty.id)), true);
    await registry.cancel({ ids: [handle.id, pty.id], ladder: "force" });
  } finally {
    await registry.shutdown("quit");
  }
});

test("shell_send refuses on a pipe binding", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 60", scope: "session" });
    await assert.rejects(() => registry.send({ id: handle.id, text: "x" }), /refuses on pipe/);
    await registry.cancel({ ids: handle.id, ladder: "force" });
  } finally {
    await registry.shutdown("quit");
  }
});

test("settled executions reject promotion and terminal input", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const pipe = await registry.start({ command: "echo settled", scope: "session" });
    await registry.awaitHandles({ ids: pipe.id, waitMs: 5000 });
    await assert.rejects(() => registry.promote({ id: pipe.id }), /cannot promote a settled execution/);

    const pty = await registry.start({ command: "sleep 60", binding: "pty", scope: "session" });
    await registry.cancel({ ids: pty.id, ladder: "force" });
    await assert.rejects(() => registry.send({ id: pty.id, text: "x" }), /execution has settled/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("shell_read rejects a pre-aborted signal before opening the log", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "echo hi", scope: "session" });
    await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => registry.read({ id: handle.id }, controller.signal), /aborted/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a completion record uses steer delivery", async () => {
  const records: CompletionRecord[] = [];
  const registry = makeRegistry(tempCwd(), { onSettle: (_handle, record) => records.push(record) });
  try {
    const steered = await registry.start({ command: "echo steered", scope: "session" });
    const held = await registry.start({ command: "echo held", scope: "session" });
    await registry.awaitHandles({ ids: [steered.id, held.id], waitMs: 5000 });
    assert.equal(await waitFor(() => records.length === 2), true, "both records must settle");
    assert.equal(records.find((record) => record.id === steered.id)?.delivery, "steer");
    assert.equal(records.find((record) => record.id === held.id)?.delivery, "steer");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a terminal handle is announced to onSettle before a waiter can observe it", async () => {
  const records: CompletionRecord[] = [];
  const registry = makeRegistry(tempCwd(), {
    onSettle: (_handle, record) => records.push(record),
  });
  let releasePersist: (() => void) | undefined;
  const persistGate = new Promise<void>((resolve) => {
    releasePersist = resolve;
  });
  try {
    const handle = await registry.start({ command: "sleep 0.2; echo settled", scope: "session" });

    const internal = registry as unknown as {
      persist: (exec: unknown, options?: { sync?: boolean }) => Promise<void>;
    };
    const persist = internal.persist.bind(registry);
    internal.persist = async (exec, options) => {
      await persistGate;
      return persist(exec, options);
    };
    const completed = waitFor(
      () => registry.status({ id: handle.id }).handles[0]?.status === "completed",
    );
    assert.equal(await completed, true, "the handle must reach its terminal state");
    assert.equal(
      records.length,
      1,
      "onSettle must run before the terminal state is observable by a waiter",
    );
    releasePersist?.();
    await registry.awaitHandles({ ids: [handle.id], waitMs: 5000 });
  } finally {
    releasePersist?.();
    await registry.shutdown("quit");
  }
});

interface ScanState {
  regex: RegExp;
  stream: "combined" | "stdout" | "stderr" | "ptyView";
  offset: number;
  carry: string;
}

function scanInternals(registry: unknown) {
  return registry as unknown as {
    executions: Map<string, object>;
    scanPattern: (
      exec: object,
      state: ScanState,
    ) => { line?: string; byteOffset?: number; ended: boolean };
  };
}

test("pattern scan bounds newline-free carry and keeps byte offsets exact", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 30", scope: "session" });
    const internals = scanInternals(registry);
    const exec = internals.executions.get(handle.id);
    assert.ok(exec);

    const state: ScanState = { regex: /TAIL-MARKER/, stream: "combined", offset: 0, carry: "" };
    let written = "";
    for (const size of [200_000, 300_000, 150_000, 260_000]) {
      const chunk = "x".repeat(size);
      appendFileSync(handle.log.combined, chunk);
      written += chunk;
      const expectedBytes = Buffer.byteLength(written, "utf8");
      while (state.offset < expectedBytes) {
        const scan = internals.scanPattern(exec, state);
        assert.equal(scan.line, undefined);
        assert.ok(Buffer.byteLength(state.carry, "utf8") <= MAX_READ_BYTES);
        assert.ok(state.carry.length <= MAX_READ_BYTES);
        assert.ok(written.endsWith(state.carry), "carry stays a suffix of the current line");
      }
      assert.equal(state.offset, expectedBytes);
    }

    appendFileSync(handle.log.combined, "TAIL-MARKER");
    written += "TAIL-MARKER";
    const tailScan = internals.scanPattern(exec, state);
    const tailLine = tailScan.line;
    assert.ok(tailLine !== undefined && tailLine.endsWith("TAIL-MARKER"));
    assert.ok(Buffer.byteLength(state.carry, "utf8") <= MAX_READ_BYTES);
    const fileBuffer = Buffer.from(written, "utf8");
    assert.equal(
      fileBuffer.subarray(tailScan.byteOffset, tailScan.byteOffset! + Buffer.byteLength(tailLine, "utf8")).toString("utf8"),
      tailLine,
    );

    const longLine = "y".repeat(300_000);
    const startOffset = state.offset;
    const suffix = `\n${longLine}\nEND\n`;
    appendFileSync(handle.log.combined, suffix);
    const lineState: ScanState = { regex: /^END$/, stream: "combined", offset: startOffset, carry: "" };
    const endOffset = startOffset + Buffer.byteLength(suffix, "utf8");
    const expectedLineOffset = startOffset + 1 + Buffer.byteLength(longLine, "utf8") + 1;
    let matchedLine: { line?: string; byteOffset?: number } = {};
    while (lineState.offset < endOffset && matchedLine.line === undefined) {
      matchedLine = internals.scanPattern(exec, lineState);
      assert.ok(Buffer.byteLength(lineState.carry, "utf8") <= MAX_READ_BYTES);
    }
    assert.equal(matchedLine.line, "END");
    assert.equal(matchedLine.byteOffset, expectedLineOffset);
  } finally {
    await registry.shutdown("quit");
  }
});

test("pattern scan carry cap preserves UTF-8 character boundaries", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 30", scope: "session" });
    const internals = scanInternals(registry);
    const exec = internals.executions.get(handle.id);
    assert.ok(exec);

    const state: ScanState = { regex: /完成-MARK$/, stream: "combined", offset: 0, carry: "" };
    let written = "";
    for (const chunk of ["中".repeat(100_000), "😀".repeat(50_000), "é".repeat(120_000)]) {
      appendFileSync(handle.log.combined, chunk);
      written += chunk;
      const expectedBytes = Buffer.byteLength(written, "utf8");
      while (state.offset < expectedBytes) {
        internals.scanPattern(exec, state);
        assert.ok(Buffer.byteLength(state.carry, "utf8") <= MAX_READ_BYTES);
        assert.equal(state.carry.includes("\uFFFD"), false);
        assert.ok(written.endsWith(state.carry));
      }
    }

    appendFileSync(handle.log.combined, "完成-MARK");
    written += "完成-MARK";
    const scan = internals.scanPattern(exec, state);
    const tailLine = scan.line;
    assert.ok(tailLine !== undefined && tailLine.endsWith("完成-MARK"));
    const fileBuffer = Buffer.from(written, "utf8");
    assert.equal(
      fileBuffer.subarray(scan.byteOffset, scan.byteOffset! + Buffer.byteLength(tailLine, "utf8")).toString("utf8"),
      tailLine,
    );
  } finally {
    await registry.shutdown("quit");
  }
});

test("pattern scan finds markers buried inside a long newline-free line", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({ command: "sleep 30", scope: "session" });
    const internals = scanInternals(registry);
    const exec = internals.executions.get(handle.id);
    assert.ok(exec);

    const written = "x".repeat(600_000) + "MID-BURST-MARKER" + "y".repeat(600_000);
    appendFileSync(handle.log.combined, written);
    const fileBuffer = Buffer.from(written, "utf8");
    const totalBytes = fileBuffer.length;

    const state: ScanState = { regex: /MID-BURST-MARKER/, stream: "combined", offset: 0, carry: "" };
    let matched: { line?: string; byteOffset?: number } = {};
    while (state.offset < totalBytes && matched.line === undefined) {
      matched = internals.scanPattern(exec, state);
      assert.ok(Buffer.byteLength(state.carry, "utf8") <= MAX_READ_BYTES);
      assert.ok(written.slice(0, state.offset).endsWith(state.carry));
    }
    assert.ok(matched.line !== undefined && matched.line.includes("MID-BURST-MARKER"));
    assert.ok(Buffer.byteLength(matched.line, "utf8") <= MAX_READ_BYTES);
    assert.equal(
      fileBuffer.subarray(matched.byteOffset, matched.byteOffset! + Buffer.byteLength(matched.line, "utf8")).toString("utf8"),
      matched.line,
    );

    const straddleChunk = "z".repeat(262_140) + "SPAN-MARKER" + "w".repeat(120_000);
    appendFileSync(handle.log.combined, straddleChunk);
    const straddleStart = totalBytes;
    const straddleEnd = straddleStart + Buffer.byteLength(straddleChunk, "utf8");
    const fullBuffer = Buffer.from(written + straddleChunk, "utf8");
    const straddleState: ScanState = { regex: /SPAN-MARKER/, stream: "combined", offset: straddleStart, carry: "" };
    let straddleMatch: { line?: string; byteOffset?: number } = {};
    while (straddleState.offset < straddleEnd && straddleMatch.line === undefined) {
      straddleMatch = internals.scanPattern(exec, straddleState);
      assert.ok(Buffer.byteLength(straddleState.carry, "utf8") <= MAX_READ_BYTES);
    }
    assert.ok(straddleMatch.line !== undefined && straddleMatch.line.includes("SPAN-MARKER"));
    assert.ok(Buffer.byteLength(straddleMatch.line, "utf8") <= MAX_READ_BYTES);
    assert.equal(
      fullBuffer.subarray(
        straddleMatch.byteOffset,
        straddleMatch.byteOffset! + Buffer.byteLength(straddleMatch.line, "utf8"),
      ).toString("utf8"),
      straddleMatch.line,
    );

    const utf8Chunk = "é".repeat(150_000) + "完成-MARK" + "😀".repeat(100_000);
    appendFileSync(handle.log.combined, utf8Chunk);
    const utf8Start = straddleEnd;
    const utf8End = utf8Start + Buffer.byteLength(utf8Chunk, "utf8");
    const allBuffer = Buffer.from(written + straddleChunk + utf8Chunk, "utf8");
    const utf8State: ScanState = { regex: /完成-MARK/, stream: "combined", offset: utf8Start, carry: "" };
    let utf8Match: { line?: string; byteOffset?: number } = {};
    while (utf8State.offset < utf8End && utf8Match.line === undefined) {
      utf8Match = internals.scanPattern(exec, utf8State);
      assert.ok(Buffer.byteLength(utf8State.carry, "utf8") <= MAX_READ_BYTES);
      assert.equal(utf8State.carry.includes("\uFFFD"), false);
    }
    assert.ok(utf8Match.line !== undefined && utf8Match.line.includes("完成-MARK"));
    assert.equal(utf8Match.line.includes("\uFFFD"), false);
    assert.ok(Buffer.byteLength(utf8Match.line, "utf8") <= MAX_READ_BYTES);
    assert.equal(
      allBuffer.subarray(
        utf8Match.byteOffset,
        utf8Match.byteOffset! + Buffer.byteLength(utf8Match.line, "utf8"),
      ).toString("utf8"),
      utf8Match.line,
    );
  } finally {
    await registry.shutdown("quit");
  }
});

test("ready and output patterns match when observation lags behind a newline-free burst", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "sleep 30",
      scope: "session",
      ready: { pattern: "BOOT-OK", stream: "stdout" },
    });
    appendFileSync(handle.log.stdout, "x".repeat(600_000) + "BOOT-OK" + "y".repeat(600_000) + "OUT-OK");

    const ready = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "ready" },
      waitMs: 10_000,
    });
    assert.equal(ready.timedOutWaiting, false);
    assert.notEqual(registry.status({ id: handle.id }).handles[0]?.readyAt, undefined);

    const internals = registry as unknown as { executions: Map<string, { readyState?: { carry: string } }> };
    const carry = internals.executions.get(handle.id)?.readyState?.carry ?? "";
    assert.ok(Buffer.byteLength(carry, "utf8") <= MAX_READ_BYTES);

    const output = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "OUT-OK", stream: "stdout" },
      waitMs: 10_000,
    });
    assert.equal(output.timedOutWaiting, false);
    assert.ok(output.matched?.line.endsWith("OUT-OK"));
    assert.ok(output.matched!.line.length <= MAX_READ_BYTES);
  } finally {
    await registry.shutdown("quit");
  }
});

test("ready and output patterns match after a long newline-free burst", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const script =
      'process.stdout.write("x".repeat(600000) + "BOOT-OK"); setTimeout(() => process.stdout.write("y".repeat(600000) + "OUT-OK"), 150); setTimeout(() => {}, 15000);';
    const handle = await registry.start({
      command: `"${process.execPath}" -e '${script}'`,
      scope: "session",
      ready: { pattern: "BOOT-OK", stream: "stdout" },
    });
    const ready = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "ready" },
      waitMs: 10_000,
    });
    assert.equal(ready.timedOutWaiting, false);
    assert.notEqual(registry.status({ id: handle.id }).handles[0]?.readyAt, undefined);

    const internals = registry as unknown as { executions: Map<string, { readyState?: { carry: string } }> };
    const carry = internals.executions.get(handle.id)?.readyState?.carry ?? "";
    assert.ok(Buffer.byteLength(carry, "utf8") <= MAX_READ_BYTES);

    const output = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "OUT-OK", stream: "stdout" },
      waitMs: 10_000,
    });
    assert.equal(output.timedOutWaiting, false);
    assert.ok(output.matched?.line.endsWith("OUT-OK"));
    assert.ok(output.matched!.line.length <= MAX_READ_BYTES);
  } finally {
    await registry.shutdown("quit");
  }
});

test("unknown handles are refused with a clear message", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    await assert.rejects(() => registry.read({ id: "sh_deadbeef" }), /unknown handle/);
    await assert.rejects(() => registry.start({ command: "   " }), /requires a command/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("workspace pipe stderr stays separate even when it is empty", async () => {
  const registry = makeRegistry(tempCwd("pas-ws-stream-"), {
    env: { ...process.env, PI_ASYNC_SHELL: testShell() },
  });
  registry.setWorkspaceOwner(true);
  try {
    const handle = await registry.start({
      command: "printf 'only-stdout\\n'",
      binding: "pipe",
      scope: "workspace",
    });
    const settled = await registry.awaitHandles({ ids: handle.id, waitMs: 15_000 });
    assert.equal(settled.settled, true);
    const stderr = await registry.read({ id: handle.id, stream: "stderr" });
    assert.equal(stderr.stream, "stderr");
    assert.equal(stderr.text, "");
  } finally {
    await registry.shutdown("quit");
  }
});

test("supervisor log write failures write log-error.json and surface in read and status", async () => {
  const root = tempCwd("pas-log-error-");
  const blockedDir = join(root, "blocked-pipe");
  mkdirSync(join(blockedDir, "stdout.log"), { recursive: true });
  const supervisor = join(process.cwd(), "src/core/supervisor/pipe-supervisor.mjs");
  const run = spawnSync(
    process.execPath,
    [supervisor, blockedDir, testShell(), JSON.stringify(["-c", "printf 'payload'"]) , "0", "65536"],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  const marker = JSON.parse(readFileSync(join(blockedDir, "log-error.json"), "utf8")) as { error?: string };
  assert.ok(marker.error, "log-error.json carries a readable message");

  const registry = makeRegistry(join(root, "registry"));
  try {
    const handle = await registry.start({ command: "printf ok", binding: "pipe" });
    const settled = await registry.awaitHandles({ ids: handle.id, waitMs: 15_000 });
    assert.equal(settled.settled, true);
    writeFileSync(join(handle.log.dir, "log-error.json"), JSON.stringify(marker));

    const read = await registry.read({ id: handle.id });
    assert.equal(read.logIncomplete, true);
    assert.ok(read.logError);
    const status = registry.status({ id: handle.id });
    assert.equal(status.logIncomplete, true);
    assert.ok(status.logError);
  } finally {
    await registry.shutdown("quit");
  }
});

async function stopSpawnedSupervisor(child: ChildProcess, owner?: { end(): unknown }) {
  owner?.end();
  const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 10_000, 25);
  if (!exited && child.pid) {
    try {
      if (process.platform === "win32") cp.spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"]);
      else process.kill(-child.pid, "SIGKILL");
    } catch {}
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5_000, 25);
  }
}

test("spawnPipe queries supervisor identity once and merges pid.json without losing concurrent fields", async () => {
  const dir = tempCwd("pas-spawn-pid-");
  const ctx: SpawnContext = { id: "sh-spawn-pipe", command: "sleep 30", cwd: dir, env: process.env, shell: testShell(), dir };
  let lookups = 0;
  let queriedPid: number | undefined;
  const spawned = spawnPipe(ctx, false, async (pid) => {
    lookups++;
    queriedPid = pid;
    await sleep(25);
    writeFileSync(join(dir, "pid.json"), JSON.stringify({ supervisorField: "keep-me", pid, starttime: 1 }));
    return { bootId: "boot-test", pid, start: 987_654, pgid: 4_242 };
  });
  try {
    const identity = await spawned.identityReady;
    assert.equal(lookups, 1, "one async lookup supplies both pid.json and the in-memory identity");
    assert.equal(queriedPid, spawned.child.pid);
    assert.deepEqual(identity, { bootId: "boot-test", pid: spawned.child.pid, start: 987_654, pgid: 4_242 });
    const record = JSON.parse(readFileSync(join(dir, "pid.json"), "utf8")) as Record<string, unknown>;
    assert.equal(record.pid, spawned.child.pid);
    assert.equal(record.pgid, 4_242);
    assert.equal(record.starttime, 987_654);
    assert.equal(record.bootId, "boot-test");
    assert.equal(record.supervisorField, "keep-me", "fields written while the identity query was in flight survive");
    assert.equal(existsSync(join(dir, "identity-error.json")), false);
  } finally {
    await stopSpawnedSupervisor(spawned.child, spawned.owner);
  }
});

test("spawnPty publishes the input endpoint and identity fields with one lookup and records lookup failures", async () => {
  const dir = tempCwd("pas-spawn-pty-pid-");
  const id = "sh-spawn-pty";
  const ctx: SpawnContext = { id, command: "sleep 30", cwd: dir, env: process.env, shell: testShell(), dir };
  let lookups = 0;
  const spawned = spawnPty(ctx, { watch: true, size: { cols: 80, rows: 24 } }, async (pid) => {
    lookups++;
    return { bootId: "boot-pty", pid, start: 123_456 };
  });
  try {
    const identity = await spawned.identityReady;
    assert.equal(lookups, 1);
    assert.ok(identity);
    const record = JSON.parse(readFileSync(join(dir, "pid.json"), "utf8")) as Record<string, unknown>;
    assert.equal(record.pid, spawned.child.pid);
    assert.equal(record.starttime, 123_456);
    assert.equal(record.bootId, "boot-pty");
    assert.equal(record.input, ptyInputPath(dir, id));
  } finally {
    await stopSpawnedSupervisor(spawned.child, spawned.owner);
  }

  const failDir = tempCwd("pas-spawn-pid-fail-");
  const failCtx: SpawnContext = { ...ctx, id: "sh-spawn-fail", cwd: failDir, dir: failDir };
  const failed = spawnPipe(failCtx, false, async () => undefined);
  try {
    assert.equal(await failed.identityReady, undefined);
    assert.equal(existsSync(join(failDir, "pid.json")), false);
    const failure = JSON.parse(readFileSync(join(failDir, "identity-error.json"), "utf8")) as { error?: string };
    assert.match(String(failure.error), /cannot read the supervisor's process identity/);
  } finally {
    await stopSpawnedSupervisor(failed.child, failed.owner);
  }
});

interface SyntheticInternals {
  restoreExecution(handle: ShellHandle, meta: ShellMeta, dir: string): Record<string, unknown>;
  transitionLifecycle(exec: Record<string, unknown>, event: { type: "launched" }): void;
  watchSupervisorExit(exec: Record<string, unknown>, child: ChildProcess): void;
  watchExitRecord(exec: Record<string, unknown>): void;
  checkExitRecord(exec: Record<string, unknown>): void;
  supervisorAlive(identity: ProcIdentity): boolean;
  executions: Map<string, { exitCode?: number | null; sealedExitObserved?: boolean }>;
  finalize(
    exec: Record<string, unknown>,
    status: string,
    detail: { exitCode?: number | null; signal?: string | null; error?: string },
  ): Promise<void>;
}

function syntheticExecution(registry: ReturnType<typeof makeRegistry>, suffix: string, identity?: ProcIdentity) {
  const internal = registry as unknown as SyntheticInternals;
  const dir = join(registry.paths.workspaceDir, `synthetic-${suffix}`);
  mkdirSync(dir, { recursive: true });
  const startedAt = Date.now();
  const handle = {
    id: `sh_synthetic_${suffix}`,
    name: "synthetic",
    command: "synthetic",
    cwd: registry.cwd,
    scope: "workspace",
    binding: "pipe",
    status: "running",
    startedAt,
    exitSource: "last-command",
    log: logPathsFor(dir, "pipe"),
    bytes: { stdout: 0, stderr: 0, combined: 0, capReached: false },
    consumedByAwait: false,
    notifyOnCompletion: false,
    triggerOnCompletion: false,
    delivery: "steer",
    pid: 424_242,
  } as unknown as ShellHandle;
  const meta = {
    ...handle,
    version: 1,
    durable: true,
    adoptAttempts: 0,
    createdAt: startedAt,
    updatedAt: startedAt,
    identity,
  } as unknown as ShellMeta;
  const exec = internal.restoreExecution(handle, meta, dir);
  internal.transitionLifecycle(exec, { type: "launched" });
  if (identity) {
    exec.identity = identity;
    exec.identities = [identity];
    exec.meta = { ...(exec.meta as object), identity };
  }
  return { exec, dir, id: handle.id, internal };
}

test("an owned execution with exit.json finalizes on child exit without probing liveness or CIM", async () => {
  const registry = makeRegistry(tempCwd("pas-owned-exit-"));
  const identity: ProcIdentity = { bootId: "boot-owned", pid: 424_242, start: 555 };
  const { exec, dir, id, internal } = syntheticExecution(registry, "owned", identity);
  const fakeChild = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) as unknown as ChildProcess;
  exec.child = fakeChild;
  let livenessCalls = 0;
  internal.supervisorAlive = () => {
    livenessCalls++;
    return true;
  };

  const originalExecFileSync = cp.execFileSync;
  cp.execFileSync = (() => {
    throw new Error("owned sealed exit must not run execFileSync CIM queries");
  }) as typeof cp.execFileSync;
  syncBuiltinESMExports();

  try {
    internal.watchSupervisorExit(exec, fakeChild);
    internal.watchExitRecord(exec);
    writeFileSync(join(dir, "exit.json"), JSON.stringify({ exitCode: 0, endedAt: Date.now() }));
    internal.checkExitRecord(exec);
    internal.checkExitRecord(exec);

    assert.equal(livenessCalls, 0);
    assert.equal(registry.get(id)?.status, "running", "watchExitRecord leaves a live owned child to its ChildProcess exit event");
    assert.equal(existsSync(join(dir, "pid.json")), false, "an owned execution with in-memory identity never re-queries pid.json");

    (fakeChild as { exitCode: number | null }).exitCode = 0;
    fakeChild.emit("exit", 0, null);
    assert.equal(registry.get(id)?.status, "completed");
    assert.equal(registry.get(id)?.exitCode, 0);
    assert.equal(internal.executions.get(id)?.sealedExitObserved, true);
    assert.equal(livenessCalls, 0);
  } finally {
    cp.execFileSync = originalExecFileSync;
    syncBuiltinESMExports();
    await registry.shutdown("quit");
  }
});

test("an owned execution that already exited before watcher setup still seals its exit record", async () => {
  const registry = makeRegistry(tempCwd("pas-owned-preexit-"));
  const { exec, dir, id, internal } = syntheticExecution(registry, "preexit", {
    bootId: "boot-preexit", pid: 424_242, start: 556,
  });
  const fakeChild = Object.assign(new EventEmitter(), { exitCode: 0, signalCode: null }) as unknown as ChildProcess;
  exec.child = fakeChild;
  let livenessCalls = 0;
  internal.supervisorAlive = () => {
    livenessCalls++;
    return false;
  };
  try {
    writeFileSync(join(dir, "exit.json"), JSON.stringify({ exitCode: 0, endedAt: Date.now() }));
    internal.watchSupervisorExit(exec, fakeChild);
    internal.watchExitRecord(exec);
    await Promise.resolve();
    assert.equal(registry.get(id)?.status, "completed");
    assert.equal(livenessCalls, 0);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an adopted execution with exit.json still verifies supervisor liveness before finalizing", async () => {
  const registry = makeRegistry(tempCwd("pas-adopted-exit-"));
  const { exec, dir, id, internal } = syntheticExecution(registry, "adopted", {
    bootId: "boot-adopted", pid: 424_242, start: 557,
  });
  assert.equal(exec.child, undefined, "restored executions have no local ChildProcess handle");
  let alive = true;
  let livenessCalls = 0;
  internal.supervisorAlive = () => {
    livenessCalls++;
    return alive;
  };
  try {
    writeFileSync(join(dir, "exit.json"), JSON.stringify({ exitCode: 0, endedAt: Date.now() }));
    internal.watchExitRecord(exec);
    assert.equal(livenessCalls, 1, "adopted exit records still probe the supervisor identity");
    assert.equal(registry.get(id)?.status, "running", "a still-live adopted supervisor keeps the exit record unsealed");

    alive = false;
    internal.checkExitRecord(exec);
    assert.equal(livenessCalls, 2);
    assert.equal(registry.get(id)?.status, "completed");
  } finally {
    await registry.shutdown("quit");
  }
});

test("onSettle runs synchronously during admission and isAdmitting tracks the start call", async () => {
  const records: CompletionRecord[] = [];
  const registry = makeRegistry(tempCwd("pas-admission-settle-"), {
    onSettle: (_handle, record) => {
      records.push(record);
    },
  });
  const { exec, id, internal } = syntheticExecution(registry, "admission");
  exec.admitting = true;
  try {
    assert.equal(registry.isAdmitting(id), true);
    await internal.finalize(exec, "completed", { exitCode: 0 });
    assert.equal(registry.get(id)?.status, "completed");
    assert.equal(records.length, 1, "onSettle fires before finalize yields on persist or notifies watchers");

    exec.admitting = false;
    assert.equal(registry.isAdmitting(id), false);
  } finally {
    exec.admitting = false;
    await registry.shutdown("quit");
  }
});
