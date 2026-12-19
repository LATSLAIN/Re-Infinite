#!/usr/bin/env node
// Static server for the story viewer. Node built-ins only, no npm install.
// Serves web/ (player) and data/ (Phase 1 artifacts) from the repo root.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.PORT ?? process.argv[2] ?? 4173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".acb": "application/octet-stream",
  ".woff2": "font/woff2",
};

const server = createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const originalPath = urlPath;
    // /slow[N]: debug aid — holds the page load event until boot completes
    const slowMatch = urlPath.match(/^\/slow(\d*)$/);
    if (slowMatch) {
      const ms = slowMatch[1] ? Number(slowMatch[1]) : 5000;
      await new Promise(r => setTimeout(r, ms));
      res.writeHead(200, { "content-type": "image/gif" });
      res.end(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
      return;
    }
    if (urlPath === "/") urlPath = "/web/index.html";
    // player fetches chapters.json etc. from /data/*
    if (urlPath.startsWith("/data/")) {
      urlPath = join("/data", normalize(urlPath.slice(6)));
    } else if (urlPath.startsWith("/assets/")) {
      urlPath = join("/assets", normalize(urlPath.slice(8)));
    } else if (urlPath.startsWith("/web/")) {
      urlPath = join("/web", normalize(urlPath.slice(5)));
    } else {
      urlPath = join("/web", normalize(urlPath));
    }
    const file = join(ROOT, urlPath);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const body = await readFile(file);
    const noStore = originalPath.startsWith("/js/") || originalPath.startsWith("/data/");
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "cache-control": noStore ? "no-store" : "no-cache",
      "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self';",
    });
    res.end(body);
  } catch (err) {
    const code = err.code === "ENOENT" ? 404 : 500;
    res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
    res.end(String(code) + " " + err.message);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`re0-story player: http://127.0.0.1:${PORT}/`);
  console.log("Ctrl-C to stop.");
});