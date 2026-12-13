import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../environments/environment';

@Injectable({ providedIn: 'root' })
export class FarmerApiService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  getFarmerOverview(farmerId: number): Promise<any> {
    return firstValueFrom(this.http.get<any>(`${this.base}/farmers/${farmerId}/overview`));
  }

  getMyMapPlots(): Promise<{ data: any[]; total: number; capped: boolean }> {
    return firstValueFrom(this.http.get<{ data: any[]; total: number; capped: boolean }>(`${this.base}/plots/map`));
  }

  getPlotDetail(plotId: number): Promise<any> {
    return firstValueFrom(this.http.get<any>(`${this.base}/plots/${plotId}`));
  }

  getHarvestSummary(): Promise<any> {
    return firstValueFrom(this.http.get<any>(`${this.base}/harvesting/summary`));
  }

  getHarvestSchedule(page = 1, pageSize = 50): Promise<{ data: any[]; page: number; pageSize: number; total: number }> {
    const params = new HttpParams().set('page', page).set('pageSize', pageSize);
    return firstValueFrom(
      this.http.get<{ data: any[]; page: number; pageSize: number; total: number }>(`${this.base}/harvesting/schedule`, { params })
    );
  }

  getMyPlotsForWizard(farmerId: number): Promise<any[]> {
    return firstValueFrom(this.http.get<any[]>(`${this.base}/farmers/${farmerId}/plots`));
  }

  getBuriramSoilSeries(district?: string, subdistrict?: string): Promise<any> {
    let params = new HttpParams();
    if (district) params = params.set('district', district);
    if (subdistrict) params = params.set('subdistrict', subdistrict);
    return firstValueFrom(this.http.get<any>(`${this.base}/soil/buriram-series`, { params }));
  }

  getLatestSoilTest(plotId: number): Promise<any | null> {
    return firstValueFrom(this.http.get<any | null>(`${this.base}/plots/${plotId}/soil`));
  }

  calculateSuitability(payload: {
    plot_id?: number;
    plot_ids?: number[];
    ph_value: number | null;
    organic_matter: number | null;
    nitrogen: number | null;
    phosphorus: number | null;
    potassium: number | null;
    source?: string;
  }): Promise<any> {
    return firstValueFrom(this.http.post<any>(`${this.base}/recommendation/calculate`, payload));
  }

  getMySuitabilityHistory(): Promise<any[]> {
    return firstValueFrom(this.http.get<any[]>(`${this.base}/suitability/my-history`));
  }

  deleteSuitabilityAssessment(assessmentId: number): Promise<{ deleted: boolean; assessmentId: number }> {
    return firstValueFrom(
      this.http.delete<{ deleted: boolean; assessmentId: number }>(`${this.base}/suitability/${assessmentId}`)
    );
  }

  getSatellitePoint(lat: number, lng: number): Promise<any> {
    const params = new HttpParams().set('lat', lat).set('lng', lng);
    return firstValueFrom(this.http.get<any>(`${this.base}/satellite/point`, { params }));
  }

  getSatelliteBatch(plots: { plot_id: number; lat: number; lng: number }[], forceRefresh = false): Promise<{
    data: Record<string, any>;
    count: number;
    meta?: { satelliteDate?: string; satellitePlatform?: string; cloudCoverPct?: number; weatherTime?: string; fetchedAt?: string };
  }> {
    return firstValueFrom(this.http.post<any>(`${this.base}/satellite/batch`, { plots, refresh: forceRefresh }));
  }

  getLatestSatelliteLayer(forceRefresh = false): Promise<{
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

  getMyRequisitions(): Promise<any[]> {
    return firstValueFrom(this.http.get<any[]>(`${this.base}/requisitions/my`));
  }

  createRequisition(payload: {
    plotId: number;
    assessmentId?: number | null;
    items: { name: string; qty: string; unit: string; note?: string }[];
    farmerNote?: string;
    isUrgent?: boolean;
  }): Promise<any> {
    return firstValueFrom(this.http.post<any>(`${this.base}/requisitions`, payload));
  }

  updateRequisition(
    requisitionId: number,
    payload: {
      items: { name: string; qty: string; unit: string; note?: string }[];
      farmerNote?: string;
      isUrgent?: boolean;
    }
  ): Promise<any> {
    return firstValueFrom(this.http.patch<any>(`${this.base}/requisitions/${requisitionId}`, payload));
  }

  deleteRequisition(requisitionId: number): Promise<{ deleted: boolean; requisitionId: number }> {
    return firstValueFrom(
      this.http.delete<{ deleted: boolean; requisitionId: number }>(`${this.base}/requisitions/${requisitionId}`)
    );
  }
}
