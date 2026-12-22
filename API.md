# Cinexora movie API — integration guide

Base URL: **`https://cinexora.name.ng`** (a stable address; the movie server behind it can change without you doing anything)

This API serves movie and TV data and video streams. It only answers requests that come from
**`https://esteamstv.devs.surf`** (the browser sends that site's name automatically). Requests from any other
site, or typed straight into a browser address bar, get `403 ACCESS_DENIED`.

Titles are identified by `subjectId`. `subjectType` is `1` for a movie and `2` for a TV series.

---

## 1. Rules you must follow

1. **Call it from the browser, from pages on `esteamstv.devs.surf`.** The API checks the `Origin` header
   (or `Referer` on `<img>`/`<video>` loads) that the browser adds on its own.
   - A call from a server (Node, PHP, a serverless function…) has no such header and is refused.
   - Don't set `referrerpolicy="no-referrer"` on poster images or add `<meta name="referrer" content="no-referrer">`;
     the image proxy needs the default referrer so it can see which site is asking.
2. **Use the stream and download links exactly as `/api/sources` returns them.** They already carry
   `?exp=…&sig=…` (a signature that lasts 12 hours). Don't rebuild, shorten or edit them. To add a parameter
   such as `filename`, append it with `&`, never a second `?`. Fetch sources again when a link stops working.
3. **Respect the rate limit:** 60 data requests per minute per IP on home, trending, search, info and sources
   (`429 RATE_LIMITED` after that). Cache results in memory or `sessionStorage` (home and trending for a few
   minutes, a title's info for longer) and debounce search typing (about 400 ms).
4. Video, download and image requests are not rate-limited, so seeking in the player is fine.

Error body when access is refused:

```json
{ "status": 403, "success": "false", "error": "ACCESS_DENIED", "message": "Access denied" }
```

All responses are JSON unless noted; successful data responses look like `{ "status": 200, "success": "true", "results": … }`.

---

## 2. Endpoints

Everything is on `https://cinexora.name.ng`: `/api/homepage`, `/api/trending`, `/api/search/…`, `/api/info/…`,
`/api/sources/…`, `/api/imgproxy`, and the video/download links (`/api/stream/…`, `/api/download/…`).
You never build the stream/download URLs yourself: `/api/sources` returns them ready to use, already on
`https://cinexora.name.ng`. Use the links from the latest sources response; don't store or hardcode them (they expire).

### Home
`GET /api/homepage`
→ `results.operatingList[]`. Each entry has a `type`:
- `BANNER` → `banner.items[]`, the hero slides.
- anything else → a row: `title` and `subjects[]`.

### Trending
`GET /api/trending?page=0&perPage=18`
→ `results.subjectList[]`

### Search
`GET /api/search/:query?page=1&perPage=24&type=1`
→ `results.items[]`. `type` is optional (`1` movies, `2` series). URL-encode the query.

A title in any list (`subjectList`, `items`, `subjects`) looks like:

```json
{ "subjectId": "8906247916759695608", "title": "Avatar", "subjectType": 1,
  "releaseDate": "2009-12-18", "imdbRatingValue": "7.9",
  "cover": { "url": "https://…" }, "detailPath": "avatar-xxxx" }
```

Keep `detailPath` and pass it back on info and sources; some titles can only be loaded with it.
The poster URL is `cover.url` (some lists use `thumbnail`, `stills.url` or `image.url`; use the first one that exists).

### Title details
`GET /api/info/:subjectId?detailPath=<detailPath>`
→ `results.subject` (`title`, `description`, `releaseDate`, `imdbRatingValue`, `subjectType`, `cover`, `stills`, …),
`results.stars[]` (cast: `name`, `character`, `avatarUrl`), and for series `results.resource.seasons[]`
(`{ se, maxEp }`, the season number and its episode count). Omit `detailPath` if you don't have one.

### Stream links
`GET /api/sources/:subjectId?season=1&episode=3&detailPath=<detailPath>`
`season` and `episode` are for series only (leave them out for a movie).
→ `results.processedSources[]`, one entry per quality:

```json
{ "quality": "720", "streamUrl": "https://cinexora.name.ng/api/stream/…?exp=…&sig=…",
  "proxyUrl":  "https://cinexora.name.ng/api/download/…?exp=…&sig=…",
  "size": 123456789 }
```

- Play `streamUrl` in a `<video>` (add `crossorigin="anonymous"` if your player needs it) (or hls/video player). Range requests work, so seeking works.
- `proxyUrl` is the same file as a download. Use it as an `<a href download>` link.
- Ignore `directUrl`; it needs headers a browser can't send.
- Subtitles, when there are any, are in `results.captions[]` as `{ lan, lanName, url }`.
- Sort or default to the quality you prefer; qualities are strings such as `360`, `480`, `720`, `1080`.
- If the list is empty or the request fails, show "No stream available" with a Retry button.

### Posters through the image proxy
`GET /api/imgproxy?url=<url-encoded poster url>`
Some poster hosts block hotlinking or stall. Use the poster URL directly first; if it hasn't loaded after about
6 seconds or errors, switch the `<img>` to `https://cinexora.name.ng/api/imgproxy?url=` + `encodeURIComponent(posterUrl)`.
The image hosts (`*.aoneroom.com`, `*.hakunaymatata.com`) are the only ones it accepts.

---

## 3. Minimal client (browser JavaScript)

```js
const BASE = 'https://cinexora.name.ng'

async function api(path) {
  const res = await fetch(BASE + path)
  const body = await res.json().catch(() => null)
  if (!res.ok || !body) throw new Error(body?.message || `Request failed (${res.status})`)
  return body
}

export const home     = () => api('/api/homepage')
export const trending = (page = 0) => api(`/api/trending?page=${page}&perPage=18`)
export const search   = (q, page = 1) => api(`/api/search/${encodeURIComponent(q)}?page=${page}`)
export const info     = (id, detailPath = '') =>
  api(`/api/info/${id}${detailPath ? `?detailPath=${encodeURIComponent(detailPath)}` : ''}`)
export function sources(id, { season = 0, episode = 0, detailPath = '' } = {}) {
  const q = new URLSearchParams()
  if (season) q.set('season', season)
  if (episode) q.set('episode', episode)
  if (detailPath) q.set('detailPath', detailPath)
  return api(`/api/sources/${id}${q.toString() ? `?${q}` : ''}`)
}

// Example: search → first result → play the best quality
const { results } = await search('avatar')
const movie = results.items[0]
const src = await sources(movie.subjectId, { detailPath: movie.detailPath })
const best = [...src.results.processedSources].sort((a, b) => parseInt(b.quality) - parseInt(a.quality))[0]
document.querySelector('video').src = best.streamUrl
```

---

## 4. Prompt to give your AI

> Add a movie/TV section to my site `https://esteamstv.devs.surf` using the API described in the document
> below. Base URL: `https://cinexora.name.ng`. Requirements: pages for Home (banner + rows from `/api/homepage`,
> and `/api/trending`), Search (debounced, from `/api/search`), Title details (`/api/info`, with an episode picker for
> series from `resource.seasons`), and a Player (`/api/sources`, playing `streamUrl` in a `<video controls playsinline>`
> with a quality picker, a Download button using `proxyUrl`, and subtitles from `captions`). Always call the API from
> browser JavaScript, never from my server. Use the stream/download links unchanged. Cache responses and respect the
> 60-requests-per-minute limit. Show skeleton loaders and a Retry button on every error. Pass `detailPath` from search
> results to info and sources. For posters, try the original URL first and fall back to `/api/imgproxy` after about
> 6 seconds. Don't set a no-referrer policy on images. Match my site's existing design and framework.

---

## 5. Troubleshooting

| Symptom | Cause |
|---|---|
| `403 ACCESS_DENIED` on every call | The call isn't coming from a page on `esteamstv.devs.surf` (server-side call, local file, a different domain, or the API owner hasn't restarted after adding your site). |
| Posters 403 but data loads | The page sends no referrer (`no-referrer` policy). Remove it. |
| Video worked, then stopped / `403` on the stream | The link expired (12 h) or the server restarted. Call `/api/sources` again for a fresh link. |
| `429 RATE_LIMITED` | More than 60 data requests in a minute from one IP. Cache and debounce. |
| Everything is slow after being idle, or `504 API_TIMEOUT` | The movie server is waking up. Retry after a few seconds (a loading state with a Retry button is enough). |
| `403` on a stream or download link | The link was edited, is older than 12 hours, or wasn't taken from `/api/sources`. Fetch sources again. |
