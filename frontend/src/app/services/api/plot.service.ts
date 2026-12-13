import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { MapPlotsResponse, PlotDetailResponse } from '../../models/api.models';

@Injectable({ providedIn: 'root' })
export class PlotService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  map(params: { zone?: string; district?: string; subdistrict?: string; caneType?: string; limit?: number } = {}): Promise<MapPlotsResponse> {
    let httpParams = new HttpParams();
    if (params.zone) httpParams = httpParams.set('zone', params.zone);
    if (params.district) httpParams = httpParams.set('district', params.district);
    if (params.subdistrict) httpParams = httpParams.set('subdistrict', params.subdistrict);
    if (params.caneType) httpParams = httpParams.set('caneType', params.caneType);
    if (params.limit) httpParams = httpParams.set('limit', params.limit);
    return firstValueFrom(this.http.get<MapPlotsResponse>(`${this.base}/plots/map`, { params: httpParams }));
  }

  detail(plotId: number): Promise<PlotDetailResponse> {
    return firstValueFrom(this.http.get<PlotDetailResponse>(`${this.base}/plots/${plotId}`));
  }

  satellitePoint(lat: number, lng: number): Promise<any> {
    const params = new HttpParams().set('lat', lat).set('lng', lng);
    return firstValueFrom(this.http.get<any>(`${this.base}/satellite/point`, { params }));
  }

  satelliteBatch(plots: { plot_id: number; lat: number; lng: number }[], forceRefresh = false): Promise<{
    data: Record<string, any>;
    count: number;
    meta?: { satelliteDate?: string; satellitePlatform?: string; cloudCoverPct?: number; weatherTime?: string; fetchedAt?: string };
  }> {
    return firstValueFrom(this.http.post<any>(`${this.base}/satellite/batch`, { plots, refresh: forceRefresh }));
  }

  latestSatelliteLayer(forceRefresh = false): Promise<{
    tileUrl: string;
    underlayUrl?: string | null;
    tileLayers?: { url: string; bounds?: [[number, number], [number, number]] | null; sceneId?: string }[];
    latestDate?: string | null;
    fetchedAt?: string | null;
    checkedAt?: string | null;
    platform?: string;
    cloudCoverPct?: number | null;
    minZoom?: number;
    maxNativeZoom?: number;
    maxZoom?: number;
  }> {
    const params = forceRefresh ? new HttpParams().set('refresh', '1') : undefined;
    return firstValueFrom(this.http.get<any>(`${this.base}/satellite/latest-layer`, { params }));
  }
}
