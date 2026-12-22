// API By EmmyHenz
// Contact; +2349125042727
// Telegram; @EmmyHenz 
// Telegram Channel; @emmyhenztech
// Tiktok; @emmyhenz
// Github; @emmyhenz
// Youtube; @EMMYHENZTECH

const express = require("express")
const rateLimit = require("express-rate-limit")
const axios = require("axios")
const cheerio = require("cheerio")
const http = require("http")
const https = require("https")
const fs = require("fs")
const crypto = require("crypto")
// Far-away upstreams (MovieBox is ~400 ms from many regions): Node's default 250 ms
// per-attempt limit cancels the connection mid-handshake and reports ETIMEDOUT.
{
  const _net = require("net")
  const _dns = require("dns")
  if (_dns.setDefaultResultOrder) _dns.setDefaultResultOrder("ipv4first")
  if (_net.setDefaultAutoSelectFamilyAttemptTimeout) _net.setDefaultAutoSelectFamilyAttemptTimeout(5000)
}
const path = require("path")
const url = require('url');
const { wrapper } = require("axios-cookiejar-support")
const { CookieJar } = require("tough-cookie")

// Shared connection pools. keepAlive reuses sockets instead of opening a new
// one per request, and maxSockets caps how many upstream connections can be
// open at once so a burst of traffic can't balloon memory without bound.
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 25, maxFreeSockets: 10, timeout: 60000 })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 25, maxFreeSockets: 10, timeout: 60000 })

const app = express()
app.set('json spaces', 2)
// Railway/Cloudflare sit in front of us as reverse proxies. Trusting them lets
// req.protocol report the real "https" so auto-detected URLs are correct.
app.set('trust proxy', true)

const PORT = process.env.PORT || 7860

// ══════════════════════════════════════════════════════════════════════════════
// ▶▶ PASTE YOUR SINGAPORE RELAY URL HERE (line 38) ◀◀
//    Example: "https://cinexora-relay.onrender.com"   (no trailing slash)
//    Empty = run direct, no relay. Env REGION_PROXY_URL also works and wins.
const REGION_PROXY_URL_HARDCODE = ""

// Also send the VIDEO (stream + download) through the Singapore relay. The video
// CDN rejects non-Singapore/datacenter IPs, so with the API on Heroku this must be
// true for playback/downloads to work. It uses the relay's Render bandwidth.
// Set false (or env MEDIA_VIA_RELAY=off) to fetch video directly from this server.
// Has no effect when no relay URL is set.
const MEDIA_VIA_RELAY_HARDCODE = true // <- true = video via relay (REQUIRED: CDN refuses Heroku IP, tested 426), false = direct
// Highest video quality offered (stream AND download). Larger files burn the relay's
// bandwidth fast (1080p is ~1.7 GB vs ~330 MB for 480p). 1080 = offer up to 1080p: the
// site shows up to 720p free and asks for the access key above that. 480 = 360p/480p only.
// If a title has nothing at or below the cap, its lowest quality is offered instead.
// Set 0 to remove the cap. Env MAX_QUALITY overrides this.
const MAX_QUALITY_HARDCODE = 1080
const MAX_QUALITY = Number.parseInt(process.env.MAX_QUALITY ?? "", 10) >= 0
  ? Number.parseInt(process.env.MAX_QUALITY, 10)
  : MAX_QUALITY_HARDCODE
const MEDIA_VIA_RELAY = process.env.MEDIA_VIA_RELAY
  ? String(process.env.MEDIA_VIA_RELAY).toLowerCase() !== "off"
  : MEDIA_VIA_RELAY_HARDCODE
// ══════════════════════════════════════════════════════════════════════════════

// The docs/portal page is served publicly at the root "/". Requests to the data
// endpoints are still protected by the same-origin gate + allowed-hosts list +
// rate limit below, so the page's own live tester works while outside sites are
// blocked — no secret URL needed.

// === External video proxy (Cloudflare Worker) ===
// MovieBox's CDN returns "ACCESS DENIED" to datacenter IPs (like Railway's).
// Host the worker in cloudflare-worker.js, then either set the STREAM_PROXY_URL
// environment variable on Railway, or paste your worker URL between the quotes
// below. Example: "https://moviebox-proxy.yourname.workers.dev"
//
// When set, /api/sources hands clients links that stream straight from the
// worker — bypassing the block AND keeping video bytes off this server (so it
// no longer uses Railway's RAM). Leave it empty to fall back to the built-in
// /api/stream and /api/download proxies.
// Set STREAM_PROXY_URL=off on Railway to bypass the Cloudflare Worker entirely
// and test the direct-from-server proxy below (useful for isolating whether
// 429s are coming from the Worker specifically or from the CDN itself).
const STREAM_PROXY_URL_RAW = process.env.STREAM_PROXY_URL || ""
const STREAM_PROXY_URL =
  STREAM_PROXY_URL_RAW.toLowerCase() === "off" ? "" : STREAM_PROXY_URL_RAW.replace(/\/+$/, "")

// Middleware
app.use(express.json())
app.use(express.urlencoded({ extended: true }))

// CORS middleware.
// Browsers only let a page read a response when it carries a matching
// Access-Control-Allow-Origin. With a site whitelist in place we answer ONLY the
// whitelisted sites (echoing their exact Origin), so another site's JavaScript
// cannot read anything from here even before the host gate says no. With no
// whitelist (or allowFully) it stays open, as before.
function corsOriginFor(origin) {
  if (ALLOW_FULLY || (!ALLOWED_HOSTS.length && !ALLOW_INSIDE_SITE_ONLY)) return "*"
  try {
    return hostInList(new URL(origin).host.toLowerCase()) ? origin : ""
  } catch {
    return ""
  }
}
// A signed stream/download link is its own credential (only an allowed site can
// get one from /api/sources), and it may arrive via a redirect from the site's
// gateway, where browsers send "Origin: null" — so those two paths are readable
// from anywhere that holds a valid link. The signature is still checked per request.
const SIGNED_MEDIA_PATH = /^\/api\/(stream|download)\//
app.use((req, res, next) => {
  if (SIGNED_MEDIA_PATH.test(req.path) && (req.query.sig || req.method === "OPTIONS")) {
    res.header("Access-Control-Allow-Origin", "*")
    res.header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, Content-Disposition")
    res.header("Access-Control-Allow-Headers", "Range, Content-Type")
    res.header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
    if (req.method === "OPTIONS") return res.sendStatus(204)
    return next()
  }
  const allowOrigin = req.headers.origin ? corsOriginFor(req.headers.origin) : "*"
  if (allowOrigin) res.header("Access-Control-Allow-Origin", allowOrigin)
  if (allowOrigin && allowOrigin !== "*") res.header("Vary", "Origin")
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization")
  if (req.method === "OPTIONS") {
    res.sendStatus(200)
  } else {
    next()
  }
})

// ── ALLOWED-HOST GATE ────────────────────────────────────────────────────────
// The data API (search/homepage/trending/info/sources) is what gets the upstream
// MovieBox backend flagged when other sites scrape it. We only serve those
// endpoints to sites listed in allowed-hosts.json (matched on the request's
// Origin/Referer). Everyone else gets a clean "Access denied" — and the upstream
// call is never made, so foreign traffic can't get us flagged.
//
// Media endpoints (/api/stream, /api/download, /api/imgproxy) are intentionally
// NOT gated: browsers fetch those from <video>/<img> tags which don't send an
// Origin header, so gating them would break playback/images.
let ALLOWED_HOSTS = []
let ALLOW_FULLY = false
let ALLOW_INSIDE_SITE_ONLY = false
function loadAllowedHosts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, "allowed-hosts.json"), "utf8"))
    ALLOWED_HOSTS = (Array.isArray(parsed) ? parsed : parsed.allowedHosts || []).filter((h) => typeof h === "string")
    ALLOW_FULLY = parsed.allowFully === true
    ALLOW_INSIDE_SITE_ONLY = parsed.allowInsideSiteOnly === true
    console.log(
      `Host gate: allowFully=${ALLOW_FULLY} allowInsideSiteOnly=${ALLOW_INSIDE_SITE_ONLY} hosts=[${ALLOWED_HOSTS.join(", ") || "none"}]`,
    )
  } catch (e) {
    ALLOWED_HOSTS = []
    ALLOW_FULLY = false
    ALLOW_INSIDE_SITE_ONLY = false
    console.warn(`Could not load allowed-hosts.json (${e.message}) — host gate is OPEN`)
  }
}
loadAllowedHosts()

// /api/probe is a debug tool that hits the exact same sensitive upstream as
// /api/info and /api/sources, so it needs the same gate — an unauthenticated
// diagnostic endpoint would otherwise be a free way to burn MovieBox requests.
const GATED_PREFIXES = ["/api/search", "/api/homepage", "/api/trending", "/api/info", "/api/sources", "/api/probe"]
function requestHost(req) {
  const src = req.headers.origin || req.headers.referer || ""
  try { return src ? new URL(src).host.toLowerCase() : "" } catch { return "" }
}
function hostInList(host) {
  return ALLOWED_HOSTS.some((h) => host === h.toLowerCase() || host.endsWith("." + h.toLowerCase()))
}
function isSelfOrigin(req) {
  // A real browser can't forge the Origin/Referer of a cross-site request, so a
  // call whose Origin/Referer host equals the host this API is served on is the
  // portal page's own tester (or another page on this same domain). Scripts can
  // forge headers, but the rate limit below bounds that — same posture as the
  // allowlist. This is what lets the public "/" tester work with no secret URL.
  const self = String(req.headers.host || "").toLowerCase()
  const h = requestHost(req)
  return !!self && !!h && h === self
}
function hostAllowed(req) {
  // allowFully: fully open, like a public/free API — anyone, any direct link.
  if (ALLOW_FULLY) return true
  // The portal page's own live tester (same-origin) is always allowed.
  if (isSelfOrigin(req)) return true
  const host = requestHost(req)
  // allowInsideSiteOnly: ONLY same-origin (above) may test; raw direct links
  // from outsiders are blocked even if no whitelist is set.
  if (ALLOW_INSIDE_SITE_ONLY && !ALLOWED_HOSTS.length) return false
  if (!ALLOWED_HOSTS.length) return true // no toggles + empty list → fail-open
  if (!host) return false
  return hostInList(host)
}

// ── SIGNED MEDIA LINKS ───────────────────────────────────────────────────────
// <video>/<img>/download requests can't be gated on Origin alone (some players,
// iOS in particular, don't send it), and leaving /api/stream and /api/download
// open would make this server a free video proxy for anyone. So /api/sources —
// which IS host-gated — hands out stream/download links carrying a signature
// and an expiry, and those two endpoints only serve a link that verifies (or a
// request from an allowed site). Nobody outside can mint one.
// Set MEDIA_SIGNING_SECRET to keep links valid across restarts; otherwise a
// random secret is generated at boot and older links simply stop working.
const MEDIA_SECRET = process.env.MEDIA_SIGNING_SECRET || crypto.randomBytes(32).toString("hex")
const MEDIA_TTL_S = 12 * 60 * 60
function mediaSig(cdnUrl, exp) {
  return crypto.createHmac("sha256", MEDIA_SECRET).update(`${exp}|${cdnUrl}`).digest("hex")
}
function signedQuery(cdnUrl) {
  const exp = Math.floor(Date.now() / 1000) + MEDIA_TTL_S
  return `exp=${exp}&sig=${mediaSig(cdnUrl, exp)}`
}
function validSignature(req, cdnUrl) {
  const exp = Number.parseInt(req.query.exp, 10)
  const sig = typeof req.query.sig === "string" ? req.query.sig : ""
  if (!exp || exp < Date.now() / 1000 || sig.length !== 64) return false
  const want = Buffer.from(mediaSig(cdnUrl, exp))
  const got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}
function mediaAllowed(req, cdnUrl) {
  return hostAllowed(req) || validSignature(req, cdnUrl)
}
function denyAccess(req, res) {
  const when = new Date().toLocaleString("en-GB", { timeZone: "UTC", hour12: false }) + " UTC"
  res.status(403)
  if ((req.headers.accept || "").includes("text/html")) {
    return res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Access Denied</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b12;color:#fff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}
.box{max-width:420px;text-align:center}.ic{width:64px;height:64px;border-radius:50%;background:rgba(239,68,68,.15);display:flex;align-items:center;justify-content:center;margin:0 auto 18px}
h1{font-size:1.4rem;margin:0 0 6px}.t{color:rgba(255,255,255,.45);font-size:.82rem;font-variant-numeric:tabular-nums;margin-bottom:18px}
.c{font-size:.9rem;color:rgba(255,255,255,.8);background:rgba(29,108,245,.12);border:1px solid rgba(29,108,245,.4);padding:12px 16px;border-radius:12px}</style></head>
<body><div class="box"><div class="ic"><svg width="30" height="30" fill="none" stroke="#ef4444" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg></div>
<h1>Access denied</h1><p class="t">${when}</p><div class="c">Contact <strong>EmmyHenz</strong> for access</div></div></body></html>`)
  }
  return res.json({
    status: 403,
    success: "false",
    error: "ACCESS_DENIED",
    message: "Access denied",
    timestamp: when,
    contact: "Contact EmmyHenz for access",
  })
}
app.use((req, res, next) => {
  if (GATED_PREFIXES.some((p) => req.path.startsWith(p)) && !hostAllowed(req)) {
    return denyAccess(req, res)
  }
  next()
})

// ── RATE LIMIT ───────────────────────────────────────────────────────────────
// The host gate above stops casual embedding (another site's JS fetching this
// API, or someone sharing a raw link) — but Origin/Referer are just request
// headers, so nothing stops a determined caller from scripting requests with a
// forged header that matches the allowlist. This bounds the damage either way:
// a burst from one IP against the same upstream-calling routes gets slowed
// down before it can run up MovieBox rate-limiting or Railway RAM/CPU, no
// matter whether it came from a real browser or a spoofed client.
const gatedLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  // The portal page's own same-origin test calls shouldn't be throttled while
  // the owner is debugging.
  skip: (req) => isSelfOrigin(req),
  handler: (req, res) => {
    res.status(429).json({
      status: 429,
      success: "false",
      error: "RATE_LIMITED",
      message: "Too many requests — please slow down and try again shortly.",
    })
  },
})
app.use(GATED_PREFIXES, gatedLimiter)

// Upstream media API configuration
const MIRROR_HOSTS = [
  "h5.aoneroom.com",
  "movieboxapp.in",
  "moviebox.pk",
  "moviebox.ph",
  "moviebox.id",
  "v.moviebox.ph",
  "netnaija.video",
]

// Use different hosts for different endpoints - some mirrors work better for downloads
const SELECTED_HOST = process.env.MOVIEBOX_API_HOST || "h5.aoneroom.com"
const HOST_URL = `https://${SELECTED_HOST}`

// Hosts that actually serve /wefeed-h5-bff/web/subject/download.
//
// Trimmed from what the console reported: officialmoviebox.com, moviebox.id
// and v.moviebox.ph answer 404 (they are front ends, not API hosts) and
// moviebox.pk no longer resolves at all. The two below answer 400, which means
// the route is there and it is the request being turned down — so they are the
// only two worth spending a round trip on. Add more with MOVIEBOX_DOWNLOAD_HOST
// without touching this file.
const DOWNLOAD_HOSTS = [
  ...new Set([process.env.MOVIEBOX_DOWNLOAD_HOST, "mzfi.me", "h5.aoneroom.com", "moviebox.ph"].filter(Boolean)),
]

// The web front end whose play page these links belong to. fmoviesunblocked.net
// now redirects to mzfi.me, and /subject/download checks Referer and Origin —
// so the old domain reads as a referer from a site that no longer serves this
// content, which is what a 400 looks like from the outside. Try the live domain
// first and keep the old one as a fallback. Override with
// MOVIEBOX_REFERER_ORIGIN.
const REFERER_ORIGINS = [
  ...new Set(
    [process.env.MOVIEBOX_REFERER_ORIGIN, "https://mzfi.me", "https://fmoviesunblocked.net"].filter(Boolean),
  ),
]

/** The play-page url a browser would be sitting on when it asks for the files. */
function playPageUrl(origin, detailPath, movieId) {
  return `${origin}/spa/videoPlayPage/movies/${detailPath}?id=${movieId}&type=/movie/detail`
}

// Hosts to try for SEARCH, in order. This was never a region/IP block — the
// older mirror h5.aoneroom.com simply returns empty search results, while
// movieboxapp.in returns real matches. Try the working mirror first, then fall
// back to the others. The first host that returns a non-empty result set wins.
const SEARCH_HOSTS = [...new Set(["movieboxapp.in", "filmboom.top", SELECTED_HOST, "moviebox.ng", "moviebox.ph", "moviebox.id"])]

// Default request headers the upstream media service expects from its own client.
const DEFAULT_HEADERS = {
  "X-Client-Info": '{"timezone":"Africa/Nairobi"}',
  "Accept-Language": "en-US,en;q=0.5",
  Accept: "application/json",
  "User-Agent": "okhttp/4.12.0",
  Referer: HOST_URL,
  Host: SELECTED_HOST,
  Connection: "keep-alive",
  // Standard forwarded-client-IP headers the upstream edge reads.
  "X-Forwarded-For": "1.1.1.1",
  "CF-Connecting-IP": "1.1.1.1",
  "X-Real-IP": "1.1.1.1",
}

// Subject types
const SubjectType = {
  ALL: 0,
  MOVIES: 1,
  TV_SERIES: 2,
  MUSIC: 6,
}

// Session management - using axios cookie jar for proper session handling
const jar = new CookieJar()
const axiosInstance = wrapper(
  axios.create({
    jar,
    withCredentials: true,
    timeout: 30000,
    // Note: axios-cookiejar-support manages its own agent, so we must not pass
    // a custom httpAgent/httpsAgent here. The bounded agents are applied to the
    // video proxy requests below, which is where connection pile-up matters.
    // The JSON endpoints return small payloads. Cap the size so a runaway
    // upstream response can never blow up the heap (10 MB is plenty).
    maxContentLength: 10 * 1024 * 1024,
    maxBodyLength: 10 * 1024 * 1024,
  }),
)

let movieboxAppInfo = null
let cookiesInitialized = false

// Helper functions
function processApiResponse(response) {
  if (response.data && response.data.data) {
    return response.data.data
  }
  return response.data || response
}

async function ensureCookiesAreAssigned() {
  if (!cookiesInitialized) {
    try {
      console.log("Initializing session cookies...")
      const response = await axiosInstance.get(`${HOST_URL}/wefeed-h5-bff/app/get-latest-app-pkgs?app_name=moviebox`, {
        headers: DEFAULT_HEADERS,
      })

      movieboxAppInfo = processApiResponse(response)
      cookiesInitialized = true
      console.log("Session cookies initialized successfully")

      // Log available cookies for debugging
      if (response.headers["set-cookie"]) {
        console.log("Received cookies:", response.headers["set-cookie"])
      }
    } catch (error) {
      console.error("Failed to get app info:", error.message)
      throw error
    }
  }
  return cookiesInitialized
}

async function makeApiRequest(url, options = {}) {
  await ensureCookiesAreAssigned()

  const config = {
    url: url,
    headers: { ...DEFAULT_HEADERS, ...options.headers },
    withCredentials: true,
    ...options,
  }

  try {
    const response = await axiosInstance(config)
    return response
  } catch (error) {
    console.error(`Request to ${url} failed:`, error.response?.status, error.response?.statusText)
    throw error
  }
}

async function makeApiRequestWithCookies(url, options = {}) {
  await ensureCookiesAreAssigned()

  const config = {
    url: url,
    headers: { ...DEFAULT_HEADERS, ...options.headers },
    withCredentials: true,
    ...options,
  }

  try {
    const response = await axiosInstance(config)
    return response
  } catch (error) {
    console.error(`Request with cookies to ${url} failed:`, error.response?.status, error.response?.statusText)
    throw error
  }
}

// API Routes

// Health check
// The homepage is a large static HTML string. Build it once and cache it so we
// don't re-allocate ~75 KB of string on every visit.
let HOMEPAGE_HTML = null
// The docs/portal page is public at the root "/" so visitors (and uptime checks)
// get a normal landing page listing the endpoints, routes and a live tester —
// instead of a raw 404. Viewing needs no key; the live tester works because it
// calls same-origin (allowed by the gate), while outside sites stay blocked.
app.get("/", (req, res) => {
  if (HOMEPAGE_HTML !== null) {
    return res.send(HOMEPAGE_HTML)
  }
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>API — Developer Portal</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link href="https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&family=Syne:wght@400;600;700;800;900&display=swap" rel="stylesheet">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
    <style>
        :root {
            --bg: #060608;
            --bg2: #0d0d12;
            --surface: #13131a;
            --border: #1e1e2a;
            --border-hover: #2e2e42;
            --sky: #38bdf8;
            --sky-dim: rgba(56,189,248,0.12);
            --sky-glow: rgba(56,189,248,0.25);
            --orange: #fb923c;
            --purple: #a78bfa;
            --green: #4ade80;
            --red: #f87171;
            --text: #f0f0ff;
            --muted: #6b7280;
            --muted2: #3f3f52;
        }

        * { margin: 0; padding: 0; box-sizing: border-box; }

        html { scroll-behavior: smooth; }

        body {
            background: var(--bg);
            color: var(--text);
            font-family: 'Syne', sans-serif;
            overflow-x: hidden;
            min-height: 100vh;
            letter-spacing: -0.01em;
        }

        .mono { font-family: 'Space Mono', monospace; }

        /* === ANIMATED BACKGROUND === */
        .bg-grid {
            position: fixed;
            inset: 0;
            background-image:
                linear-gradient(rgba(56,189,248,0.03) 1px, transparent 1px),
                linear-gradient(90deg, rgba(56,189,248,0.03) 1px, transparent 1px);
            background-size: 48px 48px;
            pointer-events: none;
            z-index: 0;
        }

        .bg-orb {
            position: fixed;
            border-radius: 50%;
            filter: blur(120px);
            pointer-events: none;
            z-index: 0;
            animation: orbFloat 12s ease-in-out infinite;
        }

        .bg-orb-1 {
            width: 500px; height: 500px;
            background: rgba(56,189,248,0.06);
            top: -150px; left: -150px;
            animation-delay: 0s;
        }

        .bg-orb-2 {
            width: 400px; height: 400px;
            background: rgba(167,139,250,0.05);
            bottom: -100px; right: -100px;
            animation-delay: -6s;
        }

        @keyframes orbFloat {
            0%, 100% { transform: translate(0, 0) scale(1); }
            33% { transform: translate(30px, -20px) scale(1.05); }
            66% { transform: translate(-20px, 30px) scale(0.97); }
        }

        /* === LAYOUT === */
        .layout {
            position: relative;
            z-index: 1;
            display: flex;
            height: 100vh;
        }

        /* === SIDEBAR === */
        #sidebar {
            width: 260px;
            flex-shrink: 0;
            background: rgba(13,13,18,0.95);
            border-right: 1px solid var(--border);
            display: flex;
            flex-direction: column;
            height: 100vh;
            position: fixed;
            top: 0;
            left: 0;
            z-index: 100;
            backdrop-filter: blur(20px);
            transition: transform 0.35s cubic-bezier(0.4,0,0.2,1);
        }

        .sidebar-header {
            padding: 28px 24px 20px;
            border-bottom: 1px solid var(--border);
        }

        .logo {
            font-size: 1.5rem;
            font-weight: 900;
            letter-spacing: -0.03em;
            line-height: 1;
        }

        .logo span { color: var(--sky); }

        .logo-sub {
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            color: var(--muted);
            letter-spacing: 0.18em;
            text-transform: uppercase;
            margin-top: 6px;
        }

        .status-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(74,222,128,0.1);
            border: 1px solid rgba(74,222,128,0.25);
            color: var(--green);
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            padding: 3px 8px;
            border-radius: 20px;
            margin-top: 10px;
            letter-spacing: 0.1em;
            text-transform: uppercase;
        }

        .status-dot {
            width: 6px;
            height: 6px;
            background: var(--green);
            border-radius: 50%;
            animation: pulse-dot 2s ease-in-out infinite;
        }

        @keyframes pulse-dot {
            0%, 100% { opacity: 1; transform: scale(1); }
            50% { opacity: 0.5; transform: scale(0.8); }
        }

        .sidebar-nav {
            flex: 1;
            overflow-y: auto;
            padding: 20px 16px;
        }

        .nav-label {
            font-family: 'Space Mono', monospace;
            font-size: 0.55rem;
            color: var(--muted2);
            letter-spacing: 0.2em;
            text-transform: uppercase;
            padding: 0 8px;
            margin-bottom: 8px;
        }

        .nav-group { margin-bottom: 28px; }

        .nav-btn {
            display: flex;
            align-items: center;
            gap: 12px;
            width: 100%;
            padding: 10px 12px;
            border-radius: 10px;
            background: transparent;
            border: 1px solid transparent;
            color: var(--muted);
            font-family: 'Syne', sans-serif;
            font-size: 0.875rem;
            font-weight: 600;
            cursor: pointer;
            text-align: left;
            transition: all 0.2s ease;
            margin-bottom: 2px;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
        }

        .nav-btn:hover {
            background: var(--surface);
            color: var(--text);
            border-color: var(--border);
        }

        .nav-btn.active {
            background: var(--sky-dim);
            border-color: rgba(56,189,248,0.3);
            color: var(--sky);
        }

        .nav-icon {
            width: 28px;
            height: 28px;
            display: flex;
            align-items: center;
            justify-content: center;
            border-radius: 7px;
            background: var(--surface);
            font-size: 0.75rem;
            flex-shrink: 0;
            transition: all 0.2s;
        }

        .nav-btn.active .nav-icon { background: var(--sky-dim); }

        .sidebar-footer {
            padding: 20px 24px;
            border-top: 1px solid var(--border);
        }

        .social-links { display: flex; gap: 12px; }

        .social-link {
            width: 34px;
            height: 34px;
            display: flex;
            align-items: center;
            justify-content: center;
            border: 1px solid var(--border);
            border-radius: 8px;
            color: var(--muted);
            text-decoration: none;
            font-size: 0.85rem;
            transition: all 0.2s;
        }

        .social-link:hover {
            border-color: var(--sky);
            color: var(--sky);
            background: var(--sky-dim);
        }

        /* === MOBILE TOP BAR === */
        .mobile-bar {
            display: none;
            position: fixed;
            top: 0; left: 0; right: 0;
            z-index: 200;
            background: #060608;
            border-bottom: 1px solid var(--border);
            padding: 12px 18px;
            align-items: center;
            justify-content: space-between;
        }

        .hamburger {
            background: rgba(56,189,248,0.15);
            border: 1.5px solid rgba(56,189,248,0.5);
            color: var(--sky);
            width: 38px; height: 38px;
            border-radius: 9px;
            cursor: pointer;
            font-size: 1rem;
            display: flex; align-items: center; justify-content: center;
            transition: background 0.2s;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
        }
        .hamburger:active { background: rgba(56,189,248,0.3); }

        /* === HAMBURGER DRAWER === */
        #hamburgerDrawer {
            display: none; /* JS controls visibility */
            position: fixed;
            inset: 0;
            z-index: 400;
            justify-content: flex-end;
        }
        #hamburgerDrawer.open { display: flex; }

        #drawerInner {
            width: 280px;
            max-width: 85vw;
            height: 100%;
            background: #0d0d12;
            border-left: 1px solid var(--border);
            display: flex;
            flex-direction: column;
            transform: translateX(100%);
            transition: transform 0.28s cubic-bezier(0.4,0,0.2,1);
        }
        #hamburgerDrawer.open #drawerInner { transform: translateX(0); }

        /* drawer backdrop */
        #hamburgerDrawer::before {
            content: '';
            flex: 1;
            background: rgba(0,0,0,0.55);
            cursor: pointer;
        }

        .dr-label {
            font-family: 'Space Mono', monospace;
            font-size: 0.55rem;
            color: var(--muted2);
            letter-spacing: 0.2em;
            text-transform: uppercase;
            padding: 0 8px;
            margin-bottom: 6px;
        }

        .dr-btn {
            display: flex;
            align-items: center;
            gap: 12px;
            width: 100%;
            padding: 11px 12px;
            border-radius: 10px;
            background: transparent;
            border: 1px solid transparent;
            color: var(--text);
            font-family: 'Syne', sans-serif;
            font-size: 0.85rem;
            font-weight: 600;
            cursor: pointer;
            text-align: left;
            margin-bottom: 3px;
            transition: background 0.15s, border-color 0.15s;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
            letter-spacing: -0.01em;
        }
        .dr-btn:hover, .dr-btn:active {
            background: rgba(255,255,255,.06);
            border-color: var(--border);
        }
        .dr-btn i { width: 18px; text-align: center; flex-shrink: 0; font-size: 0.95rem; }

        /* === MOBILE BOTTOM TAB BAR === */
        #mobileTabBar {
            display: none; /* shown only on mobile via media query */
            position: fixed;
            bottom: 0; left: 0; right: 0;
            z-index: 300;
            background: #0d0d12;
            border-top: 1px solid var(--border);
            flex-direction: row;
            justify-content: space-around;
            align-items: stretch;
            padding-bottom: env(safe-area-inset-bottom, 0px);
        }

        .mob-tab {
            flex: 1;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 4px;
            padding: 10px 4px;
            background: none;
            border: none;
            color: var(--muted);
            font-family: 'Syne', sans-serif;
            font-size: 0.58rem;
            font-weight: 600;
            letter-spacing: 0.03em;
            cursor: pointer;
            transition: color 0.15s;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
            text-transform: uppercase;
        }

        .mob-tab i {
            font-size: 1.1rem;
            line-height: 1;
        }

        .mob-tab.active {
            color: var(--sky);
        }

        .mob-tab:active {
            opacity: 0.7;
        }
        
        .test-panel-header input[type="number"] {
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 9px 14px;
            color: var(--text);
            font-family: 'Space Mono', monospace;
            font-size: 0.78rem;
            outline: none;
            transition: border-color 0.2s;
        }

        .test-panel-header input[type="number"]:focus {
            border-color: var(--sky);
        }

        .test-panel-header input[type="number"]::placeholder {
            color: var(--muted2);
        }

        /* === MAIN CONTENT === */
        main {
            margin-left: 260px;
            flex: 1;
            overflow-y: auto;
            height: 100vh;
        }

        /* === PAGE HEADER === */
        .page-header {
            padding: 0 40px;
            border-bottom: 1px solid var(--border);
            background: rgba(13,13,18,0.6);
            backdrop-filter: blur(16px);
            position: sticky;
            top: 0;
            z-index: 50;
            height: 60px;
            display: flex;
            align-items: center;
            justify-content: space-between;
        }

        .breadcrumb {
            display: flex;
            align-items: center;
            gap: 8px;
            font-family: 'Space Mono', monospace;
            font-size: 0.7rem;
            color: var(--muted);
        }

        .breadcrumb-sep { color: var(--muted2); }
        .breadcrumb-current { color: var(--sky); }

        .header-right {
            display: flex;
            align-items: center;
            gap: 10px;
        }

        .version-tag {
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            background: var(--surface);
            border: 1px solid var(--border);
            padding: 4px 10px;
            border-radius: 20px;
            color: var(--muted);
            letter-spacing: 0.1em;
        }

        /* === CONTENT AREA === */
        .content-wrap {
            max-width: 860px;
            margin: 0 auto;
            padding: 40px 40px 80px;
        }

        /* === CATEGORY VIEWS === */
        .category-view {
            display: none;
            animation: fadeSlide 0.4s cubic-bezier(0.4,0,0.2,1) forwards;
        }

        .category-view.active { display: block; }

        @keyframes fadeSlide {
            from { opacity: 0; transform: translateY(16px); }
            to   { opacity: 1; transform: translateY(0); }
        }

        /* === SECTION HEADER === */
        .section-header {
            margin-bottom: 36px;
            padding-bottom: 28px;
            border-bottom: 1px solid var(--border);
        }

        .section-eyebrow {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            letter-spacing: 0.2em;
            text-transform: uppercase;
            color: var(--muted);
            margin-bottom: 14px;
        }

        .section-eyebrow::before {
            content: '';
            width: 20px;
            height: 1px;
            background: var(--sky);
        }

        .section-title {
            font-size: 2.2rem;
            font-weight: 700;
            letter-spacing: -0.02em;
            line-height: 1.1;
            margin-bottom: 12px;
            word-break: break-word;
        }

        .section-desc {
            color: var(--muted);
            font-size: 0.9rem;
            line-height: 1.7;
            max-width: 600px;
        }

        /* === METHOD BADGE === */
        .method {
            font-family: 'Space Mono', monospace;
            font-size: 0.65rem;
            font-weight: 700;
            padding: 3px 10px;
            border-radius: 5px;
            text-transform: uppercase;
            letter-spacing: 0.1em;
        }

        .method-get { background: rgba(56,189,248,0.15); color: var(--sky); border: 1px solid rgba(56,189,248,0.3); }
        .method-post { background: rgba(167,139,250,0.15); color: var(--purple); border: 1px solid rgba(167,139,250,0.3); }

        /* === DASHBOARD === */
        .dashboard-intro {
            display: grid;
            grid-template-columns: 1fr 1fr 1fr;
            gap: 16px;
            margin-bottom: 36px;
        }

        .stat-card {
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 14px;
            padding: 20px;
            transition: all 0.25s;
        }

        .stat-card:hover { border-color: var(--border-hover); transform: translateY(-2px); }

        .stat-value {
            font-size: 1.8rem;
            font-weight: 900;
            letter-spacing: -0.04em;
            line-height: 1;
            margin-bottom: 4px;
        }

        .stat-label {
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            color: var(--muted);
            letter-spacing: 0.12em;
            text-transform: uppercase;
        }

        .dashboard-desc {
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 16px;
            padding: 32px;
            margin-bottom: 36px;
            position: relative;
            overflow: hidden;
        }

        .dashboard-desc::before {
            content: '';
            position: absolute;
            top: 0; left: 0; right: 0;
            height: 1px;
            background: linear-gradient(90deg, transparent, var(--sky), transparent);
        }

        .dashboard-desc h3 {
            font-size: 1.1rem;
            font-weight: 700;
            margin-bottom: 14px;
            letter-spacing: -0.02em;
        }

        .dashboard-desc p {
            color: var(--muted);
            font-size: 0.88rem;
            line-height: 1.8;
            margin-bottom: 14px;
        }

        .dashboard-desc p:last-child { margin-bottom: 0; }

        .highlight { color: var(--sky); font-weight: 700; }
        .highlight-green { color: var(--green); font-weight: 700; }
        .highlight-purple { color: var(--purple); font-weight: 700; }
        .highlight-orange { color: var(--orange); font-weight: 700; }

        .flow-steps {
            display: flex;
            align-items: center;
            gap: 0;
            margin: 24px 0;
            flex-wrap: wrap;
            gap: 8px;
        }

        .flow-step {
            display: flex;
            align-items: center;
            gap: 10px;
            background: var(--bg2);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 10px 16px;
            font-size: 0.8rem;
            font-weight: 700;
        }

        .flow-num {
            width: 22px;
            height: 22px;
            background: var(--sky-dim);
            border: 1px solid rgba(56,189,248,0.4);
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            color: var(--sky);
        }

        .flow-arrow {
            color: var(--muted2);
            font-size: 0.8rem;
        }

        /* === ENDPOINT CARDS === */
        .endpoint-grid { display: flex; flex-direction: column; gap: 20px; }

        .endpoint-card {
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 16px;
            padding: 24px;
            transition: all 0.25s cubic-bezier(0.4,0,0.2,1);
            position: relative;
            overflow: hidden;
        }

        .endpoint-card::after {
            content: '';
            position: absolute;
            inset: 0;
            border-radius: 16px;
            opacity: 0;
            background: radial-gradient(circle at var(--mx,50%) var(--my,50%), rgba(56,189,248,0.04), transparent 60%);
            transition: opacity 0.3s;
            pointer-events: none;
        }

        .endpoint-card:hover {
            border-color: var(--border-hover);
            transform: translateY(-2px);
            box-shadow: 0 8px 32px rgba(0,0,0,0.4);
        }

        .endpoint-card:hover::after { opacity: 1; }

        .card-top {
            display: flex;
            align-items: center;
            gap: 12px;
            margin-bottom: 10px;
        }

        .card-title {
            font-size: 1rem;
            font-weight: 800;
            letter-spacing: -0.01em;
        }

        .card-desc {
            color: var(--muted);
            font-size: 0.83rem;
            line-height: 1.6;
            margin-bottom: 16px;
        }

        .code-row {
            background: var(--bg2);
            border: 1px solid var(--border);
            border-radius: 10px;
            padding: 12px 16px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
        }

        .code-row code {
            font-family: 'Space Mono', monospace;
            font-size: 0.72rem;
            color: var(--sky);
            word-break: break-all;
        }

        .copy-btn {
            background: transparent;
            border: none;
            color: var(--muted);
            cursor: pointer;
            padding: 4px 6px;
            border-radius: 6px;
            transition: all 0.2s;
            flex-shrink: 0;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
        }

        .copy-btn:hover { color: var(--text); background: var(--surface); }

        .card-note {
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            color: var(--muted2);
            margin-top: 10px;
            letter-spacing: 0.05em;
        }

        .card-note span { color: var(--sky); }

        /* === TEST PANEL === */
        .test-panel {
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 16px;
            overflow: hidden;
        }

        .test-panel-header {
            background: var(--bg2);
            border-bottom: 1px solid var(--border);
            padding: 16px 20px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 12px;
        }

        .panel-title {
            font-family: 'Space Mono', monospace;
            font-size: 0.65rem;
            color: var(--muted);
            letter-spacing: 0.15em;
            text-transform: uppercase;
        }

        .test-input {
            flex: 1;
            background: var(--surface);
            border: 1px solid var(--border);
            border-radius: 8px;
            padding: 9px 14px;
            color: var(--text);
            font-family: 'Space Mono', monospace;
            font-size: 0.78rem;
            outline: none;
            transition: border-color 0.2s;
            min-width: 0;
        }

        .test-input:focus { border-color: var(--sky); }
        .test-input::placeholder { color: var(--muted2); }

        .run-btn {
            padding: 9px 22px;
            border-radius: 8px;
            border: none;
            font-family: 'Syne', sans-serif;
            font-weight: 700;
            font-size: 0.8rem;
            cursor: pointer;
            transition: all 0.2s;
            flex-shrink: 0;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
        }

        .run-sky { background: var(--sky); color: #040608; }
        .run-sky:hover { background: #7dd3fc; }
        .run-green { background: var(--green); color: #040608; }
        .run-green:hover { background: #86efac; }

        .test-output {
            padding: 20px;
            max-height: 340px;
            overflow-y: auto;
            position: relative;
        }

        .test-output pre {
            font-family: 'Space Mono', monospace;
            font-size: 0.72rem;
            line-height: 1.7;
            color: var(--muted);
            white-space: pre-wrap;
            word-break: break-all;
        }

        /* === COPY JSON BUTTON === */
        .copy-json-btn {
            position: absolute;
            top: 10px;
            right: 10px;
            background: var(--surface);
            border: 1px solid var(--border);
            color: var(--muted);
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            padding: 5px 10px;
            border-radius: 6px;
            cursor: pointer;
            transition: all 0.2s;
            letter-spacing: 0.08em;
            z-index: 10;
            -webkit-tap-highlight-color: transparent;
            touch-action: manipulation;
        }

        .copy-json-btn:hover { color: var(--sky); border-color: var(--sky); background: var(--sky-dim); }

        /* === CURL BLOCK === */
        .curl-block {
            margin-bottom: 28px;
        }

        .curl-label {
            font-family: 'Space Mono', monospace;
            font-size: 0.6rem;
            color: var(--muted2);
            text-transform: uppercase;
            letter-spacing: 0.2em;
            margin-bottom: 10px;
        }

        .curl-code {
            background: var(--bg2);
            border: 1px solid var(--border);
            border-radius: 12px;
            padding: 16px 20px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
        }

        .curl-code code {
            font-family: 'Space Mono', monospace;
            font-size: 0.75rem;
            color: var(--sky);
        }

        /* === INFO BOX === */
        .info-box {
            display: flex;
            align-items: flex-start;
            gap: 12px;
            background: rgba(56,189,248,0.06);
            border: 1px solid rgba(56,189,248,0.2);
            border-radius: 12px;
            padding: 16px 18px;
            margin-top: 28px;
        }

        .info-box i { color: var(--sky); margin-top: 2px; flex-shrink: 0; }

        .info-box p {
            font-size: 0.82rem;
            color: var(--muted);
            line-height: 1.6;
        }

        /* === SCROLLBAR === */
        ::-webkit-scrollbar { width: 5px; height: 5px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 4px; }
        ::-webkit-scrollbar-thumb:hover { background: var(--muted2); }

        /* === RESPONSIVE === */
        @media (max-width: 768px) {
            html, body { max-width: 100vw; overflow-x: hidden; }
            #sidebar { display: none; }
            .mobile-bar { display: flex; }
            #mobileTabBar { display: flex; }
            main { margin-left: 0; padding-top: 60px; padding-bottom: 70px; }
            .content-wrap { padding: 20px 16px 20px; }
            .page-header { display: none; }
            .dashboard-intro { grid-template-columns: 1fr 1fr 1fr; }
            .stat-card { padding: 14px 10px; }
            .stat-value { font-size: 1.4rem; }
            .stat-label { font-size: 0.52rem; }
            .section-title { font-size: 1.65rem; letter-spacing: -0.015em; line-height: 1.15; }
            .dashboard-desc h3 { font-size: 1rem; }
            .logo { font-size: 1.25rem; letter-spacing: -0.02em; }
            .card-title { font-size: 0.95rem; }
            .section-desc { font-size: 0.84rem; }
            .flow-steps { gap: 6px; }
            .endpoint-card { padding: 18px 16px; }
            .code-row { flex-wrap: wrap; gap: 8px; }
            .code-row code { font-size: 0.65rem; word-break: break-all; flex: 1; min-width: 0; }
            .curl-code { flex-wrap: wrap; }
            .curl-code code { font-size: 0.68rem; word-break: break-all; }
        }

        /* === STAGGER ANIMATIONS === */
        .stagger-child {
            opacity: 0;
            transform: translateY(20px);
            animation: staggerIn 0.5s cubic-bezier(0.4,0,0.2,1) forwards;
        }

        @keyframes staggerIn {
            to { opacity: 1; transform: translateY(0); }
        }

        /* Shine animation on logo */
        @keyframes shimmer {
            0% { background-position: -200% center; }
            100% { background-position: 200% center; }
        }

        .logo-shine {
            background: linear-gradient(90deg, var(--text) 30%, var(--sky) 50%, var(--text) 70%);
            background-size: 200% auto;
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            background-clip: text;
            animation: shimmer 4s linear infinite;
        }
    </style>
</head>
<body>

<!-- Background -->
<div class="bg-grid"></div>
<div class="bg-orb bg-orb-1"></div>
<div class="bg-orb bg-orb-2"></div>

<!-- MOBILE TOP BAR -->
<div class="mobile-bar" id="mobileTopBar">
    <div class="logo" style="font-size:1.05rem;letter-spacing:-0.02em;">EMMYHENZ<span style="color:var(--sky)">API</span></div>
    <button class="hamburger" onclick="openDrawer()"><i class="fas fa-bars"></i></button>
</div>

<!-- HAMBURGER DRAWER (slides in from right) -->
<div id="hamburgerDrawer">
    <div id="drawerInner">
        <!-- Header -->
        <div style="display:flex;align-items:center;justify-content:space-between;padding:20px 20px 16px;border-bottom:1px solid var(--border);">
            <div>
                <div class="logo" style="font-size:1.1rem;">EMMYHENZ<span style="color:var(--sky)">API</span></div>
                <div class="logo-sub">API v2.0</div>
            </div>
            <button onclick="closeDrawer()" style="background:rgba(255,255,255,.06);border:1px solid var(--border);color:var(--muted);width:32px;height:32px;border-radius:8px;cursor:pointer;font-size:.9rem;display:flex;align-items:center;justify-content:center;"><i class="fas fa-times"></i></button>
        </div>

        <div style="overflow-y:auto;flex:1;padding:16px 12px;">

            <!-- Navigate -->
            <div class="dr-label">Navigate</div>
            <button class="dr-btn" onclick="drawerGo('dashboard')"><i class="fas fa-chart-line" style="color:var(--sky)"></i> Dashboard</button>
            <button class="dr-btn" onclick="drawerGo('trending')"><i class="fas fa-fire" style="color:var(--orange)"></i> Trending Media</button>
            <button class="dr-btn" onclick="drawerGo('search')"><i class="fas fa-search" style="color:var(--sky)"></i> Search Library</button>
            <button class="dr-btn" onclick="drawerGo('info')"><i class="fas fa-info-circle" style="color:var(--purple)"></i> Media Details</button>
            <button class="dr-btn" onclick="drawerGo('sources')"><i class="fas fa-play-circle" style="color:var(--green)"></i> Stream &amp; Download</button>

            <!-- About -->
            <div class="dr-label" style="margin-top:18px;">About</div>
            <button class="dr-btn" onclick="window.open('https://cinexora.emmyhenztech.site','_blank');closeDrawer()">
                <i class="fas fa-film" style="color:var(--sky)"></i>
                <div style="display:flex;flex-direction:column;align-items:flex-start;gap:1px;">
                    <span>CineXora</span>
                    <span style="font-size:.6rem;color:var(--muted);font-weight:500;">AI-powered streaming app</span>
                </div>
            </button>
            <button class="dr-btn" onclick="closeDrawer()">
                <i class="fas fa-user-circle" style="color:var(--purple)"></i>
                <div style="display:flex;flex-direction:column;align-items:flex-start;gap:1px;">
                    <span>Created by EmmyHenz</span>
                    <span style="font-size:.6rem;color:var(--muted);font-weight:500;">Developer &amp; Founder</span>
                </div>
            </button>

            <!-- Other Projects -->
            <div class="dr-label" style="margin-top:18px;">Other Projects</div>
            <button class="dr-btn" onclick="window.open('https://emmyhenztech.site','_blank');closeDrawer()">
                <i class="fas fa-globe" style="color:var(--green)"></i>
                <div style="display:flex;flex-direction:column;align-items:flex-start;gap:1px;">
                    <span>EmmyHenz Tech</span>
                    <span style="font-size:.6rem;color:var(--muted);font-weight:500;">emmyhenztech.site</span>
                </div>
            </button>

            <!-- Community -->
            <div class="dr-label" style="margin-top:18px;">Community</div>
            <button class="dr-btn" onclick="window.open('https://whatsapp.com/channel/0029Vb9AcCa0rGiD0eJYsQ1n','_blank');closeDrawer()" style="background:rgba(37,211,102,.08);border-color:rgba(37,211,102,.2);">
                <i class="fab fa-whatsapp" style="color:#25D366;font-size:1.1rem;"></i>
                <div style="display:flex;flex-direction:column;align-items:flex-start;gap:1px;">
                    <span>Join Our Channel</span>
                    <span style="font-size:.6rem;color:var(--muted);font-weight:500;">WhatsApp updates &amp; news</span>
                </div>
            </button>

        </div>

        <!-- Footer social -->
        <div style="padding:14px 20px;border-top:1px solid var(--border);display:flex;gap:10px;">
            <a href="https://t.me/emmyhenztech" target="_blank" class="social-link" title="Telegram"><i class="fab fa-telegram"></i></a>
            <a href="https://github.com/emmyhenz" target="_blank" class="social-link" title="GitHub"><i class="fab fa-github"></i></a>
            <a href="https://youtube.com/@EMMYHENZTECH" target="_blank" class="social-link" title="YouTube"><i class="fab fa-youtube"></i></a>
            <a href="https://tiktok.com/@emmyhenz" target="_blank" class="social-link" title="TikTok"><i class="fab fa-tiktok"></i></a>
        </div>
    </div>
</div>

<!-- MOBILE BOTTOM TAB BAR -->
<nav id="mobileTabBar">
    <button class="mob-tab active" id="mtab-dashboard" onclick="mobileSwitchTab('dashboard')">
        <i class="fas fa-chart-line"></i>
        <span>Dashboard</span>
    </button>
    <button class="mob-tab" id="mtab-trending" onclick="mobileSwitchTab('trending')">
        <i class="fas fa-fire"></i>
        <span>Trending</span>
    </button>
    <button class="mob-tab" id="mtab-search" onclick="mobileSwitchTab('search')">
        <i class="fas fa-search"></i>
        <span>Search</span>
    </button>
    <button class="mob-tab" id="mtab-info" onclick="mobileSwitchTab('info')">
        <i class="fas fa-info-circle"></i>
        <span>Details</span>
    </button>
    <button class="mob-tab" id="mtab-sources" onclick="mobileSwitchTab('sources')">
        <i class="fas fa-play-circle"></i>
        <span>Sources</span>
    </button>
</nav>

<div class="layout">

    <!-- Sidebar -->
    <aside id="sidebar">
        <div class="sidebar-header">
            <div class="logo"><span class="logo-shine">EMMYHENZ</span><span style="color:var(--sky)">API</span></div>
            <div class="logo-sub">API v2.0</div>
            <div class="status-badge"><span class="status-dot"></span> API Online</div>
        </div>

        <nav class="sidebar-nav">
            <div class="nav-group">
                <div class="nav-label">Navigation</div>
                <button data-cat="dashboard" id="nav-dashboard" class="nav-btn active">
                    <span class="nav-icon"><i class="fas fa-chart-line" style="color:var(--sky)"></i></span>
                    Dashboard
                </button>
            </div>

            <div class="nav-group">
                <div class="nav-label">Endpoints</div>
                <button data-cat="trending" id="nav-trending" class="nav-btn">
                    <span class="nav-icon"><i class="fas fa-fire" style="color:var(--orange)"></i></span>
                    Trending Media
                </button>
                <button data-cat="search" id="nav-search" class="nav-btn">
                    <span class="nav-icon"><i class="fas fa-search" style="color:var(--sky)"></i></span>
                    Search Library
                </button>
                <button data-cat="info" id="nav-info" class="nav-btn">
                    <span class="nav-icon"><i class="fas fa-info-circle" style="color:var(--purple)"></i></span>
                    Media Details
                </button>
                <button data-cat="sources" id="nav-sources" class="nav-btn">
                    <span class="nav-icon"><i class="fas fa-play-circle" style="color:var(--green)"></i></span>
                    Stream & Download
                </button>
            </div>
        </nav>

        <div class="sidebar-footer">
            <div class="nav-label" style="margin-bottom:10px">Connect</div>
            <div class="social-links">
                <a href="https://t.me/emmyhenztech" class="social-link" title="Telegram"><i class="fab fa-telegram"></i></a>
                <a href="https://github.com/emmyhenz" class="social-link" title="GitHub"><i class="fab fa-github"></i></a>
                <a href="https://youtube.com/@EMMYHENZTECH" class="social-link" title="YouTube"><i class="fab fa-youtube"></i></a>
                <a href="https://tiktok.com/@emmyhenz" class="social-link" title="TikTok"><i class="fab fa-tiktok"></i></a>
            </div>
        </div>
    </aside>

    <!-- Main -->
    <main>
        <!-- Page Header -->
        <div class="page-header" id="pageHeader">
            <div class="breadcrumb">
                <span>emmyhenz api</span>
                <span class="breadcrumb-sep">›</span>
                <span class="breadcrumb-current" id="breadcrumb-text">dashboard</span>
            </div>
            <div class="header-right">
                <span class="version-tag">v2.0.0</span>
                <span class="version-tag" style="color:var(--green);border-color:rgba(74,222,128,0.3)">● Live</span>
            </div>
        </div>

        <div class="content-wrap">

            <!-- ========== DASHBOARD ========== -->
            <div id="category-dashboard" class="category-view active">

                <div class="section-header">
                    <div class="section-eyebrow">API Portal</div>
                    <h1 class="section-title">API</h1>
                    <p class="section-desc">A fast, unified media API giving you programmatic access to movie and TV metadata, artwork, and playback sources through one clean REST interface — powering apps like CineXora.</p>
                </div>

                <!-- Stats -->
                <div class="dashboard-intro">
                    <div class="stat-card stagger-child" style="animation-delay:0.05s">
                        <div class="stat-value" style="color:var(--sky)">4</div>
                        <div class="stat-label">API Endpoints</div>
                    </div>
                    <div class="stat-card stagger-child" style="animation-delay:0.1s">
                        <div class="stat-value" style="color:var(--green)">7+</div>
                        <div class="stat-label">Mirror Hosts</div>
                    </div>
                    <div class="stat-card stagger-child" style="animation-delay:0.15s">
                        <div class="stat-value" style="color:var(--orange)">4K</div>
                        <div class="stat-label">Max Quality</div>
                    </div>
                </div>

                <!-- Description -->
                <div class="dashboard-desc stagger-child" style="animation-delay:0.2s">
                    <h3>⚡ What is this API?</h3>
                    <p>
                        This API is a <span class="highlight">clean aggregation layer</span> that sits in front of upstream media catalog services and exposes a single, consistent REST interface. It handles the fiddly parts for you — session setup, cookie handling, and request formatting — so you get tidy, structured results without wiring up each upstream service yourself.
                    </p>
                    <p>
                        The server handles all the heavy lifting: <span class="highlight-green">session initialisation</span>, cookie management via <span class="mono" style="font-size:0.78rem;color:var(--muted)">tough-cookie</span>, retries, and request headers are all managed automatically on every call. What you get back is clean, structured <span class="highlight">JSON</span> — ready to drop into any frontend, mobile app, or automation pipeline.
                    </p>

                    <div class="flow-steps">
                        <div class="flow-step"><span class="flow-num">1</span> Search for title</div>
                        <span class="flow-arrow">→</span>
                        <div class="flow-step"><span class="flow-num">2</span> Get Movie ID</div>
                        <span class="flow-arrow">→</span>
                        <div class="flow-step"><span class="flow-num">3</span> Fetch metadata</div>
                        <span class="flow-arrow">→</span>
                        <div class="flow-step"><span class="flow-num">4</span> Extract stream URLs</div>
                    </div>

                    <p>
                        Stream links are returned as both <span class="highlight-green">direct CDN URLs</span> and <span class="highlight-purple">proxy URLs</span> (via <code style="font-family:'Space Mono',monospace;font-size:0.75rem;color:var(--muted)">/api/stream/</code> and <code style="font-family:'Space Mono',monospace;font-size:0.75rem;color:var(--muted)">/api/download/</code>) — giving you flexibility to stream in-browser or serve downloads without CORS issues. The proxy also supports <span class="highlight-orange">byte-range requests</span>, meaning video players can seek, scrub, and resume without re-downloading the whole file.
                    </p>
                    <p>
                        Configured with <span class="highlight">7 mirror hosts</span> and selectable via environment variables, this API degrades gracefully across regions. Whether you're building a personal media app, a bot, or just exploring the data — all you need is an HTTP client.
                    </p>
                </div>

                <!-- Endpoint Quick-ref cards -->
                <div class="nav-label" style="margin-bottom:16px">All Endpoints</div>
                <div class="endpoint-grid">

                    <div class="endpoint-card stagger-child" style="animation-delay:0.25s">
                        <div class="card-top">
                            <span class="method method-get">GET</span>
                            <span class="card-title">Trending Media</span>
                        </div>
                        <p class="card-desc">Returns a paginated list of currently trending movies and TV shows across the platform — no parameters required.</p>
                        <div class="code-row">
                            <code><span class="domain-inject"></span>/api/trending</code>
                            <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                        </div>
                    </div>

                    <div class="endpoint-card stagger-child" style="animation-delay:0.3s">
                        <div class="card-top">
                            <span class="method method-get">GET</span>
                            <span class="card-title">Search Library</span>
                        </div>
                        <p class="card-desc">Full-text search across movies and TV series. Returns matched items with their <code style="font-family:'Space Mono',monospace;font-size:0.75rem;color:var(--sky)">movieId</code> — the key used by all other endpoints.</p>
                        <div class="code-row">
                            <code><span class="domain-inject"></span>/api/search/<span style="color:var(--purple)">{query}</span></code>
                            <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                        </div>
                        <div class="card-note">Optional: <span>?type=1</span> (movies) · <span>?type=2</span> (series) · <span>?page=1&perPage=24</span></div>
                    </div>

                    <div class="endpoint-card stagger-child" style="animation-delay:0.35s">
                        <div class="card-top">
                            <span class="method method-get">GET</span>
                            <span class="card-title">Media Details</span>
                        </div>
                        <p class="card-desc">Full metadata for a specific title — synopsis, release year, cast, genres, ratings, and high-resolution posters.</p>
                        <div class="code-row">
                            <code><span class="domain-inject"></span>/api/info/<span style="color:var(--purple)">{movieId}</span></code>
                            <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                        </div>
                    </div>

                    <div class="endpoint-card stagger-child" style="animation-delay:0.4s">
                        <div class="card-top">
                            <span class="method method-get">GET</span>
                            <span class="card-title">Stream & Download</span>
                        </div>
                        <p class="card-desc">Extracts direct CDN video links and wraps them in proxy URLs for seamless browser streaming and file downloads. Supports byte-range for seeking.</p>
                        <div class="code-row">
                            <code><span class="domain-inject"></span>/api/sources/<span style="color:var(--purple)">{movieId}</span></code>
                            <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                        </div>
                        <div class="card-note">For TV: add <span>?season=1&episode=1</span></div>
                    </div>

                </div>

                <div class="info-box stagger-child" style="animation-delay:0.45s;margin-top:32px">
                    <i class="fas fa-lightbulb"></i>
                    <p>Use the sidebar to navigate to any endpoint and test it live with a built-in JSON explorer. Start with <strong style="color:var(--text)">Search Library</strong> to find a Movie ID, then pass it to <strong style="color:var(--text)">Stream & Download</strong>.</p>
                </div>
            </div>

            <!-- ========== TRENDING ========== -->
            <div id="category-trending" class="category-view">
                <div class="section-header">
                    <div class="section-eyebrow">Endpoint</div>
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
                        <span class="method method-get">GET</span>
                        <h2 class="section-title" style="margin-bottom:0">Trending Media</h2>
                    </div>
                    <p class="section-desc">Retrieve a paginated list of the most popular movies and TV series right now. No authentication or parameters required — just hit the endpoint and get results.</p>
                </div>

                <div class="curl-block">
                    <div class="curl-label">cURL Example</div>
                    <div class="curl-code">
                        <code>curl -X GET "<span class="domain-inject"></span>/api/trending"</code>
                        <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                    </div>
                </div>

                <div class="test-panel">
                    <div class="test-panel-header">
                        <span class="panel-title">Live Test</span>
                        <button class="run-btn run-sky" onclick="testTrending()">Fetch Trending</button>
                    </div>
                    <div class="test-output">
                        <button class="copy-json-btn" onclick="copyJSON('trending-output')">⎘ COPY JSON</button>
                        <pre id="trending-output" style="color:var(--muted2)">Hit 'Fetch Trending' to see the live JSON response...</pre>
                    </div>
                </div>
            </div>

            <!-- ========== SEARCH ========== -->
            <div id="category-search" class="category-view">
                <div class="section-header">
                    <div class="section-eyebrow">Endpoint</div>
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
                        <span class="method method-get">GET</span>
                        <h2 class="section-title" style="margin-bottom:0">Search Library</h2>
                    </div>
                    <p class="section-desc">Search the entire media catalogue by title keyword. Returns a ranked list of matching movies and TV series, each including their <code style="font-family:'Space Mono';font-size:0.8rem;color:var(--sky)">movieId</code> needed for the info and sources endpoints.</p>
                </div>

                <div class="curl-block">
                    <div class="curl-label">cURL Example</div>
                    <div class="curl-code">
                        <code>curl -X GET "<span class="domain-inject"></span>/api/search/<span style="color:var(--purple)">{query}</span>"</code>
                        <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                    </div>
                </div>

                <div class="test-panel">
                    <div class="test-panel-header">
                        <span class="panel-title">Live Test</span>
                        <input type="text" id="search-input" class="test-input" placeholder="Enter title (e.g. Venom, Inception...)">
                        <button class="run-btn run-sky" onclick="testSearch()">Search</button>
                    </div>
                    <div class="test-output">
                        <button class="copy-json-btn" onclick="copyJSON('search-output')">⎘ COPY JSON</button>
                        <pre id="search-output" style="color:var(--muted2)">Results will appear here...</pre>
                    </div>
                </div>
            </div>

            <!-- ========== INFO ========== -->
            <div id="category-info" class="category-view">
                <div class="section-header">
                    <div class="section-eyebrow">Endpoint</div>
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
                        <span class="method method-get">GET</span>
                        <h2 class="section-title" style="margin-bottom:0">Media Details</h2>
                    </div>
                    <p class="section-desc">Get comprehensive metadata for a specific title — including plot synopsis, release date, cast members, genres, ratings, episode lists (for series), and full-resolution cover art.</p>
                </div>

                <div class="curl-block">
                    <div class="curl-label">cURL Example</div>
                    <div class="curl-code">
                        <code>curl -X GET "<span class="domain-inject"></span>/api/info/<span style="color:var(--purple)">{movieId}</span>"</code>
                        <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                    </div>
                </div>

                <div class="test-panel">
                    <div class="test-panel-header">
                        <span class="panel-title">Live Test</span>
                        <input type="text" id="info-input" class="test-input mono" placeholder="Enter Movie ID (e.g. 12345)">
                        <button class="run-btn run-sky" onclick="testInfo()">Get Details</button>
                    </div>
                    <div class="test-output">
                        <button class="copy-json-btn" onclick="copyJSON('info-output')">⎘ COPY JSON</button>
                        <pre id="info-output" style="color:var(--muted2)">Movie details will appear here...</pre>
                    </div>
                </div>
            </div>

            <!-- ========== SOURCES ========== -->
            <div id="category-sources" class="category-view">
                <div class="section-header">
                    <div class="section-eyebrow">Endpoint</div>
                    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">
                        <span class="method method-get">GET</span>
                        <h2 class="section-title" style="margin-bottom:0">Stream & Download</h2>
                    </div>
                    <p class="section-desc">Extract direct video links for a movie or TV episode. Returns both raw CDN URLs and proxied versions via <code style="font-family:'Space Mono';font-size:0.8rem;color:var(--sky)">/api/stream/</code> (browser streaming, supports seek) and <code style="font-family:'Space Mono';font-size:0.8rem;color:var(--sky)">/api/download/</code> (file download).</p>
                </div>

                <div class="curl-block">
                    <div class="curl-label">cURL Example</div>
                    <div class="curl-code">
                        <code>curl -X GET "<span class="domain-inject"></span>/api/sources/<span style="color:var(--purple)">{movieId}</span>"</code>
                        <button class="copy-btn" onclick="copyText(this)"><i class="fas fa-copy"></i></button>
                    </div>
                </div>

                <div class="info-box" style="margin-bottom:24px">
                    <i class="fas fa-info-circle"></i>
                    <p>For TV series, append <code style="font-family:'Space Mono',monospace;font-size:0.75rem;color:var(--sky)">?season=1&episode=1</code> to target a specific episode. Season and episode default to <code style="font-family:'Space Mono',monospace;font-size:0.75rem;color:var(--muted)">0</code> (treated as movie/first ep) if omitted.</p>
                </div>

                <div class="test-panel">
                    <div class="test-panel-header" style="flex-wrap: wrap;">
                        <span class="panel-title">Live Test</span>
                        <div style="display: flex; gap: 10px; flex-wrap: wrap; width: 100%;">
                            <input type="text" id="sources-input" class="test-input mono" placeholder="Enter Movie ID (required)" style="flex: 2; min-width: 200px;">
                            <input type="number" id="season-input" class="test-input" placeholder="Season (optional)" min="1" style="flex: 1; min-width: 100px;">
                            <input type="number" id="episode-input" class="test-input" placeholder="Episode (optional)" min="1" style="flex: 1; min-width: 100px;">
                            <button class="run-btn run-green" onclick="testSources()" style="flex-shrink: 0;">Extract Sources</button>
                        </div>
                    </div>
                    <div class="test-output">
                        <button class="copy-json-btn" onclick="copyJSON('sources-output')">⎘ COPY JSON</button>
                        <pre id="sources-output" style="color:var(--muted2)">Video sources will appear here...</pre>
                    </div>
                </div>
            </div>

        </div><!-- /content-wrap -->
    </main>
</div>

<script>
    // === Domain injection ===
    document.querySelectorAll('.domain-inject').forEach(el => {
        el.textContent = window.location.origin;
    });

    // === Sidebar ===
    function toggleSidebar() {
        document.getElementById('sidebar').classList.toggle('open');
        document.getElementById('overlay').classList.toggle('show');
    }

    function closeSidebar() {
        document.getElementById('sidebar').classList.remove('open');
        document.getElementById('overlay').classList.remove('show');
    }

    // === Category switching ===
    const categoryNames = {
        dashboard: 'dashboard',
        trending: 'trending · get /api/trending',
        search: 'search · get /api/search/{query}',
        info: 'details · get /api/info/{id}',
        sources: 'sources · get /api/sources/{id}',
    };

    function switchCategory(id) {
        // Nav buttons (desktop sidebar)
        document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
        const navBtn = document.getElementById('nav-' + id);
        if (navBtn) navBtn.classList.add('active');

        // Mobile bottom tabs
        document.querySelectorAll('.mob-tab').forEach(t => t.classList.remove('active'));
        const mobTab = document.getElementById('mtab-' + id);
        if (mobTab) mobTab.classList.add('active');

        // Views
        document.querySelectorAll('.category-view').forEach(v => v.classList.remove('active'));
        const view = document.getElementById('category-' + id);
        if (view) {
            view.classList.add('active');
            // Trigger re-animation
            view.style.animation = 'none';
            void view.offsetHeight;
            view.style.animation = '';
        }

        // Breadcrumb
        const bc = document.getElementById('breadcrumb-text');
        if (bc) bc.textContent = categoryNames[id] || id;
    }

    // === Mobile bottom tab switching — dead simple, no overlay, no slide ===
    function mobileSwitchTab(id) {
        // Update tab active state
        document.querySelectorAll('.mob-tab').forEach(function(t) {
            t.classList.remove('active');
        });
        var activeTab = document.getElementById('mtab-' + id);
        if (activeTab) activeTab.classList.add('active');

        // Switch the content view (reuse existing switchCategory logic)
        switchCategory(id);
    }

    // === Hamburger Drawer (right slide-in) ===
    function openDrawer() {
        var d = document.getElementById('hamburgerDrawer');
        d.style.display = 'flex';
        requestAnimationFrame(function() { d.classList.add('open'); });
        document.body.style.overflow = 'hidden';
    }
    function closeDrawer() {
        var d = document.getElementById('hamburgerDrawer');
        d.classList.remove('open');
        document.body.style.overflow = '';
        setTimeout(function() { d.style.display = 'none'; }, 300);
    }
    // Tap backdrop (the ::before pseudo isn't easily clickable, so listen on drawer itself)
    document.getElementById('hamburgerDrawer').addEventListener('click', function(e) {
        if (e.target === this) closeDrawer();
    });

    // drawerGo: switch category AND close drawer
    function drawerGo(id) {
        closeDrawer();
        mobileSwitchTab(id);
    }

    // Keep these as no-ops for any legacy calls
    function toggleSidebar() {}
    function closeSidebar() {}

    // === Desktop sidebar nav: wire each .nav-btn to its data-cat view ===
    document.querySelectorAll('.nav-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
            switchCategory(btn.dataset.cat);
        });
    });

    // === Fetch helper ===
    // The tester calls the API same-origin, so the browser sends this page's own
    // Origin/Referer automatically — the access gate allows that. No token needed.
    async function fetchAPI(endpoint, outputId) {
        const el = document.getElementById(outputId);
        el.style.color = 'var(--sky)';
        el.textContent = '⟳  Fetching data...';

        try {
            const res = await fetch(endpoint);
            const data = await res.json();
            el.style.color = 'var(--green)';
            el.textContent = JSON.stringify(data, null, 2);
        } catch (err) {
            el.style.color = 'var(--red)';
            el.textContent = '✗  Error: ' + err.message;
        }
    }

    function testTrending() { fetchAPI('/api/trending', 'trending-output'); }

    function testSearch() {
        const q = document.getElementById('search-input').value.trim();
        if (!q) { alert('Please enter a search query.'); return; }
        fetchAPI('/api/search/' + encodeURIComponent(q), 'search-output');
    }

    function testInfo() {
        const id = document.getElementById('info-input').value.trim();
        if (!id) { alert('Please enter a Movie ID.'); return; }
        fetchAPI('/api/info/' + encodeURIComponent(id), 'info-output');
    }

    function testSources() {
        const id = document.getElementById('sources-input').value.trim();
        const season = document.getElementById('season-input').value.trim();
        const episode = document.getElementById('episode-input').value.trim();

        if (!id) {
            alert('Please enter a Movie ID.');
            return;
        }

        let url = '/api/sources/' + encodeURIComponent(id);

        if (season && episode) {
            url += '?season=' + encodeURIComponent(season) + '&episode=' + encodeURIComponent(episode);
        } else if (season || episode) {
            alert('Both season and episode are required for TV series. For movies, leave both empty.');
            return;
        }

        fetchAPI(url, 'sources-output');
    }

    async function checkAndShowSeasonFields() {
        const id = document.getElementById('sources-input').value.trim();
        if (!id) return;

        try {
            const res = await fetch('/api/info/' + encodeURIComponent(id));
            const data = await res.json();

            const isTVSeries = data.results?.subject?.episodeCount > 0 ||
                              data.results?.subject?.type === 2 ||
                              (data.results?.subject?.seasons && data.results.subject.seasons.length > 0);

            const seasonInput = document.getElementById('season-input');
            const episodeInput = document.getElementById('episode-input');

            if (isTVSeries) {
                seasonInput.placeholder = "Season *required";
                episodeInput.placeholder = "Episode *required";
                seasonInput.style.borderColor = "var(--orange)";
                episodeInput.style.borderColor = "var(--orange)";

                const panel = document.querySelector('.test-panel-header div');
                if (!document.getElementById('tv-indicator')) {
                    const indicator = document.createElement('span');
                    indicator.id = 'tv-indicator';
                    indicator.style.color = 'var(--orange)';
                    indicator.style.fontSize = '0.7rem';
                    indicator.style.marginLeft = '10px';
                    indicator.innerHTML = '📺 TV Series - Season & Episode required';
                    panel.appendChild(indicator);
                }
            } else {
                seasonInput.placeholder = "Season (optional)";
                episodeInput.placeholder = "Episode (optional)";
                seasonInput.style.borderColor = "";
                episodeInput.style.borderColor = "";

                const indicator = document.getElementById('tv-indicator');
                if (indicator) indicator.remove();
            }
        } catch (err) {
            console.log('Could not determine media type');
        }
    }

    document.getElementById('sources-input').addEventListener('blur', checkAndShowSeasonFields);

    // === Copy JSON output ===
    function copyJSON(outputId) {
        const el = document.getElementById(outputId);
        const text = el.textContent;
        const placeholders = [
            "will appear here",
            "Hit 'Fetch Trending'",
            "Results will appear",
            "Movie details will appear",
            "Video sources will appear",
            "⟳  Fetching"
        ];
        if (!text || placeholders.some(p => text.includes(p))) return;

        navigator.clipboard.writeText(text).then(() => {
            const btn = el.parentElement.querySelector('.copy-json-btn');
            const orig = btn.textContent;
            btn.textContent = '✓ COPIED';
            btn.style.color = 'var(--green)';
            btn.style.borderColor = 'var(--green)';
            setTimeout(() => {
                btn.textContent = orig;
                btn.style.color = '';
                btn.style.borderColor = '';
            }, 2000);
        });
    }

    // === Copy button ===
    function copyText(btn) {
        const codeEl = btn.closest('.code-row, .curl-code').querySelector('code');
        const text = codeEl ? codeEl.innerText : '';
        navigator.clipboard.writeText(text).then(() => {
            const icon = btn.querySelector('i');
            icon.className = 'fas fa-check';
            btn.style.color = 'var(--green)';
            setTimeout(() => {
                icon.className = 'fas fa-copy';
                btn.style.color = '';
            }, 2000);
        });
    }

    // === Mouse glow on cards ===
    document.querySelectorAll('.endpoint-card').forEach(card => {
        card.addEventListener('mousemove', e => {
            const r = card.getBoundingClientRect();
            const x = ((e.clientX - r.left) / r.width * 100).toFixed(1);
            const y = ((e.clientY - r.top) / r.height * 100).toFixed(1);
            card.style.setProperty('--mx', x + '%');
            card.style.setProperty('--my', y + '%');
        });
    });
</script>
</body>
</html>`

  HOMEPAGE_HTML = html
  res.send(HOMEPAGE_HTML)
})

// Homepage content
app.get("/api/homepage", async (req, res) => {
  try {
    const response = await makeApiRequest(`${HOST_URL}/wefeed-h5-bff/web/home`)
    const content = processApiResponse(response)

    res.json({
      status: 200,
      success: "true",
      results: content,
    })
  } catch (error) {
    console.error("Homepage error:", error.message)
    res.status(500).json({
      status: 500,
      success: "false",
      message: "Failed to fetch homepage content",
      error: error.message,
    })
  }
})

// Trending content
app.get("/api/trending", async (req, res) => {
  try {
    const page = Number.parseInt(req.query.page) || 0
    const perPage = Number.parseInt(req.query.perPage) || 18

    const params = {
      page,
      perPage,
      uid: "5591179548772780352",
    }

    const response = await makeApiRequestWithCookies(`${HOST_URL}/wefeed-h5-bff/web/subject/trending`, {
      method: "GET",
      params,
    })

    const content = processApiResponse(response)

    res.json({
      status: 200,
      success: "true",
      results: content,
    })
  } catch (error) {
    console.error("Trending error:", error.message)
    res.status(500).json({
      status: 500,
      success: "false",
      message: "Failed to fetch trending content",
      error: error.message,
    })
  }
})

// Short-lived in-memory cache for search results. Serving repeated identical
// queries from cache keeps our footprint on MovieBox small (fewer requests =
// less chance of rate-limiting / drawing attention), and speeds up responses.
const SEARCH_CACHE_TTL_MS = Number(process.env.SEARCH_CACHE_TTL_MS) || 5 * 60 * 1000
const SEARCH_CACHE_MAX = 500
const searchCache = new Map()
function getCachedSearch(key) {
  const hit = searchCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.t > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key)
    return null
  }
  // refresh LRU position
  searchCache.delete(key)
  searchCache.set(key, hit)
  return hit.v
}
function setCachedSearch(key, value) {
  searchCache.set(key, { t: Date.now(), v: value })
  if (searchCache.size > SEARCH_CACHE_MAX) {
    searchCache.delete(searchCache.keys().next().value) // evict oldest
  }
}

// Search movies and TV series
// moviebox.ph is a Nuxt 3 app; its page data is devalue-serialized inside a
// <script type="application/json"> tag as a flat array of nodes that reference
// each other by index. Resolve those references back into a normal object tree.
function resolveNuxtPayload(payload, index, seen = new Map()) {
  if (seen.has(index)) return seen.get(index)
  const raw = payload[index]
  if (raw === null || raw === undefined || typeof raw !== "object") return raw
  if (Array.isArray(raw)) {
    if (raw.length === 2 && typeof raw[0] === "string" && typeof raw[1] === "number") {
      if (["ShallowReactive", "Reactive", "Ref", "ShallowRef"].includes(raw[0])) {
        const res = resolveNuxtPayload(payload, raw[1], seen)
        seen.set(index, res)
        return res
      }
    }
    const arr = []
    seen.set(index, arr)
    for (const val of raw) arr.push(typeof val === "number" ? resolveNuxtPayload(payload, val, seen) : val)
    return arr
  }
  const obj = {}
  seen.set(index, obj)
  for (const key of Object.keys(raw)) {
    const val = raw[key]
    obj[key] = typeof val === "number" ? resolveNuxtPayload(payload, val, seen) : val
  }
  return obj
}

// Live search by scraping moviebox.ph's Nuxt search page. The /subject/search BFF
// is token-gated (returns "invalid token") and the old /wefeed-h5-bff hosts return
// empty, but the rendered page embeds the real results. Returns raw MovieBox
// subject objects (subjectId, title, cover, subjectType, detailPath, …) so the
// existing frontend and /api/sources keep working unchanged.
// MovieBox's web app changes domain/path periodically (moviebox.ph →
// officialmoviebox.com/newWeb, etc.). Try the current one first, then older ones.
// Override the whole base with MOVIEBOX_WEB_BASE if it moves again (e.g.
// "https://officialmoviebox.com/newWeb").
const MB_WEB_BASES = [
  ...(process.env.MOVIEBOX_WEB_BASE ? [process.env.MOVIEBOX_WEB_BASE.replace(/\/+$/, "")] : []),
  "https://officialmoviebox.com/newWeb",
  "https://moviebox.ph/web",
  "https://moviebox.ph", // older detail pages lived at the root
]
const MB_WEB_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
}

// Fetch a MovieBox web page and return its resolved Nuxt page state.
async function fetchNuxtResolved(url) {
  const origin = (() => { try { return new URL(url).origin } catch { return "https://officialmoviebox.com" } })()
  const response = await regionAxios({
    url,
    method: "GET",
    timeout: 15000,
    headers: { ...MB_WEB_HEADERS, Referer: `${origin}/` },
    validateStatus: (s) => s < 500,
  })
  if (response.status >= 400) throw new Error(`HTTP ${response.status}`)
  const $ = cheerio.load(response.data)
  const script = $('script[type="application/json"]').html()
  if (!script) throw new Error("no Nuxt state script")
  return resolveNuxtPayload(JSON.parse(script), 1)
}

async function scrapeMovieBoxSearch(keyword) {
  const kw = encodeURIComponent(keyword)
  let lastErr = null
  for (const base of MB_WEB_BASES) {
    if (base === "https://moviebox.ph") continue // no search at the bare root
    const url = `${base}/searchResult?keyword=${kw}`
    try {
      const resolved = await fetchNuxtResolved(url)
      let items = []
      const scan = (obj) => {
        if (!obj || typeof obj !== "object") return
        if (Array.isArray(obj.items) && obj.items.length && (obj.items[0].subjectId || obj.items[0].title)) {
          items = obj.items
          return
        }
        for (const key of Object.keys(obj)) {
          if (items.length) return
          scan(obj[key])
        }
      }
      scan(resolved)
      if (items.length) return items
      lastErr = new Error(`no items from ${base}`)
    } catch (e) {
      lastErr = new Error(`${base}: ${e.message}`)
    }
  }
  throw lastErr || new Error("No Nuxt state script found on MovieBox search page")
}

// Scrape a title's detail from MovieBox's Nuxt page (moviedetail/<detailPath>).
// Needed because some titles have no valid NUMERIC subjectId on the API (their id
// is the base62 detailPath), so /detail returns "subject not found" — but the
// rendered page still has the full { subject, resource } state. Returns that.
async function scrapeMovieBoxDetail(detailPath) {
  const p = encodeURIComponent(detailPath)
  let lastErr = null
  for (const base of MB_WEB_BASES) {
    const url = `${base}/moviedetail/${p}`
    try {
      const resolved = await fetchNuxtResolved(url)
      let details = null
      const scan = (obj) => {
        if (!obj || typeof obj !== "object") return
        if (obj.subject && obj.resource) { details = obj; return }
        for (const key of Object.keys(obj)) { if (details) return; scan(obj[key]) }
      }
      scan(resolved)
      if (!details) {
        const scan2 = (obj) => {
          if (!obj || typeof obj !== "object") return
          if (obj.subject && obj.subject.title) { details = obj; return }
          for (const key of Object.keys(obj)) { if (details) return; scan2(obj[key]) }
        }
        scan2(resolved)
      }
      if (details && details.subject) return details // { subject, resource, ... }
      lastErr = new Error(`no subject from ${base}`)
    } catch (e) {
      lastErr = new Error(`${base}: ${e.message}`)
    }
  }
  throw lastErr || new Error("detail subject not found in page")
}


app.get("/api/search/:query", async (req, res) => {
  try {
    const { query } = req.params
    const page = Number.parseInt(req.query.page) || 1
    const perPage = Number.parseInt(req.query.perPage) || 24
    const subjectType = Number.parseInt(req.query.type) || SubjectType.ALL

    const payload = {
      keyword: query,
      page,
      perPage,
      subjectType,
    }

    // Serve from cache when we have a fresh hit for the same query.
    const cacheKey = `${query}|${page}|${perPage}|${subjectType}`
    const cached = getCachedSearch(cacheKey)
    if (cached) {
      return res.json({ status: 200, success: "true", cached: true, results: cached })
    }

    // Scrape moviebox.ph's Nuxt search page for real results (subjectId/title/
    // cover/subjectType/detailPath). This is the live-working path; the mobile
    // BFF now returns "miss/invalid token" and the old web hosts return empty.
    const scrapedItems = await scrapeMovieBoxSearch(query)
    const content = {
      items: Array.isArray(scrapedItems) ? scrapedItems : [],
      counts: [],
      pager: { page: String(page), perPage, hasMore: false, totalCount: (scrapedItems || []).length },
    }
    console.log(`Search [moviebox.ph nuxt] "${query}": items=${content.items.length}`)

    if (subjectType !== SubjectType.ALL && content.items) {
      content.items = content.items.filter((item) => item.subjectType === subjectType)
    }

    if (content.items) {
      content.items.forEach((item) => {
        if (item.cover && item.cover.url) {
          item.thumbnail = item.cover.url
        }
        if (item.stills && item.stills.url && !item.thumbnail) {
          item.thumbnail = item.stills.url
        }
      })
    }

    // Cache only real, non-empty result sets so transient empties aren't pinned.
    if (Array.isArray(content.items) && content.items.length > 0) {
      setCachedSearch(cacheKey, content)
    }

    res.json({
      status: 200,
      success: "true",
      results: content,
    })
  } catch (error) {
    console.error("Search error:", error.message)
    res.status(500).json({
      status: 500,
      success: "false",
      message: "Failed to search content",
      error: error.message,
    })
  }
})

// Get movie/series detailed information
app.get("/api/info/:movieId", async (req, res) => {
  try {
    const { movieId } = req.params
    const detailPath = req.query.detailPath || req.query.dp || ""

    let content = null
    const errs = []

    // PRIMARY when we have a detailPath: scrape moviebox.ph's Nuxt detail page.
    // This is the ONLY thing that resolves titles whose id is a base62 detailPath
    // (the /detail API needs a numeric subjectId and returns "subject not found").
    if (detailPath) {
      try {
        content = await scrapeMovieBoxDetail(detailPath)
      } catch (err) {
        errs.push(`scrape ${detailPath}: ${err.message}`)
      }
    }

    // Next: the new MovieBox API by numeric subjectId (works for most titles).
    if (!content || !content.subject) {
      try {
        const d = await mbApi(`/wefeed-h5api-bff/detail?subjectId=${encodeURIComponent(movieId)}`)
        if (d && d.subject) content = d
        else errs.push("newapi detail: no subject")
      } catch (err) {
        errs.push(`newapi detail: ${err.message}`)
      }
    }

    // FALLBACK: the old web detail endpoint.
    if (!content || !content.subject) {
      try {
        const response = await makeApiRequestWithCookies(`${HOST_URL}/wefeed-h5-bff/web/subject/detail`, {
          method: "GET",
          params: { subjectId: movieId },
        })
        content = processApiResponse(response)
      } catch (err) {
        errs.push(`oldapi: ${err.message}`)
      }
    }

    if (!content || !content.subject) {
      return res.status(404).json({
        status: 404,
        success: "false",
        message: "Failed to fetch movie/series info",
        attempts: errs,
        error: errs.join(" | "),
      })
    }

    if (content.subject) {
      if (content.subject.cover && content.subject.cover.url) {
        content.subject.thumbnail = content.subject.cover.url
      }
      if (content.subject.stills && content.subject.stills.url && !content.subject.thumbnail) {
        content.subject.thumbnail = content.subject.stills.url
      }
    }

    res.json({
      status: 200,
      success: "true",
      results: content,
    })
  } catch (error) {
    console.error("Info error:", error.message)
    res.status(500).json({
      status: 500,
      success: "false",
      message: "Failed to fetch movie/series info",
      error: error.message,
    })
  }
})

// Ask for a subject's files, trying each host against each front-end origin.
//
// Two hosts and two origins is four round trips at worst, and it covers the
// thing that actually changes: which web domain the API currently accepts as
// the referer. The Host header has to name the host being dialled —
// DEFAULT_HEADERS pins it to SELECTED_HOST, and sending one site's name to
// another is its own way to earn a 400 — and Referer and Origin have to agree
// with each other, since a play page on one domain with another domain's
// Origin is exactly the mismatch the check is looking for.
async function fetchDownloadsAcrossHosts({ movieId, season, episode, detailPath }) {
  const params = { subjectId: movieId, se: season, ep: episode }
  const attempts = []

  for (const host of DOWNLOAD_HOSTS) {
    for (const origin of REFERER_ORIGINS) {
      const where = `${host} via ${origin}`
      try {
        const response = await makeApiRequestWithCookies(`https://${host}/wefeed-h5-bff/web/subject/download`, {
          method: "GET",
          params,
          headers: {
            Referer: playPageUrl(origin, detailPath, movieId),
            Origin: origin,
            Host: host,
            "X-Forwarded-For": "1.1.1.1",
            "CF-Connecting-IP": "1.1.1.1",
            "X-Real-IP": "1.1.1.1",
          },
        })

        const content = processApiResponse(response)
        const count = content?.downloads?.length || 0
        attempts.push(`${where}: ${count} link(s)`)

        if (count > 0) {
          console.log(`Downloads from ${where}: ${count} link(s)`)
          return { content, host, origin, attempts }
        }
        console.warn(`Downloads from ${where}: answered but empty, trying next`)
      } catch (error) {
        const why = error.response?.status || error.code || error.message
        attempts.push(`${where}: ${why}`)
        console.warn(`Downloads from ${where} failed: ${why}`)
      }
    }
  }

  return { content: null, host: null, origin: null, attempts }
}


// ─────────────────────────────────────────────────────────────────────────────
// What does the live site actually serve?
//
// Open /api/probe/<movieId> and this reports, from this server: what the play
// page on mzfi.me returns, whether that page carries its data inline or fetches
// it, which BFF paths exist on which hosts, and what the detail response holds
// now. The download endpoint stopped answering, the play page plainly still
// works, and this is how we find what it calls instead without guessing.
//
// It takes no url from the caller — the hosts and paths below are the whole
// list — so it cannot be pointed at anything else.
const PROBE_HOSTS = ["mzfi.me", "h5.aoneroom.com"]
const PROBE_PATHS = [
  "/wefeed-h5-bff/web/subject/download",
  "/wefeed-h5-bff/web/subject/play",
  "/wefeed-h5-bff/web/subject/playInfo",
  "/wefeed-h5-bff/web/subject/resource",
  "/wefeed-h5-bff/web/subject/resources",
  "/wefeed-h5-bff/web/subject/stream",
]

app.get("/api/probe/:movieId", async (req, res) => {
  const { movieId } = req.params
  const out = { movieId, checkedAt: new Date().toISOString() }

  try {
    const detail = processApiResponse(
      await makeApiRequestWithCookies(`${HOST_URL}/wefeed-h5-bff/web/subject/detail`, {
        method: "GET",
        params: { subjectId: movieId },
      }),
    )
    out.detailPath = detail?.subject?.detailPath || null
    // If the streams moved INTO detail, these key names are where it shows.
    out.detailKeys = Object.keys(detail || {})
    out.detailSubjectKeys = Object.keys(detail?.subject || {})
  } catch (e) {
    out.detailError = String(e.response?.status || e.message)
  }

  const detailPath = out.detailPath || `x-${movieId}`
  const playUrl = playPageUrl("https://mzfi.me", detailPath, movieId)

  // The play page itself: does it ship the data inline, or fetch it?
  try {
    const page = await axios.get(playUrl, {
      timeout: 15000,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    })
    const html = String(page.data || "")
    const $ = cheerio.load(html)
    out.playPage = {
      url: playUrl,
      status: page.status,
      bytes: html.length,
      hasJsonScript: $('script[type="application/json"]').length > 0,
      mentions: {
        m3u8: html.includes(".m3u8"),
        mp4: html.includes(".mp4"),
        download: html.includes("download"),
        wefeed: html.includes("wefeed-h5-bff"),
      },
      scripts: $("script[src]")
        .map((i, el) => $(el).attr("src"))
        .get()
        .slice(0, 12),
    }
  } catch (e) {
    out.playPage = { url: playUrl, error: String(e.response?.status || e.message) }
  }

  // Which BFF paths exist where. 404 = no such route, 400 = route there and
  // refusing us, 200 = what we are looking for.
  const probes = []
  for (const host of PROBE_HOSTS) {
    for (const path of PROBE_PATHS) {
      probes.push(
        (async () => {
          const url = `https://${host}${path}`
          try {
            const r = await makeApiRequestWithCookies(url, {
              method: "GET",
              params: { subjectId: movieId, se: 0, ep: 0 },
              headers: {
                Referer: playPageUrl("https://mzfi.me", detailPath, movieId),
                Origin: "https://mzfi.me",
                Host: host,
              },
            })
            return { url, status: r.status, sample: JSON.stringify(r.data).slice(0, 220) }
          } catch (e) {
            return {
              url,
              status: e.response?.status || e.code || "error",
              sample: e.response?.data ? JSON.stringify(e.response.data).slice(0, 220) : undefined,
            }
          }
        })(),
      )
    }
  }
  out.endpoints = await Promise.all(probes)

  res.setHeader("cache-control", "no-store")
  res.json(out)
})

// Get streaming sources/download links
// ── MovieBox direct scraper (self-hosted — the purchased script) ─────────────
// Talks straight to h5-api.aoneroom.com (no third-party API, no key, no quota).
// Auth is a per-request X-Client-Token + a cached JWT harvested from the x-user
// response header. /subject/download (download-mode headers) returns the raw
// hakunaymatata CDN links, which OUR /api/stream + /api/download proxy serves.
const MB_BASE = "https://h5-api.aoneroom.com"
const MB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// ── REGION RELAY ─────────────────────────────────────────────────────────────
// MovieBox's catalog/detail/sources calls need a Singapore-region IP. When this
// API is hosted somewhere else (e.g. Heroku), set REGION_PROXY_URL to a tiny relay
// running on Render's Singapore region (code provided separately). Only the small
// METADATA requests are routed through it — the heavy video stream stays direct —
// so the relay barely uses bandwidth. Leave REGION_PROXY_URL empty to run exactly
// as before (direct), e.g. when this API itself is on Render/Singapore.
const REGION_PROXY_URL =(process.env.REGION_PROXY_URL || REGION_PROXY_URL_HARDCODE || "")
  .trim()
  .replace(/\/+$/, "")
// Shared secret that must match RELAY_KEY on the relay. Baked in so you only have
// to paste the relay URL — override with REGION_KEY if you ever rotate it.
const REGION_KEY = (process.env.REGION_KEY || "5d2cf308431513aeda3e2e16c03a85c34b0ec2e8e0503eb6").trim()

// Drop-in wrapper around axios(config): when REGION_PROXY_URL is set, the request
// is sent to the Singapore relay (which performs it and streams back the result,
// including the x-user auth header); otherwise it runs directly. Use this ONLY for
// MovieBox metadata calls, never for the video proxy (that must stay direct).
async function regionAxios(config) {
  if (!REGION_PROXY_URL) return axios(config)
  const resp = await axios({
    url: `${REGION_PROXY_URL}/relay?url=${encodeURIComponent(config.url)}`,
    method: config.method || "GET",
    data: config.data,
    headers: { ...(config.headers || {}), "x-relay-key": REGION_KEY },
    timeout: config.timeout || 40000,
    validateStatus: config.validateStatus || (() => true),
    responseType: config.responseType,
    maxContentLength: config.maxContentLength,
    maxBodyLength: config.maxBodyLength,
  })
  return resp
}

// Video fetch (stream/download). Goes through the relay's /media when enabled so the
// CDN sees a Singapore IP; otherwise a plain direct axios call (as before).
async function mediaAxios(config) {
  if (!REGION_PROXY_URL || !MEDIA_VIA_RELAY) return axios(config)
  return axios({
    url: `${REGION_PROXY_URL}/media?url=${encodeURIComponent(config.url)}`,
    method: "GET",
    responseType: "stream",
    httpAgent,
    httpsAgent,
    headers: { ...(config.headers || {}), "x-relay-key": REGION_KEY },
    validateStatus: config.validateStatus || ((s) => s < 500),
  })
}

function mbClientToken() {
  const e = Math.floor(Date.now() / 1000)
  const rev = String(e).split("").reverse().join("")
  const md5 = crypto.createHash("md5").update(rev).digest("hex")
  return `${e},${md5}`
}

let mbCachedJwt = null
let mbCachedJwtAt = 0

function mbHeaders({ bearer = null, mode = "catalog" } = {}) {
  const isDl = mode === "download"
  const origin = isDl ? "https://videodownloader.site" : "https://movie-box.co"
  const h = {
    "User-Agent": MB_UA,
    Accept: "application/json",
    "content-type": "application/json",
    "X-Client-Info": JSON.stringify(
      isDl ? { timezone: "Africa/Lagos", package_name: "downloader" } : { timezone: "Africa/Lagos" },
    ),
    "X-Request-Lang": "en",
    Origin: origin,
    Referer: origin + "/",
    "X-Vip-Restrict": "1",
  }
  if (isDl) h["X-Caller-Source"] = "node-frontend"
  if (bearer) h.Authorization = `Bearer ${bearer}`
  else h["X-Client-Token"] = mbClientToken()
  return h
}

function mbHarvestJwt(res) {
  const xu = res.headers["x-user"] || res.headers["X-User"]
  if (!xu) return
  try {
    const parsed = typeof xu === "string" ? JSON.parse(xu) : xu
    if (parsed && parsed.token) {
      mbCachedJwt = parsed.token
      mbCachedJwtAt = Date.now()
    }
  } catch (_) {}
}

async function mbEnsureJwt() {
  if (mbCachedJwt && Date.now() - mbCachedJwtAt < 30 * 60 * 1000) return mbCachedJwt
  const res = await regionAxios({
    url: `${MB_BASE}/wefeed-h5api-bff/home`,
    method: "GET",
    headers: mbHeaders({ mode: "catalog" }),
    timeout: 25000,
    validateStatus: () => true,
  })
  mbHarvestJwt(res)
  return mbCachedJwt
}

async function mbApi(path, { method = "GET", body = null, auth = true, mode = "catalog" } = {}) {
  const bearer = auth ? await mbEnsureJwt() : null
  const res = await regionAxios({
    url: `${MB_BASE}${path}`,
    method,
    data: body,
    headers: mbHeaders({ bearer, mode }),
    timeout: 40000,
    validateStatus: () => true,
  })
  mbHarvestJwt(res)
  const data = res.data
  if (!data || data.code !== 0) {
    const msg = data?.message || data?.reason || data?.detail || `Request failed (${res.status})`
    const err = new Error(msg)
    err.status = res.status
    throw err
  }
  return data.data
}

async function mbDetail(subjectId) {
  const data = await mbApi(`/wefeed-h5api-bff/detail?subjectId=${encodeURIComponent(subjectId)}`)
  const sub = data.subject || {}
  return { seasons: data.resource?.seasons || [], detail_path: sub.detailPath }
}

// Play/download links for a title. Resolves detailPath + season/episode defaults,
// then hits /subject/download in download mode (required or downloads[] is empty).
async function mbPlay({ subjectId, se, ep, detailPath } = {}) {
  if (!subjectId) throw new Error("id is required")
  let pathName = detailPath
  let seasons = null
  if (!pathName) {
    const det = await mbDetail(subjectId)
    pathName = det.detail_path
    seasons = det.seasons
  }
  if (!pathName) throw new Error("detail_path not found for this title")

  let seN = se != null && se !== "" ? Number(se) : null
  let epN = ep != null && ep !== "" ? Number(ep) : null
  if (seN == null || epN == null) {
    const onlyMovie = Array.isArray(seasons) && seasons.length === 1 && Number(seasons[0]?.se) === 0
    seN = seN != null ? seN : onlyMovie ? 0 : 1
    epN = epN != null ? epN : onlyMovie ? 0 : 1
  }

  const qs = new URLSearchParams({
    subjectId: String(subjectId),
    se: String(seN),
    ep: String(epN),
    detailPath: pathName,
    // Request H.264 (AVC) — it streams in every browser (iOS/Android/desktop).
    // HEVC/H.265 files download fine but won't play inline in most browsers.
    "supportCodecs[h264]": "1",
  })

  const data = await mbApi(`/wefeed-h5api-bff/subject/download?${qs.toString()}`, { auth: true, mode: "download" })

  const downloads = (data.downloads || []).map((d) => ({
    url: d.url,
    format: d.format || "MP4",
    resolution: d.resolution || null,
    size: d.size ? Number(d.size) : null,
    codec: d.codecName || null,
    vip_locked: !!d.vipLocked,
    id: d.id || null,
  }))
  const captions = (data.captions || []).map((c) => ({
    id: c.id,
    lan: c.lan,
    lanName: c.lanName,
    name: c.lanName,
    url: c.url,
    size: c.size ? Number(c.size) : null,
  }))
  return { downloads, captions, detailPath: pathName, se: seN, ep: epN }
}

// Sources in our internal shape. streams === downloads here (same hakunaymatata
// files); our proxy differentiates stream (/api/stream) vs download (/api/download).
async function fetchMovieBoxSources(id, { se = 0, ep = 0, detailPath = "" } = {}) {
  const r = await mbPlay({ subjectId: id, se, ep, detailPath: detailPath || undefined })
  const downloads = (r.downloads || []).filter((d) => d && d.url && !d.vip_locked) // drop VIP-only
  return {
    downloads,
    streams: downloads,
    captions: r.captions || [],
    detailPath: r.detailPath,
    subject: { detailPath: r.detailPath },
  }
}

app.get("/api/sources/:movieId", async (req, res) => {
  try {
    const { movieId } = req.params
    const season = Number.parseInt(req.query.season) || 0
    const episode = Number.parseInt(req.query.episode) || 0
    // Optional: when the frontend has it (from search), pass ?detailPath= so
    // titles whose id is a base62 detailPath (no numeric subjectId) also resolve.
    const detailPath = req.query.detailPath || req.query.dp || ""

    console.log(`Getting sources for movieId: ${movieId}`)

    let content = null
    let downloadHost = null
    let refererOrigin = null
    let dcError = null

    // PREFERRED: self-hosted MovieBox scraper (the purchased script). No key,
    // talks to h5-api.aoneroom.com directly, returns raw hakunaymatata CDN links
    // that our /api/stream + /api/download proxy serves. Falls back to the
    // multi-host web scrape below if it errors or returns nothing.
    try {
      const mb = await fetchMovieBoxSources(movieId, { se: season, ep: episode, detailPath })
      if (mb && Array.isArray(mb.downloads) && mb.downloads.length) {
        content = mb
        downloadHost = "moviebox"
        console.log(`MovieBox scraper sources: ${mb.downloads.length} qualities`)
      } else {
        dcError = "MovieBox scraper returned no downloadable qualities (empty or VIP-locked)"
        console.warn(dcError)
      }
    } catch (err) {
      dcError = `MovieBox scraper error: ${err.message}`
      console.error(`${dcError} — falling back to web scrape`)
    }

    // FALLBACK: scrape MovieBox across hosts (mzfi.me / h5.aoneroom.com / moviebox.ph).
    if (!content) {
      const infoResponse = await makeApiRequestWithCookies(`${HOST_URL}/wefeed-h5-bff/web/subject/detail`, {
        method: "GET",
        params: { subjectId: movieId },
      })

      const movieInfo = processApiResponse(infoResponse)
      const detailPath = movieInfo?.subject?.detailPath

      if (!detailPath) {
        throw new Error("Could not get movie detail path for referer header")
      }

      console.log(`Referer origins to try: ${REFERER_ORIGINS.join(", ")}`)

      const scraped = await fetchDownloadsAcrossHosts({ movieId, season, episode, detailPath })
      content = scraped.content
      downloadHost = scraped.host
      refererOrigin = scraped.origin

      if (!content) {
        // Every host refused. Say which and why, so the console names the
        // failure instead of just "failed to fetch".
        const err = new Error(
          `No download links. ${dcError ? `[${dcError}] ` : ""}Scrape: ${scraped.attempts.join(", ")}`,
        )
        err.attempts = [...(dcError ? [`davidcyril: ${dcError}`] : []), ...scraped.attempts]
        throw err
      }
    }

    // Auto-detect this server's public URL from the incoming request instead of
    // hardcoding it, so no edits are needed each time you deploy.
    const API_BASE_URL = `${req.protocol}://${req.get("host")}`

    if (content && content.downloads) {
      // Stream URL comes from David Cyril's /play list (content.streams) when
      // available, matched by resolution; download URL comes from the /download
      // list. When there is no separate stream (scrape fallback, or /play empty),
      // stream the download file itself through our proxy.
      const streamList = Array.isArray(content.streams) ? content.streams : []
      if (MAX_QUALITY > 0 && content.downloads.length) {
        const q = (f) => Number.parseInt(String(f.resolution), 10) || 0
        const within = content.downloads.filter((f) => q(f) <= MAX_QUALITY)
        content.downloads = within.length
          ? within
          : [[...content.downloads].sort((a, b) => q(a) - q(b))[0]]
      }
      const sources = content.downloads.map((file) => {
        const dlEncoded = encodeURIComponent(file.url)
        const streamFile = streamList.find((s) => String(s.resolution) === String(file.resolution))
        const streamEncoded = encodeURIComponent((streamFile && streamFile.url) || file.url)
        // If a Cloudflare Worker proxy is configured, point clients straight at
        // it (bypasses the CDN block and skips this server entirely). Otherwise
        // fall back to the built-in proxy endpoints on this server.
        const streamUrl = STREAM_PROXY_URL
          ? `${STREAM_PROXY_URL}/?url=${streamEncoded}`
          : `${API_BASE_URL}/api/stream/${streamEncoded}?${signedQuery((streamFile && streamFile.url) || file.url)}`
        const proxyUrl = STREAM_PROXY_URL
          ? `${STREAM_PROXY_URL}/?download=1&url=${dlEncoded}`
          : `${API_BASE_URL}/api/download/${dlEncoded}?${signedQuery(file.url)}`

        return {
          id: file.id,
          quality: file.resolution || "Unknown",
          directUrl: file.url,
          proxyUrl,
          streamUrl,
          size: file.size,
          format: "mp4",
        }
      })

      content.processedSources = sources

      console.log(`Generated ${sources.length} sources with stream URLs`)
      console.log(`Example streamUrl: ${sources[0]?.streamUrl}`)
    }

    res.json({
      status: 200,
      success: "true",
      host: downloadHost,
      referer: refererOrigin,
      results: content,
    })
  } catch (error) {
    console.error("Sources error:", error.message)
    res.status(500).json({
      status: 500,
      success: "false",
      message: "Failed to fetch streaming sources",
      attempts: error.attempts,
      error: error.message,
    })
  }
})

// Download proxy endpoint - adds proper headers to bypass CDN restrictions
app.get("/api/download/*", async (req, res) => {
  try {
    // Use req.path (not req.url) so an optional ?filename= query doesn't get
    // baked into the upstream CDN URL.
    const downloadUrl = decodeURIComponent(req.path.replace("/api/download/", ""))

    if (
      !downloadUrl ||
      (!downloadUrl.startsWith("https://bcdnw.hakunaymatata.com/") &&
      !downloadUrl.startsWith("https://bcdnxw.hakunaymatata.com/") &&
        !downloadUrl.startsWith("https://valiw.hakunaymatata.com/"))
    ) {
      return res.status(400).json({
        status: "error",
        message: "Invalid download URL",
      })
    }

    if (!mediaAllowed(req, downloadUrl)) return denyAccess(req, res)

    // Client-supplied filename (sanitised) so saved files are named nicely.
    const safeName =
      ((req.query.filename || "video.mp4").toString().replace(/[\r\n"]/g, "").replace(/[^\w.\-() ]/g, "_").slice(0, 150)) ||
      "video.mp4"

    console.log(`Proxying download: ${downloadUrl} as ${safeName}`)

    const response = await mediaAxios({
      method: "GET",
      url: downloadUrl,
      responseType: "stream",
      httpAgent,
      httpsAgent,
      validateStatus: (s) => s >= 200 && s < 300,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Referer: "https://netfilm.world/",
      },
    })

    res.set({
      "Content-Type": response.headers["content-type"],
      "Content-Length": response.headers["content-length"],
      "Content-Disposition": `attachment; filename="${safeName}"`,
    })

    const upstream = response.data

    // If the client goes away (closes tab, cancels download, connection drops)
    // tear down the upstream request immediately. Without this the server keeps
    // downloading the whole file into memory for a viewer that's already gone.
    const cleanup = () => upstream.destroy()
    res.on("close", cleanup)
    upstream.on("error", (err) => {
      console.error("Download upstream error:", err.message)
      res.destroy()
    })

    upstream.pipe(res)
  } catch (error) {
    console.error("Download proxy error:", error.message)
    res.status(500).json({
      status: "error",
      message: "Failed to proxy download",
      error: error.message,
    })
  }
})

// Stream proxy endpoint - streams video with proper headers for in-browser playback
app.get("/api/stream/*", async (req, res) => {
  try {
    // Only the path holds the CDN link (its own ? is percent-encoded); anything
    // after the first literal ? is this server's exp/sig.
    const streamUrl = decodeURIComponent(req.url.split("?")[0].replace("/api/stream/", ""))

    if (
      !streamUrl ||
      (!streamUrl.startsWith("https://bcdnw.hakunaymatata.com/") &&
        !streamUrl.startsWith("https://valiw.hakunaymatata.com/") &&
        !streamUrl.startsWith("https://bcdnxw.hakunaymatata.com/"))
    ) {
      return res.status(400).json({
        status: "error",
        message: "Invalid stream URL",
      })
    }

    if (!mediaAllowed(req, streamUrl)) return denyAccess(req, res)

    console.log(`Proxying stream: ${streamUrl}`)

    const range = req.headers.range

    const requestHeaders = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Referer: "https://netfilm.world/",
    }

    if (range) {
      requestHeaders.Range = range
    }

    const response = await mediaAxios({
      method: "GET",
      url: streamUrl,
      responseType: "stream",
      httpAgent,
      httpsAgent,
      headers: requestHeaders,
      validateStatus: (status) => status < 500,
    })

    // Signed CDN links expire (?t=...). If the upstream refuses, surface a clear
    // error instead of piping the error body as if it were the video.
    if (response.status >= 400) {
      try { response.data.destroy() } catch (e) {}
      return res.status(response.status).json({
        status: "error",
        message: `Upstream returned ${response.status} — the stream link may be expired; reload sources.`,
      })
    }

    res.set({
      "Content-Type": response.headers["content-type"] || "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache, no-store, must-revalidate",
    })

    if (response.status === 206) {
      res.status(206)
      res.set({
        "Content-Range": response.headers["content-range"],
        "Content-Length": response.headers["content-length"],
      })
    } else {
      res.set({
        "Content-Length": response.headers["content-length"],
      })
    }

    const upstream = response.data

    // Video players open and abandon many connections while seeking/scrubbing.
    // Destroy the upstream stream the moment the client disconnects so we stop
    // pulling bytes into memory for a connection nobody is reading anymore.
    const cleanup = () => upstream.destroy()
    res.on("close", cleanup)
    upstream.on("error", (err) => {
      console.error("Stream upstream error:", err.message)
      res.destroy()
    })

    upstream.pipe(res)
  } catch (error) {
    console.error("Stream proxy error:", error.message)
    res.status(500).json({
      status: "error",
      message: "Failed to proxy stream",
      error: error.message,
    })
  }
})

// Region check: is the relay configured/reachable, and what country does the
// outside world see for the relay vs. this server? (Shows no secrets.)
app.get("/api/region-check", async (req, res) => {
  const out = { relayConfigured: !!REGION_PROXY_URL, mediaViaRelay: !!(REGION_PROXY_URL && MEDIA_VIA_RELAY) }
  const geo = async (cfg) => {
    try {
      const r = await axios({ timeout: 15000, ...cfg })
      return r.data
    } catch (e) {
      return { error: e.message }
    }
  }
  out.thisServer = await geo({ url: "http://ip-api.com/json/?fields=query,country,countryCode,regionName" })
  if (REGION_PROXY_URL) {
    out.relay = await geo({ url: `${REGION_PROXY_URL}/whoami` })
    // Does the metadata path actually work through the relay?
    try {
      const r = await regionAxios({
        url: `${MB_BASE}/wefeed-h5api-bff/home`,
        method: "GET",
        headers: mbHeaders({ mode: "catalog" }),
        timeout: 30000,
        validateStatus: () => true,
      })
      out.metadataThroughRelay = {
        status: r.status,
        gotJwt: !!(r.headers["x-user"] || r.headers["X-User"]),
        ...(r.status >= 400 ? { relayBody: typeof r.data === "string" ? r.data.slice(0, 300) : r.data } : {}),
      }
    } catch (e) {
      out.metadataThroughRelay = { error: e.message }
    }
  }
  res.json(out)
})

// Media test: does the video CDN serve this server directly, or only via the relay?
// Fetches the first 1 KB of one real video file both ways and reports the results.
// Usage:  /api/media-test?id=<movieId>&key=<REGION_KEY>     (add &se=1&ep=1 for TV)
app.get("/api/media-test", async (req, res) => {
  if (!REGION_KEY || String(req.query.key || "") !== REGION_KEY) {
    return res.status(401).json({ error: "add ?key=<your relay key>" })
  }
  try {
    const se = Number.parseInt(req.query.se) || 0
    const ep = Number.parseInt(req.query.ep) || 0
    const detailPath = req.query.detailPath || ""
    let mb = null
    let sourcePath = "moviebox-api (via relay when set)"
    let primaryError = null
    try {
      mb = await fetchMovieBoxSources(req.query.id, { se, ep, detailPath })
      if (!mb.downloads || !mb.downloads.length) throw new Error("no downloadable qualities")
    } catch (e) {
      primaryError = e.message
      // Same fallback /api/sources uses.
      const scraped = await fetchDownloadsAcrossHosts({ movieId: req.query.id, season: se, episode: ep, detailPath })
      mb = scraped.content
      sourcePath = `fallback scrape (${scraped.host})`
    }
    const file = mb && mb.downloads && mb.downloads[0]
    if (!file) return res.status(404).json({ error: "no downloadable file for this id", primaryError })
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Referer: "https://netfilm.world/",
      Range: "bytes=0-1023",
    }
    const summarize = (r) => ({
      status: r.status,
      contentType: r.headers["content-type"],
      contentRange: r.headers["content-range"],
      bodyStart: /text|json|xml|html/i.test(String(r.headers["content-type"] || ""))
        ? Buffer.from(r.data).toString("utf8").slice(0, 200)
        : `(${Buffer.from(r.data).length} bytes of media)`,
    })
    const out = { sourcePath, primaryError, quality: file.resolution, host: new URL(file.url).hostname }
    try {
      out.directFromThisServer = summarize(
        await axios({ url: file.url, headers, responseType: "arraybuffer", timeout: 20000, validateStatus: () => true, httpAgent, httpsAgent }),
      )
    } catch (e) {
      out.directFromThisServer = { error: e.message }
    }
    if (REGION_PROXY_URL) {
      try {
        out.viaRelay = summarize(
          await axios({
            url: `${REGION_PROXY_URL}/media?url=${encodeURIComponent(file.url)}`,
            headers: { ...headers, "x-relay-key": REGION_KEY },
            responseType: "arraybuffer",
            timeout: 30000,
            validateStatus: () => true,
          }),
        )
      } catch (e) {
        out.viaRelay = { error: e.message }
      }
    }
    res.json(out)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Proxy MovieBox CDN images. The CDN hotlink-protects artwork (checks Referer),
// so a plain browser <img src> to the CDN can fail — routing it through here
// with the right headers makes it load. Restricted to known image CDNs and
// verified to actually be an image, so it can't be used as an open proxy.
const IMG_HOST_SUFFIXES = [".aoneroom.com", ".hakunaymatata.com"]
app.get("/api/imgproxy", async (req, res) => {
  try {
    const raw = req.query.url
    if (!raw) return res.status(400).json({ status: "error", message: "Missing url" })
    let target
    try {
      target = new URL(raw)
    } catch {
      return res.status(400).json({ status: "error", message: "Invalid url" })
    }
    if (target.protocol !== "https:" || !IMG_HOST_SUFFIXES.some((s) => target.hostname.endsWith(s))) {
      return res.status(400).json({ status: "error", message: "Image host not allowed" })
    }

    // <img> tags send Referer (not always Origin), which hostAllowed also reads.
    if (!hostAllowed(req)) return denyAccess(req, res)

    const upstream = await axios({
      method: "GET",
      url: target.href,
      responseType: "stream",
      httpAgent,
      httpsAgent,
      timeout: 15000,
      headers: { "User-Agent": "okhttp/4.12.0", Referer: "https://moviebox.ng/", Origin: "https://moviebox.ng" },
      maxContentLength: 15 * 1024 * 1024,
      validateStatus: (s) => s < 500,
    })

    const contentType = upstream.headers["content-type"] || ""
    if (upstream.status >= 400 || !contentType.startsWith("image/")) {
      upstream.data?.destroy?.()
      return res.status(404).json({ status: "error", message: "Image not available" })
    }

    res.set({
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
    })
    if (upstream.headers["content-length"]) res.set("Content-Length", upstream.headers["content-length"])

    const s = upstream.data
    res.on("close", () => s.destroy())
    s.on("error", (err) => {
      console.error("imgproxy upstream error:", err.message)
      res.destroy()
    })
    s.pipe(res)
  } catch (error) {
    console.error("imgproxy error:", error.message)
    res.status(500).json({ status: "error", message: "Failed to proxy image" })
  }
})

// Error handling middleware
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err)
  res.status(500).json({
    status: "error",
    message: "Internal server error",
    error: err.message,
  })
})

// 404 handler
app.use("*", (req, res) => {
  res.status(404).json({
    status: "error",
    message: "Endpoint not found",
    availableEndpoints: [
      "GET /api/homepage",
      "GET /api/trending",
      "GET /api/search/:query",
      "GET /api/info/:movieId",
      "GET /api/sources/:movieId",
      "GET /api/download/*",
      "GET /api/stream/*",
    ],
  })
})

app.listen(PORT, "0.0.0.0", () => {
  console.log(`API server running on http://0.0.0.0:${PORT}`)
})

module.exports = app
