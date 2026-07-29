import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.join(__dirname, "web");
const HTTP_PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const CERT_FILE = process.env.TLS_CERT || path.join(__dirname, "cert.pem");
const KEY_FILE = process.env.TLS_KEY || path.join(__dirname, "key.pem");
const EXTRA_PROXY_HOSTS = String(process.env.PROXY_ALLOWED_HOSTS || "")
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
const PROXY_REFERER = String(process.env.PROXY_REFERER || "").trim();
const PROXY_ORIGIN = String(process.env.PROXY_ORIGIN || "").trim();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function setCommonHeaders(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function isAllowedProxyHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "msvdn.net" || host.endsWith(".msvdn.net")) return true;
  return EXTRA_PROXY_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function compactText(value, maximum = 400) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, maximum);
}

async function proxyRequest(req, res, targetText) {
  let target;
  try {
    target = new URL(targetText);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("URL proxy non valida");
    return;
  }

  if (target.protocol !== "https:" || !isAllowedProxyHost(target.hostname)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Host proxy non autorizzato");
    return;
  }

  const headers = {
    "User-Agent": req.headers["user-agent"] || "Mozilla/5.0 HbbTV WebCodecs Player",
    "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, video/mp2t, */*",
    "Accept-Language": req.headers["accept-language"] || "it-IT,it;q=0.9,en;q=0.7",
    "Accept-Encoding": "identity"
  };
  if (req.headers.range) headers.Range = req.headers.range;
  if (PROXY_REFERER) headers.Referer = PROXY_REFERER;
  if (PROXY_ORIGIN) headers.Origin = PROXY_ORIGIN;

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers,
      redirect: "follow",
      cache: "no-store"
    });
  } catch (error) {
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Errore verso lo stream: ${error.message}`);
    return;
  }

  const finalUrl = new URL(upstream.url);
  if (!isAllowedProxyHost(finalUrl.hostname)) {
    console.error(`[proxy] redirect bloccato: ${target.hostname} -> ${finalUrl.hostname}`);
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Redirect verso host non autorizzato: ${finalUrl.hostname}. Aggiungilo a PROXY_ALLOWED_HOSTS solo se è il CDN atteso.`);
    return;
  }

  const body = Buffer.from(await upstream.arrayBuffer());
  if (!upstream.ok) {
    console.error(`[proxy] upstream ${upstream.status}: ${target.href}`);
    console.error(`[proxy] risposta: ${compactText(body.toString("utf8")) || "<vuota>"}`);
  }
  const responseHeaders = {
    "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
    "Content-Length": String(body.length),
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store"
  };
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) responseHeaders["Content-Range"] = contentRange;
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) responseHeaders["Accept-Ranges"] = acceptRanges;

  res.writeHead(upstream.status, responseHeaders);
  res.end(body);
}

function serveStatic(res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const decoded = decodeURIComponent(requested);
  const absolute = path.resolve(WEB_ROOT, `.${decoded}`);

  if (!absolute.startsWith(`${WEB_ROOT}${path.sep}`) && absolute !== path.join(WEB_ROOT, "index.html")) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Accesso negato");
    return;
  }

  fs.readFile(absolute, (error, data) => {
    if (error) {
      res.writeHead(error.code === "ENOENT" ? 404 : 500, {
        "Content-Type": "text/plain; charset=utf-8"
      });
      res.end(error.code === "ENOENT" ? "File non trovato" : "Errore server");
      return;
    }
    setCommonHeaders(res);
    res.writeHead(200, { "Content-Type": MIME[path.extname(absolute)] || "application/octet-stream" });
    res.end(data);
  });
}

async function handler(req, res) {
  const requestUrl = new URL(req.url || "/", "http://localhost");
  if (requestUrl.pathname === "/proxy") {
    setCommonHeaders(res);
    await proxyRequest(req, res, requestUrl.searchParams.get("url") || "");
    return;
  }
  if (requestUrl.pathname === "/health") {
    setCommonHeaders(res);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, proxyHosts: ["msvdn.net", ...EXTRA_PROXY_HOSTS] }));
    return;
  }
  serveStatic(res, requestUrl.pathname);
}

http.createServer(handler).listen(HTTP_PORT, "0.0.0.0", () => {
  console.log(`HTTP  : http://localhost:${HTTP_PORT}`);
});

if (fs.existsSync(CERT_FILE) && fs.existsSync(KEY_FILE)) {
  https.createServer({
    cert: fs.readFileSync(CERT_FILE),
    key: fs.readFileSync(KEY_FILE)
  }, handler).listen(HTTPS_PORT, "0.0.0.0", () => {
    console.log(`HTTPS : https://localhost:${HTTPS_PORT}`);
  });
} else {
  console.log("HTTPS : non attivo (cert.pem/key.pem assenti)");
}
