import { Component, OnInit, OnDestroy, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ImportService, ImportPreviewResponse, ImportExecuteResponse, ImportHistoryItem } from '../../services/api/import.service';

@Component({
  selector: 'app-import',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './import.html',
  styleUrls: ['./import.scss']
})
export class Import implements OnInit, OnDestroy {
  private importService = inject(ImportService);

  selectedFile = signal<File | null>(null);
  fileBase64 = signal<string | null>(null);
  isDragging = signal<boolean>(false);
  isLoadingPreview = signal<boolean>(false);
  isImporting = signal<boolean>(false);
  previewData = signal<ImportPreviewResponse | null>(null);
  selectedSheet = signal<string>('');
  importMode = signal<'upsert' | 'insert_only'>('upsert');
  seasonYear = signal<string>('2568/2569');
  importResult = signal<ImportExecuteResponse | null>(null);
  errorMessage = signal<string | null>(null);
  history = signal<ImportHistoryItem[]>([]);
  isLoadingHistory = signal<boolean>(false);
  historyError = signal<string | null>(null);
  isRefreshingHistory = signal<boolean>(false);
  refreshHistoryDone = signal<boolean>(false);
  private refreshHistoryTimer: ReturnType<typeof setTimeout> | null = null;
  isDownloadingTemplate = signal<boolean>(false);
  showTemplateModal = signal<boolean>(false);

  // Template columns guide for preview modal
  templateColumns = [
    { name: 'เลขโควตา', desc: 'รหัสโควตาชาวไร่ (เช่น 0000344789)', req: true, sample: '0000344789' },
    { name: 'เลขบัตรประชาชน', desc: 'เลขบัตรประชาชน 13 หลัก (ระบบจะสร้างบัญชีเข้าพอร์ทัลชาวไร่ให้อัตโนมัติ)', req: false, sample: '1310100998877' },
    { name: 'ชื่อเกษตรกร', desc: 'ชื่อ-นามสกุลลูกไร่', req: true, sample: 'นางสาวยุพิน จำปาศรี' },
    { name: 'เลขแปลงintech', desc: 'รหัสแปลงเฉพาะ (เช่น 03-0000344789-9001)', req: true, sample: '03-0000344789-9001' },
    { name: 'โซน', desc: 'รหัสโซนส่งเสริม (01-10)', req: true, sample: '03' },
    { name: 'ส่วน', desc: 'ฝ่าย/ส่วนงานส่งเสริม (เช่น P5)', req: false, sample: 'P5' },
    { name: 'รูท', desc: 'หมายเลขเส้นทางขนส่ง (เช่น 5)', req: false, sample: '5' },
    { name: 'พื้นที่ (ไร่)', desc: 'ขนาดพื้นที่แปลงเป็นไร่', req: true, sample: '15.96' },
    { name: 'ตำบล', desc: 'ตำบลที่ตั้งแปลง', req: true, sample: 'หัวฝาย' },
    { name: 'อำเภอ', desc: 'อำเภอที่ตั้งแปลง', req: true, sample: 'แคนดง' },
    { name: 'จังหวัด', desc: 'จังหวัด (ค่าเริ่มต้น: บุรีรัมย์)', req: true, sample: 'บุรีรัมย์' },
    { name: 'ชื่อพันธุ์', desc: 'สายพันธุ์อ้อย (เช่น CSB08-108, ขอนแก่น 3)', req: true, sample: 'CSB08-108' },
    { name: 'วันปลูก', desc: 'วันที่เริ่มปลูก (YYYY-MM-DD หรือ DD/MM/YYYY)', req: false, sample: '2025-11-15' },
    { name: 'ปีฤดูการผลิต', desc: 'ปีฤดูหีบ เช่น 2568/2569', req: true, sample: '2568/2569' },
    { name: 'เป้าหมายyield (ตัน/ไร่)', desc: 'ผลผลิตเป้าหมายต่อไร่', req: false, sample: '15.0' },
    { name: 'เป้าหมายปริมาณตัน', desc: 'ผลผลิตรวมเป้าหมาย (ตัน)', req: false, sample: '239.4' },
    { name: 'กลุ่มตัด', desc: 'รหัสกลุ่มคิวตัดอ้อยเข้าโรงงาน', req: false, sample: '031308' },
    { name: 'สถานะแปลง', desc: 'สถานะ (เช่น แปลงปกติ, แปลงเสี่ยง)', req: false, sample: 'แปลงปกติ' },
    { name: 'กรรมสิทธิ์', desc: 'กรรมสิทธิ์ที่ดิน (ตนเอง, เช่า, ส.ป.ก.)', req: false, sample: 'เช่า' },
    { name: 'Lat', desc: 'พิกัดละติจูด (GIS)', req: false, sample: '15.281477' },
    { name: 'Long', desc: 'พิกัดลองจิจูด (GIS)', req: false, sample: '103.186908' },
    { name: 'ระยะห่างจากโรงงาน (กม.)', desc: 'ระยะทางขนส่งถึงหน้าโรงงาน (กม.)', req: false, sample: '13.62' }
  ];

  ngOnInit() {
    this.fetchHistory();
  }

  ngOnDestroy() {
    if (this.refreshHistoryTimer) {
      clearTimeout(this.refreshHistoryTimer);
      this.refreshHistoryTimer = null;
    }
  }

  async fetchHistory() {
    this.isLoadingHistory.set(true);
    this.historyError.set(null);
    try {
      const data = await this.importService.getHistory();
      this.history.set(data || []);
    } catch (err) {
      console.error('Failed to fetch import history', err);
      this.historyError.set('ไม่สามารถโหลดประวัติการนำเข้าข้อมูลได้ กรุณาลองกดรีเฟรชอีกครั้ง');
    } finally {
      this.isLoadingHistory.set(false);
    }
  }

  async refreshHistory() {
    if (this.isRefreshingHistory()) return;
    this.isRefreshingHistory.set(true);
    this.refreshHistoryDone.set(false);
    if (this.refreshHistoryTimer) clearTimeout(this.refreshHistoryTimer);
    try {
      await Promise.all([
        this.fetchHistory(),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      this.refreshHistoryDone.set(true);
      this.refreshHistoryTimer = setTimeout(() => this.refreshHistoryDone.set(false), 1800);
    } finally {
      this.isRefreshingHistory.set(false);
    }
  }

  onDragOver(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);

    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      this.handleFile(files[0]);
    }
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      this.handleFile(input.files[0]);
    }
  }

  handleFile(file: File) {
    const validExtensions = ['.xlsx', '.xls', '.csv'];
    const hasValidExt = validExtensions.some(ext => file.name.toLowerCase().endsWith(ext));

    if (!hasValidExt) {
      this.errorMessage.set('กรุณาเลือกไฟล์ Excel (.xlsx, .xls) หรือ CSV เท่านั้น');
      return;
    }

    this.selectedFile.set(file);
    this.errorMessage.set(null);
    this.importResult.set(null);
    this.isLoadingPreview.set(true);

    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const resultStr = reader.result as string;
        // Strip out metadata prefix (e.g., data:application/vnd...;base64,)
        const base64 = resultStr.includes(',') ? resultStr.split(',')[1] : resultStr;
        this.fileBase64.set(base64);

        await this.loadPreview(base64);
      } catch (err: any) {
        console.error('Preview error', err);
        this.errorMessage.set(err?.error?.error || 'ไม่สามารถอ่านข้อมูลจากไฟล์ Excel ได้');
      } finally {
        this.isLoadingPreview.set(false);
      }
    };

    reader.onerror = () => {
      this.errorMessage.set('เกิดข้อผิดพลาดในการอ่านไฟล์');
      this.isLoadingPreview.set(false);
    };

    reader.readAsDataURL(file);
  }

  async loadPreview(base64: string, sheet?: string) {
    this.isLoadingPreview.set(true);
    this.errorMessage.set(null);
    try {
      const data = await this.importService.preview({
        base64,
        sheetName: sheet
      });
      this.previewData.set(data);
      this.selectedSheet.set(data.activeSheet);
    } catch (err: any) {
      console.error('Preview error', err);
      this.errorMessage.set(err?.error?.error || 'เกิดข้อผิดพลาดในการโหลดตัวอย่างข้อมูล');
    } finally {
      this.isLoadingPreview.set(false);
    }
  }

  async onSheetChange(sheetName: string) {
    const base64 = this.fileBase64();
    if (!base64) return;
    this.selectedSheet.set(sheetName);
    await this.loadPreview(base64, sheetName);
  }

  async executeImport() {
    const base64 = this.fileBase64();
    const file = this.selectedFile();
    if (!base64 || !file) {
      this.errorMessage.set('กรุณาเลือกไฟล์ก่อนทำการนำเข้า');
      return;
    }

    this.isImporting.set(true);
    this.errorMessage.set(null);
    this.importResult.set(null);

    try {
      const result = await this.importService.execute({
        base64,
        filename: file.name,
        sheetName: this.selectedSheet(),
        mode: this.importMode(),
        defaultSeasonYear: this.seasonYear()
      });

      this.importResult.set(result);
      await this.fetchHistory();
    } catch (err: any) {
      console.error('Import execution error', err);
      this.errorMessage.set(err?.error?.error || 'เกิดข้อผิดพลาดในการบันทึกข้อมูลเข้าสู่ระบบ');
    } finally {
      this.isImporting.set(false);
    }
  }

  async downloadTemplate(format: 'xlsx' | 'csv' = 'xlsx') {
    this.isDownloadingTemplate.set(true);
    try {
      await this.importService.downloadTemplateFile(format);
    } catch (err) {
      console.error('Failed to download template', err);
      // Fallback to direct URL if blob fetch fails
      window.open(this.importService.downloadTemplateUrl(format), '_blank');
    } finally {
      this.isDownloadingTemplate.set(false);
    }
  }

  openTemplateModal() {
    this.showTemplateModal.set(true);
  }

  closeTemplateModal() {
    this.showTemplateModal.set(false);
  }

  reset() {
    this.selectedFile.set(null);
    this.fileBase64.set(null);
    this.previewData.set(null);
    this.importResult.set(null);
    this.errorMessage.set(null);
  }

  formatFileSize(bytes: number): string {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }
}
