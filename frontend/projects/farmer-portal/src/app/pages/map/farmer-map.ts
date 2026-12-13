import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, ViewChild, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { FarmerApiService } from '../../core/farmer-api.service';

declare const L: any;

@Component({
  selector: 'fp-map',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './farmer-map.html',
  styleUrl: './farmer-map.scss',
})
export class FarmerMap implements AfterViewInit, OnDestroy {
  @ViewChild('mapEl', { static: true }) mapEl!: ElementRef<HTMLDivElement>;

  private zone = inject(NgZone);
  private router = inject(Router);
  private api = inject(FarmerApiService);

  plots = signal<any[]>([]);
  viewMode = signal<'standard' | 'ndvi' | 'water'>('standard');
  isLoading = signal(true);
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
  error = signal<string | null>(null);

  private map: any;
  private layerGroup: any;
  private layerControl: any;
  private sentinel2BaseLayer: any = null;
  private resizeObserver?: ResizeObserver;
  private hasFittedOnce = false;
  private destroyed = false;
  private hasRequestedBatchTelemetry = false;
  private initInvalidateTimer: ReturnType<typeof setTimeout> | null = null;
  private satelliteAutoRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private satRefreshDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly SATELLITE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

  async ngAfterViewInit() {
    try {
      await this.loadLeaflet();
      if (this.destroyed) return;
      this.initMap();
      const res = await this.api.getMyMapPlots();
      if (this.destroyed) return;
      const list = res.data || [];
      this.plots.set(list);
      this.renderMarkers();
      // Pre-warm live NDVI + soil moisture silently in background so switching modes is instant (0ms)
      if (list.length > 0) {
        void this.loadLiveTelemetry(list, false);
      }
      this.attachLatestSentinel2BaseLayer(false);
      this.startSatelliteAutoRefresh();
    } catch (err) {
      if (!this.destroyed) {
        this.error.set(err instanceof Error ? err.message : 'ไม่สามารถโหลดแผนที่แปลงอ้อยได้');
      }
    } finally {
      if (!this.destroyed) {
        this.isLoading.set(false);
      }
    }
  }

  ngOnDestroy() {
    this.destroyed = true;
    if (this.initInvalidateTimer) {
      clearTimeout(this.initInvalidateTimer);
      this.initInvalidateTimer = null;
    }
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

  setViewMode(mode: 'standard' | 'ndvi' | 'water') {
    this.viewMode.set(mode);
    if (mode !== 'standard' && !this.hasRequestedBatchTelemetry && this.plots().length > 0) {
      this.loadLiveTelemetry(this.plots());
    }
    this.renderMarkers();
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
      if (this.destroyed || !this.map || this.isRefreshingSatellite()) return;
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
      if (this.viewMode() !== 'standard' && this.plots().length > 0) {
        tasks.push(this.loadLiveTelemetry(this.plots(), force));
      }
      if (!silent) {
        tasks.push(new Promise((resolve) => setTimeout(resolve, 350)));
      }
      await Promise.all(tasks);
      if (!silent && !this.destroyed) {
        this.satRefreshDone.set(true);
        this.satRefreshDoneTimer = setTimeout(() => this.satRefreshDone.set(false), 2000);
      }
    } finally {
      if (!this.destroyed) this.isRefreshingSatellite.set(false);
    }
  }

  private async loadLiveTelemetry(list: any[], forceRefresh = false) {
    const valid = list
      .filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
      .slice(0, 500)
      .map((p) => ({ plot_id: p.plot_id, lat: Number(p.lat), lng: Number(p.lng) }));

    if (!valid.length) return;
    this.hasRequestedBatchTelemetry = true;

    this.isLoadingTelemetry.set(true);
    try {
      const res = await this.api.getSatelliteBatch(valid, forceRefresh);
      if (this.destroyed) return;
      this.telemetryMap.set(res.data || {});
      if (res.meta) this.telemetryMeta.set(res.meta);
      this.renderMarkers();
    } catch (e) {
      if (!forceRefresh) this.hasRequestedBatchTelemetry = false;
      console.warn('Could not fetch live satellite telemetry:', e);
    } finally {
      if (!this.destroyed) this.isLoadingTelemetry.set(false);
    }
  }

  private async attachLatestSentinel2BaseLayer(forceRefresh = false) {
    try {
      const cfg = await this.api.getLatestSatelliteLayer(forceRefresh);
      if (this.destroyed || (!cfg?.tileUrl && !cfg?.underlayUrl) || !this.map || !this.layerControl) return;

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

  private getTelemetry(plot: any): any | null {
    return this.telemetryMap()[String(plot.plot_id)] || null;
  }

  private async loadLeaflet() {
    if (!document.getElementById('leaflet-css')) {
      const link = document.createElement('link');
      link.id = 'leaflet-css';
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(link);
    }
    if (typeof L !== 'undefined') return;

    const existing = document.getElementById('leaflet-js') as HTMLScriptElement | null;
    if (existing) {
      await new Promise<void>((resolve, reject) => {
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => {
          existing.remove();
          reject(new Error('ไม่สามารถโหลดแผนที่ Leaflet ได้'));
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
        reject(new Error('ไม่สามารถโหลดแผนที่ Leaflet ได้'));
      };
      document.body.appendChild(script);
    });
  }

  private initMap() {
    this.zone.runOutsideAngular(() => {
      this.map = L.map(this.mapEl.nativeElement, { zoomControl: true, attributionControl: false }).setView([15.10, 103.18], 11);

      const street = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19,
      });

      const satellite = L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { attribution: 'Tiles &copy; Esri', maxNativeZoom: 17, maxZoom: 20 }
      ).addTo(this.map);

      this.layerControl = L.control.layers(
        { 'ภาพถ่ายดาวเทียมคมชัด (Esri)': satellite, 'แผนที่ถนน': street },
        undefined,
        { position: 'topright' }
      ).addTo(this.map);

      this.layerGroup = L.featureGroup().addTo(this.map);

      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => {
          this.map?.invalidateSize();
        });
        this.resizeObserver.observe(this.mapEl.nativeElement);
      }
      this.initInvalidateTimer = setTimeout(() => {
        this.initInvalidateTimer = null;
        if (!this.destroyed) this.map?.invalidateSize();
      }, 150);
    });
  }

  private escHtml(value: unknown): string {
    return String(value ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c)
    );
  }

  private safeColor(color: unknown, fallback = '#64748b'): string {
    const raw = String(color ?? '').trim();
    return /^#[0-9a-fA-F]{3,8}$/.test(raw) ? raw : fallback;
  }

  private buildPopupElement(p: any, t: any | null, telemetryFailed = false): HTMLElement {
    const popupEl = document.createElement('div');
    popupEl.style.fontFamily = 'Sarabun, Inter, sans-serif';
    popupEl.style.minWidth = '245px';

    const satBadge = t?.satelliteDate
      ? `🛰️ ${this.escHtml(t.satellitePlatform || 'Sentinel-2')} · ${this.formatThaiDateTime(t.satelliteDate)}`
      : telemetryFailed
        ? '🛰️ ไม่สามารถดึงข้อมูลดาวเทียมได้'
        : this.isLoadingTelemetry()
          ? '🛰️ กำลังดึงข้อมูลจริง...'
          : '🛰️ Sentinel-2 L2A';

    const ndviBlock = t
      ? t.ndvi != null
        ? `<span style="color:${this.safeColor(t.ndviColor)};font-weight:700;">${this.escHtml(t.ndvi)} (${this.escHtml(t.ndviLabel)})</span>`
        : `<span style="color:#94a3b8;">ไม่พบข้อมูล</span>`
      : telemetryFailed
        ? `<span style="color:#dc2626;">ไม่สามารถโหลดค่าได้ชั่วคราว</span>`
        : `<span style="color:#64748b;">กำลังโหลดค่าจริง...</span>`;

    const ndmiRow = t?.ndmi != null
      ? `<div style="display:flex;justify-content:space-between;margin-bottom:3px;">
           <span style="color:#64748b;">ความชื้นใบ (NDMI):</span>
           <span style="color:#0284c7;font-weight:700;">${this.escHtml(t.ndmi)}</span>
         </div>`
      : '';

    const moistureBlock = t
      ? t.moisturePct != null
        ? `<span style="color:${this.safeColor(t.moistureColor)};font-weight:700;">${this.escHtml(t.moisturePct)}% (${this.escHtml(t.moistureLabel)})</span>`
        : `<span style="color:#94a3b8;">ไม่พบข้อมูล</span>`
      : telemetryFailed
        ? `<span style="color:#dc2626;">ไม่สามารถโหลดค่าได้ชั่วคราว</span>`
        : `<span style="color:#64748b;">กำลังโหลดค่าจริง...</span>`;

    const weatherExtra = t && (t.temperatureC != null || t.soilMoistureVwc != null)
      ? `<div style="margin-top:4px;padding-top:4px;border-top:1px dashed #e2e8f0;font-size:11.5px;color:#475569;display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;">
           <span>🌡️ ${this.escHtml(t.temperatureC ?? '-')}°C · 🌧️ ${this.escHtml(t.precipitationMm ?? 0)} มม.</span>
           <span>ดิน: ${this.escHtml(t.soilMoistureVwc ?? '-')} m³/m³</span>
         </div>`
      : '';

    popupEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:6px;flex-wrap:wrap;">
        <span style="font-weight:700;font-size:14.5px;color:#14532d;">แปลง ${this.escHtml(p.plot_code || '-')}</span>
        <span style="font-size:10.5px;background:rgba(14,165,233,0.14);color:#0369a1;padding:2px 8px;border-radius:999px;font-weight:700;">${satBadge}</span>
      </div>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;padding:7px 9px;border-radius:8px;margin-bottom:7px;font-size:12.5px;">
        <div style="display:flex;justify-content:space-between;margin-bottom:3px;">
          <span style="color:#64748b;">สุขภาพอ้อย (NDVI):</span>
          ${ndviBlock}
        </div>
        ${ndmiRow}
        <div style="display:flex;justify-content:space-between;">
          <span style="color:#64748b;">ความชื้นดินจริง:</span>
          ${moistureBlock}
        </div>
        ${weatherExtra}
      </div>
      <div style="font-size:13px;color:#334155;line-height:1.5;">
        พื้นที่: <b>${Number(p.area_rai || 0).toFixed(2)} ไร่</b><br>
        พันธุ์: <b>${this.escHtml(p.variety_name || '-')}</b><br>
        เป้าหมาย: <b>${p.target_tons ? Number(p.target_tons).toFixed(1) + ' ตัน' : '-'}</b><br>
        สถานะ: <b>${this.escHtml(p.plot_status || '-')}</b>
      </div>
      <button type="button" class="fp-popup-btn" style="margin-top:8px;width:100%;padding:7px 10px;border:none;border-radius:8px;background:#1f6d45;color:#fff;font-weight:700;cursor:pointer;">
        ดูรายละเอียดแปลง →
      </button>
    `;
    popupEl.querySelector('.fp-popup-btn')?.addEventListener('click', () => {
      this.zone.run(() => this.router.navigate(['/plots', p.plot_id]));
    });
    return popupEl;
  }

  private renderMarkers() {
    if (!this.map || !this.layerGroup) return;
    const mode = this.viewMode();

    this.zone.runOutsideAngular(() => {
      this.layerGroup.clearLayers();
      const bounds: [number, number][] = [];

      for (const p of this.plots()) {
        const lat = Number(p.lat);
        const lng = Number(p.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        bounds.push([lat, lng]);

        const t = this.getTelemetry(p);
        const isNormal = p.plot_status?.includes('ปกติ');

        let fillColor = isNormal ? '#16a34a' : '#f59e0b';
        if (mode === 'ndvi') {
          fillColor = t?.ndviColor || '#94a3b8';
        } else if (mode === 'water') {
          fillColor = t?.moistureColor || '#94a3b8';
        }

        const marker = L.circleMarker([lat, lng], {
          radius: Math.max(8, Math.min(Math.sqrt(Number(p.area_rai) || 1) + 4, 13)),
          fillColor,
          color: '#ffffff',
          weight: 2.5,
          fillOpacity: 0.92,
        });

        marker.bindPopup(this.buildPopupElement(p, t), { maxWidth: 310 }).addTo(this.layerGroup);

        // If user clicks a plot before batch telemetry arrived, fetch single point immediately
        marker.on('popupopen', async () => {
          if (this.destroyed || this.getTelemetry(p)) return;
          try {
            const live = await this.api.getSatellitePoint(lat, lng);
            if (this.destroyed) return;
            this.telemetryMap.update((cur) => ({ ...cur, [String(p.plot_id)]: live }));
            marker.setPopupContent(this.buildPopupElement(p, live));
            if (this.viewMode() === 'ndvi' && live.ndviColor) {
              marker.setStyle({ fillColor: live.ndviColor });
            } else if (this.viewMode() === 'water' && live.moistureColor) {
              marker.setStyle({ fillColor: live.moistureColor });
            }
          } catch {
            if (!this.destroyed) {
              marker.setPopupContent(this.buildPopupElement(p, null, true));
            }
          }
        });
      }

      if (bounds.length > 0 && !this.hasFittedOnce) {
        this.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 15 });
        this.hasFittedOnce = true;
      }
      this.map.invalidateSize();
    });
  }
}
