import { Injectable, signal } from '@angular/core';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: 'danger' | 'confirm' | 'info';
  isAlertOnly?: boolean;
}

@Injectable({ providedIn: 'root' })
export class ConfirmDialogService {
  state = signal<ConfirmDialogOptions | null>(null);
  private resolver: ((value: boolean) => void) | null = null;

  confirm(options: ConfirmDialogOptions): Promise<boolean> {
    // If an older dialog was open, resolve it as cancelled first
    if (this.resolver) {
      this.resolver(false);
      this.resolver = null;
    }
    this.state.set({
      confirmText: options.tone === 'danger' ? 'ยืนยัน' : 'ตกลง',
      cancelText: 'ยกเลิก',
      tone: 'danger',
      isAlertOnly: false,
      ...options,
    });
    return new Promise<boolean>((resolve) => {
      this.resolver = resolve;
    });
  }

  alert(message: string, title = 'แจ้งเตือน'): Promise<void> {
    if (this.resolver) {
      this.resolver(false);
      this.resolver = null;
    }
    this.state.set({
      title,
      message,
      confirmText: 'รับทราบ',
      tone: 'info',
      isAlertOnly: true,
    });
    return new Promise<void>((resolve) => {
      this.resolver = () => resolve();
    });
  }

  close(accepted: boolean) {
    const fn = this.resolver;
    this.resolver = null;
    this.state.set(null);
    if (fn) fn(accepted);
  }
}
