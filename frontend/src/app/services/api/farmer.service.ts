import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  CitizenRegistrationResponse,
  FarmerFilters,
  FarmerOverview,
  FarmerQuotaResult,
  FarmerWizardPlot,
  FarmersResponse,
} from '../../models/api.models';

@Injectable({ providedIn: 'root' })
export class FarmerService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  list(params: {
    page?: number;
    pageSize?: number;
    search?: string;
    zone?: string;
    district?: string;
    subdistrict?: string;
    caneType?: string;
    sort?: string;
    citizenStatus?: string;
  }): Promise<FarmersResponse> {
    let httpParams = new HttpParams();
    if (params.page) httpParams = httpParams.set('page', params.page);
    if (params.pageSize) httpParams = httpParams.set('pageSize', params.pageSize);
    if (params.search) httpParams = httpParams.set('search', params.search);
    if (params.zone) httpParams = httpParams.set('zone', params.zone);
    if (params.district) httpParams = httpParams.set('district', params.district);
    if (params.subdistrict) httpParams = httpParams.set('subdistrict', params.subdistrict);
    if (params.caneType) httpParams = httpParams.set('caneType', params.caneType);
    if (params.sort) httpParams = httpParams.set('sort', params.sort);
    if (params.citizenStatus) httpParams = httpParams.set('citizenStatus', params.citizenStatus);
    return firstValueFrom(this.http.get<FarmersResponse>(`${this.base}/farmers`, { params: httpParams }));
  }

  filters(cascade?: { zone?: string; district?: string; subdistrict?: string }): Promise<FarmerFilters> {
    let httpParams = new HttpParams();
    if (cascade?.zone) httpParams = httpParams.set('zone', cascade.zone);
    if (cascade?.district) httpParams = httpParams.set('district', cascade.district);
    if (cascade?.subdistrict) httpParams = httpParams.set('subdistrict', cascade.subdistrict);
    return firstValueFrom(this.http.get<FarmerFilters>(`${this.base}/farmers/filters`, { params: httpParams }));
  }

  overview(farmerId: number): Promise<FarmerOverview> {
    return firstValueFrom(this.http.get<FarmerOverview>(`${this.base}/farmers/${farmerId}/overview`));
  }

  byQuotaCode(quotaCode: string): Promise<FarmerQuotaResult> {
    return firstValueFrom(this.http.get<FarmerQuotaResult>(`${this.base}/farmers/quota/${quotaCode}`));
  }

  plotsForFarmer(farmerId: number): Promise<FarmerWizardPlot[]> {
    return firstValueFrom(this.http.get<FarmerWizardPlot[]>(`${this.base}/farmers/${farmerId}/plots`));
  }

  setCitizenId(farmerId: number, citizenId: string, phone?: string): Promise<CitizenRegistrationResponse> {
    return firstValueFrom(
      this.http.put<CitizenRegistrationResponse>(`${this.base}/farmers/${farmerId}/citizen-id`, { citizenId, phone })
    );
  }

  revokeCitizenId(farmerId: number): Promise<{ revoked: boolean; farmerId: number; fullName: string; quotaCode: string }> {
    return firstValueFrom(
      this.http.delete<{ revoked: boolean; farmerId: number; fullName: string; quotaCode: string }>(
        `${this.base}/farmers/${farmerId}/citizen-id`
      )
    );
  }

  registerCitizen(payload: {
    quotaCode: string;
    citizenId: string;
    fullName?: string;
    zoneCode?: string;
    phone?: string;
  }): Promise<CitizenRegistrationResponse> {
    return firstValueFrom(
      this.http.post<CitizenRegistrationResponse>(`${this.base}/farmers/register-citizen`, payload)
    );
  }
}
