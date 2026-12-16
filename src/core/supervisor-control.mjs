// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFile } from "node:child_process";

/**
 * The supervisor's own side of the owner protocol and its signals.
 *
 * This module is imported by the supervisors, which a bare `node` runs from an
 * installed package: every import in their graph must be JavaScript, so nothing
 * here may reach for `identity.ts` or `records.ts`. The identity record is
 * written by the spawning side instead, which already has the identity.
 */

/** @param {number} pid @param {NodeJS.Signals} signal */
export function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
}

/** @param {number} pid */
export function killWindowsTree(pid) {
  execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
}

/**
 * Only a complete release line detaches the execution. Owner loss invokes the
 * cancellation ladder once, even if the pipe emits both error and close.
 * @param {boolean} watch @param {() => void} onLost
 */
export function watchOwner(watch, onLost) {
  if (!watch) return () => {};
  const owner = process.stdin;
  let control = "";
  let done = false;
  const stop = () => { done = true; owner.destroy(); };
  const lost = () => { if (!done) { stop(); onLost(); } };
  owner.setEncoding("utf8");
  owner.on("data", (chunk) => {
    control += chunk;
    const end = control.indexOf("\n");
    if (end >= 0 && control.slice(0, end) === "release") stop();
    else if (control.length >= "release\n".length) lost();
  });
  owner.once("end", lost);
  owner.once("close", lost);
  owner.once("error", lost);
  return stop;
}
