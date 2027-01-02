// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ShellRegistry } from "../src/core/registry.ts";
import { CIM_ROWS_STATEMENT } from "../src/core/platform/win32.ts";
import { createCimHelperExec } from "../src/core/platform/win32-cim-helper.ts";
import {
  isWslBashPath,
  resolvePowerShell7,
  resolveShell,
  shellArguments,
} from "../src/core/shell-policy.ts";
import { makeRegistry, tempCwd } from "./helpers.ts";

const pwshPath = resolvePowerShell7(process.env, accessSync, process.platform);
const ps7Probe = spawnSync(pwshPath, [
  "-NoLogo", "-NoProfile", "-NonInteractive",
  "-Command", "if ($PSVersionTable.PSEdition -eq 'Core' -and $PSVersionTable.PSVersion.Major -ge 7) { exit 0 } else { exit 1 }",
], { encoding: "utf8", timeout: 20_000 });
const hasPwsh7 = ps7Probe.status === 0;

const ps7Only = { skip: !hasPwsh7 ? "requires PowerShell 7 (pwsh)" : false, timeout: 60_000 };
const windowsPwsh7 = { skip: process.platform !== "win32" ? "requires Windows default shell" : (!hasPwsh7 ? "requires PowerShell 7" : false), timeout: 90_000 };

function shellEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

function makePsRegistry(cwd: string, sessionId: string, options: { defaultWindows?: boolean; env?: NodeJS.ProcessEnv } = {}): ShellRegistry {
  if (options.defaultWindows) {
    return new ShellRegistry({ cwd, sessionId, env: shellEnv({ PI_ASYNC_SHELL: undefined, SHELL: "C:\\Windows\\System32\\bash.exe", ...options.env }) });
  }
  return new ShellRegistry({ cwd, sessionId, env: shellEnv({ PI_ASYNC_SHELL: pwshPath, ...options.env }) });
}

async function runOne(
  registry: ShellRegistry,
  command: string,
  options: { binding?: "pipe" | "pty"; cwd?: string } = {},
): Promise<{ exitCode: number | null; status: string; stdout: string; stderr: string; combined: string; exitSource?: string; dir: string }> {
  const handle = await registry.start({ command, binding: options.binding ?? "pipe", cwd: options.cwd, scope: "session" });
  const result = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
  assert.equal(result.timedOutWaiting, false, "command should finish within 30s: " + command.slice(0, 120));
  const [stdout, stderr, combined] = await Promise.all([
    registry.read({ id: handle.id, stream: "stdout" }),
    registry.read({ id: handle.id, stream: "stderr" }),
    registry.read({ id: handle.id, stream: "combined" }),
  ]);
  const exitCode = result.outcomes[0]?.exitCode ?? registry.get(handle.id)?.exitCode ?? null;
  const status = result.outcomes[0]?.status ?? registry.get(handle.id)?.status ?? "unknown";
  return {
    exitCode,
    status,
    stdout: stdout.text,
    stderr: stderr.text,
    combined: combined.text,
    exitSource: handle.exitSource,
    dir: handle.log.dir,
  };
}

test("on Windows the default command shell is PowerShell 7, not Git Bash, ambient SHELL, or Windows PowerShell 5.x", windowsPwsh7, async () => {
  const policy = resolveShell(shellEnv({ PI_ASYNC_SHELL: undefined, SHELL: "C:\\Program Files\\Git\\bin\\bash.exe" }), "win32");
  assert.equal(policy.dialect, "powershell");
  assert.equal(policy.posix, false);
  assert.equal(policy.source, "fallback");
  assert.match(policy.shell, /pwsh\.exe$/i);
  assert.doesNotMatch(policy.shell, /powershell\.exe$/i);

  const registry = makePsRegistry(tempCwd("pas-ps7-default-"), "ps7-default", { defaultWindows: true });
  try {
    assert.equal(registry.shell.dialect, "powershell");
    assert.equal(registry.shell.shell, policy.shell);
    const r = await runOne(registry, "Write-Output ('EDITION=' + $PSVersionTable.PSEdition); Write-Output ('VER=' + $PSVersionTable.PSVersion.Major); Write-Output ('PWD_OK=' + ($PWD.Path -ne ''))");
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /EDITION=Core/);
    assert.match(r.stdout, /VER=([7-9]|\d{2,})/);
    assert.match(r.stdout, /PWD_OK=True/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("explicit Windows PowerShell 5.x overrides never start and report an actionable error", { timeout: 30_000 }, async () => {
  for (const override of ["powershell", "powershell.exe", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]) {
    const registry = new ShellRegistry({ cwd: tempCwd("pas-no-ps5-"), sessionId: "no-ps5", env: shellEnv({ PI_ASYNC_SHELL: override }) });
    try {
      await assert.rejects(registry.start({ command: "Write-Output should-never-run" }), /Windows PowerShell 5\.x.*PowerShell 7/);
      assert.equal(registry.status().running, 0);
    } finally {
      await registry.shutdown("quit");
    }
  }
});

test("PowerShell 7 preserves native and explicit exit codes and last-statement success", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-exit-"), "ps7-exit", { defaultWindows: process.platform === "win32" });
  try {
    assert.equal((await runOne(registry, "node -e \"process.exit(7)\"")).exitCode, 7);
    assert.equal((await runOne(registry, "exit 42")).exitCode, 42);
    assert.equal((await runOne(registry, "node -e \"process.exit(9)\"; exit 0")).exitCode, 0);
    const last = await runOne(registry, "node -e \"process.exit(7)\"; Write-Output 'after-native-fail'");
    assert.equal(last.exitCode, 0);
    assert.ok(last.stdout.includes("after-native-fail"));
    const recovered = await runOne(registry, "try { throw 'caught' } catch { Write-Output 'handled' }");
    assert.equal(recovered.exitCode, 0);
    assert.ok(recovered.stdout.includes("handled"));
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 fails on non-terminating and terminating cmdlet errors without CLIXML noise", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-errors-"), "ps7-errors", { defaultWindows: process.platform === "win32" });
  try {
    const we = await runOne(registry, "Write-Error 'bad things'");
    assert.equal(we.exitCode, 1);
    assert.match(we.stderr, /bad things/);
    assert.ok(Buffer.byteLength(we.stderr) < 400, "concise plain stderr, got: " + we.stderr);
    assert.doesNotMatch(we.stderr, /CLIXML|<Objs|_x001B_/);

    const missing = process.platform === "win32" ? "C:\\pas-missing-xyz-987654" : "/tmp/pas-missing-xyz-987654";
    const gi = await runOne(registry, "Get-Item -LiteralPath '" + missing + "'");
    assert.equal(gi.exitCode, 1, "default non-terminating Get-Item error must fail the command");
    assert.ok(gi.stderr.trim().length > 0);
    assert.doesNotMatch(gi.stderr, /CLIXML|<Objs|_x001B_/);

    const th = await runOne(registry, "throw 'kaboom'");
    assert.equal(th.exitCode, 1);
    assert.match(th.stderr, /kaboom/);
    assert.doesNotMatch(th.stderr, /CLIXML|<Objs|_x001B_/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 syntax errors exit 1 before side effects with exact file, line, column and UTF-8 snippet", ps7Only, async () => {
  const cwd = tempCwd("pas-ps7-parse-");
  const registry = makePsRegistry(cwd, "ps7-parse", { defaultWindows: process.platform === "win32" });
  try {
    const script = "Set-Content -LiteralPath (Join-Path $PWD 'side-effect.txt') -Value 'ran'\n\nif ($true) { Write-Output '未闭合'";
    const r = await runOne(registry, script, { cwd });
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /command\.ps1:3:\d+/);
    assert.ok(r.stderr.includes("if ($true) { Write-Output '未闭合'"), "stderr must show exact UTF-8 line 3 text: " + r.stderr);
    assert.ok(r.stderr.includes("^"), "caret marker present: " + r.stderr);
    assert.equal(existsSync(join(cwd, "side-effect.txt")), false, "parse failure must not run earlier lines");

    const eof = await runOne(registry, "\n\nif (", { cwd });
    assert.equal(eof.exitCode, 1);
    assert.match(eof.stderr, /command\.ps1:3:\d+/, "unclosed EOF construct still points to user line 3, not epilogue: " + eof.stderr);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 strict mode scripts do not emit epilogue errors", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-strict-"), "ps7-strict", { defaultWindows: process.platform === "win32" });
  try {
    const strict = await runOne(registry, "Set-StrictMode -Version Latest; Write-Output 'strict-ok'");
    assert.equal(strict.exitCode, 0);
    assert.ok(strict.stdout.includes("strict-ok"));
    assert.equal(strict.stderr, "", "the wrapper must not add a strict-mode error to stderr");
    assert.doesNotMatch(strict.combined, /LASTEXITCODE|InvalidOperation/);

    const failed = await runOne(registry, "Set-StrictMode -Version Latest; Write-Error 'strict-bad'");
    assert.equal(failed.exitCode, 1);
    assert.match(failed.stderr, /strict-bad/);
    assert.doesNotMatch(failed.combined, /LASTEXITCODE|InvalidOperation/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 pipeline pipefail catches upstream stage failures and labels exitSource", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-pipe-"), "ps7-pipe", { defaultWindows: process.platform === "win32" });
  try {
    const failed = await runOne(registry, "node -e \"console.log('line'); process.exit(7)\" | Measure-Object");
    assert.equal(failed.exitSource, "pipefail");
    assert.equal(failed.status, "failed");
    assert.notEqual(failed.exitCode, 0);

    const ok = await runOne(registry, "Write-Output 'hello' | Select-String hello");
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.exitSource, "pipefail");

    const plain = await runOne(registry, "Write-Output 'a | b'");
    assert.equal(plain.exitCode, 0);
    assert.equal(plain.exitSource, undefined);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 flushes formatted object tables and writes no PowerShell ANSI codes to logs", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-table-"), "ps7-table", { defaultWindows: process.platform === "win32" });
  try {
    const table = await runOne(registry, "Get-Process -Id $PID | Select-Object Id,ProcessName");
    assert.equal(table.exitCode, 0);
    assert.match(table.stdout, /ProcessName/);
    assert.match(table.stdout, /pwsh/);

    const match = await runOne(registry, "Write-Output '12345' | Select-String 12345");
    assert.equal(match.exitCode, 0);
    assert.ok(match.stdout.includes("12345"));
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 raw logs are ANSI-free for Select-String and tables", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-ansi-"), "ps7-ansi", { defaultWindows: process.platform === "win32" });
  try {
    const handle = await registry.start({ command: "Write-Output 'xyz123' | Select-String xyz123; Get-Process -Id $PID | Select-Object Id" });
    const res = await registry.awaitHandles({ ids: handle.id, waitMs: 30_000 });
    assert.equal(res.outcomes[0]?.exitCode, 0);
    const rawStdout = readFileSync(handle.log.stdout, "utf8");
    assert.ok(!rawStdout.includes("\u001b["), "PowerShell OutputRendering PlainText prevents ANSI in raw logs: " + JSON.stringify(rawStdout));
    assert.ok(rawStdout.includes("xyz123"));
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 handles UTF-8 scripts, native UTF-8 output, and Standard native argument passing", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-utf8-"), "ps7-utf8", { defaultWindows: process.platform === "win32" });
  try {
    const script = [
      "$greeting = '你好世界🚀'",
      "Write-Output $greeting",
      "node -e \"console.log('中文测试 🚀'); console.error('错误日志')\"",
      "node -e \"console.log('ARG=' + process.argv[1])\" 'a b\"c'",
    ].join("\n");
    const r = await runOne(registry, script);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(r.stdout.includes("你好世界🚀"), r.stdout);
    assert.ok(r.stdout.includes("中文测试 🚀"), r.stdout);
    assert.ok(r.stderr.includes("错误日志"), r.stderr);
    assert.ok(r.stdout.includes('ARG=a b"c'), "Standard native argument passing preserves embedded quotes: " + r.stdout);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 supports using namespace and param declarations at script top", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-using-"), "ps7-using", { defaultWindows: process.platform === "win32" });
  try {
    const script = [
      "using namespace System.Text",
      "param([string]$Prefix = '前缀')",
      "Write-Output ($Prefix + ':' + [Encoding]::UTF8.GetString([byte[]](65,66)))",
    ].join("\n");
    const r = await runOne(registry, script);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(r.stdout.includes("前缀:AB"), r.stdout);
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 runs scripts far beyond the CreateProcess command-line limit on pipe", ps7Only, async () => {
  const tokens = Array.from({ length: 9000 }, (_, i) => `token-${i}-${"x".repeat(12)}`);
  const body = tokens.join("\n");
  const command = "$data = @'\n" + body + "\n'@\nWrite-Output ('DATA_LEN=' + $data.Length); Write-Output 'HUGE_OK'";
  assert.ok(command.length > 150_000);
  const encodedLength = shellArguments(pwshPath, command, process.platform, join("C:\\exec", "command.ps1")).at(-1)!.length;
  assert.ok(encodedLength < 20_000, "encoded bootstrap stays tiny regardless of user script size: " + encodedLength);

  const registry = makePsRegistry(tempCwd("pas-ps7-big-"), "ps7-big", { defaultWindows: process.platform === "win32" });
  try {
    const r = await runOne(registry, command);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(r.stdout.includes("HUGE_OK"));
    assert.ok(r.stdout.includes("DATA_LEN=" + body.length), r.stdout.slice(0, 200));
  } finally {
    await registry.shutdown("quit");
  }
});

test("PowerShell 7 runs in cwd paths with spaces, CJK and apostrophes and reports errors in non-ASCII exec paths", ps7Only, async () => {
  const base = tempCwd("pas-ps7-dir2-");
  const sub = join(base, "中文 目录 O'Brien");
  mkdirSync(sub, { recursive: true });
  const registry = makePsRegistry(base, "ps7-dir2", { defaultWindows: process.platform === "win32" });
  try {
    const ok = await runOne(registry, "Write-Output 'DIR_RUN_OK'", { cwd: sub });
    assert.equal(ok.exitCode, 0, ok.stderr);
    assert.ok(ok.stdout.includes("DIR_RUN_OK"));

    const err = await runOne(registry, "throw '路径错误测试'", { cwd: sub });
    assert.equal(err.exitCode, 1);
    assert.ok(err.stderr.includes("路径错误测试"));

    const parse = await runOne(registry, "if ($true) {", { cwd: sub });
    assert.equal(parse.exitCode, 1);
    assert.ok(parse.stderr.includes("command.ps1:1"), "parse error reports command.ps1 path even with apostrophe dir: " + parse.stderr);
  } finally {
    await registry.shutdown("quit");
  }
});

test("on Windows PowerShell 7 PTY supports Read-Host, exit codes, parse errors and large scripts", { skip: process.platform !== "win32" || !hasPwsh7 ? "requires Windows ConPTY and pwsh" : false, timeout: 120_000 }, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-pty-"), "ps7-pty", { defaultWindows: true });
  try {
    const handle = await registry.start({
      command: "$name = Read-Host 'Who'; Write-Output ('HI_' + $name); exit 5",
      binding: "pty",
      scope: "session",
    });
    const ready = await registry.awaitHandles({ ids: handle.id, waitMs: 20_000, until: { kind: "output", pattern: "Who", stream: "combined" } });
    assert.equal(ready.matched !== undefined, true, "Read-Host prompt appeared");
    await registry.send({ id: handle.id, text: "Ada" });
    await registry.send({ id: handle.id, keys: ["Enter"] });
    const exited = await registry.awaitHandles({ ids: handle.id, waitMs: 20_000 });
    assert.equal(exited.outcomes[0]?.exitCode, 5);
    const screen = await registry.read({ id: handle.id, stream: "ptyView" });
    assert.ok(screen.text.includes("HI_Ada"), screen.text);

    const fail = await runOne(registry, "node -e \"process.exit(7)\"", { binding: "pty" });
    assert.equal(fail.exitCode, 7);

    const parse = await runOne(registry, "if ($true) { Write-Output '错'", { binding: "pty" });
    assert.equal(parse.exitCode, 1);
    assert.match(parse.stderr, /command\.ps1:1:/);
    assert.ok(parse.stderr.includes("错"));

    const bigCommand = "$s = @'\n" + Array.from({ length: 1500 }, (_, i) => "row" + i + "-" + "z".repeat(15)).join("\n") + "\n'@\nWrite-Output ('PTY_BIG=' + $s.Length)";
    assert.ok(bigCommand.length > 25_000);
    const big = await runOne(registry, bigCommand, { binding: "pty" });
    assert.equal(big.exitCode, 0, big.stderr);
    assert.ok(big.stdout.includes("PTY_BIG="));
  } finally {
    await registry.shutdown("quit");
  }
});

test("on Windows Git Bash is an explicit opt-in via git-bash, bash and full path without WSL", windowsPwsh7, async () => {
  for (const override of ["git-bash", "bash"]) {
    const policy = resolveShell(shellEnv({ PI_ASYNC_SHELL: override }), "win32");
    assert.equal(policy.dialect, "posix");
    assert.equal(policy.posix, true);
    assert.match(policy.shell, /bash\.exe$/i);
    assert.equal(isWslBashPath(policy.shell), false);
  }
  const registry = new ShellRegistry({ cwd: tempCwd("pas-optin-bash-"), sessionId: "optin-bash", env: shellEnv({ PI_ASYNC_SHELL: "git-bash" }) });
  try {
    const handle = await registry.start({ command: "printf 'opt-in-bash-ok\\n' && [[ -n \"$BASH_VERSION\" ]] && echo version-ok" });
    const res = await registry.awaitHandles({ ids: handle.id, waitMs: 20_000 });
    assert.equal(res.outcomes[0]?.exitCode, 0, res.outcomes[0]?.error);
    const out = await registry.read({ id: handle.id });
    assert.ok(out.text.includes("opt-in-bash-ok") && out.text.includes("version-ok"), out.text);
  } finally {
    await registry.shutdown("quit");
  }
});

test("the persistent CIM helper process runs pwsh.exe rather than Windows PowerShell 5.x", windowsPwsh7, async () => {
  const helper = createCimHelperExec(CIM_ROWS_STATEMENT);
  try {
    const own = await helper("pwsh.exe", []);
    assert.ok(own.includes("\"ProcessId\""));
    const pid = helper.helperPid();
    assert.ok(pid);
    const nameOut = spawnSync(pwshPath, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "(Get-CimInstance Win32_Process -Filter \"ProcessId = " + pid + "\").Name",
    ], { encoding: "utf8", timeout: 15_000 });
    assert.equal(nameOut.status, 0, nameOut.stderr);
    assert.equal(nameOut.stdout.trim().toLowerCase(), "pwsh.exe");
  } finally {
    helper.close();
  }
});

test("PowerShell 7 workspace executions persist command.ps1 and cancel cleanly after promotion", windowsPwsh7, async () => {
  const cwd = tempCwd("pas-ps7-ws-");
  const owner = makePsRegistry(cwd, "ps7-ws-owner", { defaultWindows: true });
  try {
    assert.equal((await owner.adoptWorkspace()).adopted.length, 0);
    const command = "Write-Output 'WS_STARTED'; Start-Sleep -Seconds 60";
    owner.setWorkspaceOwner(true);
    const handle = await owner.start({ command, scope: "session" });
    await owner.awaitHandles({ ids: handle.id, waitMs: 20_000, until: { kind: "output", pattern: "WS_STARTED" } });
    await owner.promote({ id: handle.id, to: "workspace" });
    const saved = readFileSync(join(handle.log.dir, "command.ps1"), "utf8");
    assert.equal(saved, command, "command.ps1 stores the exact user command verbatim");
    const [cancelled] = await owner.cancel({ ids: handle.id, ladder: "force" });
    assert.equal(cancelled?.verifiedGone, true);
  } finally {
    await owner.shutdown("quit");
  }
});

test("README quickstart simulation works unchanged on PowerShell 7", ps7Only, async () => {
  const registry = makePsRegistry(tempCwd("pas-ps7-quickstart-"), "ps7-quickstart", { defaultWindows: process.platform === "win32" });
  try {
    const command = "node -e 'for(let i=1;i<=1000;i++) console.log(\"test\",i,i===742?\"FAIL\":\"PASS\"); setTimeout(()=>process.exitCode=1,2000)'";
    const handle = await registry.start({ command });
    const res = await registry.awaitHandles({ ids: handle.id, waitMs: 20_000 });
    assert.equal(res.outcomes[0]?.exitCode, 1, "README quickstart fails on purpose with exit 1");
    const grep = await registry.read({ id: handle.id, mode: "grep", pattern: "FAIL", context: 0 });
    assert.match(grep.text.trim(), /test 742 FAIL/);
  } finally {
    await registry.shutdown("quit");
  }
});

test("consumer skill PowerShell snippets parse cleanly with PowerShell 7 parser", ps7Only, () => {
  const skillUrl = new URL("../skills/async-shell/SKILL.md", import.meta.url);
  const skill = readFileSync(skillUrl, "utf8");
  const blocks = [...skill.matchAll(/```powershell\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1, "expected PowerShell snippets in SKILL.md");
  const payload = Buffer.from(JSON.stringify(blocks), "utf8").toString("base64");
  const script = [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + payload + "')) | ConvertFrom-Json",
    "$out = foreach ($s in $json) { $t = $null; $e = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput([string]$s, [ref]$t, [ref]$e); @{ count = @($e).Count; messages = @($e | ForEach-Object { $_.Message }) } }",
    "ConvertTo-Json -InputObject @($out) -Compress",
  ].join("\n");
  const enc = Buffer.from(script, "utf16le").toString("base64");
  const r = spawnSync(pwshPath, ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", enc], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout.trim()) as Array<{ count: number; messages: string[] }> | { count: number; messages: string[] };
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const counts = items.map((it) => Number(it.count));
  assert.deepEqual(counts, blocks.map(() => 0), "every PowerShell snippet in SKILL.md must be syntax-error free: " + JSON.stringify(items));
});

test("makeRegistry merges partial env overrides without dropping process.env or PI_ASYNC_SHELL", () => {
  const registry = makeRegistry(tempCwd("pas-helper-env-"), {
    sessionId: "helper-env-check",
    env: { PAS_HELPER_SENTINEL: "present", COLUMNS: "200" },
  });
  try {
    assert.equal(registry.sessionId, "helper-env-check");
    assert.equal(registry.env.PAS_HELPER_SENTINEL, "present");
    assert.equal(registry.env.COLUMNS, "200");
    assert.ok(registry.env.PI_ASYNC_SHELL && registry.env.PI_ASYNC_SHELL.length > 0);
    assert.ok(Object.entries(registry.env).some(([key, value]) => key.toLowerCase() === "path" && value === process.env.PATH));
  } finally {
    void registry.shutdown("quit");
  }
});

