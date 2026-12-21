import { Routes } from '@angular/router';
import { Dashboard } from './features/dashboard/dashboard';
import { Farmers } from './features/farmers/farmers';
import { Harvesting } from './features/harvesting/harvesting';
import { Reports } from './features/reports/reports';
import { Settings } from './features/settings/settings';
import { FarmerWizard } from './features/farmer-wizard/farmer-wizard';
import { MapView } from './features/map/map';
import { Login } from './features/login/login';
import { PlotDetail } from './features/plot-detail/plot-detail';
import { Import } from './features/import/import';
import { ManualRegister } from './features/manual-register/manual-register';
import { authGuard } from './core/auth.guard';

export const routes: Routes = [
  { path: 'login', component: Login, title: 'เข้าสู่ระบบ | SCMS-BRS' },
  { path: 'dashboard', component: Dashboard, canActivate: [authGuard], title: 'ภาพรวมระบบ | SCMS-BRS' },
  { path: 'map', component: MapView, canActivate: [authGuard], title: 'แผนที่แปลงอ้อย GIS | SCMS-BRS' },
  { path: 'farmers', component: Farmers, canActivate: [authGuard], title: 'ทะเบียนเกษตรกรและแปลงอ้อย | SCMS-BRS' },
  { path: 'farmer-wizard', component: FarmerWizard, canActivate: [authGuard], title: 'ประเมินความเหมาะสมดิน | SCMS-BRS' },
  { path: 'manual-register', component: ManualRegister, canActivate: [authGuard], title: 'ลงทะเบียนเกษตรกรใหม่ | SCMS-BRS' },
  { path: 'plots/:plotId', component: PlotDetail, canActivate: [authGuard], title: 'รายละเอียดแปลงอ้อย | SCMS-BRS' },
  { path: 'harvesting', component: Harvesting, canActivate: [authGuard], title: 'แผนการเก็บเกี่ยว | SCMS-BRS' },
  { path: 'import', component: Import, canActivate: [authGuard], title: 'นำเข้าข้อมูล Excel | SCMS-BRS' },
  { path: 'reports', component: Reports, canActivate: [authGuard], title: 'รายงานสรุปผู้บริหาร | SCMS-BRS' },
  { path: 'settings', component: Settings, canActivate: [authGuard], title: 'ตั้งค่าระบบ & ผู้ใช้งาน | SCMS-BRS' },
  { path: '', redirectTo: '/dashboard', pathMatch: 'full' },
  { path: '**', redirectTo: '/dashboard' }
];
