// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { platform } from "./capabilities.ts";
import { guardUnrootedContainment } from "./containment-core.ts";
import * as darwin from "./darwin.ts";
import * as linux from "./linux.ts";
import * as win32 from "./win32.ts";
import { readContainmentJobName } from "./win32-job-broker.mjs";

const impl = platform === "linux" ? linux : platform === "darwin" ? darwin : platform === "win32" ? win32 : unsupportedPlatform(platform);

function unsupportedPlatform(name: NodeJS.Platform): never {
  throw new Error(`No containment implementation for ${name}`);
}

export const fence = impl.fence;
export const signalGroup = impl.signalGroup;
export const verifyGone = impl.verifyGone;

export function guardContainmentVerification(
  result: VerifyResult,
  options: { hasRoots: boolean; confirmedExit: boolean },
): VerifyResult {
  return guardUnrootedContainment(result, {
    ...options,
    platform,
    jobVerified: result.jobVerified === true,
    note: result.jobVerified ? result.note : platform === "win32" ? win32.WINDOWS_CONTAINMENT_NOTE : undefined,
  });
}

export function containmentJobName(dir: string): string | null | undefined {
  return platform === "win32" ? readContainmentJobName(dir) : null;
}

export { EXEC_TAG_ENV } from "./containment-core.ts";
import type { VerifyResult } from "./containment-core.ts";
export type { FenceOptions, FenceResult, VerifyResult } from "./containment-core.ts";
