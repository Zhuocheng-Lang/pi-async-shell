// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  applyPipelineStatus,
  isWslBashPath,
  resolveShell,
  SHELL_COMMAND_ENV,
  shellArguments,
  shellCommandEnvironment,
  shellPtyArguments,
  supportsPipefail,
  WINDOWS_ENV_COMMAND_RUNNER,
  usesShellEnvCommand,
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

test("Windows chooses the override, installed Git Bash, then PATH interpreters in dialect order", () => {
  const env = { ProgramFiles: "D:\\Programs", Path: '"C:\\Windows Apps";C:\\Git\\bin' };
  const candidates = ["D:\\Programs\\Git\\bin\\bash.exe", "C:\\Git\\bin\\bash.exe", "C:\\Windows Apps\\pwsh.exe", "C:\\Git\\bin\\powershell.exe", "C:\\Windows Apps\\cmd.exe"];
  const resolve = (available: string[]) => resolveShell(env, "win32", (path) => {
    if (!available.includes(path)) throw new Error("not found");
  }, () => undefined);
  for (let i = 0; i < candidates.length; i++) assert.equal(resolve(candidates.slice(i)).shell, candidates[i]);
  assert.equal(resolve([]).shell, "cmd.exe");
  assert.equal(resolveShell({ ...env, PI_ASYNC_SHELL: "custom.exe" }, "win32", assert.fail, () => undefined).shell, "custom.exe");
  assert.equal(applyPipelineStatus(resolve(candidates), "false | true").exitSource, "pipefail");
});

test("fallback interpreters use native arguments and last-command status", () => {
  const command = 'Write-Output "hello" # comment';
  const powershell = resolveShell({ PI_ASYNC_SHELL: "C:\\Windows Apps\\PWSH.EXE" }, "win32");
  assert.equal(powershell.dialect, "powershell");
  assert.deepEqual(applyPipelineStatus(powershell, command), { command, exitSource: "last-command" });
  const [profile, interactive, encoded, script] = shellArguments(powershell.shell, command);
  assert.deepEqual([profile, interactive, encoded], ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(Buffer.from(script, "base64").toString("utf16le"), '$LASTEXITCODE = 0\n' + command + '\nexit $LASTEXITCODE');
  assert.deepEqual(shellArguments("cmd.exe", "echo hello"), ["/d", "/s", "/c", '"echo hello"']);
  assert.equal(shellPtyArguments("cmd.exe", "echo hello", "win32"), '/d /s /c "echo hello"');
  assert.deepEqual(shellPtyArguments("cmd.exe", "echo hello", "linux"), ["/d", "/s", "/c", '"echo hello"']);
});

test("Windows shell lookup skips WSL bash and prefers ProgramFiles, git shell, then PATH bash", () => {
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
  const resolve = (available: string[], git = gitBash) => resolveShell(env, "win32", (path) => {
    if (!available.includes(path)) throw new Error("not found");
  }, () => git).shell;

  assert.equal(resolve([gitBash, pathBash, pf86]), pf86);
  assert.equal(resolve([gitBash, pathBash]), gitBash);
  assert.equal(resolve([pathBash]), pathBash);
  assert.equal(resolve([]), "cmd.exe");
  assert.equal(resolve(["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

  assert.equal(isWslBashPath("C:\\Windows\\System32\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Windows\\Sysnative\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe"), true);
  assert.equal(isWslBashPath("C:\\Program Files\\Git\\bin\\bash.exe"), false);
  assert.equal(usesShellEnvCommand("C:\\Program Files\\Git\\bin\\bash.exe", "win32"), true);
  assert.equal(usesShellEnvCommand("C:\\Windows\\System32\\bash.exe", "win32"), false);
  assert.equal(usesShellEnvCommand("/bin/bash", "linux"), false);
});

test("Windows Git Bash env runner keeps command text out of argv and unsets it for children", () => {
  const token = "q'uote \"double\" $HOME `echo tick` $(printf sub) 中文";
  const literal = "line-${0}:" + token;
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const lines = Array.from({ length: 260 }, (_, i) => {
    const line = literal.replace("${0}", String(i).padStart(3, "0"));
    return `printf '%s\\n' ${quote(line)}`;
  });
  const script = [
    "set -euo pipefail",
    'if [ -n "${' + SHELL_COMMAND_ENV + '+x}" ]; then echo LEAKED_ENV; exit 9; fi',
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

  const bashBin = process.platform === "win32" ? resolveShell().shell : "/bin/bash";
  const run = spawnSync(bashBin, winArgs, {
    env: { ...process.env, ...shellCommandEnvironment(bashBin, script, "win32") },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const expectedLines = Array.from({ length: 260 }, (_, i) => literal.replace("${0}", String(i).padStart(3, "0")));
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["begin", ...expectedLines, "end"]);

  const cleanEnv = { ...process.env };
  delete cleanEnv[SHELL_COMMAND_ENV];
  const missing = spawnSync(bashBin, winArgs, {
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.notEqual(missing.status, 0);
});
