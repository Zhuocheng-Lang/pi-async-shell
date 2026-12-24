// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

export interface Incident {
  kind: "uncaughtException" | "unhandledRejection";
  message: string;
  at: number;
}

const incidents: Incident[] = [];
let installed = false;

export function installGuard(): void {
  if (installed) return;
  installed = true;
  process.on("uncaughtException", (error) => {
    incidents.push({ kind: "uncaughtException", message: String(error).slice(0, 400), at: Date.now() });
    console.error("[bench-guard] uncaughtException: " + String(error).slice(0, 200));
  });
  process.on("unhandledRejection", (reason) => {
    incidents.push({ kind: "unhandledRejection", message: String(reason).slice(0, 400), at: Date.now() });
    console.error("[bench-guard] unhandledRejection: " + String(reason).slice(0, 200));
  });
}

export function takeIncidents(): Incident[] {
  return incidents.splice(0, incidents.length);
}

export function incidentCount(): number {
  return incidents.length;
}
