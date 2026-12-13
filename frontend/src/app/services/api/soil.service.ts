import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { SoilManagement, SoilTest } from '../../models/api.models';

export interface BuriramSoilSeries {
  id: string;
  seriesName: string;
  soilGroup: string;
  texture: string;
  matchKeywords: string[];
  commonDistricts?: string[];
  description: string;
  defaults: {
    ph_value: number;
    organic_matter: number;
    nitrogen: number;
    phosphorus: number;
    potassium: number;
  };
  recommendationHint: string;
  source: string;
}

@Injectable({ providedIn: 'root' })
export class SoilService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  latestTest(plotId: number): Promise<SoilTest | null> {
    return firstValueFrom(this.http.get<SoilTest | null>(`${this.base}/plots/${plotId}/soil`));
  }

  testHistory(plotId: number): Promise<SoilTest[]> {
    return firstValueFrom(this.http.get<SoilTest[]>(`${this.base}/plots/${plotId}/soil/history`));
  }

  management(plotId: number): Promise<SoilManagement[]> {
    return firstValueFrom(this.http.get<SoilManagement[]>(`${this.base}/plots/${plotId}/soil-management`));
  }

  getBuriramSeries(district?: string, subdistrict?: string): Promise<{
    suggestedId: string;
    matchedSeries: BuriramSoilSeries;
    locationLabel: string;
    seriesList: BuriramSoilSeries[];
  }> {
    const params: string[] = [];
    if (district) params.push(`district=${encodeURIComponent(district)}`);
    if (subdistrict) params.push(`subdistrict=${encodeURIComponent(subdistrict)}`);
    const q = params.length > 0 ? `?${params.join('&')}` : '';
    return firstValueFrom(this.http.get<any>(`${this.base}/soil/buriram-series${q}`));
  }
}
