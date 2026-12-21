import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface SugarcaneTypeOption {
  id: number;
  code: string;
  name: string;
}

export interface VarietyOption {
  id: number;
  name: string;
}

export interface ManualRegisterOptions {
  types: SugarcaneTypeOption[];
  varieties: VarietyOption[];
}

export interface ManualRegisterPlotPayload {
  plotCode: string;
  areaRai: number;
  sugarcaneTypeId: number | null;
  varietyName: string;
  seasonYear: string;
  plantingDate: string | null;
  subdistrict: string;
  district: string;
  province: string;
  ownership: string;
}

export interface ManualRegisterPayload {
  prefix: string;
  firstName: string;
  lastName: string;
  citizenId: string;
  phone: string;
  quotaCode: string;
  zoneCode: string;
  sectionCode: string;
  routeNo: number | null;
  plots: ManualRegisterPlotPayload[];
}

export interface ManualRegisterResponse {
  success: boolean;
  farmerId: number;
  plotIds: number[];
  accountSynced: boolean;
  message: string;
}

@Injectable({ providedIn: 'root' })
export class ManualRegisterService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  getOptions(): Promise<ManualRegisterOptions> {
    return firstValueFrom(
      this.http.get<ManualRegisterOptions>(`${this.base}/import/manual-register/options`)
    );
  }

  register(payload: ManualRegisterPayload): Promise<ManualRegisterResponse> {
    return firstValueFrom(
      this.http.post<ManualRegisterResponse>(`${this.base}/import/manual-register`, payload)
    );
  }
}

