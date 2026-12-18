// Cinexora Region Relay
// ----------------------
// Tiny forwarder you host on Render's SINGAPORE region (free plan is fine).
// Your main API (on Heroku, or anywhere) sends MovieBox *metadata* requests
// through here so they leave from a Singapore IP. Video streaming/downloading
// does NOT go through this relay (your main API streams those directly), so
// this uses almost no Render bandwidth.
//
// The access key below is ALREADY baked in and matches the key baked into the
// main API, so you do not have to configure anything here.
//
// Setup on Render (that's all):
//   1. New -> Web Service, Region: Singapore
//   2. Build command:  npm install
//      Start command:  node index.js
//   3. Deploy. Copy the service URL, e.g. https://cinexora-relay.onrender.com
//
// Then on your main API (Heroku) set ONE variable:
//   REGION_PROXY_URL = https://cinexora-relay.onrender.com
//
// That's it — the keys already match. Leave REGION_PROXY_URL empty on the main
// API to go back to direct mode. (You can override the key on both sides with
// RELAY_KEY here / REGION_KEY on the main API if you ever want to rotate it.)

const express = require("express")
const axios = require("axios")

// MovieBox's API is ~400 ms from Singapore. Node's default 250 ms per-attempt
// limit (when it tries IPv4 + IPv6) cancels the connection before it finishes and
// reports ETIMEDOUT. Prefer IPv4 (Render has no IPv6 egress) and allow time.
const _net = require("net")
const _dns = require("dns")
if (_dns.setDefaultResultOrder) _dns.setDefaultResultOrder("ipv4first")
if (_net.setDefaultAutoSelectFamilyAttemptTimeout) _net.setDefaultAutoSelectFamilyAttemptTimeout(5000)

const app = express()
const PORT = process.env.PORT || 10000
const RELAY_KEY = (process.env.RELAY_KEY || "5d2cf308431513aeda3e2e16c03a85c34b0ec2e8e0503eb6").trim()

// Only MovieBox metadata hosts may be relayed. The big video CDN
// (hakunaymatata) is intentionally NOT here — video must stay direct.
const ALLOWED_HOST_SUFFIXES = [
  "aoneroom.com",
  "moviebox.ph",
  "officialmoviebox.com",
  "moviebox.ng",
]

function hostAllowed(hostname) {
  const h = String(hostname || "").toLowerCase()
  return ALLOWED_HOST_SUFFIXES.some(
    (suf) => h === suf || h.endsWith("." + suf)
  )
}

// Collect the raw body for any method/content-type so we can forward it as-is.
app.use(
  express.raw({ type: () => true, limit: "10mb" })
)

app.get("/", (_req, res) => {
  res.status(200).json({ ok: true, service: "cinexora-region-relay" })
})

app.get("/health", (_req, res) => res.status(200).send("ok"))

app.all("/relay", async (req, res) => {
  try {
    // Auth
    if (RELAY_KEY) {
      const key = String(req.headers["x-relay-key"] || "")
      if (key !== RELAY_KEY) {
        return res.status(401).json({ error: "bad relay key" })
      }
    }

    const target = req.query.url
    if (!target || typeof target !== "string") {
      return res.status(400).json({ error: "missing url" })
    }

    let parsed
    try {
      parsed = new URL(target)
    } catch {
      return res.status(400).json({ error: "bad url" })
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return res.status(400).json({ error: "bad protocol" })
    }
    if (!hostAllowed(parsed.hostname)) {
      return res.status(403).json({ error: "host not allowed" })
    }

    // Rebuild outbound headers: drop hop-by-hop / relay-specific ones.
    const outHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase()
      if (
        lk === "host" ||
        lk === "content-length" ||
        lk === "connection" ||
        lk === "x-relay-key" ||
        lk === "accept-encoding"
      ) {
        continue
      }
      outHeaders[k] = v
    }

    const hasBody =
      req.body &&
      req.body.length > 0 &&
      req.method !== "GET" &&
      req.method !== "HEAD"

    const upstream = await axios({
      url: target,
      method: req.method,
      headers: outHeaders,
      data: hasBody ? req.body : undefined,
      responseType: "arraybuffer",
      timeout: 40000,
      maxContentLength: 50 * 1024 * 1024,
      maxBodyLength: 50 * 1024 * 1024,
      validateStatus: () => true,
      decompress: true,
    })

    // Pass back the pieces the main API needs.
    const ct = upstream.headers["content-type"]
    if (ct) res.setHeader("content-type", ct)

    // MovieBox JWT harvest: the main API reads this to log in.
    const xUser = upstream.headers["x-user"]
    if (xUser) res.setHeader("x-user", xUser)

    const setCookie = upstream.headers["set-cookie"]
    if (setCookie) res.setHeader("x-relay-set-cookie", JSON.stringify(setCookie))

    res.status(upstream.status).send(Buffer.from(upstream.data))
  } catch (err) {
    res
      .status(502)
      .json({ error: "relay failed", detail: String(err && err.message) })
  }
})

// ── /media : video bytes (stream/download) from the CDN, fetched from Singapore ──
// Only used when the main API has MEDIA_VIA_RELAY on. Pipes the response, honours
// Range (seeking), and stops pulling when the viewer disconnects.
const MEDIA_HOST_SUFFIXES = ["hakunaymatata.com"]
app.get("/media", async (req, res) => {
  try {
    if (RELAY_KEY && String(req.headers["x-relay-key"] || "") !== RELAY_KEY) {
      return res.status(401).json({ error: "bad relay key" })
    }
    let parsed
    try { parsed = new URL(String(req.query.url || "")) } catch { return res.status(400).json({ error: "bad url" }) }
    const h = parsed.hostname.toLowerCase()
    if (parsed.protocol !== "https:" || !MEDIA_HOST_SUFFIXES.some((s) => h === s || h.endsWith("." + s))) {
      return res.status(403).json({ error: "host not allowed" })
    }
    const headers = {
      "User-Agent": req.headers["user-agent"] || "Mozilla/5.0",
      Referer: req.headers["referer"] || "https://netfilm.world/",
    }
    if (req.headers.range) headers.Range = req.headers.range

    const up = await axios({
      url: parsed.toString(),
      method: "GET",
      headers,
      responseType: "stream",
      timeout: 40000,
      validateStatus: (s) => s < 500,
      decompress: false,
    })
    res.status(up.status)
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      if (up.headers[k]) res.setHeader(k, up.headers[k])
    }
    res.on("close", () => up.data.destroy())
    up.data.on("error", () => res.destroy())
    up.data.pipe(res)
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: "media relay failed", detail: String(err && err.message) })
    else res.destroy()
  }
})

// ── /whoami : what IP/country the outside world sees for this relay ──
app.get("/whoami", async (_req, res) => {
  try {
    const r = await axios.get("http://ip-api.com/json/?fields=query,country,countryCode,regionName", { timeout: 10000 })
    res.json(r.data)
  } catch (e) {
    res.status(502).json({ error: String(e && e.message) })
  }
})

// ── /probe : can this relay open a TCP connection to the hosts we need? ──
// Open https://<relay>/probe in a browser. IPv4 only (Render has no IPv6 egress).
const net = require("net")
function tcpProbe(host, port = 443, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const s = net.connect({ host, port, family: 4 })
    const done = (r) => { s.destroy(); resolve({ host, ...r, ms: Date.now() - t0 }) }
    s.setTimeout(timeoutMs, () => done({ ok: false, error: "timeout" }))
    s.on("connect", () => done({ ok: true }))
    s.on("error", (e) => done({ ok: false, error: e.code || e.message }))
  })
}
app.get("/probe", async (_req, res) => {
  const hosts = [
    "h5-api.aoneroom.com",
    "h5.aoneroom.com",
    "officialmoviebox.com",
    "moviebox.ph",
    "bcdnw.hakunaymatata.com",
    "www.google.com",
    "api.ipify.org",
  ]
  const results = await Promise.all(hosts.map((h) => tcpProbe(h)))
  res.json({ results })
})

app.listen(PORT, () => {
  console.log(`region relay listening on ${PORT}`)
})
