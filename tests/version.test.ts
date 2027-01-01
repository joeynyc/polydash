import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bumpVersionFiles,
  computeNextVersion,
  isValidSemver,
  parseCliArgs,
  readCurrentVersion,
} from "../scripts/bump-version.mjs";
import { createDemoCluster } from "../server/demoFixture.ts";
import { APP_VERSION } from "../shared/version.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function readJson(relPath: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8"),
  ) as Record<string, unknown>;
}

test("APP_VERSION is valid SemVer and matches all package manifests and lockfiles", () => {
  assert.equal(typeof APP_VERSION, "string");
  assert.equal(isValidSemver(APP_VERSION), true, `APP_VERSION "${APP_VERSION}" must be valid SemVer`);
  assert.equal(readCurrentVersion(REPO_ROOT), APP_VERSION);

  const rootPkg = readJson("package.json");
  assert.equal(rootPkg.version, APP_VERSION, "package.json version must match APP_VERSION");

  const webPkg = readJson("web/package.json");
  assert.equal(webPkg.version, APP_VERSION, "web/package.json version must match APP_VERSION");

  for (const lockRel of ["package-lock.json", "web/package-lock.json"]) {
    const lockPath = path.join(REPO_ROOT, lockRel);
    if (!fs.existsSync(lockPath)) continue;
    const lock = readJson(lockRel) as {
      version?: string;
      packages?: Record<string, { version?: string }>;
    };
    assert.equal(
      lock.version,
      APP_VERSION,
      `${lockRel} top-level version must match APP_VERSION`,
    );
    if (lock.packages && lock.packages[""]) {
      assert.equal(
        lock.packages[""].version,
        APP_VERSION,
        `${lockRel} packages[""].version must match APP_VERSION`,
      );
    }
  }
});

test("DemoClusterManager snapshot reports APP_VERSION", () => {
  const { clusterManager } = createDemoCluster();
  try {
    const snapshot = clusterManager.getLastSnapshot();
    assert.equal(snapshot.version, APP_VERSION);
  } finally {
    clusterManager.stop();
  }
});

test("computeNextVersion handles patch, minor, major, explicit SemVer, prerelease stripping, and rejects invalid inputs", () => {
  assert.equal(computeNextVersion("0.1.0", "patch"), "0.1.1");
  assert.equal(computeNextVersion("0.1.9", "patch"), "0.1.10");
  assert.equal(computeNextVersion("0.1.0", "minor"), "0.2.0");
  assert.equal(computeNextVersion("1.2.9", "minor"), "1.3.0");
  assert.equal(computeNextVersion("0.1.0", "major"), "1.0.0");
  assert.equal(computeNextVersion("1.2.9", "major"), "2.0.0");

  // Explicit SemVer (including prerelease and build metadata)
  assert.equal(computeNextVersion("0.1.0", "0.2.0"), "0.2.0");
  assert.equal(computeNextVersion("0.1.0", "1.0.0-rc.1"), "1.0.0-rc.1");
  assert.equal(computeNextVersion("0.1.0", "2.3.4+build.42"), "2.3.4+build.42");

  // Prerelease and build metadata stripping on keyword bumps
  assert.equal(computeNextVersion("0.1.0-beta.1", "patch"), "0.1.1");
  assert.equal(computeNextVersion("0.1.0-alpha.2+sha.abc", "minor"), "0.2.0");
  assert.equal(computeNextVersion("1.2.3-rc.1", "major"), "2.0.0");

  // Invalid specs
  for (const badSpec of [
    "",
    "   ",
    "v0.2.0",
    "0.2",
    "01.2.3",
    "0.01.0",
    "0.1.0.0",
    "1.2.-1",
    "next",
    "patchy",
  ]) {
    assert.throws(
      () => computeNextVersion("0.1.0", badSpec),
      /Invalid|required/i,
      `Expected spec "${badSpec}" to be rejected`,
    );
  }

  // Invalid current version
  assert.throws(
    () => computeNextVersion("v0.1.0", "patch"),
    /Invalid current SemVer/i,
  );
  assert.throws(
    () => computeNextVersion("0.1", "minor"),
    /Invalid current SemVer/i,
  );
});

test("parseCliArgs parses flags and positional spec cleanly", () => {
  assert.deepEqual(parseCliArgs(["patch"]), {
    spec: "patch",
    dryRun: false,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--dry-run", "minor"]), {
    spec: "minor",
    dryRun: true,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["0.2.0", "--dry-run"]), {
    spec: "0.2.0",
    dryRun: true,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--help"]), {
    spec: null,
    dryRun: false,
    help: true,
  });
  assert.throws(() => parseCliArgs(["--unknown"]), /Unknown option/i);
  assert.throws(() => parseCliArgs(["patch", "minor"]), /Unexpected extra/i);
});

test("bumpVersionFiles updates all version files atomically in an isolated temp repo and respects dryRun", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-ver-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "shared"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "web"), { recursive: true });

    const versionTsPath = path.join(tmpDir, "shared", "version.ts");
    const rootPkgPath = path.join(tmpDir, "package.json");
    const webPkgPath = path.join(tmpDir, "web", "package.json");
    const rootLockPath = path.join(tmpDir, "package-lock.json");

    fs.writeFileSync(
      versionTsPath,
      'export const APP_VERSION = "0.1.0";\n',
      "utf8",
    );
    fs.writeFileSync(
      rootPkgPath,
      `${JSON.stringify({ name: "polydash", version: "0.1.0" }, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      webPkgPath,
      `${JSON.stringify({ name: "polydash-web", version: "0.1.0" }, null, 2)}\n`,
      "utf8",
    );
    fs.writeFileSync(
      rootLockPath,
      `${JSON.stringify(
        {
          name: "polydash",
          version: "0.1.0",
          lockfileVersion: 3,
          packages: { "": { name: "polydash", version: "0.1.0" } },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    // Intentionally omit web/package-lock.json to verify missing lockfiles are skipped cleanly

    // Dry run must preview changes without writing
    const dryRes = bumpVersionFiles("minor", { rootDir: tmpDir, dryRun: true });
    assert.equal(dryRes.currentVersion, "0.1.0");
    assert.equal(dryRes.nextVersion, "0.2.0");
    assert.equal(dryRes.dryRun, true);
    assert.equal(readCurrentVersion(tmpDir), "0.1.0");
    assert.equal(
      (JSON.parse(fs.readFileSync(rootPkgPath, "utf8")) as { version: string }).version,
      "0.1.0",
    );

    // Real run writes all present files and skips absent web/package-lock.json
    const realRes = bumpVersionFiles("minor", { rootDir: tmpDir, dryRun: false });
    assert.equal(realRes.nextVersion, "0.2.0");
    assert.deepEqual(
      realRes.files.map((f) => f.file),
      ["shared/version.ts", "package.json", "web/package.json", "package-lock.json"],
    );
    assert.equal(readCurrentVersion(tmpDir), "0.2.0");
    assert.equal(
      (JSON.parse(fs.readFileSync(rootPkgPath, "utf8")) as { version: string }).version,
      "0.2.0",
    );
    assert.equal(
      (JSON.parse(fs.readFileSync(webPkgPath, "utf8")) as { version: string }).version,
      "0.2.0",
    );
    const updatedLock = JSON.parse(fs.readFileSync(rootLockPath, "utf8")) as {
      version: string;
      packages: Record<string, { version: string }>;
    };
    assert.equal(updatedLock.version, "0.2.0");
    assert.equal(updatedLock.packages[""].version, "0.2.0");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scripts/bump-version.mjs CLI supports --dry-run without modifying repo files", () => {
  const res = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts/bump-version.mjs"), "patch", "--dry-run"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `CLI --dry-run failed: ${res.stderr}`);
  const expectedNextPatch = computeNextVersion(APP_VERSION, "patch");
  assert.ok(
    res.stdout.includes(`${APP_VERSION} -> ${expectedNextPatch}`),
    `Expected dry-run output to include "${APP_VERSION} -> ${expectedNextPatch}", got: ${res.stdout}`,
  );
  assert.match(res.stdout, /would update/);
  assert.equal(readCurrentVersion(REPO_ROOT), APP_VERSION);
});
