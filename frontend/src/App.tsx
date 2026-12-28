import { Route, Routes } from 'react-router-dom';
import { AppShell } from '@/components/AppShell';
import { PaymentConfirmationProvider } from '@/components/PaymentConfirmation';
import { RequireRole } from '@/components/RequireRole';
import { TenantShell } from '@/components/TenantShell';
import BuildingPage from '@/pages/buildings/BuildingPage';
import BuildingsPage from '@/pages/buildings/BuildingsPage';
import EditBuildingPage from '@/pages/buildings/EditBuildingPage';
import NewBuildingPage from '@/pages/buildings/NewBuildingPage';
import EditFlatPage from '@/pages/flats/EditFlatPage';
import FlatPage from '@/pages/flats/FlatPage';
import FlatsPage from '@/pages/flats/FlatsPage';
import NewFlatPage from '@/pages/flats/NewFlatPage';
import AcceptInvitePage from '@/pages/AcceptInvitePage';
import ConfirmEmailPage from '@/pages/ConfirmEmailPage';
import ForgotPasswordPage from '@/pages/ForgotPasswordPage';
import HealthPage from '@/pages/HealthPage';
import HomePage from '@/pages/HomePage';
import LeaseCreditPage from '@/pages/credit/LeaseCreditPage';
import RefundCreditPage from '@/pages/credit/RefundCreditPage';
import DepositPage from '@/pages/deposits/DepositPage';
import DepositsPage from '@/pages/deposits/DepositsPage';
import RefundDepositPage from '@/pages/deposits/RefundDepositPage';
import CreditNotePage from '@/pages/invoices/CreditNotePage';
import GenerateRentPage from '@/pages/invoices/GenerateRentPage';
import InvoicePage from '@/pages/invoices/InvoicePage';
import InvoicesPage from '@/pages/invoices/InvoicesPage';
import RaiseChargePage from '@/pages/invoices/RaiseChargePage';
import LoginPage from '@/pages/LoginPage';
import NotFoundPage from '@/pages/NotFoundPage';
import ActivateLeasePage from '@/pages/leases/ActivateLeasePage';
import BackOutLeasePage from '@/pages/leases/BackOutLeasePage';
import ChangeDepositPage from '@/pages/leases/ChangeDepositPage';
import EditLeasePage from '@/pages/leases/EditLeasePage';
import EndLeasePage from '@/pages/leases/EndLeasePage';
import LeaseNoticePage from '@/pages/leases/LeaseNoticePage';
import LeasePage from '@/pages/leases/LeasePage';
import LeaseTenantsPage from '@/pages/leases/LeaseTenantsPage';
import LeasesPage from '@/pages/leases/LeasesPage';
import NewLeasePage from '@/pages/leases/NewLeasePage';
import PaymentsPage from '@/pages/payments/PaymentsPage';
import RecordPaymentPage from '@/pages/payments/RecordPaymentPage';
import MyCreditPage from '@/pages/portal/MyCreditPage';
import MyDepositPage from '@/pages/portal/MyDepositPage';
import MyHomePage from '@/pages/portal/MyHomePage';
import MyInvoicePage from '@/pages/portal/MyInvoicePage';
import MyInvoicesPage from '@/pages/portal/MyInvoicesPage';
import MyLeasePage from '@/pages/portal/MyLeasePage';
import MyPaymentsPage from '@/pages/portal/MyPaymentsPage';
import PayInvoicePage from '@/pages/portal/PayInvoicePage';
import RefundsPage from '@/pages/refunds/RefundsPage';
import ResetPasswordPage from '@/pages/ResetPasswordPage';
import SettingsPage from '@/pages/SettingsPage';
import EditTenantPage from '@/pages/tenants/EditTenantPage';
import NewTenantPage from '@/pages/tenants/NewTenantPage';
import TenantPage from '@/pages/tenants/TenantPage';
import TenantsPage from '@/pages/tenants/TenantsPage';

// Routes without a `path` are layout routes: they render around their children (through an
// <Outlet />) without adding to the URL. RequireRole guards everything inside it, and the shell
// draws the frame.
//
// Three groups: the pages anybody can open (logging in, and the links in our emails), the tenant
// portal under /my, and everything else, which is the Owner's.
export default function App() {
  return (
    <PaymentConfirmationProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/accept-invite" element={<AcceptInvitePage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/confirm-email" element={<ConfirmEmailPage />} />
        <Route element={<RequireRole role="TENANT" />}>
          <Route path="my" element={<TenantShell />}>
            <Route index element={<MyHomePage />} />
            <Route path="leases/:id" element={<MyLeasePage />} />
            <Route path="leases/:id/deposit" element={<MyDepositPage />} />
            <Route path="leases/:id/credit" element={<MyCreditPage />} />
            <Route path="invoices" element={<MyInvoicesPage />} />
            <Route path="invoices/:id" element={<MyInvoicePage />} />
            <Route path="invoices/:id/pay" element={<PayInvoicePage />} />
            <Route path="payments" element={<MyPaymentsPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
        <Route element={<RequireRole role="OWNER" />}>
          <Route element={<AppShell />}>
            <Route index element={<HomePage />} />
            {/* "new" is matched before ":id": React Router ranks a fixed segment first. */}
            <Route path="buildings" element={<BuildingsPage />} />
            <Route path="buildings/new" element={<NewBuildingPage />} />
            <Route path="buildings/:id" element={<BuildingPage />} />
            <Route path="buildings/:id/edit" element={<EditBuildingPage />} />
            <Route path="flats" element={<FlatsPage />} />
            <Route path="flats/new" element={<NewFlatPage />} />
            <Route path="flats/:id" element={<FlatPage />} />
            <Route path="flats/:id/edit" element={<EditFlatPage />} />
            <Route path="tenants" element={<TenantsPage />} />
            <Route path="tenants/new" element={<NewTenantPage />} />
            <Route path="tenants/:id" element={<TenantPage />} />
            <Route path="tenants/:id/edit" element={<EditTenantPage />} />
            <Route path="leases" element={<LeasesPage />} />
            <Route path="leases/new" element={<NewLeasePage />} />
            <Route path="leases/:id" element={<LeasePage />} />
            <Route path="leases/:id/edit" element={<EditLeasePage />} />
            <Route path="leases/:id/tenants" element={<LeaseTenantsPage />} />
            <Route path="leases/:id/activate" element={<ActivateLeasePage />} />
            <Route path="leases/:id/notice" element={<LeaseNoticePage />} />
            <Route path="leases/:id/end" element={<EndLeasePage />} />
            <Route path="leases/:id/back-out" element={<BackOutLeasePage />} />
            <Route path="leases/:id/deposit" element={<ChangeDepositPage />} />
            <Route path="leases/:id/rent" element={<GenerateRentPage />} />
            <Route path="leases/:id/charge" element={<RaiseChargePage />} />
            <Route path="invoices" element={<InvoicesPage />} />
            <Route path="invoices/:id" element={<InvoicePage />} />
            <Route path="invoices/:id/credit-note" element={<CreditNotePage />} />
            <Route path="invoices/:id/payment" element={<RecordPaymentPage />} />
            <Route path="payments" element={<PaymentsPage />} />
            <Route path="leases/:id/credit" element={<LeaseCreditPage />} />
            <Route path="leases/:id/credit/refund" element={<RefundCreditPage />} />
            <Route path="deposits" element={<DepositsPage />} />
            <Route path="deposits/:id" element={<DepositPage />} />
            <Route path="deposits/:id/refund" element={<RefundDepositPage />} />
            <Route path="refunds" element={<RefundsPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="status" element={<HealthPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Route>
      </Routes>
    </PaymentConfirmationProvider>
  );
}
