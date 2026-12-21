// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FrictionEvent, TraceEntry } from "./types.ts";

export type FeedbackMode = "prompt" | "manual" | "off";

export const FEEDBACK_MODES: readonly FeedbackMode[] = ["prompt", "manual", "off"];

export interface FeedbackPreferences {
  version: 1;
  mode: FeedbackMode;
  lastPromptAt?: number;
  lastPromptSessionId?: string;
}

export const PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const SPOOL_CAPACITY = 20;

export const LEGACY_ANCHOR_ROWS = 12;

export interface SpoolEntry {
  recordedAt: number;
  session?: string;
  signals: FrictionEvent[];
  trace: TraceEntry[];
}

export function describeMode(mode: FeedbackMode): string {
  if (mode === "prompt") return "prompt after a turn when friction is detected";
  if (mode === "manual") return "manual only (/async-shell-feedback)";
  return "disabled";
}

export function parsePreferences(value: unknown): FeedbackPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  const mode = FEEDBACK_MODES.find((candidate) => candidate === record.mode);
  if (!mode) return undefined;
  const preferences: FeedbackPreferences = { version: 1, mode };
  if (typeof record.lastPromptAt === "number" && Number.isFinite(record.lastPromptAt)) {
    preferences.lastPromptAt = record.lastPromptAt;
  }
  if (typeof record.lastPromptSessionId === "string" && record.lastPromptSessionId !== "") {
    preferences.lastPromptSessionId = record.lastPromptSessionId;
  }
  return preferences;
}

export function loadPreferences(path: string): FeedbackPreferences | undefined {
  try {
    return parsePreferences(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

export function savePreferences(path: string, preferences: FeedbackPreferences): void {
  writeJsonAtomic(path, preferences);
}

function writeJsonAtomic(
  path: string,
  value: FeedbackPreferences | { version: 1; traces: SpoolEntry[] },
): void {
  ensurePrivateDir(dirname(path));
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {}
}

export function promptAllowed(
  preferences: FeedbackPreferences,
  sessionId: string,
  now: number,
  cooldownMs = PROMPT_COOLDOWN_MS,
): boolean {
  if (preferences.mode !== "prompt") return false;
  if (preferences.lastPromptSessionId !== undefined && preferences.lastPromptSessionId === sessionId) {
    return false;
  }
  if (preferences.lastPromptAt === undefined) return true;
  return now - preferences.lastPromptAt >= cooldownMs;
}

export function recordPrompt(
  preferences: FeedbackPreferences,
  now: number,
  sessionId: string,
): FeedbackPreferences {
  return { ...preferences, lastPromptAt: now, lastPromptSessionId: sessionId };
}

export function loadSpool(path: string): SpoolEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.traces)) return [];
  const entries: SpoolEntry[] = [];
  for (const candidate of record.traces) {
    if (!candidate || typeof candidate !== "object") continue;
    const entry = candidate as Record<string, unknown>;
    if (!Array.isArray(entry.signals) || !Array.isArray(entry.trace)) continue;
    const recordedAt =
      typeof entry.recordedAt === "number" && Number.isFinite(entry.recordedAt) ? entry.recordedAt : 0;
    const session = sessionOf(entry.session);
    entries.push({
      recordedAt,
      session,
      signals: entry.signals as FrictionEvent[],
      trace: entry.trace as TraceEntry[],
    });
  }
  return entries;
}

export function mergeIncidents(incidents: readonly SpoolEntry[]): {
  signals: FrictionEvent[];
  trace: TraceEntry[];
} {
  const signals: FrictionEvent[] = [];
  const trace: TraceEntry[] = [];
  for (const group of groupIncidents(incidents)) {
    const positionOf = new Map<number, number>();
    for (const row of group.trace) {
      positionOf.set(row.index, trace.length + 1);
      trace.push({ ...row, index: trace.length + 1 });
    }
    const tail = group.trace
      .slice(-LEGACY_ANCHOR_ROWS)
      .map((row) => positionOf.get(row.index))
      .filter((value): value is number => value !== undefined);
    for (const signal of group.signals) {
      const anchors = Array.isArray(signal.trace) ? signal.trace : [];
      const remapped =
        anchors.length === 0
          ? tail
          : anchors
              .filter((value) => typeof value === "number" && Number.isFinite(value))
              .map((value) => positionOf.get(value))
              .filter((value): value is number => value !== undefined);
      signals.push({ ...signal, trace: [...new Set(remapped)].sort((left, right) => left - right) });
    }
  }
  return { signals, trace };
}

function sessionOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function groupIncidents(incidents: readonly SpoolEntry[]): SpoolEntry[] {
  const groups: SpoolEntry[] = [];
  const bySession = new Map<string, SpoolEntry>();
  for (const incident of incidents) {
    const session = sessionOf(incident.session);
    const existing = session === undefined ? undefined : bySession.get(session);
    if (!existing) {
      const copy: SpoolEntry = {
        recordedAt: incident.recordedAt,
        signals: [...incident.signals],
        trace: [...incident.trace],
      };
      if (session !== undefined) {
        copy.session = session;
        bySession.set(session, copy);
      }
      groups.push(copy);
      continue;
    }
    const seenRows = new Set(existing.trace.map((row) => row.index));
    for (const row of incident.trace) {
      if (seenRows.has(row.index)) continue;
      seenRows.add(row.index);
      existing.trace.push(row);
    }
    existing.trace.sort((left, right) => left.index - right.index);
    existing.recordedAt = incident.recordedAt;
    const signalPosition = new Map(existing.signals.map((signal, index) => [signal.id, index]));
    for (const signal of incident.signals) {
      const position = signalPosition.get(signal.id);
      if (position === undefined) {
        signalPosition.set(signal.id, existing.signals.length);
        existing.signals.push(signal);
        continue;
      }
      existing.signals[position] = signal;
    }
  }
  return groups;
}

export function appendSpool(
  path: string,
  entry: SpoolEntry,
  capacity = SPOOL_CAPACITY,
): SpoolEntry[] {
  const entries = [...loadSpool(path), entry].slice(-Math.max(1, Math.trunc(capacity)));
  const payload = { version: 1 as const, traces: entries };
  writeJsonAtomic(path, payload);
  return entries;
}

export function clearSpool(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {}
}
