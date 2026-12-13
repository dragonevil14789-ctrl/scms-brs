import { Component, OnInit, OnDestroy, inject, signal, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { DashboardService } from '../../services/api/dashboard.service';
import { RequisitionService, RequisitionDashboardSummary } from '../../services/api/requisition.service';
import { FilterBridgeService, PlotFilterCriteria } from '../../core/services/filter-bridge.service';
import {
  ZoneYield,
  ProblemsSummary,
  YieldTrendPoint,
  DashboardFilters,
  SuitabilityCounts,
} from '../../models/api.models';

export interface UrgentMissionItem {
  id: string;
  category: string;
  title: string;
  count: number;
  unit: string;
  description: string;
  urgencyLevel: 'warning' | 'urgent' | 'critical';
  actionLabel: string;
  action: () => void;
}

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss'
})
export class Dashboard implements OnInit, OnDestroy {
  private dashboardService = inject(DashboardService);
  private requisitionService = inject(RequisitionService);
  private router = inject(Router);
  private filterBridge = inject(FilterBridgeService);

  budgetOverview = signal<RequisitionDashboardSummary | null>(null);

  totalArea = signal(0);
  totalPlots = signal(0);
  totalFarmers = signal(0);
  totalYield = signal(0);
  suitabilityCounts = signal<SuitabilityCounts | null>(null);
  zoneData = signal<ZoneYield[]>([]);
  maxYield = signal(0);
  problems = signal<ProblemsSummary | null>(null);
  yieldTrend = signal<YieldTrendPoint[]>([]);
  filterOptions = signal<DashboardFilters | null>(null);

  isLoading = signal(true);
  isRefreshing = signal(false);
  refreshDone = signal(false);
  refreshedAt = signal<string | null>(null);
  error = signal<string | null>(null);
  private refreshDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private fetchRequestToken = 0;
  private filterOptionsRequestToken = 0;
  private problemsRequestToken = 0;

  // Filter selections — backed by real distinct values
  filterYear = signal('');
  filterProvince = signal('');
  filterDistrict = signal('');
  filterSubdistrict = signal('');
  filterZone = signal('');
  filterSection = signal('');
  filterSuitability = signal('');

  hasActiveFilters = computed(() =>
    !!(
      this.filterYear() ||
      this.filterProvince() ||
      this.filterDistrict() ||
      this.filterSubdistrict() ||
      this.filterZone() ||
      this.filterSection() ||
      this.filterSuitability()
    )
  );

  suitabilityTotal = computed(() => {
    const c = this.suitabilityCounts();
    if (!c) return 0;
    return c.S1 + c.S2 + c.S3 + c.N + c.no_assessment;
  });

  // Actionable To-Do / Urgent Alert Missions
  urgentMissions = computed<UrgentMissionItem[]>(() => {
    const s = this.suitabilityCounts();
    const p = this.problems();
    const currentZone = this.filterZone();

    const missions: UrgentMissionItem[] = [];

    // 1. Unassessed Soil Suitability Mission
    const unassessedCount = s ? s.no_assessment : 0;
    if (unassessedCount > 0) {
      missions.push({
        id: 'suitability-pending',
        category: 'ตรวจสุขภาพดิน',
        title: 'แปลงรอตรวจประเมินความเหมาะสมดิน',
        count: unassessedCount,
        unit: 'แปลง',
        description: 'ตรวจวัดค่า pH, OM และวิเคราะห์ชุดดินเพื่อแนะนำสูตรปุ๋ยและเพิ่มผลผลิต',
        urgencyLevel: 'warning',
        actionLabel: 'ตรวจสอบรายการแปลง',
        action: () => this.drillDownSuitability('UNASSESSED')
      });
    }

    // 2. Agricultural Risk & Disease/Pest Alert (real data from problems-summary)
    const riskCount = p ? (p.plots_at_risk || (p.plots_with_disease + p.plots_with_pest)) : 0;
    if (riskCount > 0) {
      missions.push({
        id: 'pest-disease-alert',
        category: 'เฝ้าระวังแปลงเสี่ยง',
        title: 'แปลงที่พบความเสี่ยงโรคพืช/แมลงศัตรูพืช',
        count: riskCount,
        unit: 'แปลง',
        description: 'พบรายงานการระบาดของโรคพืช แมลงศัตรูพืช หรือความเสียหาย ควรเข้าตรวจสอบและควบคุม',
        urgencyLevel: 'critical',
        actionLabel: 'จัดการแปลงเสี่ยงทันที',
        action: () => this.drillDownRisk('ALL')
      });
    }

    // 3. Crop Loss Alert (real data from CROP_LOSSES)
    const cropLossCount = p ? p.plots_with_crop_loss : 0;
    if (cropLossCount > 0) {
      missions.push({
        id: 'crop-loss-alert',
        category: 'ติดตามความเสียหาย',
        title: 'แปลงที่มีบันทึกความเสียหายของพืช',
        count: cropLossCount,
        unit: 'แปลง',
        description: 'ตรวจสอบผลกระทบต่อปริมาณวัตถุดิบและวางแผนการสนับสนุนเกษตรกรในพื้นที่',
        urgencyLevel: 'urgent',
        actionLabel: 'ดูรายการแปลงเสียหาย',
        action: () => this.drillDownRisk('DROUGHT')
      });
    }

    return missions;
  });

  // Donut geometry with drill-down metadata
  suitabilityDonut = computed(() => {
    const c = this.suitabilityCounts();
    const total = this.suitabilityTotal();
    if (!c || total === 0) return { segments: [] as any[], total: 0 };
    
    type SuitKey = 'S1' | 'S2' | 'S3' | 'N' | 'UNASSESSED';
    interface DonutRawItem {
      key: SuitKey;
      label: string;
      value: number;
      color: string;
    }

    const raw: DonutRawItem[] = [
      { key: 'S1', label: 'S1 (เหมาะสมสูง)', value: c.S1, color: '#1f6d45' },
      { key: 'S2', label: 'S2 (เหมาะสมปานกลาง)', value: c.S2, color: '#c9922b' },
      { key: 'S3', label: 'S3 (เหมาะสมเล็กน้อย)', value: c.S3, color: '#dc4444' },
      { key: 'N', label: 'N (ไม่เหมาะสม)', value: c.N, color: '#64748b' },
      { key: 'UNASSESSED', label: 'ยังไม่ประเมิน', value: c.no_assessment, color: '#cbd5e1' },
    ];

    const filtered = raw.filter((s) => s.value > 0);

    let cumulative = 0;
    const segments = filtered.map((s) => {
      const pct = (s.value / total) * 100;
      const seg = {
        ...s,
        pct,
        dasharray: `${pct} ${100 - pct}`,
        dashoffset: 25 - cumulative
      };
      cumulative += pct;
      return seg;
    });
    return { segments, total };
  });

  // Problems chart with drill-down actions
  problemsChart = computed(() => {
    const p = this.problems();
    if (!p || !p.total_plots) return [] as any[];

    type RiskKey = 'DISEASE' | 'PEST' | 'LOSS' | 'SOIL' | 'ALL';
    interface ProblemRawItem {
      riskKey: RiskKey;
      label: string;
      value: number;
      color: string;
    }

    const items: ProblemRawItem[] = [
      { riskKey: 'DISEASE', label: '🦠 โรคพืช (โรคใบขาว/กอ)', value: p.plots_with_disease, color: '#c9922b' },
      { riskKey: 'PEST', label: '🐛 แมลงศัตรูพืช (หนอนกอ/ด้วง)', value: p.plots_with_pest, color: '#3b82f6' },
      { riskKey: 'LOSS', label: '📉 ความเสียหายของพืช (แล้ง/น้ำท่วม)', value: p.plots_with_crop_loss, color: '#dc4444' },
      { riskKey: 'SOIL', label: '🧪 มีผลตรวจดินในระบบ', value: p.plots_with_soil_test, color: '#1f6d45' },
      { riskKey: 'ALL', label: '⚠️ แปลงที่มีความเสี่ยงรวม', value: p.plots_at_risk, color: '#96261f' },
    ];
    const max = Math.max(...items.map((i) => i.value), 1);
    return items.map((i) => ({
      ...i,
      pct: (i.value / p.total_plots) * 100,
      widthPct: (i.value / max) * 100,
    }));
  });

  yieldTrendChart = computed(() => {
    const trend = this.yieldTrend();
    if (!trend.length) return [] as any[];
    const max = Math.max(...trend.flatMap((t) => [t.actual_tons || 0, t.target_tons || 0]), 1);
    return trend.map((t) => ({
      year: t.season_year,
      actual: t.actual_tons,
      target: t.target_tons,
      actualPct: ((t.actual_tons || 0) / max) * 100,
      targetPct: t.target_tons ? (t.target_tons / max) * 100 : 0,
    }));
  });

  zoneChartStats = computed(() => {
    const zones = this.zoneData();
    if (!zones.length) {
      return {
        niceMax: 100,
        yTicks: [100, 75, 50, 25, 0],
        totalTons: 0,
        avgPerZone: 0,
        topZone: null as ZoneYield | null,
        maxAvgYield: 1,
      };
    }

    const rawMax = Math.max(...zones.map((z) => Number(z.yield) || 0), 1);
    // Round up Y-axis max to a clean human-friendly tick ceiling
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawMax)));
    const niceMax = Math.ceil((rawMax / magnitude) * 2) / 2 * magnitude;
    const yTicks = [1, 0.75, 0.5, 0.25, 0].map((f) => Math.round(niceMax * f));

    const totalTons = zones.reduce((s, z) => s + (Number(z.yield) || 0), 0);
    const avgPerZone = totalTons / zones.length;
    const topZone = zones.reduce((best, z) => ((z.yield || 0) > (best.yield || 0) ? z : best), zones[0]);
    const maxAvgYield = Math.max(...zones.map((z) => Number(z.avgYield) || 0), 1);

    return { niceMax, yTicks, totalTons, avgPerZone, topZone, maxAvgYield };
  });

  formatCompactTons(val: number | null | undefined): string {
    const n = Number(val) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return `${Math.round(n)}`;
  }

  ngOnInit() {
    this.fetchFilterOptions();
    this.fetchDashboardData();
    this.fetchProblemsAndTrend();
    this.fetchRequisitionBudget();
  }

  ngOnDestroy() {
    this.fetchRequestToken++;
    this.filterOptionsRequestToken++;
    this.problemsRequestToken++;
    if (this.refreshDoneTimer) {
      clearTimeout(this.refreshDoneTimer);
      this.refreshDoneTimer = null;
    }
  }

  async fetchRequisitionBudget() {
    try {
      const res = await this.requisitionService.getDashboardSummary({
        zone: this.filterZone() || undefined,
        district: this.filterDistrict() || undefined,
        subdistrict: this.filterSubdistrict() || undefined,
        section: this.filterSection() || undefined,
      });
      this.budgetOverview.set(res);
    } catch {
      this.budgetOverview.set(null);
    }
  }

  goToRequisitions(zone?: string) {
    this.router.navigate(['/farmer-wizard'], {
      queryParams: { tab: 'requests', zone: zone || undefined },
    });
  }

  private currentQuery() {
    return {
      year: this.filterYear() || undefined,
      province: this.filterProvince() || undefined,
      district: this.filterDistrict() || undefined,
      subdistrict: this.filterSubdistrict() || undefined,
      zone: this.filterZone() || undefined,
      section: this.filterSection() || undefined,
      suitability: this.filterSuitability() || undefined,
    };
  }

  async fetchFilterOptions() {
    const requestToken = ++this.filterOptionsRequestToken;
    try {
      const options = await this.dashboardService.filters({
        zone: this.filterZone() || undefined,
        district: this.filterDistrict() || undefined,
        subdistrict: this.filterSubdistrict() || undefined,
      });
      if (requestToken !== this.filterOptionsRequestToken) return;
      this.filterOptions.set(options);
    } catch {
      if (requestToken !== this.filterOptionsRequestToken) return;
      this.filterOptions.set(null);
    }
  }

  onZoneChange() {
    this.filterDistrict.set('');
    this.filterSubdistrict.set('');
    this.filterSection.set('');
    this.filterSuitability.set('');
    this.fetchFilterOptions();
  }

  onDistrictChange() {
    this.filterSubdistrict.set('');
    this.filterSuitability.set('');
    this.fetchFilterOptions();
  }

  onSubdistrictChange() {
    this.filterSuitability.set('');
    this.fetchFilterOptions();
  }

  async fetchProblemsAndTrend() {
    const requestToken = ++this.problemsRequestToken;
    try {
      const query = this.currentQuery();
      const [problems, trend] = await Promise.all([
        this.dashboardService.problemsSummary(query),
        this.dashboardService.yieldTrend(query),
      ]);
      if (requestToken !== this.problemsRequestToken) return;
      this.problems.set(problems);
      this.yieldTrend.set(trend);
    } catch (err) {
      if (requestToken !== this.problemsRequestToken) return;
      console.error('Error fetching dashboard problem/yield sections:', err);
    }
  }

  async fetchDashboardData() {
    const requestToken = ++this.fetchRequestToken;
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const query = this.currentQuery();
      const [stats, zones] = await Promise.all([
        this.dashboardService.stats(query),
        this.dashboardService.zoneYield(query),
      ]);
      if (requestToken !== this.fetchRequestToken) return;

      this.totalPlots.set(stats.total_plots || 0);
      this.totalFarmers.set(stats.total_farmers || 0);
      this.totalArea.set(stats.total_area || 0);
      this.totalYield.set(stats.total_yield || 0);
      this.suitabilityCounts.set(stats.suitability_counts);
      this.zoneData.set(zones);
      this.maxYield.set(zones.length > 0 ? Math.max(...zones.map((z) => z.yield || 0)) : 0);
    } catch (err) {
      if (requestToken !== this.fetchRequestToken) return;
      console.error('Error fetching dashboard data:', err);
      this.error.set('ไม่สามารถโหลดข้อมูลแดชบอร์ดได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      if (requestToken === this.fetchRequestToken) this.isLoading.set(false);
    }
  }

  applyFilters() {
    this.fetchDashboardData();
    this.fetchProblemsAndTrend();
    this.fetchRequisitionBudget();
  }

  async refreshAll() {
    if (this.isRefreshing()) return;
    this.isRefreshing.set(true);
    this.refreshDone.set(false);
    if (this.refreshDoneTimer) clearTimeout(this.refreshDoneTimer);
    try {
      await Promise.all([
        this.fetchFilterOptions(),
        this.fetchDashboardData(),
        this.fetchProblemsAndTrend(),
        this.fetchRequisitionBudget(),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      const now = new Date();
      const timeStr = now.toLocaleTimeString('th-TH', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      this.refreshedAt.set(`${timeStr} น.`);
      this.refreshDone.set(true);
      this.refreshDoneTimer = setTimeout(() => this.refreshDone.set(false), 1800);
    } finally {
      this.isRefreshing.set(false);
    }
  }

  clearFilters() {
    this.filterYear.set('');
    this.filterProvince.set('');
    this.filterDistrict.set('');
    this.filterSubdistrict.set('');
    this.filterZone.set('');
    this.filterSection.set('');
    this.filterSuitability.set('');
    this.fetchFilterOptions();
    this.fetchDashboardData();
    this.fetchProblemsAndTrend();
    this.fetchRequisitionBudget();
  }

  // ── Actionable Cross-Page Drill-downs via FilterBridgeService ─────────────

  drillDownSuitability(suitability: 'S1' | 'S2' | 'S3' | 'N' | 'UNASSESSED') {
    this.filterBridge.navigateToPlotsWithFilter({
      suitability,
      zone: this.filterZone() || undefined,
      seasonYear: this.filterYear() || undefined,
    });
  }

  drillDownRisk(riskType: 'DISEASE' | 'PEST' | 'DROUGHT' | 'ALL') {
    this.filterBridge.navigateToPlotsWithFilter({
      riskType,
      zone: this.filterZone() || undefined,
      seasonYear: this.filterYear() || undefined,
    });
  }

  drillDownHarvesting(urgency: 'URGENT' | 'NORMAL' | 'WAIT') {
    this.filterBridge.navigateToHarvestingWithFilter({
      urgency,
      minCcs: 13.0,
      zone: this.filterZone() || undefined,
    });
  }

  drillIntoZone(zoneName: string) {
    this.filterBridge.navigateToPlotsWithFilter({ zone: zoneName });
  }

  drillDownFarmers() {
    this.filterBridge.navigateToPlotsWithFilter({
      zone: this.filterZone() || undefined,
      seasonYear: this.filterYear() || undefined,
    });
  }

  drillDownMap() {
    this.filterBridge.navigateToMapWithPlot(0, this.filterZone() || undefined);
  }
}
