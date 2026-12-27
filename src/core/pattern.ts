// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export const MAX_PATTERN_LENGTH = 512;

function hasNestedQuantifier(source: string): boolean {
  const groups: boolean[] = [];
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      groups.push(false);
      if (source[i + 1] === "?") i += 1;
      continue;
    }
    if (ch === ")") {
      const inner = groups.pop();
      if (inner === undefined) continue;
      const next = source[i + 1];
      const repeats = next === "*" || next === "+" || next === "{" || next === "?";
      if (inner && repeats) return true;
      const outer = groups.length - 1;
      if (outer >= 0 && (inner || repeats)) groups[outer] = true;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "{" || ch === "?") {
      if (groups.length > 0) groups[groups.length - 1] = true;
    }
  }
  return false;
}

export function compilePattern(source: string, what: string): RegExp {
  if (source.length > MAX_PATTERN_LENGTH) {
    throw new Error(
      `${what} is ${source.length} characters; the limit is ${MAX_PATTERN_LENGTH}. Narrow the pattern instead of widening the budget.`,
    );
  }
  if (hasNestedQuantifier(source)) {
    throw new Error(
      `${what} repeats a group that already repeats, which can take quadratic or exponential time on this thread. Rewrite it without nested quantifiers.`,
    );
  }
  try {
    return new RegExp(source);
  } catch (error) {
    throw new Error(`invalid ${what}: ${(error as Error).message}`);
  }
}
