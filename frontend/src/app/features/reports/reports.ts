import { Component, OnInit, OnDestroy, inject, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ReportService } from '../../services/api/report.service';
import { DashboardService } from '../../services/api/dashboard.service';
import {
  SoilAssessmentReportItem,
  FarmerReportItem,
  ZoneYield,
  FinancialZoneReportItem,
} from '../../models/api.models';

type ReportTab = 'soil' | 'farmers' | 'yield' | 'financials';

@Component({
  selector: 'app-reports',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './reports.html',
  styleUrls: ['./reports.scss']
})
export class Reports implements OnInit, OnDestroy {
  private reportService = inject(ReportService);
  private dashboardService = inject(DashboardService);
  private router = inject(Router);

  activeTab = signal<ReportTab>('soil');

  // Soil / Suitability report
  assessments = signal<SoilAssessmentReportItem[]>([]);
  filteredAssessments = signal<SoilAssessmentReportItem[]>([]);
  stats = signal({ s1: 0, s2: 0, s3: 0, n: 0, total: 0 });
  searchTerm = '';

  // Farmers report (real data from GET /api/reports/farmers, top 100 by area)
  farmerReport = signal<FarmerReportItem[]>([]);

  // Yield-by-zone report (real data from GET /api/dashboard/zone-yield)
  zoneYield = signal<ZoneYield[]>([]);

  // Financial / Subsidy by zone report (real data from PLOT_FINANCIALS)
  financialByZone = signal<FinancialZoneReportItem[]>([]);

  financialTotals = computed(() => {
    const rows = this.financialByZone();
    return rows.reduce(
      (acc, r) => ({
        plots: acc.plots + Number(r.plot_count || 0),
        subsidy: acc.subsidy + Number(r.total_subsidy || 0),
        rent: acc.rent + Number(r.total_rent || 0),
        inputCost: acc.inputCost + Number(r.total_input_cost || 0),
      }),
      { plots: 0, subsidy: 0, rent: 0, inputCost: 0 }
    );
  });

  // Per-tab lazy loading & isolated error state (so 1 slow/failed tab doesn't block all 4)
  private loadedTabs = new Set<ReportTab>();
  private tabLoading = signal<Record<ReportTab, boolean>>({
    soil: false,
    farmers: false,
    yield: false,
    financials: false,
  });
  private tabErrors = signal<Record<ReportTab, string | null>>({
    soil: null,
    farmers: null,
    yield: null,
    financials: null,
  });

  isLoading = computed(() => this.tabLoading()[this.activeTab()]);
  error = computed(() => this.tabErrors()[this.activeTab()]);
  isRefreshing = signal(false);
  refreshDone = signal(false);
  private refreshDoneTimer: ReturnType<typeof setTimeout> | null = null;

  ngOnInit() {
    this.loadTab('soil');
  }

  ngOnDestroy() {
    if (this.refreshDoneTimer) {
      clearTimeout(this.refreshDoneTimer);
      this.refreshDoneTimer = null;
    }
  }

  async loadTab(tab: ReportTab, force = false) {
    if (!force && this.loadedTabs.has(tab)) return;
    this.tabLoading.update((m) => ({ ...m, [tab]: true }));
    this.tabErrors.update((m) => ({ ...m, [tab]: null }));
    try {
      if (tab === 'soil') {
        const soil = await this.reportService.soilAssessments();
        this.assessments.set(soil);
        this.filterData();
        this.calculateStats(soil);
      } else if (tab === 'farmers') {
        const farmers = await this.reportService.farmers();
        this.farmerReport.set(farmers);
      } else if (tab === 'yield') {
        const zones = await this.dashboardService.zoneYield();
        this.zoneYield.set(zones);
      } else if (tab === 'financials') {
        const financials = await this.reportService.financialsByZone();
        this.financialByZone.set(financials);
      }
      this.loadedTabs.add(tab);
    } catch (err) {
      console.error(`Failed to fetch report tab: ${tab}`, err);
      this.tabErrors.update((m) => ({ ...m, [tab]: 'ไม่สามารถโหลดรายงานนี้ได้ กรุณาลองใหม่อีกครั้ง' }));
    } finally {
      this.tabLoading.update((m) => ({ ...m, [tab]: false }));
    }
  }

  async fetchReportsData() {
    await this.loadTab(this.activeTab(), true);
  }

  async refreshAll() {
    if (this.isRefreshing()) return;
    this.isRefreshing.set(true);
    this.refreshDone.set(false);
    if (this.refreshDoneTimer) clearTimeout(this.refreshDoneTimer);
    // Mark all tabs stale so switching tabs fetches fresh data, and immediately reload the active tab
    this.loadedTabs.clear();
    try {
      await Promise.all([
        this.loadTab(this.activeTab(), true),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      this.refreshDone.set(true);
      this.refreshDoneTimer = setTimeout(() => this.refreshDone.set(false), 1800);
    } finally {
      this.isRefreshing.set(false);
    }
  }

  setTab(tab: ReportTab) {
    this.activeTab.set(tab);
    if (!this.loadedTabs.has(tab) && !this.tabLoading()[tab]) {
      this.loadTab(tab);
    }
  }

  calculateStats(data: SoilAssessmentReportItem[]) {
    const stats = { s1: 0, s2: 0, s3: 0, n: 0, total: data.length };
    data.forEach(item => {
      const cls = item.suitability_class;
      if (cls === 'S1') stats.s1++;
      else if (cls === 'S2') stats.s2++;
      else if (cls === 'S3') stats.s3++;
      else if (cls === 'N') stats.n++;
    });
    this.stats.set(stats);
  }

  filterData() {
    if (!this.searchTerm) {
      this.filteredAssessments.set(this.assessments());
      return;
    }
    const term = this.searchTerm.toLowerCase();
    this.filteredAssessments.set(this.assessments().filter(a =>
      a.farmer_id?.toString().includes(term) ||
      a.plot_id?.toString().includes(term) ||
      a.suitability_class?.toLowerCase().includes(term)
    ));
  }

  viewPlot(plotId: number) {
    this.router.navigate(['/plots', plotId], { queryParams: { from: 'reports' } });
  }
}
