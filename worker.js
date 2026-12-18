// Gray Line flight data worker (Cloudflare Workers, free plan)
// Fetches live aircraft positions and returns them with a CORS header so
// Gray Line can read them from any device. Results are cached for 90 seconds
// so every Gray Line user shares the same request.
//
// GET /flights?area=all|na|sa|eu|af|as|oc
// GET /time  -> {"ms": current UTC time in milliseconds} for Gray Line's clock sync
// GET /p?u=URL -> pass-through for NWS radar tiles (IEM), NWS alerts and PSK Reporter history, with CORS and a short cache
// GET /route?cs=CALLSIGN&lat=..&lon=.. -> airports this flight number serves (adsb.lol, uses the plane's position), cached 10 min
// GET /info?cs=CALLSIGN&hex=ICAO24 -> airline, from/to airports, aircraft type (adsbdb.com), cached a day
// GET /tle?g=GROUP -> CelesTrak satellite orbit data (TLE), held 2 hours so CelesTrak is asked at most once per 2 h; an older copy is served if CelesTrak refuses
// Reply: {"src":"opensky","t":1734000000,"ac":[[lon,lat,speed_m_s,track_deg,hex,callsign,alt_m,country],...]}

const AREA = { na: [-170, -50, 8, 75], sa: [-95, -30, -58, 15], eu: [-25, 45, 33, 72], af: [-22, 55, -37, 38], as: [55, 150, -5, 60], oc: [105, 180, -50, 5] };

// Busy airports used when OpenSky is unavailable (airplanes.live / adsb.lol only answer
// "planes within 250 nm of a point", so we ask around these hubs).
const HUBS = [[40.7,-74],[33.9,-84.4],[41.9,-87.6],[32.9,-97],[39.8,-104.7],[34,-118.4],[37.6,-122.4],[47.4,-122.3],[25.8,-80.3],[45,-93.3],[43.7,-79.6],[19.4,-99.1],
  [51.5,-0.4],[50,8.6],[48.9,2.5],[41.3,2.1],[41.8,12.3],[52.3,4.8],[59.6,17.9],[55.4,37.6],[41.3,28.8],[25.3,55.4],[28.6,77.1],[19.1,72.9],[13.7,100.7],[1.4,104],
  [22.3,113.9],[31.1,121.8],[40.1,116.6],[35.5,139.8],[37.5,127],[-33.9,151.2],[-37.7,144.8],[-23.4,-46.5],[-34.8,-58.5],[4.7,-74.1],[-1.3,36.9],[-26.1,28.2],[30.1,31.4],[64.1,-21.9],[61.2,-150],[21.3,-157.9],[-37,174.8]];

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };
const json = (obj, maxAge = 90) => new Response(JSON.stringify(obj), { headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${maxAge}` } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inBox = (b, lon, lat) => !b || (lon >= b[0] && lon <= b[1] && lat >= b[2] && lat <= b[3]);

const PASS = { 'mesonet.agron.iastate.edu': 240, 'api.weather.gov': 60, 'retrieve.pskreporter.info': 300 };
async function pass(target, ctx) {
  let u; try { u = new URL(target); } catch (e) { return json({ ok: false, err: 'bad url' }, 30); }
  const ttl = PASS[u.hostname]; if (u.protocol !== 'https:' || !ttl) return json({ ok: false, err: 'host not allowed' }, 300);
  const key = new Request(u.href); const hit = await caches.default.match(key); if (hit) return hit;
  const r = await fetch(u.href, { headers: { 'User-Agent': 'GrayLine/1.0 (github.com/ccoo26/Gray-Line)', 'Accept': u.hostname === 'api.weather.gov' ? 'application/geo+json' : '*/*' } });
  const h = new Headers({ ...CORS, 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream', 'Cache-Control': `public, max-age=${ttl}` });
  const res = new Response(r.body, { status: r.status, headers: h });
  if (r.ok) ctx.waitUntil(caches.default.put(key, res.clone()));
  return res;
}

async function route(cs, lat, lon, ctx, origin) {
  if (!/^[A-Z0-9]{2,8}$/.test(cs) || !isFinite(lat) || !isFinite(lon)) return json({ ok: false, err: 'bad request' }, 60);
  const key = new Request(`${origin}/route?cs=${cs}&lat=${Math.round(lat)}&lon=${Math.round(lon)}`);
  const hit = await caches.default.match(key); if (hit) return hit;
  let out = { ok: false };
  try {
    const r = await fetch('https://api.adsb.lol/api/0/routeset', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'GrayLine/1.0' }, body: JSON.stringify({ planes: [{ callsign: cs, lat, lng: lon }] }) });
    if (r.ok) {
      let d = await r.json(); if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) {} }
      const it = Array.isArray(d) ? d[0] : (d && (d.routes || d.planes || [d]))[0];
      const aps = it && (it._airports || it.airports);
      if (Array.isArray(aps) && aps.length >= 2) out = { ok: true, src: 'adsb.lol', plausible: it.plausible, airports: aps.map(a => ({ iata: a.iata || '', icao: a.icao || '', name: a.name || '', city: a.location || a.city || '', lat: +a.lat, lon: +(a.lon ?? a.lng) })) };
    }
  } catch (e) {}
  if (!out.ok) {
    const r = await adsbdb('callsign/' + cs); const f = r && r.flightroute;
    const p = a => ({ iata: a.iata_code || '', icao: a.icao_code || '', name: a.name || '', city: a.municipality || '', lat: +a.latitude, lon: +a.longitude });
    if (f && f.origin && f.destination) out = { ok: true, src: 'adsbdb', airports: [p(f.origin), p(f.destination)] };
  }
  const res = json(out, out.ok ? 600 : 120); ctx.waitUntil(caches.default.put(key, res.clone())); return res;
}

const TLE_GROUPS = new Set(['stations', 'amateur', 'weather', 'gps-ops', 'visual', 'starlink']);
async function tle(g, ctx) {
  if (!TLE_GROUPS.has(g)) return json({ ok: false, err: 'unknown group' }, 300);
  const fresh = new Request('https://gray-line.cache/tle/' + g), old = new Request('https://gray-line.cache/tle-old/' + g);
  const hit = await caches.default.match(fresh); if (hit) return hit;
  const mk = (body, age) => new Response(body, { headers: { ...CORS, 'Content-Type': 'text/plain', 'Cache-Control': `public, max-age=${age}` } });
  try {
    const r = await fetch(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=tle`, { headers: { 'User-Agent': 'GrayLine/1.0 (github.com/ccoo26/Gray-Line)' } });
    const t = r.ok ? await r.text() : '';
    if (r.ok && /^1 /m.test(t)) {
      ctx.waitUntil(caches.default.put(fresh, mk(t, 7200)));
      ctx.waitUntil(caches.default.put(old, mk(t, 7 * 86400)));
      return mk(t, 1800);
    }
  } catch (e) {}
  const stale = await caches.default.match(old);
  if (stale) { const t = await stale.text(); ctx.waitUntil(caches.default.put(fresh, mk(t, 1800))); return mk(t, 600); }
  return new Response('no data', { status: 503, headers: { ...CORS, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
}

async function adsbdb(path) {
  try { const r = await fetch('https://api.adsbdb.com/v0/' + path, { headers: { 'User-Agent': 'GrayLine/1.0' } }); if (!r.ok) return null; return (await r.json()).response || null; } catch (e) { return null; }
}
const ap = a => a ? { iata: a.iata_code || '', icao: a.icao_code || '', name: a.name || '', city: a.municipality || '', country: a.country_name || '' } : null;

async function info(cs, hex, ctx, origin) {
  const key = new Request(`${origin}/info?cs=${encodeURIComponent(cs)}&hex=${encodeURIComponent(hex)}`);
  const hit = await caches.default.match(key); if (hit) return hit;
  const out = { ok: true };
  if (/^[A-Z0-9]{2,8}$/.test(cs)) { const r = await adsbdb('callsign/' + cs); const f = r && r.flightroute; if (f) { out.flight = f.callsign_iata || f.callsign || cs; out.airline = f.airline ? f.airline.name : ''; out.from = ap(f.origin); out.to = ap(f.destination); } }
  if (/^[0-9a-f]{6}$/.test(hex)) { const r = await adsbdb('aircraft/' + hex); const a = r && r.aircraft; if (a) { out.type = [a.manufacturer, a.type].filter(Boolean).join(' '); out.reg = a.registration || ''; out.owner = a.registered_owner || ''; out.photo = a.url_photo_thumbnail || ''; } }
  const res = json(out, 86400); ctx.waitUntil(caches.default.put(key, res.clone())); return res;
}

async function fromOpenSky(b) {
  let u = 'https://opensky-network.org/api/states/all';
  if (b) u += `?lamin=${b[2]}&lomin=${b[0]}&lamax=${b[3]}&lomax=${b[1]}`;
  const r = await fetch(u, { headers: { 'User-Agent': 'GrayLine/1.0 (free world clock; github.com/ccoo26/Gray-Line)' } });
  if (!r.ok) throw new Error('OpenSky HTTP ' + r.status);
  const d = await r.json();
  const ac = (d.states || []).filter(s => !s[8] && s[5] != null && s[6] != null && s[9] > 30).map(s => [+s[5].toFixed(3), +s[6].toFixed(3), Math.round(s[9]), Math.round(s[10] || 0), s[0] || '', (s[1] || '').trim(), Math.round(s[7] ?? s[13] ?? 0), s[2] || '']);
  if (!ac.length) throw new Error('OpenSky empty');
  return ac;
}

async function fromRing(b) {
  const hubs = HUBS.filter(h => inBox(b && [b[0] - 5, b[1] + 5, b[2] - 5, b[3] + 5], h[1], h[0]));
  const seen = new Map();
  let calls = 0; // free plan allows 50 outbound requests per visit
  for (const [lat, lon] of hubs) {
    if (calls >= 45) break;
    for (const base of ['https://api.airplanes.live/v2/point', 'https://api.adsb.lol/v2/point']) {
      try {
        calls++;
        const r = await fetch(`${base}/${lat}/${lon}/250`, { headers: { 'User-Agent': 'GrayLine/1.0' } });
        if (!r.ok) continue;
        const d = await r.json();
        for (const p of d.ac || d.aircraft || []) if (p.lat != null && p.alt_baro !== 'ground' && p.gs > 60 && inBox(b, p.lon, p.lat))
          seen.set(p.hex, [+p.lon.toFixed(3), +p.lat.toFixed(3), Math.round(p.gs * 0.5144), Math.round(p.track || 0), p.hex || '', (p.flight || '').trim(), Math.round((+p.alt_baro || 0) * 0.3048), '']);
        break;
      } catch (e) {}
    }
    await sleep(1050); // stay under 1 request per second
  }
  if (!seen.size) throw new Error('ring empty');
  return [...seen.values()];
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === '/time') return new Response(JSON.stringify({ ms: Date.now() }), { headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (url.pathname === '/p') return pass(url.searchParams.get('u') || '', ctx);
    if (url.pathname === '/route') return route((url.searchParams.get('cs') || '').toUpperCase().trim(), +url.searchParams.get('lat'), +url.searchParams.get('lon'), ctx, url.origin);
    if (url.pathname === '/info') return info((url.searchParams.get('cs') || '').toUpperCase().trim(), (url.searchParams.get('hex') || '').toLowerCase().trim(), ctx, url.origin);
    if (url.pathname === '/tle') return tle((url.searchParams.get('g') || '').toLowerCase(), ctx);
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { ...CORS, 'Content-Type': 'text/plain' } });
    if (url.pathname !== '/flights') return json({ ok: true, info: 'Gray Line flight data. Use /flights?area=all' }, 300);
    const area = AREA[url.searchParams.get('area')] ? url.searchParams.get('area') : 'all';
    const cacheKey = new Request(`${url.origin}/flights?area=${area}`);
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    const b = AREA[area];
    let ac = null, src = '', err = [];
    try { ac = await fromOpenSky(b); src = 'opensky'; } catch (e) { err.push(String(e.message || e)); }
    if (!ac) { try { ac = await fromRing(b); src = 'airplanes.live/adsb.lol'; } catch (e) { err.push(String(e.message || e)); } }
    if (!ac) return json({ ok: false, err }, 30);
    const res = json({ ok: true, src, t: Math.floor(Date.now() / 1000), ac });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  }
};
