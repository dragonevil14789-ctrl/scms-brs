import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import {
  ManualRegisterService,
  ManualRegisterResponse,
  ManualRegisterPayload,
  SugarcaneTypeOption,
} from '../../services/api/manual-register.service';

interface FarmerForm {
  prefix: string;
  firstName: string;
  lastName: string;
  citizenId: string;
  phone: string;
  quotaCode: string;
  zoneCode: string;
  sectionCode: string;
  routeNo: number | null;
}

interface PlotForm {
  plotCode: string;
  areaRai: number | null;
  sugarcaneTypeId: number | null;
  varietyName: string;
  seasonYear: string;
  plantingDate: string;
  subdistrict: string;
  district: string;
  province: string;
  ownership: string;
}

function emptyFarmer(): FarmerForm {
  return {
    prefix: 'นาย',
    firstName: '',
    lastName: '',
    citizenId: '',
    phone: '',
    quotaCode: '',
    zoneCode: '',
    sectionCode: '',
    routeNo: null,
  };
}

// แปลงใหม่: คัดลอก ชนิด/พันธุ์/ปี/ที่ตั้ง จากแปลงก่อนหน้า (ถ้ามี)
function emptyPlot(prev?: PlotForm): PlotForm {
  return {
    plotCode: '',
    areaRai: null,
    sugarcaneTypeId: prev?.sugarcaneTypeId ?? null,
    varietyName: prev?.varietyName || 'CSB08-108',
    seasonYear: prev?.seasonYear || '2568/2569',
    plantingDate: prev?.plantingDate || '',
    subdistrict: prev?.subdistrict || '',
    district: prev?.district || '',
    province: prev?.province || 'บุรีรัมย์',
    ownership: prev?.ownership || 'ตนเอง',
  };
}

@Component({
  selector: 'app-manual-register',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule],
  templateUrl: './manual-register.html',
  styleUrls: ['./manual-register.scss'],
})
export class ManualRegister implements OnInit {
  private api = inject(ManualRegisterService);

  prefixes = ['นาย', 'นาง', 'นางสาว'];
  ownerships = ['ตนเอง', 'เช่า', 'ส.ป.ก.'];
  varieties = signal<string[]>(['CSB08-108', 'CSB08-111', 'KPS01-12', 'ขอนแก่น 3']);
  caneTypes = signal<SugarcaneTypeOption[]>([]);
  optionsError = signal<boolean>(false);

  form: FarmerForm = emptyFarmer();
  plots: PlotForm[] = [];

  submitted = signal<boolean>(false);
  isSubmitting = signal<boolean>(false);
  errorMessage = signal<string | null>(null);
  result = signal<ManualRegisterResponse | null>(null);

  async ngOnInit() {
    try {
      const o = await this.api.getOptions();
      this.caneTypes.set(o.types || []);
      const names = (o.varieties || []).map((v) => v.name).filter(Boolean);
      if (names.length) this.varieties.set(Array.from(new Set([...names, ...this.varieties()])));
    } catch {
      this.optionsError.set(true);
    }
  }

  // ---------- Plots ----------
  addPlot() {
    this.plots = [...this.plots, emptyPlot(this.plots[this.plots.length - 1])];
  }

  removePlot(i: number) {
    this.plots = this.plots.filter((_, idx) => idx !== i);
  }

  trackByIndex(i: number) {
    return i;
  }

  get totalArea(): number {
    return this.plots.reduce((s, p) => s + (Number(p.areaRai) || 0), 0);
  }

  // ---------- Validation ----------
  get errors(): Record<string, string> {
    const f = this.form;
    const e: Record<string, string> = {};
    if (!f.firstName.trim()) e['firstName'] = 'กรุณากรอกชื่อ';
    if (!f.lastName.trim()) e['lastName'] = 'กรุณากรอกนามสกุล';

    if (!f.citizenId) e['citizenId'] = 'กรุณากรอกเลขบัตรประชาชน';
    else if (f.citizenId.length !== 13) e['citizenId'] = `ต้องมี 13 หลัก (ตอนนี้ ${f.citizenId.length} หลัก)`;

    if (!f.phone) e['phone'] = 'กรุณากรอกเบอร์โทร';
    else if (!/^0\d{8,9}$/.test(f.phone)) e['phone'] = 'ต้องขึ้นต้นด้วย 0 และมี 9-10 หลัก';

    if (!f.quotaCode.trim()) e['quotaCode'] = 'กรุณากรอกเลขโควตา';

    const seen = new Map<string, number>();
    this.plots.forEach((p, i) => {
      const code = p.plotCode.trim();
      if (!code) e[`p${i}.plotCode`] = 'กรุณากรอกรหัสแปลง';
      else if (seen.has(code.toLowerCase())) e[`p${i}.plotCode`] = `ซ้ำกับแปลงที่ ${(seen.get(code.toLowerCase()) ?? 0) + 1}`;
      else seen.set(code.toLowerCase(), i);
      if (!(Number(p.areaRai) > 0)) e[`p${i}.areaRai`] = 'พื้นที่ต้องมากกว่า 0';
      if (!p.varietyName.trim()) e[`p${i}.varietyName`] = 'กรุณาระบุพันธุ์อ้อย';
      if (!p.seasonYear.trim()) e[`p${i}.seasonYear`] = 'กรุณาระบุปีฤดูการผลิต';
    });
    return e;
  }

  showErr(key: string): boolean {
    return this.submitted() && !!this.errors[key];
  }

  // ---------- Input helpers ----------
  setDigits(field: 'citizenId' | 'phone', value: string, max: number, el: HTMLInputElement) {
    const clean = String(value ?? '').replace(/\D/g, '').slice(0, max);
    this.form = { ...this.form, [field]: clean };
    if (el.value !== clean) el.value = clean;
  }

  formatCitizenId(v: string): string {
    const d = (v || '').padEnd(13, '_');
    return `${d[0]}-${d.slice(1, 5)}-${d.slice(5, 10)}-${d.slice(10, 12)}-${d[12]}`;
  }

  // ---------- Submit ----------
  async submit() {
    this.submitted.set(true);
    this.errorMessage.set(null);

    if (Object.keys(this.errors).length > 0) {
      this.errorMessage.set('กรุณาตรวจสอบช่องที่มีกรอบสีแดง');
      return;
    }

    const f = this.form;
    const payload: ManualRegisterPayload = {
      prefix: f.prefix,
      firstName: f.firstName.trim(),
      lastName: f.lastName.trim(),
      citizenId: f.citizenId,
      phone: f.phone,
      quotaCode: f.quotaCode.trim(),
      zoneCode: f.zoneCode.trim(),
      sectionCode: f.sectionCode.trim(),
      routeNo: f.routeNo ? Number(f.routeNo) : null,
      plots: this.plots.map((p) => ({
        plotCode: p.plotCode.trim(),
        areaRai: Number(p.areaRai),
        sugarcaneTypeId: p.sugarcaneTypeId,
        varietyName: p.varietyName.trim(),
        seasonYear: p.seasonYear.trim(),
        plantingDate: p.plantingDate || null,
        subdistrict: p.subdistrict.trim(),
        district: p.district.trim(),
        province: p.province.trim(),
        ownership: p.ownership,
      })),
    };

    this.isSubmitting.set(true);
    try {
      const res = await this.api.register(payload);
      this.result.set(res);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err: any) {
      console.error('Manual register error', err);
      this.errorMessage.set(err?.error?.error || 'บันทึกไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      this.isSubmitting.set(false);
    }
  }

  resetForm() {
    this.form = emptyFarmer();
    this.plots = [];
    this.submitted.set(false);
    this.errorMessage.set(null);
    this.result.set(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

