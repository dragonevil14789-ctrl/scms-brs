const express = require('express');
const fs = require('fs');
const path = require('path');
const { fromUrl } = require('geotiff');
const router = express.Router();
const { authRequired } = require('../middleware/authRequired');

// Primary: AWS Earth Search STAC (Element84 Open Data) + direct AWS S3 COG reads via geotiff
const AWS_STAC_URL = 'https://earth-search.aws.element84.com/v1/search';
const TITILER_XYZ_BASE = 'https://titiler.xyz';

// Secondary fallback: Microsoft Planetary Computer
const PC_STAC_URL = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const PC_POINT_URL = 'https://planetarycomputer.microsoft.com/api/data/v1/item/point';
const PC_MOSAIC_REGISTER_URL = 'https://planetarycomputer.microsoft.com/api/data/v1/mosaic/register';

// Guaranteed basemap fallback: ESA/EOX Sentinel-2 Cloudless 2025
const EOX_S2_TILE_URL =
  'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/GoogleMapsCompatible/{z}/{y}/{x}.jpg';

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';
const CACHE_FILE = path.join(__dirname, '..', '.satellite-cache.json');

// In-memory caches backed by disk persistence so server restarts stay instant
const sceneCache = new Map();   // key: rounded tile -> { expiresAt, value }
const ndviCache = new Map();    // key: lat,lng,sceneId -> { expiresAt, value }
const weatherCache = new Map(); // key: rounded lat,lng -> { expiresAt, value }
let latestLayerCache = null;    // { expiresAt, value }

const SCENE_TTL_MS = 6 * 60 * 60 * 1000;   // 6 hours (Sentinel-2 revisits every 5 days)
const NDVI_TTL_MS = 24 * 60 * 60 * 1000;   // 24 hours per scene pixel
const WEATHER_TTL_MS = 60 * 60 * 1000;     // 1 hour (Open-Meteo updates hourly)

let saveTimer = null;

function loadDiskCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed.sceneCache || {})) {
      if (v && v.expiresAt > now) sceneCache.set(k, v);
    }
    for (const [k, v] of Object.entries(parsed.ndviCache || {})) {
      if (v && v.expiresAt > now) ndviCache.set(k, v);
    }
    if (parsed.latestLayerCache && parsed.latestLayerCache.expiresAt > now && parsed.latestLayerCache.value?.version === 2) {
      latestLayerCache = parsed.latestLayerCache;
    }
  } catch {
    // Ignore corrupt cache file
  }
}

function pruneExpired(map, maxEntries = 3000) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || now > v.expiresAt) map.delete(k);
  }
  while (map.size > maxEntries) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

let isWritingCache = false;
function scheduleDiskCacheSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (isWritingCache) return;
    isWritingCache = true;
    try {
      pruneExpired(sceneCache, 500);
      pruneExpired(ndviCache, 3000);
      const payload = {
        sceneCache: Object.fromEntries(sceneCache),
        ndviCache: Object.fromEntries(ndviCache),
        latestLayerCache,
      };
      const tmpFile = `${CACHE_FILE}.tmp`;
      await fs.promises.writeFile(tmpFile, JSON.stringify(payload), 'utf8');
      await fs.promises.rename(tmpFile, CACHE_FILE);
    } catch {
      // Ignore disk write error on ephemeral filesystems
    } finally {
      isWritingCache = false;
    }
  }, 1500);
}

loadDiskCache();

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(map, key, value, ttlMs, persist = false) {
  if (map.size > 20000) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (persist) scheduleDiskCacheSave();
}

// Standard WGS84 (lat, lon) -> UTM Northern Hemisphere (EPSG:326xx) projection
function latLonToUtm(lat, lon, zone) {
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const k0 = 0.9996;
  const e2 = 2 * f - f * f;
  const ep2 = e2 / (1 - e2);

  const phi = (lat * Math.PI) / 180;
  const lam = (lon * Math.PI) / 180;
  const lam0 = (((zone - 1) * 6 - 180 + 3) * Math.PI) / 180;

  const sinP = Math.sin(phi);
  const cosP = Math.cos(phi);
  const tanP = Math.tan(phi);

  const N = a / Math.sqrt(1 - e2 * sinP * sinP);
  const T = tanP * tanP;
  const C = ep2 * cosP * cosP;
  const A = cosP * (lam - lam0);

  const M =
    a *
    ((1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 * e2 * e2) / 256) * phi -
      ((3 * e2) / 8 + (3 * e2 * e2) / 32 + (45 * e2 * e2 * e2) / 1024) * Math.sin(2 * phi) +
      ((15 * e2 * e2) / 256 + (45 * e2 * e2 * e2) / 1024) * Math.sin(4 * phi) -
      ((35 * e2 * e2 * e2) / 3072) * Math.sin(6 * phi));

  const easting =
    500000 +
    k0 *
      N *
      (A +
        ((1 - T + C) * A * A * A) / 6 +
        ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5)) / 120);

  const northing =
    k0 *
    (M +
      N *
        tanP *
        ((A * A) / 2 +
          ((5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4)) / 24 +
          ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6)) / 720));

  return { easting, northing };
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 15000, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        Accept: 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        ...(options.headers || {}),
      };
      const res = await fetch(url, { ...options, headers, signal: controller.signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const text = await res.text();
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (err?.status === 429) break;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

function classifyNdvi(ndvi) {
  if (ndvi === null || ndvi === undefined) {
    return { label: 'ไม่พบข้อมูล', color: '#94a3b8' };
  }
  if (ndvi >= 0.65) return { label: 'สมบูรณ์ดีมาก', color: '#10b981' };
  if (ndvi >= 0.45) return { label: 'ปานกลาง', color: '#84cc16' };
  if (ndvi >= 0.30) return { label: 'เฝ้าระวัง/ขาดปุ๋ย', color: '#f59e0b' };
  return { label: 'วิกฤต/ดินโล่งหรือเพิ่งตัด', color: '#ef4444' };
}

function classifyMoisture(pct) {
  if (pct === null || pct === undefined) {
    return { label: 'ไม่พบข้อมูล', color: '#94a3b8' };
  }
  if (pct >= 70) return { label: 'ชุ่มชื้นดี', color: '#0ea5e9' };
  if (pct >= 45) return { label: 'ปานกลาง', color: '#eab308' };
  return { label: 'เสี่ยงแล้ง/ขาดน้ำ', color: '#f97316' };
}

async function findLatestSentinel2SceneAws(lat, lng) {
  const queryCloud = async (maxCloud) => {
    const data = await fetchJsonWithTimeout(
      AWS_STAC_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collections: ['sentinel-2-l2a'],
          intersects: { type: 'Point', coordinates: [lng, lat] },
          query: { 'eo:cloud_cover': { lt: maxCloud } },
          sortby: [{ field: 'properties.datetime', direction: 'desc' }],
          limit: 6,
        }),
      },
      15000,
      2
    );
    const feats = data.features || [];
    // Prefer full-coverage scenes (low nodata edge %) over clipped swath edges
    return (
      feats.find((f) => Number(f.properties?.['s2:nodata_pixel_percentage'] ?? 0) < 15) ||
      feats.find((f) => Number(f.properties?.['s2:nodata_pixel_percentage'] ?? 0) < 40) ||
      feats[0] ||
      null
    );
  };

  let feat = await queryCloud(25);
  if (!feat) feat = await queryCloud(65);
  if (!feat) return null;

  return {
    provider: 'aws',
    id: feat.id,
    datetime: feat.properties?.datetime || null,
    platform: feat.properties?.platform || 'sentinel-2',
    cloudCover: feat.properties?.['eo:cloud_cover'] != null
      ? Math.round(Number(feat.properties['eo:cloud_cover']) * 10) / 10
      : null,
    bbox: Array.isArray(feat.bbox) && feat.bbox.length === 4 ? feat.bbox : null,
    assets: {
      red: feat.assets?.red?.href || null,
      nir: feat.assets?.nir?.href || null,
      swir16: feat.assets?.swir16?.href || null,
      visual: feat.assets?.visual?.href || null,
    },
  };
}

async function findLatestSentinel2ScenePc(lat, lng) {
  const queryCloud = async (maxCloud) => {
    const data = await fetchJsonWithTimeout(
      PC_STAC_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collections: ['sentinel-2-l2a'],
          intersects: { type: 'Point', coordinates: [lng, lat] },
          query: { 'eo:cloud_cover': { lt: maxCloud } },
          sortby: [{ field: 'properties.datetime', direction: 'desc' }],
          limit: 6,
        }),
      },
      12000,
      1
    );
    const feats = data.features || [];
    // Prefer full-coverage scenes (low nodata edge %) over clipped swath edges
    return (
      feats.find((f) => Number(f.properties?.['s2:nodata_pixel_percentage'] ?? 0) < 15) ||
      feats.find((f) => Number(f.properties?.['s2:nodata_pixel_percentage'] ?? 0) < 40) ||
      feats[0] ||
      null
    );
  };

  let feat = await queryCloud(25);
  if (!feat) feat = await queryCloud(65);
  if (!feat) return null;

  const baselineRaw = parseFloat(feat.properties?.['s2:processing_baseline'] || '4.0');
  return {
    provider: 'pc',
    id: feat.id,
    datetime: feat.properties?.datetime || null,
    platform: feat.properties?.platform || 'sentinel-2',
    cloudCover: feat.properties?.['eo:cloud_cover'] != null
      ? Math.round(Number(feat.properties['eo:cloud_cover']) * 10) / 10
      : null,
    processingBaseline: Number.isFinite(baselineRaw) ? baselineRaw : 4.0,
  };
}

async function findLatestSentinel2Scene(lat, lng) {
  // ~22km grid key so nearby plots reuse one STAC search
  const key = `${Math.round(lat / 0.2)}_${Math.round(lng / 0.2)}`;
  const cached = getCached(sceneCache, key);
  if (cached) return cached;

  let scene = null;
  try {
    scene = await findLatestSentinel2SceneAws(lat, lng);
  } catch (err) {
    console.warn('[satellite] AWS Earth Search STAC failed, falling back to Planetary Computer:', err.message);
  }

  if (!scene) {
    try {
      scene = await findLatestSentinel2ScenePc(lat, lng);
    } catch (err) {
      console.warn('[satellite] Planetary Computer STAC failed:', err.message);
    }
  }

  if (scene) {
    setCached(sceneCache, key, scene, SCENE_TTL_MS, true);
  }
  return scene;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

const cogMetaCache = new Map(); // assetUrl -> { zone, imgBbox }

async function readCogBandWithRetry(url, bbox, width, height, retries = 1, existingTif = null) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const tif = attempt === 0 && existingTif ? existingTif : await withTimeout(fromUrl(url), 12000, 'COG fromUrl');
      const [raster] = await withTimeout(tif.readRasters({ bbox, width, height }), 12000, 'COG readRasters');
      return raster;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

async function readCogMetaWithRetry(url, retries = 1) {
  const cached = cogMetaCache.get(url);
  if (cached) return { ...cached, tif: null };

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const tif = await withTimeout(fromUrl(url), 12000, 'COG meta fromUrl');
      const img = await withTimeout(tif.getImage(), 12000, 'COG getImage');
      const geoKeys = img.getGeoKeys();
      const epsg = geoKeys?.ProjectedCSTypeGeoKey;
      const zone = epsg >= 32601 && epsg <= 32660 ? epsg - 32600 : 48;
      const meta = { zone, imgBbox: img.getBoundingBox() };
      if (cogMetaCache.size > 100) cogMetaCache.clear();
      cogMetaCache.set(url, meta);
      return { ...meta, tif };
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

// High-speed direct AWS S3 COG batch reader: reads B04/B08/B11 in parallel once per scene (~1-2s!)
async function fetchRealSentinel2BatchAws(scene, plots) {
  const out = new Map(); // plot_id -> satResult
  if (!scene?.assets?.red || !scene?.assets?.nir || !plots.length) return out;

  const { zone, imgBbox, tif: redTif } = await readCogMetaWithRetry(scene.assets.red);
  const [imgMinX, imgMinY, imgMaxX, imgMaxY] = imgBbox;

  const projected = plots
    .map((p) => {
      const utm = latLonToUtm(p.lat, p.lng, zone);
      return { ...p, ...utm };
    })
    .filter(
      (u) =>
        u.easting >= imgMinX &&
        u.easting <= imgMaxX &&
        u.northing >= imgMinY &&
        u.northing <= imgMaxY
    );

  if (!projected.length) return out;

  const minX = Math.max(imgMinX, Math.min(...projected.map((u) => u.easting)) - 40);
  const maxX = Math.min(imgMaxX, Math.max(...projected.map((u) => u.easting)) + 40);
  const minY = Math.max(imgMinY, Math.min(...projected.map((u) => u.northing)) - 40);
  const maxY = Math.min(imgMaxY, Math.max(...projected.map((u) => u.northing)) + 40);

  const bbox = [minX, minY, maxX, maxY];
  // 160x160 overview window keeps AWS S3 COG reads super snappy (~1-2s) while preserving per-plot fidelity
  const width = Math.min(160, Math.max(16, Math.round((maxX - minX) / 50)));
  const height = Math.min(160, Math.max(16, Math.round((maxY - minY) / 50)));

  // Read B04, B08, B11 IN PARALLEL (reusing the already-opened Red COG handle) -> ~3x faster!
  const [rasR, rasN, rasS] = await Promise.all([
    readCogBandWithRetry(scene.assets.red, bbox, width, height, 1, redTif),
    readCogBandWithRetry(scene.assets.nir, bbox, width, height, 1),
    scene.assets.swir16
      ? readCogBandWithRetry(scene.assets.swir16, bbox, width, height, 1).catch(() => null)
      : Promise.resolve(null),
  ]);

  for (const u of projected) {
    const px = Math.min(width - 1, Math.max(0, Math.floor(((u.easting - minX) / (maxX - minX)) * width)));
    const py = Math.min(height - 1, Math.max(0, Math.floor(((maxY - u.northing) / (maxY - minY)) * height)));
    const idx = py * width + px;

    const rRaw = Number(rasR[idx]);
    const nRaw = Number(rasN[idx]);
    if (!Number.isFinite(rRaw) || !Number.isFinite(nRaw) || (rRaw === 0 && nRaw === 0)) continue;

    const red = Math.max(0, rRaw / 10000);
    const nir = Math.max(0, nRaw / 10000);
    const swir = rasS && Number.isFinite(Number(rasS[idx])) && Number(rasS[idx]) > 0
      ? Math.max(0, Number(rasS[idx]) / 10000)
      : null;

    const ndviRaw = nir + red > 0 ? (nir - red) / (nir + red) : 0;
    const ndmiRaw = swir !== null && nir + swir > 0 ? (nir - swir) / (nir + swir) : null;

    const ndvi = Math.max(-1, Math.min(1, Number(ndviRaw.toFixed(2))));
    const ndmi = ndmiRaw !== null ? Math.max(-1, Math.min(1, Number(ndmiRaw.toFixed(2)))) : null;
    const ndviClass = classifyNdvi(ndvi);

    const satData = {
      ndvi,
      ndviLabel: ndviClass.label,
      ndviColor: ndviClass.color,
      ndmi,
      satelliteDate: scene.datetime,
      satellitePlatform: String(scene.platform || 'Sentinel-2').toUpperCase(),
      cloudCoverPct: scene.cloudCover,
      sceneId: scene.id,
      source: 'ESA Sentinel-2 L2A (AWS Earth Search)',
    };

    const ptKey = `${u.lat.toFixed(5)}_${u.lng.toFixed(5)}_${scene.id}`;
    setCached(ndviCache, ptKey, satData, NDVI_TTL_MS, true);
    out.set(String(u.plot_id), satData);
  }

  return out;
}

async function fetchAwsBandValue(cogUrl, lat, lng) {
  if (!cogUrl) return null;
  const url = `${TITILER_XYZ_BASE}/cog/point/${lng},${lat}?url=${encodeURIComponent(cogUrl)}`;
  const data = await fetchJsonWithTimeout(url, {}, 15000, 1);
  const val = Array.isArray(data?.values) ? Number(data.values[0]) : NaN;
  return Number.isFinite(val) ? val : null;
}

async function fetchRealSentinel2Point(lat, lng) {
  const scene = await findLatestSentinel2Scene(lat, lng);
  if (!scene) return null;

  const ptKey = `${lat.toFixed(5)}_${lng.toFixed(5)}_${scene.id}`;
  const cached = getCached(ndviCache, ptKey);
  if (cached) return cached;

  let red = null;
  let nir = null;
  let swir = null;
  let sourceLabel = 'ESA Sentinel-2 L2A (AWS Earth Search)';

  if (scene.provider === 'aws' && scene.assets?.red && scene.assets?.nir) {
    try {
      const [rRaw, nRaw, sRaw] = await Promise.all([
        fetchAwsBandValue(scene.assets.red, lat, lng),
        fetchAwsBandValue(scene.assets.nir, lat, lng),
        scene.assets.swir16 ? fetchAwsBandValue(scene.assets.swir16, lat, lng).catch(() => null) : Promise.resolve(null),
      ]);
      if (rRaw !== null && nRaw !== null && !(rRaw === 0 && nRaw === 0)) {
        red = Math.max(0, rRaw / 10000);
        nir = Math.max(0, nRaw / 10000);
        swir = sRaw !== null ? Math.max(0, sRaw / 10000) : null;
      }
    } catch {
      // Fallback to direct COG read for this single point
      const batchMap = await fetchRealSentinel2BatchAws(scene, [{ plot_id: '_single', lat, lng }]);
      if (batchMap.has('_single')) return batchMap.get('_single');
    }
  } else {
    const url = `${PC_POINT_URL}/${lng},${lat}?collection=sentinel-2-l2a&item=${encodeURIComponent(scene.id)}&assets=B04&assets=B08&assets=B11`;
    const data = await fetchJsonWithTimeout(url, {}, 15000, 1);
    const values = data?.values;
    if (!Array.isArray(values) || values.length < 3) return null;
    const offset = (scene.processingBaseline ?? 4.0) >= 4.0 ? 1000 : 0;
    red = Math.max(0, (Number(values[0]) - offset) / 10000);
    nir = Math.max(0, (Number(values[1]) - offset) / 10000);
    swir = Math.max(0, (Number(values[2]) - offset) / 10000);
    sourceLabel = 'ESA Sentinel-2 L2A (Planetary Computer)';
  }

  if (red === null || nir === null) return null;

  const ndviRaw = nir + red > 0 ? (nir - red) / (nir + red) : 0;
  const ndmiRaw = swir !== null && nir + swir > 0 ? (nir - swir) / (nir + swir) : null;

  const ndvi = Math.max(-1, Math.min(1, Number(ndviRaw.toFixed(2))));
  const ndmi = ndmiRaw !== null ? Math.max(-1, Math.min(1, Number(ndmiRaw.toFixed(2)))) : null;
  const ndviClass = classifyNdvi(ndvi);

  const result = {
    ndvi,
    ndviLabel: ndviClass.label,
    ndviColor: ndviClass.color,
    ndmi,
    satelliteDate: scene.datetime,
    satellitePlatform: String(scene.platform || 'Sentinel-2').toUpperCase(),
    cloudCoverPct: scene.cloudCover,
    sceneId: scene.id,
    source: sourceLabel,
  };

  setCached(ndviCache, ptKey, result, NDVI_TTL_MS, true);
  return result;
}

function parseOpenMeteoResponseItem(data) {
  const times = data?.hourly?.time || [];
  const currentTime = data?.current?.time || '';
  const currentHourPrefix = currentTime ? currentTime.slice(0, 13) : '';
  let idx = times.findIndex((t) => String(t).startsWith(currentHourPrefix));
  if (idx < 0) idx = Math.max(0, times.length - 1);

  const sm3to9 = data?.hourly?.soil_moisture_3_to_9cm?.[idx];
  const sm9to27 = data?.hourly?.soil_moisture_9_to_27cm?.[idx];
  const sm0to1 = data?.hourly?.soil_moisture_0_to_1cm?.[idx];
  const et0 = data?.hourly?.et0_fao_evapotranspiration?.[idx];

  const validVals = [sm3to9, sm9to27, sm0to1].filter((v) => typeof v === 'number' && Number.isFinite(v));
  let vwc = null;
  if (typeof sm3to9 === 'number' && typeof sm9to27 === 'number') {
    vwc = Number(((sm3to9 * 0.45) + (sm9to27 * 0.55)).toFixed(3));
  } else if (validVals.length) {
    vwc = Number((validVals.reduce((a, b) => a + b, 0) / validVals.length).toFixed(3));
  }

  const moisturePct = vwc !== null ? Math.max(0, Math.min(100, Math.round((vwc / 0.45) * 100))) : null;
  const moistureClass = classifyMoisture(moisturePct);

  return {
    moisturePct,
    moistureLabel: moistureClass.label,
    moistureColor: moistureClass.color,
    soilMoistureVwc: vwc,
    temperatureC: data?.current?.temperature_2m ?? null,
    relativeHumidityPct: data?.current?.relative_humidity_2m ?? null,
    precipitationMm: data?.current?.precipitation ?? null,
    et0Mm: typeof et0 === 'number' ? Number(et0.toFixed(2)) : null,
    weatherTime: currentTime || times[idx] || null,
    weatherSource: 'Open-Meteo (ECMWF/GFS Real-time)',
  };
}

// Multi-coordinate Open-Meteo fetcher: fetches up to 40 unique ~2km grid cells in ONE HTTP request!
async function fetchRealOpenMeteoGridBatch(plots) {
  const uniqueCells = new Map(); // gridKey -> { lat, lng }
  for (const p of plots) {
    const key = `${p.lat.toFixed(2)}_${p.lng.toFixed(2)}`;
    if (!getCached(weatherCache, key) && !uniqueCells.has(key)) {
      uniqueCells.set(key, { lat: Number(p.lat.toFixed(2)), lng: Number(p.lng.toFixed(2)) });
    }
  }

  const entries = Array.from(uniqueCells.entries());
  const chunkSize = 40;
  for (let i = 0; i < entries.length; i += chunkSize) {
    const chunk = entries.slice(i, i + chunkSize);
    const lats = chunk.map(([, c]) => c.lat).join(',');
    const lngs = chunk.map(([, c]) => c.lng).join(',');
    const url =
      `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lngs}` +
      `&current=temperature_2m,relative_humidity_2m,precipitation` +
      `&hourly=soil_moisture_0_to_1cm,soil_moisture_1_to_3cm,soil_moisture_3_to_9cm,soil_moisture_9_to_27cm,et0_fao_evapotranspiration` +
      `&timezone=Asia%2FBangkok&forecast_days=1`;

    try {
      const raw = await fetchJsonWithTimeout(url, {}, 12000, 1);
      const list = Array.isArray(raw) ? raw : [raw];
      chunk.forEach(([key], idx) => {
        if (list[idx]) {
          const parsed = parseOpenMeteoResponseItem(list[idx]);
          setCached(weatherCache, key, parsed, WEATHER_TTL_MS, false);
        }
      });
    } catch (err) {
      console.warn('[satellite] Open-Meteo batch chunk failed:', err.message);
    }
  }
}

async function fetchRealOpenMeteoSoil(lat, lng) {
  const key = `${lat.toFixed(2)}_${lng.toFixed(2)}`;
  const cached = getCached(weatherCache, key);
  if (cached) return cached;

  await fetchRealOpenMeteoGridBatch([{ lat, lng }]);
  return getCached(weatherCache, key);
}

function combineTelemetry(lat, lng, sat, weather) {
  return {
    lat,
    lng,
    live: !!(sat || weather),
    ndvi: sat?.ndvi ?? null,
    ndviLabel: sat?.ndviLabel ?? 'ไม่พบข้อมูลดาวเทียม',
    ndviColor: sat?.ndviColor ?? '#94a3b8',
    ndmi: sat?.ndmi ?? null,
    satelliteDate: sat?.satelliteDate ?? null,
    satellitePlatform: sat?.satellitePlatform ?? null,
    cloudCoverPct: sat?.cloudCoverPct ?? null,
    satelliteSource: sat?.source ?? null,
    moisturePct: weather?.moisturePct ?? null,
    moistureLabel: weather?.moistureLabel ?? 'ไม่พบข้อมูลความชื้น',
    moistureColor: weather?.moistureColor ?? '#94a3b8',
    soilMoistureVwc: weather?.soilMoistureVwc ?? null,
    temperatureC: weather?.temperatureC ?? null,
    relativeHumidityPct: weather?.relativeHumidityPct ?? null,
    precipitationMm: weather?.precipitationMm ?? null,
    et0Mm: weather?.et0Mm ?? null,
    weatherTime: weather?.weatherTime ?? null,
    weatherSource: weather?.weatherSource ?? null,
  };
}

// Single-point live lookup: GET /api/satellite/point?lat=15.10&lng=103.18
router.get('/satellite/point', authRequired, async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'พิกัด lat/lng ไม่ถูกต้อง' });
    }
    const [satResult, weatherResult] = await Promise.allSettled([
      fetchRealSentinel2Point(lat, lng),
      fetchRealOpenMeteoSoil(lat, lng),
    ]);
    const sat = satResult.status === 'fulfilled' ? satResult.value : null;
    const weather = weatherResult.status === 'fulfilled' ? weatherResult.value : null;
    res.json(combineTelemetry(lat, lng, sat, weather));
  } catch (err) {
    next(err);
  }
});

// High-speed bulk lookup for up to 5,000 plots: POST /api/satellite/batch { plots: [{ plot_id, lat, lng }], refresh?: boolean }
router.post('/satellite/batch', authRequired, async (req, res, next) => {
  try {
    const forceRefresh = req.body?.refresh === true || req.query.refresh === '1' || req.query.refresh === 'true';
    const rawPlots = Array.isArray(req.body?.plots) ? req.body.plots : [];
    const validPlots = rawPlots
      .map((p) => ({
        plot_id: p.plot_id,
        lat: Number(p.lat),
        lng: Number(p.lng),
      }))
      .filter((p) => p.plot_id != null && Number.isFinite(p.lat) && Number.isFinite(p.lng))
      .slice(0, 5000);

    if (!validPlots.length) {
      return res.json({ data: {}, count: 0 });
    }

    if (forceRefresh) {
      for (const p of validPlots) {
        weatherCache.delete(`${p.lat.toFixed(2)}_${p.lng.toFixed(2)}`);
        sceneCache.delete(`${Math.round(p.lat / 0.2)}_${Math.round(p.lng / 0.2)}`);
      }
    }

    // 1) Fetch Open-Meteo multi-coordinate soil moisture for ALL plots in parallel with Sentinel-2 COG read
    const weatherPromise = fetchRealOpenMeteoGridBatch(validPlots);

    // 2) Resolve Sentinel-2 scene(s) covering these plots (grouped by ~22km tile)
    const tileBuckets = new Map();
    for (const p of validPlots) {
      const tileKey = `${Math.round(p.lat / 0.2)}_${Math.round(p.lng / 0.2)}`;
      if (!tileBuckets.has(tileKey)) tileBuckets.set(tileKey, []);
      tileBuckets.get(tileKey).push(p);
    }

    // Look up scene per unique ~22km tile IN PARALLEL
    const sceneByTile = new Map();
    await Promise.all(
      Array.from(tileBuckets.entries()).map(async ([tileKey, bucketPlots]) => {
        const rep = bucketPlots[0];
        try {
          const scene = await findLatestSentinel2Scene(rep.lat, rep.lng);
          if (scene) sceneByTile.set(tileKey, scene);
        } catch {
          // Ignore single tile lookup failure
        }
      })
    );

    // Group uncached plots by exact Sentinel-2 scene ID so each scene COG is read ONLY ONCE
    const satByPlotId = new Map();
    const uncachedByScene = new Map(); // sceneId -> { scene, plots: [] }

    for (const [tileKey, bucketPlots] of tileBuckets.entries()) {
      const scene = sceneByTile.get(tileKey);
      if (!scene) continue;
      for (const p of bucketPlots) {
        const ptKey = `${p.lat.toFixed(5)}_${p.lng.toFixed(5)}_${scene.id}`;
        const cachedSat = getCached(ndviCache, ptKey);
        if (cachedSat) {
          satByPlotId.set(String(p.plot_id), cachedSat);
        } else {
          if (!uncachedByScene.has(scene.id)) {
            uncachedByScene.set(scene.id, { scene, plots: [] });
          }
          uncachedByScene.get(scene.id).plots.push(p);
        }
      }
    }

    // Read all needed AWS Sentinel-2 COG scenes IN PARALLEL
    await Promise.all(
      Array.from(uncachedByScene.values()).map(async ({ scene, plots: scenePlots }) => {
        if (scene.provider === 'aws' && scene.assets?.red && scene.assets?.nir) {
          try {
            const batchSat = await fetchRealSentinel2BatchAws(scene, scenePlots);
            for (const [pid, satVal] of batchSat.entries()) {
              satByPlotId.set(pid, satVal);
            }
          } catch (err) {
            console.warn(`[satellite] Direct AWS COG batch failed for ${scene.id}:`, err.message);
          }
        }
      })
    );

    // Gap-fill pass: Buriram (especially Ban Dan) straddles MGRS tiles 48PTB (West) & 48PUB (East).
    // Any plot whose bucket picked the adjacent tile (so it landed outside imgBbox or on a 0/0 edge)
    // gets tried against the OTHER cached scene(s) — 100% coverage & 0ms on warm cache!
    const missingPlots = validPlots.filter((p) => !satByPlotId.has(String(p.plot_id)));
    if (missingPlots.length > 0) {
      const candidateScenes = new Map();
      for (const s of sceneByTile.values()) {
        if (s?.assets?.red && s?.assets?.nir) candidateScenes.set(s.id, s);
      }
      const [westFallback, eastFallback] = await Promise.all([
        findLatestSentinel2Scene(15.10, 103.05).catch(() => null),
        findLatestSentinel2Scene(15.10, 103.40).catch(() => null),
      ]);
      for (const s of [westFallback, eastFallback]) {
        if (s?.assets?.red && s?.assets?.nir) candidateScenes.set(s.id, s);
      }

      // Track which scene each plot already tried in pass 1 so we only try OTHER scenes
      const triedSceneByPlotId = new Map();
      for (const [tileKey, bucketPlots] of tileBuckets.entries()) {
        const sc = sceneByTile.get(tileKey);
        if (!sc) continue;
        for (const p of bucketPlots) triedSceneByPlotId.set(String(p.plot_id), sc.id);
      }

      await Promise.all(
        Array.from(candidateScenes.values()).map(async (scene) => {
          const toCheck = missingPlots.filter(
            (p) => !satByPlotId.has(String(p.plot_id)) && triedSceneByPlotId.get(String(p.plot_id)) !== scene.id
          );
          if (!toCheck.length) return;
          const toRead = [];
          for (const p of toCheck) {
            const ptKey = `${p.lat.toFixed(5)}_${p.lng.toFixed(5)}_${scene.id}`;
            const cachedSat = getCached(ndviCache, ptKey);
            if (cachedSat) {
              satByPlotId.set(String(p.plot_id), cachedSat);
            } else {
              toRead.push(p);
            }
          }
          if (!toRead.length) return;
          try {
            const batchSat = await fetchRealSentinel2BatchAws(scene, toRead);
            for (const [pid, satVal] of batchSat.entries()) {
              if (!satByPlotId.has(pid)) satByPlotId.set(pid, satVal);
            }
          } catch (err) {
            console.warn(`[satellite] Secondary gap-fill COG failed for ${scene.id}:`, err.message);
          }
        })
      );
    }

    await weatherPromise;

    const results = {};
    let satMeta = null;
    let weatherMeta = null;

    for (const p of validPlots) {
      const sat = satByPlotId.get(String(p.plot_id)) || null;
      const wKey = `${p.lat.toFixed(2)}_${p.lng.toFixed(2)}`;
      const weather = getCached(weatherCache, wKey);
      const combined = combineTelemetry(p.lat, p.lng, sat, weather);
      results[String(p.plot_id)] = combined;
      if (!satMeta && combined.satelliteDate) satMeta = combined;
      if (!weatherMeta && combined.weatherTime) weatherMeta = combined;
    }

    res.json({
      data: results,
      count: Object.keys(results).length,
      meta: {
        satelliteDate: satMeta?.satelliteDate || null,
        satellitePlatform: satMeta?.satellitePlatform || null,
        cloudCoverPct: satMeta?.cloudCoverPct ?? null,
        weatherTime: weatherMeta?.weatherTime || null,
        fetchedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
});

// Latest Buriram Sentinel-2 True-Color (RGB) tile layer: GET /api/satellite/latest-layer
// Combines EOX Sentinel-2 Cloudless underlay + BOTH West (48PTB) & East (48PUB) live AWS Sentinel-2 L2A COGs so the entire viewport is 100% seamless with zero black/gray edges!
router.get('/satellite/latest-layer', authRequired, async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  if (!forceRefresh && latestLayerCache && Date.now() < latestLayerCache.expiresAt && latestLayerCache.value?.version === 2) {
    return res.json({
      ...latestLayerCache.value,
      fetchedAt: latestLayerCache.value.fetchedAt || new Date().toISOString(),
      checkedAt: new Date().toISOString(),
    });
  }

  let payload = null;

  // Priority 1: AWS Earth Search latest Sentinel-2 L2A True-Color COGs (West 48PTB + East 48PUB)
  try {
    const [westScene, eastScene] = await Promise.all([
      findLatestSentinel2SceneAws(15.10, 103.05).catch(() => null),
      findLatestSentinel2SceneAws(15.10, 103.40).catch(() => null),
    ]);

    const seenIds = new Set();
    const tileLayers = [];
    for (const sc of [westScene, eastScene]) {
      if (!sc || !sc.assets?.visual || seenIds.has(sc.id)) continue;
      seenIds.add(sc.id);
      const b = sc.bbox;
      tileLayers.push({
        sceneId: sc.id,
        url: `${TITILER_XYZ_BASE}/cog/tiles/WebMercatorQuad/{z}/{x}/{y}.png?url=${encodeURIComponent(sc.assets.visual)}&resampling=bilinear&nodata=0`,
        bounds: b ? [[b[1], b[0]], [b[3], b[2]]] : null,
      });
    }

    const primary = westScene || eastScene;
    if (tileLayers.length > 0 && primary) {
      payload = {
        version: 2,
        sceneId: primary.id,
        tileUrl: tileLayers[0].url,
        underlayUrl: EOX_S2_TILE_URL,
        tileLayers,
        latestDate: primary.datetime || null,
        platform: String(primary.platform || 'SENTINEL-2').toUpperCase(),
        cloudCoverPct: primary.cloudCover ?? null,
        minZoom: 8,
        maxNativeZoom: 15,
        maxZoom: 20,
        source: 'ESA Sentinel-2 L2A True-Color (AWS Earth Search)',
      };
    }
  } catch (err) {
    console.warn('[satellite] AWS latest-layer failed, trying Planetary Computer:', err.message);
  }

  // Priority 2: Microsoft Planetary Computer Mosaic
  if (!payload) {
    try {
      const buriramBbox = [102.4, 14.1, 103.7, 15.8];
      const startDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const [mosaicRes, latestScene] = await Promise.all([
        fetchJsonWithTimeout(
          PC_MOSAIC_REGISTER_URL,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              collections: ['sentinel-2-l2a'],
              bbox: buriramBbox,
              datetime: `${startDate}/..`,
              query: { 'eo:cloud_cover': { lt: 25 } },
              sortby: [{ field: 'properties.datetime', direction: 'desc' }],
            }),
          },
          12000,
          0
        ),
        findLatestSentinel2ScenePc(15.10, 103.18).catch(() => null),
      ]);

      if (mosaicRes?.searchid) {
        const pcUrl = `https://planetarycomputer.microsoft.com/api/data/v1/mosaic/${encodeURIComponent(mosaicRes.searchid)}/tiles/WebMercatorQuad/{z}/{x}/{y}@2x?collection=sentinel-2-l2a&assets=visual&asset_bidx=visual%7C1,2,3&resampling=bilinear`;
        payload = {
          version: 2,
          searchId: mosaicRes.searchid,
          tileUrl: pcUrl,
          underlayUrl: EOX_S2_TILE_URL,
          tileLayers: [{ url: pcUrl, bounds: null }],
          latestDate: latestScene?.datetime || null,
          platform: latestScene?.platform ? String(latestScene.platform).toUpperCase() : 'SENTINEL-2',
          cloudCoverPct: latestScene?.cloudCover ?? null,
          minZoom: 8,
          maxNativeZoom: 16,
          maxZoom: 20,
          source: 'ESA Sentinel-2 L2A True-Color (Planetary Computer)',
        };
      }
    } catch (err) {
      console.warn('[satellite] Planetary Computer latest-layer failed, falling back to EOX:', err.message);
    }
  }

  // Priority 3: Guaranteed ESA/EOX Sentinel-2 Cloudless 2025
  if (!payload) {
    payload = {
      version: 2,
      tileUrl: EOX_S2_TILE_URL,
      underlayUrl: EOX_S2_TILE_URL,
      tileLayers: [],
      latestDate: null,
      platform: 'SENTINEL-2 CLOUDLESS 2025',
      cloudCoverPct: 0,
      minZoom: 5,
      maxNativeZoom: 14,
      maxZoom: 20,
      source: 'ESA Sentinel-2 Cloudless 2025 (EOX)',
    };
  }

  // Attach real-time fetch timestamp (UTC ISO; rendered as Asia/Bangkok in UI)
  const nowIso = new Date().toISOString();
  payload.fetchedAt = nowIso;
  payload.checkedAt = nowIso;

  // Use a short 5-min TTL when degraded to EOX fallback so real Sentinel-2 recovers quickly
  const isDegradedFallback = !payload.latestDate;
  const cacheTtl = isDegradedFallback ? 5 * 60 * 1000 : SCENE_TTL_MS;
  latestLayerCache = { value: payload, expiresAt: Date.now() + cacheTtl };
  if (!isDegradedFallback) scheduleDiskCacheSave();
  res.json(payload);
});

module.exports = router;
