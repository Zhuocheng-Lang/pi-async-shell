// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from "node:child_process";
import { accessSync } from "node:fs";
import { win32 } from "node:path";

export type ShellDialect = "posix" | "powershell" | "cmd";

export interface ShellPolicy {
  shell: string;

  source: "PI_ASYNC_SHELL" | "fallback";

  posix: boolean;
  dialect: ShellDialect;
}

const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const PIPEFAIL_SHELLS = new Set(["bash", "zsh", "ksh"]);

export const SHELL_COMMAND_ENV = "PI_ASYNC_SHELL_COMMAND";
export const WINDOWS_ENV_COMMAND_RUNNER =
  ': "${' + SHELL_COMMAND_ENV + '?pi-async-shell: missing command in ' + SHELL_COMMAND_ENV + '}"; eval -- "unset ' +
  SHELL_COMMAND_ENV + '; $' + SHELL_COMMAND_ENV + '"';

export function isWslBashPath(path: string): boolean {
  const segments = win32.normalize(path).toLowerCase().split("\\");
  const name = segments.at(-1);
  if (name !== "bash.exe" && name !== "bash") return false;
  if (segments.includes("windowsapps")) return true;
  const dir = segments.at(-2);
  return dir === "system32" || dir === "sysnative";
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
  const policy = (shell: string, source: ShellPolicy["source"]): ShellPolicy => ({
    shell, source, dialect: shellDialect(shell), posix: POSIX_SHELLS.has(shellName(shell)),
  });
  if (explicit) return policy(explicit, "PI_ASYNC_SHELL");
  if (platform !== "win32") return policy(available("/bin/bash") ? "/bin/bash" : "/bin/sh", "fallback");

  const get = (name: string): string | undefined => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1];
  const pathDirs = (get("path") ?? "").split(";").map((part) => part.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const programFiles = get("programfiles") || "C:\\Program Files";
  const programFilesX86 = get("programfiles(x86)");
  const system = get("systemroot") || "C:\\Windows";
  const gitBash = findGitBash
    ? findGitBash()
    : findGitBashFromPath(pathDirs, available);
  const bashCandidates = [
    win32.join(programFiles, "Git", "bin", "bash.exe"),
    ...(programFilesX86 ? [win32.join(programFilesX86, "Git", "bin", "bash.exe")] : []),
    ...(gitBash && !isWslBashPath(gitBash) ? [gitBash] : []),
    ...pathDirs.map((dir) => win32.join(dir, "bash.exe")).filter((path) => !isWslBashPath(path)),
  ];
  const candidates = [
    ...bashCandidates,
    ...pathDirs.map((dir) => win32.join(dir, "pwsh.exe")),
    ...pathDirs.map((dir) => win32.join(dir, "powershell.exe")),
    win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ...pathDirs.map((dir) => win32.join(dir, "cmd.exe")),
    win32.join(system, "System32", "cmd.exe"),
  ];
  return policy(candidates.find(available) ?? "cmd.exe", "fallback");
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

export function shellArguments(shell: string, command: string, platform: NodeJS.Platform = process.platform): string[] {
  switch (shellDialect(shell)) {
    case "powershell": {
      const script = `$LASTEXITCODE = 0\n${command}\nexit $LASTEXITCODE`;
      return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
    }
    case "cmd": return ["/d", "/s", "/c", `"${command}"`];
    default: return usesShellEnvCommand(shell, platform) ? ["-c", WINDOWS_ENV_COMMAND_RUNNER] : ["-c", command];
  }
}

export function shellPtyArguments(shell: string, command: string, platform: NodeJS.Platform = process.platform): string[] | string {
  const args = shellArguments(shell, command, platform);
  if (platform === "win32" && shellDialect(shell) === "cmd") return `/d /s /c ${args.at(-1)}`;
  return args;
}

export function supportsPipefail(shell: string): boolean {
  return PIPEFAIL_SHELLS.has(shellName(shell));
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
    if (char === "#" && (index === 0 || /\s/.test(command[index - 1]))) {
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
  if (policy.dialect !== "posix") return { command, exitSource: "last-command" };
  if (!hasPipeline(command)) return { command };
  if (supportsPipefail(policy.shell)) return { command: `set -o pipefail; ${command}`, exitSource: "pipefail" };
  return { command, exitSource: "last-command" };
}

export function describeShellPolicy(policy: ShellPolicy): string {
  const origin = policy.source === "PI_ASYNC_SHELL" ? "explicit PI_ASYNC_SHELL override" : "fixed default that ignores ambient $SHELL";
  const flag = policy.dialect === "cmd" ? "/d /s /c" : policy.dialect === "powershell" ? "-EncodedCommand" : "-c";
  return `Commands run with \`${policy.shell} ${flag} <command>\` (${origin}).`;
}
