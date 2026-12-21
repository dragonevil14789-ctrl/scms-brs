import { Component, OnInit, OnDestroy, signal, computed, inject, effect, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Subscription } from 'rxjs';
import { FarmerService } from '../../services/api/farmer.service';
import { SuitabilityService, StaffSuitabilityItem } from '../../services/api/suitability.service';
import { SoilService, BuriramSoilSeries } from '../../services/api/soil.service';
import { RequisitionService, StaffRequisition } from '../../services/api/requisition.service';
import { ConfirmDialogService } from '../../core/services/confirm-dialog.service';
import { FarmerQuotaResult, FarmerWizardPlot, RecommendationCalculateResult, SoilTest } from '../../models/api.models';
import { printSoilAssessmentReport } from '../../core/utils/soil-report-printer';

interface WizardPlot extends FarmerWizardPlot {
  selected?: boolean;
}

@Component({
  selector: 'app-farmer-wizard',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './farmer-wizard.html',
  styleUrls: ['./farmer-wizard.scss']
})
export class FarmerWizard implements OnInit, OnDestroy {
  private farmerService = inject(FarmerService);
  private suitabilityService = inject(SuitabilityService);
  private soilService = inject(SoilService);
  private requisitionService = inject(RequisitionService);
  private route = inject(ActivatedRoute);
  private confirmDialog = inject(ConfirmDialogService);
  private queryParamSub?: Subscription;

  // Page Mode: Requisition Requests (default) & Soil Assessment Monitoring Center
  activeTab = signal<'requests' | 'monitoring'>('requests');

  // Requisition Requests State (Zone-grouped approval workflow)
  reqItems = signal<StaffRequisition[]>([]);
  reqSummary = signal({
    total: 0,
    pendingCount: 0,
    urgentPendingCount: 0,
    approvedCount: 0,
    pickedUpCount: 0,
    rejectedCount: 0,
    totalApprovedAmount: 0,
    totalPickedUpAmount: 0,
    totalAwaitingPickupAmount: 0,
  });
  reqZones = signal<string[]>([]);
  myAssignedZones = signal<string | null>(null);
  isLoadingReqs = signal<boolean>(true);
  reqError = signal<string | null>(null);
  reqSearch = signal<string>('');
  reqStatus = signal<string>('');
  reqZone = signal<string>('');
  reqUrgentOnly = signal<boolean>(false);

  // ดรอปดาวน์เรียงลำดับคำขอ: ล่าสุด / เก่าสุด
  reqSortOrder = signal<'' | 'latest' | 'oldest'>('');
  private reqLatestSortEffect = effect(() => {
    const order = this.reqSortOrder();
    const items = this.reqItems() as any[];
    if (!order || items.length < 2) return;
    const dir = order === 'latest' ? -1 : 1;
    const sorted = [...items].sort((a, b) => (this.reqTime(a) - this.reqTime(b)) * dir);
    if (sorted.some((x, i) => x !== items[i])) {
      untracked(() => (this.reqItems as any).set(sorted));
    }
  });
  reqMyZonesOnly = signal<boolean>(false);
  reviewNotes: Record<number, string> = {};
  draftPrices: Record<number, Record<number, number | null>> = {};
  editingPriceReqId = signal<number | null>(null);
  savingPriceReqId = signal<number | null>(null);
  reviewingReqId = signal<number | null>(null);
  pickingUpReqId = signal<number | null>(null);
  deletingReqId = signal<number | null>(null);
  isRefreshingReqs = signal<boolean>(false);
  reqRefreshDone = signal<boolean>(false);
  isRefreshingFeed = signal<boolean>(false);
  feedRefreshDone = signal<boolean>(false);
  private reqRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private feedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  expandedReqIds = signal<number[]>([]);
  readonly reqPageSize = 10;
  reqPage = signal<number>(1);
  private reqSearchTimer: any = null;

  reqTotalPages = computed(() => Math.max(1, Math.ceil(this.reqItems().length / this.reqPageSize)));

  pagedReqItems = computed(() => {
    const items = this.reqItems();
    const safePage = Math.min(Math.max(1, this.reqPage()), this.reqTotalPages());
    const start = (safePage - 1) * this.reqPageSize;
    return items.slice(start, start + this.reqPageSize);
  });

  reqPageRange = computed(() => {
    const total = this.reqItems().length;
    if (total === 0) return { start: 0, end: 0, total: 0 };
    const safePage = Math.min(Math.max(1, this.reqPage()), this.reqTotalPages());
    const start = (safePage - 1) * this.reqPageSize + 1;
    const end = Math.min(total, safePage * this.reqPageSize);
    return { start, end, total };
  });

  reqGroupedByZone = computed(() => {
    const groups = new Map<string, StaffRequisition[]>();
    for (const r of this.pagedReqItems()) {
      const z = r.ZoneCode ? `โซน ${r.ZoneCode}` : 'ไม่ระบุโซน';
      if (!groups.has(z)) groups.set(z, []);
      groups.get(z)!.push(r);
    }
    return Array.from(groups.entries()).map(([zoneLabel, items]) => ({
      zoneLabel,
      items,
      pendingCount: items.filter((i) => i.Status === 'PENDING').length,
    }));
  });

  // Monitoring Center State
  feedItems = signal<StaffSuitabilityItem[]>([]);
  feedSummary = signal({
    totalAssessments: 0,
    uniquePlots: 0,
    uniqueFarmers: 0,
    goodCount: 0,
    needsActionCount: 0,
    totalAreaRai: 0,
  });
  feedZones = signal<string[]>([]);
  isLoadingFeed = signal<boolean>(true);
  feedError = signal<string | null>(null);
  feedSearch = signal<string>('');
  feedLevel = signal<string>('');
  feedZone = signal<string>('');
  deletingId = signal<number | null>(null);

  currentStep = signal<number>(1);

  // Step 1: Farmer Info
  quotaCode = signal<string>('');
  farmer = signal<FarmerQuotaResult | null>(null);
  isLoadingFarmer = signal<boolean>(false);
  farmerError = signal<string>('');

  // Step 2: Plots (Multi-select enabled)
  plots = signal<WizardPlot[]>([]);
  isLoadingPlots = signal<boolean>(false);

  // Step 3: Soil Data
  soilData = signal<{
    ph_value: number | null;
    organic_matter: number | null;
    nitrogen: number | null;
    phosphorus: number | null;
    potassium: number | null;
  }>({
    ph_value: null,
    organic_matter: null,
    nitrogen: null,
    phosphorus: null,
    potassium: null
  });

  existingSoilTest = signal<SoilTest | null>(null);
  isLoadingSoil = signal<boolean>(false);

  // Buriram Soil Series (LDD Reference System)
  soilSeriesList = signal<BuriramSoilSeries[]>([]);
  suggestedSeriesId = signal<string>('Suk');
  matchedSoilSeries = signal<BuriramSoilSeries | null>(null);
  soilLocationLabel = signal<string>('');
  appliedSeries = signal<BuriramSoilSeries | null>(null);

  // Step 4: Analysis
  recommendation = signal<RecommendationCalculateResult | null>(null);
  isLoadingAnalysis = signal<boolean>(false);

  // Computed
  selectedPlots = computed(() => this.plots().filter(p => p.selected));
  selectedPlot = computed(() => this.selectedPlots()[0] || null);
  totalSelectedArea = computed(() => {
    const sum = this.selectedPlots().reduce((acc, p) => acc + (p.AreaRai || 0), 0);
    return Math.round(sum * 100) / 100;
  });

  ngOnInit() {
    this.queryParamSub = this.route.queryParamMap.subscribe((params) => {
      const tab = params.get('tab');
      const zone = params.get('zone');
      const nextTab: 'requests' | 'monitoring' = tab === 'monitoring' ? 'monitoring' : 'requests';
      this.activeTab.set(nextTab);
      this.reqZone.set(zone || '');
      if (nextTab === 'monitoring') {
        this.loadStaffFeed();
      } else {
        this.loadRequisitions();
      }
    });
  }

  ngOnDestroy() {
    this.queryParamSub?.unsubscribe();
    if (this.reqSearchTimer) {
      clearTimeout(this.reqSearchTimer);
      this.reqSearchTimer = null;
    }
    if (this.reqRefreshTimer) {
      clearTimeout(this.reqRefreshTimer);
      this.reqRefreshTimer = null;
    }
    if (this.feedRefreshTimer) {
      clearTimeout(this.feedRefreshTimer);
      this.feedRefreshTimer = null;
    }
  }

  async loadRequisitions() {
    this.isLoadingReqs.set(true);
    this.reqError.set(null);
    try {
      const res = await this.requisitionService.list({
        status: this.reqStatus() || undefined,
        zone: this.reqZone() || undefined,
        search: this.reqSearch().trim() || undefined,
        urgentOnly: this.reqUrgentOnly(),
        myZonesOnly: this.reqMyZonesOnly(),
      });
      const rows = res.data || [];
      this.reqItems.set(rows);
      for (const r of rows) {
        if (this.editingPriceReqId() !== r.RequisitionID) {
          const map: Record<number, number | null> = {};
          (r.Items || []).forEach((it, idx) => {
            map[idx] = it.amount != null ? Number(it.amount) : null;
          });
          this.draftPrices[r.RequisitionID] = map;
        }
      }
      if (res.summary) this.reqSummary.set(res.summary);
      if (res.zones) this.reqZones.set(res.zones);
      this.myAssignedZones.set(res.myAssignedZones || null);
    } catch (err) {
      console.error(err);
      this.reqError.set('ไม่สามารถโหลดรายการคำขอเบิกปุ๋ยจากชาวไร่ได้');
    } finally {
      this.isLoadingReqs.set(false);
    }
  }

  async refreshRequisitions() {
    if (this.isRefreshingReqs()) return;
    this.isRefreshingReqs.set(true);
    this.reqRefreshDone.set(false);
    if (this.reqRefreshTimer) clearTimeout(this.reqRefreshTimer);
    // Reset active filters so Refresh always brings back the full, up-to-date list
    this.reqStatus.set('');
    this.reqZone.set('');
    this.reqSearch.set('');
    this.reqUrgentOnly.set(false);
    this.reqMyZonesOnly.set(false);
    this.reqPage.set(1);
    try {
      window.dispatchEvent(new CustomEvent('scms:refresh-notifications'));
      await Promise.all([
        this.loadRequisitions(),
        new Promise((resolve) => setTimeout(resolve, 420)),
      ]);
      this.reqRefreshDone.set(true);
      this.reqRefreshTimer = setTimeout(() => this.reqRefreshDone.set(false), 1800);
    } finally {
      this.isRefreshingReqs.set(false);
    }
  }

  setReqStatus(st: string) {
    this.reqStatus.set(st);
    this.reqPage.set(1);
    this.loadRequisitions();
  }

  onReqSearchChange(val: string) {
    this.reqSearch.set(val);
    this.reqPage.set(1);
    if (this.reqSearchTimer) clearTimeout(this.reqSearchTimer);
    this.reqSearchTimer = setTimeout(() => {
      this.loadRequisitions();
    }, 220);
  }

  goToReqPage(next: number) {
    const clamped = Math.min(Math.max(1, next), this.reqTotalPages());
    this.reqPage.set(clamped);
  }

  isReqExpanded(req: StaffRequisition): boolean {
    return (
      this.editingPriceReqId() === req.RequisitionID ||
      this.expandedReqIds().includes(req.RequisitionID)
    );
  }

  toggleReqExpand(reqId: number) {
    this.expandedReqIds.update((list) =>
      list.includes(reqId) ? list.filter((id) => id !== reqId) : [...list, reqId]
    );
  }

  compactItemsPreview(req: StaffRequisition): string {
    const items = req.Items || [];
    if (!items.length) return 'ไม่มีรายการ';
    return items
      .map((it) => `${it.name} (${it.qty}${it.unit ? ' ' + it.unit : ''})`)
      .join(' · ');
  }

  async togglePickedUp(req: StaffRequisition, pickedUp: boolean) {
    const confirmed = await this.confirmDialog.confirm({
      title: pickedUp ? 'ยืนยันเข้ารับปุ๋ย/วัสดุ' : 'ย้อนสถานะเป็นรอรับของ',
      message: pickedUp
        ? `ยืนยันว่า ${req.FarmerName} (แปลง ${req.PlotCode}) เข้ารับปุ๋ย/วัสดุเรียบร้อยแล้วใช่หรือไม่?`
        : `ต้องการย้อนสถานะของ ${req.FarmerName} กลับเป็น "อนุมัติแล้ว (รอรับของ)" ใช่หรือไม่?`,
      confirmText: pickedUp ? 'ยืนยันรับของแล้ว' : 'ยืนยันย้อนสถานะ',
      cancelText: 'ยกเลิก',
      tone: pickedUp ? 'confirm' : 'danger',
    });
    if (!confirmed) return;

    this.pickingUpReqId.set(req.RequisitionID);
    try {
      await this.requisitionService.markPickedUp(req.RequisitionID, pickedUp);
      await this.loadRequisitions();
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถอัปเดตสถานะการรับของได้', 'เกิดข้อผิดพลาด');
    } finally {
      this.pickingUpReqId.set(null);
    }
  }

  private reqTime(x: any): number {
    const raw = x?.CreatedAt ?? x?.RequestedAt ?? x?.RequestDate ?? x?.created_at ?? x?.UpdatedAt;
    const t = raw ? new Date(raw).getTime() : NaN;
    return Number.isFinite(t) ? t : Number(x?.RequisitionID ?? x?.RequestID ?? x?.id ?? 0);
  }

  setReqSortOrder(v: string) {
    const val: '' | 'latest' | 'oldest' = v === 'latest' || v === 'oldest' ? v : '';
    this.reqSortOrder.set(val);
    this.reqPage.set(1);
    if (!val) this.loadRequisitions();
  }

  toggleReqUrgentOnly() {
    this.reqUrgentOnly.update((v) => !v);
    this.reqPage.set(1);
    this.loadRequisitions();
  }

  toggleReqMyZonesOnly() {
    this.reqMyZonesOnly.update((v) => !v);
    this.reqPage.set(1);
    this.loadRequisitions();
  }

  isEditingPrice(req: StaffRequisition): boolean {
    return req.Status === 'PENDING' || this.editingPriceReqId() === req.RequisitionID;
  }

  startEditPricing(req: StaffRequisition) {
    const map: Record<number, number | null> = {};
    (req.Items || []).forEach((it, idx) => {
      map[idx] = it.amount != null ? Number(it.amount) : null;
    });
    this.draftPrices[req.RequisitionID] = map;
    this.editingPriceReqId.set(req.RequisitionID);
  }

  cancelEditPricing() {
    this.editingPriceReqId.set(null);
  }

  getDraftItemPrice(reqId: number, idx: number): number | null {
    return this.draftPrices[reqId]?.[idx] ?? null;
  }

  setDraftItemPrice(reqId: number, idx: number, raw: any) {
    if (!this.draftPrices[reqId]) this.draftPrices[reqId] = {};
    if (raw === '' || raw === null || raw === undefined) {
      this.draftPrices[reqId][idx] = null;
      return;
    }
    const n = Number(raw);
    this.draftPrices[reqId][idx] = Number.isFinite(n) && n >= 0 ? n : null;
  }

  getRequisitionDisplayTotal(req: StaffRequisition): number {
    if (this.isEditingPrice(req)) {
      const map = this.draftPrices[req.RequisitionID] || {};
      const sum = (req.Items || []).reduce((acc, _it, idx) => acc + (Number(map[idx]) || 0), 0);
      return Math.round(sum * 100) / 100;
    }
    if (Number(req.TotalApprovedAmount || 0) > 0) {
      return Number(req.TotalApprovedAmount);
    }
    return (req.Items || []).reduce((acc, it) => acc + (Number(it.amount) || 0), 0);
  }

  getRoiInsight(req: StaffRequisition): { ratioPct: number | null; label: string; tone: string } {
    const amount = this.getRequisitionDisplayTotal(req);
    const rev = Number(req.ExpectedRevenue || 0);
    if (amount <= 0) {
      return { ratioPct: null, label: 'กรอกราคาแต่ละรายการเพื่อดูสัดส่วนความคุ้มทุน', tone: 'neutral' };
    }
    if (rev <= 0) {
      return { ratioPct: null, label: 'ไม่มีข้อมูลคาดการณ์รายได้แปลงนี้', tone: 'neutral' };
    }
    const pct = Math.round((amount / rev) * 1000) / 10;
    if (pct <= 25) return { ratioPct: pct, label: `คุ้มทุนดี (${pct}% ของรายได้อ้อยคาดการณ์)`, tone: 'good' };
    if (pct <= 45) return { ratioPct: pct, label: `อยู่ในเกณฑ์เหมาะสม (${pct}% ของรายได้อ้อย)`, tone: 'ok' };
    if (pct <= 65) return { ratioPct: pct, label: `ต้นทุนค่อนข้างสูง (${pct}% ของรายได้อ้อย)`, tone: 'warn' };
    return { ratioPct: pct, label: `เสี่ยงเกินงบ (${pct}% ของรายได้อ้อย — ควรตรวจสอบ)`, tone: 'danger' };
  }

  private buildPricedItems(req: StaffRequisition) {
    const map = this.draftPrices[req.RequisitionID] || {};
    return (req.Items || []).map((it, idx) => ({
      ...it,
      amount: map[idx] != null && Number.isFinite(Number(map[idx])) ? Number(map[idx]) : 0,
    }));
  }

  async savePricingOnly(req: StaffRequisition) {
    const pricedItems = this.buildPricedItems(req);
    const total = pricedItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);
    this.savingPriceReqId.set(req.RequisitionID);
    try {
      await this.requisitionService.updatePricing(req.RequisitionID, {
        items: pricedItems,
        totalApprovedAmount: total,
      });
      this.editingPriceReqId.set(null);
      delete this.draftPrices[req.RequisitionID];
      window.dispatchEvent(new CustomEvent('scms:refresh-notifications'));
      await this.loadRequisitions();
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถบันทึกยอดเงินได้', 'เกิดข้อผิดพลาด');
    } finally {
      this.savingPriceReqId.set(null);
    }
  }

  async reviewRequisition(req: StaffRequisition, decision: 'APPROVED' | 'REJECTED') {
    const pricedItems = this.buildPricedItems(req);
    const total = pricedItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);

    const amountText = decision === 'APPROVED'
      ? (total > 0 ? ` ยอดรวม ${total.toLocaleString('th-TH')} บาท` : ' (ยังไม่ได้ระบุยอดเงิน — 0 บาท)')
      : '';
    const confirmed = await this.confirmDialog.confirm({
      title: decision === 'APPROVED' ? 'ยืนยันอนุมัติคำขอเบิกปุ๋ย' : 'ยืนยันไม่อนุมัติคำขอ',
      message: `ยืนยัน${decision === 'APPROVED' ? 'อนุมัติคำขอเบิกปุ๋ย' + amountText : 'ไม่อนุมัติคำขอเบิกปุ๋ย'} ของ ${req.FarmerName} (แปลง ${req.PlotCode}) ใช่หรือไม่?`,
      confirmText: decision === 'APPROVED' ? 'ยืนยันอนุมัติ' : 'ยืนยันไม่อนุมัติ',
      cancelText: 'ยกเลิก',
      tone: decision === 'APPROVED' ? 'confirm' : 'danger',
    });
    if (!confirmed) return;

    this.reviewingReqId.set(req.RequisitionID);
    try {
      const note = (this.reviewNotes[req.RequisitionID] || '').trim();
      await this.requisitionService.review(req.RequisitionID, {
        status: decision,
        adminNote: note || undefined,
        items: decision === 'APPROVED' ? pricedItems : undefined,
        totalApprovedAmount: decision === 'APPROVED' ? total : 0,
      });
      delete this.draftPrices[req.RequisitionID];
      window.dispatchEvent(new CustomEvent('scms:refresh-notifications'));
      await this.loadRequisitions();
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถบันทึกผลการพิจารณาได้', 'เกิดข้อผิดพลาด');
    } finally {
      this.reviewingReqId.set(null);
    }
  }

  async deleteRequisition(req: StaffRequisition) {
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันลบคำขอเบิกปุ๋ย',
      message: `ต้องการลบคำขอเบิกปุ๋ยของ ${req.FarmerName} (แปลง ${req.PlotCode}) ใช่หรือไม่?`,
      detail: 'รายการที่ลบแล้วไม่สามารถกู้คืนได้',
      confirmText: 'ยืนยันการลบ',
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.deletingReqId.set(req.RequisitionID);
    try {
      await this.requisitionService.delete(req.RequisitionID);
      window.dispatchEvent(new CustomEvent('scms:refresh-notifications'));
      await this.loadRequisitions();
    } catch {
      await this.confirmDialog.alert('ไม่สามารถลบคำขอได้', 'เกิดข้อผิดพลาด');
    } finally {
      this.deletingReqId.set(null);
    }
  }

  emailStatusLabel(req: StaffRequisition): string {
    if (req.EmailDeliveryStatus === 'SENT') return `ส่งอีเมลแจ้งเตือนแล้ว (${req.EmailRecipientCount} คน)`;
    if (req.EmailDeliveryStatus === 'QUEUED') return 'กำลังส่งอีเมลแจ้งเตือน...';
    if (req.EmailDeliveryStatus === 'SKIPPED_NO_SMTP') return 'แจ้งเตือนกระดิ่งหน้าเว็บ (รอตั้งค่า SMTP)';
    if (req.EmailDeliveryStatus === 'NO_RECIPIENTS') return 'แจ้งเตือนกระดิ่งหน้าเว็บ (ไม่มีผู้รับเมลในโซนนี้)';
    if (req.EmailDeliveryStatus === 'FAILED') return 'ส่งอีเมลไม่สำเร็จ (แจ้งกระดิ่งแล้ว)';
    return 'แจ้งเตือนกระดิ่งหน้าเว็บ';
  }

  async loadStaffFeed() {
    this.isLoadingFeed.set(true);
    this.feedError.set(null);
    try {
      const res = await this.suitabilityService.staffFeed({
        search: this.feedSearch().trim() || undefined,
        level: this.feedLevel() || undefined,
        zone: this.feedZone() || undefined,
        limit: 150,
      });
      this.feedItems.set(res.data || []);
      if (res.summary) this.feedSummary.set(res.summary);
      if (res.zones) this.feedZones.set(res.zones);
    } catch (err) {
      console.error(err);
      this.feedError.set('ไม่สามารถโหลดรายการประเมินดินจากชาวไร่ได้');
    } finally {
      this.isLoadingFeed.set(false);
    }
  }

  async refreshStaffFeed() {
    if (this.isRefreshingFeed()) return;
    this.isRefreshingFeed.set(true);
    this.feedRefreshDone.set(false);
    if (this.feedRefreshTimer) clearTimeout(this.feedRefreshTimer);
    try {
      await Promise.all([
        this.loadStaffFeed(),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      this.feedRefreshDone.set(true);
      this.feedRefreshTimer = setTimeout(() => this.feedRefreshDone.set(false), 1800);
    } finally {
      this.isRefreshingFeed.set(false);
    }
  }

  setFeedLevel(lvl: string) {
    this.feedLevel.set(lvl);
    this.loadStaffFeed();
  }

  clearFeedFilters() {
    this.feedSearch.set('');
    this.feedLevel.set('');
    this.feedZone.set('');
    this.loadStaffFeed();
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

  getRequisitionSummary(item: StaffSuitabilityItem): string[] {
    const area = Number(item.AreaRai || 0);
    const factors = new Set(
      (item.recommendations || []).map((r) => String(r.type || '').trim().toLowerCase())
    );
    const tags: string[] = [];
    if (factors.has('ph')) {
      const kg = Math.round(area * 150).toLocaleString('th-TH');
      tags.push(`ปูนขาว/โดโลไมต์ ${area > 0 ? kg + ' กก.' : '150 กก./ไร่'}`);
    }
    if (factors.has('om')) {
      const tons = (area * 2).toLocaleString('th-TH', { maximumFractionDigits: 1 });
      tags.push(`ปุ๋ยคอก/ขี้เค้ก ${area > 0 ? tons + ' ตัน' : '2 ตัน/ไร่'}`);
    }
    if (factors.has('phosphorus') || factors.has('p')) {
      const bags = Math.max(1, Math.ceil(area));
      tags.push(`ปุ๋ยรองพื้น (P) ${area > 0 ? bags + ' กระสอบ' : '50 กก./ไร่'}`);
    }
    if (factors.has('potassium') || factors.has('k')) {
      const bags = Math.max(1, Math.ceil(area));
      tags.push(`ปุ๋ยเพิ่มความหวาน (K) ${area > 0 ? bags + ' กระสอบ' : '50 กก./ไร่'}`);
    }
    if (tags.length === 0) {
      tags.push('ดินอยู่ในเกณฑ์ดี ไม่ต้องเบิกวัสดุปรับปรุงดินเพิ่มเติม');
    }
    return tags;
  }

  printFeedItem(item: StaffSuitabilityItem) {
    printSoilAssessmentReport({
      farmerName: item.FarmerName || '-',
      quotaCode: item.QuotaCode || '-',
      plotLabel: item.PlotCode,
      locationLabel: `ต.${item.Subdistrict || '-'} อ.${item.District || '-'} จ.บุรีรัมย์`,
      totalAreaRai: Number(item.AreaRai || 0),
      assessedAt: item.CreatedAt || item.AssessmentDate,
      soil: {
        ph: item.PH,
        om: item.OM,
        n: item.NitrogenN,
        p: item.PhosphorusP,
        k: item.PotassiumK,
        source: item.SoilSource || '-',
      },
      suitabilityClass: item.SuitabilityLevel,
      suitabilityScore: item.TotalScore,
      economics:
        item.PredictedYieldPerRai != null
          ? {
              insufficientData: false,
              predictedYield: item.PredictedYieldPerRai,
              predictedTons: item.PredictedTons,
            }
          : undefined,
      recommendations: item.recommendations || [],
    });
  }

  async deleteFeedItem(item: StaffSuitabilityItem) {
    const id = Number(item.AssessmentID);
    if (!Number.isInteger(id)) return;
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันลบประวัติการประเมินดิน',
      message: `ต้องการลบประวัติการประเมินของแปลง ${item.PlotCode} (${item.FarmerName}) ใช่หรือไม่?`,
      detail: 'รายการที่ลบแล้วไม่สามารถกู้คืนได้',
      confirmText: 'ยืนยันการลบ',
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.deletingId.set(id);
    try {
      await this.suitabilityService.deleteAssessment(id);
      await this.loadStaffFeed();
    } catch {
      await this.confirmDialog.alert('ไม่สามารถลบรายการประเมินได้ กรุณาลองใหม่อีกครั้ง', 'เกิดข้อผิดพลาด');
    } finally {
      this.deletingId.set(null);
    }
  }

  selectQuickQuota(code: string) {
    this.quotaCode.set(code);
    this.searchFarmer();
  }

  async searchFarmer() {
    if (!this.quotaCode()) return;
    this.isLoadingFarmer.set(true);
    this.farmerError.set('');

    try {
      this.farmer.set(await this.farmerService.byQuotaCode(this.quotaCode()));
    } catch (err) {
      this.farmerError.set(err instanceof HttpErrorResponse && err.status === 404
        ? 'ไม่พบข้อมูลเกษตรกรตามรหัสโควตานี้'
        : 'ไม่สามารถค้นหาข้อมูลเกษตรกรได้ กรุณาลองใหม่อีกครั้ง');
      this.farmer.set(null);
    } finally {
      this.isLoadingFarmer.set(false);
    }
  }

  async loadPlots() {
    const f = this.farmer();
    if (!f) return;
    this.isLoadingPlots.set(true);
    try {
      const data = await this.farmerService.plotsForFarmer(f.FarmerID);
      this.plots.set(data.map((p) => ({ ...p, selected: false })));
    } catch (err) {
      console.error(err);
      this.plots.set([]);
    } finally {
      this.isLoadingPlots.set(false);
    }
  }

  togglePlot(plot: WizardPlot) {
    const current = this.plots();
    const target = current.find(p => p.PlotID === plot.PlotID);
    if (target) {
      target.selected = !target.selected;
      this.plots.set([...current]);
    }
  }

  selectAllPlots(select: boolean) {
    const current = this.plots();
    current.forEach(p => p.selected = select);
    this.plots.set([...current]);
  }

  async loadSoilForSelectedPlots() {
    const selected = this.selectedPlots();
    if (selected.length === 0) return;

    this.isLoadingSoil.set(true);
    this.existingSoilTest.set(null);
    this.appliedSeries.set(null);

    const primaryPlot = selected[0];
    const district = primaryPlot?.District || '';
    const subdistrict = primaryPlot?.Subdistrict || '';

    // 1. Fetch official Buriram Soil Series list & smart suggestion for this subdistrict/district
    try {
      const seriesRes = await this.soilService.getBuriramSeries(district, subdistrict);
      this.soilSeriesList.set(seriesRes.seriesList || []);
      this.suggestedSeriesId.set(seriesRes.suggestedId || 'Suk');
      this.matchedSoilSeries.set(seriesRes.matchedSeries || seriesRes.seriesList?.[0] || null);
      this.soilLocationLabel.set(seriesRes.locationLabel || 'จังหวัดบุรีรัมย์');
    } catch (e) {
      console.warn('Could not load Buriram Soil Series:', e);
    }

    // 2. If single plot selected, check if real lab soil test exists in database
    if (selected.length === 1) {
      try {
        const test = await this.soilService.latestTest(primaryPlot.PlotID);
        if (test && (test.PH !== null || test.OM !== null)) {
          this.existingSoilTest.set(test);
          this.soilData.set({
            ph_value: test.PH,
            organic_matter: test.OM,
            nitrogen: test.NitrogenN,
            phosphorus: test.PhosphorusP,
            potassium: test.PotassiumK
          });
          this.isLoadingSoil.set(false);
          return;
        }
      } catch (err) {
        console.warn('Could not fetch existing soil test for plot:', err);
      }
    }

    // 3. Default: Auto-apply matched Buriram Soil Series so the form is ready immediately
    const matched = this.matchedSoilSeries();
    if (matched) {
      this.applySoilSeries(matched);
    } else {
      this.soilData.set({
        ph_value: null,
        organic_matter: null,
        nitrogen: null,
        phosphorus: null,
        potassium: null
      });
    }
    this.isLoadingSoil.set(false);
  }

  applySoilSeries(series: BuriramSoilSeries) {
    this.appliedSeries.set(series);
    this.existingSoilTest.set(null);
    this.soilData.set({
      ph_value: series.defaults.ph_value,
      organic_matter: series.defaults.organic_matter,
      nitrogen: series.defaults.nitrogen,
      phosphorus: series.defaults.phosphorus,
      potassium: series.defaults.potassium
    });
  }

  clearSoilInputs() {
    this.appliedSeries.set(null);
    this.soilData.set({
      ph_value: null,
      organic_matter: null,
      nitrogen: null,
      phosphorus: null,
      potassium: null
    });
  }

  async calculateRecommendation() {
    const selected = this.selectedPlots();
    if (selected.length === 0) return;
    this.isLoadingAnalysis.set(true);

    let source = 'Farmer Wizard Manual Entry';
    if (this.existingSoilTest()) {
      source = String(this.existingSoilTest()?.Source || 'Lab Test Record').slice(0, 50);
    } else if (this.appliedSeries()) {
      source = `LDD: ${this.appliedSeries()?.seriesName || ''}`.slice(0, 50);
    }

    try {
      this.recommendation.set(await this.suitabilityService.calculate({
        plot_id: selected[0].PlotID,
        plot_ids: selected.map(p => p.PlotID),
        ...this.soilData(),
        source
      }));
      this.loadStaffFeed();
    } catch (err) {
      console.error(err);
      this.recommendation.set(null);
    } finally {
      this.isLoadingAnalysis.set(false);
    }
  }

  async nextStep() {
    if (this.currentStep() === 1 && this.farmer()) {
      await this.loadPlots();
      this.currentStep.update(s => s + 1);
    } else if (this.currentStep() === 2 && this.selectedPlots().length > 0) {
      await this.loadSoilForSelectedPlots();
      this.currentStep.update(s => s + 1);
    } else if (this.currentStep() === 3) {
      await this.calculateRecommendation();
      this.currentStep.update(s => s + 1);
    }
  }

  prevStep() {
    if (this.currentStep() > 1) {
      this.currentStep.update(s => s - 1);
    }
  }

  resetWizard() {
    this.currentStep.set(1);
    this.quotaCode.set('');
    this.farmer.set(null);
    this.plots.set([]);
    this.existingSoilTest.set(null);
    this.appliedSeries.set(null);
    this.recommendation.set(null);
  }
}
