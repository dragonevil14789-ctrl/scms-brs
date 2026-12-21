import { Component, OnInit, OnDestroy, inject, signal, computed } from '@angular/core';
import { RouterOutlet, RouterModule, Router, NavigationEnd } from '@angular/router';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Subscription } from 'rxjs';
import { filter } from 'rxjs/operators';
import { AuthService } from './services/api/auth.service';
import { LoginResponse } from './models/api.models';
import { FilterBridgeService } from './core/services/filter-bridge.service';
import { RequisitionService, StaffNotificationItem } from './services/api/requisition.service';
import { ConfirmDialogService } from './core/services/confirm-dialog.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, RouterModule, CommonModule, FormsModule],
  styleUrl: './app.scss',
  templateUrl: './app.html',
})
export class App implements OnInit, OnDestroy {
  private router = inject(Router);
  private auth = inject(AuthService);
  private filterBridge = inject(FilterBridgeService);
  private requisitionService = inject(RequisitionService);
  confirmDialog = inject(ConfirmDialogService);

  isLoginPage = signal<boolean>(false);
  currentUser = this.auth.currentUser;
  isSidebarOpen = signal<boolean>(false);
  isSidebarPinned = signal<boolean>(false);
  currentUrl = signal<string>('');
  globalSearchTerm = signal<string>('');

  // Notification Bell State
  notifications = signal<StaffNotificationItem[]>([]);
  unreadCount = signal<number>(0);
  isNotifOpen = signal<boolean>(false);
  private notifPollTimer: ReturnType<typeof setInterval> | null = null;
  private routerSub: Subscription | null = null;
  private lastNotifFetchAt = 0;
  private readonly notifPollIntervalMs = 5 * 60 * 1000; // 5 minutes (Azure SQL Serverless auto-pause friendly)

  // Page title / breadcrumb mapping
  pageMeta = computed(() => {
    const url = this.currentUrl();
    if (url.includes('/dashboard')) {
      return { section: 'ภาพรวม & ควบคุม', title: 'Dashboard มอนิเตอร์ไร่อ้อย' };
    }
    if (url.includes('/map')) {
      return { section: 'ภาพรวม & ควบคุม', title: 'แผนที่แปลงอ้อยเชิงพื้นที่ (GIS Map)' };
    }
    if (url.includes('/farmer-wizard')) {
      return { section: 'แปลง & ลูกไร่', title: 'ศูนย์ติดตามผลประเมินดินและอนุมัติเบิกปุ๋ย' };
    }
    if (url.includes('/farmers') || url.includes('/plots')) {
      return { section: 'แปลง & ลูกไร่', title: 'ทะเบียนเกษตรกร & สุขภาพแปลงปลูก' };
    }
    if (url.includes('/manual-register')) {
      return { section: 'แปลง & ลูกไร่', title: 'ลงทะเบียนเกษตรกรใหม่' };
    }
    if (url.includes('/import')) {
      return { section: 'แปลง & ลูกไร่', title: 'นำเข้าข้อมูลล็อตใหม่ผ่าน Excel' };
    }
    if (url.includes('/harvesting')) {
      return { section: 'เก็บเกี่ยว & หีบ', title: 'แผนการเก็บเกี่ยวและติดตามเข้าหีบ' };
    }
    if (url.includes('/reports')) {
      return { section: 'เก็บเกี่ยว & หีบ', title: 'รายงานสรุปสำหรับผู้บริหารโรงงาน' };
    }
    if (url.includes('/settings')) {
      return { section: 'ระบบ', title: 'ตั้งค่าระบบและผู้ใช้งาน' };
    }
    return { section: 'ระบบจัดการไร่อ้อย', title: 'SCMS-BRS' };
  });

  ngOnInit() {
    this.currentUrl.set(this.router.url);
    this.isLoginPage.set(this.router.url.includes('/login'));
    if (this.auth.isLoggedIn()) {
      this.auth.refreshCurrentUser();
    }

    this.routerSub = this.router.events
      .pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd))
      .subscribe((event: NavigationEnd) => {
        this.currentUrl.set(event.urlAfterRedirects);
        this.isLoginPage.set(event.urlAfterRedirects.includes('/login'));
        this.isSidebarOpen.set(false); // Close mobile drawer on navigation
        this.isNotifOpen.set(false);
        if (this.canPollNotifications()) {
          this.loadNotifications();
        }
      });

    if (this.canPollNotifications()) {
      this.loadNotifications();
    }
    this.notifPollTimer = setInterval(() => {
      // Pause background polling when tab is hidden so Azure SQL Serverless can auto-pause cleanly
      if (!document.hidden && this.canPollNotifications()) {
        this.loadNotifications(true);
      }
    }, this.notifPollIntervalMs);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('scms:refresh-notifications', this.handleExternalNotifRefresh);
  }

  private canPollNotifications(): boolean {
    return !this.isLoginPage() && !!this.currentUser() && this.currentUser()?.role !== 'FARMER';
  }

  private handleVisibilityChange = () => {
    if (!document.hidden && this.canPollNotifications() && Date.now() - this.lastNotifFetchAt >= 30_000) {
      this.loadNotifications(true);
    }
  };

  private handleExternalNotifRefresh = () => {
    if (this.canPollNotifications()) {
      this.loadNotifications(true);
    }
  };

  ngOnDestroy() {
    if (this.notifPollTimer) clearInterval(this.notifPollTimer);
    if (this.routerSub) this.routerSub.unsubscribe();
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('scms:refresh-notifications', this.handleExternalNotifRefresh);
  }

  async loadNotifications(force = false) {
    const now = Date.now();
    if (!force && now - this.lastNotifFetchAt < 5000) return;
    this.lastNotifFetchAt = now;
    try {
      const res = await this.requisitionService.getNotifications();
      this.notifications.set(res.items || []);
      this.unreadCount.set(Number(res.unreadCount || 0));
    } catch {
      // Ignore transient poll errors
    }
  }

  toggleNotifMenu() {
    const next = !this.isNotifOpen();
    this.isNotifOpen.set(next);
    if (next) this.loadNotifications(true);
  }

  async openNotification(n: StaffNotificationItem) {
    this.isNotifOpen.set(false);
    if (!n.IsRead) {
      this.notifications.update((list) =>
        list.map((item) => (item.NotificationID === n.NotificationID ? { ...item, IsRead: true } : item))
      );
      this.unreadCount.update((c) => Math.max(0, c - 1));
      this.requisitionService.markRead(n.NotificationID).catch(() => {});
    }
    await this.router.navigate(['/farmer-wizard'], {
      queryParams: { tab: 'requests', zone: n.ZoneCode || undefined },
    });
  }

  async markAllNotifsRead() {
    try {
      await this.requisitionService.markAllRead();
      this.notifications.update((list) => list.map((i) => ({ ...i, IsRead: true })));
      this.unreadCount.set(0);
    } catch {}
  }

  formatNotifSummary(n: StaffNotificationItem): string {
    if (n.FarmerName) {
      return `${n.FarmerName} (โควตา ${n.QuotaCode || '-'})`;
    }
    const raw = String(n.Message || '').trim();
    const cut = raw.indexOf(' ขอเบิก:');
    return cut > 0 ? raw.slice(0, cut).trim() : raw;
  }

  formatNotifTime(raw: string | null | undefined): string {
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '';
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

  toggleSidebar() {
    this.isSidebarOpen.update(v => !v);
  }

  closeSidebar() {
    this.isSidebarOpen.set(false);
  }

  toggleSidebarPin() {
    this.isSidebarPinned.update(v => !v);
  }

  onGlobalSearch() {
    const term = this.globalSearchTerm().trim();
    if (!term) return;
    this.filterBridge.navigateToPlotsWithFilter({ searchTerm: term });
  }

  async logout() {
    this.auth.logout();
    this.currentUser.set(null);
    this.isSidebarOpen.set(false);
    await this.router.navigate(['/login'], { replaceUrl: true });
  }
}
