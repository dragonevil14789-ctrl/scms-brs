import {
  Component, signal, computed, OnDestroy, AfterViewInit,
  ViewChild, ElementRef, NgZone, inject
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute } from '@angular/router';
import { PlotService } from '../../services/api/plot.service';
import { FarmerService } from '../../services/api/farmer.service';
import { AuthService } from '../../services/api/auth.service';
import { MapPlot } from '../../models/api.models';

declare const L: any;

/** กรอบพิกัดคร่าวๆ ของประเทศไทย ใช้คัดค่าเพี้ยนออก */
const TH_BOUNDS = { minLat: 5.5, maxLat: 20.5, minLng: 97.3, maxLng: 105.7 };

@Component({
  imports: [CommonModule, FormsModule],
  selector: 'app-map',
  styleUrl: './map.scss',
  templateUrl: './map.html',
  standalone: true,
})
export class MapView implements AfterViewInit, OnDestroy {
  @ViewChild('mapEl', { static: true }) mapEl!: ElementRef<HTMLDivElement>;

  private zone = inject(NgZone);
  private plotService = inject(PlotService);
  private farmerService = inject(FarmerService);
  private authService = inject(AuthService);
  private route = inject(ActivatedRoute);
  private plotsRequestToken = 0;
  private filtersRequestToken = 0;

  plots = signal<MapPlot[]>([]);
  zones = signal<string[]>([]);
  districts = signal<string[]>([]);
  subdistricts = signal<string[]>([]);
  caneTypes = signal<string[]>([]);
  isLoading = signal(true);
  error = signal<string | null>(null);
  visibleCount = signal(0);
  skippedCount = signal(0);
  viewMode = signal<'standard' | 'ndvi' | 'water'>('standard');
  isLoadingTelemetry = signal(false);
  telemetryMap = signal<Record<string, any>>({});
  telemetryMeta = signal<{
    satelliteDate?: string;
    satellitePlatform?: string;
    cloudCoverPct?: number;
    weatherTime?: string;
    fetchedAt?: string;
  } | null>(null);
  latestLayerMeta = signal<{
    latestDate?: string | null;
    checkedAt?: string | null;
    platform?: string | null;
    cloudCoverPct?: number | null;
  } | null>(null);
  isRefreshingSatellite = signal(false);
  satRefreshDone = signal(false);
  private telemetryBatchToken = 0;
  private sentinel2BaseLayer: any = null;
  private satelliteAutoRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private satRefreshDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly SATELLITE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

  selectedProvince = 'บุรีรัมย์';
  selectedZone = '';
  selectedDistrict = '';
  selectedSubdistrict = '';
  selectedCaneType = '';

  private map: any;
  private plotLayer: any;
  private layerControl: any;
  private canvasRenderer: any;
  private resizeObserver?: ResizeObserver;

  // ✅ ngAfterViewInit — DOM พร้อมแน่นอน
  async ngAfterViewInit() {
    try {
      // Drill-down entry point from Dashboard (?zone=01) — pre-selects the
      // zone filter before the initial plot fetch, using the same query
      // param the Map's own zone dropdown already sends to the backend.
      const zoneParam = this.route.snapshot.queryParamMap.get('zone');
      const isFarmer = this.authService.getStoredUser()?.role === 'FARMER';
      if (zoneParam) {
        this.selectedZone = zoneParam;
      } else if (!isFarmer) {
        // Default focus for staff plain visit: Tambon บ้านด่าน.
        // FARMER users already get server-side scoped to their own plots,
        // so leave district/subdistrict unfiltered to show ALL their plots immediately.
        this.selectedDistrict = 'บ้านด่าน';
        this.selectedSubdistrict = 'บ้านด่าน';
      }

      await this.initLeaflet();
      this.attachLatestSentinel2BaseLayer(false);
      this.startSatelliteAutoRefresh();
      await Promise.all([this.fetchFilters(), this.fetchPlots()]);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'ไม่สามารถเริ่มต้นแผนที่ได้');
      this.isLoading.set(false);
    }
  }

  ngOnDestroy() {
    this.plotsRequestToken++; // invalidate any in-flight fetchPlots()
    this.filtersRequestToken++; // invalidate any in-flight fetchFilters()
    this.telemetryBatchToken++; // invalidate any in-flight satellite batch
    if (this.satelliteAutoRefreshTimer) {
      clearInterval(this.satelliteAutoRefreshTimer);
      this.satelliteAutoRefreshTimer = null;
    }
    if (this.satRefreshDoneTimer) {
      clearTimeout(this.satRefreshDoneTimer);
      this.satRefreshDoneTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.map?.remove();
    this.map = null;
    this.sentinel2BaseLayer = null;
  }

  private async loadLeafletAssets() {
    if (!document.getElementById('leaflet-css')) {
      const link = document.createElement('link');
      link.id = 'leaflet-css';
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(link);
    }

    if (typeof L !== 'undefined') return;

    // กันโหลดซ้ำถ้ามี <script> อยู่แล้ว
    const existing = document.getElementById('leaflet-js') as HTMLScriptElement | null;
    if (existing) {
      await new Promise<void>((res, rej) => {
        existing.addEventListener('load', () => res(), { once: true });
        existing.addEventListener('error', () => {
          existing.remove();
          rej(new Error('โหลด Leaflet ไม่สำเร็จ'));
        }, { once: true });
      });
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.id = 'leaflet-js';
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.onload = () => resolve();
      script.onerror = () => {
        script.remove();
        reject(new Error('ไม่สามารถโหลด Leaflet สำหรับแสดงแผนที่ได้'));
      };
      document.body.appendChild(script);
    });
  }

  private async initLeaflet() {
    await this.loadLeafletAssets();

    const el = this.mapEl?.nativeElement;
    if (!el) throw new Error('ไม่พบพื้นที่แสดงแผนที่');

    this.zone.runOutsideAngular(() => {
      this.map = L.map(el, { preferCanvas: true, zoomControl: true, attributionControl: false })
        .setView([14.994, 103.103], 9);

      // CARTO's basemaps.cartocdn.com raster tiles (Voyager/Positron/Dark
      // Matter) started requiring an API key this project doesn't have,
      // which rendered as an "API KEY REQUIRED" watermark over the whole
      // map. Standard OpenStreetMap tiles need no key and are a drop-in
      // replacement for the same Leaflet raster-tile setup below.
      const streetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        subdomains: 'abc',
        maxZoom: 19,
      }).addTo(this.map);

      // OSM's standard style has very little mapped data (no roads/
      // buildings/land-use) over some rural farmland in this project's
      // coverage area — the tiles load fine (HTTP 200), they're just
      // genuinely blank at high zoom. A free, no-API-key satellite layer
      // (Esri World Imagery) gives real visual context in exactly those
      // spots, switchable from the layer control added below.
      const satelliteLayer = L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        {
          attribution: 'Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
          maxNativeZoom: 17,
          maxZoom: 20,
        }
      );

      this.layerControl = L.control.layers(
        { 'แผนที่ถนน': streetLayer, 'ภาพถ่ายดาวเทียมคมชัด (Esri)': satelliteLayer },
        undefined,
        { position: 'topright', collapsed: true }
      ).addTo(this.map);

      // ✅ สร้าง renderer ครั้งเดียว ไม่สร้างใหม่ทุกรอบ
      this.canvasRenderer = L.canvas({ padding: 0.4 });
      this.plotLayer = L.layerGroup().addTo(this.map);

      // ✅ container เปลี่ยนขนาดเมื่อไหร่ ให้ Leaflet คำนวณใหม่
      this.resizeObserver = new ResizeObserver(() => this.map?.invalidateSize());
      this.resizeObserver.observe(el);

      setTimeout(() => this.map?.invalidateSize(), 0);
    });
  }

  // Phase 16: District/Subdistrict cascade from Zone the exact same way as
  // the Dashboard (same /farmers/filters endpoint the whole app already
  // shares across roles, now also returning districts/subdistricts scoped
  // by the optional zone/district passed in). Guarded by its own request
  // token, separate from fetchPlots's, since it can fire independently.
  async fetchFilters() {
    const requestToken = ++this.filtersRequestToken;
    try {
      const data = await this.farmerService.filters({
        zone: this.selectedZone || undefined,
        district: this.selectedDistrict || undefined,
        subdistrict: this.selectedSubdistrict || undefined,
      });
      if (requestToken !== this.filtersRequestToken) return;
      this.zones.set(data.zones ?? []);
      this.districts.set(data.districts ?? []);
      this.subdistricts.set(data.subdistricts ?? []);
      this.caneTypes.set(data.caneTypes ?? []);
    } catch {
      // ตัวกรองพังไม่ควรทำให้แผนที่ล่ม
      if (requestToken !== this.filtersRequestToken) return;
      this.zones.set([]);
      this.districts.set([]);
      this.subdistricts.set([]);
      this.caneTypes.set([]);
    }
  }

  async fetchPlots() {
    const requestToken = ++this.plotsRequestToken;
    this.isLoading.set(true);
    this.error.set(null);

    try {
      const result = await this.plotService.map({
        limit: 50000,
        zone: this.selectedZone || undefined,
        district: this.selectedDistrict || undefined,
        subdistrict: this.selectedSubdistrict || undefined,
        caneType: this.selectedCaneType || undefined,
      });
      if (requestToken !== this.plotsRequestToken) return; // a newer request superseded this one

      const raw: MapPlot[] = result.data ?? [];
      this.plots.set(raw);
      this.renderMarkers(raw);
      // Pre-warm live NDVI + soil moisture silently in background so switching
      // to NDVI or Water mode renders colored markers INSTANTLY (0ms wait)!
      const valid = this.normalize(raw);
      if (this.viewMode() !== 'standard') {
        void this.loadBatchTelemetry(valid, false);
      } else if (valid.length > 0 && valid.length <= 2500) {
        void this.loadBatchTelemetry(valid, false);
      }
    } catch (err) {
      if (requestToken !== this.plotsRequestToken) return;
      this.error.set(err instanceof HttpErrorResponse
        ? `ไม่สามารถดึงพิกัดแปลงอ้อยได้ (HTTP ${err.status})`
        : 'เกิดข้อผิดพลาดในการโหลดข้อมูลแผนที่');
      this.visibleCount.set(0);
    } finally {
      if (requestToken === this.plotsRequestToken) this.isLoading.set(false);
    }
  }

  // Cascading behavior (same as Dashboard's onZoneChange/onDistrictChange):
  // changing Zone invalidates any previously-selected District/Subdistrict
  // (they may no longer belong to the new zone), then re-fetches both the
  // option lists AND the filtered plot data scoped to the new zone.
  // CaneType is also cleared on every geographic change: since it's now
  // scoped to zone/district/subdistrict too (Phase 19 — cane type is real
  // agronomic data, not evenly distributed everywhere), a previously
  // selected type may no longer exist in the narrower area and must not be
  // left silently selected producing a combination with zero real plots.
  onZoneChange() {
    this.selectedDistrict = '';
    this.selectedSubdistrict = '';
    this.selectedCaneType = '';
    this.fetchFilters();
    this.fetchPlots();
  }

  onDistrictChange() {
    this.selectedSubdistrict = '';
    this.selectedCaneType = '';
    this.fetchFilters();
    this.fetchPlots();
  }

  onSubdistrictChange() {
    this.selectedCaneType = '';
    this.fetchFilters();
    this.fetchPlots();
  }

  clearFilters() {
    this.selectedZone = '';
    this.selectedDistrict = '';
    this.selectedSubdistrict = '';
    this.selectedCaneType = '';
    this.fetchFilters();
    this.fetchPlots();
  }

  setViewMode(mode: 'standard' | 'ndvi' | 'water') {
    this.viewMode.set(mode);
    const valid = this.normalize(this.plots());
    this.renderMarkers(this.plots(), false);
    if (mode !== 'standard') {
      this.loadBatchTelemetry(valid);
    }
  }

  private getBangkokParts(raw?: string | null) {
    if (!raw) return null;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Bangkok',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
    const beYear = Number(get('year')) + 543;
    return {
      dd: get('day'),
      mm: get('month'),
      beYear,
      hh: get('hour'),
      min: get('minute'),
    };
  }

  formatThaiDate(raw?: string | null): string {
    const p = this.getBangkokParts(raw);
    if (!p) return '-';
    return `${p.dd}/${p.mm}/${p.beYear}`;
  }

  formatThaiDateTime(raw?: string | null): string {
    const p = this.getBangkokParts(raw);
    if (!p) return '-';
    return `${p.dd}/${p.mm}/${p.beYear} ${p.hh}:${p.min} น.`;
  }

  formatWeatherHour(raw?: string | null): string {
    if (!raw) return '-';
    const isoDate = String(raw).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/);
    if (isoDate) {
      const beYear = Number(isoDate[1]) + 543;
      return `${isoDate[3]}/${isoDate[2]}/${beYear} ${isoDate[4]} น.`;
    }
    const match = String(raw).match(/T(\d{2}:\d{2})/);
    return match ? `${match[1]} น.` : raw;
  }

  private startSatelliteAutoRefresh() {
    if (this.satelliteAutoRefreshTimer) clearInterval(this.satelliteAutoRefreshTimer);
    this.satelliteAutoRefreshTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!this.map || this.isRefreshingSatellite()) return;
      void this.refreshSatellite(true, true);
    }, this.SATELLITE_REFRESH_INTERVAL_MS);
  }

  async refreshSatellite(force = true, silent = false) {
    if (this.isRefreshingSatellite()) return;
    this.isRefreshingSatellite.set(true);
    if (!silent) this.satRefreshDone.set(false);
    if (this.satRefreshDoneTimer) clearTimeout(this.satRefreshDoneTimer);
    try {
      const tasks: Promise<unknown>[] = [this.attachLatestSentinel2BaseLayer(force)];
      if (this.viewMode() !== 'standard') {
        const valid = this.normalize(this.plots());
        if (valid.length) {
          tasks.push(this.loadBatchTelemetry(valid, force));
        }
      }
      if (!silent) {
        tasks.push(new Promise((resolve) => setTimeout(resolve, 350)));
      }
      await Promise.all(tasks);
      if (!silent) {
        this.satRefreshDone.set(true);
        this.satRefreshDoneTimer = setTimeout(() => this.satRefreshDone.set(false), 2000);
      }
    } finally {
      this.isRefreshingSatellite.set(false);
    }
  }

  private async attachLatestSentinel2BaseLayer(forceRefresh = false) {
    try {
      const cfg = await this.plotService.latestSatelliteLayer(forceRefresh);
      if ((!cfg?.tileUrl && !cfg?.underlayUrl) || !this.map || !this.layerControl) return;

      const checkedAt = cfg.checkedAt || cfg.fetchedAt || new Date().toISOString();
      this.latestLayerMeta.set({
        latestDate: cfg.latestDate || null,
        checkedAt,
        platform: cfg.platform || 'Sentinel-2',
        cloudCoverPct: cfg.cloudCoverPct ?? null,
      });

      const label = `🛰️ ดาวเทียมล่าสุด Sentinel-2 (ดึงภาพล่าสุด ${this.formatThaiDateTime(checkedAt)})`;

      this.zone.runOutsideAngular(() => {
        const wasActive = this.sentinel2BaseLayer ? this.map.hasLayer(this.sentinel2BaseLayer) : false;
        if (this.sentinel2BaseLayer) {
          this.layerControl.removeLayer(this.sentinel2BaseLayer);
          if (wasActive) this.map.removeLayer(this.sentinel2BaseLayer);
          this.sentinel2BaseLayer = null;
        }

        const layers: any[] = [];
        if (cfg.underlayUrl) {
          layers.push(
            L.tileLayer(cfg.underlayUrl, {
              maxNativeZoom: 14,
              maxZoom: cfg.maxZoom ?? 20,
            })
          );
        }
        const subLayers = cfg.tileLayers?.length
          ? cfg.tileLayers
          : cfg.tileUrl
            ? [{ url: cfg.tileUrl, bounds: null }]
            : [];
        for (const item of subLayers) {
          const opts: any = {
            minZoom: cfg.minZoom ?? 8,
            maxNativeZoom: cfg.maxNativeZoom ?? 15,
            maxZoom: cfg.maxZoom ?? 20,
          };
          if (item.bounds) opts.bounds = item.bounds;
          layers.push(L.tileLayer(item.url, opts));
        }

        const composite = layers.length > 1 ? L.layerGroup(layers) : layers[0];
        this.sentinel2BaseLayer = composite;
        this.layerControl.addBaseLayer(composite, label);
        if (wasActive) {
          composite.addTo(this.map);
        }
      });
    } catch (e) {
      console.warn('Could not attach latest Sentinel-2 RGB layer:', e);
    }
  }

  private async loadBatchTelemetry(validPlots: MapPlot[], forceRefresh = false) {
    const existing = this.telemetryMap();
    const targetPlots = (forceRefresh
      ? validPlots
      : validPlots.filter((p) => !existing[String(p.plot_id)]))
      .slice(0, 5000)
      .map((p) => ({ plot_id: p.plot_id, lat: p.lat, lng: p.lng }));

    if (!targetPlots.length) return;

    const token = ++this.telemetryBatchToken;
    this.isLoadingTelemetry.set(true);
    try {
      const res = await this.plotService.satelliteBatch(targetPlots, forceRefresh);
      if (token !== this.telemetryBatchToken) return;
      this.telemetryMap.update((cur) => ({ ...cur, ...(res.data || {}) }));
      if (res.meta) this.telemetryMeta.set(res.meta);
      this.renderMarkers(this.plots(), false);
    } catch (e) {
      console.warn('Could not fetch live satellite telemetry:', e);
    } finally {
      if (token === this.telemetryBatchToken) this.isLoadingTelemetry.set(false);
    }
  }

  /** แปลงเป็นตัวเลข + คัดพิกัดที่ใช้ไม่ได้ออก */
  private normalize(plots: MapPlot[]): MapPlot[] {
    return plots.reduce<MapPlot[]>((acc, p) => {
      const lat = typeof p.lat === 'number' ? p.lat : parseFloat(p.lat as any);
      const lng = typeof p.lng === 'number' ? p.lng : parseFloat(p.lng as any);

      const ok =
        Number.isFinite(lat) && Number.isFinite(lng) &&
        !(lat === 0 && lng === 0) &&
        lat >= TH_BOUNDS.minLat && lat <= TH_BOUNDS.maxLat &&
        lng >= TH_BOUNDS.minLng && lng <= TH_BOUNDS.maxLng;

      if (ok) acc.push({ ...p, lat, lng });
      return acc;
    }, []);
  }

  private renderMarkers(rawPlots: MapPlot[], shouldFitBounds = true) {
    if (!this.map || !this.plotLayer) return;

    const valid = this.normalize(rawPlots);
    this.visibleCount.set(valid.length);
    this.skippedCount.set(rawPlots.length - valid.length);

    console.log(`[map] รับมา ${rawPlots.length} · ใช้ได้ ${valid.length} · ตกไป ${rawPlots.length - valid.length}`);

    const tMap = this.telemetryMap();
    this.zone.runOutsideAngular(() => {
      this.plotLayer.clearLayers();
      const bounds: [number, number][] = [];

      valid.forEach(plot => {
        const t = tMap[String(plot.plot_id)] || null;
        let color = '#10b981';
        const mode = this.viewMode();
        if (mode === 'standard') {
          const isNormal = plot.plot_status?.includes('ปกติ');
          color = isNormal ? '#10b981' : '#f59e0b';
        } else if (mode === 'ndvi') {
          color = t?.ndviColor || '#94a3b8';
        } else if (mode === 'water') {
          color = t?.moistureColor || '#94a3b8';
        }

        const marker = L.circleMarker([plot.lat, plot.lng], {
          renderer: this.canvasRenderer,
          color,
          fillColor: color,
          fillOpacity: 0.78,
          weight: 1,
          radius: Math.max(6, Math.min(Math.sqrt(Number(plot.area_rai) || 1) + 2, 11)),
        })
          .bindPopup(this.popupContent(plot, t), { maxWidth: 320 })
          .addTo(this.plotLayer);

        // Clicking ANY plot fetches real live Sentinel-2 + Open-Meteo data on demand
        marker.on('popupopen', async () => {
          const current = this.telemetryMap()[String(plot.plot_id)];
          if (current) {
            marker.setPopupContent(this.popupContent(plot, current));
            return;
          }
          try {
            const live = await this.plotService.satellitePoint(plot.lat, plot.lng);
            this.telemetryMap.update((cur) => ({ ...cur, [String(plot.plot_id)]: live }));
            if (live?.satelliteDate || live?.weatherTime) {
              this.telemetryMeta.set({
                satelliteDate: live.satelliteDate,
                satellitePlatform: live.satellitePlatform,
                cloudCoverPct: live.cloudCoverPct,
                weatherTime: live.weatherTime,
              });
            }
            marker.setPopupContent(this.popupContent(plot, live));
            if (this.viewMode() === 'ndvi' && live.ndviColor) {
              marker.setStyle({ color: live.ndviColor, fillColor: live.ndviColor });
            } else if (this.viewMode() === 'water' && live.moistureColor) {
              marker.setStyle({ color: live.moistureColor, fillColor: live.moistureColor });
            }
          } catch {
            if (this.map) {
              marker.setPopupContent(this.popupContent(plot, null, true));
            }
          }
        });

        bounds.push([plot.lat, plot.lng]);
      });

      if (shouldFitBounds && bounds.length) {
        this.map.fitBounds(bounds, { padding: [28, 28], maxZoom: 12 });
      }
      this.map.invalidateSize();
    });
  }

  private popupContent(plot: MapPlot, t: any | null, telemetryFailed = false) {
    const esc = (s: unknown) =>
      String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const v = (i: unknown) => (i === null || i === undefined || i === '' ? '-' : esc(i));

    const satBadge = t?.satelliteDate
      ? `🛰️ ${esc(t.satellitePlatform || 'Sentinel-2')} · ${this.formatThaiDateTime(t.satelliteDate)}`
      : telemetryFailed
        ? '🛰️ ไม่สามารถดึงข้อมูลดาวเทียมได้'
        : '🛰️ กำลังดึงข้อมูลจริง...';

    const ndviHtml = t
      ? t.ndvi != null
        ? `<span style="color: ${t.ndviColor}; font-weight: 700;">${t.ndvi} (${esc(t.ndviLabel)})</span>`
        : `<span style="color: #94a3b8;">ไม่พบข้อมูล</span>`
      : telemetryFailed
        ? `<span style="color: #dc2626;">ไม่สามารถโหลดค่าได้ชั่วคราว</span>`
        : `<span style="color: #64748b;">กำลังโหลดค่าจริง...</span>`;

    const ndmiRow = t?.ndmi != null
      ? `<div style="display: flex; justify-content: space-between; font-size: 0.8rem; margin-bottom: 2px;">
           <span style="color: #64748b;">ความชื้นใบ (NDMI):</span>
           <span style="color: #0284c7; font-weight: 700;">${t.ndmi}</span>
         </div>`
      : '';

    const moistureHtml = t
      ? t.moisturePct != null
        ? `<span style="color: ${t.moistureColor}; font-weight: 700;">${t.moisturePct}% (${esc(t.moistureLabel)})</span>`
        : `<span style="color: #94a3b8;">ไม่พบข้อมูล</span>`
      : telemetryFailed
        ? `<span style="color: #dc2626;">ไม่สามารถโหลดค่าได้ชั่วคราว</span>`
        : `<span style="color: #64748b;">กำลังโหลดค่าจริง...</span>`;

    const weatherExtra = t && (t.temperatureC != null || t.soilMoistureVwc != null)
      ? `<div style="margin-top: 4px; padding-top: 4px; border-top: 1px dashed #cbd5e1; font-size: 0.72rem; color: #475569; display: flex; justify-content: space-between; gap: 6px;">
           <span>🌡️ ${t.temperatureC ?? '-'}°C · 🌧️ ${t.precipitationMm ?? 0} มม.</span>
           <span>ดิน: ${t.soilMoistureVwc ?? '-'} m³/m³</span>
         </div>`
      : '';

    return `
      <div class="plot-popup">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; flex-wrap: wrap;">
          <strong>${v(plot.plot_code)}</strong>
          <span style="font-size: 0.68rem; background: rgba(14, 165, 233, 0.15); color: #0284c7; padding: 2px 7px; border-radius: 9999px; font-weight: 600;">${satBadge}</span>
        </div>
        <span>${v(plot.full_name)} · โควตา ${v(plot.quota_code)}</span>
        <hr style="margin: 6px 0;">
        <div style="background: rgba(15, 23, 42, 0.04); padding: 6px 8px; border-radius: 8px; margin-bottom: 6px;">
          <div style="display: flex; justify-content: space-between; font-size: 0.8rem; margin-bottom: 2px;">
            <span style="color: #64748b;">สุขภาพอ้อย (NDVI):</span>
            ${ndviHtml}
          </div>
          ${ndmiRow}
          <div style="display: flex; justify-content: space-between; font-size: 0.8rem;">
            <span style="color: #64748b;">ความชื้นดินจริง:</span>
            ${moistureHtml}
          </div>
          ${weatherExtra}
        </div>
        <div><b>ชนิดอ้อย:</b> ${v(plot.cane_type_name || plot.cane_type)}</div>
        <div><b>พันธุ์:</b> ${v(plot.variety_name)}</div>
        <div><b>พื้นที่:</b> ${v(plot.area_rai)} ไร่</div>
        <div><b>เป้าหมาย:</b> ${v(plot.target_tons)} ตัน${plot.actual_tons ? ` (จริง ${v(plot.actual_tons)} ตัน)` : ''}</div>
        <div><b>โซน/ส่วน:</b> ${v(plot.zone_code)} / ${v(plot.section_code)}</div>
        <div><b>พิกัด:</b> ${plot.lat.toFixed(6)}, ${plot.lng.toFixed(6)}</div>
        <a href="/plots/${plot.plot_id}" class="plot-popup-link" style="display: inline-block; margin-top: 6px; color: #166534; font-weight: 600;">ดูรายละเอียดแปลง →</a>
      </div>`;
  }
}