import { Component, signal, OnInit, OnDestroy, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { HarvestService } from '../../services/api/harvest.service';
import { HarvestScheduleItem, HarvestSummary } from '../../models/api.models';

@Component({
  imports: [CommonModule, FormsModule],
  selector: 'app-harvesting',
  styleUrl: './harvesting.scss',
  templateUrl: './harvesting.html',
  standalone: true
})
export class Harvesting implements OnInit, OnDestroy {
  private harvestService = inject(HarvestService);
  private router = inject(Router);

  readonly pageSize = 25;
  plots = signal<HarvestScheduleItem[]>([]);
  summary = signal<HarvestSummary | null>(null);
  page = signal(1);
  total = signal(0);
  isLoading = signal<boolean>(true);
  isRefreshing = signal<boolean>(false);
  refreshDone = signal<boolean>(false);
  error = signal<string | null>(null);
  private fetchRequestToken = 0;
  private refreshDoneTimer: ReturnType<typeof setTimeout> | null = null;

  // ---------- ตัวกรอง ----------
  dateFrom = '';
  dateTo = '';
  cutGroup = '';
  sort = '';
  cutGroupOptions = signal<string[]>([]);

  get hasFilters(): boolean {
    return !!(this.dateFrom || this.dateTo || this.cutGroup || this.sort);
  }

  get totalPages() {
    return Math.max(1, Math.ceil(this.total() / this.pageSize));
  }

  async ngOnInit() {
    this.loadCutGroups();
    await Promise.all([this.fetchSchedule(), this.fetchSummary()]);
  }

  ngOnDestroy() {
    this.fetchRequestToken++;
    if (this.refreshDoneTimer) {
      clearTimeout(this.refreshDoneTimer);
      this.refreshDoneTimer = null;
    }
  }

  async loadCutGroups() {
    try {
      this.cutGroupOptions.set(await this.harvestService.cutGroups());
    } catch {
      // ตัวกรองยังพิมพ์กลุ่มตัดเองได้ แม้โหลดรายการไม่สำเร็จ
    }
  }

  applyFilters() {
    if (this.dateFrom && this.dateTo && this.dateFrom > this.dateTo) {
      const tmp = this.dateFrom;
      this.dateFrom = this.dateTo;
      this.dateTo = tmp;
    }
    this.cutGroup = this.cutGroup.trim();
    this.page.set(1);
    this.fetchSchedule();
  }

  clearFilters() {
    this.dateFrom = '';
    this.dateTo = '';
    this.cutGroup = '';
    this.sort = '';
    this.applyFilters();
  }

  async refreshAll() {
    if (this.isRefreshing()) return;
    this.isRefreshing.set(true);
    this.refreshDone.set(false);
    if (this.refreshDoneTimer) clearTimeout(this.refreshDoneTimer);
    try {
      await Promise.all([
        this.fetchSchedule(),
        this.fetchSummary(),
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]);
      this.refreshDone.set(true);
      this.refreshDoneTimer = setTimeout(() => this.refreshDone.set(false), 1800);
    } finally {
      this.isRefreshing.set(false);
    }
  }

  async fetchSummary() {
    try {
      this.summary.set(await this.harvestService.summary());
    } catch {
      // Summary error does not break the schedule list
    }
  }

  async fetchSchedule() {
    // Phase 15 fix: guard against out-of-order responses when paging
    // quickly (same pattern as map.ts/farmers.ts).
    const requestToken = ++this.fetchRequestToken;
    this.isLoading.set(true);
    this.error.set(null);
    try {
      const result = await this.harvestService.schedule(this.page(), this.pageSize, {
        dateFrom: this.dateFrom || undefined,
        dateTo: this.dateTo || undefined,
        cutGroup: this.cutGroup || undefined,
        sort: this.sort || undefined,
      });
      if (requestToken !== this.fetchRequestToken) return;
      this.plots.set(result.data);
      this.total.set(result.total);
    } catch (err) {
      if (requestToken !== this.fetchRequestToken) return;
      this.error.set(err instanceof HttpErrorResponse
        ? `ไม่สามารถดึงข้อมูลคิวตัดอ้อยได้ (HTTP ${err.status})`
        : 'ไม่สามารถดึงข้อมูลคิวตัดอ้อยได้');
    } finally {
      if (requestToken === this.fetchRequestToken) this.isLoading.set(false);
    }
  }

  changePage(nextPage: number) {
    if (nextPage < 1 || nextPage > this.totalPages || nextPage === this.page()) return;
    this.page.set(nextPage);
    this.fetchSchedule();
  }

  viewPlot(plotId: number) {
    this.router.navigate(['/plots', plotId], { queryParams: { from: 'harvesting' } });
  }
}