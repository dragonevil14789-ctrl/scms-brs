import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { FarmerAuthService } from '../../core/farmer-auth.service';
import { FarmerApiService } from '../../core/farmer-api.service';
import { ConfirmDialogService } from '../../core/confirm-dialog.service';
import { toFriendlySoilAdvice } from '../../core/farmer-soil-guide';
import { printSoilAssessmentReport } from '../../core/soil-report-printer';

export interface PlotSoilEntry {
  plot: any;
  isAlreadyAssessed: boolean;
  previousLevel: string | null;
  previousScore: number | null;
  existingSoilTest: any | null;
  matchedSeries: any | null;
  appliedSeries: any | null;
  locationLabel: string;
  soil: {
    ph_value: number | null;
    organic_matter: number | null;
    nitrogen: number | null;
    phosphorus: number | null;
    potassium: number | null;
  };
}

export interface PlotAnalysisResult {
  entry: PlotSoilEntry;
  result: any;
}

@Component({
  selector: 'fp-suitability',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './farmer-suitability.html',
  styleUrl: './farmer-suitability.scss',
})
export class FarmerSuitability implements OnInit {
  private auth = inject(FarmerAuthService);
  private api = inject(FarmerApiService);
  private route = inject(ActivatedRoute);
  private confirmDialog = inject(ConfirmDialogService);

  currentStep = signal<number>(1);

  // Step 1: My Plots (multi-select)
  plots = signal<any[]>([]);
  isLoadingPlots = signal<boolean>(true);
  loadError = signal<string | null>(null);

  // Step 2: Per-plot Soil Entries
  plotSoilEntries = signal<PlotSoilEntry[]>([]);
  isLoadingSoil = signal<boolean>(false);

  // Step 3: Per-plot Analysis Results
  analysisResults = signal<PlotAnalysisResult[]>([]);
  activeResultIndex = signal<number>(0);
  isLoadingAnalysis = signal<boolean>(false);
  analysisError = signal<string | null>(null);

  // Step 4: Assessed History ("วิเคราะห์แล้ว")
  history = signal<any[]>([]);
  isLoadingHistory = signal<boolean>(false);
  deletingId = signal<number | null>(null);
  isBulkDeleting = signal<boolean>(false);
  selectedHistoryIds = signal<number[]>([]);
  historySearch = signal<string>('');

  // Fertilizer / Material Requisition Requests (Farmer -> Zone Admin)
  myRequisitions = signal<any[]>([]);
  reqModalOpen = signal<boolean>(false);
  reqEditingId = signal<number | null>(null);
  reqTargetHistory = signal<any | null>(null);
  reqDraftItems: { name: string; qty: string; unit: string; note: string }[] = [];
  reqDraftNote = '';
  reqDraftUrgent = false;
  reqSubmitting = signal<boolean>(false);
  reqError = signal<string | null>(null);
  reqToast = signal<string | null>(null);
  cancellingReqId = signal<number | null>(null);

  // Computed
  selectedPlots = computed(() => this.plots().filter((p) => p.selected));
  selectedPlot = computed(() => this.selectedPlots()[0] || null);
  totalSelectedArea = computed(() => {
    const sum = this.selectedPlots().reduce((acc, p) => acc + (Number(p.AreaRai) || 0), 0);
    return Math.round(sum * 100) / 100;
  });

  assessedSelectedCount = computed(() =>
    this.plotSoilEntries().filter((e) => e.isAlreadyAssessed).length
  );
  unassessedSelectedCount = computed(() =>
    this.plotSoilEntries().filter((e) => !e.isAlreadyAssessed).length
  );

  canRunAnalysis = computed(() => {
    const entries = this.plotSoilEntries();
    if (!entries.length) return false;
    return entries.every(
      (e) => e.soil.ph_value !== null || e.soil.organic_matter !== null
    );
  });

  activeAnalysis = computed<PlotAnalysisResult | null>(() => {
    const list = this.analysisResults();
    const idx = this.activeResultIndex();
    return list[idx] || list[0] || null;
  });

  filteredHistory = computed(() => {
    const q = this.historySearch().trim().toLowerCase();
    const list = this.history();
    if (!q) return list;
    return list.filter(
      (h) =>
        String(h.PlotCode || '').toLowerCase().includes(q) ||
        String(h.Subdistrict || '').toLowerCase().includes(q) ||
        String(h.District || '').toLowerCase().includes(q) ||
        String(h.SuitabilityLevel || '').toLowerCase().includes(q)
    );
  });

  allFilteredHistorySelected = computed(() => {
    const list = this.filteredHistory();
    if (!list.length) return false;
    const selected = new Set(this.selectedHistoryIds());
    return list.every((h) => selected.has(Number(h.AssessmentID)));
  });

  get currentUser() {
    return this.auth.currentUser();
  }

  friendlyAdvice(type: string, text?: string) {
    return toFriendlySoilAdvice(type, text);
  }

  formatThaiDateTime(raw: string | Date | null | undefined): string {
    if (!raw) return '-';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '-';
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Bangkok',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    const beYear = Number(get('year')) + 543;
    return `${get('day')}/${get('month')}/${beYear} ${get('hour')}:${get('minute')} น.`;
  }

  async ngOnInit() {
    if (this.route.snapshot.queryParamMap.get('tab') === 'history') {
      this.currentStep.set(4);
    }
    await Promise.all([this.loadMyPlots(), this.loadHistory(), this.loadMyRequisitions()]);
  }

  async loadMyRequisitions() {
    try {
      const rows = await this.api.getMyRequisitions();
      this.myRequisitions.set(rows || []);
    } catch {
      this.myRequisitions.set([]);
    }
  }

  getRequisitionForHistory(h: any): any | null {
    const aid = Number(h?.AssessmentID);
    const pid = Number(h?.PlotID);
    const list = this.myRequisitions();
    const exact = list.find((r) => Number(r.AssessmentID) === aid);
    if (exact) return exact;
    // Only fall back to PlotID matching for legacy requisitions that have no AssessmentID
    return list.find((r) => r.AssessmentID == null && Number(r.PlotID) === pid) || null;
  }

  private buildDefaultDraftItems(h: any): { name: string; qty: string; unit: string; note: string }[] {
    const area = Number(h?.AreaRai || 0);
    const factors = new Set(
      (h?.recommendations || []).map((r: any) => String(r.type || '').trim().toLowerCase())
    );
    const items: { name: string; qty: string; unit: string; note: string }[] = [];

    if (factors.has('ph')) {
      items.push({
        name: 'ปูนขาว / โดโลไมต์ปรับสภาพดิน',
        qty: area > 0 ? String(Math.round(area * 150)) : '150',
        unit: 'กิโลกรัม',
        note: 'ปรับค่ากรด-ด่าง (pH)',
      });
    }
    if (factors.has('om')) {
      items.push({
        name: 'ปุ๋ยคอก / ปุ๋ยหมัก / กากตะกอนอ้อย (ขี้เค้ก)',
        qty: area > 0 ? String(Number((area * 2).toFixed(1))) : '2',
        unit: 'ตัน',
        note: 'เพิ่มอินทรียวัตถุ (OM)',
      });
    }
    if (factors.has('phosphorus') || factors.has('p')) {
      items.push({
        name: 'ปุ๋ยเคมีรองพื้นสูตรตัวกลางสูง (0-46-0 / 16-20-0)',
        qty: area > 0 ? String(Math.max(1, Math.ceil(area))) : '1',
        unit: 'กระสอบ (50 กก.)',
        note: 'เร่งรากและแตกกอ (P)',
      });
    }
    if (factors.has('potassium') || factors.has('k')) {
      items.push({
        name: 'ปุ๋ยเคมีบำรุงลำและเพิ่มความหวาน (0-0-60 / 15-5-30)',
        qty: area > 0 ? String(Math.max(1, Math.ceil(area))) : '1',
        unit: 'กระสอบ (50 กก.)',
        note: 'เพิ่มน้ำหนักและความหวาน (K)',
      });
    }
    if (!items.length) {
      items.push({
        name: 'ปุ๋ยบำรุงอ้อยสูตรมาตรฐานตามระยะการเจริญเติบโต',
        qty: area > 0 ? String(Math.max(1, Math.ceil(area))) : '1',
        unit: 'กระสอบ (50 กก.)',
        note: 'บำรุงรักษาสภาพดิน',
      });
    }
    return items;
  }

  openRequisitionModal(h: any, existingReq?: any | null) {
    this.reqTargetHistory.set(h);
    this.reqError.set(null);

    if (existingReq && existingReq.Status === 'PENDING') {
      this.reqEditingId.set(Number(existingReq.RequisitionID));
      this.reqDraftItems = (existingReq.Items || []).map((it: any) => ({
        name: String(it.name || ''),
        qty: String(it.qty ?? ''),
        unit: String(it.unit || ''),
        note: String(it.note || ''),
      }));
      this.reqDraftNote = String(existingReq.FarmerNote || '');
      this.reqDraftUrgent = !!existingReq.IsUrgent;
    } else {
      this.reqEditingId.set(null);
      this.reqDraftItems = this.buildDefaultDraftItems(h);
      this.reqDraftNote = '';
      this.reqDraftUrgent = false;
    }

    this.reqModalOpen.set(true);
  }

  closeRequisitionModal() {
    this.reqModalOpen.set(false);
    this.reqError.set(null);
  }

  addDraftItemRow() {
    this.reqDraftItems.push({ name: '', qty: '1', unit: 'กระสอบ', note: '' });
  }

  removeDraftItemRow(index: number) {
    this.reqDraftItems.splice(index, 1);
  }

  async submitRequisition() {
    const h = this.reqTargetHistory();
    if (!h) return;

    const cleanItems = this.reqDraftItems
      .map((it) => ({
        name: it.name.trim(),
        qty: String(it.qty ?? '').trim() || '1',
        unit: it.unit.trim(),
        note: it.note.trim(),
      }))
      .filter((it) => it.name.length > 0);

    if (!cleanItems.length) {
      this.reqError.set('กรุณาระบุรายการปุ๋ยหรือวัสดุอย่างน้อย 1 รายการ');
      return;
    }

    this.reqSubmitting.set(true);
    this.reqError.set(null);
    try {
      const editId = this.reqEditingId();
      if (editId) {
        await this.api.updateRequisition(editId, {
          items: cleanItems,
          farmerNote: this.reqDraftNote.trim(),
          isUrgent: this.reqDraftUrgent,
        });
        this.showReqToast('แก้ไขคำขอเบิกปุ๋ยเรียบร้อยแล้ว');
      } else {
        const res = await this.api.createRequisition({
          plotId: Number(h.PlotID),
          assessmentId: Number(h.AssessmentID) || null,
          items: cleanItems,
          farmerNote: this.reqDraftNote.trim(),
          isUrgent: this.reqDraftUrgent,
        });
        const emailNote =
          res?.EmailDeliveryStatus === 'SENT' || res?.EmailDeliveryStatus === 'QUEUED'
            ? ` และแจ้งเตือนเจ้าหน้าที่โซน ${res.ZoneCode || '-'} (กระดิ่งและอีเมล) แล้ว`
            : ` และแจ้งเตือนไปยังกระดิ่งเจ้าหน้าที่โซน ${res.ZoneCode || '-'} แล้ว`;
        this.showReqToast(`ส่งคำขอเบิกปุ๋ยแปลง ${h.PlotCode} เรียบร้อย${emailNote}`);
      }
      this.closeRequisitionModal();
      await this.loadMyRequisitions();
    } catch (err: any) {
      this.reqError.set(err?.error?.error || 'ไม่สามารถส่งคำขอเบิกปุ๋ยได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      this.reqSubmitting.set(false);
    }
  }

  async cancelRequisition(req: any) {
    const id = Number(req?.RequisitionID);
    if (!Number.isInteger(id)) return;
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันยกเลิกคำขอเบิกปุ๋ย',
      message: 'ต้องการยกเลิกและลบคำขอเบิกปุ๋ยรายการนี้ใช่หรือไม่?',
      detail: 'คุณสามารถกดส่งคำขอเบิกปุ๋ยใหม่ได้ทุกเมื่อหลังยกเลิก',
      confirmText: 'ยืนยันยกเลิกคำขอ',
      cancelText: 'กลับไป',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.cancellingReqId.set(id);
    try {
      await this.api.deleteRequisition(id);
      this.myRequisitions.update((list) => list.filter((r) => Number(r.RequisitionID) !== id));
      this.showReqToast('ยกเลิกคำขอเบิกปุ๋ยเรียบร้อยแล้ว');
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถยกเลิกคำขอได้', 'เกิดข้อผิดพลาด');
    } finally {
      this.cancellingReqId.set(null);
    }
  }

  private showReqToast(msg: string) {
    this.reqToast.set(msg);
    setTimeout(() => {
      if (this.reqToast() === msg) this.reqToast.set(null);
    }, 5000);
  }

  async loadHistory() {
    this.isLoadingHistory.set(true);
    try {
      const rows = await this.api.getMySuitabilityHistory();
      const safeRows = rows || [];
      this.history.set(safeRows);
      const validIds = new Set(safeRows.map((r: any) => Number(r.AssessmentID)));
      this.selectedHistoryIds.update((ids) => ids.filter((id) => validIds.has(id)));
    } catch {
      this.history.set([]);
    } finally {
      this.isLoadingHistory.set(false);
    }
  }

  openHistoryTab() {
    this.currentStep.set(4);
    this.loadHistory();
    this.loadMyRequisitions();
  }

  goToSelectPlots() {
    this.currentStep.set(1);
    this.loadMyPlots();
  }

  async loadMyPlots() {
    const farmerId = this.auth.currentUser()?.farmerId;
    if (!farmerId) {
      this.loadError.set('ไม่พบรหัสเกษตรกรในระบบ กรุณาติดต่อเจ้าหน้าที่โรงงาน');
      this.isLoadingPlots.set(false);
      return;
    }

    this.isLoadingPlots.set(true);
    this.loadError.set(null);
    try {
      const previouslySelected = new Set(this.selectedPlots().map((p) => p.PlotID));
      const data = await this.api.getMyPlotsForWizard(farmerId);
      this.plots.set(
        (data || []).map((p) => ({
          ...p,
          selected: previouslySelected.has(p.PlotID),
        }))
      );
    } catch {
      this.loadError.set('ไม่สามารถโหลดรายการแปลงอ้อยของคุณได้');
      this.plots.set([]);
    } finally {
      this.isLoadingPlots.set(false);
    }
  }

  togglePlot(plot: any) {
    const current = this.plots();
    const target = current.find((p) => p.PlotID === plot.PlotID);
    if (target) {
      target.selected = !target.selected;
      this.plots.set([...current]);
    }
  }

  selectAllPlots(select: boolean) {
    const current = this.plots();
    current.forEach((p) => (p.selected = select));
    this.plots.set([...current]);
  }

  async loadSoilForSelectedPlots() {
    const selected = this.selectedPlots();
    if (selected.length === 0) return;

    this.isLoadingSoil.set(true);
    this.plotSoilEntries.set([]);

    const entries = await Promise.all(
      selected.map(async (plot): Promise<PlotSoilEntry> => {
        const district = plot?.District || '';
        const subdistrict = plot?.Subdistrict || '';

        let matchedSeries: any = null;
        let locationLabel = `ต.${subdistrict || '-'} อ.${district || '-'}`;
        try {
          const seriesRes = await this.api.getBuriramSoilSeries(district, subdistrict);
          matchedSeries = seriesRes.matchedSeries || seriesRes.seriesList?.[0] || null;
          if (seriesRes.locationLabel) locationLabel = seriesRes.locationLabel;
        } catch (e) {
          console.warn('Could not load Buriram Soil Series for plot:', plot.PlotCode, e);
        }

        let existingSoilTest: any = null;
        try {
          const test = await this.api.getLatestSoilTest(plot.PlotID);
          if (test && (test.PH !== null || test.OM !== null)) {
            existingSoilTest = test;
          }
        } catch (err) {
          console.warn('Could not fetch existing soil test for plot:', plot.PlotCode, err);
        }

        const isAlreadyAssessed = !!plot.SuitabilityLevel;

        if (existingSoilTest) {
          return {
            plot,
            isAlreadyAssessed,
            previousLevel: plot.SuitabilityLevel || null,
            previousScore: plot.SuitabilityScore ?? null,
            existingSoilTest,
            matchedSeries,
            appliedSeries: null,
            locationLabel,
            soil: {
              ph_value: existingSoilTest.PH,
              organic_matter: existingSoilTest.OM,
              nitrogen: existingSoilTest.NitrogenN,
              phosphorus: existingSoilTest.PhosphorusP,
              potassium: existingSoilTest.PotassiumK,
            },
          };
        }

        // Not tested yet -> auto-apply matched LDD series for this plot's location
        if (matchedSeries) {
          return {
            plot,
            isAlreadyAssessed,
            previousLevel: plot.SuitabilityLevel || null,
            previousScore: plot.SuitabilityScore ?? null,
            existingSoilTest: null,
            matchedSeries,
            appliedSeries: matchedSeries,
            locationLabel,
            soil: {
              ph_value: matchedSeries.defaults.ph_value,
              organic_matter: matchedSeries.defaults.organic_matter,
              nitrogen: matchedSeries.defaults.nitrogen,
              phosphorus: matchedSeries.defaults.phosphorus,
              potassium: matchedSeries.defaults.potassium,
            },
          };
        }

        return {
          plot,
          isAlreadyAssessed,
          previousLevel: plot.SuitabilityLevel || null,
          previousScore: plot.SuitabilityScore ?? null,
          existingSoilTest: null,
          matchedSeries: null,
          appliedSeries: null,
          locationLabel,
          soil: {
            ph_value: null,
            organic_matter: null,
            nitrogen: null,
            phosphorus: null,
            potassium: null,
          },
        };
      })
    );

    this.plotSoilEntries.set(entries);
    this.isLoadingSoil.set(false);
  }

  applySeriesToPlot(entry: PlotSoilEntry) {
    if (!entry.matchedSeries) return;
    entry.appliedSeries = entry.matchedSeries;
    entry.existingSoilTest = null;
    entry.soil = {
      ph_value: entry.matchedSeries.defaults.ph_value,
      organic_matter: entry.matchedSeries.defaults.organic_matter,
      nitrogen: entry.matchedSeries.defaults.nitrogen,
      phosphorus: entry.matchedSeries.defaults.phosphorus,
      potassium: entry.matchedSeries.defaults.potassium,
    };
    this.plotSoilEntries.set([...this.plotSoilEntries()]);
  }

  clearPlotSoil(entry: PlotSoilEntry) {
    entry.appliedSeries = null;
    entry.existingSoilTest = null;
    entry.soil = {
      ph_value: null,
      organic_matter: null,
      nitrogen: null,
      phosphorus: null,
      potassium: null,
    };
    this.plotSoilEntries.set([...this.plotSoilEntries()]);
  }

  onSoilFieldChange() {
    this.plotSoilEntries.set([...this.plotSoilEntries()]);
  }

  async calculateAllPlots() {
    const entries = this.plotSoilEntries();
    if (!entries.length) return;

    this.isLoadingAnalysis.set(true);
    this.analysisError.set(null);
    this.analysisResults.set([]);
    this.activeResultIndex.set(0);

    try {
      const results = await Promise.all(
        entries.map(async (entry) => {
          let source = 'Farmer Portal Entry';
          if (entry.existingSoilTest) {
            source = String(entry.existingSoilTest.Source || 'Lab Test Record').slice(0, 50);
          } else if (entry.appliedSeries) {
            source = `LDD: ${entry.appliedSeries.seriesName || entry.appliedSeries.id}`.slice(0, 50);
          }

          const res = await this.api.calculateSuitability({
            plot_id: entry.plot.PlotID,
            plot_ids: [entry.plot.PlotID],
            ...entry.soil,
            source,
          });
          return { entry, result: res };
        })
      );

      this.analysisResults.set(results);
      this.loadHistory();
      this.loadMyPlots();
    } catch (err: any) {
      console.error(err);
      this.analysisError.set(err?.error?.error || 'ไม่สามารถประมวลผลการประเมินความเหมาะสมได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      this.isLoadingAnalysis.set(false);
    }
  }

  printCurrentReport() {
    const active = this.activeAnalysis();
    if (!active) return;

    const { entry, result: rec } = active;
    printSoilAssessmentReport({
      farmerName: this.currentUser?.fullName || '-',
      quotaCode: this.currentUser?.quotaCode || '-',
      plotLabel: entry.plot.PlotCode,
      locationLabel: entry.locationLabel,
      totalAreaRai: Number(entry.plot.AreaRai || rec.area_rai || 0),
      assessedAt: new Date(),
      soil: {
        ph: entry.soil.ph_value,
        om: entry.soil.organic_matter,
        n: entry.soil.nitrogen,
        p: entry.soil.phosphorus,
        k: entry.soil.potassium,
        source: entry.existingSoilTest?.Source || entry.appliedSeries?.seriesName || 'กรอกข้อมูลเอง',
      },
      suitabilityClass: rec.suitability_class,
      suitabilityScore: rec.suitability_score,
      verdictHeadline: rec.verdict?.headline,
      verdictDetail: rec.verdict?.detail,
      economics: {
        insufficientData: rec.insufficientData,
        predictedYield: rec.predicted_yield,
        predictedTons: rec.predicted_tons,
        predictedRevenue: rec.predicted_revenue,
        totalPredictedRevenue: rec.total_predicted_revenue,
        costPerRai: rec.total_cost,
        totalPlotCost: rec.total_plot_cost,
        netProfit: rec.net_profit,
        roiPct: rec.roi_pct,
        breakEvenYield: rec.break_even_yield,
      },
      improvementSteps: rec.improvement_steps || [],
      recommendations: rec.recommendations || [],
      varieties: rec.recommended_varieties || [],
    });
  }

  printHistoryItem(h: any) {
    printSoilAssessmentReport({
      farmerName: this.currentUser?.fullName || '-',
      quotaCode: this.currentUser?.quotaCode || '-',
      plotLabel: h.PlotCode,
      locationLabel: `ต.${h.Subdistrict || '-'} อ.${h.District || '-'} จ.บุรีรัมย์`,
      totalAreaRai: Number(h.AreaRai || 0),
      assessedAt: h.CreatedAt || h.AssessmentDate,
      soil: {
        ph: h.PH,
        om: h.OM,
        n: h.NitrogenN,
        p: h.PhosphorusP,
        k: h.PotassiumK,
        source: h.SoilSource || '-',
      },
      suitabilityClass: h.SuitabilityLevel,
      suitabilityScore: h.TotalScore,
      economics:
        h.PredictedYieldPerRai != null
          ? {
              insufficientData: false,
              predictedYield: h.PredictedYieldPerRai,
              predictedTons: h.PredictedTons,
            }
          : undefined,
      recommendations: h.recommendations || [],
    });
  }

  isHistorySelected(id: number): boolean {
    return this.selectedHistoryIds().includes(Number(id));
  }

  toggleHistorySelection(id: number) {
    const numId = Number(id);
    if (!Number.isInteger(numId)) return;
    this.selectedHistoryIds.update((ids) =>
      ids.includes(numId) ? ids.filter((x) => x !== numId) : [...ids, numId]
    );
  }

  toggleSelectAllHistory() {
    const visibleIds = this.filteredHistory()
      .map((h) => Number(h.AssessmentID))
      .filter((id) => Number.isInteger(id));

    if (this.allFilteredHistorySelected()) {
      const visibleSet = new Set(visibleIds);
      this.selectedHistoryIds.update((ids) => ids.filter((id) => !visibleSet.has(id)));
    } else {
      const merged = new Set([...this.selectedHistoryIds(), ...visibleIds]);
      this.selectedHistoryIds.set(Array.from(merged));
    }
  }

  clearHistorySelection() {
    this.selectedHistoryIds.set([]);
  }

  async deleteSelectedHistory() {
    const ids = [...this.selectedHistoryIds()];
    if (!ids.length) return;

    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันลบประวัติการประเมินดิน',
      message: `ต้องการลบประวัติการประเมินที่เลือกจำนวน ${ids.length} รายการ ใช่หรือไม่?`,
      detail: 'รายการที่ลบแล้วไม่สามารถกู้คืนได้',
      confirmText: `ยืนยันลบ ${ids.length} รายการ`,
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.isBulkDeleting.set(true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => this.api.deleteSuitabilityAssessment(id))
      );
      const deletedIds = new Set<number>();
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') deletedIds.add(ids[idx]);
      });

      if (deletedIds.size > 0) {
        this.history.update((list) =>
          list.filter((item) => !deletedIds.has(Number(item.AssessmentID)))
        );
        this.selectedHistoryIds.update((list) => list.filter((id) => !deletedIds.has(id)));
        this.loadMyPlots();
      }

      const failedCount = ids.length - deletedIds.size;
      if (failedCount > 0) {
        await this.confirmDialog.alert(`ลบสำเร็จ ${deletedIds.size} รายการ (ไม่สามารถลบได้ ${failedCount} รายการ)`);
      }
    } finally {
      this.isBulkDeleting.set(false);
    }
  }

  async deleteHistoryItem(h: any) {
    const id = Number(h.AssessmentID);
    if (!Number.isInteger(id)) return;
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันลบประวัติการประเมินดิน',
      message: `ต้องการลบประวัติการประเมินของ\nแปลง ${h.PlotCode} ใช่หรือไม่?`,
      detail: 'รายการที่ลบแล้วไม่สามารถกู้คืนได้',
      confirmText: 'ยืนยันการลบ',
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.deletingId.set(id);
    try {
      await this.api.deleteSuitabilityAssessment(id);
      this.history.update((list) => list.filter((item) => Number(item.AssessmentID) !== id));
      this.selectedHistoryIds.update((ids) => ids.filter((x) => x !== id));
      this.loadMyPlots();
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถลบประวัติการประเมินได้ กรุณาลองใหม่อีกครั้ง', 'เกิดข้อผิดพลาด');
    } finally {
      this.deletingId.set(null);
    }
  }

  async nextStep() {
    if (this.currentStep() === 1 && this.selectedPlots().length > 0) {
      this.currentStep.set(2);
      await this.loadSoilForSelectedPlots();
    } else if (this.currentStep() === 2 && this.canRunAnalysis()) {
      this.currentStep.set(3);
      await this.calculateAllPlots();
    }
  }

  prevStep() {
    if (this.currentStep() > 1) {
      this.currentStep.update((s) => s - 1);
    }
  }

  resetWizard() {
    this.currentStep.set(1);
    this.selectAllPlots(false);
    this.plotSoilEntries.set([]);
    this.analysisResults.set([]);
    this.activeResultIndex.set(0);
    this.analysisError.set(null);
  }
}
