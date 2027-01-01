#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

/**
 * Official SemVer 2.0.0 regular expression (strict: no leading `v`, no leading zeros on numeric parts).
 */
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const APP_VERSION_LINE_RE =
  /^(export\s+const\s+APP_VERSION\s*=\s*")([^"]+)(";)$/m;

export function isValidSemver(value) {
  return typeof value === "string" && SEMVER_RE.test(value);
}

/**
 * Compute the next SemVer version given `current` and `spec`
 * (`"patch"`, `"minor"`, `"major"`, or an explicit valid SemVer string).
 * Any prerelease/build metadata on `current` is stripped on keyword bumps.
 */
export function computeNextVersion(current, spec) {
  if (typeof current !== "string" || !SEMVER_RE.test(current)) {
    throw new Error(`Invalid current SemVer version: ${String(current)}`);
  }
  if (typeof spec !== "string" || spec.trim().length === 0) {
    throw new Error(
      "Version bump spec is required (patch, minor, major, or explicit SemVer X.Y.Z)",
    );
  }

  const normalized = spec.trim();
  const match = SEMVER_RE.exec(current);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (normalized === "patch") {
    return `${major}.${minor}.${patch + 1}`;
  }
  if (normalized === "minor") {
    return `${major}.${minor + 1}.0`;
  }
  if (normalized === "major") {
    return `${major + 1}.0.0`;
  }

  if (!SEMVER_RE.test(normalized)) {
    throw new Error(
      `Invalid version spec "${normalized}": expected patch, minor, major, or valid SemVer (e.g. 0.2.0)`,
    );
  }
  return normalized;
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function readCurrentVersion(rootDir = DEFAULT_REPO_ROOT) {
  const versionTsPath = path.join(rootDir, "shared", "version.ts");
  const raw = fs.readFileSync(versionTsPath, "utf8");
  const match = APP_VERSION_LINE_RE.exec(raw);
  if (!match) {
    throw new Error(
      `Could not find export const APP_VERSION = "..."; in ${versionTsPath}`,
    );
  }
  const version = match[2];
  if (!isValidSemver(version)) {
    throw new Error(
      `Invalid APP_VERSION "${version}" in ${versionTsPath}`,
    );
  }
  return version;
}

export function bumpVersionFiles(spec, options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_REPO_ROOT;
  const dryRun = options.dryRun === true;

  const currentVersion = readCurrentVersion(rootDir);
  const nextVersion = computeNextVersion(currentVersion, spec);
  const updates = [];

  // 1. shared/version.ts
  const versionTsRel = "shared/version.ts";
  const versionTsPath = path.join(rootDir, versionTsRel);
  const versionTsRaw = fs.readFileSync(versionTsPath, "utf8");
  if (!APP_VERSION_LINE_RE.test(versionTsRaw)) {
    throw new Error(`Could not locate APP_VERSION in ${versionTsPath}`);
  }
  const versionTsNext = versionTsRaw.replace(
    APP_VERSION_LINE_RE,
    `$1${nextVersion}$3`,
  );
  updates.push({
    file: versionTsRel,
    path: versionTsPath,
    changed: versionTsNext !== versionTsRaw,
    content: versionTsNext,
  });

  // 2. package.json & web/package.json
  for (const pkgRel of ["package.json", "web/package.json"]) {
    const pkgPath = path.join(rootDir, pkgRel);
    const pkgRaw = fs.readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(pkgRaw);
    const prev = pkg.version;
    pkg.version = nextVersion;
    const pkgNext = `${JSON.stringify(pkg, null, 2)}\n`;
    updates.push({
      file: pkgRel,
      path: pkgPath,
      changed: prev !== nextVersion || pkgNext !== pkgRaw,
      content: pkgNext,
    });
  }

  // 3. Optional lockfiles (package-lock.json & web/package-lock.json)
  for (const lockRel of ["package-lock.json", "web/package-lock.json"]) {
    const lockPath = path.join(rootDir, lockRel);
    if (!fs.existsSync(lockPath)) continue;
    const lockRaw = fs.readFileSync(lockPath, "utf8");
    const lock = JSON.parse(lockRaw);
    const prevTop = lock.version;
    const prevRootPkg =
      lock.packages &&
      typeof lock.packages === "object" &&
      lock.packages[""] &&
      typeof lock.packages[""] === "object"
        ? lock.packages[""].version
        : undefined;

    lock.version = nextVersion;
    if (
      lock.packages &&
      typeof lock.packages === "object" &&
      lock.packages[""] &&
      typeof lock.packages[""] === "object"
    ) {
      lock.packages[""].version = nextVersion;
    }

    const lockNext = `${JSON.stringify(lock, null, 2)}\n`;
    updates.push({
      file: lockRel,
      path: lockPath,
      changed:
        prevTop !== nextVersion ||
        (prevRootPkg !== undefined && prevRootPkg !== nextVersion) ||
        lockNext !== lockRaw,
      content: lockNext,
    });
  }

  if (!dryRun) {
    for (const item of updates) {
      if (item.changed) {
        writeFileAtomic(item.path, item.content);
      }
    }
  }

  return {
    currentVersion,
    nextVersion,
    dryRun,
    files: updates.map((u) => ({ file: u.file, changed: u.changed })),
  };
}

export function parseCliArgs(argv) {
  let dryRun = false;
  let help = false;
  let spec = null;

  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-n") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (spec === null) {
      spec = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  return { spec, dryRun, help };
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/bump-version.mjs <patch|minor|major|X.Y.Z> [--dry-run]",
      "",
      "Updates APP_VERSION in shared/version.ts, package.json, web/package.json,",
      "and top-level/root package entries in package-lock.json & web/package-lock.json",
      "(when present).",
      "",
      "Examples:",
      "  npm run version:bump -- patch",
      "  npm run version:bump -- minor --dry-run",
      "  npm run version:bump -- 1.0.0",
    ].join("\n"),
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { spec, dryRun, help } = parseCliArgs(process.argv.slice(2));
    if (help || !spec) {
      printUsage();
      process.exit(help ? 0 : 1);
    }

    const result = bumpVersionFiles(spec, { dryRun });
    const modeLabel = result.dryRun ? " (dry-run)" : "";
    console.log(
      `[version:bump]${modeLabel} ${result.currentVersion} -> ${result.nextVersion}`,
    );
    for (const f of result.files) {
      const status = f.changed
        ? result.dryRun
          ? "would update"
          : "updated"
        : "unchanged";
      console.log(`  - ${f.file}: ${status}`);
    }
  } catch (err) {
    console.error(
      `[version:bump] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
