#!/usr/bin/env node
/**
 * CI TAP verifier for `polydash`.
 *
 * Enforces:
 * 1. Valid, non-empty TAP summary with 0 failed, 0 cancelled, 0 skipped, and 0 todo tests.
 * 2. Zero `# SKIP` or `# TODO` directives anywhere in the TAP stream (including subtests).
 * 3. Every required live loopback security & reorder test appears as a top-level
 *    passing test (`/^ok \d+ - (.+)$/`) with exact title equality and count === 1.
 */
import fs from 'node:fs';

const REQUIRED_LOOPBACK_TESTS = [
  'GET /api/config is blocked (403) on non-loopback bind without POLYDASH_TOKEN (P0-3)',
  'POLYDASH_READ_TOKEN vs POLYDASH_TOKEN separation with POLYDASH_AUTH_READ=true (P1-1)',
  'Browser cookie session login/logout, CSRF origin enforcement, and single-use WS tickets (P1-1, P1-2)',
  'Logout, session rotation, and session expiry immediately close cookie WS sockets and revoke tickets while Bearer WS stays open (P1-4)',
  'Strict Origin check rejects arbitrary loopback ports and accepts exact scheme+host+port and POLYDASH_ALLOWED_ORIGINS (P2-1)',
  'Vite dev proxy preserves Host (changeOrigin: false) and server accepts matching proxied Origin + Host: localhost:5173 while rejecting mismatched port (P2-2)',
  'P2-4: POST /api/nodes/reorder enforces auth & CSRF rules, rejects invalid permutations with 400, and atomically persists valid reorders',
];

function fail(message) {
  console.error(`verify-ci-tap: ${message}`);
  process.exit(1);
}

const tapPath = process.argv[2];
if (!tapPath) {
  fail('Usage: node scripts/verify-ci-tap.mjs <path-to-tap-file>');
}

let tap;
try {
  tap = fs.readFileSync(tapPath, 'utf8');
} catch (err) {
  fail(`Failed to read TAP file "${tapPath}": ${err instanceof Error ? err.message : String(err)}`);
}

const lines = tap.split(/\r?\n/);

// 1. Reject any `# SKIP`, `# TODO`, `not ok`, or non-zero fail/cancelled/skipped/todo summary lines anywhere
for (const line of lines) {
  if (/^\s*(?:not )?ok \d+\b.*#\s*(?:SKIP|TODO)\b/i.test(line)) {
    fail(`Detected skipped or todo test directive: ${line.trim()}`);
  }
  if (/^\s*not ok \d+\b/.test(line)) {
    fail(`Detected failing TAP test line: ${line.trim()}`);
  }
  if (/^\s*#\s*(?:fail|cancelled|skipped|todo)\s+[1-9]\d*$/i.test(line)) {
    fail(`Detected non-zero failure/skip/todo summary line: ${line.trim()}`);
  }
}

// 2. Validate top-level summary metrics (unindented `# <metric> <count>`)
const summaryMetric = (name) => {
  const matches = [...tap.matchAll(new RegExp(`^# ${name} (\\d+)$`, 'gm'))];
  if (matches.length === 0) return null;
  return Number(matches[matches.length - 1][1]);
};

const total = summaryMetric('tests');
const pass = summaryMetric('pass');
const failCount = summaryMetric('fail');
const cancelled = summaryMetric('cancelled');
const skipped = summaryMetric('skipped');
const todo = summaryMetric('todo');

if (total === null || total === 0) {
  fail(`Missing or empty top-level TAP summary in "${tapPath}"`);
}
if (
  failCount !== 0 ||
  cancelled !== 0 ||
  skipped !== 0 ||
  todo !== 0 ||
  pass !== total
) {
  fail(
    `Expected all ${total} tests to pass with 0 fails/skips/todos (pass=${pass}, fail=${failCount}, cancelled=${cancelled}, skipped=${skipped}, todo=${todo})`,
  );
}

// 3. Collect exact top-level passing test titles (no leading whitespace, excluding directives)
const topLevelTitleCounts = new Map();
for (const line of lines) {
  const match = line.match(/^ok \d+ - (.+)$/);
  if (!match) continue;
  const title = match[1];
  if (/#\s*(?:SKIP|TODO)\b/i.test(title)) {
    fail(`Detected directive in top-level test line: ${line}`);
  }
  topLevelTitleCounts.set(title, (topLevelTitleCounts.get(title) ?? 0) + 1);
}

// 4. Require every loopback security & reorder test with exact title equality and count === 1
for (const requiredTitle of REQUIRED_LOOPBACK_TESTS) {
  const count = topLevelTitleCounts.get(requiredTitle) ?? 0;
  if (count !== 1) {
    fail(
      `Required loopback test must pass exactly once as a top-level test (observed count=${count}): ${requiredTitle}`,
    );
  }
}

console.log(
  `Verified ${pass}/${total} tests passed (0 skipped, 0 todo), including all ${REQUIRED_LOOPBACK_TESTS.length} exact loopback security & reorder tests.`,
);
