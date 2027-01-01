#!/usr/bin/env node
/**
 * Interactive helper CLI to retrieve your Meross local LAN signing key
 * via Meross Cloud HTTP `/v1/Auth/signIn` (zero external dependencies).
 *
 * Your email and password are NEVER logged or written to disk.
 *
 * Usage:
 *   node scripts/meross-key.mjs
 *   node scripts/meross-key.mjs --test-ip 192.0.2.46
 *   node scripts/meross-key.mjs --region us --test-ip 192.0.2.46 --channel 0
 */

import crypto from "node:crypto";
import readline from "node:readline";

const MEROSS_APP_SECRET = "23x17ahWarFH6w29";

const REGION_DOMAINS = {
  eu: "https://iotx-eu.meross.com",
  us: "https://iotx-us.meross.com",
  ap: "https://iotx-ap.meross.com",
};

function md5Hex(input) {
  return crypto.createHash("md5").update(input, "utf8").digest("hex");
}

function randomNonce(len = 16) {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

function parseArgs(argv) {
  const opts = {
    region: null,
    testIp: null,
    channel: 0,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--region" && i + 1 < argv.length) {
      opts.region = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith("--region=")) {
      opts.region = arg.slice("--region=".length).trim().toLowerCase();
    } else if (arg === "--test-ip" && i + 1 < argv.length) {
      opts.testIp = argv[++i].trim();
    } else if (arg.startsWith("--test-ip=")) {
      opts.testIp = arg.slice("--test-ip=".length).trim();
    } else if (arg === "--channel" && i + 1 < argv.length) {
      opts.channel = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--channel=")) {
      opts.channel = Number.parseInt(arg.slice("--channel=".length), 10);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.channel) || opts.channel < 0 || opts.channel > 32) {
    throw new Error("--channel must be an integer between 0 and 32");
  }
  if (opts.region && !Object.prototype.hasOwnProperty.call(REGION_DOMAINS, opts.region)) {
    throw new Error("--region must be one of: eu, us, ap");
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/meross-key.mjs [options]

Retrieves your Meross local LAN signing key via Meross Cloud /v1/Auth/signIn
so polydash can poll Meross smart plugs locally over LAN with zero cloud dependency.

Options:
  --region <eu|us|ap>   Meross cloud region (prompted interactively if omitted)
  --test-ip <ip>        Immediately test local LAN Electricity polling on this IP
  --channel <0..32>     Optional plug channel for --test-ip (default: 0)
  -h, --help            Show this help message
`);
}

function askLine(promptText) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Aborted by user"));
    });
  });
}

function askHidden(promptText) {
  if (!process.stdin.isTTY) {
    return askLine(promptText);
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new Error("Aborted by user"));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          value += ch;
          process.stdout.write("*");
        }
      }
    };

    stdin.on("data", onData);
  });
}

function normalizeMerossDomain(rawDomain) {
  const trimmed = String(rawDomain || "").trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS redirect domain: ${parsed.origin}`);
  }
  if (
    parsed.hostname !== "meross.com" &&
    !parsed.hostname.endsWith(".meross.com")
  ) {
    throw new Error(`Refusing unexpected redirect domain: ${parsed.hostname}`);
  }
  return parsed.origin;
}

async function merossSignIn({ baseUrl, email, password, mfaCode }) {
  const paramsPayload = {
    email,
    password: md5Hex(password),
    accountCountryCode: "--",
    mobileInfo: {
      resolution: "--",
      carrier: "--",
      deviceModel: "--",
      mobileOs: "Linux",
      mobileOSVersion: "--",
      uuid: crypto.randomUUID(),
    },
    agree: 1,
    encryption: 1,
    ...(mfaCode ? { mfaCode } : {}),
  };
  const params = Buffer.from(JSON.stringify(paramsPayload), "utf8").toString(
    "base64",
  );
  const timestamp = Date.now();
  const nonce = randomNonce(16);
  const sign = md5Hex(`${MEROSS_APP_SECRET}${timestamp}${nonce}${params}`);

  const res = await fetch(`${baseUrl}/v1/Auth/signIn`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Basic",
      vender: "meross",
      AppVersion: "3.22.4",
      AppType: "iOS",
      AppLanguage: "en",
      "User-Agent": "MerossIOT/0.4.7.0",
    },
    body: JSON.stringify({ params, sign, timestamp, nonce }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`Meross cloud returned HTTP ${res.status}`);
  }
  return await res.json();
}

async function pollLocalMerossPlug(host, key, channel) {
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}/config`;

  async function queryNamespace(namespace) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const messageId = crypto.randomBytes(16).toString("hex");
      const timestamp = Math.floor(Date.now() / 1000);
      const sign = md5Hex(`${messageId}${key}${timestamp}`);
      const body = {
        header: {
          from: `http://${urlHost}/config`,
          messageId,
          method: "GET",
          namespace,
          payloadVersion: 1,
          timestamp,
          sign,
          triggerSrc: "polydash",
        },
        payload: channel > 0 ? { channel } : {},
      };
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Connection: "close",
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(4000),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (!text.trim()) throw new Error("Empty reply from plug");
        return JSON.parse(text);
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  let res = await queryNamespace("Appliance.Control.Electricity");
  let payload = res?.payload ?? {};
  if (payload?.error?.code === 5001) {
    throw new Error("Plug rejected signature (Meross error 5001)");
  }
  let elec = payload?.electricity;
  if (!elec || (typeof elec === "object" && !Array.isArray(elec) && elec.power === undefined)) {
    res = await queryNamespace("Appliance.Control.ElectricityX");
    payload = res?.payload ?? {};
    if (payload?.error?.code === 5001) {
      throw new Error("Plug rejected signature (Meross error 5001)");
    }
    elec = payload?.electricity;
  }

  const entry = Array.isArray(elec)
    ? elec.find((e) => Number(e?.channel) === channel) ?? elec[0]
    : elec;
  if (!entry || typeof entry.power !== "number") {
    throw new Error("Plug response did not include electricity power telemetry");
  }
  const watts = Math.round((entry.power / 1000) * 10) / 10;
  const voltageV =
    typeof entry.voltage === "number"
      ? Math.round(
          (entry.voltage > 10_000 ? entry.voltage / 1000 : entry.voltage / 10) *
            10,
        ) / 10
      : null;
  const currentA =
    typeof entry.current === "number"
      ? Math.round((entry.current / 1000) * 1000) / 1000
      : null;
  return { watts, voltageV, currentA };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let region = opts.region;
  if (!region) {
    const answer = (await askLine("Meross region (eu/us/ap) [eu]: ")).toLowerCase();
    region = answer || "eu";
    if (!Object.prototype.hasOwnProperty.call(REGION_DOMAINS, region)) {
      throw new Error(`Invalid region '${region}' (expected eu, us, or ap)`);
    }
  }

  const email = await askLine("Meross account email: ");
  if (!email) {
    throw new Error("Email is required");
  }
  const password = await askHidden("Meross account password (hidden): ");
  if (!password) {
    throw new Error("Password is required");
  }

  let baseUrl = REGION_DOMAINS[region];
  let mfaCode = "";
  let response = null;

  for (let hop = 0; hop < 3; hop++) {
    response = await merossSignIn({ baseUrl, email, password, mfaCode });
    const status = Number(response?.apiStatus);
    if (status === 0) break;

    if (status === 1030 && response?.data?.domain) {
      const redirected = normalizeMerossDomain(response.data.domain);
      if (redirected && redirected !== baseUrl) {
        console.log(`Account lives on ${redirected} (apiStatus 1030) — retrying there...`);
        baseUrl = redirected;
        continue;
      }
    }

    if (status === 1032 || status === 1033) {
      mfaCode = await askLine("Meross MFA verification code: ");
      if (!mfaCode) {
        throw new Error("MFA verification code is required");
      }
      continue;
    }

    const info = typeof response?.info === "string" ? response.info : "Sign-in failed";
    throw new Error(`Meross cloud error (apiStatus ${status}): ${info}`);
  }

  const key = response?.data?.key;
  if (typeof key !== "string" || !key) {
    throw new Error("Meross sign-in succeeded but no local key was returned");
  }

  console.log("\nMeross local LAN key retrieved successfully.");
  console.log(`Local key: ${key}`);

  if (opts.testIp) {
    console.log(`\nTesting local LAN polling against ${opts.testIp}...`);
    const reading = await pollLocalMerossPlug(opts.testIp, key, opts.channel);
    console.log(
      `Live reading: ${reading.watts} W` +
        (reading.voltageV !== null ? ` · ${reading.voltageV} V` : "") +
        (reading.currentA !== null ? ` · ${reading.currentA} A` : ""),
    );
  }

  const snippet = {
    powerMeters: [
      {
        id: "cluster-wall-plug",
        name: "Cluster Wall Plug",
        type: "meross-lan",
        host: opts.testIp || "192.0.2.46",
        ...(opts.channel > 0 ? { channel: opts.channel } : {}),
        nodeIds: ["spark-1"],
        enabled: true,
        secret: key,
      },
    ],
  };

  console.log("\nReady-to-paste config/nodes.json snippet (keep config/nodes.json private & 0600):");
  console.log(JSON.stringify(snippet, null, 2));
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
