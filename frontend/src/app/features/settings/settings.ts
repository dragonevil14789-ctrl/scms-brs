import { Component, signal, OnInit, OnDestroy, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AuthService } from '../../services/api/auth.service';
import { UserService } from '../../services/api/user.service';
import { ConfirmDialogService } from '../../core/services/confirm-dialog.service';
import { ManagedUser, RoleOption } from '../../models/api.models';

@Component({
  imports: [CommonModule, FormsModule],
  selector: 'app-settings',
  styleUrl: './settings.scss',
  templateUrl: './settings.html',
  standalone: true,
})
export class Settings implements OnInit, OnDestroy {
  private authService = inject(AuthService);
  private userService = inject(UserService);
  private confirmDialog = inject(ConfirmDialogService);

  get isAdmin(): boolean {
    return this.authService.getStoredUser()?.role === 'ADMIN';
  }
  get currentUserId(): number | null {
    return this.authService.getStoredUser()?.userId ?? null;
  }
  users = signal<ManagedUser[]>([]);
  roleOptions = signal<RoleOption[]>([]);
  availableZones = signal<string[]>([]);
  smtpConfigured = signal<boolean>(false);
  usersLoading = signal(false);
  usersError = signal<string | null>(null);
  savingUserId = signal<number | null>(null);
  deletingUserId = signal<number | null>(null);
  togglingEmailId = signal<number | null>(null);

  // Edit modal state
  editingUser = signal<ManagedUser | null>(null);
  draftFullName = '';
  draftEmail = '';
  draftPhone = '';
  draftPassword = '';
  draftRoleId = signal<number | null>(null);
  draftIsActive = signal<boolean>(true);
  draftReceiveEmail = true;
  draftUrgentOnly = false;
  draftSelectedZones: string[] = [];
  confirmStep = signal(false);

  // Create internal user modal state
  showCreateModal = signal(false);
  newUsername = '';
  newFullName = '';
  newPassword = '';
  newEmail = '';
  newPhone = '';
  newRoleId: number | null = null;
  newReceiveEmail = true;
  newUrgentOnly = false;
  newSelectedZones: string[] = [];
  creatingUser = signal(false);
  createError = signal<string | null>(null);

  toasts = signal<{ id: number; type: 'success' | 'error'; text: string }[]>([]);
  private toastSeq = 0;
  private toastTimers = new Set<ReturnType<typeof setTimeout>>();

  ngOnInit() {
    if (this.isAdmin) this.loadUsers();
  }

  ngOnDestroy() {
    for (const timer of this.toastTimers) {
      clearTimeout(timer);
    }
    this.toastTimers.clear();
  }

  async loadUsers() {
    this.usersLoading.set(true);
    this.usersError.set(null);
    try {
      const [users, roles, meta] = await Promise.all([
        this.userService.list(),
        this.userService.roles(),
        this.userService.meta().catch(() => ({ zones: [], smtpConfigured: false })),
      ]);
      this.users.set((users || []).filter((u) => u.RoleCode !== 'FARMER'));
      const adminRoles = (roles || []).filter((r) => r.RoleCode === 'ADMIN');
      this.roleOptions.set(adminRoles);
      if (adminRoles.length) this.newRoleId = adminRoles[0].RoleID;
      this.availableZones.set(meta.zones || []);
      this.smtpConfigured.set(!!meta.smtpConfigured);
    } catch (err) {
      console.error('Error loading users:', err);
      this.usersError.set('ไม่สามารถโหลดรายชื่อผู้ใช้งานได้ กรุณาลองใหม่อีกครั้ง');
    } finally {
      this.usersLoading.set(false);
    }
  }

  parseZones(raw: string | null | undefined): string[] {
    if (!raw) return [];
    return String(raw)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  formatZonesLabel(raw: string | null | undefined): string {
    const list = this.parseZones(raw);
    return list.length ? `โซน ${list.join(', ')}` : 'ทุกโซน';
  }

  toggleZone(targetList: 'new' | 'draft', zone: string) {
    const arr = targetList === 'new' ? this.newSelectedZones : this.draftSelectedZones;
    const idx = arr.indexOf(zone);
    if (idx >= 0) {
      arr.splice(idx, 1);
    } else {
      arr.push(zone);
    }
  }

  clearZones(targetList: 'new' | 'draft') {
    if (targetList === 'new') this.newSelectedZones = [];
    else this.draftSelectedZones = [];
  }

  async toggleReceiveEmailQuick(user: ManagedUser) {
    const nextVal = !user.ReceiveEmailAlerts;
    this.togglingEmailId.set(user.UserID);
    try {
      const updated = await this.userService.update(user.UserID, { receiveEmailAlerts: nextVal });
      this.users.update((list) => list.map((u) => (Number(u.UserID) === Number(updated.UserID) ? updated : u)));
      this.pushToast(
        'success',
        `${nextVal ? 'เปิด' : 'ปิด'}รับแจ้งเตือนทางอีเมลของ ${updated.Username} แล้ว`
      );
    } catch (err: any) {
      this.pushToast('error', err?.error?.error || 'ไม่สามารถเปลี่ยนสถานะการรับอีเมลได้');
    } finally {
      this.togglingEmailId.set(null);
    }
  }

  openCreateModal() {
    this.showCreateModal.set(true);
    this.newUsername = '';
    this.newFullName = '';
    this.newPassword = '';
    this.newEmail = '';
    this.newPhone = '';
    this.newReceiveEmail = true;
    this.newUrgentOnly = false;
    this.newSelectedZones = [];
    const adminRole = this.roleOptions()[0];
    this.newRoleId = adminRole ? adminRole.RoleID : 1;
    this.createError.set(null);
  }

  closeCreateModal() {
    this.showCreateModal.set(false);
    this.createError.set(null);
  }

  async submitCreateUser() {
    const username = this.newUsername.trim();
    const fullName = this.newFullName.trim();
    const password = this.newPassword;
    const roleId = Number(this.newRoleId);

    if (!username || username.length < 3) {
      this.createError.set('กรุณาระบุชื่อผู้ใช้อย่างน้อย 3 ตัวอักษร');
      return;
    }
    if (!fullName) {
      this.createError.set('กรุณาระบุชื่อ-นามสกุลผู้ใช้งาน');
      return;
    }
    if (!password || password.length < 4) {
      this.createError.set('กรุณาระบุรหัสผ่านอย่างน้อย 4 ตัวอักษร');
      return;
    }

    this.creatingUser.set(true);
    this.createError.set(null);
    try {
      const created = await this.userService.create({
        username,
        fullName,
        password,
        roleId: Number.isInteger(roleId) ? roleId : 1,
        email: this.newEmail.trim() || undefined,
        phone: this.newPhone.trim() || undefined,
        receiveEmailAlerts: this.newReceiveEmail,
        emailUrgentOnly: this.newUrgentOnly,
        assignedZones: this.newSelectedZones.length ? this.newSelectedZones : null,
      });
      this.users.update((list) => [...list, created]);
      this.pushToast('success', `เพิ่มผู้ดูแลระบบ "${created.Username}" เรียบร้อยแล้ว`);
      this.closeCreateModal();
    } catch (err: any) {
      this.createError.set(err?.error?.error || 'ไม่สามารถสร้างบัญชีผู้ใช้งานได้');
    } finally {
      this.creatingUser.set(false);
    }
  }

  isSelfUser(user: ManagedUser): boolean {
    return Number(user.UserID) === Number(this.currentUserId);
  }

  openEdit(user: ManagedUser) {
    this.editingUser.set(user);
    this.draftFullName = user.FullName || '';
    this.draftEmail = user.Email || '';
    this.draftPhone = user.Phone || '';
    this.draftPassword = '';
    this.draftRoleId.set(user.RoleID);
    this.draftIsActive.set(user.IsActive);
    this.draftReceiveEmail = user.ReceiveEmailAlerts !== false;
    this.draftUrgentOnly = !!user.EmailUrgentOnly;
    this.draftSelectedZones = this.parseZones(user.AssignedZones);
    this.confirmStep.set(false);
  }

  closeEdit() {
    this.editingUser.set(null);
    this.draftPassword = '';
    this.confirmStep.set(false);
  }

  get draftHasChanges(): boolean {
    const user = this.editingUser();
    if (!user) return false;
    const origZones = this.parseZones(user.AssignedZones).join(',');
    const nextZones = [...this.draftSelectedZones].join(',');
    return (
      this.draftFullName.trim() !== (user.FullName || '') ||
      this.draftEmail.trim() !== (user.Email || '') ||
      this.draftPhone.trim() !== (user.Phone || '') ||
      this.draftPassword.length > 0 ||
      this.draftReceiveEmail !== (user.ReceiveEmailAlerts !== false) ||
      this.draftUrgentOnly !== !!user.EmailUrgentOnly ||
      nextZones !== origZones ||
      this.draftIsActive() !== user.IsActive
    );
  }

  requestSave() {
    if (!this.draftFullName.trim()) {
      this.pushToast('error', 'กรุณาระบุชื่อ-นามสกุล');
      return;
    }
    if (this.draftPassword.length > 0 && this.draftPassword.length < 4) {
      this.pushToast('error', 'รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร');
      return;
    }
    if (!this.draftHasChanges) {
      this.closeEdit();
      return;
    }
    this.confirmStep.set(true);
  }

  async confirmSave() {
    const user = this.editingUser();
    if (!user) return;
    const isSelf = this.isSelfUser(user);
    const changes: any = {
      fullName: this.draftFullName.trim(),
      email: this.draftEmail.trim(),
      phone: this.draftPhone.trim(),
      receiveEmailAlerts: this.draftReceiveEmail,
      emailUrgentOnly: this.draftUrgentOnly,
      assignedZones: this.draftSelectedZones.length ? this.draftSelectedZones : null,
    };
    if (this.draftPassword.length >= 4) changes.password = this.draftPassword;
    if (!isSelf && this.draftIsActive() !== user.IsActive) changes.isActive = this.draftIsActive();

    this.savingUserId.set(user.UserID);
    try {
      const updated = await this.userService.update(user.UserID, changes);
      this.users.update((list) => list.map((u) => (Number(u.UserID) === Number(updated.UserID) ? updated : u)));
      if (isSelf) {
        this.authService.updateStoredUser({
          fullName: updated.FullName,
          username: updated.Username,
        });
      }
      this.pushToast('success', `บันทึกข้อมูลของ ${updated.Username} เรียบร้อยแล้ว`);
      this.closeEdit();
    } catch (err: any) {
      console.error('Error updating user:', err);
      this.pushToast('error', err?.error?.error || 'ไม่สามารถบันทึกการเปลี่ยนแปลงได้');
      this.confirmStep.set(false);
    } finally {
      this.savingUserId.set(null);
    }
  }

  async deleteUser(user: ManagedUser) {
    if (this.isSelfUser(user)) return;
    const confirmed = await this.confirmDialog.confirm({
      title: 'ยืนยันลบบัญชีผู้ใช้งาน',
      message: `ต้องการลบบัญชี "${user.Username}" (${user.FullName}) ออกจากระบบใช่หรือไม่?`,
      detail: 'เมื่อลบแล้วบัญชีนี้จะไม่สามารถเข้าสู่ระบบฝั่งเจ้าหน้าที่ได้อีก',
      confirmText: 'ยืนยันการลบ',
      cancelText: 'ยกเลิก',
      tone: 'danger',
    });
    if (!confirmed) return;

    this.deletingUserId.set(user.UserID);
    try {
      await this.userService.delete(user.UserID);
      this.users.update((list) => list.filter((u) => Number(u.UserID) !== Number(user.UserID)));
      this.pushToast('success', `ลบบัญชี "${user.Username}" เรียบร้อยแล้ว`);
    } catch (err: any) {
      this.pushToast('error', err?.error?.error || 'ไม่สามารถลบบัญชีผู้ใช้งานได้');
    } finally {
      this.deletingUserId.set(null);
    }
  }

  pushToast(type: 'success' | 'error', text: string) {
    const id = ++this.toastSeq;
    this.toasts.update((list) => [...list, { id, type, text }]);
    const timer = setTimeout(() => {
      this.toastTimers.delete(timer);
      this.dismissToast(id);
    }, 4000);
    this.toastTimers.add(timer);
  }

  dismissToast(id: number) {
    this.toasts.update((list) => list.filter((t) => t.id !== id));
  }
}
