// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

const ANSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

const OSC_PATTERN = /(?:\u001B\]|\u009D)[\s\S]*?(?:\u0007|\u001B\\|\u009C)/g;

const STRING_PATTERN = /(?:\u001B[PX^_]|[\u0090\u0098\u009E\u009F])[\s\S]*?(?:\u001B\\|\u009C)/g;

const CSI_PATTERN = /(?:\u001B\[|\u009B)[\u0030-\u003F]*[\u0020-\u002F]*[\u0040-\u007E]/g;

export function stripAnsi(input: string): string {
  return input
    .replace(OSC_PATTERN, "")
    .replace(STRING_PATTERN, "")
    .replace(CSI_PATTERN, "")
    .replace(ANSI_PATTERN, "");
}
