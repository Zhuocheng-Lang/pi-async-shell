import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAsyncShellImpl,
  createBackgroundTasksImpl,
  createBashImpl,
  createBetterBackgroundTasksImpl,
  createExecCommandImpl,
  createPattyImpl,
  createPiAsyncImpl,
  createSimpleImpl,
  createPiBackgroundImpl,
  createPiShellImpl,
  createShellJobsImpl,
  type Impl,
} from "./adapters.ts";
import type { BenchSession } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "..");
export const VENDORS = join(here, "vendors", "node_modules");

export interface ImplSpec {
  key: string;
  /** Full package name and version, or the host tool for the baseline. */
  packageName: string;
  /** Absolute path to the extension entry, or undefined to load no extension. */
  extension?: string;
  create(session: BenchSession): Impl;
}

function vendorVersion(dir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(VENDORS, dir, "package.json"), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

/**
 * The entry a vendor package declares for itself. `hint` selects among several
 * entries by file name; the path itself always comes from the package, so the
 * benchmark never guesses where an extension lives.
 */
export function vendorEntry(dir: string, hint?: string): string {
  const pkg = JSON.parse(readFileSync(join(VENDORS, dir, "package.json"), "utf8")) as {
    pi?: { extensions?: string[] };
  };
  const declared = pkg.pi?.extensions ?? [];
  const rel = hint ? declared.find((entry) => entry.endsWith(hint)) : declared[0];
  if (!rel) throw new Error(`${dir} declares no pi.extensions entry matching ${hint ?? "the first one"}`);
  return join(VENDORS, dir, rel.replace(/^\.\//, ""));
}

// Keep the baseline and local checkout first, followed by pinned peers.
// Vendor extension paths resolve on access so importing this module for a
// scenario test does not require bench/vendors/node_modules to be installed.
export const IMPLS: ImplSpec[] = [
  {
    key: "bash",
    packageName: "Pi built-in bash",
    extension: undefined,
    create: createBashImpl,
  },
  {
    key: "async-shell",
    packageName: "pi-async-shell",
    extension: join(ROOT, "src", "extension.ts"),
    create: createAsyncShellImpl,
  },
  {
    key: "bg-tasks",
    // pi-background-tasks ships two extensions; the background-tasks one is the
    // incumbent this benchmark compares against.
    packageName: `pi-background-tasks@${vendorVersion("pi-background-tasks")}`,
    get extension() {
      return vendorEntry("pi-background-tasks", "background-tasks.js");
    },
    create: createBackgroundTasksImpl,
  },
  {
    key: "better-bg",
    packageName: `pi-better-background-tasks@${vendorVersion("pi-better-background-tasks")}`,
    get extension() {
      return vendorEntry("pi-better-background-tasks");
    },
    create: createBetterBackgroundTasksImpl,
  },
  {
    key: "pi-background",
    packageName: `pi-background@${vendorVersion("pi-background")}`,
    get extension() {
      return vendorEntry("pi-background");
    },
    create: createPiBackgroundImpl,
  },
  {
    key: "patty",
    packageName: `pi-patty-bg-tasks@${vendorVersion("pi-patty-bg-tasks")}`,
    get extension() {
      return vendorEntry("pi-patty-bg-tasks");
    },
    create: createPattyImpl,
  },
  {
    key: "pi-async",
    packageName: `pi-async@${vendorVersion("pi-async")}`,
    get extension() {
      return vendorEntry("pi-async");
    },
    create: createPiAsyncImpl,
  },
  {
    key: "simple",
    packageName: `pi-simple-background-tasks@${vendorVersion("pi-simple-background-tasks")}`,
    get extension() {
      return vendorEntry("pi-simple-background-tasks");
    },
    create: createSimpleImpl,
  },
  {
    key: "pi-shell",
    packageName: `@tduyng/pi-shell@${vendorVersion("@tduyng/pi-shell")}`,
    get extension() {
      return vendorEntry("@tduyng/pi-shell");
    },
    create: createPiShellImpl,
  },
  {
    key: "shell-jobs",
    packageName: `pi-shell-jobs@${vendorVersion("pi-shell-jobs")}`,
    get extension() {
      return vendorEntry("pi-shell-jobs");
    },
    create: createShellJobsImpl,
  },
  {
    key: "exec-cmd",
    packageName: `pi-exec-command@${vendorVersion("pi-exec-command")}`,
    get extension() {
      return vendorEntry("pi-exec-command");
    },
    create: createExecCommandImpl,
  },
];

export function specFor(key: string): ImplSpec {
  const spec = IMPLS.find((entry) => entry.key === key);
  if (!spec) throw new Error(`unknown implementation: ${key}`);
  return spec;
}
