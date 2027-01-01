import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_SYNC_INTERVAL_MS,
  OPENROUTER_MODELS_URL,
  PricingStore,
  isOpenRouterPricingSyncEnabledByEnv,
} from "../server/store/pricingStore.ts";

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeOpenRouterResponse(inputPricePerToken = "0.0000002", outputPricePerToken = "0.0000006"): Response {
  const body = JSON.stringify({
    data: [
      {
        id: "qwen/qwen3-32b",
        name: "Qwen3 32B",
        pricing: {
          prompt: inputPricePerToken,
          completion: outputPricePerToken,
          input_cache_read: "0.00000005",
        },
      },
    ],
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function writeDiskCache(filePath: string, fetchedAt: number): void {
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt,
      rates: {
        "qwen/qwen3-32b": {
          inputPer1M: 0.25,
          cachedInputPer1M: 0.06,
          outputPer1M: 0.75,
          hasCacheDiscount: true,
          sourceId: "qwen/qwen3-32b",
          name: "Qwen3 32B",
        },
      },
    }) + "\n",
    "utf8",
  );
}

test("PricingStore.refresh passes redirect: 'error' to fetch and fails cleanly on redirect rejection (P2-3)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-pricing-redirect-"));
  const filePath = path.join(tmpDir, "pricing-cache.json");
  try {
    const seenCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const okFetch: typeof fetch = async (input, init) => {
      seenCalls.push({ url: String(input), init });
      return makeOpenRouterResponse();
    };

    const store = new PricingStore({
      filePath,
      enabled: true,
      fetchImpl: okFetch,
      refreshCooldownMs: 0,
    });

    const res = await store.refresh(true);
    assert.equal(res.ok, true);
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].url, OPENROUTER_MODELS_URL);
    assert.equal(seenCalls[0].init?.method, "GET");
    assert.equal(seenCalls[0].init?.redirect, "error");
    assert.equal(res.state.source, "openrouter-live");
    store.dispose();

    // Redirect rejection must fail cleanly and record lastError without corrupting cached rates
    const redirectFetch: typeof fetch = async (_input, init) => {
      assert.equal(init?.redirect, "error");
      throw new TypeError("fetch failed: unexpected redirect");
    };
    const redirectStore = new PricingStore({
      filePath,
      enabled: true,
      fetchImpl: redirectFetch,
      refreshCooldownMs: 0,
    });
    const failed = await redirectStore.refresh(true);
    assert.equal(failed.ok, false);
    assert.match(failed.state.lastError ?? "", /redirect/i);
    assert.equal(failed.state.source, "openrouter-cache");
    redirectStore.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PricingStore.start schedules first refresh at remaining TTL for an 11h-old disk cache, then switches to recurring 12h interval (P3-2)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-pricing-ttl-"));
  const filePath = path.join(tmpDir, "pricing-cache.json");
  const ttlMs = DEFAULT_SYNC_INTERVAL_MS; // 12h
  const hourMs = 60 * 60 * 1000;
  const baseNow = Date.UTC(2026, 4, 1, 12, 0, 0);

  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: baseNow,
  });

  try {
    // Seed a valid disk cache that is already 11 hours old (1 hour remaining before 12h TTL)
    writeDiskCache(filePath, baseNow - 11 * hourMs);

    let fetchCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      assert.equal(String(input), OPENROUTER_MODELS_URL);
      assert.equal(init?.redirect, "error");
      fetchCount += 1;
      return makeOpenRouterResponse();
    };

    const store = new PricingStore({
      filePath,
      enabled: true,
      fetchImpl,
      syncIntervalMs: ttlMs,
      refreshCooldownMs: 0,
    });

    assert.equal(store.getClientPricingState().source, "openrouter-cache");
    store.start();
    // Double start() must be a no-op
    store.start();

    // Must NOT refresh immediately on startup when cache is only 11h old
    await flushAsyncWork();
    assert.equal(fetchCount, 0, "11h-old cache must not trigger immediate fetch on start()");

    // 59 minutes later: still within remaining 1h TTL
    t.mock.timers.tick(59 * 60 * 1000);
    await flushAsyncWork();
    assert.equal(fetchCount, 0, "must not refresh before remaining 1h TTL elapses");

    // 1 minute later (total 1h = remaining TTL): first refresh triggers!
    t.mock.timers.tick(60 * 1000);
    await flushAsyncWork();
    assert.equal(fetchCount, 1, "must trigger first refresh exactly at remaining 1h TTL");

    // 11h 59m after first refresh: must NOT refresh early (switched to recurring 12h interval)
    t.mock.timers.tick(11 * hourMs + 59 * 60 * 1000);
    await flushAsyncWork();
    assert.equal(fetchCount, 1, "recurring interval after first tick must be full 12h TTL");

    // 1 minute later (12h after first refresh): second refresh triggers!
    t.mock.timers.tick(60 * 1000);
    await flushAsyncWork();
    assert.equal(fetchCount, 2, "must trigger second refresh after full 12h recurring interval");

    // After dispose(), no further fetches occur
    store.dispose();
    t.mock.timers.tick(24 * hourMs);
    await flushAsyncWork();
    assert.equal(fetchCount, 2, "dispose() must stop recurring interval");
  } finally {
    t.mock.timers.reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PricingStore.start clamps near-expiry cache to 1s delay, cancels cleanly on dispose, and refreshes immediately for expired cache (P3-2)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-pricing-edge-"));
  const nearExpiryPath = path.join(tmpDir, "near-expiry.json");
  const expiredPath = path.join(tmpDir, "expired.json");
  const disposePath = path.join(tmpDir, "dispose.json");
  const ttlMs = DEFAULT_SYNC_INTERVAL_MS; // 12h
  const baseNow = Date.UTC(2026, 4, 1, 12, 0, 0);

  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: baseNow,
  });

  try {
    // 1. Almost expired cache (only 250ms remaining) -> clamped to minimum 1,000ms first refresh delay
    writeDiskCache(nearExpiryPath, baseNow - (ttlMs - 250));
    let nearCount = 0;
    const nearStore = new PricingStore({
      filePath: nearExpiryPath,
      enabled: true,
      fetchImpl: async () => {
        nearCount += 1;
        return makeOpenRouterResponse();
      },
      syncIntervalMs: ttlMs,
      refreshCooldownMs: 0,
    });
    nearStore.start();
    t.mock.timers.tick(500);
    await flushAsyncWork();
    assert.equal(nearCount, 0, "near-expiry remaining TTL < 1s must clamp to at least 1,000ms");
    t.mock.timers.tick(500);
    await flushAsyncWork();
    assert.equal(nearCount, 1, "near-expiry cache must refresh at 1,000ms");
    nearStore.dispose();

    // 2. Dispose before initial remaining-TTL timer fires -> 0 fetches
    writeDiskCache(disposePath, baseNow - 6 * 60 * 60 * 1000);
    let disposeCount = 0;
    const disposeStore = new PricingStore({
      filePath: disposePath,
      enabled: true,
      fetchImpl: async () => {
        disposeCount += 1;
        return makeOpenRouterResponse();
      },
      syncIntervalMs: ttlMs,
      refreshCooldownMs: 0,
    });
    disposeStore.start();
    disposeStore.dispose();
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await flushAsyncWork();
    assert.equal(disposeCount, 0, "dispose() must cancel pending initial remaining-TTL timer");

    // 3. Expired disk cache (13h old vs 12h TTL) -> immediate refresh on start(), next at +12h
    writeDiskCache(expiredPath, baseNow - 13 * 60 * 60 * 1000);
    let expiredCount = 0;
    const expiredStore = new PricingStore({
      filePath: expiredPath,
      enabled: true,
      fetchImpl: async () => {
        expiredCount += 1;
        return makeOpenRouterResponse();
      },
      syncIntervalMs: ttlMs,
      refreshCooldownMs: 0,
    });
    expiredStore.start();
    await flushAsyncWork();
    assert.equal(expiredCount, 1, "expired disk cache must trigger immediate refresh on start()");
    t.mock.timers.tick(ttlMs - 1_000);
    await flushAsyncWork();
    assert.equal(expiredCount, 1);
    t.mock.timers.tick(1_000);
    await flushAsyncWork();
    assert.equal(expiredCount, 2, "expired cache must schedule recurring 12h interval");
    expiredStore.dispose();
  } finally {
    t.mock.timers.reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PricingStore disables OpenRouter sync under POLYDASH_OPENROUTER_PRICING=0 or POLYDASH_DEMO=1 (P2-3, P3-2)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "polydash-pricing-disabled-"));
  const filePath = path.join(tmpDir, "pricing-cache.json");
  const prevPricing = process.env.POLYDASH_OPENROUTER_PRICING;
  const prevDemo = process.env.POLYDASH_DEMO;

  try {
    let fetchCalls = 0;
    const failIfCalled: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called when OpenRouter pricing sync is disabled");
    };

    // 1. POLYDASH_OPENROUTER_PRICING=0 (and false / no) disables sync
    delete process.env.POLYDASH_DEMO;
    for (const val of ["0", "false", "NO"]) {
      process.env.POLYDASH_OPENROUTER_PRICING = val;
      assert.equal(isOpenRouterPricingSyncEnabledByEnv(), false);
      const store = new PricingStore({ filePath, fetchImpl: failIfCalled });
      assert.equal(store.isSyncEnabled(), false);
      assert.equal(store.getClientPricingState().syncEnabled, false);
      store.start();
      const res = await store.refresh(true);
      assert.equal(res.ok, false);
      assert.equal(fetchCalls, 0);
      store.dispose();
    }

    // 2. POLYDASH_DEMO=1 disables sync even when POLYDASH_OPENROUTER_PRICING=1
    process.env.POLYDASH_DEMO = "1";
    process.env.POLYDASH_OPENROUTER_PRICING = "1";
    assert.equal(isOpenRouterPricingSyncEnabledByEnv(), false);
    const demoStore = new PricingStore({ filePath, fetchImpl: failIfCalled });
    assert.equal(demoStore.isSyncEnabled(), false);
    demoStore.start();
    const demoRes = await demoStore.refresh(true);
    assert.equal(demoRes.ok, false);
    assert.equal(fetchCalls, 0);
    demoStore.dispose();

    // 3. Enabled by default when both are unset
    delete process.env.POLYDASH_DEMO;
    delete process.env.POLYDASH_OPENROUTER_PRICING;
    assert.equal(isOpenRouterPricingSyncEnabledByEnv(), true);
  } finally {
    if (prevPricing === undefined) delete process.env.POLYDASH_OPENROUTER_PRICING;
    else process.env.POLYDASH_OPENROUTER_PRICING = prevPricing;
    if (prevDemo === undefined) delete process.env.POLYDASH_DEMO;
    else process.env.POLYDASH_DEMO = prevDemo;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
