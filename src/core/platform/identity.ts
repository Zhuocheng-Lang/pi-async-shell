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

export { assertSupported } from "./capabilities.ts";
export { sleep } from "./containment-core.ts";
export type { ProcEntry, ProcIdentity, ProcStat, ProcessGroupRef };
