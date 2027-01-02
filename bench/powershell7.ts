// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveShell, shellArguments } from "../src/core/shell-policy.ts";

interface RunResult {
  exitCode: number | null;
  spawnError?: string;
  stdout: string;
  stderr: string;
  ms: number;
}

const dir = mkdtempSync(join(tmpdir(), "pas-pwsh-bench-"));
const pwsh = resolveShell({ ...process.env, PI_ASYNC_SHELL: "pwsh" }, process.platform).shell;

function runLegacy(command: string): RunResult {
  const script = "$LASTEXITCODE = 0\n" + command + "\nexit $LASTEXITCODE";
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const t0 = performance.now();
  const r = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  return {
    exitCode: r.status,
    ...(r.error ? { spawnError: r.error.message } : {}),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    ms: performance.now() - t0,
  };
}

let counter = 0;
function runCurrent(command: string): RunResult {
  const scriptPath = join(dir, "command-" + (++counter) + ".ps1");
  writeFileSync(scriptPath, command, { encoding: "utf8", mode: 0o600 });
  const args = shellArguments(pwsh, command, process.platform, scriptPath);
  const t0 = performance.now();
  const r = spawnSync(pwsh, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  rmSync(scriptPath, { force: true });
  return {
    exitCode: r.status,
    ...(r.error ? { spawnError: r.error.message } : {}),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    ms: performance.now() - t0,
  };
}

const missingPath = process.platform === "win32" ? "C:\\pas-bench-missing-778899" : "/tmp/pas-bench-missing-778899";
const cases: Record<string, { command: string; check: (r: RunResult) => boolean }> = {
  "native non-zero exit (7)": {
    command: "node -e \"process.exit(7)\"",
    check: (r) => r.exitCode === 7,
  },
  "default non-terminating cmdlet failure": {
    command: "Get-Item -LiteralPath '" + missingPath + "'",
    check: (r) => r.exitCode !== 0 && r.stderr.length > 0,
  },
  "Write-Error non-terminating failure": {
    command: "Write-Error \"bad\"",
    check: (r) => r.exitCode === 1 && !r.stderr.includes("CLIXML"),
  },
  "parser error diagnostic": {
    command: "if ($true) { Write-Output 'x'",
    check: (r) => r.exitCode === 1 && r.stderr.includes("ParserError") && !r.stderr.includes("CLIXML"),
  },
  "pipeline upstream failure with succeeding last native": {
    command: "node -e \"console.log('x'); process.exit(7)\" | node -e \"process.stdin.resume()\"",
    check: (r) => r.exitCode !== 0,
  },
  "formatted table output": {
    command: "Get-Process -Id $PID | Select-Object Id,ProcessName",
    check: (r) => r.exitCode === 0 && r.stdout.includes("ProcessName") && r.stdout.includes("pwsh"),
  },
  "explicit exit 0 after failure": {
    command: "node -e \"process.exit(9)\"; exit 0",
    check: (r) => r.exitCode === 0,
  },
  "UTF-8 non-ASCII round trip": {
    command: "Write-Output '中文🚀测试'",
    check: (r) => r.exitCode === 0 && r.stdout.trim() === "中文🚀测试",
  },
};

const rows: Array<Record<string, unknown>> = [];
let legacyPass = 0;
let currentPass = 0;
for (const [name, spec] of Object.entries(cases)) {
  const legacy = runLegacy(spec.command);
  const current = runCurrent(spec.command);
  const legacyOk = spec.check(legacy);
  const currentOk = spec.check(current);
  if (legacyOk) legacyPass += 1;
  if (currentOk) currentPass += 1;
  rows.push({
    case: name,
    legacyOk,
    currentOk,
    legacyExit: legacy.exitCode,
    currentExit: current.exitCode,
    legacyOutBytes: Buffer.byteLength(legacy.stdout),
    currentOutBytes: Buffer.byteLength(current.stdout),
    legacyErrBytes: Buffer.byteLength(legacy.stderr),
    currentErrBytes: Buffer.byteLength(current.stderr),
    legacyClixml: legacy.stderr.includes("CLIXML"),
    currentClixml: current.stderr.includes("CLIXML"),
  });
}

const sizePoints = [8_000, 12_000, 12_500, 16_000, 100_000, 500_000];
const sizeResults: Array<{ size: number; legacyOk: boolean; currentOk: boolean }> = [];
for (const size of sizePoints) {
  const script = "#" + "a".repeat(size) + "\nWrite-Output 'SIZE_OK'";
  const l = runLegacy(script);
  const c = runCurrent(script);
  sizeResults.push({
    size,
    legacyOk: l.exitCode === 0 && l.stdout.includes("SIZE_OK"),
    currentOk: c.exitCode === 0 && c.stdout.includes("SIZE_OK"),
  });
}
const maxLegacySize = Math.max(0, ...sizeResults.filter((s) => s.legacyOk).map((s) => s.size));
const maxCurrentSize = Math.max(0, ...sizeResults.filter((s) => s.currentOk).map((s) => s.size));

const timingCommand = "Write-Output 'ping'";
for (let i = 0; i < 3; i++) { runLegacy(timingCommand); runCurrent(timingCommand); }
const legacyTimes: number[] = [];
const currentTimes: number[] = [];
for (let i = 0; i < 15; i++) {
  legacyTimes.push(runLegacy(timingCommand).ms);
  currentTimes.push(runCurrent(timingCommand).ms);
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

const summary = {
  pwsh,
  pwshVersion: (spawnSync(pwsh, ["-NoLogo", "-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" }).stdout ?? "").trim(),
  cases: { total: Object.keys(cases).length, legacyPass, currentPass },
  scriptSize: { maxLegacySize, maxCurrentSize, headroomMultiple: maxLegacySize > 0 ? Number((maxCurrentSize / maxLegacySize).toFixed(1)) : null },
  simpleCommandMeanMs: { legacy: Number(mean(legacyTimes).toFixed(1)), current: Number(mean(currentTimes).toFixed(1)) },
};

console.log(JSON.stringify({ summary, rows, sizeResults }, null, 2));

assert.equal(currentPass, Object.keys(cases).length, "all current PowerShell behaviors must pass");
for (const s of sizeResults) assert.equal(s.currentOk, true, "current script size point " + s.size);

rmSync(dir, { recursive: true, force: true });
