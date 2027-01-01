import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import express from "express";
import type { ClusterSnapshot } from "../shared/types.ts";

/** Supported codings in server preference order, with the suffix of their prebuilt asset files. */
const ENCODINGS = [
  { name: "br", suffix: ".br" },
  { name: "gzip", suffix: ".gz" },
] as const;

type EncodingName = (typeof ENCODINGS)[number]["name"];

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const COMPRESS: Record<EncodingName, (json: string) => Promise<Buffer>> = {
  br: (json) =>
    brotli(json, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }),
  gzip: (json) => gzip(json),
};

/**
 * GET /api/snapshot. Each snapshot object is serialized once and compressed at most once per
 * encoding on the zlib thread pool; concurrent requests await the same job. Entries are keyed
 * weakly, so they live exactly as long as the snapshot they describe.
 */
export function createSnapshotHandler(
  getSnapshot: () => ClusterSnapshot,
): express.RequestHandler {
  const cache = new WeakMap<
    ClusterSnapshot,
    { json: string; encoded: Partial<Record<EncodingName, Promise<Buffer>>> }
  >();

  return async (req, res) => {
    const snapshot = getSnapshot();
    let entry = cache.get(snapshot);
    if (!entry) {
      entry = { json: JSON.stringify(snapshot), encoded: {} };
      cache.set(snapshot, entry);
    }

    res.vary("Accept-Encoding");
    res.type("json");
    const encoding = ENCODINGS.find((e) => req.acceptsEncodings(e.name))?.name;
    if (!encoding) {
      res.send(entry.json);
      return;
    }
    const body = await (entry.encoded[encoding] ??= COMPRESS[encoding](entry.json));
    res.setHeader("Content-Encoding", encoding);
    res.send(body);
  };
}

/**
 * Serves Vite's content-hashed `assets/` directory, preferring the `.br` / `.gz` siblings written
 * at build time and falling back to the plain file. Unknown files end in a 404 rather than the SPA
 * page, so a tab from an older build sees a failed chunk instead of HTML.
 */
export function createAssetsHandler(assetsDir: string): express.RequestHandler {
  const serve = express.static(assetsDir, {
    immutable: true,
    maxAge: "1y",
    index: false,
    redirect: false,
    setHeaders: (res, filePath) => {
      const encoding = ENCODINGS.find((e) => filePath.endsWith(e.suffix));
      if (!encoding) return;
      res.setHeader("Content-Encoding", encoding.name);
      res.type(path.extname(filePath.slice(0, -encoding.suffix.length)));
    },
  });

  return (req, res, next) => {
    const assetPath = req.path;
    res.vary("Accept-Encoding");
    const candidates = ENCODINGS.filter((e) => req.acceptsEncodings(e.name)).map(
      (e) => assetPath + e.suffix,
    );
    candidates.push(assetPath);

    const tryNext = (err?: unknown): void => {
      const candidate = candidates.shift();
      if (err) {
        next(err);
      } else if (candidate === undefined) {
        res.status(404).setHeader("Cache-Control", "no-store");
        res.type("text").send("Not found");
      } else {
        req.url = candidate;
        serve(req, res, tryNext);
      }
    };
    tryNext();
  };
}
