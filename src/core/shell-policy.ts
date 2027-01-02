// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { accessSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { ensureUnpackagedPowerShell7 } from "./platform/win32-pwsh-runtime.ts";

export type ShellDialect = "posix" | "powershell" | "cmd";

export interface ShellPolicy {
  shell: string;

  source: "PI_ASYNC_SHELL" | "fallback";

  posix: boolean;
  dialect: ShellDialect;
  jobObjectsDisabled?: boolean;
}

export class UnsupportedShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedShellError";
  }
}

const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const PIPEFAIL_SHELLS = new Set(["bash", "zsh", "ksh"]);

export const SHELL_COMMAND_ENV = "PI_ASYNC_SHELL_COMMAND";
export const WINDOWS_ENV_COMMAND_RUNNER =
  ': "${' + SHELL_COMMAND_ENV + '?pi-async-shell: missing command in ' + SHELL_COMMAND_ENV + '}"; eval -- "unset ' +
  SHELL_COMMAND_ENV + '; $' + SHELL_COMMAND_ENV + '"';

export const POWERSHELL_COMMAND_FILE = "command.ps1";

const POWERSHELL_EPILOGUE_B64 = Buffer.from([
  "$__pasOk = $?",
  "$__pasCode = Get-Variable -Name LASTEXITCODE -ValueOnly -ErrorAction Ignore",
  "if ($__pasOk) { $Host.SetShouldExit(0) }",
  "elseif ($null -ne $__pasCode -and $__pasCode -ne 0 -and ($Error.Count -eq 0 -or $Error[0].FullyQualifiedErrorId -like 'NativeCommand*' -or $Error[0].FullyQualifiedErrorId -eq 'ProgramExitedWithNonZeroCode' -or $Error[0].Exception -is [System.Management.Automation.NativeCommandExitException])) { $Host.SetShouldExit([int]$__pasCode) }",
  "else { $Host.SetShouldExit(1) }",
].join("\n"), "utf8").toString("base64");

function buildPowerShellBootstrap(scriptPath: string): string {
  const literalPath = "'" + scriptPath.replaceAll("'", "''") + "'";
  return [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ProgressPreference = 'SilentlyContinue'",
    "if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "if (Get-Variable PSNativeCommandArgumentPassing -ErrorAction SilentlyContinue) { $PSNativeCommandArgumentPassing = 'Standard' }",
    "$__pasPath = " + literalPath,
    "$__pasText = [System.IO.File]::ReadAllText($__pasPath, [System.Text.UTF8Encoding]::new($false))",
    "$__pasTokens = $null",
    "$__pasParseErrors = $null",
    "$null = [System.Management.Automation.Language.Parser]::ParseInput($__pasText, [ref]$__pasTokens, [ref]$__pasParseErrors)",
    "if ($__pasParseErrors -and $__pasParseErrors.Count -gt 0) {",
    "  $__pasLines = $__pasText -split '\r?\n'",
    "  foreach ($__pasErr in $__pasParseErrors) {",
    "    $__pasLn = $__pasErr.Extent.StartLineNumber",
    "    $__pasCol = $__pasErr.Extent.StartColumnNumber",
    "    $__pasSrc = if ($__pasLn -ge 1 -and $__pasLn -le $__pasLines.Count) { $__pasLines[$__pasLn - 1] } else { '' }",
    "    [Console]::Error.WriteLine(('ParserError: {0}:{1}:{2}' -f $__pasPath, $__pasLn, $__pasCol))",
    "    [Console]::Error.WriteLine('  ' + $__pasSrc)",
    "    [Console]::Error.WriteLine(('  ' + (' ' * [Math]::Max(0, $__pasCol - 1)) + '^ ' + $__pasErr.Message))",
    "  }",
    "  $Host.SetShouldExit(1)",
    "} else {",
    "  $__pasEp = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + POWERSHELL_EPILOGUE_B64 + "'))",
    "  Invoke-Expression ($__pasText + [Environment]::NewLine + $__pasEp)",
    "}",
  ].join("\n");
}

export function powerShellEncodedCommand(scriptPath: string): string {
  return Buffer.from(buildPowerShellBootstrap(scriptPath), "utf16le").toString("base64");
}

export function isWslBashPath(path: string): boolean {
  const segments = win32.normalize(path).toLowerCase().split("\\");
  const name = segments.at(-1);
  if (name !== "bash.exe" && name !== "bash") return false;
  if (segments.includes("windowsapps")) return true;
  const dir = segments.at(-2);
  return dir === "system32" || dir === "sysnative";
}

export function isWindowsPowerShell5(shell: string): boolean {
  return shellName(shell) === "powershell";
}

export function usesShellEnvCommand(shell: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && shellName(shell) === "bash" && !isWslBashPath(shell);
}

export function shellCommandEnvironment(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> | undefined {
  return usesShellEnvCommand(shell, platform) ? { [SHELL_COMMAND_ENV]: command } : undefined;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function pathDirsFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const separator = platform === "win32" ? ";" : ":";
  return (envValue(env, "path") ?? "")
    .split(separator)
    .map((part) => part.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
}

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function resolvePowerShell7(
  env: NodeJS.ProcessEnv = process.env,
  probe: (path: string) => void = accessSync,
  platform: NodeJS.Platform = process.platform,
): string {
  const found = findPowerShell7(env, probe, platform) ?? (platform === "win32" ? "pwsh.exe" : "pwsh");
  if (platform === "win32" && probe === accessSync) return ensureUnpackagedPowerShell7(found, { env, platform }).shell;
  return found;
}

function findPowerShell7(
  env: NodeJS.ProcessEnv,
  probe: (path: string) => void,
  platform: NodeJS.Platform,
): string | undefined {
  const available = (path: string): boolean => {
    try {
      probe(path);
      return true;
    } catch {
      return false;
    }
  };
  const pathDirs = pathDirsFor(env, platform);
  if (platform !== "win32") {
    const candidates = [
      ...pathDirs.map((dir) => joinFor(platform, dir, "pwsh")),
      "/opt/microsoft/powershell/7/pwsh",
    ];
    return candidates.find(available);
  }

  const programFiles = envValue(env, "programfiles") || "C:\\Program Files";
  const programFilesX86 = envValue(env, "programfiles(x86)");
  const localAppData = envValue(env, "localappdata");
  const userProfile = envValue(env, "userprofile");
  const explicitPwsh = env.PI_ASYNC_SHELL?.trim();
  const candidates = [
    ...(explicitPwsh && shellName(explicitPwsh) === "pwsh" && hasPathSeparator(explicitPwsh) ? [explicitPwsh] : []),
    ...pathDirs.map((dir) => win32.join(dir, "pwsh.exe")),
    win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
    ...(localAppData ? [win32.join(localAppData, "Programs", "PowerShell", "7", "pwsh.exe")] : []),
    ...(programFilesX86 ? [win32.join(programFilesX86, "PowerShell", "7", "pwsh.exe")] : []),
    win32.join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
    ...(localAppData ? [win32.join(localAppData, "Microsoft", "WinGet", "Links", "pwsh.exe")] : []),
    win32.join(programFiles, "WinGet", "Links", "pwsh.exe"),
    ...(userProfile ? [win32.join(userProfile, "scoop", "shims", "pwsh.exe")] : []),
  ];
  const seen = new Set<string>();
  return candidates.find((candidate) => {
    const key = candidate.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return available(candidate);
  });
}

export function resolveGitBash(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return undefined;
  const available = (path: string): boolean => {
    try {
      accessSync(path);
      return true;
    } catch {
      return false;
    }
  };
  return findGitBashSelection(env, available, platform, undefined);
}

function findGitBashSelection(
  env: NodeJS.ProcessEnv,
  available: (path: string) => boolean,
  platform: NodeJS.Platform,
  findGitBash: (() => string | undefined) | undefined,
): string | undefined {
  const pathDirs = pathDirsFor(env, platform);
  const programFiles = envValue(env, "programfiles") || "C:\\Program Files";
  const programFilesX86 = envValue(env, "programfiles(x86)");
  const gitBash = findGitBash
    ? findGitBash()
    : findGitBashFromPath(pathDirs, available);
  const bashCandidates = [
    win32.join(programFiles, "Git", "bin", "bash.exe"),
    ...(programFilesX86 ? [win32.join(programFilesX86, "Git", "bin", "bash.exe")] : []),
    ...(gitBash && !isWslBashPath(gitBash) ? [gitBash] : []),
    ...pathDirs.map((dir) => win32.join(dir, "bash.exe")).filter((path) => !isWslBashPath(path)),
  ];
  return bashCandidates.find(available);
}

export function resolveShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: (path: string) => void = accessSync,
  findGitBash?: () => string | undefined,
): ShellPolicy {
  const explicit = env.PI_ASYNC_SHELL?.trim();
  const available = (path: string): boolean => {
    try {
      probe(path);
      return true;
    } catch {
      return false;
    }
  };
  const policy = (shell: string, source: ShellPolicy["source"]): ShellPolicy => {
    const base: ShellPolicy = {
      shell, source, dialect: shellDialect(shell), posix: POSIX_SHELLS.has(shellName(shell)),
    };
    if (base.dialect === "powershell" && platform === "win32" && probe === accessSync) {
      const prepared = ensureUnpackagedPowerShell7(shell, { env, platform });
      if (prepared.shell !== shell) base.shell = prepared.shell;
      if (prepared.jobObjectsDisabled) base.jobObjectsDisabled = true;
    }
    return base;
  };
  if (explicit) {
    if (isWindowsPowerShell5(explicit)) {
      throw new UnsupportedShellError(
        "Windows PowerShell 5.x (powershell.exe) is not supported. " +
          "Use PowerShell 7 (PI_ASYNC_SHELL=pwsh or leave PI_ASYNC_SHELL unset on Windows), " +
          "opt into Git Bash (PI_ASYNC_SHELL=git-bash), or pass an explicit shell executable path.",
      );
    }
    if (platform === "win32" && !hasPathSeparator(explicit)) {
      const bare = explicit.toLowerCase().replace(/\.exe$/, "");
      if (bare === "pwsh") {
        return policy(findPowerShell7(env, probe, platform) ?? "pwsh.exe", "PI_ASYNC_SHELL");
      }
      if (bare === "git-bash" || bare === "gitbash" || bare === "bash") {
        const bash = findGitBashSelection(env, available, platform, findGitBash);
        if (!bash) {
          throw new UnsupportedShellError(
            "Git Bash was not found on Windows (WSL bash.exe is never used for the Git Bash override). " +
              "Install Git for Windows, pass a full bash.exe path, or unset PI_ASYNC_SHELL to use PowerShell 7.",
          );
        }
        return policy(bash, "PI_ASYNC_SHELL");
      }
      if (bare === "cmd") {
        const systemCmd = win32.join(envValue(env, "systemroot") || "C:\\Windows", "System32", "cmd.exe");
        const pathCmd = pathDirsFor(env, platform).map((dir) => win32.join(dir, "cmd.exe")).find(available);
        return policy(available(systemCmd) ? systemCmd : pathCmd ?? "cmd.exe", "PI_ASYNC_SHELL");
      }
    }
    return policy(explicit, "PI_ASYNC_SHELL");
  }
  if (platform !== "win32") return policy(available("/bin/bash") ? "/bin/bash" : "/bin/sh", "fallback");

  const pwsh = findPowerShell7(env, probe, platform);
  if (pwsh) return policy(pwsh, "fallback");
  const systemCmd = win32.join(envValue(env, "systemroot") || "C:\\Windows", "System32", "cmd.exe");
  return policy(available(systemCmd) ? systemCmd : "cmd.exe", "fallback");
}

function hasPathSeparator(value: string): boolean {
  return value.includes("\\") || value.includes("/");
}

function findGitBashFromPath(pathDirs: readonly string[], available: (path: string) => boolean): string | undefined {
  const git = pathDirs.map((dir) => win32.join(dir, "git.exe")).find(available);
  if (!git) return undefined;
  try {
    const output = execFileSync(git, ["var", "GIT_SHELL_PATH"], {
      encoding: "utf8", timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024,
    }).trim();
    const normalized = win32.normalize(output);
    const suffix = win32.join("usr", "bin", "sh.exe").toLowerCase();
    if (!normalized.toLowerCase().endsWith("\\" + suffix)) return undefined;
    const bash = win32.join(normalized.slice(0, -(suffix.length + 1)), "bin", "bash.exe");
    return available(bash) ? bash : undefined;
  } catch {
    return undefined;
  }
}

function shellName(shell: string): string {
  return win32.basename(shell).toLowerCase().replace(/\.exe$/, "");
}

export function shellDialect(shell: string): ShellDialect {
  const name = shellName(shell);
  if (name === "pwsh" || name === "powershell") return "powershell";
  if (name === "cmd") return "cmd";
  return "posix";
}

export function shellArguments(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  scriptPath?: string,
): string[] {
  switch (shellDialect(shell)) {
    case "powershell": {
      if (!scriptPath) throw new Error("PowerShell shellArguments requires scriptPath for script execution");
      return ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-EncodedCommand", powerShellEncodedCommand(scriptPath)];
    }
    case "cmd": return ["/d", "/s", "/c", '"' + command + '"'];
    default: return usesShellEnvCommand(shell, platform) ? ["-c", WINDOWS_ENV_COMMAND_RUNNER] : ["-c", command];
  }
}

export function shellPtyArguments(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  scriptPath?: string,
): string[] | string {
  if (shellDialect(shell) === "powershell") {
    if (!scriptPath) throw new Error("PowerShell shellPtyArguments requires scriptPath for script execution");
    return ["-NoLogo", "-NoProfile", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-EncodedCommand", powerShellEncodedCommand(scriptPath)];
  }
  const args = shellArguments(shell, command, platform, scriptPath);
  if (platform === "win32" && shellDialect(shell) === "cmd") return `/d /s /c ${args.at(-1)}`;
  return args;
}

export function writePowerShellLaunchFiles(dir: string, command: string): string {
  const scriptPath = join(dir, POWERSHELL_COMMAND_FILE);
  writeFileSync(scriptPath, command, { encoding: "utf8", mode: 0o600 });
  return scriptPath;
}

export function supportsPipefail(shell: string): boolean {
  return PIPEFAIL_SHELLS.has(shellName(shell));
}

function hasPowerShellPipeline(command: string): boolean {
  const length = command.length;
  for (let index = 0; index < length; index += 1) {
    const ch = command[index]!;
    const next = command[index + 1];
    const prev = index > 0 ? command[index - 1] : undefined;

    if (ch === "<" && next === "#") {
      const end = command.indexOf("#>", index + 2);
      if (end < 0) return false;
      index = end + 1;
      continue;
    }
    if (ch === "#") {
      const nl = command.indexOf("\n", index);
      if (nl < 0) return false;
      index = nl;
      continue;
    }
    if ((ch === "@" && (next === "'" || next === '"')) && (prev === undefined || /[\s=(,]/.test(prev))) {
      const quote = next;
      const afterOpen = command[index + 2] === "\r" ? "\n" : command[index + 2] === "\n" ? "" : "invalid";
      if (afterOpen !== "invalid") {
        const start = index + (afterOpen === "" ? 3 : 4);
        const closer = quote === "'" ? "\n'@" : '\n"@';
        const closeIdx = command.indexOf(closer, start);
        if (closeIdx < 0) return false;
        index = closeIdx + 2;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      index += 1;
      while (index < length) {
        const inner = command[index]!;
        if (ch === '"' && inner === "`") {
          index += 2;
          continue;
        }
        if (inner === ch) {
          if (ch === "'" && command[index + 1] === "'") {
            index += 2;
            continue;
          }
          break;
        }
        index += 1;
      }
      continue;
    }
    if (ch === "`") {
      index += 1;
      continue;
    }
    if (ch === "|" && next !== "|" && prev !== "|") return true;
  }
  return false;
}

function hasPipeline(command: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(command[index - 1]!))) {
      const newline = command.indexOf("\n", index);
      if (newline < 0) return false;
      index = newline;
      continue;
    }
    if (char === "|" && command[index + 1] !== "|" && command[index - 1] !== "|") return true;
  }
  return false;
}

export function applyPipelineStatus(
  policy: ShellPolicy,
  command: string,
): { command: string; exitSource?: "pipefail" | "last-command" } {
  if (policy.dialect === "powershell") {
    return hasPowerShellPipeline(command) ? { command, exitSource: "pipefail" } : { command };
  }
  if (policy.dialect !== "posix") return { command, exitSource: "last-command" };
  if (!hasPipeline(command)) return { command };
  if (supportsPipefail(policy.shell)) return { command: `set -o pipefail; ${command}`, exitSource: "pipefail" };
  return { command, exitSource: "last-command" };
}

export function describeShellPolicy(policy: ShellPolicy): string {
  const origin = policy.source === "PI_ASYNC_SHELL" ? "explicit PI_ASYNC_SHELL override" : "fixed default that ignores ambient $SHELL";
  if (policy.dialect === "powershell") {
    return `Commands run with \`${policy.shell} -EncodedCommand\` in PowerShell 7 syntax (${origin}; for example $env:NAME, not bash syntax).`;
  }
  const flag = policy.dialect === "cmd" ? "/d /s /c" : "-c";
  return `Commands run with \`${policy.shell} ${flag} <command>\` (${origin}).`;
}
