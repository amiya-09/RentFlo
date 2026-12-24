import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';

// GET and PATCH /settings (ARCHITECTURE §5 Settings): the business details printed on
// documents, the two billing days and the Owner's time zone. One row, Owner only.

export interface Settings {
  businessName: string;
  businessAddress: string;
  invoiceGenerationDay: number; // 1–28
  invoiceDueDay: number; // 1–28, on or after the generation day
  timezone: string; // an IANA name, such as Asia/Kolkata
  updatedAt: string; // a timestamp
}

// What PATCH takes: any of the editable fields, none required.
// `Omit<Settings, 'updatedAt'>` is Settings without that key, and `Partial<…>` makes every
// remaining key optional. Built from Settings, so a field added there appears here too.
export type SettingsChanges = Partial<Omit<Settings, 'updatedAt'>>;

export const SETTINGS_KEY = ['settings'] as const;

export function useSettings() {
  return useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: async ({ signal }) =>
      (await apiFetch<{ settings: Settings }>('/settings', { signal })).settings,
  });
}

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (changes: SettingsChanges) =>
      (await apiFetch<{ settings: Settings }>('/settings', { method: 'PATCH', body: changes }))
        .settings,
    // The answer is the whole row as saved, so it replaces the cached copy without another GET.
    onSuccess: (settings) => {
      queryClient.setQueryData(SETTINGS_KEY, settings);
    },
  });
}
