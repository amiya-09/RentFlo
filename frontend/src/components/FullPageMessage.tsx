import type { ReactNode } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

// A centred card for whole-page states before the app can show itself: checking the
// session, the server unreachable, the wrong kind of account.
export function FullPageMessage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center p-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>
            <h1>{title}</h1>
          </CardTitle>
        </CardHeader>
        {children !== undefined && <CardContent className="space-y-3">{children}</CardContent>}
      </Card>
    </main>
  );
}
