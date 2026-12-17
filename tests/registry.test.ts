import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fence, verifyGone } from "../src/core/containment.ts";
import { identityAlive, processIdentity, readProcStat, taggedPids } from "../src/core/identity.ts";
import { pty, signals } from "../src/core/platform.ts";

const setsidAvailable = signals && spawnSync("setsid", ["true"], { stdio: "ignore" }).status === 0;
import { makeRegistry, sleep, tempCwd, waitFor } from "./helpers.ts";
import type { CompletionRecord } from "../src/core/types.ts";

test("a supervisor that dies before it seals an outcome fails the execution", async () => {
  // The supervisor is launched with `node`, so an option node cannot parse stops
  // it before its first line runs. That is the shape of the packaging failure
  // this guards: no exit record, no log, and nothing left to await.
  const registry = makeRegistry(tempCwd(), {
    env: {
      ...process.env,
      PI_ASYNC_SHELL: "/bin/sh",
      NODE_OPTIONS: "--pi-async-shell-no-such-option",
    },
  });
  try {
    const handle = await registry.start({ command: "echo never-runs", scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "failed");
    assert.match(String(result.outcomes[0]?.error), /supervisor .* before writing an exit record/);
    // The module-loading failure leaves no command output; the supervisor's own
    // stderr is the one place the reason can appear.
    assert.equal((await registry.read({ id: handle.id })).text, "");
    assert.match(readFileSync(join(handle.log.dir, "supervisor.log"), "utf8"), /NODE_OPTIONS|bad option/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an unexpected supervisor exit cleans up the command without claiming it never ran", { skip: !signals }, async () => {
  const registry = makeRegistry(tempCwd());
  let commandIdentity: ReturnType<typeof processIdentity>;
  try {
    const handle = await registry.start({
      command: [
        'echo $$ > "$PI_ASYNC_SHELL_EXEC_DIR/command.pid"',
        'touch "$PI_ASYNC_SHELL_EXEC_DIR/ready"',
        "exec sleep 30",
      ].join(" && "),
      binding: "pipe",
      scope: "session",
    });
    await registry.awaitHandles({ ids: handle.id, until: { kind: "ready" }, waitMs: 5000 });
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
    assert.equal(identityAlive(commandIdentity), false, "the real command is gone, including zombie and pid-reuse checks");
  } finally {
    if (commandIdentity && identityAlive(commandIdentity)) {
      try {
        process.kill(commandIdentity.pid, "SIGKILL");
      } catch {
        // The command may have exited between the identity check and cleanup.
      }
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
    env: { ...process.env, PI_ASYNC_SHELL: "/bin/sh", PI_ASYNC_SHELL_MAX_LOG_BYTES: "65536" },
  });
  registry.setWorkspaceOwner(true);
  try {
    // 300 KiB into a 64 KiB cap. A cap implemented as "stop reading" would block
    // the child on a full pipe and never reach the echo.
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
    const slow = await registry.start({ command: "sleep 0.6; echo slow", scope: "session" });
    const started = Date.now();
    const result = await registry.awaitHandles({ ids: [fast.id, slow.id], mode: "all", waitMs: 5000 });
    const elapsed = Date.now() - started;
    assert.equal(result.settled, true);
    assert.equal(result.outcomes.length, 2);
    assert.ok(elapsed >= 500, `expected to wait for the slow handle, waited ${elapsed}ms`);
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
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 300 });
    assert.equal(result.timedOutWaiting, true);
    assert.equal(result.settled, false);
    assert.equal(result.stillRunning.length, 1);
    assert.ok(taggedPids(handle.id).length > 0, "the process must still be running");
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
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 }, controller.signal);
    assert.equal(result.timedOutWaiting, true);
    assert.ok(taggedPids(handle.id).length > 0, "aborting a wait must not cancel the producer");
    const status = registry.status({ id: handle.id });
    assert.equal(status.handles[0]?.status, "running");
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

test("a pattern wait with since=now cannot re-match an answered prompt", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      command: "echo ready-one; sleep 0.3; echo ready-two; sleep 60",
      scope: "session",
    });
    const first = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "ready-two", since: 0 },
      waitMs: 5000,
    });
    assert.equal(first.matched?.line, "ready-two");

    const second = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "ready-two", since: "now" },
      waitMs: 400,
    });
    assert.equal(second.matched, undefined);
    assert.equal(second.timedOutWaiting, true);
  } finally {
    await registry.shutdown("quit");
  }
});

test("an output wait rejects from and since together without rematching old output", async () => {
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

    await assert.rejects(
      registry.awaitHandles({
        ids: handle.id,
        until: { kind: "output", pattern: "old-line", stream: "stdout", from: empty.nextCursor, since: "now" },
        waitMs: 200,
      }),
      /accepts either from or since/,
    );

    // The rejected call must not consume or modify any wait state: the legal
    // cursor form still finds the line, while since="now" starts past it.
    const fromCursor = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "old-line", stream: "stdout", from: empty.nextCursor },
      waitMs: 1000,
    });
    assert.equal(fromCursor.matched?.line, "old-line");
    const fromNow = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "old-line", stream: "stdout", since: "now" },
      waitMs: 200,
    });
    assert.equal(fromNow.matched, undefined);
    assert.equal(fromNow.timedOutWaiting, true);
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
    assert.equal(result.matched?.line, "Proceed? ");
    assert.equal(result.stillRunning.length, 1);
  } finally {
    await registry.shutdown("quit");
  }
});

test("cancel proves the tree is gone, including a setsid escapee", { skip: !setsidAvailable }, async () => {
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

test("the fence reaches a child that cleared its env and lost its parent", { skip: !signals }, async () => {
  // The adversarial shape: the grandchild has no tag (`env -i`), and once the
  // shell between it and Pi exits it is reparented to init, so the ppid walk
  // cannot see it. It never calls setsid, so its process group still names it.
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
    // Orphans are reparented to the nearest subreaper, which is not Pi, so the
    // ppid walk no longer connects the escapee to the execution.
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
    // pid 0 would signal this whole process group; never pass it to kill(2).
    if (escapee > 1) {
      try {
        process.kill(escapee, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

test("graceful cancel uses SIGTERM before the fence", { skip: !signals }, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const handle = await registry.start({
      // Start the sleeper before publishing readiness. A foreground sleep
      // started after group TERM can defer the shell's trap until the fence.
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

test("two request keys that sanitize alike stay two executions", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    // Both keys reduce to "build_one". A shared record would return the first
    // handle for the second call, so the command would never run while the tool
    // reported success.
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
    // Disk pressure, a removed directory and a permission change all reach the
    // same code: finalize writes records it can no longer write.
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
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 15000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "timed-out");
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
    // The tool schema offers "workspace" alone, so only a programmatic caller
    // can still ask for this. It must learn why, not receive a silent no-op.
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

test("a completion record carries the delivery choice", async () => {
  const records: CompletionRecord[] = [];
  const registry = makeRegistry(tempCwd(), { onSettle: (_handle, record) => records.push(record) });
  try {
    const steered = await registry.start({ command: "echo steered", scope: "session" });
    const held = await registry.start({ command: "echo held", scope: "session", delivery: "settle" });
    await registry.awaitHandles({ ids: [steered.id, held.id], waitMs: 5000 });
    assert.equal(await waitFor(() => records.length === 2), true, "both records must settle");
    assert.equal(records.find((record) => record.id === steered.id)?.delivery, "steer");
    assert.equal(records.find((record) => record.id === held.id)?.delivery, "settle");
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
    // Model a slow meta.json write so the lifecycle transition and onSettle
    // cannot rely on the filesystem finishing before a waiter is woken.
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

test("unknown handles are refused with a clear message", async () => {
  const registry = makeRegistry(tempCwd());
  try {
    await assert.rejects(() => registry.read({ id: "sh_deadbeef" }), /unknown handle/);
    await assert.rejects(() => registry.start({ command: "   " }), /requires a command/);
  } finally {
    await registry.shutdown("quit");
  }
});
