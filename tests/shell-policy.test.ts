// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  POWERSHELL_COMMAND_FILE,
  SHELL_COMMAND_ENV,
  UnsupportedShellError,
  WINDOWS_ENV_COMMAND_RUNNER,
  applyPipelineStatus,
  isWindowsPowerShell5,
  isWslBashPath,
  powerShellEncodedCommand,
  resolveGitBash,
  resolvePowerShell7,
  resolveShell,
  shellArguments,
  shellCommandEnvironment,
  shellDialect,
  shellPtyArguments,
  supportsPipefail,
  usesShellEnvCommand,
  writePowerShellLaunchFiles,
} from "../src/core/shell-policy.ts";

test("pipefail is applied only to real pipelines on supporting shells", () => {
  assert.equal(supportsPipefail("/bin/bash"), true);
  assert.equal(supportsPipefail("/bin/zsh"), true);
  assert.equal(supportsPipefail("/bin/ksh"), true);
  assert.equal(supportsPipefail("/bin/sh"), false);
  assert.equal(supportsPipefail("/bin/dash"), false);
  assert.equal(supportsPipefail("/bin/ash"), false);
  const bash = resolveShell({ PI_ASYNC_SHELL: "/bin/bash" });
  const sh = resolveShell({ PI_ASYNC_SHELL: "/bin/sh" });

  assert.deepEqual(applyPipelineStatus(bash, "echo plain"), { command: "echo plain" });
  assert.deepEqual(applyPipelineStatus(bash, "echo 'a | b'"), { command: "echo 'a | b'" });
  assert.deepEqual(applyPipelineStatus(bash, 'echo "a | b"'), { command: 'echo "a | b"' });
  assert.deepEqual(applyPipelineStatus(bash, "echo a \\| b"), { command: "echo a \\| b" });
  assert.deepEqual(applyPipelineStatus(bash, "true || false"), { command: "true || false" });
  assert.deepEqual(applyPipelineStatus(bash, "# a | comment\necho done"), {
    command: "# a | comment\necho done",
  });
  assert.deepEqual(applyPipelineStatus(bash, "false | tail -2"), {
    command: "set -o pipefail; false | tail -2",
    exitSource: "pipefail",
  });
  assert.deepEqual(applyPipelineStatus(bash, "grep -r x . | wc -l"), {
    command: "set -o pipefail; grep -r x . | wc -l",
    exitSource: "pipefail",
  });
  assert.deepEqual(applyPipelineStatus(sh, "false | tail -2"), {
    command: "false | tail -2",
    exitSource: "last-command",
  });
});

test("Windows default selects PowerShell 7 before Git Bash and never Windows PowerShell 5.x", () => {
  const env = {
    ProgramFiles: "C:\\Program Files",
    SystemRoot: "C:\\Windows",
    Path: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd;D:\\Tools",
  };
  const pwsh = "D:\\Tools\\pwsh.exe";
  const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
  const ps5 = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const cmd = "C:\\Windows\\System32\\cmd.exe";
  const probe = (paths: string[]) => (path: string) => {
    if (!paths.includes(path)) throw new Error("missing " + path);
  };

  assert.deepEqual(resolveShell(env, "win32", probe([pwsh, gitBash, ps5]), () => gitBash), {
    shell: pwsh, source: "fallback", dialect: "powershell", posix: false,
  });
  assert.equal(resolveShell(env, "win32", probe([gitBash, ps5, cmd]), () => gitBash).shell, cmd);
  assert.equal(resolveShell(env, "win32", probe([ps5, cmd]), () => gitBash).shell, cmd);
  assert.equal(resolveShell(env, "win32", probe([gitBash, ps5]), () => gitBash).dialect, "cmd");
  assert.equal(resolveShell(env, "win32", probe([]), () => gitBash).shell, "cmd.exe");

  const knownOnly = resolveShell({ ProgramFiles: "C:\\Program Files" }, "win32", probe(["C:\\Program Files\\PowerShell\\7\\pwsh.exe"]));
  assert.equal(knownOnly.shell, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.equal(knownOnly.dialect, "powershell");
});

test("explicit PI_ASYNC_SHELL supports pwsh and Git Bash opt-in aliases and rejects Windows PowerShell 5.x", () => {
  const env = {
    ProgramFiles: "D:\\Programs",
    SystemRoot: "C:\\Windows",
    Path: '"C:\\Windows Apps";C:\\Git\\bin;D:\\Tools',
  };
  const pwsh = "D:\\Tools\\pwsh.exe";
  const gitBash = "D:\\Programs\\Git\\bin\\bash.exe";
  const paths = [pwsh, gitBash, "C:\\Windows\\System32\\cmd.exe"];
  const probe = (path: string) => {
    if (!paths.includes(path)) throw new Error("missing " + path);
  };
  const resolve = (value: string) => resolveShell({ ...env, PI_ASYNC_SHELL: value }, "win32", probe, () => undefined);

  assert.equal(resolve("pwsh").shell, pwsh);
  assert.equal(resolve("PWSH.EXE").dialect, "powershell");
  assert.equal(resolve("git-bash").shell, gitBash);
  assert.equal(resolve("bash").shell, gitBash);
  assert.equal(resolve("cmd").shell, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(resolve("custom.exe").shell, "custom.exe");
  assert.equal(resolveShell({ ...env, PI_ASYNC_SHELL: "custom.exe" }, "win32", assert.fail).shell, "custom.exe");

  assert.throws(() => resolve("powershell"), UnsupportedShellError);
  assert.throws(() => resolve("powershell.exe"), /Windows PowerShell 5\.x/);
  assert.throws(() => resolve("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"), UnsupportedShellError);
  assert.throws(() => resolveShell({ PI_ASYNC_SHELL: "powershell.exe" }), /PowerShell 7/);
  assert.equal(isWindowsPowerShell5("C:\\a\\powershell.exe"), true);
  assert.equal(isWindowsPowerShell5("pwsh.exe"), false);

  assert.throws(() => resolveShell({ PI_ASYNC_SHELL: "git-bash" }, "win32", () => { throw new Error("none"); }, () => undefined), /Git Bash was not found/);
});

test("PowerShell commands run from a UTF-8 script file with native exit, pipefail and clean plain text flags", () => {
  const powershell = resolveShell({ PI_ASYNC_SHELL: "C:\\Windows Apps\\PWSH.EXE" }, "win32");
  assert.equal(powershell.dialect, "powershell");
  assert.equal(powershell.posix, false);
  assert.deepEqual(applyPipelineStatus(powershell, 'Write-Output "hello" # comment'), { command: 'Write-Output "hello" # comment' });

  const scriptPath = "C:\\exec dir\\command.ps1";
  const pipeArgs = shellArguments(powershell.shell, "ignored", "win32", scriptPath);
  assert.deepEqual(pipeArgs.slice(0, 8), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-EncodedCommand",
  ]);
  assert.equal(pipeArgs.length, 9);
  assert.ok(!pipeArgs.some((arg) => arg.includes("Write-Output")));
  const decoded = Buffer.from(pipeArgs[8]!, "base64").toString("utf16le");
  assert.ok(decoded.includes(scriptPath));
  assert.ok(decoded.includes("[Console]::OutputEncoding"));
  assert.ok(decoded.includes("ParseInput"));
  assert.ok(decoded.includes("$Host.SetShouldExit"));
  assert.equal(decoded, Buffer.from(powerShellEncodedCommand(scriptPath), "base64").toString("utf16le"));

  const ptyArgs = shellPtyArguments(powershell.shell, "ignored", "win32", scriptPath);
  assert.ok(Array.isArray(ptyArgs));
  assert.ok(!ptyArgs!.includes("-NonInteractive"), "PTY keeps interactive prompts such as Read-Host enabled");

  assert.throws(() => shellArguments(powershell.shell, "Write-Output hi"), /requires scriptPath/);
  assert.deepEqual(shellArguments("cmd.exe", "echo hello"), ["/d", "/s", "/c", '"echo hello"']);
  assert.equal(shellPtyArguments("cmd.exe", "echo hello", "win32"), '/d /s /c "echo hello"');
  assert.deepEqual(shellPtyArguments("cmd.exe", "echo hello", "linux"), ["/d", "/s", "/c", '"echo hello"']);

  assert.deepEqual(applyPipelineStatus(powershell, "Get-ChildItem | Where-Object Length -gt 0"), {
    command: "Get-ChildItem | Where-Object Length -gt 0",
    exitSource: "pipefail",
  });
  for (const nonPipeline of [
    "Write-Output 'a | b'",
    'Write-Output "a | b"',
    "Write-Output a `| b",
    "Write-Output a || Write-Output b",
    "# comment with | pipe\nWrite-Output ok",
    "<# block | comment #> Write-Output ok",
    "$x = @'\na | b\n'@\nWrite-Output $x",
  ]) {
    assert.deepEqual(applyPipelineStatus(powershell, nonPipeline), { command: nonPipeline }, nonPipeline);
  }
  assert.equal(shellDialect("C:\\pwsh.exe"), "powershell");
});

test("writePowerShellLaunchFiles writes verbatim UTF-8 command text without BOM", () => {
  const dir = mkdtempSync(join(tmpdir(), "pas-script-file-"));
  try {
    const command = "using namespace System.Text\nparam([string]$X = '中文')\nWrite-Output $X\n# trailing comment without newline";
    const scriptPath = writePowerShellLaunchFiles(dir, command);
    assert.equal(scriptPath, join(dir, POWERSHELL_COMMAND_FILE));
    const raw = readFileSync(scriptPath);
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb, false, "script file has no UTF-8 BOM");
    assert.equal(raw.toString("utf8"), command);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows Git Bash lookup excludes WSL bash and resolves only on explicit opt-in", () => {
  const env = {
    ProgramFiles: "D:\\PF",
    "ProgramFiles(x86)": "D:\\PF86",
    SystemRoot: "C:\\Windows",
    Path: "C:\\Windows\\System32;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;D:\\Tools\\bin",
  };
  const pf = "D:\\PF\\Git\\bin\\bash.exe";
  const pf86 = "D:\\PF86\\Git\\bin\\bash.exe";
  const gitBash = "E:\\Git\\bin\\bash.exe";
  const pathBash = "D:\\Tools\\bin\\bash.exe";
  const resolveBash = (available: string[], git = gitBash) =>
    resolveShell({ ...env, PI_ASYNC_SHELL: "git-bash" }, "win32", (path) => {
      if (!available.includes(path)) throw new Error("not found");
    }, () => git).shell;

  assert.equal(resolveBash([gitBash, pathBash, pf86]), pf86);
  assert.equal(resolveBash([gitBash, pathBash]), gitBash);
  assert.equal(resolveBash([pathBash]), pathBash);
  assert.throws(() => resolveBash([]), /Git Bash was not found/);
  assert.equal(isWslBashPath("C:\\Windows\\System32\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Windows\\Sysnative\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Program Files\\Git\\bin\\bash.exe"), false);
  assert.equal(usesShellEnvCommand("C:\\Program Files\\Git\\bin\\bash.exe", "win32"), true);
  assert.equal(usesShellEnvCommand("C:\\Windows\\System32\\bash.exe", "win32"), false);
  assert.equal(usesShellEnvCommand("/bin/bash", "linux"), false);
});

test("resolvePowerShell7 never falls back to powershell.exe even when only 5.x exists", () => {
  const ps5 = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const pwsh = resolvePowerShell7({ SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32" }, (path) => {
    if (path !== ps5) throw new Error("missing " + path);
  }, "win32");
  assert.notEqual(pwsh, "powershell.exe");
  assert.notEqual(pwsh, ps5);
  assert.match(pwsh, /pwsh\.exe$/i);
});

test("Windows Git Bash env runner keeps command text out of argv and unsets it for children", () => {
  const token = "q'uote \"double\" $HOME " + String.fromCharCode(96) + "echo tick" + String.fromCharCode(96) + " $(printf sub) 中文";
  const literal = "line-" + "$" + "{0}:" + token;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const lines = Array.from({ length: 260 }, (_, i) => {
    const line = literal.replace("$" + "{0}", String(i).padStart(3, "0"));
    return "printf '%s\\n' " + quote(line);
  });
  const script = [
    "set -euo pipefail",
    'if [ -n "$' + "{" + SHELL_COMMAND_ENV + '+x}" ]; then echo LEAKED_ENV; exit 9; fi',
    "if [ 1 -lt 2 ]; then",
    "  printf 'begin\\n'",
    "fi",
    ...lines,
    "printf 'end\\n'",
  ].join("\n");
  assert.ok(script.length > 16_000);

  assert.deepEqual(shellArguments("/bin/bash", script, "linux"), ["-c", script]);
  assert.deepEqual(shellCommandEnvironment("/bin/bash", script, "linux"), undefined);
  const winArgs = shellArguments("C:\\Program Files\\Git\\bin\\bash.exe", script, "win32");
  assert.deepEqual(winArgs, ["-c", WINDOWS_ENV_COMMAND_RUNNER]);
  assert.ok(!winArgs.some((arg) => arg.includes(token)), "command text never enters bash argv");
  const ptyArgs = shellPtyArguments("C:\\Program Files\\Git\\bin\\bash.exe", script, "win32");
  assert.deepEqual(ptyArgs, winArgs);
  assert.deepEqual(
    shellCommandEnvironment("C:\\Program Files\\Git\\bin\\bash.exe", script, "win32"),
    { [SHELL_COMMAND_ENV]: script },
  );

  const bashBin = process.platform === "win32" ? (resolveGitBash() ?? resolveShell({ PI_ASYNC_SHELL: "git-bash" }, "win32").shell) : "/bin/bash";
  const run = spawnSync(bashBin, winArgs, {
    env: { ...process.env, ...shellCommandEnvironment(bashBin, script, "win32") },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const expectedLines = Array.from({ length: 260 }, (_, i) => literal.replace("$" + "{0}", String(i).padStart(3, "0")));
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["begin", ...expectedLines, "end"]);

  const cleanEnv = { ...process.env };
  delete cleanEnv[SHELL_COMMAND_ENV];
  const missing = spawnSync(bashBin, winArgs, {
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.notEqual(missing.status, 0);
});