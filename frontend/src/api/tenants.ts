import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { useAreaWrite, usePagedList } from './common';
import type { Lease, LeaseRole } from './leases';
import type { AccountStatus, LeaseStatus } from './statuses';

// Tenants and their logins (ARCHITECTURE §5 "Tenants"). Owner only.

export interface Tenant {
  id: string;
  userId: string;
  name: string;
  email: string; // their login; can't be changed yet
  phone: string | null; // "+919876543210"
  loginEnabled: boolean;
  hasPassword: boolean; // false: no invite accepted yet
  accountStatus: AccountStatus;
  archivedAt: string | null;
  createdAt: string;
}

// A row of GET /tenants: the tenant, and where they live now.
export interface TenantListItem extends Tenant {
  liveLeases: {
    id: string;
    status: LeaseStatus;
    flat: { id: string; number: string };
    building: { id: string; name: string };
  }[]; // newest first
}

export interface TenantDetail extends Tenant {
  alternatePhone: string | null;
  permanentAddress: string | null;
  occupation: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  notes: string | null; // the Owner's own
  lastLoginAt: string | null;
  updatedAt: string;
  invite: { expiresAt: string } | null; // the invite that still works, if there is one
}

// GET /tenants/:id.
export interface TenantPage {
  tenant: TenantDetail;
  leases: (Lease & { role: LeaseRole })[]; // every one, newest first
}

export interface NewTenant {
  name: string;
  email: string;
  phone?: string;
  sendInvite: boolean;
}

// PATCH /tenants/:id: null clears a field (the name can't be).
export type TenantChanges = Partial<
  Pick<
    TenantDetail,
    | 'name'
    | 'phone'
    | 'alternatePhone'
    | 'permanentAddress'
    | 'occupation'
    | 'emergencyContactName'
    | 'emergencyContactPhone'
    | 'notes'
  >
>;

export interface Invite {
  expiresAt: string;
  emailSent: boolean; // false: the tenant was added, but the email didn't go out
}

const TENANTS_KEY = ['tenants'] as const;

// `search` matches any part of the name, email or phone.
export function useTenants({ search, archived }: { search: string; archived: boolean }) {
  return usePagedList<TenantListItem>([...TENANTS_KEY, 'list'], '/tenants', {
    search: search === '' ? undefined : search,
    archived: archived ? true : undefined,
  });
}

export function useTenant(id: string) {
  return useQuery({
    queryKey: [...TENANTS_KEY, 'one', id],
    queryFn: ({ signal }) => apiFetch<TenantPage>(`/tenants/${id}`, { signal }),
  });
}

export function useCreateTenant() {
  return useAreaWrite(TENANTS_KEY, (body: NewTenant) =>
    apiFetch<{ tenant: Tenant; invite: Invite | null }>('/tenants', { method: 'POST', body }),
  );
}

export function useUpdateTenant(id: string) {
  return useAreaWrite(TENANTS_KEY, (changes: TenantChanges) =>
    apiFetch<{ tenant: TenantDetail }>(`/tenants/${id}`, { method: 'PATCH', body: changes }),
  );
}

// A first invite, or a new one: earlier links stop working. 502 if the email didn't go out.
export function useSendInvite(id: string) {
  return useAreaWrite(TENANTS_KEY, () =>
    apiFetch<{ invite: Invite }>(`/tenants/${id}/invite`, { method: 'POST' }),
  );
}

// `sessionsRevoked` false: they can't log in or stay logged in, but a page already open may
// keep working for up to 15 minutes.
interface AccessEnded {
  tenant: TenantDetail;
  sessionsRevoked: boolean;
}

export function useDisableLogin(id: string) {
  return useAreaWrite(TENANTS_KEY, () =>
    apiFetch<AccessEnded>(`/tenants/${id}/disable-login`, { method: 'POST' }),
  );
}

export function useEnableLogin(id: string) {
  return useAreaWrite(TENANTS_KEY, () =>
    apiFetch<{ tenant: TenantDetail }>(`/tenants/${id}/enable-login`, { method: 'POST' }),
  );
}

export function useArchiveTenant(id: string) {
  return useAreaWrite(TENANTS_KEY, () =>
    apiFetch<AccessEnded>(`/tenants/${id}/archive`, { method: 'POST' }),
  );
}

export function useUnarchiveTenant(id: string) {
  return useAreaWrite(TENANTS_KEY, () =>
    apiFetch<{ tenant: TenantDetail }>(`/tenants/${id}/unarchive`, { method: 'POST' }),
  );
}
