// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolvePowerShell7 } from "../shell-policy.ts";

const HELPER_PREFIX = "PASCIM1:";

interface PendingRequest {
  resolve: (data: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface HelperSession {
  child: ChildProcess;
  pending: Map<string, PendingRequest>;
  buffer: string;
  closed: boolean;
}

export type CimHelperExec = ((file: string, args: readonly string[]) => Promise<string>) & {
  helperPid(): number | undefined;
  close(): void;
};

function buildHelperScript(rowsStatement: string): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "$ErrorActionPreference = 'Stop'",
    "while ($true) {",
    "$line = [Console]::In.ReadLine()",
    "if ($null -eq $line) { [Environment]::Exit(0) }",
    "if ([string]::IsNullOrWhiteSpace($line)) { continue }",
    "$id = ''",
    "try {",
    "$req = ConvertFrom-Json $line",
    "$id = [string]$req.id",
    rowsStatement,
    "$json = ConvertTo-Json -InputObject $rows -Compress",
    "$payload = @{ id = $id; ok = $true; data = $json } | ConvertTo-Json -Compress",
    `[Console]::Out.WriteLine('${HELPER_PREFIX}' + $payload)`,
    "} catch {",
    "$payload = @{ id = $id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress",
    `[Console]::Out.WriteLine('${HELPER_PREFIX}' + $payload)`,
    "}",
    "[Console]::Out.Flush()",
    "}",
  ].join("\n");
}

export function createCimHelperExec(
  rowsStatement: string,
  options: {
    timeoutMs?: number;
    spawnHelper?: (script: string) => ChildProcess;
  } = {},
): CimHelperExec {
  const timeoutMs = options.timeoutMs ?? 2500;
  const script = buildHelperScript(rowsStatement);
  const spawnHelper = options.spawnHelper ?? ((command: string) =>
    spawn(
      resolvePowerShell7(process.env),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-OutputFormat",
        "Text",
        "-EncodedCommand",
        Buffer.from(command, "utf16le").toString("base64"),
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    ));
  const token = randomBytes(6).toString("hex");
  let sequence = 0;
  let current: HelperSession | undefined;
  let disposed = false;

  function syncRefs(s: HelperSession): void {
    for (const handle of [s.child.stdout, s.child.stdin]) {
      const stream = handle as unknown as { ref?: () => void; unref?: () => void } | null;
      if (!s.closed && s.pending.size > 0) stream?.ref?.();
      else stream?.unref?.();
    }
  }

  function killSession(s: HelperSession, reason: string): void {
    if (s.closed) return;
    s.closed = true;
    if (current === s) current = undefined;
    for (const entry of s.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    s.pending.clear();
    syncRefs(s);
    try {
      s.child.kill("SIGKILL");
    } catch {}
  }

  const onProcessExit = () => {
    if (current) killSession(current, "process exiting");
  };
  process.once("exit", onProcessExit);

  function handleLine(s: HelperSession, line: string): void {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    const text = clean.charCodeAt(0) === 0xfeff ? clean.slice(1) : clean;
    if (!text.startsWith(HELPER_PREFIX)) return;
    let message: { id?: unknown; ok?: unknown; data?: unknown; error?: unknown };
    try {
      message = JSON.parse(text.slice(HELPER_PREFIX.length)) as typeof message;
    } catch {
      return;
    }
    if (!message || typeof message.id !== "string") return;
    const entry = s.pending.get(message.id);
    if (!entry) return;
    s.pending.delete(message.id);
    clearTimeout(entry.timer);
    syncRefs(s);
    if (message.ok === true && typeof message.data === "string") {
      entry.resolve(message.data);
    } else {
      entry.reject(new Error(typeof message.error === "string" ? message.error : "CIM helper query failed"));
      killSession(s, "CIM helper reported a query failure");
    }
  }

  function ensureSession(): HelperSession {
    if (disposed) throw new Error("CIM helper is closed");
    if (current && !current.closed && current.child.exitCode === null && current.child.signalCode === null) {
      return current;
    }
    if (current) killSession(current, "CIM helper is not running");

    const child = spawnHelper(script);
    const stdout = child.stdout;
    const stdin = child.stdin;
    const s: HelperSession = { child, pending: new Map(), buffer: "", closed: false };
    current = s;
    child.unref();
    child.stdin?.on("error", () => {
      killSession(s, "CIM helper stdin closed");
    });
    child.on("error", (error) => {
      killSession(s, `CIM helper failed to start: ${error.message}`);
    });
    child.on("exit", () => {
      killSession(s, "CIM helper exited");
    });
    if (stdout) {
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (s.closed) return;
        s.buffer += chunk;
        let newline = s.buffer.indexOf("\n");
        while (newline >= 0) {
          const line = s.buffer.slice(0, newline);
          s.buffer = s.buffer.slice(newline + 1);
          handleLine(s, line);
          if (s.closed) break;
          newline = s.buffer.indexOf("\n");
        }
      });
    }
    syncRefs(s);
    if (!stdin) {
      killSession(s, "CIM helper has no stdin pipe");
      throw new Error("CIM helper has no stdin pipe");
    }
    return s;
  }

  const exec: CimHelperExec = Object.assign(
    (_file: string, _args: readonly string[]) =>
      new Promise<string>((resolve, reject) => {
        let s: HelperSession;
        try {
          s = ensureSession();
        } catch (error) {
          reject(error);
          return;
        }
        const id = `${token}-${++sequence}`;
        const entry: PendingRequest = {
          resolve,
          reject,
          timer: setTimeout(() => {
            if (s.pending.has(id)) killSession(s, `CIM helper query timed out after ${timeoutMs}ms`);
          }, timeoutMs),
        };
        s.pending.set(id, entry);
        syncRefs(s);
        try {
          s.child.stdin!.write(JSON.stringify({ id }) + "\n", (error) => {
            if (error && s.pending.has(id)) killSession(s, `CIM helper stdin write failed: ${error.message}`);
          });
        } catch (error) {
          if (s.pending.has(id)) killSession(s, `CIM helper stdin write failed: ${String(error)}`);
        }
      }),
    {
      helperPid(): number | undefined {
        return current && !current.closed ? current.child.pid : undefined;
      },
      close(): void {
        disposed = true;
        process.off("exit", onProcessExit);
        if (current) killSession(current, "CIM helper closed");
      },
    },
  );
  return exec;
}
