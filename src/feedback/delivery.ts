// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { feedbackIssueUrl } from "./card.ts";
import { FEEDBACK_LABEL, FEEDBACK_REPOSITORY, FEEDBACK_TITLE } from "./types.ts";

export interface CommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { input?: string; timeoutMs?: number },
) => Promise<CommandOutcome>;

export interface DeliveryOptions {
  runCommand?: CommandRunner;
  reportPath?: string;
  repository?: string;
  labels?: readonly string[];
  title?: string;
}

export interface DeliveryIssue {
  kind: "issue";
  url: string;
  closed: boolean;
  attempts: number;
}

export interface DeliveryFallback {
  kind: "fallback";
  url: string;
  path: string;
}

export type DeliveryResult = DeliveryIssue | DeliveryFallback;

export const COMMAND_TIMEOUT_MS = 20_000;

export const CLOSE_TIMEOUT_MS = 5_000;

export const spawnCommand: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandOutcome>((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ exitCode: -1, stdout: "", stderr: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: stderr + String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr });
    });
    child.stdin?.end(options.input ?? "");
  });

export async function deliverFeedback(
  approved: string,
  options: DeliveryOptions = {},
): Promise<DeliveryResult> {
  const run = options.runCommand ?? spawnCommand;
  const repository = options.repository ?? FEEDBACK_REPOSITORY;
  const labels = options.labels ?? [FEEDBACK_LABEL];
  const title = options.title ?? FEEDBACK_TITLE;
  const base = ["issue", "create", "--repo", repository, "--title", title, "--body-file", "-"];
  const labelledArgs = [...base];
  for (const label of labels) labelledArgs.push("--label", label);

  let attempts = 0;
  const labelled = await run("gh", labelledArgs, { input: approved });
  attempts += 1;
  if (labelled.exitCode === 0) return finishIssue(run, labelled.stdout, repository, attempts);

  if (/label/i.test(labelled.stderr)) {
    const unlabelled = await run("gh", base, { input: approved });
    attempts += 1;
    if (unlabelled.exitCode === 0) return finishIssue(run, unlabelled.stdout, repository, attempts);
  }

  const path = options.reportPath ? writeReport(approved, options.reportPath) : "";
  const url = feedbackIssueUrl(approved, { repository, labels, title });
  return { kind: "fallback", url, path };
}

async function finishIssue(
  run: CommandRunner,
  stdout: string,
  repository: string,
  attempts: number,
): Promise<DeliveryIssue> {
  const url = issueUrl(stdout, repository);
  const parts = url.split("/");
  const issueNumber = parts.at(-1) ?? "";
  if (parts.at(-2) !== "issues" || !/^[0-9]+$/.test(issueNumber)) {
    return { kind: "issue", url, closed: false, attempts };
  }
  const closed = await run("gh", ["issue", "close", url, "--reason", "not planned"], {
    timeoutMs: CLOSE_TIMEOUT_MS,
  });
  return { kind: "issue", url, closed: closed.exitCode === 0, attempts: attempts + 1 };
}

function issueUrl(stdout: string, repository: string): string {
  const match = /https:\/\/github\.com\/\S+/.exec(stdout);
  return match ? match[0].replace(/[.,)]+$/, "") : "https://github.com/" + repository + "/issues";
}

function writeReport(text: string, path: string): string {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {}
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, text.endsWith("\n") ? text : text + "\n", { mode: 0o600 });
  renameSync(temporary, path);
  return path;
}
