import { Component, OnInit, OnDestroy, signal, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink, ActivatedRoute } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { Subscription } from 'rxjs';
import { FarmerService } from '../../services/api/farmer.service';
import { ConfirmDialogService } from '../../core/services/confirm-dialog.service';
import { CitizenRegistrationResponse, FarmerListItem, FarmerOverview } from '../../models/api.models';

@Component({
  imports: [CommonModule, FormsModule, RouterLink],
  selector: 'app-farmers',
  styleUrl: './farmers.scss',
  templateUrl: './farmers.html',
  standalone: true,
})
export class Farmers implements OnInit, OnDestroy {
  private farmerService = inject(FarmerService);
  private route = inject(ActivatedRoute);
  private confirmDialog = inject(ConfirmDialogService);
  private queryParamSub?: Subscription;

  readonly pageSize = 15;
  farmers = signal<FarmerListItem[]>([]);
  zones = signal<string[]>([]);
  districts = signal<string[]>([]);
  subdistricts = signal<string[]>([]);
  caneTypes = signal<string[]>([]);
  total = signal(0);
  page = signal(1);
  isLoading = signal(true);
  isRefreshing = signal(false);
  refreshDone = signal(false);
  error = signal<string | null>(null);
  private refreshDoneTimer: ReturnType<typeof setTimeout> | null = null;
  selectedFarmer = signal<FarmerOverview | null>(null);
  isDetailLoading = signal(false);

  // Filters
  search = '';
  selectedZone = '';
  selectedDistrict = '';
  selectedSubdistrict = '';
  selectedCaneType = '';
  selectedSort = '';
  selectedCitizenStatus = '';
  private fetchRequestToken = 0;

  // Citizen ID Registration Modal state
  citizenModalFarmer = signal<FarmerListItem | null>(null);
  citizenIdInput = '';
  phoneInput = '';
  isSavingCitizen = signal(false);
  revokingFarmerId = signal<number | null>(null);
  citizenError = signal<string | null>(null);
  citizenSuccess = signal<CitizenRegistrationResponse | null>(null);

  ngOnInit() {
    this.queryParamSub = this.route.queryParamMap.subscribe(params => {
      const q = params.get('q');
      const zone = params.get('zone');
      const district = params.get('district');
      const subdistrict = params.get('subdistrict');
      this.search = q ?? '';
      this.selectedZone = zone ?? '';
      this.selectedDistrict = district ?? '';
      this.selectedSubdistrict = subdistrict ?? '';
      void Promise.all([this.fetchFilters(), this.fetchFarmers(true)]);
    });
  }

  ngOnDestroy() {
    this.queryParamSub?.unsubscribe();
    if (this.refreshDoneTimer) {
      clearTimeout(this.refreshDoneTimer);
      this.refreshDoneTimer = null;
    }
  }

  async refreshAll() {
    if (this.isRefreshing()) return;
    this.isRefreshing.set(true);
    this.refreshDone.set(false);
    if (this.refreshDoneTimer) clearTimeout(this.refreshDoneTimer);
    try {
      await Promise.all([
        this.fetchFilters(),
        this.fetchFarmers(false),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      this.refreshDone.set(true);
      this.refreshDoneTimer = setTimeout(() => this.refreshDone.set(false), 1800);
    } finally {
      this.isRefreshing.set(false);
    }
  }

  get totalPages() {
    return Math.max(1, Math.ceil(this.total() / this.pageSize));
  }

  get listedArea() {
    return this.farmers().reduce((sum, farmer) => sum + Number(farmer.TotalAreaRai || 0), 0);
  }

  get listedPlots() {
    return this.farmers().reduce((sum, farmer) => sum + Number(farmer.PlotCount || 0), 0);
  }

  get cleanCitizenDigits(): string {
    return this.citizenIdInput.replace(/\D/g, '').slice(0, 13);
  }

  get previewPasswordLast5(): string {
    const digits = this.cleanCitizenDigits;
    return digits.length === 13 ? digits.slice(-5) : '-----';
  }

  get isThaiChecksumValid(): boolean {
    const id = this.cleanCitizenDigits;
    if (id.length !== 13) return false;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(id[i]) * (13 - i);
    return ((11 - (sum % 11)) % 10) === Number(id[12]);
  }

  formatCitizenId(id: string | null | undefined): string {
    if (!id) return '-';
    const d = id.replace(/\D/g, '');
    if (d.length !== 13) return id;
    return `${d.slice(0, 1)}-${d.slice(1, 5)}-${d.slice(5, 10)}-${d.slice(10, 12)}-${d.slice(12)}`;
  }

  setCitizenTab(status: '' | 'registered' | 'unregistered') {
    this.selectedCitizenStatus = status;
    this.fetchFarmers(true);
  }

  async fetchFilters() {
    try {
      const data = await this.farmerService.filters({
        zone: this.selectedZone || undefined,
        district: this.selectedDistrict || undefined,
        subdistrict: this.selectedSubdistrict || undefined,
      });
      this.zones.set(data.zones || []);
      this.districts.set(data.districts || []);
      this.subdistricts.set(data.subdistricts || []);
      this.caneTypes.set(data.caneTypes || []);
    } catch {
      // The list remains usable even when optional filter values cannot be loaded.
    }
  }

  async onFilterCascade(level: 'zone' | 'district') {
    if (level === 'zone') {
      this.selectedDistrict = '';
      this.selectedSubdistrict = '';
    } else if (level === 'district') {
      this.selectedSubdistrict = '';
    }
    await this.fetchFilters();
    this.fetchFarmers(true);
  }

  async fetchFarmers(resetPage = false) {
    if (resetPage) this.page.set(1);
    const requestToken = ++this.fetchRequestToken;
    this.isLoading.set(true);
    this.error.set(null);

    try {
      const data = await this.farmerService.list({
        page: this.page(),
        pageSize: this.pageSize,
        search: this.search.trim() || undefined,
        zone: this.selectedZone || undefined,
        district: this.selectedDistrict || undefined,
        subdistrict: this.selectedSubdistrict || undefined,
        caneType: this.selectedCaneType || undefined,
        sort: this.selectedSort || undefined,
        citizenStatus: this.selectedCitizenStatus || undefined,
      });
      if (requestToken !== this.fetchRequestToken) return;
      this.farmers.set(data.data || []);
      this.total.set(Number(data.total || 0));
    } catch (err) {
      if (requestToken !== this.fetchRequestToken) return;
      this.error.set(this.describeError(err, 'ไม่สามารถดึงข้อมูลเกษตรกรได้'));
    } finally {
      if (requestToken === this.fetchRequestToken) this.isLoading.set(false);
    }
  }

  changePage(nextPage: number) {
    if (nextPage < 1 || nextPage > this.totalPages || nextPage === this.page()) return;
    this.page.set(nextPage);
    this.fetchFarmers();
  }

  async resetFilters() {
    this.search = '';
    this.selectedZone = '';
    this.selectedDistrict = '';
    this.selectedSubdistrict = '';
    this.selectedCaneType = '';
    this.selectedSort = '';
    this.selectedCitizenStatus = '';
    await this.fetchFilters();
    this.fetchFarmers(true);
  }

  openCitizenModal(farmer: FarmerListItem) {
    this.citizenModalFarmer.set(farmer);
    this.citizenIdInput = farmer.CitizenID || '';
    this.phoneInput = '';
    this.citizenError.set(null);
    this.citizenSuccess.set(null);
  }

  closeCitizenModal() {
    this.citizenModalFarmer.set(null);
    this.citizenError.set(null);
    this.citizenSuccess.set(null);
  }

  async revokeFarmerAccess(farmer: FarmerListItem) {
    if (!farmer.CitizenID) return;
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันยกเลิกสิทธิ์ชาวไร่อ้อย',
      message: `ต้องการยกเลิกสิทธิ์เข้าสู่ระบบของ\n${farmer.FullName} (โควตา ${farmer.QuotaCode})`,
      detail: 'บัญชีจะถูกปิดการใช้งานชั่วคราว แต่ข้อมูลแปลงและประวัติผลผลิตยังคงเก็บไว้ครบถ้วน สามารถลงทะเบียนเปิดสิทธิ์ใหม่ได้ภายหลัง',
      confirmText: 'ยืนยันยกเลิกสิทธิ์',
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.revokingFarmerId.set(farmer.FarmerID);
    try {
      await this.farmerService.revokeCitizenId(farmer.FarmerID);
      if (this.citizenModalFarmer()?.FarmerID === farmer.FarmerID) {
        this.closeCitizenModal();
      }
      await this.fetchFarmers();
    } catch (err: any) {
      await this.confirmDialog.alert(err?.error?.error || 'ไม่สามารถยกเลิกสิทธิ์ชาวไร่ได้ กรุณาลองใหม่อีกครั้ง', 'เกิดข้อผิดพลาด');
    } finally {
      this.revokingFarmerId.set(null);
    }
  }

  async saveCitizenId() {
    const farmer = this.citizenModalFarmer();
    if (!farmer) return;

    const digits = this.cleanCitizenDigits;
    if (digits.length !== 13) {
      this.citizenError.set('กรุณากรอกเลขบัตรประชาชนเป็นตัวเลขให้ครบ 13 หลัก');
      return;
    }

    this.isSavingCitizen.set(true);
    this.citizenError.set(null);
    try {
      const res = await this.farmerService.setCitizenId(
        farmer.FarmerID,
        digits,
        this.phoneInput.trim() || undefined
      );
      this.citizenSuccess.set(res);
      // Update farmer row in-place immediately
      this.farmers.update(list =>
        list.map(f =>
          f.FarmerID === farmer.FarmerID
            ? { ...f, CitizenID: res.citizenId, HasActiveLogin: true }
            : f
        )
      );
      if (this.selectedFarmer()?.farmer.FarmerID === farmer.FarmerID) {
        this.selectedFarmer.update(ov =>
          ov ? { ...ov, farmer: { ...ov.farmer, CitizenID: res.citizenId } } : ov
        );
      }
    } catch (err: any) {
      this.citizenError.set(err?.error?.error || 'ไม่สามารถบันทึกเลขบัตรประชาชนได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      this.isSavingCitizen.set(false);
    }
  }

  async openFarmer(farmer: FarmerListItem) {
    this.isDetailLoading.set(true);
    this.selectedFarmer.set(null);
    try {
      this.selectedFarmer.set(await this.farmerService.overview(farmer.FarmerID));
    } catch (err) {
      this.error.set(this.describeError(err, 'ไม่สามารถโหลดรายละเอียดเกษตรกรได้'));
    } finally {
      this.isDetailLoading.set(false);
    }
  }

  closeDetail() {
    this.selectedFarmer.set(null);
  }

  private describeError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      if (err.status === 404) return 'ไม่พบข้อมูลที่ร้องขอ';
      if (err.status === 0) return 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้';
    }
    return fallback;
  }
}
