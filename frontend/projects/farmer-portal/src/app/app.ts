import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs/operators';
import { FarmerAuthService } from './core/farmer-auth.service';
import { ConfirmDialogService } from './core/confirm-dialog.service';

@Component({
  selector: 'fp-root',
  standalone: true,
  imports: [CommonModule, RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit {
  private router = inject(Router);
  auth = inject(FarmerAuthService);
  confirmDialog = inject(ConfirmDialogService);

  isLoginPage = signal(false);

  ngOnInit() {
    this.isLoginPage.set(this.router.url.includes('/login'));
    this.router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => {
        this.isLoginPage.set(e.urlAfterRedirects.includes('/login'));
      });
  }

  async logout() {
    this.auth.logout();
    await this.router.navigate(['/login'], { replaceUrl: true });
  }
}
