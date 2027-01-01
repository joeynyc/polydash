import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function extractStringUnionLiterals(source: string, typeName: string): string[] {
  const re = new RegExp(`export\\s+type\\s+${typeName}\\s*=([\\s\\S]*?);`);
  const match = re.exec(source);
  assert.ok(match, `Could not find exported union type "${typeName}"`);
  const literals = [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(literals.length > 0, `Union type "${typeName}" yielded zero string literals`);
  return [...new Set(literals)];
}

function extractRoutesObjectValues(source: string): string[] {
  const match = /export\s+const\s+ROUTES\s*=\s*\{([\s\S]*?)\}\s*as\s+const;/.exec(source);
  assert.ok(match, 'Could not find exported ROUTES map in web/src/lib/router.tsx');
  const routes = [...match[1].matchAll(/:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(routes.length > 0, 'ROUTES map yielded zero route paths');
  return [...new Set(routes)];
}

function extractRouterPaths(source: string, target: 'app' | 'router'): string[] {
  const re = new RegExp(`\\b${target}\\.(?:get|post|put|patch|delete)\\(\\s*["']([^"']+)["']`, 'g');
  return [...new Set([...source.matchAll(re)].map((m) => m[1]))];
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const FEATURES_DOC = readRepoFile('docs/FEATURES.md');

test('docs/FEATURES.md documents every PlatformType, NodeConnectionMode, EngineBackend, and PowerMeterType', () => {
  const typesSrc = readRepoFile('shared/types.ts');

  const platforms = extractStringUnionLiterals(typesSrc, 'PlatformType');
  const connections = extractStringUnionLiterals(typesSrc, 'NodeConnectionMode');
  const engines = extractStringUnionLiterals(typesSrc, 'EngineBackend').filter(
    (b) => b !== 'unknown',
  );
  const powerMeters = extractStringUnionLiterals(typesSrc, 'PowerMeterType');

  const missing: string[] = [];
  for (const item of [...platforms, ...connections, ...engines, ...powerMeters]) {
    if (!FEATURES_DOC.includes(item)) {
      missing.push(item);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `docs/FEATURES.md is missing type registry entries from shared/types.ts: ${missing.join(', ')}`,
  );
});

test('docs/FEATURES.md documents every Web UI route and theme', () => {
  const routerSrc = readRepoFile('web/src/lib/router.tsx');
  const themeSrc = readRepoFile('web/src/lib/theme.tsx');

  const uiRoutes = [...extractRoutesObjectValues(routerSrc), '/node/:id'];
  const themes = extractStringUnionLiterals(themeSrc, 'ThemeId');

  const missingRoutes = uiRoutes.filter((route) => !FEATURES_DOC.includes(`\`${route}\``));
  const missingThemes = themes.filter((theme) => !FEATURES_DOC.includes(`\`${theme}\``));

  assert.deepEqual(
    missingRoutes,
    [],
    `docs/FEATURES.md is missing Web UI routes from web/src/lib/router.tsx: ${missingRoutes.join(', ')}`,
  );
  assert.deepEqual(
    missingThemes,
    [],
    `docs/FEATURES.md is missing theme IDs from web/src/lib/theme.tsx: ${missingThemes.join(', ')}`,
  );
});

test('docs/FEATURES.md documents every server HTTP API and Agent discovery route', () => {
  const serverSrc = readRepoFile('server/index.ts');
  const agentApiSrc = readRepoFile('server/routes/agentApi.ts');

  const coreApiRoutes = extractRouterPaths(serverSrc, 'app').filter((p) => p.startsWith('/api/'));
  assert.ok(coreApiRoutes.length > 0, 'Expected at least one /api/* route in server/index.ts');

  const discoverySplit = agentApiSrc.split('export function createAgentDiscoveryRouter(');
  assert.equal(
    discoverySplit.length,
    2,
    'Expected createAgentDiscoveryRouter declaration in server/routes/agentApi.ts',
  );

  const agentApiRoutes = extractRouterPaths(discoverySplit[0], 'router').map((p) =>
    p === '/' ? '/api/agent' : `/api/agent${p}`,
  );
  const discoveryRoutes = extractRouterPaths(discoverySplit[1], 'router');

  assert.ok(agentApiRoutes.length > 0, 'Expected at least one route in createAgentApiRouter');
  assert.ok(discoveryRoutes.length > 0, 'Expected at least one route in createAgentDiscoveryRouter');

  const allRoutes = [...new Set([...coreApiRoutes, ...agentApiRoutes, ...discoveryRoutes])];
  const missing = allRoutes.filter((route) => !FEATURES_DOC.includes(route));

  assert.deepEqual(
    missing,
    [],
    `docs/FEATURES.md is missing HTTP endpoints: ${missing.join(', ')}`,
  );
});

test('docs/FEATURES.md documents every non-legacy runtime environment variable in server/ and shared/', () => {
  const IGNORED_ENV_VARS = new Set([
    // Standard OS/runtime environment variables
    'NODE_ENV',
    'HOME',
    'PATH',
    'USER',
    'TMPDIR',
    'SHELL',
  ]);

  const files = [
    ...walkTsFiles(path.join(REPO_ROOT, 'server')),
    ...walkTsFiles(path.join(REPO_ROOT, 'shared')),
  ];
  const envVars = new Set<string>();
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const match of src.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)\b/g)) {
      if (!IGNORED_ENV_VARS.has(match[1])) {
        envVars.add(match[1]);
      }
    }
  }

  assert.ok(envVars.size > 0, 'Expected at least one process.env.* reference in server/ or shared/');

  const missing = [...envVars].filter((name) => !FEATURES_DOC.includes(`\`${name}\``));
  assert.deepEqual(
    missing,
    [],
    `docs/FEATURES.md is missing environment variables: ${missing.join(', ')}`,
  );
});

test('docs/FEATURES.md owning-code file references all exist on disk', () => {
  const backtickPaths = [
    ...FEATURES_DOC.matchAll(
      /`((?:server|shared|web\/src|scripts|docs|tests|\.agents|\.github)\/[A-Za-z0-9._/-]+)`/g,
    ),
  ].map((m) => m[1]);

  const checkedPaths = [...new Set(backtickPaths)].filter((p) => !p.includes('*'));
  assert.ok(checkedPaths.length > 0, 'Expected owning-code file paths in docs/FEATURES.md');

  const missing = checkedPaths.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)));
  assert.deepEqual(
    missing,
    [],
    `docs/FEATURES.md references non-existent repo paths: ${missing.join(', ')}`,
  );
});

test('repository guides and PR template all point to docs/FEATURES.md', () => {
  const requiredPointers = [
    'README.md',
    'CLAUDE.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.agents/skills/integrate-engine/SKILL.md',
  ];

  const missing = requiredPointers.filter(
    (rel) => !readRepoFile(rel).includes('docs/FEATURES.md'),
  );

  assert.deepEqual(
    missing,
    [],
    `These contributor/agent docs must reference docs/FEATURES.md: ${missing.join(', ')}`,
  );
});
