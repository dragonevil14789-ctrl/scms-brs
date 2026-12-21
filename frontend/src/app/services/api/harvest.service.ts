import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { HarvestScheduleResponse, HarvestSummary } from '../../models/api.models';

export interface HarvestScheduleFilters {
  dateFrom?: string;
  dateTo?: string;
  cutGroup?: string;
  sort?: string;
}

@Injectable({ providedIn: 'root' })
export class HarvestService {
  private http = inject(HttpClient);
  private base = environment.apiBaseUrl;

  schedule(page = 1, pageSize = 25, filters: HarvestScheduleFilters = {}): Promise<HarvestScheduleResponse> {
    let params = new HttpParams().set('page', page).set('pageSize', pageSize);
    if (filters.dateFrom) params = params.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) params = params.set('dateTo', filters.dateTo);
    if (filters.cutGroup) params = params.set('cutGroup', filters.cutGroup);
    if (filters.sort) params = params.set('sort', filters.sort);
    return firstValueFrom(this.http.get<HarvestScheduleResponse>(`${this.base}/harvesting/schedule`, { params }));
  }

  cutGroups(): Promise<string[]> {
    return firstValueFrom(this.http.get<string[]>(`${this.base}/harvesting/cut-groups`));
  }

  summary(): Promise<HarvestSummary> {
    return firstValueFrom(this.http.get<HarvestSummary>(`${this.base}/harvesting/summary`));
  }
}