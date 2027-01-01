#!/usr/bin/env node
/**
 * Hardened non-destructive SSH staging helper for polydash containers.
 *
 * Security & safety invariants:
 * - Strict CLI parsing: `--help` / `-h` exits 0 without touching disk;
 *   unknown flags, unexpected positional args, or missing `--target` (in live
 *   mode) exit 2 without touching disk.
 * - Never writes to or wipes `/root/.ssh`, and never empties or overwrites a
 *   pre-existing non-empty target directory.
 * - Demo mode short-circuit (POLYDASH_DEMO=1|true|yes skips staging completely).
 * - Validates source directory, optional NVIDIA Sync key, and empty target
 *   directory BEFORE writing any file.
 * - Writes a run-specific `.polydash-staged` sentinel inside the fresh ephemeral
 *   target directory and cleans up all staged files automatically on failure so
 *   zero keys are leaked.
 * - Unlimited-depth cycle-safe recursive copy & Include traversal (no depth-4 cap).
 * - Proper SSH directive tokenization supporting quoted paths with spaces.
 * - Strict symlink rejection & outside-root directive sanitization.
 * - Appends a scoped `Host *` fallback block pointing OpenSSH at staged
 *   `known_hosts` and staged default keys so OpenSSH never touches `/root/.ssh`.
 * - Real alias validation from staged SSH configs + config/nodes.json via `ssh -G`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const STAGE_SENTINEL_FILENAME = '.polydash-staged';

const PUBLIC_FILE_RE = /^(?:known_hosts(?:\..+)?|authorized_keys|.*\.pub)$/;
const SKIP_STAGE_FILE_RE = /^(?:\.DS_Store|mux.*|cm-.*|control-.*|.*\.sock)$/;
const MACOS_USER_SSH_RE = /^(?:\/(?:Users|home)\/[^/\s"'#]+\/\.ssh\/|~\/\.ssh\/)(.+)$/;
const NVSYNC_KEY_RE =
  /^(?:\/Users\/[^/\s"'#]+|~)\/Library\/Application(?:\\ )? Support\/NVIDIA\/Sync\/config\/nvsync\.key$/i;

const DEFAULT_IDENTITY_FILES = [
  'id_ed25519',
  'id_ecdsa',
  'id_rsa',
  'id_ed25519_sk',
  'id_ecdsa_sk',
];

const BOUNDED_PATH_DIRECTIVES = new Set([
  'identityfile',
  'certificatefile',
  'userknownhostsfile',
]);

const USAGE_TEXT = `Usage: stage-ssh.mjs --target <empty-dir> [OPTIONS]

Stage mounted SSH credentials into a freshly created empty ephemeral directory.
Never modifies or wipes /root/.ssh or any pre-existing non-empty directory.

Options:
  --source <dir>         Source SSH directory (default: /mnt/ssh)
  --target <dir>         Fresh/empty destination directory (required in live mode)
  --nodes-config <path>  Optional nodes.json for alias validation (default: /app/config/nodes.json)
  --nvsync <path>        Optional NVIDIA Sync key path (repeatable)
  --ssh-binary <path>    SSH binary used for 'ssh -G' validation (default: ssh)
  --no-validate          Skip 'ssh -G' alias validation
  -h, --help             Show this help message and exit 0 without touching disk
`;

export function isTruthyFlag(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

/**
 * Strictly parse CLI arguments without touching the filesystem.
 * Returns `{ help, options, error }`.
 */
export function parseCliArgs(argv) {
  const options = {};
  const nvsyncCandidates = [];
  let hasExplicitNvsync = false;

  const consumeValue = (flag, inlineValue, idx) => {
    if (inlineValue !== undefined) {
      if (inlineValue.length === 0) {
        return { error: `Option ${flag} requires a non-empty value` };
      }
      return { value: inlineValue, nextIdx: idx };
    }
    if (idx + 1 >= argv.length) {
      return { error: `Option ${flag} requires a value` };
    }
    const next = argv[idx + 1];
    if (typeof next !== 'string' || next.length === 0 || next.startsWith('-')) {
      return { error: `Option ${flag} requires a value` };
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '-h' || arg === '--help') {
      return { help: true, options: {}, error: null };
    }

    if (!arg.startsWith('-')) {
      return {
        help: false,
        options: {},
        error: `Unexpected positional argument: ${arg}`,
      };
    }

    if (arg === '--no-validate') {
      options.validateWithSsh = false;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    if (flag === '--source' || flag === '--source-dir') {
      const res = consumeValue(flag, inlineValue, i);
      if (res.error) return { help: false, options: {}, error: res.error };
      options.sourceDir = res.value;
      i = res.nextIdx;
      continue;
    }

    if (flag === '--target' || flag === '--target-dir') {
      const res = consumeValue(flag, inlineValue, i);
      if (res.error) return { help: false, options: {}, error: res.error };
      options.targetDir = res.value;
      i = res.nextIdx;
      continue;
    }

    if (flag === '--nodes-config') {
      const res = consumeValue(flag, inlineValue, i);
      if (res.error) return { help: false, options: {}, error: res.error };
      options.nodesConfigPath = res.value;
      i = res.nextIdx;
      continue;
    }

    if (flag === '--nvsync') {
      const res = consumeValue(flag, inlineValue, i);
      if (res.error) return { help: false, options: {}, error: res.error };
      hasExplicitNvsync = true;
      nvsyncCandidates.push(res.value);
      i = res.nextIdx;
      continue;
    }

    if (flag === '--ssh-binary') {
      const res = consumeValue(flag, inlineValue, i);
      if (res.error) return { help: false, options: {}, error: res.error };
      options.sshBinary = res.value;
      i = res.nextIdx;
      continue;
    }

    return {
      help: false,
      options: {},
      error: `Unknown option: ${arg}`,
    };
  }

  if (hasExplicitNvsync) {
    options.nvsyncCandidates = nvsyncCandidates;
  }

  return { help: false, options, error: null };
}

/**
 * Tokenize SSH config argument strings while preserving double-quoted,
 * single-quoted, and backslash-escaped whitespace, and ignoring `#` comments
 * outside quotes.
 */
export function tokenizeSshArgs(input) {
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '#') {
      break;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length && /\s/.test(input[i + 1])) {
      current += input[i + 1];
      inToken = true;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Parse a single SSH config line into `{ indent, rawKeyword, keyword, args }`,
 * handling both `Keyword Value` and `Keyword=Value` forms.
 */
function parseDirectiveLine(line) {
  const indentMatch = line.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const trimmed = line.slice(indent.length);
  if (!trimmed || trimmed.startsWith('#')) {
    return null;
  }

  // Split keyword from remainder on first whitespace or `=`
  const kwMatch = trimmed.match(/^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+|$)(.*)$/);
  if (!kwMatch) {
    return null;
  }

  const rawKeyword = kwMatch[1];
  const rest = kwMatch[2] ?? '';
  return {
    indent,
    trimmed,
    rawKeyword,
    keyword: rawKeyword.toLowerCase(),
    args: tokenizeSshArgs(rest),
  };
}

function quoteIfNeeded(value) {
  if (/[\s"'#]/.test(value)) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

function isRelativeOutside(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function isLexicallyInsideRoot(candidateAbs, rootDir) {
  const resolved = path.resolve(candidateAbs);
  const rel = path.relative(rootDir, resolved);
  return rel !== '' && !isRelativeOutside(rel);
}

function resolveCanonicalPath(inputPath) {
  const abs = path.resolve(inputPath);
  const trailing = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        return abs;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        return abs;
      }
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isSameOrNestedPath(parentPath, childPath) {
  const rel = path.relative(parentPath, childPath);
  return rel === '' || !isRelativeOutside(rel);
}

function assertNonOverlappingDirs(sourceDir, targetDir) {
  const canonSource = resolveCanonicalPath(sourceDir);
  const canonTarget = resolveCanonicalPath(targetDir);
  if (canonSource === canonTarget) {
    throw new Error(
      `Refusing to stage SSH credentials: source and target directories are identical (${sourceDir})`,
    );
  }
  if (isSameOrNestedPath(canonSource, canonTarget)) {
    throw new Error(
      `Refusing to stage SSH credentials: target directory (${targetDir}) cannot be inside source directory (${sourceDir})`,
    );
  }
  if (isSameOrNestedPath(canonTarget, canonSource)) {
    throw new Error(
      `Refusing to stage SSH credentials: source directory (${sourceDir}) cannot be inside target directory (${targetDir})`,
    );
  }
}

function isRealPathInsideRoot(candidatePath, rootDir) {
  try {
    const lst = fs.lstatSync(candidatePath);
    if (lst.isSymbolicLink()) return false;
    const real = fs.realpathSync(candidatePath);
    return isLexicallyInsideRoot(real, rootDir);
  } catch {
    return false;
  }
}

function rewriteSshPath(rawToken, targetDir) {
  const nvsyncUnescaped = rawToken.replace(/\\ /g, ' ');
  if (NVSYNC_KEY_RE.test(nvsyncUnescaped)) {
    return {
      rewritten: path.join(targetDir, 'nvsync.key'),
      changed: true,
    };
  }

  const userSshMatch = rawToken.match(MACOS_USER_SSH_RE);
  if (userSshMatch) {
    return {
      rewritten: path.join(targetDir, userSshMatch[1]),
      changed: true,
    };
  }

  return { rewritten: rawToken, changed: false };
}

function resolveCandidateInsideRoot(rawToken, targetDir) {
  const { rewritten } = rewriteSshPath(rawToken, targetDir);

  // Reject un-rewritten tilde paths (e.g. `~/other/file` or `~otheruser/.ssh/...`)
  if (rewritten.startsWith('~')) {
    return { inside: false, resolved: rewritten };
  }

  const resolved = path.isAbsolute(rewritten)
    ? path.resolve(rewritten)
    : path.resolve(targetDir, rewritten);

  if (!isLexicallyInsideRoot(resolved, targetDir)) {
    return { inside: false, resolved };
  }

  return { inside: true, resolved };
}

function globSegmentToRegExp(segment) {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`);
}

/**
 * Safely expand an Include pattern confined strictly within `rootDir`,
 * rejecting symlinks and supporting quoted paths with spaces and arbitrary depth.
 */
function expandIncludePattern(resolvedPattern, rootDir, emitWarn) {
  if (!isLexicallyInsideRoot(resolvedPattern, rootDir)) {
    return { outsideRoot: true, matches: [] };
  }

  const rel = path.relative(rootDir, resolvedPattern);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  if (segments.length === 0) {
    return { outsideRoot: false, matches: [] };
  }

  const matches = [];

  function walk(currentDir, idx) {
    if (idx >= segments.length) return;
    const seg = segments[idx];
    const isLast = idx === segments.length - 1;
    const hasGlob = seg.includes('*') || seg.includes('?');

    if (!hasGlob) {
      const nextPath = path.join(currentDir, seg);
      let lst;
      try {
        lst = fs.lstatSync(nextPath);
      } catch {
        return;
      }
      if (lst.isSymbolicLink()) {
        emitWarn(`Rejected symlink in Include target: ${path.relative(rootDir, nextPath)}`);
        return;
      }
      if (isLast) {
        if (lst.isFile() && isRealPathInsideRoot(nextPath, rootDir)) {
          matches.push(fs.realpathSync(nextPath));
        }
      } else if (lst.isDirectory()) {
        walk(nextPath, idx + 1);
      }
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(currentDir);
    } catch {
      return;
    }
    const re = globSegmentToRegExp(seg);
    entries.sort();
    for (const name of entries) {
      if (!re.test(name)) continue;
      const nextPath = path.join(currentDir, name);
      let lst;
      try {
        lst = fs.lstatSync(nextPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        emitWarn(`Rejected symlink in Include glob match: ${path.relative(rootDir, nextPath)}`);
        continue;
      }
      if (isLast) {
        if (lst.isFile() && isRealPathInsideRoot(nextPath, rootDir)) {
          matches.push(fs.realpathSync(nextPath));
        }
      } else if (lst.isDirectory()) {
        walk(nextPath, idx + 1);
      }
    }
  }

  walk(rootDir, 0);
  return { outsideRoot: false, matches };
}

/**
 * Prepare a freshly created or verified-empty target directory without ever
 * deleting or overwriting any pre-existing files.
 */
function prepareEmptyTargetDir(dirPath) {
  let createdTargetDir = false;
  let lst = null;
  try {
    lst = fs.lstatSync(dirPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  if (lst) {
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`SSH staging target is not a real directory: ${dirPath}`);
    }
    const existingEntries = fs.readdirSync(dirPath);
    if (existingEntries.length > 0) {
      throw new Error(
        `Refusing to stage SSH credentials into non-empty target directory: ${dirPath}`,
      );
    }
  } else {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    createdTargetDir = true;
  }

  fs.chmodSync(dirPath, 0o700);
  const realTargetDir = fs.realpathSync(dirPath);
  return { realTargetDir, createdTargetDir };
}

function cleanupStagedTarget(realTargetDir, sentinelPath, createdTargetDir) {
  try {
    if (!fs.existsSync(sentinelPath)) return;
    if (createdTargetDir) {
      fs.rmSync(realTargetDir, { recursive: true, force: true });
      return;
    }
    for (const entry of fs.readdirSync(realTargetDir)) {
      fs.rmSync(path.join(realTargetDir, entry), { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup on failure
  }
}

function applyPermissionsRecursive(dirPath, chownToRoot) {
  if (chownToRoot) {
    fs.chownSync(dirPath, 0, 0);
  }
  fs.chmodSync(dirPath, 0o700);

  for (const entry of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      fs.unlinkSync(full);
      continue;
    }
    if (lst.isDirectory()) {
      applyPermissionsRecursive(full, chownToRoot);
    } else if (lst.isFile()) {
      if (chownToRoot) {
        fs.chownSync(full, 0, 0);
      }
      const mode = PUBLIC_FILE_RE.test(entry) ? 0o644 : 0o600;
      fs.chmodSync(full, mode);
    }
  }
}

function collectFilesRecursive(dirPath, rootDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath).sort();
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry);
    let lst;
    try {
      lst = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      collectFilesRecursive(full, rootDir, out);
    } else if (lst.isFile() && isRealPathInsideRoot(full, rootDir)) {
      out.push(fs.realpathSync(full));
    }
  }
}

function extractNodeSshHosts(nodesConfigPath, warnings) {
  if (!nodesConfigPath || !fs.existsSync(nodesConfigPath)) {
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(nodesConfigPath, 'utf8'));
    if (!Array.isArray(raw?.nodes)) return [];
    const hosts = [];
    for (const node of raw.nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.enabled === false) continue;
      if (node.connection === 'local' || node.isLocal === true) continue;
      if (typeof node.host !== 'string') continue;
      const trimmed = node.host.trim();
      if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) continue;
      hosts.push(trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed);
    }
    return hosts;
  } catch (err) {
    warnings.push(`Could not parse ${nodesConfigPath} for SSH alias validation: ${err.message}`);
    return [];
  }
}

function buildFallbackHostBlock(realTargetDir) {
  const lines = ['', '# polydash staged ephemeral defaults (keeps OpenSSH isolated from /root/.ssh)', 'Host *'];

  const knownHosts = [path.join(realTargetDir, 'known_hosts')];
  const knownHosts2 = path.join(realTargetDir, 'known_hosts2');
  if (fs.existsSync(knownHosts2) && !fs.lstatSync(knownHosts2).isSymbolicLink()) {
    knownHosts.push(knownHosts2);
  }
  lines.push(`  UserKnownHostsFile ${knownHosts.map(quoteIfNeeded).join(' ')}`);

  for (const keyName of DEFAULT_IDENTITY_FILES) {
    const keyPath = path.join(realTargetDir, keyName);
    if (fs.existsSync(keyPath)) {
      try {
        const lst = fs.lstatSync(keyPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          lines.push(`  IdentityFile ${quoteIfNeeded(keyPath)}`);
        }
      } catch {
        // ignore
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Stage mounted SSH credentials into a freshly created empty ephemeral target
 * directory with strict permissions, symlink rejection, cycle-safe
 * unlimited-depth Include handling, outside-root sanitization, automatic
 * cleanup on failure, and real alias validation via `ssh -G`.
 */
export function stageSsh(options = {}) {
  const env = options.env ?? process.env;
  const warnings = [];
  const logger = options.logger ?? {
    warn: (msg) => process.stderr.write(`[polydash-entrypoint] WARNING: ${msg}\n`),
    error: (msg) => process.stderr.write(`[polydash-entrypoint] ERROR: ${msg}\n`),
  };

  const emitWarn = (msg) => {
    warnings.push(msg);
    logger.warn?.(msg);
  };

  // Demo mode: completely skip SSH staging and never touch mounted credentials or targetDir
  if (isTruthyFlag(env.POLYDASH_DEMO)) {
    return {
      skipped: true,
      reason: 'demo',
      targetDir: null,
      sentinelPath: null,
      stagedFiles: [],
      normalizedConfigs: [],
      validatedAliases: [],
      warnings,
    };
  }

  if (typeof options.targetDir !== 'string' || !options.targetDir.trim()) {
    throw new Error(
      'Explicit empty targetDir is required (refusing to default to /root/.ssh)',
    );
  }

  const sourceDir = options.sourceDir ?? '/mnt/ssh';
  const targetDir = options.targetDir;
  const nvsyncCandidates = options.nvsyncCandidates ?? [
    '/mnt/nvsync/nvsync.key',
    '/mnt/nvsync.key',
  ];
  const nodesConfigPath = options.nodesConfigPath ?? '/app/config/nodes.json';
  const validateWithSsh = options.validateWithSsh ?? true;
  const sshBinary = options.sshBinary ?? 'ssh';
  const chownToRoot =
    options.chownToRoot ??
    (typeof process.getuid === 'function' && process.getuid() === 0);

  // Pre-validate sourceDir BEFORE touching targetDir
  let sourceExists = false;
  try {
    const srcRootStat = fs.lstatSync(sourceDir);
    if (srcRootStat.isSymbolicLink()) {
      throw new Error(`Symlink rejected for mounted SSH directory: ${sourceDir}`);
    }
    if (!srcRootStat.isDirectory()) {
      throw new Error(`Mounted SSH source is not a directory: ${sourceDir}`);
    }
    try {
      fs.accessSync(sourceDir, fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      throw new Error(`Mounted SSH source directory is not readable: ${sourceDir}`);
    }
    sourceExists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  // Reject equal or nested source/target directories BEFORE touching disk
  assertNonOverlappingDirs(sourceDir, targetDir);

  // Pre-validate optional NVIDIA Sync key candidates BEFORE touching targetDir
  let resolvedNvsyncSrc = null;
  for (const nvsyncSrc of nvsyncCandidates) {
    let lst;
    try {
      lst = fs.lstatSync(nvsyncSrc);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Symlink rejected for NVIDIA Sync key: ${nvsyncSrc}`);
    }
    if (lst.isFile()) {
      try {
        fs.accessSync(nvsyncSrc, fs.constants.R_OK);
      } catch {
        throw new Error(`NVIDIA Sync key is not readable: ${nvsyncSrc}`);
      }
      resolvedNvsyncSrc = nvsyncSrc;
      break;
    }
  }

  // Validate targetDir is newly created or already empty (NEVER wipe pre-existing files!)
  const { realTargetDir, createdTargetDir } = prepareEmptyTargetDir(targetDir);

  // Write run-specific sentinel marker strictly inside the fresh ephemeral targetDir
  const sentinelPath = path.join(realTargetDir, STAGE_SENTINEL_FILENAME);
  const sentinelPayload =
    JSON.stringify({
      runId: crypto.randomUUID(),
      pid: process.pid,
      stagedAt: new Date().toISOString(),
    }) + '\n';
  fs.writeFileSync(sentinelPath, sentinelPayload, { mode: 0o600, flag: 'wx' });

  const stagedFiles = [];

  try {
    // 1. Copy regular files recursively from sourceDir (no arbitrary depth cap, cycle-safe, reject symlinks)
    if (sourceExists) {
      const visitedDirs = new Set();

      function copyWalk(curSrc, relPrefix) {
        const st = fs.statSync(curSrc);
        const dirKey = `${st.dev}:${st.ino}`;
        if (visitedDirs.has(dirKey)) {
          emitWarn(`Skipping cyclic directory in ${sourceDir}: ${relPrefix || '.'}`);
          return;
        }
        visitedDirs.add(dirKey);

        const entries = fs.readdirSync(curSrc).sort();
        for (const name of entries) {
          if (name === STAGE_SENTINEL_FILENAME) continue;
          const srcPath = path.join(curSrc, name);
          const relPath = relPrefix ? path.join(relPrefix, name) : name;
          const lst = fs.lstatSync(srcPath);

          if (lst.isSymbolicLink()) {
            emitWarn(`Skipping symlink in ${sourceDir}: ${relPath}`);
            continue;
          }

          if (lst.isDirectory()) {
            const srcReal = fs.realpathSync(srcPath);
            if (isSameOrNestedPath(realTargetDir, srcReal) || isSameOrNestedPath(srcReal, realTargetDir)) {
              throw new Error(
                `Refusing to recurse into overlapping staging target directory: ${srcPath}`,
              );
            }
            const dstDir = path.join(realTargetDir, relPath);
            fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
            copyWalk(srcPath, relPath);
            continue;
          }

          if (!lst.isFile()) {
            continue;
          }

          if (SKIP_STAGE_FILE_RE.test(name)) {
            continue;
          }

          try {
            fs.accessSync(srcPath, fs.constants.R_OK);
          } catch {
            throw new Error(`Mounted SSH file is not readable: ${srcPath}`);
          }

          const dstPath = path.join(realTargetDir, relPath);
          fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
          fs.copyFileSync(srcPath, dstPath);
          stagedFiles.push(relPath);
        }
      }

      copyWalk(sourceDir, '');
    }

    // 2. Stage validated optional NVIDIA Sync key
    if (resolvedNvsyncSrc) {
      const dst = path.join(realTargetDir, 'nvsync.key');
      fs.copyFileSync(resolvedNvsyncSrc, dst);
      fs.chmodSync(dst, 0o600);
      stagedFiles.push('nvsync.key');
    }

    // 3. Enforce strict OpenSSH ownership & permissions
    applyPermissionsRecursive(realTargetDir, chownToRoot);

    // 4. Cycle-safe recursive normalization of config + Include files (unlimited depth)
    const queue = [];
    const seenConfigs = new Set();
    const normalizedConfigs = [];
    const discoveredAliases = new Set();

    function enqueueConfig(filePath) {
      if (!isRealPathInsideRoot(filePath, realTargetDir)) return;
      const real = fs.realpathSync(filePath);
      if (seenConfigs.has(real)) return;
      seenConfigs.add(real);
      queue.push(real);
    }

    const mainConfigPath = path.join(realTargetDir, 'config');
    if (fs.existsSync(mainConfigPath)) {
      enqueueConfig(mainConfigPath);
    }

    const configDDir = path.join(realTargetDir, 'config.d');
    if (fs.existsSync(configDDir) && !fs.lstatSync(configDDir).isSymbolicLink()) {
      const configDFiles = [];
      collectFilesRecursive(configDDir, realTargetDir, configDFiles);
      for (const file of configDFiles) {
        enqueueConfig(file);
      }
    }

    while (queue.length > 0) {
      const cfgPath = queue.shift();
      const relCfg = path.relative(realTargetDir, cfgPath);
      const rawContent = fs.readFileSync(cfgPath, 'utf8');
      const hasTrailingNewline = rawContent.endsWith('\n');
      const lines = rawContent.split(/\r?\n/);
      if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
      }

      const outLines = [];

      for (const line of lines) {
        const parsed = parseDirectiveLine(line);
        if (!parsed) {
          outLines.push(line);
          continue;
        }

        const { indent, trimmed, rawKeyword, keyword, args } = parsed;

        if (keyword === 'usekeychain') {
          outLines.push(`${indent}# ${trimmed} # disabled in Linux container`);
          continue;
        }

        if (keyword === 'host') {
          for (const pattern of args) {
            if (
              !pattern ||
              pattern.startsWith('!') ||
              pattern.includes('*') ||
              pattern.includes('?') ||
              pattern.startsWith('-')
            ) {
              continue;
            }
            discoveredAliases.add(pattern);
          }
          outLines.push(line);
          continue;
        }

        if (keyword === 'include') {
          const keptPatterns = [];
          for (const arg of args) {
            const check = resolveCandidateInsideRoot(arg, realTargetDir);
            if (!check.inside) {
              emitWarn(`Rejected outside-root Include in ${relCfg}: ${arg}`);
              continue;
            }
            const expanded = expandIncludePattern(check.resolved, realTargetDir, emitWarn);
            if (expanded.outsideRoot) {
              emitWarn(`Rejected outside-root Include in ${relCfg}: ${arg}`);
              continue;
            }
            for (const matched of expanded.matches) {
              enqueueConfig(matched);
            }
            keptPatterns.push(quoteIfNeeded(check.resolved));
          }
          if (keptPatterns.length === 0) {
            outLines.push(`${indent}# ${trimmed} # disabled: Include path outside SSH root`);
          } else {
            outLines.push(`${indent}${rawKeyword} ${keptPatterns.join(' ')}`);
          }
          continue;
        }

        if (BOUNDED_PATH_DIRECTIVES.has(keyword)) {
          const kept = [];
          for (const arg of args) {
            if (arg.toLowerCase() === 'none' || arg === '/dev/null') {
              kept.push(arg);
              continue;
            }
            const check = resolveCandidateInsideRoot(arg, realTargetDir);
            if (!check.inside) {
              emitWarn(`Rejected outside-root ${rawKeyword} in ${relCfg}: ${arg}`);
              continue;
            }
            if (fs.existsSync(check.resolved) && fs.lstatSync(check.resolved).isSymbolicLink()) {
              emitWarn(`Rejected symlink ${rawKeyword} in ${relCfg}: ${arg}`);
              continue;
            }
            kept.push(quoteIfNeeded(check.resolved));
          }
          if (kept.length === 0) {
            outLines.push(`${indent}# ${trimmed} # disabled: path outside SSH root`);
          } else {
            outLines.push(`${indent}${rawKeyword} ${kept.join(' ')}`);
          }
          continue;
        }

        if (keyword === 'controlpath' && args.length > 0) {
          const rewrittenArgs = args.map((arg) => {
            const { rewritten } = rewriteSshPath(arg, realTargetDir);
            return quoteIfNeeded(rewritten);
          });
          outLines.push(`${indent}${rawKeyword} ${rewrittenArgs.join(' ')}`);
          continue;
        }

        outLines.push(line);
      }

      const normalizedContent = outLines.join('\n') + (hasTrailingNewline ? '\n' : '');
      const tmpPath = `${cfgPath}.polydash.tmp.${process.pid}`;
      fs.writeFileSync(tmpPath, normalizedContent, { mode: 0o600 });
      fs.renameSync(tmpPath, cfgPath);
      if (chownToRoot) {
        fs.chownSync(cfgPath, 0, 0);
      }
      fs.chmodSync(cfgPath, 0o600);
      normalizedConfigs.push(relCfg);
    }

    // Ensure staged main config exists and includes isolated Host * fallbacks
    // so OpenSSH invoked via `-F <staged>/config` never touches `/root/.ssh`.
    const fallbackBlock = buildFallbackHostBlock(realTargetDir);
    const existingMain = fs.existsSync(mainConfigPath)
      ? fs.readFileSync(mainConfigPath, 'utf8')
      : '';
    const combinedMain =
      (existingMain ? (existingMain.endsWith('\n') ? existingMain : `${existingMain}\n`) : '') +
      fallbackBlock.trimStart();
    const tmpMain = `${mainConfigPath}.polydash.tmp.${process.pid}`;
    fs.writeFileSync(tmpMain, combinedMain, { mode: 0o600 });
    fs.renameSync(tmpMain, mainConfigPath);
    if (chownToRoot) {
      fs.chownSync(mainConfigPath, 0, 0);
    }
    fs.chmodSync(mainConfigPath, 0o600);

    // 5. Validate real aliases parsed from staged SSH configs + config/nodes.json via `ssh -G`
    const validatedAliases = [];
    if (validateWithSsh) {
      const nodeHosts = extractNodeSshHosts(nodesConfigPath, warnings);
      for (const h of nodeHosts) {
        discoveredAliases.add(h);
      }

      const aliasesToCheck = ['localhost'];
      for (const alias of discoveredAliases) {
        if (alias === 'localhost') continue;
        if (aliasesToCheck.length >= 51) break;
        aliasesToCheck.push(alias);
      }

      for (const alias of aliasesToCheck) {
        const sshArgs = ['-F', mainConfigPath, '-G', alias];
        try {
          execFileSync(sshBinary, sshArgs, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          validatedAliases.push(alias);
        } catch (err) {
          const stderrText =
            err && typeof err === 'object' && 'stderr' in err && err.stderr
              ? String(err.stderr).trim()
              : '';
          const detail = stderrText || (err instanceof Error ? err.message : String(err));
          throw new Error(
            `Staged SSH configuration failed validation (ssh -G ${alias}): ${detail}`,
          );
        }
      }
    }

    return {
      skipped: false,
      reason: null,
      targetDir: realTargetDir,
      sentinelPath,
      stagedFiles,
      normalizedConfigs,
      validatedAliases,
      warnings,
    };
  } catch (err) {
    cleanupStagedTarget(realTargetDir, sentinelPath, createdTargetDir);
    throw err;
  }
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(USAGE_TEXT);
    process.exit(0);
  }
  if (parsed.error) {
    process.stderr.write(`[polydash-entrypoint] ERROR: ${parsed.error}\n\n${USAGE_TEXT}`);
    process.exit(2);
  }
  if (!isTruthyFlag(process.env.POLYDASH_DEMO) && !parsed.options.targetDir) {
    process.stderr.write(
      `[polydash-entrypoint] ERROR: --target <empty-dir> is required in live mode\n\n${USAGE_TEXT}`,
    );
    process.exit(2);
  }
  try {
    stageSsh(parsed.options);
  } catch (err) {
    process.stderr.write(
      `[polydash-entrypoint] ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
