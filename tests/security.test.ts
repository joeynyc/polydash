import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not determine ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}: ${stderr}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for polydash server on port ${port}: ${stderr}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 4_000);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function canLoopbackConnect(): Promise<boolean> {
  const srv = net.createServer();
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    srv.once('error', () => {
      try {
        srv.close();
      } catch {
        // ignore
      }
      finish(false);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => finish(false));
        return;
      }
      const sock = net.connect({ host: '127.0.0.1', port: addr.port });
      sock.once('connect', () => {
        sock.destroy();
        srv.close(() => finish(true));
      });
      sock.once('error', () => {
        sock.destroy();
        srv.close(() => finish(false));
      });
    });
  });
}

function extractCookiePair(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  const pair = setCookieHeader.split(';')[0]?.trim();
  assert.ok(pair && pair.startsWith('polydash_session='), `Unexpected Set-Cookie: ${setCookieHeader}`);
  return pair;
}

async function openWsExpectSnapshot(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<{ type: string }> {
  return await new Promise((resolve, reject) => {
    const ws = options?.protocols
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options?.headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WS snapshot from ${url}`));
    }, 5_000);
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once('message', (data) => {
      clearTimeout(timer);
      try {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        ws.close();
        resolve(msg);
      } catch (err) {
        ws.close();
        reject(err);
      }
    });
  });
}

async function openWsKeepAlive(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<{ ws: WebSocket; firstMessage: { type: string }; closed: Promise<{ code: number; reason: string }> }> {
  return await new Promise((resolve, reject) => {
    const ws = options?.protocols
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options?.headers });
    let closedResolve: ((ev: { code: number; reason: string }) => void) | null = null;
    const closed = new Promise<{ code: number; reason: string }>((res) => {
      closedResolve = res;
    });
    ws.once('close', (code, reasonBuf) => {
      closedResolve?.({ code, reason: reasonBuf.toString('utf8') });
    });

    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WS snapshot from ${url}`));
    }, 5_000);

    let settled = false;
    ws.once('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.once('message', (data) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      try {
        const firstMessage = JSON.parse(data.toString('utf8')) as { type: string };
        resolve({ ws, firstMessage, closed });
      } catch (err) {
        ws.close();
        reject(err);
      }
    });
  });
}

async function openWsExpectRejected(
  url: string,
  options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    const ws = options?.protocols
      ? new WebSocket(url, options.protocols, { headers: options.headers })
      : new WebSocket(url, { headers: options?.headers });
    let statusCode: number | null = null;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out expecting WS rejection for ${url}`));
    }, 5_000);
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      statusCode = res.statusCode ?? null;
      res.resume();
      ws.terminate();
      resolve(statusCode);
    });
    ws.once('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error(`Expected WS upgrade rejection for ${url}, but connection opened`));
    });
    ws.once('error', () => {
      clearTimeout(timer);
      resolve(statusCode);
    });
  });
}

test('GET /api/config is blocked (403) on non-loopback bind without POLYDASH_TOKEN (P0-3)', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live HTTP auth tests');
    return;
  }

  const port = await getFreePort();
  const child = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '0.0.0.0',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: '',
      POLYDASH_READ_TOKEN: '',
      POLYDASH_AUTH_READ: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child, port);

    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);

    const cfgRes = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(cfgRes.status, 403, 'GET /api/config must return 403 on non-loopback bind without POLYDASH_TOKEN');

    // Read-only telemetry remains open when POLYDASH_AUTH_READ is unset
    const snapRes = await fetch(`http://127.0.0.1:${port}/api/snapshot`);
    assert.equal(snapRes.status, 200);
  } finally {
    await stopServer(child);
  }
});

test('POLYDASH_READ_TOKEN vs POLYDASH_TOKEN separation with POLYDASH_AUTH_READ=true (P1-1)', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live HTTP auth tests');
    return;
  }

  const port = await getFreePort();
  const adminToken = 'test-admin-secret-token-99';
  const readToken = 'test-read-only-secret-token-42';
  const child = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: 'TRUE',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child, port);

    // /api/health and /api/auth/status remain open
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      authReadRequired: boolean;
      authenticated: boolean;
      role: string;
      hasReadToken: boolean;
    };
    assert.equal(statusJson.authReadRequired, true);
    assert.equal(statusJson.authenticated, false);
    assert.equal(statusJson.role, 'none');
    assert.equal(statusJson.hasReadToken, true);

    // Unauthenticated requests to protected endpoints AND root discovery docs return 401 (P2-4)
    for (const p of [
      '/api/snapshot',
      '/api/nodes/spark-1/history',
      '/api/agent',
      '/api/agent/nodes',
      '/api/agent/openapi.json',
      '/api/config',
      '/llms.txt',
      '/llms-full.txt',
      '/AGENTS.md',
      '/.well-known/agent.json',
    ]) {
      const unauth = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(unauth.status, 401, `${p} must return 401 without credentials under POLYDASH_AUTH_READ`);
    }

    // Read-only Bearer token accesses reads AND root discovery docs, but is strictly rejected with 403 on GET /api/config
    for (const p of [
      '/api/snapshot',
      '/api/nodes/spark-1/history',
      '/api/agent',
      '/api/agent/nodes',
      '/api/agent/openapi.json',
      '/llms.txt',
      '/llms-full.txt',
      '/AGENTS.md',
      '/.well-known/agent.json',
    ]) {
      const readRes = await fetch(`http://127.0.0.1:${port}${p}`, {
        headers: { Authorization: `Bearer ${readToken}` },
      });
      assert.equal(readRes.status, 200, `${p} must return 200 with POLYDASH_READ_TOKEN`);
    }
    const readCfg = await fetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    assert.equal(readCfg.status, 403, 'POLYDASH_READ_TOKEN must be rejected with 403 on GET /api/config');

    // Admin Bearer token accesses both reads and GET /api/config
    for (const p of ['/api/snapshot', '/api/agent', '/api/config']) {
      const adminRes = await fetch(`http://127.0.0.1:${port}${p}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminRes.status, 200, `${p} must return 200 with admin POLYDASH_TOKEN`);
    }
  } finally {
    await stopServer(child);
  }
});

test('Browser cookie session login/logout, CSRF origin enforcement, and single-use WS tickets (P1-1, P1-2)', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live HTTP auth tests');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-sec-live-'));
  const port = await getFreePort();
  const adminToken = 'test-admin-cookie-token-777';
  const readToken = 'test-read-cookie-token-333';
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server/index.ts')], {
    cwd: tmpDir,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: 'yes',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child, port);

    // 1. Login with read-only token sets HttpOnly + SameSite=Strict cookie
    const readLogin = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: readToken }),
    });
    assert.equal(readLogin.status, 200);
    const readLoginBody = (await readLogin.json()) as { ok: boolean; role: string };
    assert.equal(readLoginBody.ok, true);
    assert.equal(readLoginBody.role, 'read');
    const setCookieRead = readLogin.headers.get('set-cookie') ?? '';
    assert.match(setCookieRead, /HttpOnly/i);
    assert.match(setCookieRead, /SameSite=Strict/i);
    const readCookie = extractCookiePair(setCookieRead);

    // Read session cookie can read /api/snapshot, rejected with 403 on /api/config and POST /api/nodes
    assert.equal((await fetch(`${baseUrl}/api/snapshot`, { headers: { Cookie: readCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: readCookie } })).status, 403);
    const readMut = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: {
        Cookie: readCookie,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'forbidden-node', host: '192.0.2.50', platform: 'linux-gpu', enabled: false }),
    });
    assert.equal(readMut.status, 403, 'read-only session cookie must be rejected with 403 on POST /api/nodes');

    // 2. Single-use WS ticket minted via POST /api/auth/ws-ticket
    const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: readCookie, Origin: baseUrl },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket, expiresInMs } = (await ticketRes.json()) as { ticket: string; expiresInMs: number };
    assert.ok(typeof ticket === 'string' && ticket.length >= 16);
    assert.equal(expiresInMs, 30_000);

    // First use of ticket succeeds and streams snapshot
    const wsMsg = await openWsExpectSnapshot(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(wsMsg.type, 'snapshot');

    // Reusing the exact same single-use ticket MUST be rejected
    const reuseStatus = await openWsExpectRejected(`${wsBase}/ws?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Origin: baseUrl },
    });
    assert.equal(reuseStatus, 401, 'reused WS ticket must be rejected with 401');

    // Legacy ?token= query param MUST be rejected
    const queryTokenStatus = await openWsExpectRejected(
      `${wsBase}/ws?token=${encodeURIComponent(adminToken)}`,
      { headers: { Origin: baseUrl } },
    );
    assert.equal(queryTokenStatus, 401, 'legacy ?token= WS auth must be rejected');

    // Legacy Sec-WebSocket-Protocol token echo MUST be rejected
    const protoStatus = await openWsExpectRejected(`${wsBase}/ws`, {
      headers: { Origin: baseUrl },
      protocols: ['polydash-v1', adminToken],
    });
    assert.equal(protoStatus, 401, 'Sec-WebSocket-Protocol token auth must be rejected');

    // Valid Bearer header on /ws succeeds
    const bearerWsMsg = await openWsExpectSnapshot(`${wsBase}/ws`, {
      headers: { Origin: baseUrl, Authorization: `Bearer ${readToken}` },
    });
    assert.equal(bearerWsMsg.type, 'snapshot');

    // 3. Login with admin token + CSRF checks on cookie-authenticated mutations
    const adminLogin = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(adminLogin.status, 200);
    const adminLoginBody = (await adminLogin.json()) as { ok: boolean; role: string };
    assert.equal(adminLoginBody.role, 'admin');
    const adminCookie = extractCookiePair(adminLogin.headers.get('set-cookie'));

    assert.equal((await fetch(`${baseUrl}/api/config`, { headers: { Cookie: adminCookie } })).status, 200);

    const nodePayload = JSON.stringify({
      id: 'csrf-check-node',
      name: 'CSRF Check',
      host: '192.0.2.55',
      platform: 'linux-gpu',
      enabled: false,
    });

    // Missing Origin/Referer on cookie-authenticated mutation -> 403
    const noOriginMut = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: nodePayload,
    });
    assert.equal(noOriginMut.status, 403, 'cookie-authenticated mutation without Origin/Referer must be rejected with 403');

    // Disallowed Origin -> 403
    const evilOriginMut = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: nodePayload,
    });
    assert.equal(evilOriginMut.status, 403, 'cookie-authenticated mutation with disallowed Origin must return 403');

    // Allowed same-host Origin -> 201 Created
    const okMut = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: nodePayload,
    });
    assert.equal(okMut.status, 201, 'cookie-authenticated admin mutation with allowed Origin must succeed');

    // 4. Logout revokes session and clears cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: baseUrl },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/i);

    const postLogoutSnap = await fetch(`${baseUrl}/api/snapshot`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(postLogoutSnap.status, 401, 'revoked session cookie must return 401 after logout');
  } finally {
    await stopServer(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Logout, session rotation, and session expiry immediately close cookie WS sockets and revoke tickets while Bearer WS stays open (P1-4)', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live HTTP auth tests');
    return;
  }

  const adminToken = 'p14-admin-token-999';
  const readToken = 'p14-read-token-444';

  // Part A: Logout & session rotation
  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const wsBaseA = `ws://127.0.0.1:${portA}`;
  const childA = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(portA),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: '1',
      POLYDASH_SESSION_TTL_MS: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let bearerConnA: { ws: WebSocket; closed: Promise<{ code: number; reason: string }> } | null = null;
  try {
    await waitForServer(childA, portA);

    // Persistent Bearer WS connection + Bearer-minted unused ticket (must remain unaffected by cookie revocations)
    bearerConnA = await openWsKeepAlive(`${wsBaseA}/ws`, {
      headers: { Origin: baseA, Authorization: `Bearer ${readToken}` },
    });
    assert.equal(bearerConnA.ws.readyState, WebSocket.OPEN);

    const bearerTicketRes = await fetch(`${baseA}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readToken}`, Origin: baseA },
    });
    assert.equal(bearerTicketRes.status, 200);
    const { ticket: bearerTicket } = (await bearerTicketRes.json()) as { ticket: string };

    // 1. Logout closes cookie WS + cookie-ticket WS with 4001 and revokes unused cookie ticket
    const login1 = await fetch(`${baseA}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseA },
      body: JSON.stringify({ token: readToken }),
    });
    assert.equal(login1.status, 200);
    const cookie1 = extractCookiePair(login1.headers.get('set-cookie'));

    const t1OpenRes = await fetch(`${baseA}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie1, Origin: baseA },
    });
    const { ticket: t1Open } = (await t1OpenRes.json()) as { ticket: string };

    const t1UnusedRes = await fetch(`${baseA}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie1, Origin: baseA },
    });
    const { ticket: t1Unused } = (await t1UnusedRes.json()) as { ticket: string };

    const wsCookieTicket1 = await openWsKeepAlive(`${wsBaseA}/ws?ticket=${encodeURIComponent(t1Open)}`, {
      headers: { Origin: baseA },
    });
    const wsCookieDirect1 = await openWsKeepAlive(`${wsBaseA}/ws`, {
      headers: { Origin: baseA, Cookie: cookie1 },
    });

    const logoutRes = await fetch(`${baseA}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie1, Origin: baseA },
    });
    assert.equal(logoutRes.status, 200);

    const [closeTicket1, closeDirect1] = await Promise.all([
      Promise.race([
        wsCookieTicket1.closed,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('ticket WS did not close on logout')), 2_500)),
      ]),
      Promise.race([
        wsCookieDirect1.closed,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('cookie WS did not close on logout')), 2_500)),
      ]),
    ]);
    assert.equal(closeTicket1.code, 4001, 'cookie-ticket WS must close with 4001 on logout');
    assert.equal(closeDirect1.code, 4001, 'cookie-authenticated WS must close with 4001 on logout');

    const revokedStatus1 = await openWsExpectRejected(`${wsBaseA}/ws?ticket=${encodeURIComponent(t1Unused)}`, {
      headers: { Origin: baseA },
    });
    assert.equal(revokedStatus1, 401, 'outstanding cookie WS ticket must be revoked on logout');

    // Bearer WS and Bearer ticket remain completely unaffected
    assert.equal(bearerConnA.ws.readyState, WebSocket.OPEN, 'Bearer WS must stay open after cookie logout');
    const bearerTicketSnap = await openWsExpectSnapshot(`${wsBaseA}/ws?ticket=${encodeURIComponent(bearerTicket)}`, {
      headers: { Origin: baseA },
    });
    assert.equal(bearerTicketSnap.type, 'snapshot', 'Bearer WS ticket must remain valid after cookie logout');

    // 2. Session rotation closes prior session's WS socket (4001) and revokes its outstanding tickets
    const login2 = await fetch(`${baseA}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseA },
      body: JSON.stringify({ token: readToken }),
    });
    const cookie2 = extractCookiePair(login2.headers.get('set-cookie'));

    const { ticket: t2Open } = (await (
      await fetch(`${baseA}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: baseA },
      })
    ).json()) as { ticket: string };
    const { ticket: t2Unused } = (await (
      await fetch(`${baseA}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: baseA },
      })
    ).json()) as { ticket: string };

    const wsRotate = await openWsKeepAlive(`${wsBaseA}/ws?ticket=${encodeURIComponent(t2Open)}`, {
      headers: { Origin: baseA },
    });

    // Rotate session by logging in again while sending cookie2
    const rotateRes = await fetch(`${baseA}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2, Origin: baseA },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(rotateRes.status, 200);

    const closeRotate = await Promise.race([
      wsRotate.closed,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('WS did not close on session rotation')), 2_500)),
    ]);
    assert.equal(closeRotate.code, 4001, 'old session WS must close with 4001 on session rotation');

    const revokedStatus2 = await openWsExpectRejected(`${wsBaseA}/ws?ticket=${encodeURIComponent(t2Unused)}`, {
      headers: { Origin: baseA },
    });
    assert.equal(revokedStatus2, 401, 'old session WS ticket must be revoked on session rotation');
    assert.equal(bearerConnA.ws.readyState, WebSocket.OPEN, 'Bearer WS must stay open after session rotation');
  } finally {
    bearerConnA?.ws.close();
    await stopServer(childA);
  }

  // Part B: Session expiry automatically closes open cookie WS (4001) & revokes ticket while Bearer WS stays open
  const portB = await getFreePort();
  const baseB = `http://127.0.0.1:${portB}`;
  const wsBaseB = `ws://127.0.0.1:${portB}`;
  const childB = spawn(process.execPath, ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(portB),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '1',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_READ_TOKEN: readToken,
      POLYDASH_AUTH_READ: '1',
      POLYDASH_SESSION_TTL_MS: '350',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let bearerConnB: { ws: WebSocket; closed: Promise<{ code: number; reason: string }> } | null = null;
  try {
    await waitForServer(childB, portB);

    bearerConnB = await openWsKeepAlive(`${wsBaseB}/ws`, {
      headers: { Origin: baseB, Authorization: `Bearer ${readToken}` },
    });

    const loginExp = await fetch(`${baseB}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseB },
      body: JSON.stringify({ token: readToken }),
    });
    const cookieExp = extractCookiePair(loginExp.headers.get('set-cookie'));

    const { ticket: tExpOpen } = (await (
      await fetch(`${baseB}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookieExp, Origin: baseB },
      })
    ).json()) as { ticket: string };
    const { ticket: tExpUnused } = (await (
      await fetch(`${baseB}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: cookieExp, Origin: baseB },
      })
    ).json()) as { ticket: string };

    const wsExp = await openWsKeepAlive(`${wsBaseB}/ws?ticket=${encodeURIComponent(tExpOpen)}`, {
      headers: { Origin: baseB },
    });

    const closeExp = await Promise.race([
      wsExp.closed,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('WS did not close after session expiry')), 3_000)),
    ]);
    assert.equal(closeExp.code, 4001, 'expired session WS must close with 4001');

    const expTicketStatus = await openWsExpectRejected(`${wsBaseB}/ws?ticket=${encodeURIComponent(tExpUnused)}`, {
      headers: { Origin: baseB },
    });
    assert.equal(expTicketStatus, 401, 'ticket bound to expired session must be rejected with 401');
    assert.equal(bearerConnB.ws.readyState, WebSocket.OPEN, 'Bearer WS must stay open when cookie session expires');
  } finally {
    bearerConnB?.ws.close();
    await stopServer(childB);
  }
});

test('Strict Origin check rejects arbitrary loopback ports and accepts exact scheme+host+port and POLYDASH_ALLOWED_ORIGINS (P2-1)', async (t) => {
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; re-run outside sandbox to execute live HTTP auth tests');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-p21-origin-'));
  const port = await getFreePort();
  const adminToken = 'p21-admin-origin-token-555';
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;
  const allowedExtraOrigin = 'https://proxy.example.com:8443';
  const allowedViteOrigin = 'http://127.0.0.1:4173';

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server/index.ts')], {
    cwd: tmpDir,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_AUTH_READ: '1',
      POLYDASH_ALLOWED_ORIGINS: `${allowedExtraOrigin},${allowedViteOrigin}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child, port);

    const loginRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookiePair(loginRes.headers.get('set-cookie'));

    const payload = JSON.stringify({
      id: 'origin-check-node',
      name: 'Origin Check',
      host: '192.0.2.77',
      platform: 'linux-gpu',
      enabled: false,
    });

    // Arbitrary loopback ports and scheme mismatches MUST be rejected on BOTH cookie mutations and WS upgrades
    for (const badOrigin of [
      'http://127.0.0.1:9999',
      'http://localhost:12345',
      `https://127.0.0.1:${port}`,
      'https://proxy.example.com:9443',
    ]) {
      const mutRes = await fetch(`${baseUrl}/api/nodes`, {
        method: 'POST',
        headers: { Cookie: adminCookie, Origin: badOrigin, 'Content-Type': 'application/json' },
        body: payload,
      });
      assert.equal(mutRes.status, 403, `cookie mutation from disallowed origin ${badOrigin} must return 403`);

      const wsReject = await openWsExpectRejected(`${wsBase}/ws`, {
        headers: { Cookie: adminCookie, Origin: badOrigin },
      });
      assert.equal(wsReject, 403, `WS upgrade from disallowed origin ${badOrigin} must return 403`);
    }

    // Exact scheme+host+port origin succeeds on mutation & WS
    const exactMut = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(exactMut.status, 201, 'exact scheme+host+port Origin must succeed');

    const exactWs = await openWsExpectSnapshot(`${wsBase}/ws`, {
      headers: { Cookie: adminCookie, Origin: baseUrl },
    });
    assert.equal(exactWs.type, 'snapshot');

    // Explicit POLYDASH_ALLOWED_ORIGINS entries succeed on mutation & WS
    for (const allowOrigin of [allowedExtraOrigin, allowedViteOrigin]) {
      const patchRes = await fetch(`${baseUrl}/api/nodes/origin-check-node`, {
        method: 'PATCH',
        headers: { Cookie: adminCookie, Origin: allowOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Updated from ${allowOrigin}` }),
      });
      assert.equal(patchRes.status, 200, `explicitly allowed origin ${allowOrigin} must succeed on cookie mutation`);

      const allowWs = await openWsExpectSnapshot(`${wsBase}/ws`, {
        headers: { Cookie: adminCookie, Origin: allowOrigin },
      });
      assert.equal(allowWs.type, 'snapshot', `explicitly allowed origin ${allowOrigin} must succeed on WS upgrade`);
    }
  } finally {
    await stopServer(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vite dev proxy preserves Host (changeOrigin: false) and server accepts matching proxied Origin + Host: localhost:5173 while rejecting mismatched port (P2-2)', async (t) => {
  // 1. Static verification of web/vite.config.ts proxy configuration
  const viteConfig = fs.readFileSync(path.join(REPO_ROOT, 'web/vite.config.ts'), 'utf8');
  assert.doesNotMatch(viteConfig, /changeOrigin:\s*true/, 'web/vite.config.ts must NOT set changeOrigin: true on proxy routes');
  for (const route of ['/api', '/ws', '/llms.txt', '/llms-full.txt', '/AGENTS.md', '/.well-known']) {
    const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      viteConfig,
      new RegExp(`['"]${escaped}['"]:\\s*\\{[\\s\\S]*?changeOrigin:\\s*false`),
      `web/vite.config.ts route '${route}' must set changeOrigin: false to preserve Host`,
    );
  }

  // 2. Live HTTP + WebSocket verification of preserved Host: localhost:5173 + Origin: http://localhost:5173
  if (!(await canLoopbackConnect())) {
    t.skip('Loopback TCP connect blocked by sandbox; static Vite config check passed');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polydash-p22-vite-'));
  const port = await getFreePort();
  const adminToken = 'p22-vite-proxy-admin-token';

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server/index.ts')], {
    cwd: tmpDir,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: '127.0.0.1',
      POLYDASH_DEMO: '',
      POLYDASH_TOKEN: adminToken,
      POLYDASH_AUTH_READ: '1',
      // Deliberately NO POLYDASH_ALLOWED_ORIGINS — must work via matching preserved Host + Origin!
      POLYDASH_ALLOWED_ORIGINS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const httpRequestWithHost = (opts: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: opts.method,
          path: opts.path,
          headers: opts.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      if (opts.body) req.write(opts.body);
      req.end();
    });

  try {
    await waitForServer(child, port);

    // Login through simulated Vite proxy (Host: localhost:5173 + Origin: http://localhost:5173)
    const loginRes = await httpRequestWithHost({
      method: 'POST',
      path: '/api/auth/session',
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: adminToken }),
    });
    assert.equal(loginRes.status, 200, 'login with matching Host: localhost:5173 + Origin: http://localhost:5173 must succeed');
    const setCookieRaw = Array.isArray(loginRes.headers['set-cookie'])
      ? loginRes.headers['set-cookie'][0]
      : loginRes.headers['set-cookie'];
    const adminCookie = extractCookiePair(setCookieRaw ?? null);

    const payload = JSON.stringify({
      id: 'vite-proxy-node',
      name: 'Vite Proxy Node',
      host: '192.0.2.88',
      platform: 'linux-gpu',
      enabled: false,
    });

    // Matching proxied Origin + preserved Host: localhost:5173 succeeds on cookie mutation AND WS upgrade
    const okMut = await httpRequestWithHost({
      method: 'POST',
      path: '/api/nodes',
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:5173',
        Cookie: adminCookie,
        'Content-Type': 'application/json',
      },
      body: payload,
    });
    assert.equal(okMut.status, 201, 'cookie mutation with matching Host: localhost:5173 + Origin: http://localhost:5173 must succeed');

    const okWs = await openWsExpectSnapshot(`ws://127.0.0.1:${port}/ws`, {
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:5173',
        Cookie: adminCookie,
      },
    });
    assert.equal(okWs.type, 'snapshot', 'WS upgrade with matching Host: localhost:5173 + Origin: http://localhost:5173 must succeed');

    // Mismatched loopback port Origin: http://localhost:9999 with Host: localhost:5173 MUST be rejected (403)
    const badMut = await httpRequestWithHost({
      method: 'POST',
      path: '/api/nodes',
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:9999',
        Cookie: adminCookie,
        'Content-Type': 'application/json',
      },
      body: payload,
    });
    assert.equal(badMut.status, 403, 'mismatched loopback port Origin: http://localhost:9999 must be rejected with 403');

    const badWs = await openWsExpectRejected(`ws://127.0.0.1:${port}/ws`, {
      headers: {
        Host: 'localhost:5173',
        Origin: 'http://localhost:9999',
        Cookie: adminCookie,
      },
    });
    assert.equal(badWs, 403, 'WS upgrade with mismatched Origin: http://localhost:9999 must be rejected with 403');
  } finally {
    await stopServer(child);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
