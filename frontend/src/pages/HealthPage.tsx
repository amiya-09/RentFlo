import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { fetchHealth, type ServiceStatus } from '@/lib/api';

function StatusBadge({ status }: { status: ServiceStatus }) {
  return <Badge variant={status === 'up' ? 'default' : 'destructive'}>{status}</Badge>;
}

export default function HealthPage() {
  const { data, error, isPending, refetch, isFetching } = useQuery({
    queryKey: ['health'],
    queryFn: fetchHealth,
    retry: false,
  });

  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center p-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>RentFlo API health</CardTitle>
          <CardDescription>Calls GET /health on the backend.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {isPending && <p>Checking…</p>}
          {error && <p className="text-destructive">{error.message}</p>}
          {data && (
            <ul className="space-y-2">
              <li className="flex justify-between">
                <span>API</span>
                <StatusBadge status={data.status === 'ok' ? 'up' : 'down'} />
              </li>
              <li className="flex justify-between">
                <span>Postgres</span>
                <StatusBadge status={data.postgres} />
              </li>
              <li className="flex justify-between">
                <span>Redis</span>
                <StatusBadge status={data.redis} />
              </li>
            </ul>
          )}
          <button
            className="text-sm underline disabled:opacity-50"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            Re-check
          </button>
        </CardContent>
      </Card>
    </main>
  );
}
