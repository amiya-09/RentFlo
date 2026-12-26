import { Route, Routes } from 'react-router-dom';
import { AppShell } from '@/components/AppShell';
import { RequireOwner } from '@/components/RequireOwner';
import BuildingPage from '@/pages/buildings/BuildingPage';
import BuildingsPage from '@/pages/buildings/BuildingsPage';
import EditBuildingPage from '@/pages/buildings/EditBuildingPage';
import NewBuildingPage from '@/pages/buildings/NewBuildingPage';
import EditFlatPage from '@/pages/flats/EditFlatPage';
import FlatPage from '@/pages/flats/FlatPage';
import FlatsPage from '@/pages/flats/FlatsPage';
import NewFlatPage from '@/pages/flats/NewFlatPage';
import HealthPage from '@/pages/HealthPage';
import HomePage from '@/pages/HomePage';
import LoginPage from '@/pages/LoginPage';
import NotFoundPage from '@/pages/NotFoundPage';
import SettingsPage from '@/pages/SettingsPage';

// Routes without a `path` are layout routes: they render around their children (through an
// <Outlet />) without adding to the URL. RequireOwner guards everything inside it, and
// AppShell draws the frame. Only /login is outside.
export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireOwner />}>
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
          <Route path="settings" element={<SettingsPage />} />
          <Route path="status" element={<HealthPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}
