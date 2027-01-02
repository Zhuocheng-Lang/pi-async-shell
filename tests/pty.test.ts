// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keyToBytes } from "../src/core/keys.ts";
import { readScreenLog } from "../src/core/log-manager.ts";
import { ptyInputPath } from "../src/core/spawn.ts";
import { procfs, pty, signals } from "../src/core/platform/capabilities.ts";
import { makeRegistry, tempCwd, testShell, waitFor } from "./helpers.ts";

test("ptyView replays a recording captured from real Windows ConPTY bytes", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/conpty-redraw.ansi", import.meta.url));
  const raw = readFileSync(fixture, "utf8");
  assert.match(raw, /\x1b\[\?9001h/, "fixture carries ConPTY private-mode sequences captured on a Windows runner");
  assert.match(raw, /progress 99%/);
  const screen = await readScreenLog(fixture, { id: "sh_conpty_fixture", stream: "ptyView" }, { size: { cols: 80, rows: 24 } });
  assert.equal(screen.text, "final frame", "only the final frame remains on the replayed ConPTY screen");
  assert.doesNotMatch(screen.text, /progress 10%/);
});

async function waitForStdin(dir: string, id: string): Promise<void> {
  if (process.platform === "win32") return;
  assert.equal(await waitFor(() => existsSync(ptyInputPath(dir, id)), 5000), true, "the pty stdin socket must exist");
}

test("PTY supervisor startup failure does not wait for the readiness timeout", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd(), {
    env: { ...process.env, PI_ASYNC_SHELL: "/bin/sh", NODE_OPTIONS: "--pi-async-shell-no-such-option" },
  });
  try {
    const startedAt = Date.now();
    await assert.rejects(
      registry.start({ command: "echo never-runs", binding: "pty", scope: "session" }),
      /supervisor\.log/i,
    );
    assert.ok(Date.now() - startedAt < 5000, "startup failure should not wait for the readiness timeout");
  } finally {
    await registry.shutdown("quit");
  }
});

test("pty gives the child a terminal and accepts stdin", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "test -t 0 && echo tty-yes; read -r line; echo got:$line",
      binding: "pty",
      scope: "session",
    });
    const ready = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "tty-yes" },
      waitMs: 5000,
    });
    assert.equal(ready.timedOutWaiting, false);
    assert.equal(ready.stillRunning.length, 1, "a pattern match is not settlement");

    const sent = await registry.send({ id: handle.id, text: "hello-pty\n", settleMs: 400 });
    assert.equal(sent.wrote, true);

    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.settled, true);
    assert.equal(result.outcomes[0]?.status, "completed");

    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(view.text, /tty-yes/);
    assert.match(view.text, /got:hello-pty/);
    assert.equal(view.stream, "ptyView");
  } finally {
    await registry.shutdown("quit");
  }
});

test("ptyView waits ignore cleared prompts and match a live prompt without newline", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd());
  try {
    const { id } = await registry.start({
      command: "printf 'obsolete\\033[2J\\033[Hready>'; read -r line",
      binding: "pty",
      scope: "session",
    });
    const wait = (pattern: string, waitMs: number, from?: string) =>
      registry.awaitHandles({ ids: id, waitMs, until: { kind: "output", stream: "ptyView", pattern, from } });
    const prompt = await wait("^ready>$", 5000);
    assert.equal(prompt.matched?.line, "ready>");
    assert.equal(prompt.settled, false);
    assert.equal((await wait("obsolete", 30)).timedOutWaiting, true);
    const seen = await registry.read({ id, stream: "ptyView" });
    assert.ok(seen.nextCursor);
    assert.equal((await wait("ready", 30, seen.nextCursor)).timedOutWaiting, true);
    await registry.send({ id, text: "done\n" });
  } finally {
    await registry.shutdown("quit");
  }
});

test("ptyView is the rendered screen, not the raw stream", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command:
        "printf 'progress 10%%\\rprogress 99%%\\n'; printf '\\033[1;1Hfinal frame\\033[K\\n'; sleep 0.2",
      binding: "pty",
      scope: "session",
    });
    await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });

    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.equal(view.text.trim(), "final frame", "the rendered screen holds only the final frame, not stale progress lines");
    assert.doesNotMatch(view.text, /progress 10%/, "an overwritten frame is not on the screen");
    assert.match(view.note ?? "", /rendered \d+x\d+ terminal screen/);

    const raw = await registry.read({ id: handle.id, stream: "combined" });
    assert.match(raw.text, /progress 99%/, "the byte stream holds recorded terminal output");
    assert.match(raw.text, /final frame/, "the byte stream holds the final frame");
    const match = async (stream: "combined" | "ptyView", pattern: string) =>
      (await registry.awaitHandles({ ids: handle.id, until: { kind: "output", stream, pattern } })).matched;
    assert.equal(await match("ptyView", "progress 10%"), undefined);
    assert.ok(await match("combined", "progress 99%"));
    assert.equal((await match("ptyView", "^final frame$"))?.line, "final frame");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty does not hand its command an ignored SIGINT", {
  skip: !pty ? "requires PTY support" : !procfs ? "requires procfs for /proc/self/status SigIgn" : false,
}, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command:
        'while read -r key value; do if [ "$key" = "SigIgn:" ]; then printf "%s\\n" "$value" > "$PI_ASYNC_SHELL_EXEC_DIR/sigign.txt"; fi; done < /proc/self/status',
      binding: "pty",
      scope: "session",
    });
    const path = join(handle.log.dir, "sigign.txt");
    assert.equal(await waitFor(() => existsSync(path), 8000), true, "the command must report its own mask");
    const mask = Number.parseInt(readFileSync(path, "utf8").trim(), 16);
    assert.equal(mask & 0x2, 0, "SIGINT must keep its default disposition, or ^C cannot reach the group");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty cancel interrupts the terminal instead of waiting out the grace period", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({ command: "printf 'CAT_READY\\n'; exec cat", binding: "pty", scope: "session" });
    await waitForStdin(handle.log.dir, handle.id);
    const ready = await registry.awaitHandles({
      ids: handle.id,
      waitMs: 10_000,
      until: { kind: "output", pattern: "CAT_READY" },
    });
    assert.equal(ready.matched?.line?.includes("CAT_READY"), true, "cat readiness marker must appear before cancel");
    const started = Date.now();
    const graceMs = process.platform === "win32" ? 5000 : 3000;
    const budgetMs = process.platform === "win32" ? 4500 : 1500;
    const results = await registry.cancel({ ids: handle.id, ladder: "graceful", graceMs });
    const elapsed = Date.now() - started;
    assert.equal(results[0]?.status, "cancelled");
    assert.ok(elapsed < budgetMs, `graceful cancel took ${elapsed} ms: the interrupt never reached the terminal`);
  } finally {
    await registry.shutdown("quit");
  }
});

test("the spawn path publishes pid.json, and it carries the endpoint adoption needs", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({ command: "sleep 5", binding: "pty", scope: "session" });
    const path = join(handle.log.dir, "pid.json");
    assert.equal(await waitFor(() => existsSync(path), 5000), true, "pid.json must be written at spawn");
    const record = JSON.parse(readFileSync(path, "utf8")) as {
      pid: number;
      pgid?: number;
      starttime: number;
      bootId: string;
      input?: string;
    };
    assert.equal(record.pid, handle.pid);
    assert.equal(record.pgid, handle.pgid);
    assert.ok(record.starttime > 0, "the start time is the identity half, not a placeholder");
    assert.match(record.bootId, /\S/);
    assert.equal(record.input, ptyInputPath(handle.log.dir, handle.id));
    assert.equal(existsSync(join(handle.log.dir, "identity-error.json")), false);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty has one stream, and a stderr request says so instead of timing out", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "echo to-stderr >&2; sleep 5",
      binding: "pty",
      scope: "session",
    });
    const matched = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "to-stderr", stream: "stderr" },
      waitMs: 3000,
    });
    assert.equal(matched.timedOutWaiting, false, "a stderr wait on a pty observes the recording");
    assert.match(matched.note ?? "", /no separate stderr/);
    const read = await registry.read({ id: handle.id, stream: "stderr" });
    assert.equal(read.stream, "combined", "the read agrees with the wait instead of returning an empty file");
    assert.match(read.text, /to-stderr/);
    assert.match(read.note ?? "", /no separate stderr/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a start request key and a send request key are separate namespaces", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "read -r line; echo got:$line; sleep 5",
      binding: "pty",
      scope: "session",
      request: "shared-key",
    });
    await waitForStdin(handle.log.dir, handle.id);
    const sent = await registry.send({ id: handle.id, text: "abc\n", request: "shared-key", settleMs: 200 });
    assert.equal(sent.wrote, true, "a start record must not answer for a send");
  } finally {
    await registry.shutdown("quit");
  }
});

test("key names accept the spellings the documentation uses", () => {
  assert.equal(keyToBytes("Ctrl+C"), "\u0003");
  assert.equal(keyToBytes("ctrl c"), "\u0003");
  assert.equal(keyToBytes("CTRL+C"), "\u0003");
  assert.equal(keyToBytes("Ctrl+Z"), "\u001a");
  assert.equal(keyToBytes("Enter"), "\r");
  assert.equal(keyToBytes("PageUp"), "\u001b[5~");
  assert.equal(keyToBytes("F5"), "\u001b[15~");
  assert.equal(keyToBytes("Space"), " ");
  assert.equal(keyToBytes("y"), "y");

  assert.throws(() => keyToBytes("Hyperkey"), /does not know the key/);
});

test("every Ctrl+letter maps to the control byte that letter names", () => {
  for (let code = "a".charCodeAt(0); code <= "z".charCodeAt(0); code += 1) {
    const letter = String.fromCharCode(code);
    const control = String.fromCharCode(code - 96);
    const position = control.charCodeAt(0);
    assert.ok(position >= 1 && position <= 26, "Ctrl+" + letter + " produced 0x" + position.toString(16));

    for (const spelling of [
      "Ctrl+" + letter,
      "CTRL+" + letter.toUpperCase(),
      "ctrl " + letter,
      "ctrl-" + letter,
      "Ctrl_" + letter,
    ]) {
      assert.equal(keyToBytes(spelling), control, spelling);
    }
  }
});

test("a single character is its own key, in whatever script it was written", () => {
  assert.equal(keyToBytes("y"), "y");
  assert.equal(keyToBytes("Y"), "Y");
  assert.equal(keyToBytes("/"), "/");
  assert.equal(keyToBytes("中"), "中");
  assert.equal(keyToBytes(" "), " ", "the early return keeps a literal space literal");

  assert.equal(keyToBytes("🙂"), "🙂");
});

test("an unknown key name throws, naming the key and what it accepts", () => {
  assert.throws(
    () => keyToBytes("Hyper key"),
    (error: Error) => {
      assert.match(error.message, /does not know the key "Hyper key"/, "the message must echo the name the caller wrote");
      assert.match(error.message, /enter, return, tab/, "the message must list the named keys");
      assert.match(error.message, /Ctrl\+<letter>/, "the message must say that a control chord is accepted");
      return true;
    },
  );
});

test("pty accepts key chords through shell_send", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "read -r line; echo got:$line",
      binding: "pty",
      scope: "session",
    });
    await waitForStdin(handle.log.dir, handle.id);
    await registry.send({ id: handle.id, text: "abc", keys: ["Enter"], settleMs: 400 });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 5000 });
    assert.equal(result.settled, true);
    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(view.text, /got:abc/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("shell_send rejects an unknown key before writing text or earlier keys", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-keys-"));
  try {
    const handle = await registry.start({
      command: "printf 'READY> '; read -r line; echo got:$line; sleep 5",
      binding: "pty",
      scope: "session",
    });
    const ready = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "READY>" },
      waitMs: 10_000,
    });
    assert.notEqual(ready.matched, undefined);

    await assert.rejects(
      () => registry.send({ id: handle.id, text: "leaked\n", keys: ["NoSuchKey"], settleMs: 100 }),
      /does not know the key/,
    );
    const sent = await registry.send({ id: handle.id, text: "clean\n", settleMs: 200 });
    assert.equal(sent.wrote, true);
    const got = await registry.awaitHandles({
      ids: handle.id,
      until: { kind: "output", pattern: "got:clean" },
      waitMs: 5000,
    });
    assert.notEqual(got.matched, undefined, "the valid send after the rejected one must reach the program");
    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(view.text, /got:clean/);
    assert.doesNotMatch(view.text, /got:leaked/, "a rejected send must not have written its text first");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a request id makes shell_send replay-safe", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "read -r line; echo got:$line; sleep 5",
      binding: "pty",
      scope: "session",
    });
    await waitForStdin(handle.log.dir, handle.id);
    const first = await registry.send({ id: handle.id, text: "abc\n", request: "send-1", settleMs: 200 });
    assert.equal(first.wrote, true);
    const second = await registry.send({ id: handle.id, text: "zzz\n", request: "send-1", settleMs: 100 });
    assert.equal(second.wrote, false, "a replay must not send a second keystroke");
    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.match(view.text, /got:abc/);
    assert.doesNotMatch(view.text, /got:zzz/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a shell_send replay key is scoped to its execution", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-send-scope-"));
  try {
    const first = await registry.start({
      command: "echo first-ready; read -r line; echo first:$line; sleep 5",
      binding: "pty",
      scope: "session",
    });
    const second = await registry.start({
      command: "echo second-ready; read -r line; echo second:$line; sleep 5",
      binding: "pty",
      scope: "session",
    });
    assert.equal(
      (await registry.awaitHandles({ ids: first.id, until: { kind: "output", pattern: "first-ready" }, waitMs: 10_000 })).timedOutWaiting,
      false,
    );
    assert.equal(
      (await registry.awaitHandles({ ids: second.id, until: { kind: "output", pattern: "second-ready" }, waitMs: 10_000 })).timedOutWaiting,
      false,
    );

    const one = await registry.send({ id: first.id, text: "one\n", request: "confirm", settleMs: 150 });
    assert.equal(one.wrote, true);
    const repeat = await registry.send({ id: first.id, text: "one-again\n", request: "confirm", settleMs: 100 });
    assert.equal(repeat.wrote, false);

    const other = await registry.send({ id: second.id, text: "two\n", request: "confirm", settleMs: 150 });
    assert.equal(other.wrote, true, "a replay key on one execution must not suppress input to another");
    const got = await registry.awaitHandles({
      ids: second.id,
      until: { kind: "output", pattern: "second:two" },
      waitMs: 5000,
    });
    assert.notEqual(got.matched, undefined);
  } finally {
    await registry.shutdown("quit");
  }
});

test("workspace + pty is a reachable cell, not a coercion", { skip: !pty }, async () => {
  const diagnostics: string[] = [];
  const registry = makeRegistry(tempCwd("pas-pty-"), {
    onDiagnostic: (message) => diagnostics.push(message),
  });
  registry.setWorkspaceOwner(true);
  try {
    const handle = await registry.start({ command: "echo durable-pty", binding: "pty", scope: "workspace" });
    assert.equal(handle.binding, "pty");
    assert.equal(handle.scope, "workspace");
    assert.deepEqual(diagnostics, [], "no binding is coerced any more");
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    const combined = await registry.read({ id: handle.id, stream: "combined" });
    assert.match(combined.text, /durable-pty/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty starts in a workspace whose path contains a space", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas pty space "));
  try {
    const handle = await registry.start({ command: "echo spaced-path", binding: "pty", scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    const combined = await registry.read({ id: handle.id, stream: "combined" });
    assert.match(combined.text, /spaced-path/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty recording stops at the log cap without killing the command", { skip: !pty }, async () => {
  const cap = 32768;
  const registry = makeRegistry(tempCwd("pas-pty-cap-"), {
    env: { ...process.env, PI_ASYNC_SHELL: process.platform === "win32" ? testShell() : "/bin/sh", PI_ASYNC_SHELL_MAX_LOG_BYTES: String(cap) },
  });
  try {
    const handle = await registry.start({
      command:
        "i=0; while [ $i -lt 4000 ]; do echo \"line $i 0123456789012345678901234567890123456789\"; i=$((i+1)); done; printf 'CAP-SURVIVED'",
      binding: "pty",
      scope: "session",
    });

    const capped = await waitFor(() => existsSync(join(handle.log.dir, "log-cap.json")), 15000);
    assert.equal(capped, true, "the cap record has to appear once the file is full");
    const size = statSync(join(handle.log.dir, "combined.log")).size;
    assert.ok(size <= cap, `the recording stays at or under the cap: ${size} > ${cap}`);

    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    assert.equal(result.outcomes[0]?.status, "completed", "a full log never becomes a failed command");
    assert.equal(result.outcomes[0]?.bytes.capReached, true);
    const tail = await registry.read({ id: handle.id, mode: "grep", pattern: "CAP-SURVIVED" });
    assert.equal(tail.text.trim(), "", "the retained bytes are the head of the recording, not its tail");
  } finally {
    await registry.shutdown("quit");
  }
});

test("the pty is sized at spawn time instead of degrading to 0 0", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"), { env: { COLUMNS: "200", LINES: "50" } });
  try {
    const handle = await registry.start({ command: "stty size", binding: "pty", scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    const childSize = /^(\d+) (\d+)$/m.exec(view.text);
    assert.ok(childSize, "the child sees a real terminal size");
    assert.doesNotMatch(view.text, /^0 0$/m, "a FIFO stdin gives the slave no size of its own");

    assert.match(
      view.note ?? "",
      new RegExp(`rendered ${childSize[2]}x${childSize[1]} terminal screen`),
      "the replay uses the geometry the child ran at",
    );
    assert.doesNotMatch(view.note ?? "", /was assumed/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("a ptyView read is a viewport, and only a byte stream names a next page", { skip: !pty }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    const handle = await registry.start({
      command: "printf 'alpha\\nbeta\\n'; sleep 0.2",
      binding: "pty",
      scope: "session",
    });
    await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    const view = await registry.read({ id: handle.id, stream: "ptyView", mode: "head" });
    assert.match(view.text, /alpha/);
    assert.equal(view.range.nextByte, undefined);
    assert.equal(view.range.nextLine, undefined);

    const bytes = await registry.read({ id: handle.id, stream: "combined", mode: "head" });
    assert.equal(typeof bytes.range.nextByte, "number", "a byte stream still names the page after it");
  } finally {
    await registry.shutdown("quit");
  }
});

test("both bindings name a signal the same way", {
  skip: !pty ? "requires PTY support" : !signals ? "requires POSIX signal exit statuses" : false,
}, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-signal-"));
  try {
    const ptyHandle = await registry.start({ command: "kill -TERM $$", binding: "pty", scope: "session" });
    const pipeHandle = await registry.start({ command: "kill -TERM $$", binding: "pipe", scope: "session" });
    await registry.awaitHandles({ ids: [ptyHandle.id, pipeHandle.id], waitMs: 20000 });

    const fromPty = registry.status({ id: ptyHandle.id }).handles?.[0];
    const fromPipe = registry.status({ id: pipeHandle.id }).handles?.[0];
    assert.ok(fromPty && fromPipe);
    assert.equal(fromPty.signal, "SIGTERM", "a pty signal is a name, not a number");
    assert.equal(fromPipe.signal, "SIGTERM");
    assert.equal(fromPty.exitCode, null, "a signal death has no exit code to report");
    assert.equal(fromPty.status, "failed");

    const record = JSON.parse(readFileSync(join(ptyHandle.log.dir, "exit.json"), "utf8")) as {
      exitCode: number | null;
      signal?: string;
      endedAt: number;
    };
    assert.equal(record.exitCode, null);
    assert.equal(record.signal, "SIGTERM");
  } finally {
    await registry.shutdown("quit");
  }
});
