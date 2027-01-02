// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export interface PlatformCapabilities {
  platform: NodeJS.Platform;

  procfs: boolean;

  jobObjects: boolean;

  signals: boolean;

  pty: boolean;

  identity: boolean;

  supported: boolean;
}

const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = ["linux", "darwin", "win32"];

export function capabilitiesFor(platform: NodeJS.Platform): PlatformCapabilities {
  const linux = platform === "linux";
  const darwin = platform === "darwin";
  const windows = platform === "win32";
  return {
    platform,
    procfs: linux,
    jobObjects: windows,
    signals: linux || darwin,
    pty: linux || darwin || windows,
    identity: linux || darwin || windows,
    supported: SUPPORTED_PLATFORMS.includes(platform),
  };
}

export const platform: NodeJS.Platform = process.platform;
export const capabilities: PlatformCapabilities = capabilitiesFor(platform);
export const procfs: boolean = capabilities.procfs;
export const jobObjects: boolean = capabilities.jobObjects;
export const signals: boolean = capabilities.signals;
export const pty: boolean = capabilities.pty;

export function assertSupported(candidate: NodeJS.Platform = process.platform): void {
  const caps = capabilitiesFor(candidate);
  if (caps.supported) return;
  const missing = [
    caps.identity ? undefined : "process identity",
    caps.signals ? undefined : "POSIX signal and process-group control",
  ].filter((value): value is string => Boolean(value));
  throw new Error(
    `pi-async-shell does not support ${candidate}: missing ${missing.join(" and ")}. ` +
      `Supported platforms: ${SUPPORTED_PLATFORMS.join(", ")}.`,
  );
}
