// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

const KEY_BYTES: Record<string, string> = {
  enter: "\r",
  return: "\r",
  tab: "\t",
  escape: "\u001b",
  esc: "\u001b",
  backspace: "\u007f",
  space: " ",
  delete: "\u001b[3~",
  insert: "\u001b[2~",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  home: "\u001b[H",
  end: "\u001b[F",
  pageup: "\u001b[5~",
  pagedown: "\u001b[6~",
  f1: "\u001bOP",
  f2: "\u001bOQ",
  f3: "\u001bOR",
  f4: "\u001bOS",
  f5: "\u001b[15~",
  f6: "\u001b[17~",
  f7: "\u001b[18~",
  f8: "\u001b[19~",
  f9: "\u001b[20~",
  f10: "\u001b[21~",
  f11: "\u001b[23~",
  f12: "\u001b[24~",
};

function normalizeKeyName(key: string): string {
  return key.trim().toLowerCase().replace(/[\s+_-]+/g, "");
}

export function keyToBytes(key: string): string {
  if ([...key].length === 1) return key;
  const name = normalizeKeyName(key);
  const named = KEY_BYTES[name];
  if (named !== undefined) return named;
  const control = /^ctrl([a-z])$/.exec(name);
  if (control) return String.fromCharCode((control[1] as string).charCodeAt(0) - 96);
  throw new Error(
    `shell_send does not know the key "${key}". Send literal input as text, or use one of: ${[
      ...Object.keys(KEY_BYTES),
      "Ctrl+<letter>",
    ].join(", ")}.`,
  );
}
