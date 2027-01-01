import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  stageSsh,
  tokenizeSshArgs,
  isTruthyFlag,
  isSameOrNestedPath,
  parseCliArgs,
  STAGE_SENTINEL_FILENAME,
} from '../scripts/stage-ssh.mjs';
import { ActivityStore } from '../server/store/activityStore.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.sh',
  '.css',
  '.html',
  '.txt',
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage']);

const FORBIDDEN_TRACKED_PRIVATE_PATHS = new Set([
  'config/nodes.json',
  'config/history.json',
  'config/tokens.json',
  'config/activity.json',
  'config/energy.json',
  'config/comparisons.json',
  'config/power-calibration.json',
  'config/achievements.json',
  'config/pricing-cache.json',
  '.env',
]);

function isForbiddenPrivateStatePath(rel: string): boolean {
  if (FORBIDDEN_TRACKED_PRIVATE_PATHS.has(rel)) return true;
  if (rel.startsWith('.env') && rel !== '.env.example') return true;
  if (/\.(?:pem|key)$/i.test(rel)) return true;
  if (/^config\/.*\.(?:corrupt\.[^/]+|journal\.[^/]+|bak|tmp(?:\.[^/]+)?)$/.test(rel)) return true;
  return false;
}

function getTrackedReleaseManifest(): string[] | null {
  const gitCandidates = ['git', '/Library/Developer/CommandLineTools/usr/bin/git', '/opt/homebrew/bin/git'];
  for (const bin of gitCandidates) {
    try {
      const out = execFileSync(bin, ['ls-files', '-z'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const files = out.split('\0').filter((p) => p.length > 0);
      if (files.length > 0) return files;
    } catch {
      // Try next git candidate
    }
  }
  return null;
}

const ALLOWED_HOME_PLACEHOLDERS = new Set([
  'ops',
  'user',
  'username',
  'your-user',
  'you',
  'alice',
  'bob',
  'ubuntu',
  'admin',
  'runner',
  'root',
]);

function walkPublicationFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
    if (isForbiddenPrivateStatePath(rel) || rel === 'tsconfig.tsbuildinfo') continue;
    if (entry.isDirectory()) {
      walkPublicationFiles(full, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

interface HygieneRule {
  label: string;
  check: (content: string) => string[];
}

const GENERIC_PUBLIC_IDENTIFIERS = new Set([
  'localhost',
  'lucebox',
  'dgx',
  'dgxspark',
  'spark',
  'studio',
  'mini',
  'miniane',
  'workstation',
  'gpuworkstation',
  'localmac',
  'mac',
  'macstudio',
  'macmini',
  'macbook',
  'macbookpro',
  'macbookair',
  'applesilicon',
  'linuxgpu',
  'node',
  'server',
  'host',
  'cluster',
  'demo',
  'test',
  'example',
  ...ALLOWED_HOME_PLACEHOLDERS,
]);

function isGenericPublicIdentifier(val: string): boolean {
  const collapsed = val.trim().toLowerCase().replace(/\.local$/i, '').replace(/[-_.\s]+/g, '');
  if (!collapsed || collapsed.length < 4) return true;
  if (GENERIC_PUBLIC_IDENTIFIERS.has(collapsed)) return true;
  const noTrailingDigits = collapsed.replace(/\d+$/, '');
  if (noTrailingDigits && GENERIC_PUBLIC_IDENTIFIERS.has(noTrailingDigits)) return true;
  return false;
}

function isDocOrLoopbackIp(val: string): boolean {
  const v = val.trim().toLowerCase();
  return (
    v === '::1' ||
    v === '[::1]' ||
    v.startsWith('127.') ||
    v.startsWith('192.0.2.') ||
    v.startsWith('198.51.100.') ||
    v.startsWith('203.0.113.') ||
    v.startsWith('10.10.') ||
    v.startsWith('100.64.0.')
  );
}

function tokenizeIdentifier(raw: string): string[] {
  const cleaned = raw.trim().replace(/\.local$/i, '');
  return cleaned
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

function expandIdentifierVariants(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || isGenericPublicIdentifier(trimmed)) return [];
  const out = new Set<string>();
  const add = (candidate: string) => {
    const low = candidate.toLowerCase().trim();
    if (low.length >= 4 && !isGenericPublicIdentifier(low)) {
      out.add(low);
    }
  };

  add(trimmed);
  const noLocal = trimmed.replace(/\.local$/i, '');
  add(noLocal);

  const tokens = tokenizeIdentifier(trimmed);
  if (tokens.length > 0) {
    add(tokens.join(''));
    if (tokens.length > 1) {
      add(tokens.join('-'));
      add(tokens.join('_'));
      add(tokens.join(' '));
      add(tokens.join('.'));
    }
    if (tokens.length >= 2 && /^\d+$/.test(tokens[tokens.length - 1])) {
      const stem = tokens.slice(0, -1);
      const stemCollapsed = stem.join('');
      if (stemCollapsed.length >= 6 && !isGenericPublicIdentifier(stemCollapsed)) {
        add(stemCollapsed);
        if (stem.length > 1) {
          add(stem.join('-'));
          add(stem.join('_'));
          add(stem.join(' '));
          add(stem.join('.'));
        }
      }
    }
  }

  return [...out];
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildLiteralVariantRules(rawLiteral: string, label: string): HygieneRule[] {
  const trimmed = rawLiteral.trim();
  if (!trimmed) return [];
  const variants = expandIdentifierVariants(trimmed);
  const literals = variants.length > 0 ? variants : [trimmed.toLowerCase()];
  return [
    {
      label,
      check: (content) => {
        const lower = content.toLowerCase();
        return literals.some((v) => lower.includes(v)) ? ['<redacted-blocklist-match>'] : [];
      },
    },
  ];
}

function parseBlocklistEntries(entries: string[], labelPrefix: string): HygieneRule[] {
  const rules: HygieneRule[] = [];
  for (const rawEntry of entries) {
    const line = rawEntry.trim();
    if (!line || line.startsWith('#')) continue;
    const regexMatch = line.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexMatch) {
      const re = new RegExp(regexMatch[1], regexMatch[2].replace(/g/g, ''));
      rules.push({
        label: `${labelPrefix} regex ${line}`,
        check: (content) => (re.test(content) ? [line] : []),
      });
    } else {
      rules.push(...buildLiteralVariantRules(line, `${labelPrefix} literal`));
    }
  }
  return rules;
}

function loadOptionalBlocklist(blocklistPath: string | undefined): HygieneRule[] {
  if (!blocklistPath) return [];
  const raw = fs.readFileSync(blocklistPath, 'utf8');
  return parseBlocklistEntries(raw.split(/\r?\n/), 'blocklist');
}

function loadEnvBlocklist(rawEnvValue: string | undefined): HygieneRule[] {
  if (!rawEnvValue || !rawEnvValue.trim()) return [];
  const trimmed = rawEnvValue.trim();
  if (!trimmed.includes('\n') && !trimmed.includes(',') && fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
    return loadOptionalBlocklist(trimmed);
  }
  return parseBlocklistEntries(trimmed.split(/[\r\n,]+/), 'env-blocklist');
}

interface ShippedExampleInventoryTerms {
  exactVariants: Set<string>;
  shortUserTokens: Set<string>;
}

const DEFAULT_EXAMPLE_NODES_PATH = path.join(REPO_ROOT, 'config/nodes.example.json');

function loadShippedExampleInventoryTerms(
  exampleNodesPath: string = DEFAULT_EXAMPLE_NODES_PATH,
): ShippedExampleInventoryTerms {
  const exactVariants = new Set<string>();
  const shortUserTokens = new Set<string>();
  if (!fs.existsSync(exampleNodesPath)) {
    return { exactVariants, shortUserTokens };
  }
  let parsed: { nodes?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(fs.readFileSync(exampleNodesPath, 'utf8')) as {
      nodes?: Array<Record<string, unknown>>;
    };
  } catch {
    return { exactVariants, shortUserTokens };
  }
  if (!parsed || !Array.isArray(parsed.nodes)) {
    return { exactVariants, shortUserTokens };
  }

  const addIdentifierVariants = (rawVal: string) => {
    const val = rawVal.trim();
    if (!val) return;
    const lower = val.toLowerCase();
    exactVariants.add(lower);
    exactVariants.add(lower.replace(/\.local$/i, ''));
    for (const variant of expandIdentifierVariants(val)) {
      exactVariants.add(variant);
    }
    const tokens = tokenizeIdentifier(val);
    if (tokens.length > 0) {
      exactVariants.add(tokens.join(''));
      if (tokens.length > 1) {
        exactVariants.add(tokens.join('-'));
        exactVariants.add(tokens.join('_'));
        exactVariants.add(tokens.join(' '));
        exactVariants.add(tokens.join('.'));
      }
      if (tokens.length >= 2 && /^\d+$/.test(tokens[tokens.length - 1])) {
        const stem = tokens.slice(0, -1);
        exactVariants.add(stem.join(''));
        if (stem.length > 1) {
          exactVariants.add(stem.join('-'));
          exactVariants.add(stem.join('_'));
          exactVariants.add(stem.join(' '));
          exactVariants.add(stem.join('.'));
        }
      }
    }
  };

  for (const node of parsed.nodes) {
    if (!node || typeof node !== 'object') continue;
    for (const field of ['id', 'name', 'host', 'sshUser', 'lanIp', 'tailscaleIp', 'ringIp']) {
      const rawVal = node[field];
      if (typeof rawVal !== 'string') continue;
      const val = rawVal.trim();
      if (!val) continue;

      if (field === 'lanIp' || field === 'tailscaleIp' || field === 'ringIp' || /^\d+\.\d+\.\d+\.\d+$/.test(val)) {
        exactVariants.add(val.toLowerCase());
        continue;
      }

      if (field === 'sshUser') {
        const lowerUser = val.toLowerCase();
        exactVariants.add(lowerUser);
        shortUserTokens.add(lowerUser);
        continue;
      }

      addIdentifierVariants(val);
    }

    if (Array.isArray(node.tags)) {
      for (const rawTag of node.tags) {
        if (typeof rawTag !== 'string') continue;
        const tag = rawTag.trim();
        if (!tag) continue;
        addIdentifierVariants(tag);
        shortUserTokens.add(tag.toLowerCase());
      }
    }
  }

  return { exactVariants, shortUserTokens };
}

function loadLocalInventoryRules(
  nodesJsonPath: string,
  exampleNodesPath: string = DEFAULT_EXAMPLE_NODES_PATH,
): HygieneRule[] {
  if (!fs.existsSync(nodesJsonPath)) return [];
  let parsed: { nodes?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(fs.readFileSync(nodesJsonPath, 'utf8')) as {
      nodes?: Array<Record<string, unknown>>;
    };
  } catch {
    return [];
  }
  if (!parsed || !Array.isArray(parsed.nodes)) return [];

  const shippedExampleTerms = loadShippedExampleInventoryTerms(exampleNodesPath);
  const exactVariants = new Set<string>();
  const shortUserTokens = new Set<string>();

  for (const node of parsed.nodes) {
    if (!node || typeof node !== 'object') continue;
    for (const field of ['id', 'name', 'host', 'sshUser', 'lanIp', 'tailscaleIp', 'ringIp']) {
      const rawVal = node[field];
      if (typeof rawVal !== 'string') continue;
      const val = rawVal.trim();
      if (!val) continue;

      if (field === 'lanIp' || field === 'tailscaleIp' || field === 'ringIp' || /^\d+\.\d+\.\d+\.\d+$/.test(val)) {
        const lowerIp = val.toLowerCase();
        if (!isDocOrLoopbackIp(val) && !shippedExampleTerms.exactVariants.has(lowerIp)) {
          exactVariants.add(lowerIp);
        }
        continue;
      }

      if (field === 'sshUser') {
        const lowerUser = val.toLowerCase();
        if (
          ALLOWED_HOME_PLACEHOLDERS.has(lowerUser) ||
          lowerUser.length < 3 ||
          shippedExampleTerms.shortUserTokens.has(lowerUser) ||
          shippedExampleTerms.exactVariants.has(lowerUser)
        ) {
          continue;
        }
        if (lowerUser.length >= 6) {
          exactVariants.add(lowerUser);
        } else {
          shortUserTokens.add(lowerUser);
        }
        continue;
      }

      for (const variant of expandIdentifierVariants(val)) {
        if (!shippedExampleTerms.exactVariants.has(variant)) {
          exactVariants.add(variant);
        }
      }
    }
  }

  const rules: HygieneRule[] = [];
  if (exactVariants.size > 0) {
    const variantList = [...exactVariants];
    rules.push({
      label: 'local-inventory private label/host/IP',
      check: (content) => {
        const lower = content.toLowerCase();
        return variantList.some((v) => lower.includes(v)) ? ['<redacted-local-inventory-match>'] : [];
      },
    });
  }
  if (shortUserTokens.size > 0) {
    const userRegexes = [...shortUserTokens].map(
      (u) => new RegExp(`(?:^|[^a-z0-9])${escapeRegExpLiteral(u)}(?:[^a-z0-9]|$)`, 'i'),
    );
    rules.push({
      label: 'local-inventory private sshUser',
      check: (content) => (userRegexes.some((re) => re.test(content)) ? ['<redacted-local-inventory-user>'] : []),
    });
  }
  return rules;
}

function scanTextForHygieneViolations(
  content: string,
  extraRules: HygieneRule[] = [],
): string[] {
  const violations: string[] = [];

  // 1. Private RFC1918 IPv4 addresses (allow documented synthetic 10.10.x.x ring examples only)
  const rfc1918Re = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g;
  for (const m of content.matchAll(rfc1918Re)) {
    const ip = m[0];
    if (ip.startsWith('10.10.')) continue;
    violations.push(`RFC1918 private IP (${ip})`);
  }

  // 2. Real Tailscale / RFC 6598 CGNAT IPs outside synthetic 100.64.0.x documentation block
  const cgnatRe = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g;
  for (const m of content.matchAll(cgnatRe)) {
    const ip = m[0];
    if (ip.startsWith('100.64.0.')) continue;
    violations.push(`non-doc CGNAT/Tailscale IP (${ip})`);
  }

  // 3. Real macOS/Linux user home paths (/Users/<name> or /home/<name>) outside generic placeholders
  const homePathRe = /(?:^|[\s"'`(=:])(\/(?:Users|home)\/([A-Za-z][A-Za-z0-9._-]{0,63}))(?=[\s/"'`:),;]|$)/g;
  for (const m of content.matchAll(homePathRe)) {
    const full = m[1];
    const user = m[2];
    if (ALLOWED_HOME_PLACEHOLDERS.has(user.toLowerCase())) continue;
    violations.push(`user home path (${full})`);
  }

  // 4. PEM private key headers (constructed cleanly so this rule never trips on itself)
  const pemRe = new RegExp(`-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}`);
  if (pemRe.test(content)) {
    violations.push('PEM private key header');
  }

  // 5. Legacy brand env/storage prefix literals (constructed dynamically so this rule never trips on itself)
  const legacyBrandRe = new RegExp(
    `${['IVAN', 'DASH_'].join('')}|${['ivan', 'dash-'].join('')}`,
    'i',
  );
  if (legacyBrandRe.test(content)) {
    violations.push('legacy brand env/storage prefix literal');
  }

  // 6. Optional private blocklist (via POLYDASH_HYGIENE_BLOCKLIST_FILE)
  for (const rule of extraRules) {
    const matches = rule.check(content);
    if (matches.length > 0) {
      violations.push(rule.label);
    }
  }

  return [...new Set(violations)];
}

test('deploy scripts pass bash -n, normalize IPv6 publish specs, accept AUTH_READ=true|1|yes, and handle demo/path expansion', () => {
  const scripts = [
    path.join(REPO_ROOT, 'scripts/deploy-docker.sh'),
    path.join(REPO_ROOT, 'scripts/deploy-apple-container.sh'),
  ];

  const fakeHome = '/tmp/polydash-test-home';

  for (const script of scripts) {
    execFileSync('/bin/bash', ['-n', script], { cwd: REPO_ROOT });

    const out = execFileSync(
      '/bin/bash',
      [
        '-c',
        `export HOME="${fakeHome}"; source "$1"; ` +
          `printf 'bind=%s\\n' "$BIND_ADDR"; ` +
          `printf 'tilde_ssh=%s\\n' "$(expand_path '~/.ssh')"; ` +
          `printf 'tilde_only=%s\\n' "$(expand_path '~')"; ` +
          `printf 'abs_rel=%s\\n' "$(resolve_abs_path './config')"; ` +
          `printf 'pub_v4=%s\\n' "$(format_publish_spec '127.0.0.1' '5555')"; ` +
          `printf 'pub_v6_bare=%s\\n' "$(format_publish_spec '::1' '5555')"; ` +
          `printf 'pub_v6_bracket=%s\\n' "$(format_publish_spec '[::1]' '5555')"; ` +
          `printf 'pub_v6_any=%s\\n' "$(format_publish_spec '::' '5555')"; ` +
          `printf 'pub_v6_ula=%s\\n' "$(format_publish_spec 'fd00::1' '5555')"; ` +
          `printf 'probe_ula=%s\\n' "$(probe_host_for_bind 'fd00::1')"; ` +
          `printf 'truthy_1=%s\\n' "$(is_truthy '1' && echo yes || echo no)"; ` +
          `printf 'truthy_true=%s\\n' "$(is_truthy 'TRUE' && echo yes || echo no)"; ` +
          `printf 'truthy_yes=%s\\n' "$(is_truthy 'Yes' && echo yes || echo no)"; ` +
          `printf 'truthy_0=%s\\n' "$(is_truthy '0' && echo yes || echo no)"`,
        '--',
        script,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    const kv = Object.fromEntries(
      out
        .trim()
        .split('\n')
        .map((line) => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );

    const name = path.basename(script);
    assert.equal(kv.bind, '127.0.0.1', `${name} must default BIND_ADDR to 127.0.0.1`);
    assert.equal(kv.tilde_ssh, `${fakeHome}/.ssh`, `${name} must expand literal '~/.ssh'`);
    assert.equal(kv.tilde_only, fakeHome, `${name} must expand literal '~'`);
    assert.equal(path.isAbsolute(kv.abs_rel), true, `${name} must resolve relative paths`);
    assert.equal(kv.abs_rel.endsWith('/config'), true, `${name} must resolve ./config`);

    assert.equal(kv.pub_v4, '127.0.0.1:5555:5555');
    assert.equal(kv.pub_v6_bare, '[::1]:5555:5555');
    assert.equal(kv.pub_v6_bracket, '[::1]:5555:5555');
    assert.equal(kv.pub_v6_any, '[::]:5555:5555');
    assert.equal(kv.pub_v6_ula, '[fd00::1]:5555:5555');
    assert.equal(kv.probe_ula, '[fd00::1]');

    assert.equal(kv.truthy_1, 'yes');
    assert.equal(kv.truthy_true, 'yes');
    assert.equal(kv.truthy_yes, 'yes');
    assert.equal(kv.truthy_0, 'no');

    // Usage examples must retain generated tokens instead of passing an unsaved $(openssl rand ...) directly to --token
    const raw = fs.readFileSync(script, 'utf8');
    assert.doesNotMatch(raw, /--token\s+"\$\(openssl rand/, `${name} must not lose generated token in --token example`);
    assert.match(raw, /POLYDASH_READ_TOKEN/, `${name} must support POLYDASH_READ_TOKEN`);
    assert.match(raw, /POLYDASH_TRUST_PROXY/, `${name} must support POLYDASH_TRUST_PROXY`);
    assert.match(raw, /--trust-proxy/, `${name} must expose --trust-proxy flag`);
    assert.match(raw, /POLYDASH_OPENROUTER_PRICING/, `${name} must support POLYDASH_OPENROUTER_PRICING`);
    assert.match(raw, /--no-openrouter-pricing/, `${name} must expose --no-openrouter-pricing flag`);
    assert.match(raw, /Demo mode enabled: skipping/, `${name} must skip private mounts in demo mode`);
  }

  // Docker deploy script must mount /run/polydash-ssh as tmpfs and require tmpfs staging in live mode (P1-1)
  const dockerScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts/deploy-docker.sh'), 'utf8');
  assert.match(dockerScript, /--tmpfs "\/run\/polydash-ssh:rw,noexec,nosuid,nodev,size=16m,mode=0700"/);
  assert.match(dockerScript, /-e "POLYDASH_SSH_STAGE_ROOT=\/run\/polydash-ssh"/);
  assert.match(dockerScript, /-e "POLYDASH_REQUIRE_TMPFS_STAGING=1"/);
  assert.doesNotMatch(dockerScript, /--tmpfs "\/root\/\.ssh/);
});

test('deploy-apple-container.sh enforces complete launch settings, pinned image digest, and structured mount rw/ro verification (P2-1)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-apple-rb-'));
  try {
    const script = path.join(REPO_ROOT, 'scripts/deploy-apple-container.sh');
    const stateFile = path.join(tmpDir, 'apple-container-polydash.json');
    const digestOld = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    const digestLive = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
    const digestDrifted = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';

    const matchingInspect = JSON.stringify([
      {
        id: 'ctr-123',
        configuration: {
          image: { reference: 'polydash:old', descriptor: { digest: digestOld } },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_TOKEN=oldtok'] },
          mounts: [
            { source: '/tmp/cfg', destination: '/app/config', options: [] },
            { source: '/tmp/ssh', destination: '/mnt/ssh', options: ['ro'] },
          ],
        },
      },
    ]);

    // 1. Complete saved state matching complete live `container inspect` (with pinned digest + exact rw/ro mounts) -> verified: true
    const matchedOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; IMAGE="polydash:new"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `save_rollback_state "$2" "polydash:old" "127.0.0.1" "5555" run --detach --name polydash --cpus 2 --memory 1G --publish 127.0.0.1:5555:5555 --env "NODE_ENV=production" --env "POLYDASH_TOKEN=oldtok" --mount "type=virtiofs,source=/tmp/cfg,target=/app/config" --mount "type=virtiofs,source=/tmp/ssh,target=/mnt/ssh,readonly"; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        stateFile,
        matchingInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    const matched = JSON.parse(matchedOut) as {
      verified: boolean;
      source: string;
      image: string;
      imageDigest: string;
      bindAddr: string;
      hostPort: string;
      runArgs: string[];
      mismatchReasons: string[];
    };
    assert.equal(matched.verified, true);
    assert.equal(matched.source, 'saved+inspected');
    assert.equal(matched.image, 'polydash:old');
    assert.equal(matched.imageDigest, digestOld);
    assert.equal(matched.bindAddr, '127.0.0.1');
    assert.equal(matched.hostPort, '5555');
    assert.ok(matched.runArgs.includes('POLYDASH_TOKEN=oldtok'));
    assert.deepEqual(matched.mismatchReasons, []);

    const mode = fs.statSync(stateFile).mode & 0o777;
    assert.equal(mode, 0o600, 'rollback state file must be owner-only 0600');

    // 2. Partial inspect (image + CPUs ONLY, missing memory/publish/mounts/env) MUST return verified: false!
    const partialInspect = JSON.stringify([
      {
        id: 'ctr-partial',
        configuration: {
          image: { reference: 'polydash:old', descriptor: { digest: digestOld } },
          resources: { cpus: 2 },
        },
      },
    ]);
    const partialOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        path.join(tmpDir, 'nonexistent-state.json'),
        partialInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const partial = JSON.parse(partialOut) as { verified: boolean; reasons: string[] };
    assert.equal(partial.verified, false, 'partial inspect (image + CPUs only) MUST return verified: false');
    assert.ok(partial.reasons.some((r) => /publishedPorts/i.test(r)), 'must report missing publishedPorts');
    assert.ok(partial.reasons.some((r) => /mounts/i.test(r)), 'must report missing mounts');
    assert.ok(partial.reasons.some((r) => /environment/i.test(r)), 'must report missing environment');

    // 3. Complete inspect WITHOUT pinned digest/ID (mutable tag only) MUST return verified: false
    const unpinnedInspect = JSON.stringify([
      {
        id: 'ctr-unpinned',
        configuration: {
          image: { reference: 'polydash:latest' },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_DEMO=1'] },
          mounts: [],
        },
      },
    ]);
    const unpinnedOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        path.join(tmpDir, 'nonexistent-state.json'),
        unpinnedInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const unpinned = JSON.parse(unpinnedOut) as { verified: boolean; reasons: string[] };
    assert.equal(unpinned.verified, false, 'unpinned mutable tag without digest/ID must return verified: false');
    assert.ok(unpinned.reasons.some((r) => /immutable digest/i.test(r)));

    // 4. Mount read-only flag mismatch (saved has readonly on /mnt/ssh, live has rw options: []) MUST fail verification (verified: false)
    const roMismatchInspect = JSON.stringify([
      {
        id: 'ctr-123',
        configuration: {
          image: { reference: 'polydash:old', descriptor: { digest: digestOld } },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_TOKEN=oldtok'] },
          mounts: [
            { source: '/tmp/cfg', destination: '/app/config', options: [] },
            { source: '/tmp/ssh', destination: '/mnt/ssh', options: [] },
          ],
        },
      },
    ]);
    const roMismatchOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        stateFile,
        roMismatchInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const roMismatch = JSON.parse(roMismatchOut) as {
      verified: boolean;
      source: string;
      mismatchReasons: string[];
      reasons: string[];
    };
    assert.equal(roMismatch.verified, false, 'mount read-only flag mismatch MUST return verified: false');
    assert.equal(roMismatch.source, 'mismatch');
    assert.ok(
      roMismatch.mismatchReasons.some((r) => r.includes('readonly=true') && r.includes('readonly=false')),
      `expected readonly mismatch detail, got: ${JSON.stringify(roMismatch.mismatchReasons)}`,
    );

    // 5. Prefix-similar mount path (/tmp/cfg2 vs saved /tmp/cfg) MUST fail structured equality (no substring matching!)
    const prefixMismatchInspect = JSON.stringify([
      {
        id: 'ctr-123',
        configuration: {
          image: { reference: 'polydash:old', descriptor: { digest: digestOld } },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_TOKEN=oldtok'] },
          mounts: [
            { source: '/tmp/cfg2', destination: '/app/config', options: [] },
            { source: '/tmp/ssh', destination: '/mnt/ssh', options: ['ro'] },
          ],
        },
      },
    ]);
    const prefixOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        stateFile,
        prefixMismatchInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const prefixMismatch = JSON.parse(prefixOut) as { verified: boolean; mismatchReasons: string[] };
    assert.equal(prefixMismatch.verified, false, 'mount path prefix mismatch (/tmp/cfg vs /tmp/cfg2) must fail structured equality');
    assert.ok(prefixMismatch.mismatchReasons.length > 0);

    // 6. Complete live `container inspect` with no saved state -> verified: true, source: inspected
    const completeLiveInspect = JSON.stringify([
      {
        id: 'ctr-999',
        configuration: {
          image: { reference: 'polydash:actual-live', descriptor: { digest: digestLive } },
          resources: { cpus: 4, memoryInBytes: 2048 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 6666, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_TOKEN=livetok'] },
          mounts: [{ source: '/tmp/live-cfg', destination: '/app/config', options: [] }],
        },
      },
    ]);
    const completeLiveOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        path.join(tmpDir, 'no-saved-state.json'),
        completeLiveInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const completeLive = JSON.parse(completeLiveOut) as {
      verified: boolean;
      source: string;
      image: string;
      imageDigest: string;
      hostPort: string;
      runArgs: string[];
    };
    assert.equal(completeLive.verified, true);
    assert.equal(completeLive.source, 'inspected');
    assert.equal(completeLive.image, 'polydash:actual-live');
    assert.equal(completeLive.imageDigest, digestLive);
    assert.equal(completeLive.hostPort, '6666');
    assert.ok(completeLive.runArgs.includes('POLYDASH_TOKEN=livetok'));

    // 7. When `container inspect` fails, saved rollback state is NOT trusted as verified
    const unverifiedOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `source "$1"; ` +
          `CONTAINER_NAME="polydash"; ` +
          `container() { return 1; }; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        stateFile,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const unverified = JSON.parse(unverifiedOut) as {
      verified: boolean;
      source: string;
      reasons: string[];
    };
    assert.equal(unverified.verified, false);
    assert.equal(unverified.source, 'saved-unverified');
    assert.ok(unverified.reasons.length > 0);

    // 8. End-to-end `up` refuses replacement for partial inspect, ro mismatch, AND drifted mutable tag digest unless --force
    const mockBinDir = path.join(tmpDir, 'mock-bin');
    const callLog = path.join(tmpDir, 'container-calls.log');
    const inspectFixtureFile = path.join(tmpDir, 'mock-inspect.json');
    const imgInspectFixtureFile = path.join(tmpDir, 'mock-image-inspect.json');
    fs.mkdirSync(mockBinDir, { recursive: true });
    const mockContainer = path.join(mockBinDir, 'container');
    fs.writeFileSync(
      mockContainer,
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> "${callLog}"`,
        'case "$1" in',
        '  system) exit 0 ;;',
        '  list) echo "polydash"; exit 0 ;;',
        `  inspect) cat "${inspectFixtureFile}"; exit 0 ;;`,
        '  image)',
        '    if [ "$2" = "inspect" ]; then',
        '      if [ "$3" = "polydash:new" ]; then echo \'[{"descriptor":{"digest":"sha256:9999999999999999"}}]\'; exit 0; fi',
        `      if [ -f "${imgInspectFixtureFile}" ] && [ "$3" = "polydash:old" ]; then cat "${imgInspectFixtureFile}"; exit 0; fi`,
        '      exit 1',
        '    fi',
        '    exit 0 ;;',
        '  build|run|stop|delete) exit 0 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // 8a. Partial inspect (image + CPUs only) -> refused without --force
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(inspectFixtureFile, partialInspect);
    fs.writeFileSync(imgInspectFixtureFile, JSON.stringify([{ descriptor: { digest: digestOld } }]));
    const refusePartial = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: path.join(tmpDir, 'empty-state'),
        },
      },
    );
    assert.notEqual(refusePartial.status, 0, 'up must refuse replacement when inspect is partial (image + CPUs only)');
    assert.match(refusePartial.stderr, /Refusing to stop\/delete running container/);
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /^(stop|delete) /m);

    // 8b. Mount readonly flag mismatch against saved rollback state -> refused without --force
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(inspectFixtureFile, roMismatchInspect);
    const refuseRoMismatch = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: tmpDir,
        },
      },
    );
    assert.notEqual(refuseRoMismatch.status, 0, 'up must refuse replacement when mount readonly flag mismatches saved state');
    assert.match(refuseRoMismatch.stderr, /readonly=true.*readonly=false/);
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /^(stop|delete) /m);

    // 8c. Drifted local mutable tag digest -> refused without --force
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(inspectFixtureFile, matchingInspect);
    fs.writeFileSync(imgInspectFixtureFile, JSON.stringify([{ descriptor: { digest: digestDrifted } }]));
    const refuseDrifted = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: tmpDir,
        },
      },
    );
    assert.notEqual(refuseDrifted.status, 0, 'up must refuse replacement when mutable tag digest drifted from running container');
    assert.match(refuseDrifted.stderr, /drifted/i);
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /^(stop|delete) /m);

    // 9. Passing --force + --trust-proxy overrides rollback gate and passes POLYDASH_TRUST_PROXY=1 (P2-1, P2-3)
    fs.writeFileSync(callLog, '');
    const mockCurl = path.join(mockBinDir, 'curl');
    fs.writeFileSync(mockCurl, '#!/bin/sh\necho \'{"ok":true}\'\nexit 0\n', { mode: 0o755 });
    const forceRes = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--force', '--trust-proxy', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: tmpDir,
        },
      },
    );
    assert.equal(forceRes.status, 0, `expected --force override to succeed, stderr: ${forceRes.stderr}`);
    assert.match(forceRes.stderr, /--force specified: replacing running container/);
    const callsWithForce = fs.readFileSync(callLog, 'utf8');
    assert.match(callsWithForce, /^stop polydash$/m);
    assert.match(callsWithForce, /^delete polydash$/m);
    assert.match(callsWithForce, /--env POLYDASH_TRUST_PROXY=1/, 'deploy-apple-container.sh --trust-proxy must pass POLYDASH_TRUST_PROXY=1');

    const raw = fs.readFileSync(script, 'utf8');
    assert.match(raw, /container "\$\{prev_run_args\[@\]\}" "\$prev_tag"/, 'rollback must replay prev_run_args with prev_tag');
    assert.match(raw, /--force/, 'deploy-apple-container.sh must support explicit --force override');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('docker-compose.yml and deploy-docker.sh align /run/polydash-ssh tmpfs staging, isolate demo, and wire POLYDASH_TRUST_PROXY (P1-1, P2-3)', () => {
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /\$\{PUBLISH_HOST:-127\.0\.0\.1\}:\$\{PORT:-5555\}:5555/);
  assert.match(compose, /POLYDASH_READ_TOKEN/);
  assert.match(compose, /POLYDASH_AUTH_READ/);
  assert.match(compose, /POLYDASH_PUBLIC_URL/);
  assert.match(compose, /POLYDASH_TRUST_PROXY:\s*\$\{POLYDASH_TRUST_PROXY:-\}/);
  assert.match(compose, /POLYDASH_OPENROUTER_PRICING:\s*\$\{POLYDASH_OPENROUTER_PRICING:-\}/);
  assert.match(compose, /POLYDASH_SSH_STAGE_ROOT:\s*\/run\/polydash-ssh/);
  assert.match(compose, /POLYDASH_REQUIRE_TMPFS_STAGING:\s*"1"/);
  assert.match(compose, /tmpfs:\s*\n\s*-\s*\/run\/polydash-ssh:rw,noexec,nosuid,nodev,size=16m,mode=0700/);
  assert.doesNotMatch(compose, /\/root\/\.ssh/, 'docker-compose.yml must not mount tmpfs at unused /root/.ssh');

  // Extract polydash-demo service block and verify it has ZERO private mounts and wires POLYDASH_TRUST_PROXY + POLYDASH_OPENROUTER_PRICING
  const demoIdx = compose.indexOf('  polydash-demo:');
  assert.ok(demoIdx > 0, 'docker-compose.yml must define an isolated polydash-demo service');
  const demoBlock = compose.slice(demoIdx);
  assert.match(demoBlock, /profiles:\s*\["demo"\]/);
  assert.match(demoBlock, /POLYDASH_DEMO:\s*"1"/);
  assert.match(demoBlock, /POLYDASH_TRUST_PROXY:\s*\$\{POLYDASH_TRUST_PROXY:-\}/);
  assert.match(demoBlock, /POLYDASH_OPENROUTER_PRICING:\s*\$\{POLYDASH_OPENROUTER_PRICING:-\}/);
  assert.doesNotMatch(demoBlock, /\/mnt\/ssh/, 'polydash-demo must NOT mount ~/.ssh');
  assert.doesNotMatch(demoBlock, /\/app\/config/, 'polydash-demo must NOT mount real ./config');

  // Verify deploy-docker.sh passes --tmpfs /run/polydash-ssh, POLYDASH_REQUIRE_TMPFS_STAGING=1, and POLYDASH_TRUST_PROXY=1 end-to-end
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-docker-cli-'));
  try {
    const mockBinDir = path.join(tmpDir, 'mock-bin');
    const callLog = path.join(tmpDir, 'docker-calls.log');
    const cfgDir = path.join(tmpDir, 'config');
    const sshDir = path.join(tmpDir, 'ssh');
    fs.mkdirSync(mockBinDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });

    fs.writeFileSync(
      path.join(mockBinDir, 'docker'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> "${callLog}"`,
        'case "$1" in',
        '  info|image|run|stop|rm|rename) exit 0 ;;',
        '  ps) exit 0 ;;',
        '  inspect) echo "true"; exit 0 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(mockBinDir, 'curl'), '#!/bin/sh\necho \'{"ok":true}\'\nexit 0\n', { mode: 0o755 });

    const res = spawnSync(
      '/bin/bash',
      [
        path.join(REPO_ROOT, 'scripts/deploy-docker.sh'),
        'up',
        '--no-build',
        '--trust-proxy',
        '--config-dir',
        cfgDir,
        '--ssh-dir',
        sshDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        },
      },
    );
    assert.equal(res.status, 0, `deploy-docker.sh mock run failed: ${res.stderr}`);
    const calls = fs.readFileSync(callLog, 'utf8');
    assert.match(calls, /--tmpfs \/run\/polydash-ssh:rw,noexec,nosuid,nodev,size=16m,mode=0700/);
    assert.match(calls, /-e POLYDASH_SSH_STAGE_ROOT=\/run\/polydash-ssh/);
    assert.match(calls, /-e POLYDASH_REQUIRE_TMPFS_STAGING=1/);
    assert.match(calls, /-e POLYDASH_TRUST_PROXY=1/);

    // Verify POLYDASH_OPENROUTER_PRICING=0 env forwarding AND --no-openrouter-pricing flag (P2-3)
    fs.writeFileSync(callLog, '');
    const envOptOutRes = spawnSync(
      '/bin/bash',
      [
        path.join(REPO_ROOT, 'scripts/deploy-docker.sh'),
        'up',
        '--no-build',
        '--config-dir',
        cfgDir,
        '--ssh-dir',
        sshDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_OPENROUTER_PRICING: '0',
        },
      },
    );
    assert.equal(envOptOutRes.status, 0, `deploy-docker.sh env opt-out failed: ${envOptOutRes.stderr}`);
    assert.match(fs.readFileSync(callLog, 'utf8'), /-e POLYDASH_OPENROUTER_PRICING=0/);

    fs.writeFileSync(callLog, '');
    const flagOptOutRes = spawnSync(
      '/bin/bash',
      [
        path.join(REPO_ROOT, 'scripts/deploy-docker.sh'),
        'up',
        '--no-build',
        '--no-openrouter-pricing',
        '--config-dir',
        cfgDir,
        '--ssh-dir',
        sshDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_OPENROUTER_PRICING: '',
        },
      },
    );
    assert.equal(flagOptOutRes.status, 0, `deploy-docker.sh flag opt-out failed: ${flagOptOutRes.stderr}`);
    assert.match(fs.readFileSync(callLog, 'utf8'), /-e POLYDASH_OPENROUTER_PRICING=0/);

    // Docs must document POLYDASH_TRUST_PROXY, POLYDASH_OPENROUTER_PRICING container opt-out, and trusted reverse-proxy isolation guidance
    const deployDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/deploy.md'), 'utf8');
    assert.match(deployDoc, /POLYDASH_TRUST_PROXY=1/);
    assert.match(deployDoc, /--trust-proxy/);
    assert.match(deployDoc, /POLYDASH_OPENROUTER_PRICING=0/);
    assert.match(deployDoc, /--no-openrouter-pricing/);
    assert.match(deployDoc, /\/run\/polydash-ssh/);
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.match(readme, /POLYDASH_TRUST_PROXY/);
    assert.match(readme, /--no-openrouter-pricing/);
    assert.match(readme, /redirect: "error"/);
    // P3-2: README must attribute /run/polydash-ssh tmpfs enforcement to Docker and distinguish Apple Container
    const containerSectionIdx = readme.indexOf('## Container Deployment');
    assert.ok(containerSectionIdx >= 0);
    const containerSection = readme.slice(containerSectionIdx, containerSectionIdx + 1200);
    assert.match(containerSection, /Docker[\s\S]*\/run\/polydash-ssh[\s\S]*tmpfs/);
    assert.match(containerSection, /Apple Container[\s\S]*without Docker `tmpfs` enforcement/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deploy-apple-container.sh rejects empty local digest [{}] and unverified rollback tags absent --force (P2)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-apple-p2-'));
  try {
    const script = path.join(REPO_ROOT, 'scripts/deploy-apple-container.sh');
    const stateFile = path.join(tmpDir, 'apple-container-polydash.json');
    const digestOld = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    // 1. Direct helper check: inspect_image_digest must fail on [{}] and succeed on valid digest
    const emptyDigestRes = spawnSync(
      '/bin/bash',
      [
        '-c',
        `source "$1"; container() { if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then echo '[{}]'; return 0; fi; return 1; }; inspect_image_digest "example:latest"`,
        '--',
        script,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(emptyDigestRes.status, 0, 'inspect_image_digest must fail when container image inspect returns [{}]');
    assert.equal(emptyDigestRes.stdout.trim(), '', 'inspect_image_digest must not emit a digest for [{}]');

    const validDigestRes = spawnSync(
      '/bin/bash',
      [
        '-c',
        `source "$1"; container() { if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then echo '[{"descriptor":{"digest":"${digestOld.toUpperCase()}"}}]'; return 0; fi; return 1; }; inspect_image_digest "example:latest"`,
        '--',
        script,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(validDigestRes.status, 0);
    assert.equal(validDigestRes.stdout.trim(), digestOld);

    // 2. End-to-end up with running container using `example:latest` pinned to digestOld
    const liveInspect = JSON.stringify([
      {
        id: 'ctr-example',
        configuration: {
          image: { reference: 'example:latest', descriptor: { digest: digestOld } },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: { environment: ['NODE_ENV=production', 'POLYDASH_DEMO=1'] },
          mounts: [],
        },
      },
    ]);

    // Seed matching saved rollback state so ONLY image digest verification decides the gate
    execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `save_rollback_state "$2" "example:latest" "127.0.0.1" "5555" run --detach --name polydash --cpus 2 --memory 1G --publish 127.0.0.1:5555:5555 --env "NODE_ENV=production" --env "POLYDASH_DEMO=1"`,
        '--',
        script,
        stateFile,
        liveInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    const mockBinDir = path.join(tmpDir, 'mock-bin');
    const callLog = path.join(tmpDir, 'container-calls.log');
    const inspectFixtureFile = path.join(tmpDir, 'mock-inspect.json');
    const modeFile = path.join(tmpDir, 'mock-mode.txt');
    fs.mkdirSync(mockBinDir, { recursive: true });
    fs.writeFileSync(inspectFixtureFile, liveInspect);

    fs.writeFileSync(
      path.join(mockBinDir, 'container'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> "${callLog}"`,
        `MODE="$(cat "${modeFile}" 2>/dev/null || echo empty-local)"`,
        'case "$1" in',
        '  system) exit 0 ;;',
        '  list) echo "polydash"; exit 0 ;;',
        `  inspect) cat "${inspectFixtureFile}"; exit 0 ;;`,
        '  image)',
        '    if [ "$2" = "inspect" ]; then',
        '      if [ "$3" = "polydash:new" ]; then echo \'[{"descriptor":{"digest":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}]\'; exit 0; fi',
        '      case "$MODE" in',
        '        empty-local)',
        '          if [ "$3" = "example:latest" ]; then echo \'[{}]\'; exit 0; fi',
        '          exit 1 ;;',
        '        empty-all)',
        '          echo \'[{}]\'; exit 0 ;;',
        '        empty-rollback-tag)',
        `          if [ "$3" = "example:latest" ]; then echo '[{"descriptor":{"digest":"${digestOld}"}}]'; exit 0; fi`,
        '          case "$3" in *:prev-*) echo \'[{}]\'; exit 0 ;; esac',
        '          exit 1 ;;',
        '        valid-all)',
        `          if [ "$3" = "example:latest" ]; then echo '[{"descriptor":{"digest":"${digestOld}"}}]'; exit 0; fi`,
        `          case "$3" in *:prev-*) echo '[{"descriptor":{"digest":"${digestOld}"}}]'; exit 0 ;; esac`,
        '          exit 1 ;;',
        '      esac',
        '    fi',
        '    exit 0 ;;',
        '  build|run|stop|delete) exit 0 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(mockBinDir, 'curl'), '#!/bin/sh\necho \'{"ok":true}\'\nexit 0\n', { mode: 0o755 });

    const runUp = (extraArgs: string[] = []) =>
      spawnSync(
        '/bin/bash',
        [script, 'up', '--demo', '--no-build', '--image', 'polydash:new', ...extraArgs],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            POLYDASH_STATE_DIR: tmpDir,
          },
        },
      );

    // 2a. `container image inspect example:latest` returns `[{}]` -> MUST reject example:latest and refuse replacement absent --force!
    fs.writeFileSync(modeFile, 'empty-local');
    fs.writeFileSync(callLog, '');
    const emptyLocalRes = runUp();
    assert.notEqual(emptyLocalRes.status, 0, 'empty local digest [{}] must block replacement absent --force');
    assert.match(emptyLocalRes.stderr, /no verifiable digest/i);
    assert.match(emptyLocalRes.stderr, /Refusing to stop\/delete running container/);
    const emptyLocalCalls = fs.readFileSync(callLog, 'utf8');
    assert.doesNotMatch(emptyLocalCalls, /^image tag example:latest /m, 'must NEVER tag example:latest when local digest is empty');
    assert.doesNotMatch(emptyLocalCalls, /^(stop|delete) /m, 'must NEVER stop/delete running container when local digest is empty');

    // 2b. Even if immutable digest fallback inspect also returns `[{}]` -> MUST block replacement absent --force!
    fs.writeFileSync(modeFile, 'empty-all');
    fs.writeFileSync(callLog, '');
    const emptyAllRes = runUp();
    assert.notEqual(emptyAllRes.status, 0, 'empty digest [{}] on immutable fallback must also block replacement absent --force');
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /^(stop|delete) /m);

    // 2c. Valid `example:latest` digest, but rollback tag `polydash:prev-*` resolves to `[{}]` -> MUST block replacement absent --force!
    fs.writeFileSync(modeFile, 'empty-rollback-tag');
    fs.writeFileSync(callLog, '');
    const emptyRollbackRes = runUp();
    assert.notEqual(emptyRollbackRes.status, 0, 'unverifiable rollback tag digest [{}] must block replacement absent --force');
    assert.match(emptyRollbackRes.stderr, /did not resolve to a verifiable prior digest/i);
    assert.doesNotMatch(fs.readFileSync(callLog, 'utf8'), /^(stop|delete) /m);

    // 2d. Positive control: non-empty exact digest match on both `example:latest` and rollback tag -> succeeds without --force
    fs.writeFileSync(modeFile, 'valid-all');
    fs.writeFileSync(callLog, '');
    const validRes = runUp();
    assert.equal(validRes.status, 0, `expected verified non-empty digest replacement to succeed, stderr: ${validRes.stderr}`);
    const validCalls = fs.readFileSync(callLog, 'utf8');
    assert.match(validCalls, /^image tag example:latest polydash:prev-/m);
    assert.match(validCalls, /^stop polydash$/m);
    assert.match(validCalls, /^delete polydash$/m);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deploy-apple-container.sh forwards POLYDASH_OPENROUTER_PRICING=0, validates it in rollback state, and preserves it on rollback (P2-3)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-apple-or-pricing-'));
  try {
    const script = path.join(REPO_ROOT, 'scripts/deploy-apple-container.sh');
    const stateFile = path.join(tmpDir, 'apple-container-polydash.json');
    const digestOld = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
    const digestNew = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

    const optOutInspect = JSON.stringify([
      {
        id: 'ctr-or-optout',
        configuration: {
          image: { reference: 'polydash:old', descriptor: { digest: digestOld } },
          resources: { cpus: 2, memoryInBytes: 1024 * 1024 * 1024 },
          publishedPorts: [{ hostAddress: '127.0.0.1', hostPort: 5555, containerPort: 5555 }],
          initProcess: {
            environment: [
              'NODE_ENV=production',
              'BIND_HOST=0.0.0.0',
              'PORT=5555',
              'POLYDASH_OPENROUTER_PRICING=0',
              'POLYDASH_DEMO=1',
            ],
          },
          mounts: [],
        },
      },
    ]);

    // 1. Saved rollback state WITH POLYDASH_OPENROUTER_PRICING=0 matches live inspect -> verified: true
    const matchedOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `save_rollback_state "$2" "polydash:old" "127.0.0.1" "5555" run --detach --name polydash --cpus 2 --memory 1G --publish 127.0.0.1:5555:5555 --env "NODE_ENV=production" --env "BIND_HOST=0.0.0.0" --env "PORT=5555" --env "POLYDASH_OPENROUTER_PRICING=0" --env "POLYDASH_DEMO=1"; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        stateFile,
        optOutInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const matched = JSON.parse(matchedOut) as { verified: boolean; runArgs: string[]; mismatchReasons: string[] };
    assert.equal(matched.verified, true);
    assert.ok(matched.runArgs.includes('POLYDASH_OPENROUTER_PRICING=0'));
    assert.deepEqual(matched.mismatchReasons, []);

    // 2. Drift where live container has POLYDASH_OPENROUTER_PRICING=0 but saved rollback state omits it -> verified: false!
    const driftedStateFile = path.join(tmpDir, 'drifted-state.json');
    const driftedOut = execFileSync(
      '/bin/bash',
      [
        '-c',
        `INSPECT_JSON="$3"; source "$1"; CONTAINER_NAME="polydash"; ` +
          `container() { if [ "$1" = "inspect" ]; then printf '%s' "$INSPECT_JSON"; return 0; fi; return 1; }; ` +
          `save_rollback_state "$2" "polydash:old" "127.0.0.1" "5555" run --detach --name polydash --cpus 2 --memory 1G --publish 127.0.0.1:5555:5555 --env "NODE_ENV=production" --env "BIND_HOST=0.0.0.0" --env "PORT=5555" --env "POLYDASH_DEMO=1"; ` +
          `read_previous_container_spec "$2"`,
        '--',
        script,
        driftedStateFile,
        optOutInspect,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const drifted = JSON.parse(driftedOut) as { verified: boolean; mismatchReasons: string[] };
    assert.equal(drifted.verified, false);
    assert.ok(
      drifted.mismatchReasons.some((r) => r.includes('POLYDASH_OPENROUTER_PRICING')),
      `expected POLYDASH_OPENROUTER_PRICING mismatch, got: ${JSON.stringify(drifted.mismatchReasons)}`,
    );

    // 3. End-to-end: forward POLYDASH_OPENROUTER_PRICING=0 via env & --no-openrouter-pricing, AND preserve it on automatic rollback
    const mockBinDir = path.join(tmpDir, 'mock-bin');
    const callLog = path.join(tmpDir, 'container-calls.log');
    const runCounterFile = path.join(tmpDir, 'run-counter.txt');
    const failFirstRunFile = path.join(tmpDir, 'fail-first.txt');
    fs.mkdirSync(mockBinDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'inspect.json'), optOutInspect);

    fs.writeFileSync(
      path.join(mockBinDir, 'container'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> "${callLog}"`,
        'case "$1" in',
        '  system) exit 0 ;;',
        '  list)',
        `    if [ -f "${failFirstRunFile}" ]; then`,
        `      runs="$(cat "${runCounterFile}" 2>/dev/null || echo 0)"`,
        '      if [ "$runs" = "1" ] && [ "${2:-}" = "--quiet" ]; then exit 0; fi',
        '    fi',
        '    echo "polydash"; exit 0 ;;',
        `  inspect) cat "${path.join(tmpDir, 'inspect.json')}"; exit 0 ;;`,
        '  image)',
        '    if [ "$2" = "inspect" ]; then',
        `      if [ "$3" = "polydash:new" ]; then echo '[{"descriptor":{"digest":"${digestNew}"}}]'; exit 0; fi`,
        `      if [ "$3" = "polydash:old" ]; then echo '[{"descriptor":{"digest":"${digestOld}"}}]'; exit 0; fi`,
        `      case "$3" in *:prev-*) echo '[{"descriptor":{"digest":"${digestOld}"}}]'; exit 0 ;; esac`,
        '      exit 1',
        '    fi',
        '    exit 0 ;;',
        '  run)',
        `    runs="$(cat "${runCounterFile}" 2>/dev/null || echo 0)"`,
        '    runs=$((runs + 1))',
        `    printf '%s' "$runs" > "${runCounterFile}"`,
        '    exit 0 ;;',
        '  build|stop|delete|start) exit 0 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    fs.writeFileSync(
      path.join(mockBinDir, 'curl'),
      [
        '#!/usr/bin/env bash',
        `if [ -f "${failFirstRunFile}" ]; then`,
        `  runs="$(cat "${runCounterFile}" 2>/dev/null || echo 0)"`,
        '  if [ "$runs" = "1" ]; then exit 1; fi',
        'fi',
        'echo \'{"ok":true}\'',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // 3a. Forward POLYDASH_OPENROUTER_PRICING=0 via environment variable on fresh deploy
    const freshStateDir = path.join(tmpDir, 'fresh-state');
    fs.mkdirSync(freshStateDir, { recursive: true });
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(runCounterFile, '0');
    const envForward = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--force', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: freshStateDir,
          POLYDASH_OPENROUTER_PRICING: '0',
        },
      },
    );
    assert.equal(envForward.status, 0, `expected env forwarding deploy to succeed, stderr: ${envForward.stderr}`);
    assert.match(fs.readFileSync(callLog, 'utf8'), /--env POLYDASH_OPENROUTER_PRICING=0/);

    // 3b. Forward via --no-openrouter-pricing CLI flag
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(runCounterFile, '0');
    const flagForward = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--force', '--no-openrouter-pricing', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: freshStateDir,
          POLYDASH_OPENROUTER_PRICING: '',
        },
      },
    );
    assert.equal(flagForward.status, 0, `expected --no-openrouter-pricing deploy to succeed, stderr: ${flagForward.stderr}`);
    assert.match(fs.readFileSync(callLog, 'utf8'), /--env POLYDASH_OPENROUTER_PRICING=0/);

    // 3c. Replacement fails health -> automatic rollback replays prior launch args INCLUDING --env POLYDASH_OPENROUTER_PRICING=0!
    fs.writeFileSync(callLog, '');
    fs.writeFileSync(runCounterFile, '0');
    fs.writeFileSync(failFirstRunFile, '1');
    const rollbackRes = spawnSync(
      '/bin/bash',
      [script, 'up', '--demo', '--no-build', '--image', 'polydash:new'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${mockBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          POLYDASH_STATE_DIR: tmpDir,
          POLYDASH_OPENROUTER_PRICING: '',
        },
      },
    );
    assert.notEqual(rollbackRes.status, 0, 'failed replacement must exit non-zero after rolling back');
    assert.match(rollbackRes.stderr, /Rollback succeeded/);
    const rollbackCalls = fs.readFileSync(callLog, 'utf8');
    const runLines = rollbackCalls.split('\n').filter((line) => line.startsWith('run '));
    assert.equal(runLines.length, 2, `expected replacement run + rollback run, got: ${JSON.stringify(runLines)}`);
    assert.doesNotMatch(runLines[0], /POLYDASH_OPENROUTER_PRICING=0/, 'replacement run intentionally omitted opt-out');
    assert.match(runLines[1], /--env POLYDASH_OPENROUTER_PRICING=0/, 'rollback run MUST preserve prior POLYDASH_OPENROUTER_PRICING=0 opt-out');
    assert.match(runLines[1], /polydash:prev-/, 'rollback run must replay preserved prior image tag');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Dockerfile stages SSH under /run/polydash-ssh, enforces tmpfs when POLYDASH_REQUIRE_TMPFS_STAGING=1, and cleans up via traps (P0, P1-1)', () => {
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY --chmod=755 scripts\/stage-ssh\.mjs \/usr\/local\/lib\/polydash\/stage-ssh\.mjs/);
  assert.match(dockerfile, /mkdir -m 0700 -p \/run\/polydash-ssh/);
  assert.match(dockerfile, /POLYDASH_SSH_STAGE_ROOT=\/run\/polydash-ssh/);

  const sshWrapperMatch = dockerfile.match(
    /COPY --chmod=755 <<'EOF' \/usr\/local\/bin\/ssh\n([\s\S]*?)\nEOF/,
  );
  assert.ok(sshWrapperMatch, 'Dockerfile must install /usr/local/bin/ssh wrapper using POLYDASH_SSH_CONFIG');
  execFileSync('/bin/sh', ['-n'], { input: sshWrapperMatch[1] });
  assert.match(sshWrapperMatch[1], /POLYDASH_SSH_CONFIG/);

  const match = dockerfile.match(
    /COPY --chmod=755 <<'EOF' \/usr\/local\/bin\/polydash-entrypoint\.sh\n([\s\S]*?)\nEOF/,
  );
  assert.ok(match, 'Dockerfile must embed /usr/local/bin/polydash-entrypoint.sh');

  const entrypoint = match[1];
  execFileSync('/bin/sh', ['-n'], { input: entrypoint });

  assert.match(entrypoint, /is_truthy "\$\{POLYDASH_DEMO:-\}"/, 'entrypoint must skip SSH staging in demo mode');
  assert.match(entrypoint, /POLYDASH_SSH_STAGE_ROOT:-?\/run\/polydash-ssh/, 'entrypoint must default stage root to /run/polydash-ssh');
  assert.match(entrypoint, /POLYDASH_REQUIRE_TMPFS_STAGING/, 'entrypoint must support POLYDASH_REQUIRE_TMPFS_STAGING=1 enforcement');
  assert.match(entrypoint, /mktemp -d "\$\{resolved_stage_root\}\/run\.XXXXXX"/, 'entrypoint must create unique per-run ephemeral dir inside stage root');
  assert.match(entrypoint, /--source \/mnt\/ssh/);
  assert.match(entrypoint, /--target "\$\{resolved_ssh_dir\}"/);
  assert.match(entrypoint, /export HOME="\$\{STAGED_HOME\}"/);
  assert.match(entrypoint, /export POLYDASH_SSH_CONFIG="\$\{resolved_ssh_config\}"/);
  assert.doesNotMatch(entrypoint, /\/root\/\.ssh/, 'entrypoint must NEVER touch or wipe /root/.ssh');

  const trapIdx = entrypoint.indexOf("trap 'cleanup_ssh' EXIT");
  const mktempIdx = entrypoint.indexOf('mktemp -d');
  const stageIdx = entrypoint.indexOf('stage-ssh.mjs');
  assert.ok(trapIdx > 0 && mktempIdx > trapIdx && stageIdx > mktempIdx, 'EXIT trap must be registered BEFORE mktemp -d and stage-ssh.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-ep-trap-'));
  try {
    const stageRoot = path.join(tmpDir, 'run-polydash-ssh');
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    const realStageRoot = fs.realpathSync(stageRoot);

    // 1. Failing stage-ssh.mjs triggers EXIT trap -> zero leaked STAGED_HOME
    const markerFile = path.join(tmpDir, 'staged-path.txt');
    const trapEntrypoint = entrypoint.replace(
      'node /usr/local/lib/polydash/stage-ssh.mjs \\\n  --source /mnt/ssh \\\n  --target "${resolved_ssh_dir}"',
      `printf '%s' "$STAGED_HOME" > "${markerFile}"; printf 'synthetic-key' > "$resolved_ssh_dir/id_ed25519"; exit 1`,
    );
    const trapRes = spawnSync('/bin/sh', ['-c', trapEntrypoint, '--', 'true'], {
      encoding: 'utf8',
      env: { ...process.env, POLYDASH_SSH_STAGE_ROOT: stageRoot, POLYDASH_REQUIRE_TMPFS_STAGING: '' },
    });
    assert.notEqual(trapRes.status, 0, 'failing stage-ssh.mjs must fail entrypoint');
    const createdStagedHome = fs.readFileSync(markerFile, 'utf8').trim();
    assert.ok(createdStagedHome.startsWith(realStageRoot));
    assert.equal(fs.existsSync(createdStagedHome), false, 'EXIT trap must remove STAGED_HOME even when staging fails');

    // 2. When POLYDASH_REQUIRE_TMPFS_STAGING=1 and stage root is NOT backed by tmpfs -> fails closed BEFORE staging!
    const mockNonTmpfsMounts = path.join(tmpDir, 'mounts-overlay');
    fs.writeFileSync(mockNonTmpfsMounts, `overlay / overlay rw 0 0\n`);
    const nonTmpfsMarker = path.join(tmpDir, 'should-not-exist.txt');
    const nonTmpfsEntrypoint = entrypoint
      .replaceAll('/proc/mounts', mockNonTmpfsMounts)
      .replace(
        'node /usr/local/lib/polydash/stage-ssh.mjs \\\n  --source /mnt/ssh \\\n  --target "${resolved_ssh_dir}"',
        `touch "${nonTmpfsMarker}"`,
      );
    const nonTmpfsRes = spawnSync('/bin/sh', ['-c', nonTmpfsEntrypoint, '--', 'true'], {
      encoding: 'utf8',
      env: { ...process.env, POLYDASH_SSH_STAGE_ROOT: stageRoot, POLYDASH_REQUIRE_TMPFS_STAGING: '1' },
    });
    assert.notEqual(nonTmpfsRes.status, 0, 'POLYDASH_REQUIRE_TMPFS_STAGING=1 must fail closed when stage root is not tmpfs');
    assert.match(nonTmpfsRes.stderr, /Refusing to stage SSH credentials outside tmpfs/);
    assert.equal(fs.existsSync(nonTmpfsMarker), false, 'staging must NOT run when tmpfs check fails');

    // 3. When POLYDASH_REQUIRE_TMPFS_STAGING=1 and stage root IS backed by tmpfs -> stages disposable key inside tmpfs mount and cleans up on exit!
    const mockTmpfsMounts = path.join(tmpDir, 'mounts-tmpfs');
    fs.writeFileSync(mockTmpfsMounts, `overlay / overlay rw 0 0\ntmpfs ${realStageRoot} tmpfs rw,nosuid,nodev,noexec,mode=700 0 0\n`);
    const dispSrc = path.join(tmpDir, 'disp-src');
    fs.mkdirSync(dispSrc, { recursive: true });
    fs.writeFileSync(path.join(dispSrc, 'id_ed25519'), 'disposable-tmpfs-key\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dispSrc, 'config'), 'Host spark-tmpfs\n  HostName 192.0.2.11\n');
    const observedPathFile = path.join(tmpDir, 'observed-config-path.txt');
    const tmpfsEntrypoint = entrypoint
      .replaceAll('/proc/mounts', mockTmpfsMounts)
      .replace(
        'node /usr/local/lib/polydash/stage-ssh.mjs \\\n  --source /mnt/ssh \\\n  --target "${resolved_ssh_dir}"',
        `node "${path.join(REPO_ROOT, 'scripts/stage-ssh.mjs')}" --source "${dispSrc}" --target "\${resolved_ssh_dir}" --no-validate`,
      );
    const tmpfsRes = spawnSync(
      '/bin/sh',
      ['-c', tmpfsEntrypoint, '--', '/bin/sh', '-c', `printf '%s' "$POLYDASH_SSH_CONFIG" > "${observedPathFile}"`],
      {
        encoding: 'utf8',
        env: { ...process.env, POLYDASH_SSH_STAGE_ROOT: stageRoot, POLYDASH_REQUIRE_TMPFS_STAGING: '1' },
      },
    );
    assert.equal(tmpfsRes.status, 0, `expected tmpfs-backed staging to succeed, stderr: ${tmpfsRes.stderr}`);
    const stagedConfigPath = fs.readFileSync(observedPathFile, 'utf8').trim();
    assert.ok(
      stagedConfigPath.startsWith(`${realStageRoot}/run.`),
      `staged SSH config (${stagedConfigPath}) must reside inside tmpfs mount (${realStageRoot})`,
    );
    assert.deepEqual(fs.readdirSync(realStageRoot), [], 'ephemeral staged directory inside tmpfs must be cleaned up on exit');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stage-ssh.mjs CLI enforces strict arg parsing, preserves preexisting sentinels, refuses non-empty targets, and cleans up on failure (P0)', () => {
  const stageCli = path.join(REPO_ROOT, 'scripts/stage-ssh.mjs');
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['-h']).help, true);
  assert.ok(parseCliArgs(['--unknown-flag']).error);
  assert.ok(parseCliArgs(['unexpected-positional']).error);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-p0-cli-'));
  try {
    const sentinelDir = path.join(tmpRoot, 'existing-ssh');
    const sentinelFile = path.join(sentinelDir, 'preexisting-sentinel.key');
    fs.mkdirSync(sentinelDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sentinelFile, 'DO-NOT-DELETE-SENTINEL\n', { mode: 0o600 });

    // 1. `--help` and `-h` exit 0 and leave preexisting sentinel untouched
    for (const helpFlag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, [stageCli, helpFlag], {
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpRoot, POLYDASH_DEMO: '' },
      });
      assert.equal(res.status, 0, `${helpFlag} must exit 0`);
      assert.match(res.stdout, /Usage: stage-ssh\.mjs/);
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');
    }

    // 2. Unknown flags, unexpected positional args, and missing --target exit 2 without touching filesystem
    for (const badArgs of [['--bogus-flag'], ['extra-positional'], ['--target', sentinelDir, 'extra'], []]) {
      const res = spawnSync(process.execPath, [stageCli, ...badArgs], {
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpRoot, POLYDASH_DEMO: '' },
      });
      assert.equal(res.status, 2, `CLI args ${JSON.stringify(badArgs)} must exit 2`);
      assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n');
    }

    // 3. Non-empty target directory with preexisting sentinel is REFUSED and preserved untouched
    const srcDir = path.join(tmpRoot, 'src-ssh');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'id_ed25519'), 'disposable-key\n', { mode: 0o600 });
    fs.writeFileSync(path.join(srcDir, 'known_hosts'), '192.0.2.11 ssh-ed25519 AAAA\n');
    fs.writeFileSync(path.join(srcDir, 'config'), 'Host spark-p0\n  HostName 192.0.2.11\n  User ops\n');

    const refuseCli = spawnSync(
      process.execPath,
      [stageCli, '--source', srcDir, '--target', sentinelDir, '--no-validate'],
      { encoding: 'utf8', env: { ...process.env, POLYDASH_DEMO: '' } },
    );
    assert.equal(refuseCli.status, 1, 'non-empty target must fail with exit 1');
    assert.match(refuseCli.stderr, /Refusing to stage SSH credentials into non-empty target directory/);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'DO-NOT-DELETE-SENTINEL\n', 'preexisting sentinel must remain intact');
    assert.deepEqual(fs.readdirSync(sentinelDir), ['preexisting-sentinel.key'], 'no extra files may be written to refused target');

    // 4. Failed validation cleans up staged keys so zero keys leak on disk
    const failTarget = path.join(tmpRoot, 'fail-target');
    fs.mkdirSync(failTarget, { recursive: true, mode: 0o700 });
    const failingSsh = path.join(tmpRoot, 'fail-ssh.sh');
    fs.writeFileSync(failingSsh, '#!/bin/sh\necho "bad directive" >&2\nexit 255\n', { mode: 0o755 });

    const failCli = spawnSync(
      process.execPath,
      [
        stageCli,
        '--source',
        srcDir,
        '--target',
        failTarget,
        '--nodes-config',
        path.join(tmpRoot, 'missing-nodes.json'),
        '--ssh-binary',
        failingSsh,
      ],
      { encoding: 'utf8', env: { ...process.env, POLYDASH_DEMO: '' } },
    );
    assert.equal(failCli.status, 1);
    assert.deepEqual(fs.readdirSync(failTarget), [], 'failed validation must clean up all staged keys (zero leaks)');

    // 5. Non-demo staging with disposable temp credentials works end-to-end via CLI
    const freshTarget = path.join(tmpRoot, 'fresh-target');
    fs.mkdirSync(freshTarget, { recursive: true, mode: 0o700 });
    const okSsh = path.join(tmpRoot, 'ok-ssh.sh');
    fs.writeFileSync(okSsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const okCli = spawnSync(
      process.execPath,
      [
        stageCli,
        '--source',
        srcDir,
        '--target',
        freshTarget,
        '--nodes-config',
        path.join(tmpRoot, 'missing-nodes.json'),
        '--ssh-binary',
        okSsh,
      ],
      { encoding: 'utf8', env: { ...process.env, POLYDASH_DEMO: '' } },
    );
    assert.equal(okCli.status, 0, `expected CLI staging to succeed, stderr: ${okCli.stderr}`);
    assert.equal(fs.existsSync(path.join(freshTarget, STAGE_SENTINEL_FILENAME)), true, 'run-specific sentinel must exist inside fresh target');
    assert.equal(fs.statSync(path.join(freshTarget, 'id_ed25519')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(freshTarget, 'known_hosts')).mode & 0o777, 0o644);
    const stagedCfg = fs.readFileSync(path.join(freshTarget, 'config'), 'utf8');
    assert.match(stagedCfg, /UserKnownHostsFile/);
    assert.match(stagedCfg, /id_ed25519/);
    assert.doesNotMatch(stagedCfg, /\/root\/\.ssh\/id_/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('stage-ssh.mjs handles deep includes (>4), cycles, quoted spaces, symlink/outside-root rejection, alias validation, and demo bypass', () => {
  assert.equal(isTruthyFlag('1'), true);
  assert.equal(isTruthyFlag('TRUE'), true);
  assert.equal(isTruthyFlag('yes'), true);
  assert.equal(isTruthyFlag('0'), false);
  assert.deepEqual(
    tokenizeSshArgs('"sub dir/my hosts.conf" \'other dir/key.conf\' plain\\ space.conf # trailing comment'),
    ['sub dir/my hosts.conf', 'other dir/key.conf', 'plain space.conf'],
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-stage-ssh-'));
  try {
    const srcDir = path.join(tmpRoot, 'mnt-ssh');
    const dstDir = path.join(tmpRoot, 'staged-ssh');
    const outsideDir = path.join(tmpRoot, 'outside');
    const nodesFile = path.join(tmpRoot, 'nodes.json');

    fs.mkdirSync(path.join(srcDir, 'sub dir', 'd1', 'd2', 'd3', 'd4', 'd5'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'my keys'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, 'outside.key');
    fs.writeFileSync(outsideSecret, 'outside-secret\n');
    fs.writeFileSync(path.join(srcDir, 'my keys', 'lab id'), 'synthetic-key-material\n');
    fs.writeFileSync(path.join(srcDir, 'my keys', 'lab id.pub'), 'ssh-ed25519 AAAA test@example\n');
    fs.symlinkSync(outsideSecret, path.join(srcDir, 'evil-link.key'));

    // Main config: UseKeychain, quoted Include with spaces, deep chain (depth 6), cycle, outside-root Include & IdentityFile
    fs.writeFileSync(
      path.join(srcDir, 'config'),
      [
        'Include "sub dir/d1/l1.conf"',
        'Include /etc/ssh/ssh_config',
        'Include ../../outside/outside.key',
        '',
        'Host spark-alpha',
        '  HostName 192.0.2.11',
        '  User ops',
        '  UseKeychain yes',
        '  IdentityFile "/Users/alice/.ssh/my keys/lab id"',
        '  IdentityFile /tmp/outside.key',
        '',
      ].join('\n'),
    );

    // Depth 1 -> 2 -> 3 -> 4 -> 5 -> 6 (exceeds old maxdepth 4!)
    fs.writeFileSync(path.join(srcDir, 'sub dir', 'd1', 'l1.conf'), 'Include "sub dir/d1/d2/l2.conf"\n');
    fs.writeFileSync(path.join(srcDir, 'sub dir', 'd1', 'd2', 'l2.conf'), 'Include "sub dir/d1/d2/d3/l3.conf"\n');
    fs.writeFileSync(path.join(srcDir, 'sub dir', 'd1', 'd2', 'd3', 'l3.conf'), 'Include "sub dir/d1/d2/d3/d4/l4.conf"\n');
    fs.writeFileSync(path.join(srcDir, 'sub dir', 'd1', 'd2', 'd3', 'd4', 'l4.conf'), 'Include "sub dir/d1/d2/d3/d4/d5/deep hosts.conf"\n');
    fs.writeFileSync(
      path.join(srcDir, 'sub dir', 'd1', 'd2', 'd3', 'd4', 'd5', 'deep hosts.conf'),
      [
        'Host studio-deep',
        '  HostName 192.0.2.31',
        '  UseKeychain yes',
        '  IdentityFile "~/.ssh/my keys/lab id"',
        '',
      ].join('\n'),
    );

    fs.writeFileSync(
      nodesFile,
      JSON.stringify({
        pollIntervalMs: 2500,
        nodes: [
          { id: 'spark-alpha', host: 'spark-alpha', platform: 'dgx-spark', connection: 'ssh', enabled: true },
          { id: 'studio-deep', host: 'studio-deep', platform: 'apple-silicon', connection: 'ssh', enabled: true },
          { id: 'nodes-only-host', host: '192.0.2.44', platform: 'linux-gpu', connection: 'ssh', enabled: true },
          { id: 'local-node', host: 'localhost', platform: 'apple-silicon', connection: 'local', isLocal: true, enabled: true },
        ],
      }),
    );

    // 1. Demo mode skips staging completely without creating or modifying dstDir
    const demoResult = stageSsh({
      sourceDir: srcDir,
      targetDir: dstDir,
      nodesConfigPath: nodesFile,
      env: { POLYDASH_DEMO: 'true' },
      chownToRoot: false,
      logger: { warn: () => {}, error: () => {} },
    });
    assert.equal(demoResult.skipped, true);
    assert.equal(demoResult.reason, 'demo');
    assert.equal(fs.existsSync(dstDir), false, 'demo mode must not even create targetDir');

    // Create a portable recording ssh stub (also exercises real /usr/bin/ssh below when permitted)
    const sshLogFile = path.join(tmpRoot, 'ssh-invocations.log');
    const mockSsh = path.join(tmpRoot, 'mock-ssh.sh');
    fs.writeFileSync(
      mockSsh,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${sshLogFile}"`,
        'if [ "${MOCK_SSH_FAIL:-0}" = "1" ]; then',
        '  printf "bad ssh config directive\\n" >&2',
        '  exit 255',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // 2. Live mode stages files, normalizes depth 6 + quoted spaces, rejects symlinks & outside-root directives, and validates aliases via `ssh -G`
    const result = stageSsh({
      sourceDir: srcDir,
      targetDir: dstDir,
      nvsyncCandidates: [],
      nodesConfigPath: nodesFile,
      env: {},
      validateWithSsh: true,
      sshBinary: mockSsh,
      chownToRoot: false,
      logger: { warn: () => {}, error: () => {} },
    });

    assert.equal(result.skipped, false);
    assert.equal(fs.existsSync(path.join(dstDir, 'evil-link.key')), false, 'symlink must NOT be copied');
    assert.ok(result.warnings.some((w: string) => w.includes('evil-link.key')));
    assert.ok(result.warnings.some((w: string) => w.includes('/etc/ssh/ssh_config')));
    assert.ok(result.warnings.some((w: string) => w.includes('../../outside/outside.key')));
    assert.ok(result.warnings.some((w: string) => w.includes('/tmp/outside.key')));

    const deepRel = path.join('sub dir', 'd1', 'd2', 'd3', 'd4', 'd5', 'deep hosts.conf');
    assert.ok(result.normalizedConfigs.includes(deepRel), 'depth-6 Include file must be normalized');

    const stagedMain = fs.readFileSync(path.join(dstDir, 'config'), 'utf8');
    assert.match(stagedMain, /# UseKeychain yes # disabled in Linux container/);
    assert.match(stagedMain, /# Include \/etc\/ssh\/ssh_config # disabled: Include path outside SSH root/);
    assert.match(stagedMain, /# IdentityFile \/tmp\/outside\.key # disabled: path outside SSH root/);
    assert.match(stagedMain, /IdentityFile ".*my keys\/lab id"/);

    const stagedDeep = fs.readFileSync(path.join(dstDir, deepRel), 'utf8');
    assert.match(stagedDeep, /# UseKeychain yes # disabled in Linux container/);
    assert.match(stagedDeep, /IdentityFile ".*my keys\/lab id"/);

    // Permissions check
    assert.equal(fs.statSync(path.join(dstDir, 'my keys', 'lab id')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dstDir, 'my keys', 'lab id.pub')).mode & 0o777, 0o644);

    // Real aliases validated via ssh -F <config> -G <alias>
    assert.ok(result.validatedAliases.includes('localhost'));
    assert.ok(result.validatedAliases.includes('spark-alpha'));
    assert.ok(result.validatedAliases.includes('studio-deep'));
    assert.ok(result.validatedAliases.includes('192.0.2.44'));
    const logged = fs.readFileSync(sshLogFile, 'utf8');
    assert.match(logged, /-F .*config -G spark-alpha/);
    assert.match(logged, /-F .*config -G studio-deep/);
    assert.match(logged, /-F .*config -G 192\.0\.2\.44/);

    // Verify real `ssh -G` succeeds against the staged config whenever the host environment permits spawning ssh
    try {
      execFileSync('ssh', ['-F', path.join(dstDir, 'config'), '-G', 'studio-deep'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
      if (code !== 'EPERM' && code !== 'ENOENT') {
        throw err;
      }
    }

    // 3. Cycle-safe recursive Include (a.conf -> b.conf -> a.conf) terminates cleanly without infinite loop
    const cycleSrc = path.join(tmpRoot, 'cycle-src');
    const cycleDst = path.join(tmpRoot, 'cycle-dst');
    fs.mkdirSync(cycleSrc, { recursive: true });
    fs.writeFileSync(path.join(cycleSrc, 'config'), 'Include a.conf\n');
    fs.writeFileSync(path.join(cycleSrc, 'a.conf'), 'Include b.conf\nUseKeychain yes\n');
    fs.writeFileSync(path.join(cycleSrc, 'b.conf'), 'Include a.conf\nUseKeychain yes\n');
    const cycleResult = stageSsh({
      sourceDir: cycleSrc,
      targetDir: cycleDst,
      nvsyncCandidates: [],
      nodesConfigPath: path.join(tmpRoot, 'nonexistent-nodes.json'),
      env: {},
      validateWithSsh: false,
      chownToRoot: false,
      logger: { warn: () => {}, error: () => {} },
    });
    assert.ok(cycleResult.normalizedConfigs.includes('a.conf'));
    assert.ok(cycleResult.normalizedConfigs.includes('b.conf'));
    assert.match(fs.readFileSync(path.join(cycleDst, 'b.conf'), 'utf8'), /# UseKeychain yes/);

    // 4. Failing ssh -G validation fails fast with clear diagnostic and leaves zero leaked keys
    const failDst = path.join(tmpRoot, 'fail-dst');
    const prevFail = process.env.MOCK_SSH_FAIL;
    process.env.MOCK_SSH_FAIL = '1';
    try {
      assert.throws(
        () =>
          stageSsh({
            sourceDir: srcDir,
            targetDir: failDst,
            nvsyncCandidates: [],
            nodesConfigPath: nodesFile,
            env: {},
            validateWithSsh: true,
            sshBinary: mockSsh,
            chownToRoot: false,
            logger: { warn: () => {}, error: () => {} },
          }),
        /Staged SSH configuration failed validation \(ssh -G localhost\): bad ssh config directive/,
      );
      assert.equal(fs.existsSync(failDst), false, 'newly created targetDir must be removed on validation failure');
    } finally {
      if (prevFail === undefined) delete process.env.MOCK_SSH_FAIL;
      else process.env.MOCK_SSH_FAIL = prevFail;
    }

    // 5. Symlink nvsync.key throws hard error BEFORE creating targetDir
    const badNvsync = path.join(tmpRoot, 'nvsync-symlink.key');
    const badNvsyncDst = path.join(tmpRoot, 'bad-nvsync-dst');
    fs.symlinkSync(outsideSecret, badNvsync);
    assert.throws(
      () =>
        stageSsh({
          sourceDir: srcDir,
          targetDir: badNvsyncDst,
          nvsyncCandidates: [badNvsync],
          nodesConfigPath: nodesFile,
          env: {},
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /Symlink rejected for NVIDIA Sync key/,
    );
    assert.equal(fs.existsSync(badNvsyncDst), false, 'targetDir must not be created when pre-validation fails');

    // 6. Overlapping source and target directories MUST be rejected BEFORE touching disk (P3-1)
    const overlapRoot = path.join(tmpRoot, 'overlap-root');
    const overlapSrc = path.join(overlapRoot, 'ssh');
    fs.mkdirSync(overlapSrc, { recursive: true });
    fs.writeFileSync(path.join(overlapSrc, 'id_ed25519'), 'overlap-key\n', { mode: 0o600 });

    // 6a. Equal source and target (including realpath/symlink alias)
    const symlinkAlias = path.join(tmpRoot, 'ssh-alias');
    fs.symlinkSync(overlapSrc, symlinkAlias);
    for (const eqTarget of [overlapSrc, symlinkAlias]) {
      assert.throws(
        () =>
          stageSsh({
            sourceDir: overlapSrc,
            targetDir: eqTarget,
            nvsyncCandidates: [],
            validateWithSsh: false,
            chownToRoot: false,
            logger: { warn: () => {}, error: () => {} },
          }),
        /identical/,
      );
    }

    // 6b. Target nested inside source (both non-existent nested dir and existing empty subdir)
    const nestedNewTarget = path.join(overlapSrc, 'nested', 'stage-here');
    assert.throws(
      () =>
        stageSsh({
          sourceDir: overlapSrc,
          targetDir: nestedNewTarget,
          nvsyncCandidates: [],
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /cannot be inside source directory/,
    );
    assert.equal(fs.existsSync(path.join(overlapSrc, 'nested')), false, 'nested target inside source must NOT be created on disk');

    const nestedExistingEmpty = path.join(overlapSrc, 'empty-sub');
    fs.mkdirSync(nestedExistingEmpty, { mode: 0o700 });
    assert.throws(
      () =>
        stageSsh({
          sourceDir: overlapSrc,
          targetDir: nestedExistingEmpty,
          nvsyncCandidates: [],
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /cannot be inside source directory/,
    );
    assert.deepEqual(fs.readdirSync(nestedExistingEmpty), [], 'existing empty nested target inside source must remain untouched');
    fs.rmdirSync(nestedExistingEmpty);

    // 6c. Source nested inside target
    assert.throws(
      () =>
        stageSsh({
          sourceDir: overlapSrc,
          targetDir: overlapRoot,
          nvsyncCandidates: [],
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /source directory .* cannot be inside target directory/,
    );
    assert.equal(fs.existsSync(path.join(overlapRoot, STAGE_SENTINEL_FILENAME)), false, 'sentinel must NOT be written when source is inside target');

    // 6d. Basename starting with `..` (e.g. `/test` -> `/test/..stage`) MUST be detected as nested/overlapping (P3-1)
    assert.equal(isSameOrNestedPath('/test', '/test/..stage'), true, '/test -> /test/..stage must be detected as nested');
    assert.equal(isSameOrNestedPath('/test', '/test/..stage/sub'), true, '/test -> /test/..stage/sub must be detected as nested');
    assert.equal(isSameOrNestedPath('/test/..stage', '/test'), false, '/test/..stage -> /test must NOT be misclassified as child');
    assert.equal(isSameOrNestedPath('/test', '/test/..'), false, 'parent dir (rel === "..") must NOT be classified as nested');
    assert.equal(isSameOrNestedPath('/test', '/test-sibling'), false, 'sibling dir must NOT be classified as nested');
    assert.equal(isSameOrNestedPath('/test', '/test'), true, 'identical dirs must be detected as same');

    const dotdotNestedTarget = path.join(overlapSrc, '..stage');
    assert.throws(
      () =>
        stageSsh({
          sourceDir: overlapSrc,
          targetDir: dotdotNestedTarget,
          nvsyncCandidates: [],
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /cannot be inside source directory/,
    );
    assert.equal(fs.existsSync(dotdotNestedTarget), false, '..stage target inside source must NOT be created on disk');

    const dotdotNestedSrc = path.join(overlapRoot, '..stage-src');
    fs.mkdirSync(dotdotNestedSrc, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dotdotNestedSrc, 'id_ed25519'), 'dotdot-key\n', { mode: 0o600 });
    assert.throws(
      () =>
        stageSsh({
          sourceDir: dotdotNestedSrc,
          targetDir: overlapRoot,
          nvsyncCandidates: [],
          validateWithSsh: false,
          chownToRoot: false,
          logger: { warn: () => {}, error: () => {} },
        }),
      /source directory .* cannot be inside target directory/,
    );
    assert.equal(fs.existsSync(path.join(overlapRoot, STAGE_SENTINEL_FILENAME)), false, 'sentinel must NOT be written when ..stage source is inside target');

    // 6e. Non-overlapping sibling with shared prefix (ssh vs ssh-staged) and sibling named `..stage-sibling` succeed normally
    const siblingTarget = path.join(overlapRoot, 'ssh-staged');
    const siblingRes = stageSsh({
      sourceDir: overlapSrc,
      targetDir: siblingTarget,
      nvsyncCandidates: [],
      validateWithSsh: false,
      chownToRoot: false,
      logger: { warn: () => {}, error: () => {} },
    });
    assert.equal(siblingRes.skipped, false);
    assert.equal(fs.existsSync(path.join(siblingTarget, 'id_ed25519')), true);

    const dotdotSiblingTarget = path.join(overlapRoot, '..stage-sibling');
    const dotdotSiblingRes = stageSsh({
      sourceDir: overlapSrc,
      targetDir: dotdotSiblingTarget,
      nvsyncCandidates: [],
      validateWithSsh: false,
      chownToRoot: false,
      logger: { warn: () => {}, error: () => {} },
    });
    assert.equal(dotdotSiblingRes.skipped, false);
    assert.equal(fs.existsSync(path.join(dotdotSiblingTarget, 'id_ed25519')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('license, package manifests, .gitignore, tsconfig.tests.json, and nodes.example.json meet public-release hygiene', () => {
  const license = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026/);

  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(rootPkg.license, 'MIT');
  assert.equal(rootPkg.name, 'polydash');
  assert.ok(typeof rootPkg.scripts?.test === 'string' && rootPkg.scripts.test.includes('node --test'));
  assert.equal(rootPkg.scripts?.['typecheck:tests'], 'tsc -p tsconfig.tests.json --noEmit');
  assert.ok(typeof rootPkg.scripts?.build === 'string' && rootPkg.scripts.build.includes('typecheck:tests'));

  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'tsconfig.tests.json')), true);

  const rootLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(rootLock.name, 'polydash');
  assert.equal(rootLock.packages?.['']?.name, 'polydash');

  const webPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'web/package.json'), 'utf8'));
  assert.equal(webPkg.license, 'MIT');
  assert.equal(webPkg.name, 'polydash-web');

  const webLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'web/package-lock.json'), 'utf8'));
  assert.equal(webLock.name, 'polydash-web');
  assert.equal(webLock.packages?.['']?.name, 'polydash-web');

  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  for (const required of ['config/nodes.json', 'config/pricing-cache.json', 'config/*.journal.*', 'config/*.tmp.*', 'config/*.bak', 'config/*.corrupt.*', '.env', '*.pem', '*.key', 'coverage/']) {
    assert.ok(gitignore.includes(required), `.gitignore must include ${required}`);
  }

  const exampleCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config/nodes.example.json'), 'utf8'));
  assert.ok(Array.isArray(exampleCfg.nodes) && exampleCfg.nodes.length >= 3);
  for (const node of exampleCfg.nodes) {
    assert.equal(node.enabled, false, `nodes.example.json node ${node.id} must have enabled: false`);
  }

  // .env generation snippets in docs must never blindly overwrite an existing .env
  for (const docRel of ['AGENTS.md', 'docs/deploy.md']) {
    const doc = fs.readFileSync(path.join(REPO_ROOT, docRel), 'utf8');
    assert.match(doc, /\[ -e \.env \]/, `${docRel} .env snippet must guard against overwriting an existing .env`);
  }
});

test('generic PII/secret hygiene scan covers the actual release manifest including lockfiles and rejects tracked private state (P0-2, P3-1)', () => {
  // Verify scanner catches generic PII/secrets and optional blocklist entries cleanly
  const syntheticPrivateIp = ['192', '168', '99', '42'].join('.');
  const syntheticTailscaleIp = ['100', '99', '12', '34'].join('.');
  const syntheticHome = ['/Users', 'jdoe', '.ssh'].join('/');
  const syntheticPem = `${'-----'}BEGIN OPENSSH PRIVATE KEY${'-----'}`;

  assert.ok(scanTextForHygieneViolations(`host=${syntheticPrivateIp}`).length > 0);
  assert.ok(scanTextForHygieneViolations(`ts=${syntheticTailscaleIp}`).length > 0);
  assert.ok(scanTextForHygieneViolations(`path=${syntheticHome}`).length > 0);
  assert.ok(scanTextForHygieneViolations(syntheticPem).length > 0);

  // Synthetic RFC 5737, 10.10.x.x ring, 100.64.0.x doc CGNAT, and generic placeholders must be allowed
  assert.deepEqual(
    scanTextForHygieneViolations('192.0.2.11 198.51.100.2 203.0.113.3 10.10.0.11 100.64.0.11 /Users/ops/.ssh /home/user/.ssh'),
    [],
  );

  // Verify private state path rejection helper catches all forbidden runtime files
  for (const forbidden of [
    'config/nodes.json',
    'config/history.json',
    'config/tokens.json',
    'config/activity.json',
    'config/pricing-cache.json',
    '.env',
    '.env.local',
    'config/nodes.json.corrupt.1234',
    'config/history.json.journal.0123456789abcdef',
  ]) {
    assert.equal(isForbiddenPrivateStatePath(forbidden), true, `${forbidden} must be flagged as forbidden private state`);
  }
  assert.equal(isForbiddenPrivateStatePath('config/nodes.example.json'), false);

  // Verify POLYDASH_HYGIENE_BLOCKLIST_FILE, POLYDASH_HYGIENE_BLOCKLIST, and local config/nodes.json variant scanners (P0-1)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-blocklist-'));
  try {
    const blFile = path.join(tmpDir, 'blocklist.txt');
    fs.writeFileSync(blFile, '# comment\nsecret-lab-codename-1.local\n/custom-[0-9]{4}/i\n');
    const loaded = loadOptionalBlocklist(blFile);
    assert.ok(scanTextForHygieneViolations('mentions SECRET-LAB-CODENAME-1 here', loaded).length > 0);
    assert.ok(scanTextForHygieneViolations('camelCase SecretLabCodename1 leak', loaded).length > 0);
    assert.ok(scanTextForHygieneViolations('camelCase sibling SecretLabCodename2 leak', loaded).length > 0);
    assert.ok(scanTextForHygieneViolations('underscored secret_lab_codename_1 leak', loaded).length > 0);
    assert.ok(scanTextForHygieneViolations('token CUSTOM-1234', loaded).length > 0);
    assert.deepEqual(scanTextForHygieneViolations('clean synthetic text', loaded), []);

    // Inline POLYDASH_HYGIENE_BLOCKLIST env var expands camel-case / hyphen-stripped / .local-stripped variants
    const envLoaded = loadEnvBlocklist('my-private-mac-1.local, /tenant-[0-9]{3}/i');
    assert.ok(scanTextForHygieneViolations('HOSTNAME|MyPrivateMac1.local', envLoaded).length > 0);
    assert.ok(scanTextForHygieneViolations('name: MyPrivateMac2', envLoaded).length > 0);
    assert.ok(scanTextForHygieneViolations('id: my-private-mac-1', envLoaded).length > 0);
    assert.ok(scanTextForHygieneViolations('TENANT-987', envLoaded).length > 0);
    assert.deepEqual(scanTextForHygieneViolations('studio-1 studio-2 spark-1 workstation-1.local', envLoaded), []);

    // Runtime local config/nodes.json derivation catches camel-case, hyphen-stripped, .local-stripped, IP, and sshUser leaks
    const syntheticNodesPath = path.join(tmpDir, 'nodes.json');
    fs.writeFileSync(
      syntheticNodesPath,
      JSON.stringify({
        nodes: [
          {
            id: 'workstation-zephyr-1',
            name: 'Workstation Zephyr 1',
            host: 'workstation-zephyr-1.local',
            sshUser: 'zephyrops',
            lanIp: ['192', '168', '44', '10'].join('.'),
            platform: 'apple-silicon',
          },
          {
            id: 'spark-1',
            name: 'Spark 1',
            host: 'localhost',
            sshUser: 'ops',
            lanIp: '192.0.2.11',
            platform: 'dgx-spark',
          },
        ],
      }),
    );
    const invRules = loadLocalInventoryRules(syntheticNodesPath);
    assert.ok(scanTextForHygieneViolations('name: "WorkstationZephyr1"', invRules).length > 0);
    assert.ok(scanTextForHygieneViolations('HOSTNAME|WorkstationZephyr1.local', invRules).length > 0);
    assert.ok(scanTextForHygieneViolations('name: "WorkstationZephyr2"', invRules).length > 0);
    assert.ok(scanTextForHygieneViolations('id: "workstation_zephyr_1"', invRules).length > 0);
    assert.ok(scanTextForHygieneViolations('user=zephyrops', invRules).length > 0);
    // Generic fixtures must NOT trigger false positives from local inventory rules
    assert.deepEqual(
      scanTextForHygieneViolations('spark-1 studio-1 localhost lucebox ops 192.0.2.11', invRules),
      [],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Scan the ENTIRE actual release manifest (tracked files via git ls-files when available,
  // including tests/, package-lock.json, web/package-lock.json, and all root files in the release tree).
  const extraRules = [
    ...loadOptionalBlocklist(process.env.POLYDASH_HYGIENE_BLOCKLIST_FILE),
    ...loadEnvBlocklist(process.env.POLYDASH_HYGIENE_BLOCKLIST),
    ...loadLocalInventoryRules(path.join(REPO_ROOT, 'config/nodes.json')),
  ];
  const trackedManifest = getTrackedReleaseManifest();
  const manifestRelPaths = trackedManifest ?? walkPublicationFiles(REPO_ROOT);

  // Explicitly assert zero private state paths are tracked in the release manifest
  const forbiddenTracked = manifestRelPaths.filter((rel) => isForbiddenPrivateStatePath(rel));
  assert.deepEqual(
    forbiddenTracked,
    [],
    `Tracked private state files must NEVER appear in the release manifest: ${forbiddenTracked.join(', ')}`,
  );

  // Confirm lockfiles, root release files, and tests/ are included in the scanned manifest
  assert.ok(manifestRelPaths.includes('package-lock.json'), 'release manifest must include package-lock.json');
  assert.ok(manifestRelPaths.includes('web/package-lock.json'), 'release manifest must include web/package-lock.json');
  assert.ok(manifestRelPaths.includes('Dockerfile'), 'release manifest must include Dockerfile');
  assert.ok(manifestRelPaths.includes('.gitignore'), 'release manifest must include .gitignore');
  assert.ok(manifestRelPaths.includes('.dockerignore'), 'release manifest must include .dockerignore');
  assert.ok(manifestRelPaths.includes('tests/history.test.ts'), 'release manifest must include tests/history.test.ts');
  assert.ok(manifestRelPaths.includes('tests/collectors.test.ts'), 'release manifest must include tests/collectors.test.ts');
  assert.ok(manifestRelPaths.includes('tests/deploy-and-hygiene.test.ts'), 'release manifest must include tests/deploy-and-hygiene.test.ts');

  const hits: string[] = [];
  for (const rel of manifestRelPaths) {
    const file = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(file)) continue;
    const ext = path.extname(file);
    const base = path.basename(file);
    const isExtensionlessText = ext === '' && (base === 'Dockerfile' || base === 'LICENSE' || base.startsWith('.'));
    if (ext && !TEXT_EXTS.has(ext) && !isExtensionlessText) continue;
    if (!ext && !isExtensionlessText) continue;
    const content = fs.readFileSync(file, 'utf8');
    const violations = scanTextForHygieneViolations(content, extraRules);
    for (const v of violations) {
      hits.push(`${rel}: ${v}`);
    }
  }

  assert.deepEqual(hits, [], `Public-release hygiene violations detected:\n${hits.join('\n')}`);
});

test('local-inventory hygiene excludes shipped config/nodes.example.json entries while still catching added private nodes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-example-hygiene-'));
  try {
    const examplePath = path.join(REPO_ROOT, 'config/nodes.example.json');
    const exampleContent = fs.readFileSync(examplePath, 'utf8');
    const agentsContent = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');

    // 1. Copying config/nodes.example.json verbatim to config/nodes.json must produce ZERO false positives
    const copiedExampleNodesPath = path.join(tmpDir, 'nodes.json');
    fs.writeFileSync(copiedExampleNodesPath, exampleContent);
    const copiedRules = loadLocalInventoryRules(copiedExampleNodesPath);
    assert.deepEqual(
      scanTextForHygieneViolations(exampleContent, copiedRules),
      [],
      'copied config/nodes.example.json must not fail hygiene against config/nodes.example.json',
    );
    assert.deepEqual(
      scanTextForHygieneViolations(agentsContent, copiedRules),
      [],
      'copied config/nodes.example.json must not fail hygiene against AGENTS.md (e.g. Linux GPU Workstation)',
    );

    // 2. Adding a real custom private node alongside all shipped example nodes must pass
    //    against AGENTS.md & config/nodes.example.json while still catching leaks of the private node!
    const exampleParsed = JSON.parse(exampleContent) as {
      pollIntervalMs?: number;
      nodes: Array<Record<string, unknown>>;
    };
    const combinedNodesPath = path.join(tmpDir, 'nodes-with-private.json');
    fs.writeFileSync(
      combinedNodesPath,
      JSON.stringify({
        ...exampleParsed,
        nodes: [
          ...exampleParsed.nodes,
          {
            id: 'quartz-rig-1',
            name: 'Quartz Rig 1',
            platform: 'linux-gpu',
            host: 'quartz-rig-1.local',
            connection: 'ssh',
            sshUser: 'quartzops',
            lanIp: ['192', '168', '77', '25'].join('.'),
            enabled: true,
            order: 99,
          },
        ],
      }),
    );
    const combinedRules = loadLocalInventoryRules(combinedNodesPath);
    assert.deepEqual(
      scanTextForHygieneViolations(exampleContent, combinedRules),
      [],
      'shipped example entries must remain exempt even when a private node is added alongside them',
    );
    assert.deepEqual(
      scanTextForHygieneViolations(agentsContent, combinedRules),
      [],
      'AGENTS.md must remain clean when a private node is added alongside shipped example nodes',
    );
    assert.ok(
      scanTextForHygieneViolations('name: "Quartz Rig 1"', combinedRules).length > 0,
      'custom private node name must still be caught',
    );
    assert.ok(
      scanTextForHygieneViolations('host: QuartzRig1.local', combinedRules).length > 0,
      'custom private node camel-case host variant must still be caught',
    );
    assert.ok(
      scanTextForHygieneViolations('sshUser: quartzops', combinedRules).length > 0,
      'custom private node sshUser must still be caught',
    );
    assert.ok(
      scanTextForHygieneViolations('lanIp: ' + ['192', '168', '77', '25'].join('.'), combinedRules).length > 0,
      'custom private node LAN IP must still be caught',
    );

    // 3. Explicit POLYDASH_HYGIENE_BLOCKLIST still honors even example-like terms if explicitly listed
    const explicitRules = loadEnvBlocklist('Linux GPU Workstation');
    assert.ok(
      scanTextForHygieneViolations('name: "Linux GPU Workstation"', explicitRules).length > 0,
      'explicit POLYDASH_HYGIENE_BLOCKLIST must still be honored',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LICENSE, package manifests, release docs, and Dockerfile declare MIT license, Devocracy srl ownership, and release metadata', () => {
  const licenseText = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8');
  assert.match(licenseText, /MIT License/);
  assert.match(licenseText, /Copyright \(c\) 2026 Devocracy srl/);

  interface PkgManifest {
    author?: string;
    license?: string;
    private?: boolean;
    engines?: { node?: string };
    repository?: { type?: string; url?: string; directory?: string };
  }
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  ) as PkgManifest;
  const webPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'web/package.json'), 'utf8'),
  ) as PkgManifest;

  assert.equal(rootPkg.author, 'Devocracy srl');
  assert.equal(rootPkg.license, 'MIT');
  assert.equal(rootPkg.private, true);
  assert.equal(rootPkg.engines?.node, '>=24');
  assert.equal(rootPkg.repository?.type, 'git');
  assert.equal(rootPkg.repository?.url, 'https://github.com/localarena/polydash.git');

  assert.equal(webPkg.author, 'Devocracy srl');
  assert.equal(webPkg.license, 'MIT');
  assert.equal(webPkg.private, true);
  assert.equal(webPkg.engines?.node, '>=24');
  assert.equal(webPkg.repository?.type, 'git');
  assert.equal(webPkg.repository?.url, 'https://github.com/localarena/polydash.git');
  assert.equal(webPkg.repository?.directory, 'web');

  for (const docFile of ['THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'SECURITY.md']) {
    const fullPath = path.join(REPO_ROOT, docFile);
    assert.equal(fs.existsSync(fullPath), true, `${docFile} must exist`);
    assert.ok(fs.readFileSync(fullPath, 'utf8').trim().length > 0, `${docFile} must be non-empty`);
  }

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.match(
    dockerfile,
    /COPY\s+LICENSE\s+THIRD_PARTY_NOTICES\.md\s+\.\//,
    'Dockerfile runtime stage must copy LICENSE and THIRD_PARTY_NOTICES.md',
  );
  assert.match(dockerfile, /org\.opencontainers\.image\.source="https:\/\/github\.com\/localarena\/polydash"/);
  assert.match(dockerfile, /org\.opencontainers\.image\.authors="Devocracy srl"/);
  assert.match(dockerfile, /org\.opencontainers\.image\.licenses="MIT"/);
  assert.doesNotMatch(dockerfile, /org\.opencontainers\.image\.version=/);
});

test('.dockerignore and tracked-path hygiene exclude all private config state, env files, keys, and temp/corrupt artifacts', () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8');
  const entries = new Set(
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')),
  );

  for (const rel of FORBIDDEN_TRACKED_PRIVATE_PATHS) {
    assert.ok(
      entries.has(rel),
      `.dockerignore must exclude private state file ${rel}`,
    );
  }

  for (const pattern of [
    '.env.*',
    '*.pem',
    '*.key',
    'config/*.journal.*',
    'config/*.tmp',
    'config/*.tmp.*',
    'config/*.bak',
    'config/*.corrupt.*',
  ]) {
    assert.ok(
      entries.has(pattern),
      `.dockerignore must exclude private artifact pattern ${pattern}`,
    );
  }

  // Verify tracked-path predicate rejects keys, env files, and temp/bak/corrupt files while allowing examples
  for (const forbidden of [
    'secret.pem',
    'certs/server.key',
    '.env',
    '.env.local',
    'config/nodes.json.tmp',
    'config/nodes.json.tmp.1234',
    'config/nodes.json.bak',
    'config/achievements.json.corrupt.1234',
  ]) {
    assert.equal(isForbiddenPrivateStatePath(forbidden), true, `${forbidden} must be flagged as forbidden`);
  }
  assert.equal(isForbiddenPrivateStatePath('.env.example'), false);
  assert.equal(isForbiddenPrivateStatePath('config/nodes.example.json'), false);
});

test('ActivityStore generic command-marker redaction masks full and truncated prefix-only markers while preserving normal text', () => {
  const store = new ActivityStore({ readOnly: true });
  const e1 = store.push({
    severity: 'warning',
    nodeId: 'spark-1',
    nodeName: 'spark-1',
    category: 'node',
    message: 'Poll failed near __POLYDASH_MARKER__ output',
    detail: 'stdout fragment __POLYDASH_GPU_END__ exit 1',
  });
  const e2 = store.push({
    severity: 'warning',
    nodeId: 'spark-1',
    nodeName: 'spark-1',
    category: 'node',
    message: 'Poll failed near __CUSTOM_CMD_MARKER__ output',
    detail: 'stdout fragment __OTHER_TELEMETRY_SECTION__ exit 1',
  });
  const e3 = store.push({
    severity: 'warning',
    nodeId: 'spark-1',
    nodeName: 'spark-1',
    category: 'node',
    message: 'Truncated marker __LEGACY_SECTION_TRUNCATED',
    detail: 'cut off mid-line __CUSTOM_PREFIX_PARTIAL',
  });
  const eNormal = store.push({
    severity: 'info',
    nodeId: 'spark-1',
    nodeName: 'spark-1',
    category: 'node',
    message: 'Node recovered cleanly after __init__ check',
    detail: 'Healthy telemetry resumed',
  });

  assert.doesNotMatch(e1.message, /__POLYDASH_/);
  assert.doesNotMatch(e1.detail ?? '', /__POLYDASH_/);
  assert.equal(e1.message, 'Telemetry command failed');
  assert.equal(e1.detail, 'Remote telemetry command failed');

  assert.doesNotMatch(e2.message, /__CUSTOM_CMD_MARKER__/);
  assert.doesNotMatch(e2.detail ?? '', /__OTHER_TELEMETRY_SECTION__/);
  assert.equal(e2.message, 'Telemetry command failed');
  assert.equal(e2.detail, 'Remote telemetry command failed');

  assert.doesNotMatch(e3.message, /__LEGACY_SECTION_TRUNCATED/);
  assert.doesNotMatch(e3.detail ?? '', /__CUSTOM_PREFIX_PARTIAL/);
  assert.equal(e3.message, 'Telemetry command failed');
  assert.equal(e3.detail, 'Remote telemetry command failed');

  assert.equal(eNormal.message, 'Node recovered cleanly after __init__ check');
  assert.equal(eNormal.detail, 'Healthy telemetry resumed');
});
