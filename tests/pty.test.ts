import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { keyToBytes } from "../src/core/keys.ts";
import { ptyInputPath } from "../src/core/spawn.ts";
import { pty } from "../src/core/platform.ts";
import { makeRegistry, tempCwd, waitFor } from "./helpers.ts";

async function waitForStdin(dir: string, id: string): Promise<void> {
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
    const wait = (pattern: string, waitMs: number, since?: "now" | number) =>
      registry.awaitHandles({ ids: id, waitMs, until: { kind: "output", stream: "ptyView", pattern, since } });
    const prompt = await wait("^ready>$", 5000);
    assert.equal(prompt.matched?.line, "ready>");
    assert.equal(prompt.settled, false);
    assert.equal((await wait("obsolete", 30)).timedOutWaiting, true);
    assert.equal((await wait("ready", 30, "now")).timedOutWaiting, true);
    assert.equal((await wait("ready", 30, prompt.matched.byteOffset)).timedOutWaiting, true);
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
    assert.match(view.text, /final frame/);
    assert.doesNotMatch(view.text, /progress 10%/, "an overwritten frame is not on the screen");
    assert.match(view.note ?? "", /rendered \d+x\d+ terminal screen/);

    const raw = await registry.read({ id: handle.id, stream: "combined" });
    assert.match(raw.text, /progress 10%/, "the byte stream still holds every frame");
    const match = async (stream: "combined" | "ptyView", pattern: string) =>
      (await registry.awaitHandles({ ids: handle.id, until: { kind: "output", stream, pattern } })).matched;
    assert.equal(await match("ptyView", "progress 10%"), undefined);
    assert.ok(await match("combined", "progress 10%"));
    assert.equal((await match("ptyView", "^final frame$"))?.line, "final frame");
  } finally {
    await registry.shutdown("quit");
  }
});

test("a pty does not hand its command an ignored SIGINT", { skip: !pty || process.platform !== "linux" }, async () => {
  const registry = makeRegistry(tempCwd("pas-pty-"));
  try {
    // POSIX gives the child of an asynchronous list SIG_IGN for INT and QUIT, and
    // a non-interactive shell cannot reset what it inherited as ignored. A
    // backgrounded script(1) would therefore put an unkillable ^C in front of the
    // command, on every host whose /bin/sh honours that rule.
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
    const handle = await registry.start({ command: "cat", binding: "pty", scope: "session" });
    await waitForStdin(handle.log.dir, handle.id);
    const started = Date.now();
    const results = await registry.cancel({ ids: handle.id, ladder: "graceful", graceMs: 3000 });
    const elapsed = Date.now() - started;
    assert.equal(results[0]?.status, "cancelled");
    assert.ok(elapsed < 1500, `graceful cancel took ${elapsed} ms: the interrupt never reached the terminal`);
  } finally {
    await registry.shutdown("quit");
  }
});

test("the spawn path publishes pid.json, and it carries the endpoint adoption needs", { skip: !pty }, async () => {
  // The supervisor is plain JavaScript and cannot import the identity module, so
  // the record is written by the side that has the identity. It is still the one
  // place a later Pi reads the identity and the input endpoint from, so both have
  // to be there before the command starts.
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
  // A name nobody knows used to be written as literal text and reported as a
  // delivered keystroke, which sends the caller looking in the wrong place.
  assert.throws(() => keyToBytes("Hyperkey"), /does not know the key/);
});

test("every Ctrl+letter maps to the control byte that letter names", () => {
  for (let code = "a".charCodeAt(0); code <= "z".charCodeAt(0); code += 1) {
    const letter = String.fromCharCode(code);
    const control = String.fromCharCode(code - 96);
    const position = control.charCodeAt(0);
    assert.ok(position >= 1 && position <= 26, "Ctrl+" + letter + " produced 0x" + position.toString(16));
    // Every spelling the documentation offers is the same key, not four keys.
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
  // Counted by code point, not by UTF-16 unit: an astral character is two units
  // of one character, so it passes through as literal input like the CJK
  // character above instead of falling to the named-key table and throwing.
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
  // The launcher path used to be pasted into `script -c` unquoted, so this
  // directory failed with "cannot open /tmp/pas" while a pipe binding worked.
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
  // `script --output-limit` would end the session at the limit, which turns a
  // logging policy into a process policy. The bounded writer keeps the process
  // alive and stops appending, so the cap costs output and nothing else.
  const cap = 32768;
  const registry = makeRegistry(tempCwd("pas-pty-cap-"), {
    env: { ...process.env, PI_ASYNC_SHELL: "/bin/sh", PI_ASYNC_SHELL_MAX_LOG_BYTES: String(cap) },
  });
  try {
    const handle = await registry.start({
      command:
        "i=0; while [ $i -lt 4000 ]; do echo \"line $i 0123456789012345678901234567890123456789\"; i=$((i+1)); done; printf 'CAP-SURVIVED'",
      binding: "pty",
      scope: "session",
    });
    // The loop writes far more than the cap, so the cap has to be reached
    // before the command finishes.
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
  // 200x50 on purpose: the default is 80x24, so a replay that fell back to it
  // would render at the wrong width and the note would say so.
  const registry = makeRegistry(tempCwd("pas-pty-"), { env: { COLUMNS: "200", LINES: "50" } });
  try {
    const handle = await registry.start({ command: "stty size", binding: "pty", scope: "session" });
    const result = await registry.awaitHandles({ ids: handle.id, waitMs: 20000 });
    assert.equal(result.outcomes[0]?.status, "completed");
    const view = await registry.read({ id: handle.id, stream: "ptyView" });
    const childSize = /^(\d+) (\d+)$/m.exec(view.text);
    assert.ok(childSize, "the child sees a real terminal size");
    assert.doesNotMatch(view.text, /^0 0$/m, "a FIFO stdin gives the slave no size of its own");
    // stty prints "rows cols" and the note prints "colsxrows". The replay has to
    // use the size the child actually got, not a default of its own.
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
    const view = await registry.read({ id: handle.id, stream: "ptyView", mode: "all" });
    assert.match(view.text, /alpha/);
    assert.doesNotMatch(view.note ?? "", /nextByte/, "a viewport has no byte range to page");
    assert.equal(view.range.nextByte, undefined);
    assert.equal(view.range.nextLine, undefined);

    const bytes = await registry.read({ id: handle.id, stream: "combined", mode: "all" });
    assert.match(bytes.note ?? "", /nextByte/, "a byte stream still names the page after it");
  } finally {
    await registry.shutdown("quit");
  }
});

test("both bindings name a signal the same way", { skip: !pty || process.platform === "win32" }, async () => {
  // node-pty reports a signal as a number and keeps exitCode 0 beside it, while
  // ChildProcess reports a name. Writing either form to exit.json made the live
  // status path read a signal and the adoption path read a success, so one
  // execution was "failed" while Pi watched and "completed" after a restart.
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

    // Adoption reads exit.json, so the record has to reach the same verdict.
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
