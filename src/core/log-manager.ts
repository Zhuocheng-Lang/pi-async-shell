// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { join, sep } from "node:path";
import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { stripAnsi } from "./ansi.ts";
import { compilePattern } from "./pattern.ts";
import { renderScreen } from "./screen.ts";
import { clampPtySize, type PtySize, type ShellReadParams, type ShellReadRange } from "./types.ts";
import { completeUtf8Length } from "./utf8.ts";

export function recordingLogPaths(dir: string, binding: string) {
  const combined = join(dir, "combined.log");
  return {
    dir,
    stdout: binding === "pipe" ? join(dir, "stdout.log") : combined,
    stderr: join(dir, "stderr.log"),
    combined,
    ptyView: binding === "pipe" ? undefined : combined,
  };
}

export const DEFAULT_MAX_LOG_BYTES = 100 * 1024 * 1024;
export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 50 * 1024;
export const DEFAULT_READ_LINES = 200;
export const DEFAULT_READ_BYTES = 16 * 1024;

interface IndexEntry {
  size: number;
  scannedBytes: number;
  totalLines: number;
  newlines: number;
  lastByte: number;
  checkpoints: number[];
}

const MAX_INDEX_CACHE_ENTRIES = 256;
const indexCache = new Map<string, IndexEntry>();
const CHECKPOINT_EVERY = 256;
const SCAN_CHUNK = 1024 * 1024;

export async function lineIndex(path: string): Promise<IndexEntry> {
  const info = await stat(path).catch(() => undefined);
  const size = info?.size ?? 0;
  let entry = indexCache.get(path);
  if (!entry) {
    entry = { size: 0, scannedBytes: 0, totalLines: 0, newlines: 0, lastByte: 0, checkpoints: [0] };
    indexCache.set(path, entry);
    while (indexCache.size > MAX_INDEX_CACHE_ENTRIES) {
      const oldest = indexCache.keys().next().value;
      if (oldest === undefined) break;
      indexCache.delete(oldest);
    }
  }
  if (size < entry.scannedBytes) {
    entry = { size: 0, scannedBytes: 0, totalLines: 0, newlines: 0, lastByte: 0, checkpoints: [0] };
    indexCache.set(path, entry);
  }
  if (size === entry.scannedBytes) {
    entry.size = size;
    return entry;
  }

  const handle = await open(path, "r");
  try {
    let position = entry.scannedBytes;
    while (position < size) {
      const length = Math.min(SCAN_CHUNK, size - position);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      for (let i = 0; i < bytesRead; i += 1) {
        if (buffer[i] !== 0x0a) continue;
        entry.newlines += 1;
        const lineStart = position + i + 1;
        if (entry.newlines % CHECKPOINT_EVERY === 0 && lineStart < size) {
          entry.checkpoints.push(lineStart);
        }
      }
      if (bytesRead > 0) entry.lastByte = buffer[bytesRead - 1] ?? 0;
      position += bytesRead;
    }
    entry.scannedBytes = position;
    entry.size = size;
    entry.totalLines = position === 0 ? 0 : entry.newlines + (entry.lastByte === 0x0a ? 0 : 1);
  } finally {
    await handle.close();
  }
  return entry;
}

export async function byteOffsetOfLine(path: string, line: number): Promise<number> {
  if (line <= 1) return 0;
  const entry = await lineIndex(path);
  const checkpointIndex = Math.min(
    entry.checkpoints.length - 1,
    Math.floor((line - 1) / CHECKPOINT_EVERY),
  );
  let offset = entry.checkpoints[checkpointIndex] ?? 0;
  let currentLine = checkpointIndex * CHECKPOINT_EVERY + 1;
  if (currentLine >= line) return offset;

  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const buffer = Buffer.allocUnsafe(SCAN_CHUNK);
    let position = offset;
    while (position < info.size && currentLine < line) {
      const length = Math.min(SCAN_CHUNK, info.size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      for (let i = 0; i < bytesRead; i += 1) {
        if (buffer[i] !== 0x0a) continue;
        currentLine += 1;
        if (currentLine === line) {
          offset = position + i + 1;
          return offset;
        }
      }
      position += bytesRead;
    }
    return position;
  } finally {
    await handle.close();
  }
}

async function readRange(path: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export interface ReadOutcome {
  text: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  range: ShellReadRange;
  note?: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");

  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function clampLines(value: number | undefined): number {
  if (!value || !Number.isFinite(value)) return DEFAULT_READ_LINES;
  return Math.max(1, Math.min(MAX_READ_LINES, Math.floor(value)));
}

function clampBytes(value: number | undefined): number {
  if (!value || !Number.isFinite(value)) return DEFAULT_READ_BYTES;
  return Math.max(64, Math.min(MAX_READ_BYTES, Math.floor(value)));
}

function clampContext(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 2;
  return Math.max(0, Math.min(20, Math.floor(value)));
}

function prefixUtf8(buffer: Buffer, maxBytes: number): Buffer {
  const slice = buffer.subarray(0, Math.min(maxBytes, buffer.length));
  return slice.subarray(0, completeUtf8Length(slice));
}

function suffixUtf8(buffer: Buffer, maxBytes: number): Buffer {
  if (buffer.length <= maxBytes) return buffer;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && ((buffer[start] as number) & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start);
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x0a) count += 1;
  }
  return count;
}

function cutTailText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let start = buffer.length - maxBytes;
  while (start < buffer.length && ((buffer[start] as number) & 0xc0) === 0x80) start += 1;
  const atBoundary = start === 0 || buffer[start - 1] === 0x0a;
  let out = buffer.subarray(start).toString("utf8");
  if (!atBoundary) {
    const newline = out.indexOf("\n");
    if (newline >= 0 && newline < out.length - 1) out = out.slice(newline + 1);
  }
  return { text: out, truncated: true };
}

function cutToBytes(text: string, maxBytes: number, from: "start" | "end"): { text: string; truncated: boolean } {
  if (from === "end") return cutTailText(text, maxBytes);
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  const decoded = prefixUtf8(buffer, maxBytes).toString("utf8");
  const newline = decoded.lastIndexOf("\n");
  return { text: newline >= 0 ? decoded.slice(0, newline) : decoded, truncated: true };
}

function cutHeadLines(
  text: string,
  maxBytes: number,
  lineCount: number,
  separatorAfter: boolean,
): { text: string; consumedBytes: number; returnedLines: number; partialLine: boolean; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return {
      text,
      consumedBytes: buffer.length + (separatorAfter ? 1 : 0),
      returnedLines: lineCount,
      partialLine: false,
      truncated: false,
    };
  }
  const decoded = prefixUtf8(buffer, maxBytes).toString("utf8");
  const newline = decoded.lastIndexOf("\n");
  if (newline >= 0) {
    const throughNewline = decoded.slice(0, newline + 1);
    return {
      text: decoded.slice(0, newline),
      consumedBytes: Buffer.byteLength(throughNewline, "utf8"),
      returnedLines: countNewlines(throughNewline),
      partialLine: false,
      truncated: true,
    };
  }
  return {
    text: decoded,
    consumedBytes: Buffer.byteLength(decoded, "utf8"),
    returnedLines: decoded.length > 0 ? 1 : 0,
    partialLine: decoded.length > 0,
    truncated: true,
  };
}

export async function readLog(path: string, params: ShellReadParams): Promise<ReadOutcome> {
  const info = await stat(path).catch(() => undefined);
  const totalBytes = info?.size ?? 0;
  const index = await lineIndex(path);
  const totalLines = index.totalLines;
  const mode = params.mode ?? "tail";
  const maxLines = clampLines(params.lines);
  const maxBytes = clampBytes(params.maxBytes);
  const shouldStrip = params.stripAnsi !== false;

  const finish = (raw: string, range: ShellReadRange, truncated: boolean, note?: string): ReadOutcome => {
    const text = shouldStrip ? stripAnsi(raw).replace(/\r\n/g, "\n").replace(/\r$/gm, "") : raw;
    return { text, truncated, totalLines, totalBytes, range, note };
  };

  if (totalBytes === 0) {
    return finish("", { startByte: 0, endByte: 0, nextByte: 0 }, false);
  }

  if (mode === "head" || mode === "offset") {
    let startByte = 0;
    let startLine: number | undefined = mode === "head" ? 1 : undefined;
    if (mode === "offset") {
      if (typeof params.byteOffset === "number" && params.byteOffset > 0) {
        startByte = Math.min(params.byteOffset, totalBytes);
      } else if (typeof params.lineOffset === "number" && params.lineOffset > 1) {
        startLine = Math.floor(params.lineOffset);
        startByte = await byteOffsetOfLine(path, startLine);
      }
      if (startLine === undefined) {
        startLine = totalLines === 0 ? 1 : await lineOfByte(path, startByte);
      }
    }
    const lineNumber = startLine ?? 1;
    const window = Math.min(totalBytes - startByte, Math.max(maxBytes * 4, 64 * 1024));
    const buffer = await readRange(path, startByte, window);
    const complete = startByte + buffer.length >= totalBytes;
    const usable = complete ? buffer : buffer.subarray(0, completeUtf8Length(buffer));
    const rawText = usable.toString("utf8");
    const rawLines = splitLines(rawText);
    let droppedPartial = false;
    if (!complete && rawLines.length > 0 && !rawText.endsWith("\n")) {
      rawLines.pop();
      droppedPartial = true;
    }
    if (rawLines.length === 0 && !complete && buffer.length > 0) {
      const prefix = prefixUtf8(buffer, maxBytes);
      const rawOut = prefix.toString("utf8");
      const endByte = startByte + prefix.length;
      return finish(
        rawOut,
        { startLine: lineNumber, endLine: lineNumber, startByte, endByte, nextByte: endByte },
        true,
      );
    }
    const selected = rawLines.slice(0, maxLines);
    const rawJoined = selected.join("\n");
    const allSelected = selected.length === rawLines.length;
    const separatorAfter = selected.length > 0 &&
      (!allSelected || !complete || droppedPartial || rawText.endsWith("\n"));
    const cut = cutHeadLines(rawJoined, maxBytes, selected.length, separatorAfter);
    const endByte = startByte + cut.consumedBytes;
    const endLine = cut.returnedLines === 0
      ? lineNumber - 1
      : cut.partialLine
        ? lineNumber
        : lineNumber + cut.returnedLines - 1;
    const range: ShellReadRange = {
      startLine: lineNumber,
      endLine,
      startByte,
      endByte,
      ...(cut.partialLine ? {} : { nextLine: lineNumber + cut.returnedLines }),
      nextByte: endByte,
    };
    return finish(cut.text, range, cut.truncated || !allSelected || startByte + buffer.length < totalBytes);
  }

  if (mode === "grep") {
    return grepLog(path, params, { totalLines, totalBytes, shouldStrip, maxLines, maxBytes, finish });
  }

  const window = Math.min(totalBytes, Math.max(maxBytes * 4, 64 * 1024));
  const start = totalBytes - window;
  const buffer = await readRange(path, start, window);
  const raw = buffer.toString("utf8");
  let lines = splitLines(raw);
  if (start > 0) {
    const previous = await readRange(path, start - 1, 1);
    const atBoundary = previous.length > 0 && previous[0] === 0x0a;
    if (!atBoundary) {
      lines = raw.includes("\n") ? lines.slice(1) : [];
    }
  }
  if (lines.length === 0) {
    const suffix = suffixUtf8(buffer, maxBytes);
    let rawOut = suffix.toString("utf8");
    if (rawOut.endsWith("\n")) rawOut = rawOut.slice(0, -1);
    const rawBytes = Buffer.byteLength(rawOut, "utf8");
    const trailingNewline = index.lastByte === 0x0a ? 1 : 0;
    const startLine = Math.max(1, totalLines);
    return finish(
      rawOut,
      {
        startLine,
        endLine: totalLines,
        startByte: Math.max(0, totalBytes - rawBytes - trailingNewline),
        endByte: totalBytes,
        nextLine: totalLines + 1,
        nextByte: totalBytes,
      },
      true,
    );
  }
  const tailLines = lines.slice(Math.max(0, lines.length - maxLines));
  const joined = tailLines.join("\n");
  const cut = cutTailText(joined, maxBytes);
  const returnedLines = cut.truncated
    ? (cut.text.length === 0 ? 0 : 1 + countNewlines(cut.text))
    : tailLines.length;
  const rawBytes = Buffer.byteLength(cut.text, "utf8");
  const trailingNewline = index.lastByte === 0x0a ? 1 : 0;
  const startByte = Math.max(0, totalBytes - rawBytes - trailingNewline);
  const startLine = Math.max(1, totalLines - returnedLines + 1);
  return finish(
    cut.text,
    {
      startLine,
      endLine: totalLines,
      startByte,
      endByte: totalBytes,
      nextLine: totalLines + 1,
      nextByte: totalBytes,
    },
    cut.truncated || tailLines.length < lines.length || start > 0,
  );
}

export interface ScreenReadOptions {
  size?: PtySize;
}

export const SCREEN_REPLAY_BYTES = 256 * 1024;

export function replayViewport(raw: string, start: number, size?: PtySize) {
  let aligned = true;
  if (start > 0) {
    const boundary = raw.search(/[\n\r]/);
    aligned = boundary >= 0;
    raw = aligned ? raw.slice(boundary + 1) : "";
  }
  return { snapshot: renderScreen(raw, clampPtySize(size ?? {})), aligned };
}

export async function readScreenLog(
  path: string,
  params: ShellReadParams,
  screen: ScreenReadOptions = {},
): Promise<ReadOutcome> {
  const info = await stat(path).catch(() => undefined);
  const totalBytes = info?.size ?? 0;
  const maxLines = clampLines(params.lines);
  const maxBytes = clampBytes(params.maxBytes);
  const mode = params.mode ?? "tail";
  if (totalBytes === 0) {
    return { text: "", truncated: false, totalLines: 0, totalBytes, range: { startByte: 0, endByte: 0 } };
  }
  const window = Math.min(totalBytes, Math.max(maxBytes * 8, SCREEN_REPLAY_BYTES));
  const start = totalBytes - window;
  const buffer = await readRange(path, start, window);
  const raw = buffer.subarray(0, completeUtf8Length(buffer)).toString("utf8");
  const { snapshot, aligned } = replayViewport(raw, start, screen.size);
  const lines = snapshot.lines;

  const notes = [`rendered ${snapshot.cols}x${snapshot.rows} terminal screen from ${totalBytes} recorded bytes`];
  if (!screen.size) {
    notes.push(`the recorded terminal size was unreadable, so the default ${snapshot.cols}x${snapshot.rows} was assumed`);
  }
  if (start > 0) {
    notes.push(
      aligned
        ? `the replay covered the last ${window} of ${totalBytes} bytes, so frames drawn before that window are not in this viewport`
        : "the replay window began inside a line with no line break or carriage return, so the viewport could not be reconstructed; read stream \"combined\" for the bytes",
    );
  }
  if (snapshot.addressed) {
    notes.push("the program addressed the cursor, so this is a replayed screen rather than a tail of its output");
  }
  const note = notes.join("; ");

  const windowed = start > 0 || !aligned;
  const range = (startLine: number, endLine: number): ShellReadRange => ({
    startLine,
    endLine,
    startByte: start,
    endByte: totalBytes,
  });

  if (mode === "grep") {
    const pattern = params.pattern;
    if (!pattern) throw new Error("shell_read mode=grep requires a pattern");
    const regex = compilePattern(pattern, "shell_read pattern");
    const context = clampContext(params.context);
    const wanted = new Set<number>();
    let matches = 0;
    lines.forEach((line, index) => {
      if (!regex.test(line)) return;
      matches += 1;
      for (let n = index - context; n <= index + context; n += 1) {
        if (n >= 0 && n < lines.length) wanted.add(n);
      }
    });
    if (matches === 0) {
      return {
        text: "",
        truncated: windowed,
        totalLines: lines.length,
        totalBytes,
        range: range(1, 0),
        note: `${note}; no lines matched`,
      };
    }
    const ordered = [...wanted].sort((a, b) => a - b);
    const selected = ordered.map((index) => `${index + 1}: ${lines[index]}`);
    const cut = cutToBytes(selected.join("\n"), maxBytes, "start");
    return {
      text: cut.text,
      truncated: cut.truncated || windowed,
      totalLines: lines.length,
      totalBytes,
      range: range((ordered[0] ?? 0) + 1, (ordered[ordered.length - 1] ?? 0) + 1),
      note: `${note}; ${matches} matching line(s)`,
    };
  }

  let selected: string[];
  let firstLine: number;
  if (mode === "head") {
    selected = lines.slice(0, maxLines);
    firstLine = 1;
  } else if (mode === "offset") {
    firstLine = Math.max(1, Math.floor(params.lineOffset ?? 1));
    selected = lines.slice(firstLine - 1, firstLine - 1 + maxLines);
  } else {
    selected = lines.slice(Math.max(0, lines.length - maxLines));
    firstLine = lines.length - selected.length + 1;
  }
  const cut = cutToBytes(selected.join("\n"), maxBytes, mode === "head" ? "start" : "end");
  return {
    text: cut.text,
    truncated: cut.truncated || selected.length < lines.length || windowed,
    totalLines: lines.length,
    totalBytes,
    range: range(firstLine, firstLine + selected.length - 1),
    note,
  };
}

async function lineOfByte(path: string, byte: number): Promise<number> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const length = Math.min(byte, info.size);
    if (length === 0) return 1;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    let lines = 1;
    for (let i = 0; i < bytesRead; i += 1) if (buffer[i] === 0x0a) lines += 1;
    return lines;
  } finally {
    await handle.close();
  }
}

interface GrepContext {
  totalLines: number;
  totalBytes: number;
  shouldStrip: boolean;
  maxLines: number;
  maxBytes: number;
  finish: (raw: string, range: ShellReadRange, truncated: boolean, note?: string) => ReadOutcome;
}

async function grepLog(path: string, params: ShellReadParams, context: GrepContext): Promise<ReadOutcome> {
  const pattern = params.pattern;
  if (!pattern) throw new Error("shell_read mode=grep requires a pattern");
  const regex = compilePattern(pattern, "shell_read pattern");
  const before = clampContext(params.context);
  const after = before;

  const handle = await open(path, "r");
  const matches: { line: number; text: string }[] = [];
  const wanted = new Set<number>();
  let lineNumber = 0;
  let matchedLines = 0;
  let truncated = false;

  const decoder = new StringDecoder("utf8");
  try {
    const info = await handle.stat();
    const buffer = Buffer.allocUnsafe(SCAN_CHUNK);
    let position = 0;
    let carry = "";
    while (position < info.size) {
      const length = Math.min(SCAN_CHUNK, info.size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      const text = carry + decoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      for (const rawLine of lines) {
        lineNumber += 1;
        const line = rawLine.replace(/\r$/, "");
        if (regex.test(line)) {
          matchedLines += 1;
          matches.push({ line: lineNumber, text: line });
          for (let n = lineNumber - before; n <= lineNumber + after; n += 1) {
            if (n >= 1) wanted.add(n);
          }
          if (matchedLines > context.maxLines * 4) {
            truncated = true;
            break;
          }
        }
      }
      position += bytesRead;
      if (truncated) break;
    }
    if (!truncated) carry += decoder.end();
    if (!truncated && carry.length > 0) {
      lineNumber += 1;
      const tail = carry.replace(/\r$/, "");
      if (regex.test(tail)) {
        matches.push({ line: lineNumber, text: tail });
        for (let n = lineNumber - before; n <= lineNumber + after; n += 1) {
          if (n >= 1) wanted.add(n);
        }
      }
    }
  } finally {
    await handle.close();
  }

  if (matches.length === 0) {
    return context.finish("", { startLine: 1, endLine: 0 }, false, "no lines matched");
  }

  const wantedSorted = [...wanted].sort((a, b) => a - b);
  const shown: { line: number; text: string }[] = [];
  let emitted = 0;
  let outputTruncated = truncated;
  const handle2 = await open(path, "r");
  try {
    const info = await handle2.stat();
    const buffer = Buffer.allocUnsafe(SCAN_CHUNK);
    const selectedDecoder = new StringDecoder("utf8");
    let position = 0;
    let lineNumber = 0;
    let carry = "";
    let wantedIndex = 0;
    let stopped = false;
    outer: while (position < info.size) {
      const length = Math.min(SCAN_CHUNK, info.size - position);
      const { bytesRead } = await handle2.read(buffer, 0, length, position);
      if (bytesRead <= 0) break;
      const text = carry + selectedDecoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        lineNumber += 1;
        if (wantedIndex >= wantedSorted.length) {
          stopped = true;
          break outer;
        }
        if (lineNumber !== wantedSorted[wantedIndex]) continue;
        wantedIndex += 1;
        if (emitted >= context.maxLines) {
          outputTruncated = true;
          stopped = true;
          break outer;
        }
        shown.push({ line: lineNumber, text: `${lineNumber}: ${line.replace(/\r$/, "")}` });
        emitted += 1;
      }
      position += bytesRead;
    }
    if (!stopped) {
      carry += selectedDecoder.end();
      if (carry.length > 0 && wantedIndex < wantedSorted.length) {
        const tailLine = lineNumber + 1;
        if (tailLine === wantedSorted[wantedIndex]) {
          wantedIndex += 1;
          if (emitted >= context.maxLines) {
            outputTruncated = true;
          } else {
            shown.push({ line: tailLine, text: `${tailLine}: ${carry.replace(/\r$/, "")}` });
            emitted += 1;
          }
        }
      }
    }
  } finally {
    await handle2.close();
  }

  let usedBytes = 0;
  const output: string[] = [];
  let firstShown: number | undefined;
  let lastShown: number | undefined;
  let cutTruncated = false;
  for (const item of shown) {
    const bridge = output.length === 0
      ? ""
      : lastShown !== undefined && item.line > lastShown + 1
        ? "\n--\n"
        : "\n";
    const cost = Buffer.byteLength(bridge + item.text, "utf8");
    if (usedBytes + cost <= context.maxBytes) {
      output.push(bridge + item.text);
      usedBytes += cost;
      firstShown ??= item.line;
      lastShown = item.line;
      continue;
    }
    cutTruncated = true;
    if (output.length === 0) {
      const prefix = prefixUtf8(Buffer.from(item.text, "utf8"), context.maxBytes).toString("utf8");
      if (prefix.length > 0) {
        output.push(prefix);
        usedBytes = Buffer.byteLength(prefix, "utf8");
        firstShown = item.line;
        lastShown = item.line;
      }
    }
    break;
  }
  const first = matches[0];
  const range: ShellReadRange = {
    startLine: firstShown ?? wantedSorted[0] ?? 1,
    endLine: lastShown ?? 0,
    ...(lastShown === undefined ? {} : { nextLine: lastShown + 1 }),
  };
  return context.finish(
    output.join(""),
    range,
    cutTruncated || outputTruncated,
    `${matches.length} matching line(s); first match at line ${first?.line ?? 0}`,
  );
}

export function clearIndexCache(path?: string): void {
  if (!path) {
    indexCache.clear();
    return;
  }
  indexCache.delete(path);
  const prefix = path.endsWith(sep) ? path : path + sep;
  for (const key of indexCache.keys()) {
    if (key.startsWith(prefix)) indexCache.delete(key);
  }
}
