// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { platform } from "./capabilities.ts";
import * as darwin from "./darwin.ts";
import * as linux from "./linux.ts";
import * as win32 from "./win32.ts";
import type {
  ProcEntry,
  ProcIdentity,
  ProcStat,
  ProcessGroupRef,
  ProcessIdentity,
} from "../types.ts";

const impl = platform === "linux" ? linux : platform === "darwin" ? darwin : platform === "win32" ? win32 : unsupportedPlatform(platform);

function unsupportedPlatform(name: NodeJS.Platform): never {
  throw new Error(`No process identity implementation for ${name}`);
}

export const bootId = impl.bootId;

export const readProcStat = impl.readProcess;
export const processIdentity = impl.processIdentity;
export const pgidOf = impl.pgidOf;
export const identityAlive = impl.identityAlive;
export const listProcesses = impl.listProcesses;
export const descendantsOf = impl.descendantsOf;
export const groupMembers = impl.groupMembers;
export const taggedPids = impl.taggedPids;

export function processIdentityAsync(pid: number): Promise<ProcIdentity | undefined> {
  if (platform === "win32") return win32.processIdentityAsync(pid);
  return Promise.resolve().then(() => impl.processIdentity(pid));
}

export function refreshProcessCache(): void {
  if (platform === "win32") win32.refresh();
}

export async function refreshProcessCacheAsync(): Promise<void> {
  if (platform === "win32") await win32.refreshAsync();
}

export function lockHolderLiveness(identity: ProcessIdentity, fresh = true): win32.LockLiveness {
  if (platform === "win32") return win32.lockLiveness(identity, fresh);
  return identityAlive(identity) ? "alive" : "dead";
}

export async function lockHolderLivenessAsync(identity: ProcessIdentity, fresh = true): Promise<win32.LockLiveness> {
  if (platform === "win32") return win32.lockLivenessAsync(identity, fresh);
  return identityAlive(identity) ? "alive" : "dead";
}

export { assertSupported } from "./capabilities.ts";
export { sleep } from "./containment-core.ts";
export type { ProcEntry, ProcIdentity, ProcStat, ProcessGroupRef };
