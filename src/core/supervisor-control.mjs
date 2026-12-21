// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { execFile } from "node:child_process";

/** @param {number} pid @param {NodeJS.Signals} signal */
export function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch {}
}

/** @param {number} pid */
export function killWindowsTree(pid) {
  execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
}

/** @param {boolean} watch @param {() => void} onLost */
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
