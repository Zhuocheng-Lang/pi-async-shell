// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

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

export function resolveShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  probe: (path: string) => void = accessSync,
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
  const installedBash = win32.join(get("programfiles") || "C:\\Program Files", "Git", "bin", "bash.exe");
  const system = get("systemroot");
  const candidates = [
    installedBash,
    ...pathDirs.map((dir) => win32.join(dir, "bash.exe")),
    ...pathDirs.map((dir) => win32.join(dir, "pwsh.exe")),
    ...pathDirs.map((dir) => win32.join(dir, "powershell.exe")),
    ...(system ? [win32.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")] : []),
    ...pathDirs.map((dir) => win32.join(dir, "cmd.exe")),
  ];
  return policy(candidates.find(available) ?? "cmd.exe", "fallback");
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

export function shellArguments(shell: string, command: string): string[] {
  switch (shellDialect(shell)) {
    case "powershell": {
      const script = `$LASTEXITCODE = 0\n${command}\nexit $LASTEXITCODE`;
      return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
    }
    case "cmd": return ["/d", "/s", "/c", `"${command}"`];
    default: return ["-c", command];
  }
}

export function shellPtyArguments(shell: string, command: string, platform: NodeJS.Platform = process.platform): string[] | string {
  const args = shellArguments(shell, command);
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
