// =====================================================================
// MovieBox CDN Proxy — Cloudflare Worker
// =====================================================================
//
// WHY THIS EXISTS
// MovieBox's video CDN (hakunaymatata.com) blocks requests coming from
// datacenter IPs — which is why Railway gets "ERROR: ACCESS DENIED".
// Cloudflare's network is NOT blocked, so this tiny worker fetches the
// video on your behalf and streams it back to the player. It also keeps
// the heavy video traffic off your Railway server completely.
//
// ---------------------------------------------------------------------
// HOW TO DEPLOY (takes ~3 minutes, free)
// ---------------------------------------------------------------------
// 1. Go to https://dash.cloudflare.com  ->  "Workers & Pages"  ->
//    "Create"  ->  "Create Worker".
// 2. Give it a name (e.g. moviebox-proxy) and click "Deploy".
// 3. Click "Edit code", DELETE the sample code, and PASTE this whole file.
// 4. Click "Deploy" again.
// 5. Copy your worker URL — it looks like:
//       https://moviebox-proxy.YOURNAME.workers.dev
// 6. On Railway, add an environment variable:
//       STREAM_PROXY_URL = https://moviebox-proxy.YOURNAME.workers.dev
//    (or paste it into STREAM_PROXY_URL at the top of index.js)
// 7. Redeploy the API. Done — streaming & downloads now bypass the block.
// =====================================================================

// Only these CDN hosts are allowed, so the worker can't be abused as an
// open proxy for the whole internet.
const ALLOWED_HOSTS = [
  "bcdnw.hakunaymatata.com",
  "bcdnxw.hakunaymatata.com",
  "valiw.hakunaymatata.com",
]

// The headers the CDN expects — this is what actually unlocks access.
const UPSTREAM_HEADERS = {
  "User-Agent": "okhttp/4.12.0",
  Referer: "https://fmoviesunblocked.net/",
  Origin: "https://fmoviesunblocked.net",
}

// MovieBox API hosts the worker is allowed to proxy (used by ?target= mode).
// This lets search (and other API calls) egress from Cloudflare instead of
// Railway, since MovieBox returns empty search results to datacenter IPs.
const ALLOWED_API_HOSTS = [
  "filmboom.top",
  "moviebox.ng",
  "moviebox.ph",
  "moviebox.id",
  "moviebox.pk",
  "v.moviebox.ph",
  "movieboxapp.in",
  "h5.aoneroom.com",
]

export default {
  async fetch(request) {
    // Browser CORS preflight for video players.
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() })
    }

    const url = new URL(request.url)
    const { searchParams } = url

    // ── SEARCH TEST MODE ────────────────────────────────────────────
    // GET /search?query=From  → run the MovieBox search from THIS worker's
    // egress (the Cloudflare PoP nearest whoever calls it). Open it from your
    // phone to test whether searching from your region returns results. The
    // response includes per-host diagnostics (http/code/msg/items).
    if (url.pathname === "/search") {
      const query = searchParams.get("query") || searchParams.get("q") || ""
      const page = Number(searchParams.get("page")) || 1
      const perPage = Number(searchParams.get("perPage") || searchParams.get("per_page")) || 24
      const subjectType = Number(searchParams.get("type") || searchParams.get("subjectType")) || 0
      if (!query) return json({ error: "Missing ?query=" }, 400)

      const body = JSON.stringify({ keyword: query, page, perPage, subjectType })
      const tried = []
      for (const host of ["movieboxapp.in", "h5.aoneroom.com", "moviebox.ng", "moviebox.ph"]) {
        try {
          const res = await fetch(`https://${host}/wefeed-h5-bff/web/subject/search`, {
            method: "POST",
            headers: {
              "User-Agent": "okhttp/4.12.0",
              Accept: "application/json",
              "Accept-Language": "en-US,en;q=0.5",
              "X-Client-Info": '{"timezone":"Africa/Nairobi"}',
              "Content-Type": "application/json",
              Referer: `https://${host}`,
              Origin: `https://${host}`,
            },
            body,
          })
          const text = await res.text()
          let data = null
          try {
            data = JSON.parse(text)
          } catch {}
          const items = data?.data?.items
          const itemCount = Array.isArray(items) ? items.length : 0
          tried.push({ host, http: res.status, code: data?.code ?? null, msg: data?.message ?? null, items: itemCount })
          if (itemCount > 0) {
            return json({ ok: true, host, colo: request.cf?.colo ?? null, tried, results: data.data })
          }
        } catch (err) {
          tried.push({ host, error: String(err) })
        }
      }
      return json({ ok: false, colo: request.cf?.colo ?? null, tried }, 200)
    }

    // ── API PROXY MODE ──────────────────────────────────────────────
    // ?target=<encoded MovieBox API url>  → forward this request (GET/POST,
    // body and method preserved) to MovieBox with the headers it expects,
    // then return the JSON. Used for search so it bypasses the IP gating.
    const apiTarget = searchParams.get("target")
    if (apiTarget) {
      let t
      try {
        t = new URL(apiTarget)
      } catch {
        return json({ error: "Invalid target" }, 400)
      }
      if (!ALLOWED_API_HOSTS.includes(t.hostname)) {
        return json({ error: "API host not allowed" }, 403)
      }
      const apiHeaders = {
        "User-Agent": "okhttp/4.12.0",
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.5",
        "X-Client-Info": '{"timezone":"Africa/Nairobi"}',
        "Content-Type": request.headers.get("Content-Type") || "application/json",
        Referer: `https://${t.hostname}`,
        Origin: `https://${t.hostname}`,
      }
      const init = { method: request.method, headers: apiHeaders }
      if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = await request.text()
      }
      let apiRes
      try {
        apiRes = await fetch(t.toString(), init)
      } catch (err) {
        return json({ error: "API fetch failed", detail: String(err) }, 502)
      }
      const text = await apiRes.text()
      const h = corsHeaders()
      h.set("Content-Type", apiRes.headers.get("Content-Type") || "application/json")
      return new Response(text, { status: apiRes.status, headers: h })
    }

    // ── VIDEO PROXY MODE ────────────────────────────────────────────
    const target = searchParams.get("url")
    const asDownload = searchParams.get("download") === "1"

    if (!target) {
      return json({ error: "Missing ?url= parameter" }, 400)
    }

    let targetUrl
    try {
      targetUrl = new URL(target)
    } catch {
      return json({ error: "Invalid url" }, 400)
    }

    if (!ALLOWED_HOSTS.includes(targetUrl.hostname)) {
      return json({ error: "Host not allowed" }, 403)
    }

    // Forward the player's Range header so seeking and resuming work.
    const fwdHeaders = { ...UPSTREAM_HEADERS }
    const range = request.headers.get("Range")
    if (range) fwdHeaders.Range = range

    let upstream
    try {
      upstream = await fetch(targetUrl.toString(), { method: "GET", headers: fwdHeaders })
    } catch (err) {
      return json({ error: "Upstream fetch failed", detail: String(err) }, 502)
    }

    // Copy through the headers a video player needs.
    const headers = corsHeaders()
    headers.set("Accept-Ranges", "bytes")
    const passthrough = ["Content-Type", "Content-Length", "Content-Range"]
    for (const name of passthrough) {
      const value = upstream.headers.get(name)
      if (value) headers.set(name, value)
    }
    if (!headers.has("Content-Type")) headers.set("Content-Type", "video/mp4")
    if (asDownload) {
      headers.set("Content-Disposition", 'attachment; filename="movie.mp4"')
    }

    // Stream the body straight through — no buffering.
    return new Response(upstream.body, { status: upstream.status, headers })
  },
}

function corsHeaders() {
  const h = new Headers()
  h.set("Access-Control-Allow-Origin", "*")
  h.set("Access-Control-Allow-Methods", "GET, OPTIONS")
  h.set("Access-Control-Allow-Headers", "Range, Content-Type")
  h.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
  return h
}

function json(obj, status) {
  const h = corsHeaders()
  h.set("Content-Type", "application/json")
  return new Response(JSON.stringify(obj), { status, headers: h })
}
