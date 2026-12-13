import { Component, OnInit, inject, signal, computed } from '@angular/core';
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
export class Reports implements OnInit {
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

  isLoading = signal(true);
  isRefreshing = signal(false);
  refreshDone = signal(false);
  error = signal<string | null>(null);
  private refreshDoneTimer: ReturnType<typeof setTimeout> | null = null;

  ngOnInit() {
    this.fetchReportsData();
  }

  async fetchReportsData() {
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const [soil, farmers, zones, financials] = await Promise.all([
        this.reportService.soilAssessments(),
        this.reportService.farmers(),
        this.dashboardService.zoneYield(),
        this.reportService.financialsByZone(),
      ]);
      this.assessments.set(soil);
      this.filterData();
      this.calculateStats(soil);
      this.farmerReport.set(farmers);
      this.zoneYield.set(zones);
      this.financialByZone.set(financials);
    } catch (err) {
      console.error('Failed to fetch reports data', err);
      this.error.set('ไม่สามารถโหลดรายงานได้');
    } finally {
      this.isLoading.set(false);
    }
  }

  async refreshAll() {
    if (this.isRefreshing()) return;
    this.isRefreshing.set(true);
    this.refreshDone.set(false);
    if (this.refreshDoneTimer) clearTimeout(this.refreshDoneTimer);
    try {
      await Promise.all([
        this.fetchReportsData(),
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
