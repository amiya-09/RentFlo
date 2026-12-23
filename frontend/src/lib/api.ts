// The API's origin, e.g. "https://api.example.com". Empty in development: requests go
// to the Vite dev server's own origin and its proxy forwards them (vite.config.ts).
// Versioned routes live under `${API_BASE_URL}/api/v1`; health is at `${API_BASE_URL}/health`.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export type ServiceStatus = 'up' | 'down';

export interface HealthReport {
  status: 'ok' | 'degraded';
  postgres: ServiceStatus;
  redis: ServiceStatus;
}

// The API answers 503 with a valid report when a dependency is down, so we parse the
// body whatever the status code. Only an unreachable API is treated as an error.
export async function fetchHealth(): Promise<HealthReport> {
  const res = await fetch(`${API_BASE_URL}/health`);
  const body: unknown = await res.json().catch(() => null);
  if (!isHealthReport(body)) {
    throw new Error(`API unreachable or returned an unexpected response (HTTP ${res.status})`);
  }
  return body;
}

// Type guard: after it returns true, TypeScript treats `value` as a HealthReport.
function isHealthReport(value: unknown): value is HealthReport {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    'postgres' in value &&
    'redis' in value
  );
}
