import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Socket } from "node:net";
import {
  DEFAULT_LUCEBOX_API_PORT,
  DEFAULT_LUCEBOX_WEBUI_PORT,
  LuceboxCollector,
  type LuceboxHttpGetFn,
} from "../server/collectors/luceboxCollector.ts";
import {
  EngineProbe,
  isLuceServerProps,
  looksLikeLucebox,
  parseLucebox,
  parseLuceServer,
  resetLuceServerTokenState,
} from "../server/collectors/engineProbe.ts";
import type { HttpProbeResponse } from "../server/collectors/ssh.ts";
import {
  ConfigStore,
  ConfigValidationError,
  redactNodeConfig,
} from "../server/config.ts";
import { createDemoCluster } from "../server/demoFixture.ts";
import {
  createAgentApiRouter,
  createAgentDiscoveryRouter,
} from "../server/routes/agentApi.ts";
import {
  createAdminUnlockController,
  type AdminConfigFetchInit,
  type AdminConfigFetchResponse,
} from "../web/src/lib/adminUnlock.ts";
import {
  closeEditModalSession,
  createInitialEditModalSessionState,
  createNodeSaveController,
  openEditModalSession,
  type NodeSaveFetchInit,
  type NodeSaveFetchResponse,
} from "../web/src/lib/nodeSaveSession.ts";
import { ClusterManager } from "../server/store/clusterManager.ts";
import type {
  ClusterSnapshot,
  NodeConfig,
  NodeSnapshot,
} from "../shared/types.ts";

const FAKE_HOST = "192.0.2.50";
const FAKE_API_KEY = "test-lucebox-fake-key-12345";
const FAKE_ROTATED_KEY = "test-lucebox-rotated-key-67890";

function makeLuceboxNodeConfig(overrides: Partial<NodeConfig> = {}): NodeConfig {
  return {
    id: "lucebox-1",
    name: "LuceBox 1",
    platform: "lucebox",
    host: FAKE_HOST,
    connection: "http",
    lanIp: FAKE_HOST,
    apiPort: DEFAULT_LUCEBOX_API_PORT,
    webUiPort: DEFAULT_LUCEBOX_WEBUI_PORT,
    apiKey: FAKE_API_KEY,
    enabled: true,
    order: 0,
    ...overrides,
  };
}

function makeModels200Body(): string {
  return JSON.stringify({
    object: "list",
    data: [
      {
        id: "luceqwen4-35b-fast",
        object: "model",
        created: 1700000000,
        owned_by: "luce",
        context_length: 262144,
        max_context_length: 262144,
      },
    ],
  });
}

function makeProxy401Body(): string {
  return JSON.stringify({
    error: {
      message: "Invalid Lucebox API key",
      type: "lucebox_proxy_error",
    },
  });
}

// ---------------------------------------------------------------------------
// 1. LuceboxCollector tests (injectable httpGet + directHttpGet fetch contract)
// ---------------------------------------------------------------------------

test("LuceboxCollector: authenticated 200 on :8081 and :7744 produces online snapshot with honest nulls and zero apiKey leaks", async () => {
  const calls: Array<{
    host: string;
    port: number;
    urlPath: string;
    headers?: Record<string, string>;
  }> = [];

  const mockHttpGet: LuceboxHttpGetFn = async (
    host,
    port,
    urlPath,
    _timeoutMs,
    headers,
  ): Promise<HttpProbeResponse | null> => {
    calls.push({ host, port, urlPath, headers });
    if (port === 8081 && urlPath === "/health") {
      return {
        status: 200,
        contentType: "application/json",
        server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
        body: JSON.stringify({ status: "ok" }),
      };
    }
    if (port === 8081 && urlPath === "/v1/models") {
      return {
        status: 200,
        contentType: "application/json",
        server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
        body: makeModels200Body(),
      };
    }
    if (port === 7744 && urlPath === "/health") {
      return {
        status: 200,
        contentType: "application/json",
        server: "LuceboxManage/0.1 Python/3.12.3",
        body: JSON.stringify({ ok: true }),
      };
    }
    return null;
  };

  const collector = new LuceboxCollector(makeLuceboxNodeConfig(), {
    httpGet: mockHttpGet,
  });

  const snap = await collector.poll();

  assert.equal(snap.status, "online");
  assert.equal(snap.platform, "lucebox");
  assert.equal(snap.initializing, false);
  assert.equal(snap.stale, false);
  assert.equal(snap.error, null);
  assert.equal(snap.webUiUrl, `http://${FAKE_HOST}:7744`);
  assert.equal(snap.staticInfo.chipLabel, "LuceBox");
  assert.equal(snap.staticInfo.lanIp, FAKE_HOST);

  // Honest null hardware telemetry (never fabricated zeros)
  assert.equal(snap.gpu, null);
  assert.equal(snap.memory, null);
  assert.equal(snap.cpu, null);
  assert.equal(snap.ane, null);
  assert.equal(snap.thermals, null);
  assert.equal(snap.uptimeSec, null);
  assert.deepEqual(snap.storage, []);
  assert.deepEqual(snap.rdma, []);
  assert.ok(snap.unavailable.length >= 6);

  // Engine snapshot
  assert.equal(snap.engines.length, 1);
  const eng = snap.engines[0];
  assert.equal(eng.backend, "lucebox");
  assert.equal(eng.status, "online");
  assert.equal(eng.model, "luceqwen4-35b-fast");
  assert.deepEqual(eng.models, ["luceqwen4-35b-fast"]);
  assert.deepEqual(eng.residentModels, ["luceqwen4-35b-fast"]);
  assert.equal(eng.contextLength, 262144);
  assert.equal(eng.endpoint, `http://${FAKE_HOST}:8081`);
  assert.equal(eng.httpReachable, true);
  assert.equal(eng.directHttpReachable, true);
  assert.equal(eng.decodeTps, null);
  assert.equal(eng.prefillTps, null);
  assert.equal(eng.kvCachePct, null);
  assert.equal(eng.outputTokensTotal, null);
  assert.equal(eng.promptIncludesCached, false);
  assert.equal(eng.extra?.authRequired, false);
  assert.equal(eng.extra?.authStatusCode, null);
  assert.equal(eng.extra?.authStatus, "ok");
  assert.equal(eng.extra?.webUiUrl, `http://${FAKE_HOST}:7744`);

  // Verify Authorization header sent ONLY to :8081 (/health, /v1/models, /v1/lucebox/thermal, /v1/residency), NEVER leaked to :7744
  const apiCalls = calls.filter((c) => c.port === 8081);
  const uiCalls = calls.filter((c) => c.port === 7744);
  assert.equal(apiCalls.length, 4);
  assert.equal(uiCalls.length, 1);
  for (const c of apiCalls) {
    assert.equal(c.headers?.Authorization, `Bearer ${FAKE_API_KEY}`);
  }
  assert.equal(uiCalls[0].headers, undefined);

  // Zero plaintext apiKey anywhere in serialized snapshot
  const serialized = JSON.stringify(snap);
  assert.equal(serialized.includes(FAKE_API_KEY), false);

  collector.dispose();
});

test("LuceboxCollector: 401 lucebox_proxy_error on :8081 + 200 on :7744/health yields degraded status and authRequired", async () => {
  const mockHttpGet: LuceboxHttpGetFn = async (
    _host,
    port,
    urlPath,
  ): Promise<HttpProbeResponse | null> => {
    if (port === 8081 && (urlPath === "/health" || urlPath === "/v1/models")) {
      return {
        status: 401,
        contentType: "application/json",
        server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
        body: makeProxy401Body(),
      };
    }
    if (port === 7744 && urlPath === "/health") {
      return {
        status: 200,
        contentType: "application/json",
        server: "LuceboxManage/0.1 Python/3.12.3",
        body: JSON.stringify({ ok: true }),
      };
    }
    return null;
  };

  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig({ apiKey: undefined }),
    mockHttpGet,
  );
  const snap = await collector.poll();

  assert.equal(snap.status, "degraded");
  assert.equal(snap.platform, "lucebox");
  assert.equal(snap.webUiUrl, `http://${FAKE_HOST}:7744`);
  assert.ok(snap.error && snap.error.includes("401"));

  assert.equal(snap.engines.length, 1);
  const eng = snap.engines[0];
  assert.equal(eng.backend, "lucebox");
  assert.equal(eng.status, "degraded");
  assert.equal(eng.extra?.authRequired, true);
  assert.equal(eng.extra?.authStatus, "unauthorized");
  assert.equal(eng.directHttpReachable, false);
  assert.equal(eng.httpReachable, false);
  assert.deepEqual(eng.residentModels, []);
  assert.equal(eng.model, null);

  collector.dispose();
});

test("LuceboxCollector: unreachable :8081 and :7744 yields offline status", async () => {
  const mockHttpGet: LuceboxHttpGetFn = async () => null;

  const collector = new LuceboxCollector(makeLuceboxNodeConfig(), {
    httpGet: mockHttpGet,
  });
  const snap = await collector.poll();

  assert.equal(snap.status, "offline");
  assert.equal(snap.initializing, false);
  assert.equal(snap.engines.length, 0);
  assert.equal(snap.gpu, null);
  assert.equal(snap.memory, null);
  assert.ok(snap.error && /Unable to reach/i.test(snap.error));
  assert.equal(JSON.stringify(snap).includes(FAKE_API_KEY), false);

  collector.dispose();
});

test("LuceboxCollector via directHttpGet uses HTTP GET only and never leaks Bearer key to :7744", async (t) => {
  const observed: Array<{
    url: string;
    method: string;
    authHeader: string | null;
  }> = [];

  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const hdrs = new Headers(init?.headers);
      observed.push({
        url,
        method,
        authHeader: hdrs.get("authorization"),
      });

      const parsed = new URL(url);
      if (parsed.port === "8081" && parsed.pathname === "/health") {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
          },
        });
      }
      if (parsed.port === "8081" && parsed.pathname === "/v1/models") {
        return new Response(makeModels200Body(), {
          status: 200,
          headers: {
            "content-type": "application/json",
            server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
          },
        });
      }
      if (parsed.port === "7744" && parsed.pathname === "/health") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            server: "LuceboxManage/0.1 Python/3.12.3",
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  );

  // No injected httpGet -> exercises real directHttpGet
  const collector = new LuceboxCollector(makeLuceboxNodeConfig());
  const snap = await collector.poll();

  assert.equal(snap.status, "online");
  assert.equal(observed.length, 5);

  for (const req of observed) {
    assert.equal(req.method, "GET", `Expected GET only, got ${req.method} for ${req.url}`);
    assert.notEqual(req.method, "HEAD");
    assert.notEqual(req.method, "OPTIONS");
    if (req.url.includes(":8081/")) {
      assert.equal(req.authHeader, `Bearer ${FAKE_API_KEY}`);
    } else if (req.url.includes(":7744/")) {
      assert.equal(
        req.authHeader,
        null,
        "Bearer API key must NEVER be sent to :7744 management UI",
      );
    }
  }

  assert.equal(
    snap.engines[0]?.extra?.serverHeader,
    "LuceboxPrivateAPI/0.1 Python/3.12.3",
  );
  assert.equal(JSON.stringify(snap).includes(FAKE_API_KEY), false);

  collector.dispose();
});

// ---------------------------------------------------------------------------
// 2. EngineProbe fingerprinting (looksLikeLucebox & parseLucebox)
// ---------------------------------------------------------------------------

test("looksLikeLucebox detects Server header, 401 lucebox_proxy_error, and owned_by: luce", () => {
  // 1. Server header match
  assert.equal(
    looksLikeLucebox({
      healthRes: {
        status: 200,
        contentType: "application/json",
        server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
        body: '{"status":"ok"}',
      },
    }),
    true,
  );

  // 2. 401 lucebox_proxy_error JSON match (even without Server header)
  assert.equal(
    looksLikeLucebox({
      modelsRes: {
        status: 401,
        contentType: "application/json",
        body: makeProxy401Body(),
      },
    }),
    true,
  );

  // 3. /v1/models owned_by: "luce" match (even without Server header)
  assert.equal(
    looksLikeLucebox({
      modelsRes: {
        status: 200,
        contentType: "application/json",
        body: makeModels200Body(),
      },
    }),
    true,
  );

  // 4. Generic vLLM / OpenAI-compatible server must NOT match LuceBox
  assert.equal(
    looksLikeLucebox({
      healthRes: { status: 200, contentType: "application/json", body: '{"status":"ok"}' },
      modelsRes: {
        status: 200,
        contentType: "application/json",
        server: "uvicorn",
        body: JSON.stringify({
          object: "list",
          data: [{ id: "Qwen/Qwen3-32B", owned_by: "vllm", max_model_len: 32768 }],
        }),
      },
    }),
    false,
  );
});

test("parseLucebox returns honest nulls, contextLength, residentModels on 200, and authRequired on 401", () => {
  const okSnap = parseLucebox({
    engineId: "lucebox-1:8081",
    nodeId: "lucebox-1",
    port: 8081,
    via: "direct",
    endpoint: `http://${FAKE_HOST}:8081`,
    bindAddress: "0.0.0.0",
    webUiUrl: `http://${FAKE_HOST}:7744`,
    healthRes: {
      status: 200,
      contentType: "application/json",
      server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
      body: '{"status":"ok"}',
    },
    modelsRes: {
      status: 200,
      contentType: "application/json",
      server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
      body: makeModels200Body(),
    },
  });

  assert.equal(okSnap.backend, "lucebox");
  assert.equal(okSnap.status, "online");
  assert.equal(okSnap.model, "luceqwen4-35b-fast");
  assert.deepEqual(okSnap.residentModels, ["luceqwen4-35b-fast"]);
  assert.equal(okSnap.contextLength, 262144);
  assert.equal(okSnap.decodeTps, null);
  assert.equal(okSnap.prefillTps, null);
  assert.equal(okSnap.kvCachePct, null);
  assert.equal(okSnap.slots.total, null);
  assert.equal(okSnap.outputTokensTotal, null);
  assert.equal(okSnap.directHttpReachable, true);
  assert.equal(okSnap.extra?.ownedBy, "luce");

  const unauthSnap = parseLucebox({
    engineId: "lucebox-1:8081",
    nodeId: "lucebox-1",
    port: 8081,
    via: "direct",
    endpoint: `http://${FAKE_HOST}:8081`,
    bindAddress: "0.0.0.0",
    healthRes: {
      status: 401,
      contentType: "application/json",
      server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
      body: makeProxy401Body(),
    },
    modelsRes: {
      status: 401,
      contentType: "application/json",
      server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
      body: makeProxy401Body(),
    },
  });

  assert.equal(unauthSnap.backend, "lucebox");
  assert.equal(unauthSnap.status, "degraded");
  assert.equal(unauthSnap.model, null);
  assert.deepEqual(unauthSnap.residentModels, []);
  assert.equal(unauthSnap.directHttpReachable, false);
  assert.equal(unauthSnap.extra?.authRequired, true);
  assert.equal(unauthSnap.extra?.authStatus, "unauthorized");
});

test("EngineProbe.probeNodeEngines prioritizes lucebox ahead of vllm and openai-compat", async (t) => {
  const linuxHost: NodeConfig = {
    id: "host-1",
    name: "Host 1",
    platform: "linux-gpu",
    host: FAKE_HOST,
    lanIp: FAKE_HOST,
    connection: "ssh",
    enabled: true,
    order: 0,
  };

  let mode: "server-header" | "proxy-401" | "owned-by-luce" = "server-header";

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const pathname = new URL(input.toString()).pathname;
    if (mode === "server-header") {
      if (pathname === "/health") {
        return new Response('{"status":"ok"}', {
          status: 200,
          headers: {
            "content-type": "application/json",
            server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
          },
        });
      }
      if (pathname === "/v1/models") {
        // Deliberately omit owned_by: "luce" and include vLLM-looking field to ensure Server header wins
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "custom-model", owned_by: "vllm", max_model_len: 131072 }],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    }

    if (mode === "proxy-401") {
      if (pathname === "/health" || pathname === "/v1/models") {
        return new Response(makeProxy401Body(), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }

    // owned-by-luce without Server header
    if (pathname === "/health") {
      return new Response('{"status":"ok"}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (pathname === "/v1/models") {
      return new Response(makeModels200Body(), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  const probe = new EngineProbe();
  const portEntry = [{ port: 8081, bind: "0.0.0.0", process: "python3", pid: 100 }];

  mode = "server-header";
  const [byServer] = await probe.probeNodeEngines(linuxHost, FAKE_HOST, portEntry, []);
  assert.equal(byServer?.backend, "lucebox");
  assert.equal(byServer?.status, "online");
  assert.equal(byServer?.model, "custom-model");

  mode = "proxy-401";
  const [by401] = await probe.probeNodeEngines(linuxHost, FAKE_HOST, portEntry, []);
  assert.equal(by401?.backend, "lucebox");
  assert.equal(by401?.status, "degraded");
  assert.equal(by401?.extra?.authRequired, true);
  assert.deepEqual(by401?.residentModels, []);

  mode = "owned-by-luce";
  const [byOwner] = await probe.probeNodeEngines(linuxHost, FAKE_HOST, portEntry, []);
  assert.equal(byOwner?.backend, "lucebox");
  assert.equal(byOwner?.status, "online");
  assert.equal(byOwner?.model, "luceqwen4-35b-fast");
  assert.equal(byOwner?.contextLength, 262144);
});

// ---------------------------------------------------------------------------
// 3. ConfigStore validation & strict secret redaction
// ---------------------------------------------------------------------------

test("ConfigStore validates lucebox/http fields, rejects unsafe apiKey, preserves/clears on updateNode, and redacts via getRedacted()", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-lucebox-cfg-"));
  const filePath = path.join(tmpDir, "nodes.json");
  try {
    const store = new ConfigStore({ filePath });

    // Accepts lucebox + http + apiPort + webUiPort + apiKey
    const added = store.addNode({
      id: "lucebox-1",
      name: "LuceBox 1",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "http",
      apiPort: 8081,
      webUiPort: 7744,
      apiKey: FAKE_API_KEY,
    });
    assert.equal(added.platform, "lucebox");
    assert.equal(added.connection, "http");
    assert.equal(added.apiPort, 8081);
    assert.equal(added.webUiPort, 7744);
    assert.equal(added.apiKey, FAKE_API_KEY);

    // Defaults connection to "http" when platform === "lucebox" and connection omitted
    const defaulted = store.addNode({
      id: "lucebox-2",
      name: "LuceBox 2",
      platform: "lucebox",
      host: "192.0.2.51",
    });
    assert.equal(defaulted.connection, "http");

    // Redaction strips apiKey completely and sets hasApiKey accurately
    const redacted = store.getRedacted();
    assert.equal(JSON.stringify(redacted).includes(FAKE_API_KEY), false);
    const r1 = redacted.nodes.find((n) => n.id === "lucebox-1")!;
    const r2 = redacted.nodes.find((n) => n.id === "lucebox-2")!;
    assert.equal("apiKey" in r1, false);
    assert.equal(r1.hasApiKey, true);
    assert.equal("apiKey" in r2, false);
    assert.equal(r2.hasApiKey, false);

    // redactNodeConfig helper does not mutate original node object
    const singleRedacted = redactNodeConfig(added);
    assert.equal("apiKey" in singleRedacted, false);
    assert.equal(singleRedacted.hasApiKey, true);
    assert.equal(added.apiKey, FAKE_API_KEY);

    // Rejects control chars / newlines and overly long apiKey
    for (const badKey of [
      "bad\nkey",
      "bad\rkey",
      "bad\r\nX-Injected: 1",
      "bad\x00key",
      "x".repeat(513),
    ]) {
      assert.throws(
        () =>
          store.addNode({
            id: "lucebox-bad",
            name: "Bad",
            platform: "lucebox",
            host: "192.0.2.52",
            connection: "http",
            apiKey: badKey,
          }),
        ConfigValidationError,
      );
    }

    // Rejects invalid apiPort / webUiPort
    assert.throws(
      () =>
        store.addNode({
          id: "lucebox-badport",
          name: "Bad Port",
          platform: "lucebox",
          host: "192.0.2.53",
          connection: "http",
          apiPort: 70000,
        }),
      ConfigValidationError,
    );
    assert.throws(
      () =>
        store.addNode({
          id: "lucebox-baduiport",
          name: "Bad UI Port",
          platform: "lucebox",
          host: "192.0.2.54",
          connection: "http",
          webUiPort: 0,
        }),
      ConfigValidationError,
    );

    // updateNode preserves apiKey ONLY on same-origin metadata edits
    const renamed = store.updateNode("lucebox-1", {
      name: "LuceBox Primary",
      webUiPort: 7745,
      apiKey: undefined,
    });
    assert.equal(renamed.name, "LuceBox Primary");
    assert.equal(renamed.webUiPort, 7745);
    assert.equal(renamed.apiKey, FAKE_API_KEY);

    // P0-1: Changing apiPort or host with apiKey omitted/undefined MUST be rejected
    assert.throws(
      () => store.updateNode("lucebox-1", { apiPort: 8082, apiKey: undefined }),
      ConfigValidationError,
    );
    assert.throws(
      () => store.updateNode("lucebox-1", { host: "192.0.2.59" }),
      ConfigValidationError,
    );

    // Explicit new apiKey or explicit clear allows changing apiPort/host
    const movedWithKey = store.updateNode("lucebox-1", {
      apiPort: 8082,
      apiKey: FAKE_ROTATED_KEY,
    });
    assert.equal(movedWithKey.apiPort, 8082);
    assert.equal(movedWithKey.apiKey, FAKE_ROTATED_KEY);
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "lucebox-1")?.hasApiKey,
      true,
    );
    assert.equal(JSON.stringify(store.getRedacted()).includes(FAKE_ROTATED_KEY), false);

    const movedWithClear = store.updateNode("lucebox-1", {
      host: "192.0.2.59",
      apiKey: null,
    });
    assert.equal(movedWithClear.host, "192.0.2.59");
    assert.equal(movedWithClear.apiKey, undefined);

    // updateNode clears apiKey on explicit "" and null
    store.updateNode("lucebox-1", { apiKey: FAKE_API_KEY });
    const clearedEmpty = store.updateNode("lucebox-1", { apiKey: "" });
    assert.equal(clearedEmpty.apiKey, undefined);
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "lucebox-1")?.hasApiKey,
      false,
    );

    store.updateNode("lucebox-1", { apiKey: FAKE_API_KEY });
    const clearedNull = store.updateNode("lucebox-1", { apiKey: null });
    assert.equal(clearedNull.apiKey, undefined);
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "lucebox-1")?.hasApiKey,
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Round 10 Security, Protocol, Status & Live Thermal/Residency Tests
// ---------------------------------------------------------------------------

test("R10 P0-1: leaving lucebox clears apiKey, non-lucebox rejects apiKey, and generic EngineProbe NEVER sends stored apiKey to arbitrary ports", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r10-p01-"));
  const filePath = path.join(tmpDir, "nodes.json");
  try {
    const store = new ConfigStore({ filePath });
    store.addNode({
      id: "lb-1",
      name: "LuceBox 1",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "http",
      apiPort: 8081,
      apiKey: FAKE_API_KEY,
    });

    // Rejects non-empty apiKey on non-lucebox node
    assert.throws(
      () =>
        store.addNode({
          id: "gpu-key",
          name: "GPU Key",
          platform: "linux-gpu",
          host: "192.0.2.21",
          connection: "ssh",
          apiKey: FAKE_API_KEY,
        }),
      ConfigValidationError,
    );

    // Switching platform away from lucebox automatically clears stored apiKey
    const migrated = store.updateNode("lb-1", {
      platform: "linux-gpu",
      connection: "ssh",
    });
    assert.equal(migrated.platform, "linux-gpu");
    assert.equal(migrated.connection, "ssh");
    assert.equal(migrated.apiKey, undefined);
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "lb-1")?.hasApiKey,
      false,
    );
    assert.equal(
      fs.readFileSync(filePath, "utf8").includes(FAKE_API_KEY),
      false,
    );

    // Generic EngineProbe must NEVER send node.apiKey to any discovered port, even on 401
    const seenAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = input.toString();
        const hdrs = new Headers(init?.headers);
        seenAuthHeaders.push({ url, auth: hdrs.get("authorization") });
        return new Response(makeProxy401Body(), {
          status: 401,
          headers: {
            "content-type": "application/json",
            server: "LuceboxPrivateAPI/0.1 Python/3.12.3",
          },
        });
      },
    );

    const nodeWithKey = makeLuceboxNodeConfig({
      platform: "linux-gpu",
      connection: "ssh",
      apiKey: FAKE_API_KEY,
      extraPorts: [9001],
    });
    const probe = new EngineProbe();
    await probe.probeNodeEngines(
      nodeWithKey,
      FAKE_HOST,
      [{ port: 9001, bind: "0.0.0.0", process: "python3", pid: 42 }],
      [],
    );
    assert.ok(seenAuthHeaders.length > 0, "probe should have attempted HTTP requests");
    for (const req of seenAuthHeaders) {
      assert.equal(
        req.auth,
        null,
        `EngineProbe must NEVER send Authorization header to ${req.url}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R10 P1-1: repeated saves under permissive 022 umask preserve 0600 on nodes.json & corrupt backups and 0700 on new directories", () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r10-p11-"));
  const nestedDir = path.join(baseTmp, "private-cfg");
  const filePath = path.join(nestedDir, "nodes.json");
  const prevUmask = process.umask(0o022);
  try {
    const store = new ConfigStore({ filePath });
    store.addNode({
      id: "lb-perm",
      name: "LuceBox Perm",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "http",
      apiKey: FAKE_API_KEY,
    });

    assert.equal(fs.statSync(nestedDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    // Second save under permissive 022 umask must STILL produce 0600
    store.updateNode("lb-perm", { name: "LuceBox Perm 2" });
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    // Corrupt backup created during reload of invalid JSON must also be 0600
    fs.writeFileSync(filePath, "{ invalid json", { mode: 0o644 });
    const corruptStore = new ConfigStore({ filePath });
    assert.ok(corruptStore.getLoadIssues().length > 0);
    const backups = fs
      .readdirSync(nestedDir)
      .filter((f) => f.startsWith("nodes.json.corrupt."));
    assert.ok(backups.length >= 1, "expected a corrupt backup file");
    for (const backup of backups) {
      assert.equal(
        fs.statSync(path.join(nestedDir, backup)).mode & 0o777,
        0o600,
      );
    }
  } finally {
    process.umask(prevUmask);
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test("R10 P1-2: malformed JSON containing an unquoted apiKey leaks ZERO secret fragments into loadIssues or console.error", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r10-p12-"));
  const filePath = path.join(tmpDir, "nodes.json");
  const SECRET_CANARY = "UNQUOTED_LUCEBOX_SECRET_CANARY_987654321";
  const loggedLines: string[] = [];

  t.mock.method(console, "error", (...args: unknown[]) => {
    loggedLines.push(args.map((a) => String(a)).join(" "));
  });

  try {
    // Unquoted secret value causes Node 24 JSON.parse SyntaxError message to include the token
    fs.writeFileSync(
      filePath,
      `{"pollIntervalMs":2500,"nodes":[{"id":"lb-1","platform":"lucebox","connection":"http","host":"192.0.2.50","apiKey":${SECRET_CANARY}}]}`,
      { mode: 0o600 },
    );

    const store = new ConfigStore({ filePath });
    const issues = store.getLoadIssues();
    assert.ok(issues.length > 0, "malformed JSON must record a load issue");

    const combinedIssues = issues.join("\n");
    const combinedLogs = loggedLines.join("\n");
    assert.equal(combinedIssues.includes(SECRET_CANARY), false);
    assert.equal(combinedIssues.includes("UNQUOTED_LUCEBOX"), false);
    assert.equal(combinedLogs.includes(SECRET_CANARY), false);
    assert.equal(combinedLogs.includes("UNQUOTED_LUCEBOX"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R10 P1-3: host 127.0.0.1 + lanIp 192.0.2.50 never advertises LAN as directHttpReachable, and HTML 200 responses are rejected", async () => {
  // 1. Loopback host with lanIp configured: probes 127.0.0.1 only, never advertises LAN as directHttpReachable
  const probedHosts: string[] = [];
  const loopbackCollector = new LuceboxCollector(
    makeLuceboxNodeConfig({
      host: "127.0.0.1",
      lanIp: FAKE_HOST,
    }),
    async (host, port, urlPath): Promise<HttpProbeResponse | null> => {
      probedHosts.push(host);
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        };
      }
      return null;
    },
  );

  const loopbackSnap = await loopbackCollector.poll();
  assert.equal(loopbackSnap.status, "online");
  assert.ok(probedHosts.every((h) => h === "127.0.0.1"));
  assert.equal(loopbackSnap.engines.length, 1);
  assert.equal(loopbackSnap.engines[0].endpoint, "http://127.0.0.1:8081");
  assert.equal(loopbackSnap.engines[0].directHttpReachable, false);
  loopbackCollector.dispose();

  // 2. HTML 200 response on /health and /v1/models must be rejected (never online / directHttpReachable)
  const htmlCollector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, _urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 8081) {
        return {
          status: 200,
          contentType: "text/html; charset=utf-8",
          server: "LuceboxPrivateAPI/0.1",
          body: "<!doctype html><html><body>Login Portal</body></html>",
        };
      }
      if (port === 7744) {
        return {
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<html><body>Portal</body></html>",
        };
      }
      return null;
    },
  );

  const htmlSnap = await htmlCollector.poll();
  assert.equal(htmlSnap.status, "degraded");
  assert.equal(htmlSnap.engines.length, 1);
  assert.equal(htmlSnap.engines[0].status, "degraded");
  assert.equal(htmlSnap.engines[0].httpReachable, false);
  assert.equal(htmlSnap.engines[0].directHttpReachable, false);
  assert.deepEqual(htmlSnap.engines[0].residentModels, []);
  htmlCollector.dispose();

  // parseLucebox also rejects HTML 200 directly
  const htmlEng = parseLucebox({
    engineId: "lb:8081",
    nodeId: "lb",
    port: 8081,
    via: "direct",
    endpoint: `http://${FAKE_HOST}:8081`,
    healthRes: {
      status: 200,
      contentType: "text/html",
      server: "LuceboxPrivateAPI/0.1",
      body: "<html>OK</html>",
    },
    modelsRes: {
      status: 200,
      contentType: "text/html",
      server: "LuceboxPrivateAPI/0.1",
      body: "<html>Models</html>",
    },
  });
  assert.equal(htmlEng.status, "degraded");
  assert.equal(htmlEng.directHttpReachable, false);
  assert.equal(htmlEng.httpReachable, false);
  assert.deepEqual(htmlEng.residentModels, []);
});

test("R10 P2-1: health 200 + models 403 yields degraded 403 auth error; dual 503 yields non-auth error (never unauthorized)", async () => {
  // 1. /health 200 + /v1/models 403 -> both node and engine degraded with 403 forbidden
  const forbiddenCollector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 403,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ error: { message: "Forbidden" } }),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        };
      }
      return null;
    },
  );

  const forbiddenSnap = await forbiddenCollector.poll();
  assert.equal(forbiddenSnap.status, "degraded");
  assert.ok(forbiddenSnap.error && forbiddenSnap.error.includes("403"));
  assert.equal(forbiddenSnap.error?.includes("401"), false);
  assert.equal(forbiddenSnap.engines.length, 1);
  assert.equal(forbiddenSnap.engines[0].status, "degraded");
  assert.equal(forbiddenSnap.engines[0].extra?.authRequired, true);
  assert.equal(forbiddenSnap.engines[0].extra?.authStatusCode, 403);
  assert.equal(forbiddenSnap.engines[0].extra?.authStatus, "forbidden");
  assert.equal(forbiddenSnap.engines[0].extra?.httpStatus, 403);
  assert.equal(forbiddenSnap.engines[0].directHttpReachable, false);
  assert.deepEqual(forbiddenSnap.engines[0].residentModels, []);
  forbiddenCollector.dispose();

  // 2. Dual 503 on :8081 -> degraded non-auth error (NOT unauthorized / NOT authRequired)
  const svcUnavailCollector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 8081 && (urlPath === "/health" || urlPath === "/v1/models")) {
        return {
          status: 503,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ error: { message: "Backend loading model" } }),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        };
      }
      return null;
    },
  );

  const snap503 = await svcUnavailCollector.poll();
  assert.equal(snap503.status, "degraded");
  assert.ok(snap503.error && snap503.error.includes("503"));
  assert.equal(snap503.error?.includes("401"), false);
  assert.equal(snap503.engines.length, 1);
  assert.equal(snap503.engines[0].status, "degraded");
  assert.equal(snap503.engines[0].extra?.authRequired, false);
  assert.equal(snap503.engines[0].extra?.authStatusCode, null);
  assert.equal(snap503.engines[0].extra?.authStatus, "error");
  assert.equal(snap503.engines[0].extra?.httpStatus, 503);
  assert.equal(snap503.engines[0].directHttpReachable, false);
  svcUnavailCollector.dispose();
});

test("R10 P2-3 (updated for SSH): ConfigStore allows lucebox+http or lucebox+ssh, rejects lucebox+local and non-lucebox+http, and clears apiKey on http->ssh", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r10-p23-"));
  const filePath = path.join(tmpDir, "nodes.json");
  try {
    const store = new ConfigStore({ filePath });

    // addNode allows lucebox + ssh (no apiKey)
    const lbSsh = store.addNode({
      id: "good-lb-ssh",
      name: "Good LB SSH",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "ssh",
      sshUser: "ops",
      webUiPort: 7744,
    });
    assert.equal(lbSsh.platform, "lucebox");
    assert.equal(lbSsh.connection, "ssh");
    assert.equal(lbSsh.webUiPort, 7744);
    assert.equal(lbSsh.apiKey, undefined);

    // lucebox + ssh rejects non-empty apiKey
    assert.throws(
      () =>
        store.addNode({
          id: "bad-lb-ssh-key",
          name: "Bad LB SSH Key",
          platform: "lucebox",
          host: "192.0.2.55",
          connection: "ssh",
          apiKey: FAKE_API_KEY,
        }),
      ConfigValidationError,
    );

    // addNode still rejects lucebox + local and non-lucebox + http
    assert.throws(
      () =>
        store.addNode({
          id: "bad-lb-local",
          name: "Bad LB Local",
          platform: "lucebox",
          host: "localhost",
          connection: "local",
        }),
      ConfigValidationError,
    );
    assert.throws(
      () =>
        store.addNode({
          id: "bad-linux-http",
          name: "Bad Linux HTTP",
          platform: "linux-gpu",
          host: "192.0.2.21",
          connection: "http",
        }),
      ConfigValidationError,
    );
    assert.throws(
      () =>
        store.addNode({
          id: "bad-dgx-http",
          name: "Bad DGX HTTP",
          platform: "dgx-spark",
          host: "192.0.2.11",
          connection: "http",
        }),
      ConfigValidationError,
    );
    assert.throws(
      () =>
        store.addNode({
          id: "bad-apple-http",
          name: "Bad Apple HTTP",
          platform: "apple-silicon",
          host: "192.0.2.31",
          connection: "http",
        }),
      ConfigValidationError,
    );

    // updateNode: lucebox http -> ssh succeeds and automatically clears stored apiKey
    store.addNode({
      id: "good-lb",
      name: "Good LB",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "http",
      apiKey: FAKE_API_KEY,
    });
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "good-lb")?.hasApiKey,
      true,
    );
    const switchedToSsh = store.updateNode("good-lb", { connection: "ssh" });
    assert.equal(switchedToSsh.platform, "lucebox");
    assert.equal(switchedToSsh.connection, "ssh");
    assert.equal(switchedToSsh.apiKey, undefined);
    assert.equal(
      store.getRedacted().nodes.find((n) => n.id === "good-lb")?.hasApiKey,
      false,
    );
    assert.equal(
      fs.readFileSync(filePath, "utf8").includes(FAKE_API_KEY),
      false,
    );

    // updateNode still rejects lucebox -> local and non-lucebox + http
    assert.throws(
      () => store.updateNode("good-lb", { connection: "local" }),
      ConfigValidationError,
    );
    store.updateNode("good-lb", { connection: "http" });
    assert.throws(
      () => store.updateNode("good-lb", { platform: "linux-gpu" }),
      ConfigValidationError,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R10 Thermal/Residency: LuceboxCollector parses /v1/lucebox/thermal (idle vs active) and /v1/residency cleanly and degrades gracefully on 404", async () => {
  const GiB = 1024 ** 3;
  let scenario: "idle" | "active" | "404" = "idle";

  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 7744 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        };
      }
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 8081 && urlPath === "/v1/lucebox/thermal") {
        if (scenario === "404") {
          return { status: 404, contentType: "text/plain", body: "Not Found" };
        }
        if (scenario === "idle") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              active: 0,
              queued: 0,
              phase: "idle",
              decode_tok_s: 42.34,
              prefill_tok_s: 310.52,
              duty_60s: 0.125,
              queued_prompt_tokens: 0,
            }),
          };
        }
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            active: 2,
            queued: 1,
            phase: "mixed",
            decode_tok_s: 38.74,
            prefill_tok_s: 420.41,
            duty_60s: 0.85,
            queued_prompt_tokens: 1536,
          }),
        };
      }
      if (port === 8081 && urlPath === "/v1/residency") {
        if (scenario === "404") {
          return { status: 404, contentType: "text/plain", body: "Not Found" };
        }
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            state: "resident",
            supported: true,
            gpus: [
              { gpu: 0, bytes: Math.round(26.4 * GiB), keepable: true, released: false },
              { gpu: 1, bytes: Math.round(35.5 * GiB), keepable: true, released: false },
              { gpu: 2, bytes: Math.round(10.0 * GiB), keepable: false, released: true },
            ],
          }),
        };
      }
      return null;
    },
  );

  // 1. Idle thermal + residency: EMA preserved in extra, live TPS is 0 (does not inflate fleet TPS), residency sums non-released GPUs
  scenario = "idle";
  const idleSnap = await collector.poll();
  assert.equal(idleSnap.status, "online");
  assert.equal(idleSnap.gpu, null);
  assert.equal(idleSnap.memory, null);
  assert.equal(idleSnap.cpu, null);
  const idleEng = idleSnap.engines[0];
  assert.equal(idleEng.activeRequests, 0);
  assert.equal(idleEng.queuedRequests, 0);
  assert.equal(idleEng.slots.running, 0);
  assert.equal(idleEng.slots.waiting, 0);
  assert.equal(idleEng.decodeTps, 0);
  assert.equal(idleEng.prefillTps, 0);
  assert.equal(idleEng.extra?.emaDecodeTps, 42.3);
  assert.equal(idleEng.extra?.emaPrefillTps, 310.5);
  assert.equal(idleEng.extra?.phase, "idle");
  assert.equal(idleEng.extra?.duty60s, 0.125);
  assert.equal(idleEng.vramUsedGiB, 61.9);
  assert.equal(idleEng.extra?.residentState, "resident");
  assert.equal(idleEng.extra?.residentGpuCount, 2);
  assert.equal(idleEng.extra?.residentGpus, "GPU0 26.4 GiB · GPU1 35.5 GiB");

  // 2. Active mixed thermal: live decodeTps & prefillTps populated alongside active/queued
  scenario = "active";
  const activeSnap = await collector.poll();
  const activeEng = activeSnap.engines[0];
  assert.equal(activeEng.activeRequests, 2);
  assert.equal(activeEng.queuedRequests, 1);
  assert.equal(activeEng.slots.running, 2);
  assert.equal(activeEng.slots.waiting, 1);
  assert.equal(activeEng.decodeTps, 38.7);
  assert.equal(activeEng.prefillTps, 420.4);
  assert.equal(activeEng.extra?.phase, "mixed");
  assert.equal(activeEng.extra?.queuedPromptTokens, 1536);

  // 3. 404 on thermal & residency degrades gracefully (node stays online with honest nulls)
  scenario = "404";
  const fallbackSnap = await collector.poll();
  assert.equal(fallbackSnap.status, "online");
  const fallbackEng = fallbackSnap.engines[0];
  assert.equal(fallbackEng.decodeTps, null);
  assert.equal(fallbackEng.prefillTps, null);
  assert.equal(fallbackEng.vramUsedGiB, null);
  assert.equal(fallbackEng.deviceMemBytes, null);
  assert.deepEqual(fallbackEng.residentModels, ["luceqwen4-35b-fast"]);
  assert.equal(fallbackEng.extra?.emaDecodeTps, undefined);
  assert.equal(fallbackEng.extra?.residentGpus, undefined);

  collector.dispose();
});

// ---------------------------------------------------------------------------
// 5. Round 11 Regression Tests (P1-1, P2-1, P2-2, P2-3, P3-1)
// ---------------------------------------------------------------------------

test("R11 P1-1a: /health 503 + /v1/models 200 (luce) yields degraded node & engine, httpStatus 503, directHttpReachable false, and suppresses optional thermal/residency GETs", async () => {
  const calledPaths: string[] = [];
  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      calledPaths.push(`${port}${urlPath}`);
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 503,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "loading" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        };
      }
      return null;
    },
  );

  const snap = await collector.poll();
  assert.equal(snap.status, "degraded");
  assert.ok(snap.error && snap.error.includes("503"));
  assert.equal(snap.engines.length, 1);

  const eng = snap.engines[0];
  assert.equal(eng.status, "degraded");
  assert.equal(eng.extra?.httpStatus, 503);
  assert.equal(eng.directHttpReachable, false);
  assert.equal(eng.httpReachable, false);
  assert.equal(eng.extra?.webUiReachable, true);
  assert.equal(
    calledPaths.some((p) => p.includes("/v1/lucebox/thermal") || p.includes("/v1/residency")),
    false,
    `Optional thermal/residency GETs must be suppressed when /health returns 503; saw ${calledPaths.join(", ")}`,
  );

  collector.dispose();
});

test("R11 P1-1b: /health 200 {status:'error'} + /v1/models 200 yields degraded, suppresses optional GETs, and sets directHttpReachable false", async () => {
  const calledPaths: string[] = [];
  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      calledPaths.push(`${port}${urlPath}`);
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "error" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return null; // Simulate unreachable :7744 -> extra.webUiReachable must be false
      }
      return null;
    },
  );

  const snap = await collector.poll();
  assert.equal(snap.status, "degraded");
  assert.equal(snap.engines.length, 1);

  const eng = snap.engines[0];
  assert.equal(eng.status, "degraded");
  assert.equal(eng.directHttpReachable, false);
  assert.equal(eng.httpReachable, false);
  assert.equal(eng.extra?.webUiReachable, false);
  assert.equal(
    calledPaths.some((p) => p.includes("/v1/lucebox/thermal") || p.includes("/v1/residency")),
    false,
    `Optional thermal/residency GETs must be suppressed when /health reports status:'error'; saw ${calledPaths.join(", ")}`,
  );

  collector.dispose();
});

test("R11 P1-1c: generic {status:'ok'} + {data:[42]} without LuceBox identity is rejected (not online, directHttpReachable false)", async () => {
  const calledPaths: string[] = [];
  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      calledPaths.push(`${port}${urlPath}`);
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "nginx/1.25",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "nginx/1.25",
          body: JSON.stringify({ data: [42] }),
        };
      }
      if (port === 7744 && urlPath === "/health") {
        return null;
      }
      return null;
    },
  );

  const snap = await collector.poll();
  assert.notEqual(snap.status, "online");
  assert.equal(snap.status, "degraded");
  assert.equal(snap.engines.length, 1);
  assert.equal(snap.engines[0].status, "degraded");
  assert.equal(snap.engines[0].directHttpReachable, false);
  assert.equal(snap.engines[0].httpReachable, false);
  assert.deepEqual(snap.engines[0].models, []);
  assert.deepEqual(snap.engines[0].residentModels, []);
  assert.equal(
    calledPaths.some((p) => p.includes("/v1/lucebox/thermal") || p.includes("/v1/residency")),
    false,
  );

  // parseLucebox directly also rejects {data:[42]}
  const parsed = parseLucebox({
    engineId: "lb:8081",
    nodeId: "lb",
    port: 8081,
    via: "direct",
    endpoint: `http://${FAKE_HOST}:8081`,
    healthRes: {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "ok" }),
    },
    modelsRes: {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [42] }),
    },
  });
  assert.notEqual(parsed.status, "online");
  assert.equal(parsed.directHttpReachable, false);
  assert.equal(parsed.httpReachable, false);

  collector.dispose();
});

test("R11 P2-1: ConfigStore rejects wildcard hosts (0.0.0.0, ::, ::ffff:0.0.0.0, ::ffff:0:0) and LuceboxCollector classifies IPv4-mapped IPv6 loopback (::ffff:7f00:1, ::ffff:127.0.0.1)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r11-p21-"));
  const filePath = path.join(tmpDir, "nodes.json");
  try {
    const store = new ConfigStore({ filePath });

    // a. Wildcard destinations rejected on addNode
    for (const wildcardHost of [
      "0.0.0.0",
      "::",
      "::0",
      "::ffff:0.0.0.0",
      "::ffff:0:0",
      "[::ffff:0:0]",
      "[::]",
    ]) {
      assert.throws(
        () =>
          store.addNode({
            id: "lb-wildcard",
            name: "Wildcard",
            platform: "lucebox",
            host: wildcardHost,
            connection: "http",
          }),
        ConfigValidationError,
        `Expected ConfigStore.addNode to reject wildcard host ${wildcardHost}`,
      );
    }

    // Wildcard destinations also rejected on updateNode
    store.addNode({
      id: "lb-valid",
      name: "Valid LB",
      platform: "lucebox",
      host: FAKE_HOST,
      connection: "http",
    });
    for (const wildcardHost of ["0.0.0.0", "::", "::ffff:0.0.0.0", "::ffff:0:0"]) {
      assert.throws(
        () => store.updateNode("lb-valid", { host: wildcardHost }),
        ConfigValidationError,
        `Expected ConfigStore.updateNode to reject wildcard host ${wildcardHost}`,
      );
    }

    // b. IPv4-mapped IPv6 loopback hosts normalized as loopback in LuceboxCollector
    for (const mappedLoopback of ["::ffff:7f00:1", "::ffff:127.0.0.1"]) {
      const collector = new LuceboxCollector(
        makeLuceboxNodeConfig({
          host: mappedLoopback,
          lanIp: undefined,
        }),
        async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
          if (port === 8081 && urlPath === "/health") {
            return {
              status: 200,
              contentType: "application/json",
              server: "LuceboxPrivateAPI/0.1",
              body: JSON.stringify({ status: "ok" }),
            };
          }
          if (port === 8081 && urlPath === "/v1/models") {
            return {
              status: 200,
              contentType: "application/json",
              server: "LuceboxPrivateAPI/0.1",
              body: makeModels200Body(),
            };
          }
          if (port === 7744 && urlPath === "/health") {
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: true }),
            };
          }
          return null;
        },
      );

      const snap = await collector.poll();
      assert.equal(snap.status, "online");
      assert.equal(snap.engines.length, 1);
      assert.equal(
        snap.engines[0].directHttpReachable,
        false,
        `${mappedLoopback} must be classified as loopback (directHttpReachable: false)`,
      );
      assert.equal(
        snap.staticInfo.lanIp,
        null,
        `${mappedLoopback} must not be exposed as lanIp`,
      );
      collector.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R11 P2-2: /v1/lucebox/thermal enforces phase precedence over active for decodeTps & prefillTps", async () => {
  let thermalPayload: Record<string, unknown> = {};

  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 7744 && urlPath === "/health") {
        return { status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) };
      }
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 8081 && urlPath === "/v1/lucebox/thermal") {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(thermalPayload),
        };
      }
      if (port === 8081 && urlPath === "/v1/residency") {
        return { status: 404, contentType: "text/plain", body: "Not Found" };
      }
      return null;
    },
  );

  // a. phase: "prefill", active: 1 -> decodeTps: 0, prefillTps: 410, extra.emaDecodeTps: 89
  thermalPayload = {
    phase: "prefill",
    active: 1,
    queued: 0,
    decode_tok_s: 89,
    prefill_tok_s: 410,
  };
  const prefillSnap = await collector.poll();
  assert.equal(prefillSnap.engines[0].decodeTps, 0);
  assert.equal(prefillSnap.engines[0].prefillTps, 410);
  assert.equal(prefillSnap.engines[0].extra?.emaDecodeTps, 89);
  assert.equal(prefillSnap.engines[0].extra?.emaPrefillTps, 410);

  // b. phase: "decode", active: 0 -> decodeTps: 0 (EMA preserved)
  thermalPayload = {
    phase: "decode",
    active: 0,
    queued: 0,
    decode_tok_s: 89,
    prefill_tok_s: 410,
  };
  const decodeIdleSnap = await collector.poll();
  assert.equal(decodeIdleSnap.engines[0].decodeTps, 0);
  assert.equal(decodeIdleSnap.engines[0].prefillTps, 0);
  assert.equal(decodeIdleSnap.engines[0].extra?.emaDecodeTps, 89);

  // c. phase: "decode", active: 1 -> decodeTps: 89, prefillTps: 0
  thermalPayload = {
    phase: "decode",
    active: 1,
    queued: 0,
    decode_tok_s: 89,
    prefill_tok_s: 410,
  };
  const decodeActiveSnap = await collector.poll();
  assert.equal(decodeActiveSnap.engines[0].decodeTps, 89);
  assert.equal(decodeActiveSnap.engines[0].prefillTps, 0);
  assert.equal(decodeActiveSnap.engines[0].extra?.emaDecodeTps, 89);

  collector.dispose();
});

test("R11 P2-3: /v1/residency handles released state, all-GPUs-released, supported:false, 404, and partial GPU release", async () => {
  const GiB = 1024 ** 3;
  let residencyResponse: HttpProbeResponse = {
    status: 404,
    contentType: "text/plain",
    body: "Not Found",
  };

  const collector = new LuceboxCollector(
    makeLuceboxNodeConfig(),
    async (_host, port, urlPath): Promise<HttpProbeResponse | null> => {
      if (port === 7744 && urlPath === "/health") {
        return { status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) };
      }
      if (port === 8081 && urlPath === "/health") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: JSON.stringify({ status: "ok" }),
        };
      }
      if (port === 8081 && urlPath === "/v1/models") {
        return {
          status: 200,
          contentType: "application/json",
          server: "LuceboxPrivateAPI/0.1",
          body: makeModels200Body(),
        };
      }
      if (port === 8081 && urlPath === "/v1/lucebox/thermal") {
        return { status: 404, contentType: "text/plain", body: "Not Found" };
      }
      if (port === 8081 && urlPath === "/v1/residency") {
        return residencyResponse;
      }
      return null;
    },
  );

  // a1. state: "released" -> residentModels: [] while catalog models preserved
  residencyResponse = {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      state: "released",
      supported: true,
      gpus: [{ gpu: 0, bytes: 0, keepable: true, released: true }],
    }),
  };
  const releasedStateSnap = await collector.poll();
  assert.deepEqual(releasedStateSnap.engines[0].residentModels, []);
  assert.deepEqual(releasedStateSnap.engines[0].currentlyActiveModels, []);
  assert.deepEqual(releasedStateSnap.engines[0].models, ["luceqwen4-35b-fast"]);

  // a2. All GPUs released (even if state != "released") -> residentModels: [], catalog models preserved
  residencyResponse = {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      state: "idle",
      supported: true,
      gpus: [
        { gpu: 0, bytes: Math.round(12 * GiB), keepable: true, released: true },
        { gpu: 1, bytes: Math.round(14 * GiB), keepable: true, released: true },
      ],
    }),
  };
  const allReleasedSnap = await collector.poll();
  assert.deepEqual(allReleasedSnap.engines[0].residentModels, []);
  assert.deepEqual(allReleasedSnap.engines[0].models, ["luceqwen4-35b-fast"]);

  // b. supported: false, gpus: [] -> vramUsedGiB: null, deviceMemBytes: null
  residencyResponse = {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      state: "unknown",
      supported: false,
      gpus: [],
    }),
  };
  const unsupportedSnap = await collector.poll();
  assert.equal(unsupportedSnap.engines[0].vramUsedGiB, null);
  assert.equal(unsupportedSnap.engines[0].deviceMemBytes, null);
  assert.deepEqual(unsupportedSnap.engines[0].residentModels, ["luceqwen4-35b-fast"]);

  // c. 404 -> vramUsedGiB: null, deviceMemBytes: null, residentModels preserved from /v1/models
  residencyResponse = {
    status: 404,
    contentType: "text/plain",
    body: "Not Found",
  };
  const notFoundSnap = await collector.poll();
  assert.equal(notFoundSnap.engines[0].vramUsedGiB, null);
  assert.equal(notFoundSnap.engines[0].deviceMemBytes, null);
  assert.deepEqual(notFoundSnap.engines[0].residentModels, ["luceqwen4-35b-fast"]);

  // d. Partially released GPUs (GPU 0 released, GPU 1 resident) -> sums ONLY non-released GPU 1 bytes
  const gpu1Bytes = Math.round(24.5 * GiB);
  residencyResponse = {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      state: "resident",
      supported: true,
      gpus: [
        { gpu: 0, bytes: Math.round(18.0 * GiB), keepable: true, released: true },
        { gpu: 1, bytes: gpu1Bytes, keepable: true, released: false },
      ],
    }),
  };
  const partialSnap = await collector.poll();
  assert.equal(partialSnap.engines[0].deviceMemBytes, gpu1Bytes);
  assert.equal(partialSnap.engines[0].vramUsedGiB, 24.5);
  assert.deepEqual(partialSnap.engines[0].residentModels, ["luceqwen4-35b-fast"]);
  assert.equal(partialSnap.engines[0].extra?.residentGpuCount, 1);
  assert.equal(partialSnap.engines[0].extra?.residentGpus, "GPU1 24.5 GiB");

  collector.dispose();
});

// ---------------------------------------------------------------------------
// R12 P1-1 & P3-1: Admin-gate unlock cancellation/generation safety & docs sync
// ---------------------------------------------------------------------------

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("R12 P1-1 (1): Delayed /api/config success after close + reopen is ignored and reopened modal stays locked with empty tokens", async () => {
  const deferredFetch = createDeferred<AdminConfigFetchResponse>();
  let capturedSignal: AbortSignal | undefined;
  let capturedAuth: string | undefined;

  const controller = createAdminUnlockController({
    fetcher: async (_url, init?: AdminConfigFetchInit) => {
      capturedSignal = init?.signal;
      capturedAuth = init?.headers?.Authorization;
      return deferredFetch.promise;
    },
  });

  const redactedCustomNode = redactNodeConfig(
    makeLuceboxNodeConfig({ apiPort: 9081, webUiPort: 9744 }),
  );

  // User types admin token and clicks "Load Saved Config"
  controller.setGateToken("  secret-admin-token-1  ");
  const unlockPromise = controller.unlock({
    editNodeId: "lucebox-1",
    hasAdminSession: false,
  });

  // Token must be cleared IMMEDIATELY before fetch settles
  assert.equal(controller.getState().gateToken, "");
  assert.equal(controller.getState().adminToken, "");
  assert.equal(controller.getState().unlocking, true);
  assert.equal(capturedAuth, "Bearer secret-admin-token-1");
  assert.equal(capturedSignal?.aborted, false);

  // User closes modal while request is still in flight
  controller.invalidate();
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(controller.getState().unlocking, false);
  assert.equal(controller.getState().gateToken, "");
  assert.equal(controller.getState().adminToken, "");
  assert.equal(controller.getState().loadedEditingNode, null);

  // User reopens modal (still locked behind config gate)
  controller.invalidate({ unlockError: "Admin POLYDASH_TOKEN is required." });

  // Stale request resolves late with valid 200 payload
  deferredFetch.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      pollIntervalMs: 2500,
      nodes: [redactedCustomNode],
    }),
  });

  const result = await unlockPromise;
  assert.equal(result.status, "stale");

  // Reopened modal must stay locked, tokens empty, initial gate message untouched
  const afterState = controller.getState();
  assert.equal(afterState.loadedEditingNode, null);
  assert.equal(afterState.gateToken, "");
  assert.equal(afterState.adminToken, "");
  assert.equal(afterState.needsAuth, false);
  assert.equal(afterState.unlocking, false);
  assert.equal(afterState.unlockError, "Admin POLYDASH_TOKEN is required.");

  // Also cover delayed res.json() settlement after close + reopen
  const deferredJson = createDeferred<unknown>();
  const controller2 = createAdminUnlockController({
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: () => deferredJson.promise,
    }),
  });
  controller2.setGateToken("secret-admin-token-2");
  const unlockPromise2 = controller2.unlock({
    editNodeId: "lucebox-1",
    hasAdminSession: false,
  });
  // Allow fetch await to advance into res.json()
  await Promise.resolve();
  // Close + reopen before res.json() resolves
  controller2.invalidate();
  controller2.invalidate({ unlockError: null });
  deferredJson.resolve({ pollIntervalMs: 2500, nodes: [redactedCustomNode] });
  const result2 = await unlockPromise2;
  assert.equal(result2.status, "stale");
  assert.equal(controller2.getState().loadedEditingNode, null);
  assert.equal(controller2.getState().gateToken, "");
  assert.equal(controller2.getState().adminToken, "");
});

test("R12 P1-1 (2): Delayed error after close + reopen is ignored and does not clobber reopened modal or new in-flight unlock", async () => {
  const deferred1 = createDeferred<AdminConfigFetchResponse>();
  const deferred2 = createDeferred<AdminConfigFetchResponse>();
  let callCount = 0;

  const controller = createAdminUnlockController({
    fetcher: async () => {
      callCount += 1;
      return callCount === 1 ? deferred1.promise : deferred2.promise;
    },
  });

  // Attempt 1 starts, then user closes and reopens modal
  controller.setGateToken("stale-token");
  const p1 = controller.unlock({ editNodeId: "lucebox-1", hasAdminSession: false });
  assert.equal(controller.getState().gateToken, "");
  controller.invalidate();
  controller.invalidate({ unlockError: null });

  // Attempt 2 starts on reopened modal before Attempt 1 fails
  controller.setGateToken("fresh-token");
  const p2 = controller.unlock({ editNodeId: "lucebox-1", hasAdminSession: false });
  assert.equal(controller.getState().unlocking, true);

  // Attempt 1 rejects late with network error
  deferred1.reject(new Error("ECONNRESET"));
  const r1 = await p1;
  assert.equal(r1.status, "stale");

  // Reopened modal's Attempt 2 must remain cleanly unlocking with no stale error
  assert.equal(controller.getState().unlocking, true);
  assert.equal(controller.getState().unlockError, null);
  assert.equal(controller.getState().gateToken, "");
  assert.equal(controller.getState().adminToken, "");

  // Attempt 2 resolves with 401 -> user closes & reopens before 401 body settles
  const deferred401Body = createDeferred<unknown>();
  deferred2.resolve({
    ok: false,
    status: 401,
    json: () => deferred401Body.promise,
  });
  await Promise.resolve();
  controller.invalidate();
  controller.invalidate({ unlockError: null });
  deferred401Body.resolve({ error: "Stale 401 error" });
  const r2 = await p2;
  assert.equal(r2.status, "stale");
  assert.equal(controller.getState().unlockError, null);
  assert.equal(controller.getState().unlocking, false);
  assert.equal(controller.getState().gateToken, "");
  assert.equal(controller.getState().adminToken, "");
});

test("R12 P1-1 (3): Network and malformed JSON failures keep gateToken & adminToken cleared and surface a clean error", async () => {
  // a. Network failure
  const netController = createAdminUnlockController({
    fetcher: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  netController.setGateToken("never-restore-this-token");
  const netResult = await netController.unlock({
    editNodeId: "lucebox-1",
    hasAdminSession: false,
  });
  assert.equal(netResult.status, "error");
  assert.equal(netController.getState().gateToken, "");
  assert.equal(netController.getState().adminToken, "");
  assert.equal(netController.getState().loadedEditingNode, null);
  assert.equal(netController.getState().unlocking, false);
  assert.match(netController.getState().unlockError ?? "", /Failed to fetch/);

  // b. Malformed JSON response on HTTP 200
  const jsonController = createAdminUnlockController({
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    }),
  });
  jsonController.setGateToken("never-restore-this-either");
  const jsonResult = await jsonController.unlock({
    editNodeId: "lucebox-1",
    hasAdminSession: false,
  });
  assert.equal(jsonResult.status, "error");
  assert.equal(jsonController.getState().gateToken, "");
  assert.equal(jsonController.getState().adminToken, "");
  assert.equal(jsonController.getState().loadedEditingNode, null);
  assert.equal(jsonController.getState().unlocking, false);
  assert.match(jsonController.getState().unlockError ?? "", /malformed JSON/i);

  // c. Non-ok HTTP 403
  const forbiddenController = createAdminUnlockController({
    fetcher: async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: "Read-only session cannot read /api/config" }),
    }),
  });
  forbiddenController.setGateToken("readonly-token");
  const forbiddenResult = await forbiddenController.unlock({
    editNodeId: "lucebox-1",
    hasAdminSession: false,
  });
  assert.equal(forbiddenResult.status, "error");
  assert.equal(forbiddenController.getState().gateToken, "");
  assert.equal(forbiddenController.getState().adminToken, "");
  assert.match(
    forbiddenController.getState().unlockError ?? "",
    /Read-only session cannot read \/api\/config/,
  );
});

test("R12 P1-1 (4): Normal unlock loads real redacted config preserving custom apiPort & hasApiKey, and edit submits cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-r12-unlock-"));
  const filePath = path.join(tmpDir, "nodes.json");
  try {
    const store = new ConfigStore({ filePath });
    store.addNode(
      makeLuceboxNodeConfig({
        id: "lucebox-custom",
        name: "LuceBox Custom Port",
        apiPort: 9081,
        webUiPort: 9744,
        apiKey: FAKE_API_KEY,
      }),
    );

    const controller = createAdminUnlockController({
      fetcher: async (url, init) => {
        assert.equal(url, "/api/config");
        assert.equal(init?.headers?.Authorization, "Bearer admin-token-ok");
        return {
          ok: true,
          status: 200,
          json: async () => store.getRedacted(),
        };
      },
    });

    controller.setGateToken("admin-token-ok");
    const result = await controller.unlock({
      editNodeId: "lucebox-custom",
      hasAdminSession: false,
    });
    assert.equal(result.status, "unlocked");
    if (result.status !== "unlocked") return;

    assert.equal(result.node.apiPort, 9081);
    assert.equal(result.node.webUiPort, 9744);
    assert.equal(result.node.hasApiKey, true);
    assert.equal(result.node.apiKey, undefined);

    const unlockedState = controller.getState();
    assert.equal(unlockedState.gateToken, "");
    assert.equal(unlockedState.adminToken, "admin-token-ok");
    assert.equal(unlockedState.needsAuth, true);
    assert.equal(unlockedState.unlockError, null);
    assert.equal(unlockedState.unlocking, false);

    // Simulate form submit: capture one-time token, clear secrets immediately, submit same-origin metadata edit
    const submitToken = unlockedState.adminToken;
    assert.equal(submitToken, "admin-token-ok");
    controller.clearSecrets();
    assert.equal(controller.getState().adminToken, "");
    assert.equal(controller.getState().gateToken, "");

    const updated = store.updateNode(result.node.id, {
      name: "LuceBox Custom Renamed",
      host: result.node.host,
      platform: result.node.platform,
      connection: result.node.connection,
      apiPort: result.node.apiPort,
      webUiPort: result.node.webUiPort,
    });
    assert.equal(updated.name, "LuceBox Custom Renamed");
    assert.equal(updated.apiPort, 9081);
    assert.equal(updated.webUiPort, 9744);
    assert.equal(updated.apiKey, FAKE_API_KEY);
    assert.equal(redactNodeConfig(updated).hasApiKey, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R12 P3-1: OpenAPI spec and /llms-full.txt accurately document reachableOnly status === online and non-loopback/non-wildcard rules", async () => {
  const demo = createDemoCluster();
  try {
    const app = express();
    app.use("/api/agent", createAgentApiRouter(demo.clusterManager, demo.configStore));
    app.use("/", createAgentDiscoveryRouter(demo.clusterManager));

    const invoke = (url: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const socket = new PassThrough();
        const req = new http.IncomingMessage(socket as unknown as Socket);
        req.method = "GET";
        req.url = url;
        req.headers = { host: "127.0.0.1:5555" };
        const res = new http.ServerResponse(req);
        const chunks: Buffer[] = [];
        res.write = ((chunk: string | Uint8Array) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        }) as typeof res.write;
        res.end = ((chunk?: string | Uint8Array) => {
          if (chunk) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
          return res;
        }) as typeof res.end;
        const handler = app as unknown as (
          r: http.IncomingMessage,
          s: http.ServerResponse,
          next: (err?: unknown) => void,
        ) => void;
        handler(req, res, (err?: unknown) => {
          if (err) reject(err);
        });
      });

    const openApiRes = await invoke("/api/agent/openapi.json");
    assert.equal(openApiRes.status, 200);
    const openApi = JSON.parse(openApiRes.body) as {
      paths: Record<string, { get: { parameters: Array<{ name: string; description: string }> } }>;
    };
    const reachableParam = openApi.paths["/api/agent/endpoints"].get.parameters.find(
      (p) => p.name === "reachableOnly",
    );
    assert.ok(reachableParam, "OpenAPI must document reachableOnly parameter");
    assert.match(reachableParam.description, /status === "online"/);
    assert.match(reachableParam.description, /offline/i);
    assert.match(reachableParam.description, /degraded/i);
    assert.match(reachableParam.description, /directHttpReachable:\s*true/);
    assert.match(reachableParam.description, /non-loopback/i);
    assert.match(reachableParam.description, /non-wildcard/i);

    const llmsFullRes = await invoke("/llms-full.txt");
    assert.equal(llmsFullRes.status, 200);
    const reachableLine = llmsFullRes.body
      .split("\n")
      .find((line) => line.includes("`reachableOnly`"));
    assert.ok(reachableLine, "/llms-full.txt must document reachableOnly");
    assert.match(reachableLine, /status === "online"/);
    assert.match(reachableLine, /offline/i);
    assert.match(reachableLine, /degraded/i);
    assert.match(reachableLine, /directHttpReachable:\s*true/);
    assert.match(reachableLine, /non-loopback/i);
    assert.match(reachableLine, /non-wildcard/i);
  } finally {
    await demo.clusterManager.dispose(100);
  }
});

// ---------------------------------------------------------------------------
// R13 P3: Session-guarded delayed save onClose (AddNodeModal & NodeDetailPage)
// ---------------------------------------------------------------------------

test("R13 P3: Delayed PATCH/POST save completion after close + reopen or unmount NEVER closes the reopened modal session", async () => {
  // 1. Delayed PATCH fetch resolves after modal is closed & reopened
  const deferredFetch = createDeferred<NodeSaveFetchResponse>();
  let capturedSignal: AbortSignal | undefined;
  let submitting = false;
  let errorState: string | null = null;

  const saveController = createNodeSaveController({
    fetcher: async (_url, init: NodeSaveFetchInit) => {
      capturedSignal = init.signal;
      return deferredFetch.promise;
    },
    onSubmittingChange: (s) => {
      submitting = s;
    },
    onError: (e) => {
      errorState = e;
    },
  });

  // Track NodeDetailPage edit modal session state
  let modalState = createInitialEditModalSessionState<NodeConfig>();
  const nodeCfg = makeLuceboxNodeConfig({ id: "lucebox-1", name: "LuceBox 1" });

  // Open modal session #1
  modalState = openEditModalSession(modalState, {
    editingNode: nodeCfg,
    editNodeId: nodeCfg.id,
    editNodeName: nodeCfg.name,
    configLoadRequired: false,
    configLoadError: null,
  });
  const session1Key = modalState.sessionKey;
  assert.equal(modalState.open, true);
  assert.equal(session1Key, 1);

  let session1SavedCalls = 0;
  let session1CloseCalls = 0;
  const session1OnClose = () => {
    session1CloseCalls += 1;
    modalState = closeEditModalSession(modalState, session1Key);
  };

  // Start PATCH save in session #1
  const save1Promise = saveController.save({
    url: "/api/nodes/lucebox-1",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "LuceBox 1 Renamed" }),
    refreshNow: async () => {},
    onSaved: () => {
      session1SavedCalls += 1;
    },
    onClose: session1OnClose,
  });

  assert.equal(submitting, true);
  assert.equal(capturedSignal?.aborted, false);

  // User closes session #1 while save is in flight, then reopens session #2
  saveController.invalidate();
  modalState = closeEditModalSession(modalState, session1Key);
  assert.equal(modalState.open, false);
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(submitting, false);

  modalState = openEditModalSession(modalState, {
    editingNode: nodeCfg,
    editNodeId: nodeCfg.id,
    editNodeName: nodeCfg.name,
    configLoadRequired: false,
    configLoadError: null,
  });
  const session2Key = modalState.sessionKey;
  assert.equal(modalState.open, true);
  assert.equal(session2Key, 2);

  // Stale session #1 PATCH resolves late with 200 OK
  deferredFetch.resolve({
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
  });

  const save1Result = await save1Promise;
  assert.equal(save1Result.status, "stale");
  assert.equal(session1SavedCalls, 0, "stale save must NOT invoke onSaved()");
  assert.equal(session1CloseCalls, 0, "stale save must NOT invoke onClose()");
  assert.equal(modalState.open, true, "reopened modal session #2 MUST remain open");
  assert.equal(modalState.sessionKey, session2Key);
  assert.equal(errorState, null);

  // Defense-in-depth: even if session #1's bound onClose callback were invoked directly,
  // closeEditModalSession(modalState, session1Key) must NOT close session #2!
  modalState = closeEditModalSession(modalState, session1Key);
  assert.equal(
    modalState.open,
    true,
    "session-bound closeEditModalSession must ignore stale session key",
  );
  assert.equal(modalState.sessionKey, session2Key);

  // 2. Delayed refreshNow() resolves after modal unmounts (session #2 -> closed & unmounted -> reopened #3)
  const deferredRefresh = createDeferred<void>();
  let session2SavedCalls = 0;
  let session2CloseCalls = 0;
  const saveController2 = createNodeSaveController({
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }),
  });

  const save2Promise = saveController2.save({
    url: "/api/nodes",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "lucebox-2", name: "LuceBox 2" }),
    refreshNow: () => deferredRefresh.promise,
    onSaved: () => {
      session2SavedCalls += 1;
    },
    onClose: () => {
      session2CloseCalls += 1;
      modalState = closeEditModalSession(modalState, session2Key);
    },
  });

  // Allow fetch to finish and pause at await refreshNow()
  await Promise.resolve();
  await Promise.resolve();

  // Unmount session #2 and open session #3
  saveController2.unmount();
  modalState = closeEditModalSession(modalState, session2Key);
  modalState = openEditModalSession(modalState, {
    editingNode: nodeCfg,
    editNodeId: nodeCfg.id,
    editNodeName: nodeCfg.name,
    configLoadRequired: false,
    configLoadError: null,
  });
  const session3Key = modalState.sessionKey;
  assert.equal(session3Key, 3);
  assert.equal(modalState.open, true);

  // Late refreshNow() resolves after unmount
  deferredRefresh.resolve();
  const save2Result = await save2Promise;
  assert.equal(save2Result.status, "stale");
  assert.equal(session2SavedCalls, 0);
  assert.equal(session2CloseCalls, 0);
  assert.equal(modalState.open, true, "reopened modal session #3 MUST remain open");
  assert.equal(modalState.sessionKey, session3Key);

  // 3. Normal non-stale save completes, invokes onSaved & onClose, and closes the active session #3
  const saveController3 = createNodeSaveController({
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    }),
  });
  let session3SavedCalls = 0;
  const save3Result = await saveController3.save({
    url: "/api/nodes/lucebox-1",
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "LuceBox 1 Final" }),
    refreshNow: async () => {},
    onSaved: () => {
      session3SavedCalls += 1;
    },
    onClose: () => {
      modalState = closeEditModalSession(modalState, session3Key);
    },
  });
  assert.equal(save3Result.status, "saved");
  assert.equal(session3SavedCalls, 1);
  assert.equal(modalState.open, false);
});

// ---------------------------------------------------------------------------
// Native luce_server parser (parseLuceServer & isLuceServerProps)
// ---------------------------------------------------------------------------

test("parseLuceServer parses /props, /status/json, /v1/lucebox/thermal, /v1/residency, and deduplicates perf_history tokens across repeated polls", () => {
  const GiB = 1024 ** 3;
  resetLuceServerTokenState("lucebox-ssh-1:8080");

  // 1. isLuceServerProps detection & rejection of auxiliary {"error":"no route /props"}
  assert.equal(isLuceServerProps({ build_info: "luce-dflash-0.9.4", server: { name: "luce-dflash" } }), true);
  assert.equal(isLuceServerProps({ server: { name: "luce-dflash" } }), true);
  assert.equal(isLuceServerProps({ error: "no route /props" }), false);
  assert.equal(isLuceServerProps({ build_info: "b4567-llama.cpp" }), false);

  const propsJson = {
    build_info: "luce-dflash-0.9.4",
    server: { name: "luce-dflash", version: "0.9.4", speculative: true },
    default_generation_settings: { n_ctx: 262144 },
    load: { slots: 4, slots_busy: 1, waiting: 0 },
    kv_tokens: 262144,
    kv_free_tokens: 196608, // 25.0% used
    prefix_cache: { hits: 18, queries: 24 }, // 75.0% hit rate
  };

  const modelsJson = {
    object: "list",
    data: [{ id: "luceqwen4-35b-fast", owned_by: "luce", context_length: 262144 }],
  };

  const residencyJson = {
    state: "resident",
    supported: true,
    gpus: [
      { gpu: 0, bytes: Math.round(29.8 * GiB), keepable: true, released: false },
      { gpu: 1, bytes: Math.round(46.5 * GiB), keepable: true, released: false },
    ],
  };

  const statusPoll1 = {
    active_requests: 1,
    queued_requests: 0,
    uptime_s: 3600,
    perf_history: [
      { unix_ms: 1700000001000, prompt_tokens: 1200, gen_tokens: 300, accept_rate: 0.72 },
      { unix_ms: 1700000005000, prompt_tokens: 800, gen_tokens: 250, accept_rate: 0.84 },
    ],
  };

  const thermalDecode = {
    active: 1,
    queued: 0,
    phase: "decode",
    decode_tok_s: 64.5,
    prefill_tok_s: 520.2,
    duty_60s: 0.45,
  };

  // Poll #1: active decode + 2 perf_history entries
  const snap1 = parseLuceServer({
    engineId: "lucebox-ssh-1:lucebox:8080",
    nodeId: "lucebox-ssh-1",
    port: 8080,
    via: "ssh-tunnel",
    endpoint: "http://127.0.0.1:8080",
    bindAddress: "127.0.0.1",
    directHttpReachable: false,
    propsJson,
    statusJson: statusPoll1,
    thermalJson: thermalDecode,
    residencyJson,
    modelsJson,
  });

  assert.equal(snap1.backend, "lucebox");
  assert.equal(snap1.status, "online");
  assert.equal(snap1.model, "luceqwen4-35b-fast");
  assert.deepEqual(snap1.residentModels, ["luceqwen4-35b-fast"]);
  assert.equal(snap1.contextLength, 262144);
  assert.equal(snap1.slots.total, 4);
  assert.equal(snap1.slots.running, 1);
  assert.equal(snap1.slots.waiting, 0);
  assert.equal(snap1.kvCachePct, 25);
  assert.equal(snap1.prefixCacheHitPct, 75);
  assert.equal(snap1.mtpAcceptPct, 84);
  assert.equal(snap1.extra?.specDecodeAcceptRate, 84);
  assert.equal(snap1.extra?.buildInfo, "luce-dflash-0.9.4");
  assert.equal(snap1.extra?.speculativeSupported, true);
  // Active decode -> live decodeTps = 64.5, live prefillTps = 0, EMA preserved in extra
  assert.equal(snap1.decodeTps, 64.5);
  assert.equal(snap1.prefillTps, 0);
  assert.equal(snap1.extra?.emaDecodeTps, 64.5);
  assert.equal(snap1.extra?.emaPrefillTps, 520.2);
  // Residency VRAM/GTT sum (29.8 + 46.5 = 76.3 GiB)
  assert.equal(snap1.vramUsedGiB, 76.3);
  assert.equal(snap1.extra?.residentGpuCount, 2);
  // Cumulative tokens from the 2 entries: prompt = 2000, output = 550
  assert.equal(snap1.promptTokensTotal, 2000);
  assert.equal(snap1.outputTokensTotal, 550);

  // Poll #2: EXACT SAME perf_history repeated while idle -> ZERO double-counting, live TPS zeros while EMA stays
  const snap2 = parseLuceServer({
    engineId: "lucebox-ssh-1:lucebox:8080",
    nodeId: "lucebox-ssh-1",
    port: 8080,
    via: "ssh-tunnel",
    propsJson: { ...propsJson, load: { slots: 4, slots_busy: 0, waiting: 0 } },
    statusJson: { ...statusPoll1, active_requests: 0 },
    thermalJson: { ...thermalDecode, active: 0, phase: "idle" },
    residencyJson,
    modelsJson,
  });

  assert.equal(snap2.promptTokensTotal, 2000, "repeated perf_history must NOT double-count prompt tokens");
  assert.equal(snap2.outputTokensTotal, 550, "repeated perf_history must NOT double-count output tokens");
  assert.equal(snap2.decodeTps, 0);
  assert.equal(snap2.prefillTps, 0);
  assert.equal(snap2.extra?.emaDecodeTps, 64.5);
  assert.equal(snap2.extra?.emaPrefillTps, 520.2);

  // Poll #3: Old entries + 1 new entry (unix_ms > watermark) -> adds ONLY the new entry
  const snap3 = parseLuceServer({
    engineId: "lucebox-ssh-1:lucebox:8080",
    nodeId: "lucebox-ssh-1",
    port: 8080,
    via: "ssh-tunnel",
    propsJson,
    statusJson: {
      ...statusPoll1,
      perf_history: [
        ...statusPoll1.perf_history,
        { unix_ms: 1700000012000, prompt_tokens: 500, gen_tokens: 150, accept_rate: 0.91 },
      ],
    },
    thermalJson: { ...thermalDecode, active: 1, phase: "prefill" },
    residencyJson: { state: "released", supported: true, gpus: [{ gpu: 0, bytes: 0, released: true }] },
    modelsJson,
  });

  assert.equal(snap3.promptTokensTotal, 2500);
  assert.equal(snap3.outputTokensTotal, 700);
  assert.equal(snap3.mtpAcceptPct, 91);
  assert.equal(snap3.decodeTps, 0);
  assert.equal(snap3.prefillTps, 520.2);
  assert.deepEqual(snap3.residentModels, [], "released residency must clear residentModels");

  resetLuceServerTokenState("lucebox-ssh-1:8080");
});

test("probeNodeEngines suppresses redundant 401/403 LuceboxPrivateAPI proxy when native luce_server is online, preserves extra.proxyEndpoint, and keeps 401 degraded when luce_server is absent/offline", async (t) => {
  const sshLuceboxNode: NodeConfig = {
    id: "lucebox-ssh-live",
    name: "LuceBox SSH",
    platform: "lucebox",
    host: FAKE_HOST,
    lanIp: FAKE_HOST,
    connection: "ssh",
    enabled: true,
    order: 0,
  };

  let luceServerOnline = true;
  let proxyStatus: 401 | 403 = 401;
  let includeProxyServerHeader = true;

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input.toString());
    if (url.port === "8080") {
      if (!luceServerOnline) {
        throw new Error("ECONNREFUSED");
      }
      if (url.pathname === "/health") {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1/models") {
        return new Response(makeModels200Body(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/props") {
        return new Response(
          JSON.stringify({
            build_info: "luce-dflash-0.9.4",
            server: { name: "luce-dflash", version: "0.9.4", speculative: true },
            default_generation_settings: { n_ctx: 262144 },
            load: { slots: 4, slots_busy: 0, waiting: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/status/json") {
        return new Response(
          JSON.stringify({ active_requests: 0, queued_requests: 0, uptime_s: 120 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/lucebox/thermal") {
        return new Response(
          JSON.stringify({ active: 0, queued: 0, phase: "idle", decode_tok_s: 60.1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/residency") {
        return new Response(
          JSON.stringify({ state: "resident", supported: true, gpus: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }

    if (url.port === "8081") {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (includeProxyServerHeader) {
        headers.server = "LuceboxPrivateAPI/0.1 Python/3.12.3";
      }
      if (url.pathname === "/health" || url.pathname === "/v1/models") {
        return new Response(makeProxy401Body(), { status: proxyStatus, headers });
      }
      return new Response("not found", { status: 404 });
    }

    return new Response("not found", { status: 404 });
  });

  const listeningBoth = [
    { port: 8080, bind: "127.0.0.1", process: "luce_server", pid: 101 },
    { port: 8080, bind: "100.64.0.7%tailscale0", process: "luce_server", pid: 101 },
    {
      port: 8080,
      bind: "[fd7a:115c:a1e0::1234:5678]%tailscale0",
      process: "luce_server",
      pid: 101,
    },
    { port: 8081, bind: "0.0.0.0", process: "python3", pid: 202 },
  ];

  // 1. Native luce_server :8080 online + LuceboxPrivateAPI :8081 returning 401 -> :8081 suppressed, proxyEndpoint recorded
  const probe = new EngineProbe();
  const engines1 = await probe.probeNodeEngines(
    sshLuceboxNode,
    FAKE_HOST,
    listeningBoth,
    [],
    FAKE_HOST,
  );
  assert.equal(engines1.length, 1, "redundant 401 LuceboxPrivateAPI proxy must be suppressed");
  assert.equal(engines1[0].backend, "lucebox");
  assert.equal(engines1[0].port, 8080);
  assert.equal(engines1[0].status, "online");
  assert.equal(engines1[0].endpoint, "http://100.64.0.7:8080");
  assert.equal(engines1[0].extra?.proxyEndpoint, `http://${FAKE_HOST}:8081`);

  // 2. Same suppression when :8081 returns 403 with lucebox_proxy_error body and no Server header
  proxyStatus = 403;
  includeProxyServerHeader = false;
  const engines2 = await probe.probeNodeEngines(
    sshLuceboxNode,
    FAKE_HOST,
    listeningBoth,
    [],
    FAKE_HOST,
  );
  assert.equal(engines2.length, 1);
  assert.equal(engines2[0].port, 8080);
  assert.equal(engines2[0].status, "online");
  assert.equal(engines2[0].extra?.proxyEndpoint, `http://${FAKE_HOST}:8081`);

  // 3. When native luce_server :8080 is absent, :8081 401 proxy remains visible as degraded
  proxyStatus = 401;
  includeProxyServerHeader = true;
  const enginesAbsent = await probe.probeNodeEngines(
    sshLuceboxNode,
    FAKE_HOST,
    [{ port: 8081, bind: "0.0.0.0", process: "python3", pid: 202 }],
    [],
    FAKE_HOST,
  );
  assert.equal(enginesAbsent.length, 1);
  assert.equal(enginesAbsent[0].backend, "lucebox");
  assert.equal(enginesAbsent[0].port, 8081);
  assert.equal(enginesAbsent[0].status, "degraded");
  assert.equal(enginesAbsent[0].extra?.authRequired, true);
  assert.equal(enginesAbsent[0].extra?.authStatusCode, 401);

  // 4. When native luce_server :8080 is offline/unreachable, :8081 401 proxy remains visible as degraded
  luceServerOnline = false;
  const probeOffline = new EngineProbe();
  const enginesOffline = await probeOffline.probeNodeEngines(
    sshLuceboxNode,
    FAKE_HOST,
    listeningBoth,
    [],
    FAKE_HOST,
  );
  const proxyEng = enginesOffline.find((e) => e.port === 8081);
  assert.ok(proxyEng, ":8081 proxy must remain visible when :8080 luce_server is offline");
  assert.equal(proxyEng.backend, "lucebox");
  assert.equal(proxyEng.status, "degraded");
  assert.equal(proxyEng.extra?.authRequired, true);
});

test("ClusterManager ingests LuceBox perfHistoryEvents into TokenStore while stripping perfHistoryEvents and raw request IDs from client snapshots", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-lucebox-privacy-"));
  const nodeId = "lucebox-privacy-1";
  const engineId = `${nodeId}:lucebox:8080`;
  const modelName = "luceqwen4-35b-fast";
  resetLuceServerTokenState(`${nodeId}:8080`);

  const nodesFile = path.join(tmpDir, "nodes.json");
  fs.writeFileSync(
    nodesFile,
    JSON.stringify({
      pollIntervalMs: 2500,
      nodes: [
        {
          id: nodeId,
          name: "LuceBox Privacy Test",
          platform: "lucebox",
          host: FAKE_HOST,
          lanIp: FAKE_HOST,
          connection: "ssh",
          enabled: true,
          order: 0,
        },
      ],
    }),
  );

  const configStore = new ConfigStore({ filePath: nodesFile });
  const manager = new ClusterManager(configStore, {
    historyFilePath: path.join(tmpDir, "history.json"),
    tokensFilePath: path.join(tmpDir, "tokens.json"),
    activityFilePath: path.join(tmpDir, "activity.json"),
    pricingFilePath: path.join(tmpDir, "pricing-cache.json"),
  });

  const makeLuceNodeSnapshot = (
    sampleSeq: number,
    status: NodeSnapshot["status"],
    stale: boolean,
    perfHistory: Array<Record<string, unknown>>,
  ): NodeSnapshot => {
    const now = Date.now();
    const eng = parseLuceServer({
      engineId,
      nodeId,
      port: 8080,
      via: "ssh-tunnel",
      propsJson: {
        build_info: "luce-dflash-0.9.4",
        server: { name: "luce-dflash", version: "0.9.4", speculative: true },
        default_generation_settings: { n_ctx: 262144 },
        load: { slots: 4, slots_busy: 0, waiting: 0 },
      },
      statusJson: {
        active_requests: 0,
        queued_requests: 0,
        uptime_s: 300,
        perf_history: perfHistory,
      },
      modelsJson: {
        data: [{ id: modelName, context_length: 262144 }],
      },
    });
    assert.ok(
      Array.isArray(eng.perfHistoryEvents) && eng.perfHistoryEvents.length > 0,
      "parseLuceServer must populate internal perfHistoryEvents for TokenStore ingestion",
    );
    return {
      id: nodeId,
      name: "LuceBox Privacy Test",
      platform: "lucebox",
      host: FAKE_HOST,
      status,
      stale,
      initializing: false,
      sampleSeq,
      observedAt: now,
      lastSeenTs: now,
      pollLatencyMs: 42,
      uptimeSec: 300,
      error: null,
      role: "standalone",
      peerNodeId: null,
      clusterGroup: null,
      tpSize: null,
      staticInfo: {
        hostname: "lucebox-privacy-1",
        arch: "x86_64",
        os: "Linux",
        kernel: "6.14",
        cpuModel: "AMD Ryzen AI Max+ 395",
        cpuCores: 16,
        gpuModel: "AMD Radeon",
        chipLabel: "Strix Halo",
        driverVersion: null,
        cudaVersion: null,
        totalMemoryBytes: 128 * 1024 ** 3,
        lanIp: FAKE_HOST,
        ringIp: null,
        tailscaleIp: null,
      },
      gpu: null,
      memory: null,
      cpu: null,
      thermals: null,
      storage: [],
      diskIo: [],
      network: [],
      rdma: [],
      engines: [eng],
      containers: [],
      listeningPorts: [],
      alerts: [],
      unavailable: [],
      recentHistory: [],
    };
  };

  try {
    let currentCollectorSnapshot = makeLuceNodeSnapshot(1, "online", false, [
      {
        id: "req-secret-trace-9981",
        unix_ms: 1700000001000,
        prompt_tokens: 1200,
        cached_tokens: 400,
        gen_tokens: 350,
      },
      {
        id: "req-secret-trace-9982",
        unix_ms: 1700000005000,
        prompt_tokens: 800,
        cached_tokens: 200,
        gen_tokens: 250,
      },
    ]);

    const schedulers = (
      manager as unknown as {
        schedulers: Map<
          string,
          {
            collector: {
              poll: () => Promise<NodeSnapshot>;
              getLastSnapshot: () => NodeSnapshot;
              updateConfig: (cfg: NodeConfig) => void;
              dispose: () => void;
            };
          }
        >;
      }
    ).schedulers;
    const entry = schedulers.get(nodeId);
    assert.ok(entry, "scheduler entry must exist for enabled lucebox node");
    entry.collector = {
      poll: async () => currentCollectorSnapshot,
      getLastSnapshot: () => currentCollectorSnapshot,
      updateConfig: () => {},
      dispose: () => {},
    };

    const emitted: ClusterSnapshot[] = [];
    const unsub = manager.onSnapshot((snap) => emitted.push(snap));

    // Poll #1: fresh online observation ingests both perfHistoryEvents into TokenStore
    // AND strips perfHistoryEvents from both cached getLastSnapshot() and emitted WS snapshot
    const poll1Snap = await manager.pollAll();
    const cached1 = manager.getLastSnapshot();
    assert.equal(emitted.length, 1);

    const row1 = cached1.tokenTotals.find(
      (r) => r.nodeId === nodeId && r.backend === "lucebox" && r.model === modelName,
    );
    assert.ok(row1, "TokenStore must record a row for the lucebox model");
    assert.equal(row1.promptTokens, 2000, "exact prompt tokens must be ingested from perfHistoryEvents");
    assert.equal(row1.cachedTokens, 600, "exact cached tokens must be ingested from perfHistoryEvents");
    assert.equal(row1.outputTokens, 600, "exact output tokens must be ingested from perfHistoryEvents");
    assert.equal(cached1.summary.totalPromptTokens, 2000);
    assert.equal(cached1.summary.totalOutputTokens, 600);

    for (const clientSnap of [poll1Snap, cached1, emitted[0]]) {
      const json = JSON.stringify(clientSnap);
      assert.ok(!json.includes("perfHistoryEvents"), "client snapshot JSON must NOT contain perfHistoryEvents");
      assert.ok(!json.includes("req-secret-trace-9981"), "client snapshot JSON must NOT leak raw request IDs");
      assert.ok(!json.includes("req-secret-trace-9982"), "client snapshot JSON must NOT leak raw request IDs");
      const eng = clientSnap.nodes[0]?.engines[0];
      assert.ok(eng, "engine snapshot must still be present");
      assert.equal(
        Object.prototype.hasOwnProperty.call(eng, "perfHistoryEvents"),
        false,
        "engine object must not retain perfHistoryEvents own property",
      );
    }

    // Poll #2: overlapping + 1 new event deduplicates accurately in TokenStore and still strips
    currentCollectorSnapshot = makeLuceNodeSnapshot(2, "online", false, [
      {
        id: "req-secret-trace-9982",
        unix_ms: 1700000005000,
        prompt_tokens: 800,
        cached_tokens: 200,
        gen_tokens: 250,
      },
      {
        id: "req-secret-trace-9983",
        unix_ms: 1700000009000,
        prompt_tokens: 500,
        cached_tokens: 100,
        gen_tokens: 150,
      },
    ]);
    await manager.pollAll();
    const cached2 = manager.getLastSnapshot();
    const row2 = cached2.tokenTotals.find(
      (r) => r.nodeId === nodeId && r.backend === "lucebox" && r.model === modelName,
    );
    assert.ok(row2);
    assert.equal(row2.promptTokens, 2500, "overlapping event must be deduplicated");
    assert.equal(row2.cachedTokens, 700, "overlapping cached tokens must be deduplicated");
    assert.equal(row2.outputTokens, 750, "overlapping output tokens must be deduplicated");
    assert.ok(!JSON.stringify(cached2).includes("perfHistoryEvents"));
    assert.ok(!JSON.stringify(cached2).includes("req-secret-trace-9983"));

    // Poll #3: stale/degraded tick (where TokenStore ingestion is skipped) MUST STILL strip perfHistoryEvents
    currentCollectorSnapshot = makeLuceNodeSnapshot(2, "degraded", true, [
      {
        id: "req-secret-trace-stale-9984",
        unix_ms: 1700000012000,
        prompt_tokens: 999,
        cached_tokens: 0,
        gen_tokens: 111,
      },
    ]);
    await manager.pollAll();
    const cached3 = manager.getLastSnapshot();
    const json3 = JSON.stringify(cached3);
    assert.ok(!json3.includes("perfHistoryEvents"), "stale/degraded snapshot must also strip perfHistoryEvents");
    assert.ok(!json3.includes("req-secret-trace-stale-9984"), "stale/degraded snapshot must NOT leak request IDs");

    unsub();
  } finally {
    resetLuceServerTokenState(`${nodeId}:8080`);
    await manager.dispose(2000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
