// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomicSync } from "./supervisor-io.mjs";

/** Keep a stable prefix without ever stopping the terminal at the log cap.
 * @param {string} dir @param {number} capBytes
 */
export function openRecording(dir, capBytes) {
  /** @type {number | undefined} */
  let fd;
  let written = 0;
  let capped = false;
  const close = () => {
    if (fd === undefined) return;
    try { closeSync(fd); } catch { /* recording is already gone */ }
    fd = undefined;
  };
  try { fd = openSync(join(dir, "combined.log"), "w", 0o600); } catch { /* keep draining */ }
  return {
    close,
    /** @param {string} data */
    append(data) {
      const chunk = Buffer.from(data, "utf8");
      const size = Math.min(chunk.length, capBytes - written);
      if (fd !== undefined) {
        try {
          for (let offset = 0; offset < size;) offset += writeSync(fd, chunk, offset, size - offset);
        } catch { close(); }
      }
      written += size;
      if (size < chunk.length && !capped) {
        capped = true;
        try { writeJsonAtomicSync(join(dir, "log-cap.json"), { capBytes, reachedAt: Date.now() }); } catch { /* keep draining */ }
      }
    },
  };
}
