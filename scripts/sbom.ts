// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Manifest {
  name: string;
  version: string;
  license?: unknown;
  description?: string;
  homepage?: string;
  author?: string | { name?: string };
  repository?: string | { url?: string };
}

interface LockDependency {
  specifier?: string;
  version?: string;
}

interface LockImporter {
  dependencies?: Record<string, LockDependency>;
  devDependencies?: Record<string, LockDependency>;
  optionalDependencies?: Record<string, LockDependency>;
}

interface LockSnapshot {
  dependencies?: Record<string, string | LockDependency>;
  optionalDependencies?: Record<string, string | LockDependency>;
}

interface LockPackage {
  resolution?: { integrity?: string; [key: string]: unknown };
}

interface Lockfile {
  importers?: Record<string, LockImporter | undefined>;
  packages?: Record<string, LockPackage>;
  snapshots?: Record<string, LockSnapshot>;
}

type EdgeKind = "runtime" | "dev" | "optional" | "transitive" | "transitive-optional";

interface RawEdge {
  from?: string;
  to: string;
  kind: EdgeKind;
}

interface SpdxPackage {
  SPDXID: string;
  name: string;
  versionInfo: string;
  downloadLocation: string;
  filesAnalyzed: false;
  licenseConcluded: string;
  licenseDeclared: string;
  copyrightText: string;
  description?: string;
  homepage?: string;
  checksums?: Array<{ algorithm: string; checksumValue: string }>;
  externalRefs: Array<{
    referenceCategory: string;
    referenceType: string;
    referenceLocator: string;
  }>;
}

interface SpdxRelationship {
  spdxElementId: string;
  relationshipType: string;
  relatedSpdxElement: string;
}

interface SpdxDocument {
  spdxVersion: "SPDX-2.3";
  dataLicense: "CC0-1.0";
  SPDXID: "SPDXRef-DOCUMENT";
  name: string;
  documentNamespace: string;
  creationInfo: { created: string; creators: string[] };
  documentDescribes: string[];
  packages: SpdxPackage[];
  relationships: SpdxRelationship[];
}

function loadManifest(root: string): Manifest {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest;
}

function loadLockfile(root: string): Lockfile {
  const documents = parseAllDocuments(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"))
    .map((document) => document.toJS() as Lockfile | null)
    .filter((document): document is Lockfile => {
      const importer = document?.importers?.["."];
      return Boolean(importer && (importer.dependencies || importer.devDependencies || importer.optionalDependencies));
    });
  const lockfile = documents.at(-1);
  if (!lockfile?.snapshots || !lockfile.packages) throw new Error("pnpm-lock.yaml has no root importer");
  return lockfile;
}

export function normalizeLicense(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || /^SEE LICEN[CS]E IN /i.test(trimmed)) return "NOASSERTION";
    if (/^Apache[- ]2(\.0)?$/i.test(trimmed)) return "Apache-2.0";
    return trimmed;
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => normalizeLicense(item)).filter((item) => item !== "NOASSERTION");
    const unique = [...new Set(parts)];
    return unique.length === 0 ? "NOASSERTION" : unique.join(" OR ");
  }
  if (typeof value === "object" && value !== null) {
    const object = value as { type?: unknown; name?: unknown };
    return normalizeLicense(object.type ?? object.name);
  }
  return "NOASSERTION";
}

function collectInstalledLicenses(root: string): Map<string, string> {
  const licenses = new Map<string, string>();
  const store = join(root, "node_modules", ".pnpm");
  if (!existsSync(store)) return licenses;
  for (const entry of readdirSync(store)) {
    if (entry === "node_modules" || entry === "lock.yaml") continue;
    const base = join(store, entry, "node_modules");
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      if (name.startsWith(".")) continue;
      const directories = name.startsWith("@")
        ? readdirSync(join(base, name)).map((sub) => join(base, name, sub))
        : [join(base, name)];
      for (const directory of directories) {
        const manifestPath = join(directory, "package.json");
        if (!existsSync(manifestPath)) continue;
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
            name?: string;
            version?: string;
            license?: unknown;
            licenses?: unknown;
          };
          if (!manifest.name || !manifest.version) continue;
          const key = manifest.name + "@" + manifest.version;
          const license = normalizeLicense(manifest.license ?? manifest.licenses);
          if (!licenses.has(key) || licenses.get(key) === "NOASSERTION") licenses.set(key, license);
        } catch {
          continue;
        }
      }
    }
  }
  return licenses;
}

function refVersion(ref: string | LockDependency | undefined): string | undefined {
  return typeof ref === "string" ? ref : ref?.version;
}

function snapshotKeyFor(snapshots: Record<string, LockSnapshot>, name: string, ref: string): string | undefined {
  const exact = name + "@" + ref;
  if (Object.hasOwn(snapshots, exact)) return exact;
  const simple = name + "@" + ref.split("(")[0];
  if (Object.hasOwn(snapshots, simple)) return simple;
  return undefined;
}

function baseKeyOf(snapshotKey: string): string {
  const paren = snapshotKey.indexOf("(");
  return paren === -1 ? snapshotKey : snapshotKey.slice(0, paren);
}

function splitPackageKey(baseKey: string): { name: string; version: string } {
  const start = baseKey.startsWith("@") ? 1 : 0;
  const at = baseKey.indexOf("@", start);
  if (at === -1) throw new Error("invalid package key: " + baseKey);
  return { name: baseKey.slice(0, at), version: baseKey.slice(at + 1) };
}

function spdxIdFor(prefix: string, used: Set<string>): string {
  const base = "SPDXRef-Package-" + prefix.replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "");
  let id = base;
  let counter = 2;
  while (used.has(id)) {
    id = base + "-" + counter;
    counter += 1;
  }
  used.add(id);
  return id;
}

function purlFor(name: string, version: string): string {
  if (name.startsWith("@")) {
    const [scope, packageName] = name.slice(1).split("/");
    return `pkg:npm/%40${encodeURIComponent(scope ?? "")}/${encodeURIComponent(packageName ?? "")}@${encodeURIComponent(version)}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function registryTarball(name: string, version: string): string {
  const tarballName = name.startsWith("@") ? (name.split("/")[1] ?? name) : name;
  return `https://registry.npmjs.org/${name}/-/${tarballName}-${version}.tgz`;
}

function checksumFromIntegrity(integrity: string | undefined): { algorithm: string; checksumValue: string } | undefined {
  if (!integrity) return undefined;
  const match = /^([a-z0-9]+)-([A-Za-z0-9+/=]+)$/.exec(integrity.trim().split(/\s+/)[0] ?? "");
  if (!match) return undefined;
  const algorithms: Record<string, string> = { sha512: "SHA512", sha256: "SHA256", sha1: "SHA1", md5: "MD5" };
  const algorithm = algorithms[match[1] ?? ""];
  if (!algorithm) return undefined;
  const hex = Buffer.from(match[2] ?? "", "base64").toString("hex");
  if (hex.length === 0) return undefined;
  return { algorithm, checksumValue: hex };
}

function repositorySlug(manifest: Manifest): string {
  const url = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  const match = url ? /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[#?].*)?$/.exec(url) : null;
  return match ? `${match[1]}/${match[2]}` : "Zhuocheng-Lang/pi-async-shell";
}

function rootCopyright(manifest: Manifest): string {
  const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
  return author ? "Copyright (c) 2026 " + author : "NOASSERTION";
}

function defaultCreated(): string {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  if (epoch && /^\d+$/.test(epoch)) {
    return new Date(Number(epoch) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function generateSbom(root = ROOT, created = defaultCreated()): SpdxDocument {
  const manifest = loadManifest(root);
  const lockfile = loadLockfile(root);
  const snapshots = lockfile.snapshots ?? {};
  const importer = lockfile.importers?.["."] ?? {};

  const seen = new Set<string>();
  const rawEdges: RawEdge[] = [];
  const stack: string[] = [];

  const visit = (name: string, ref: string | undefined, from: string | undefined, kind: EdgeKind): void => {
    if (!ref) throw new Error(`pnpm-lock.yaml has no version for ${name}`);
    if (ref.startsWith("runtime:") || ref.startsWith("link:")) return;
    const key = snapshotKeyFor(snapshots, name, ref);
    if (!key) throw new Error(`pnpm-lock.yaml cannot resolve ${name}@${ref}${from ? ` from ${from}` : ""}`);
    rawEdges.push({ from, to: key, kind });
    if (!seen.has(key)) {
      seen.add(key);
      stack.push(key);
    }
  };

  for (const [name, dependency] of Object.entries(importer.dependencies ?? {})) {
    visit(name, refVersion(dependency), undefined, "runtime");
  }
  for (const [name, dependency] of Object.entries(importer.devDependencies ?? {})) {
    visit(name, refVersion(dependency), undefined, "dev");
  }
  for (const [name, dependency] of Object.entries(importer.optionalDependencies ?? {})) {
    visit(name, refVersion(dependency), undefined, "optional");
  }

  while (stack.length > 0) {
    const key = stack.pop();
    if (!key) continue;
    const snapshot = snapshots[key] ?? {};
    for (const [name, dependency] of Object.entries(snapshot.dependencies ?? {})) {
      visit(name, refVersion(dependency), key, "transitive");
    }
    for (const [name, dependency] of Object.entries(snapshot.optionalDependencies ?? {})) {
      visit(name, refVersion(dependency), key, "transitive-optional");
    }
  }

  const usedIds = new Set<string>(["SPDXRef-DOCUMENT"]);
  const rootId = spdxIdFor(manifest.name, usedIds);
  const snapshotBaseKeys = [...seen].map(baseKeyOf);
  const baseKeys = [...new Set(snapshotBaseKeys)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const baseToId = new Map<string, string>();
  for (const baseKey of baseKeys) baseToId.set(baseKey, spdxIdFor(baseKey, usedIds));

  const installedLicenses = collectInstalledLicenses(root);
  const rootLicense = normalizeLicense(manifest.license);
  const packages: SpdxPackage[] = [
    {
      SPDXID: rootId,
      name: manifest.name,
      versionInfo: manifest.version,
      downloadLocation: registryTarball(manifest.name, manifest.version),
      filesAnalyzed: false,
      licenseConcluded: rootLicense,
      licenseDeclared: rootLicense,
      copyrightText: rootCopyright(manifest),
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
      externalRefs: [
        {
          referenceCategory: "PACKAGE-MANAGER",
          referenceType: "purl",
          referenceLocator: purlFor(manifest.name, manifest.version),
        },
      ],
    },
  ];

  for (const baseKey of baseKeys) {
    const { name, version } = splitPackageKey(baseKey);
    const id = baseToId.get(baseKey) ?? "";
    const license = installedLicenses.get(baseKey) ?? "NOASSERTION";
    const checksum = checksumFromIntegrity(lockfile.packages?.[baseKey]?.resolution?.integrity);
    packages.push({
      SPDXID: id,
      name,
      versionInfo: version,
      downloadLocation: registryTarball(name, version),
      filesAnalyzed: false,
      licenseConcluded: license,
      licenseDeclared: license,
      copyrightText: "NOASSERTION",
      ...(checksum ? { checksums: [checksum] } : {}),
      externalRefs: [
        {
          referenceCategory: "PACKAGE-MANAGER",
          referenceType: "purl",
          referenceLocator: purlFor(name, version),
        },
      ],
    });
  }

  const relationships = new Map<string, SpdxRelationship>();
  const addRelationship = (spdxElementId: string, relationshipType: string, relatedSpdxElement: string): void => {
    const relationship = { spdxElementId, relationshipType, relatedSpdxElement };
    relationships.set(`${spdxElementId}|${relationshipType}|${relatedSpdxElement}`, relationship);
  };
  addRelationship("SPDXRef-DOCUMENT", "DESCRIBES", rootId);
  for (const edge of rawEdges) {
    const parentId = edge.from ? baseToId.get(baseKeyOf(edge.from)) : rootId;
    const childId = baseToId.get(baseKeyOf(edge.to));
    if (!parentId || !childId) throw new Error("unmapped dependency edge: " + edge.to);
    if (edge.kind === "dev") addRelationship(childId, "DEV_DEPENDENCY_OF", parentId);
    else if (edge.kind === "optional" || edge.kind === "transitive-optional") {
      addRelationship(childId, "OPTIONAL_DEPENDENCY_OF", parentId);
    } else {
      addRelationship(parentId, "DEPENDS_ON", childId);
    }
  }
  const sortedRelationships = [...relationships.values()].sort((left, right) =>
    `${left.spdxElementId}|${left.relationshipType}|${left.relatedSpdxElement}`.localeCompare(
      `${right.spdxElementId}|${right.relationshipType}|${right.relatedSpdxElement}`,
    ),
  );

  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${manifest.name}-${manifest.version}`,
    documentNamespace: `https://github.com/${repositorySlug(manifest)}/spdx/${manifest.name}-${manifest.version}`,
    creationInfo: {
      created,
      creators: [`Tool: pi-async-shell-sbom-${manifest.version}`, "Organization: Zhuocheng-Lang"],
    },
    documentDescribes: [rootId],
    packages,
    relationships: sortedRelationships,
  };
}

function parseArguments(argv: string[]): { output?: string; created?: string } {
  const options: { output?: string; created?: string } = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--") continue;
    if (argument === "--output") {
      options.output = argv[index + 1];
      index += 1;
    } else if (argument.startsWith("--output=")) {
      options.output = argument.slice("--output=".length);
    } else if (argument === "--created") {
      options.created = argv[index + 1];
      index += 1;
    } else if (argument.startsWith("--created=")) {
      options.created = argument.slice("--created=".length);
    } else {
      throw new Error("unknown argument: " + argument);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const manifest = loadManifest(ROOT);
    const output = resolve(ROOT, options.output ?? join("dist", `${manifest.name}-${manifest.version}.spdx.json`));
    const document = generateSbom(ROOT, options.created);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(document, null, 2) + "\n");
    console.log(`sbom: wrote ${output} (${document.packages.length} packages, ${document.relationships.length} relationships)`);
  } catch (error) {
    console.error("sbom: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
