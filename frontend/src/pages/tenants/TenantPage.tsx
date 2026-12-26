import { useState, type ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import {
  useArchiveTenant,
  useDisableLogin,
  useEnableLogin,
  useSendInvite,
  useTenant,
  useUnarchiveTenant,
  type TenantPage as TenantPageData,
} from '@/api/tenants';
import { ButtonLink } from '@/components/ButtonLink';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { DateTime } from '@/components/DateTime';
import { DetailList } from '@/components/DetailList';
import { DoneNotice } from '@/components/DoneNotice';
import { LeaseTable } from '@/components/LeaseTable';
import { LoadError } from '@/components/LoadError';
import { RecordNotFound } from '@/components/RecordNotFound';
import { StatusBadge } from '@/components/StatusBadge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { formatPhone } from '@/lib/phone';
import { noticeFrom } from '@/lib/routeNotice';

// GET /tenants/:id: who they are, their login, and every lease they're on.
export default function TenantPage() {
  const { id = '' } = useParams();
  const page = useTenant(id);

  if (page.error instanceof ApiError && page.error.status === 404) {
    return <RecordNotFound what="tenant" listPath="/tenants" listName="Tenants" />;
  }
  if (page.data === undefined) {
    return page.isError ? (
      <LoadError
        what="this tenant"
        error={page.error}
        onRetry={() => void page.refetch()}
        retrying={page.isFetching}
      />
    ) : (
      <p className="text-muted-foreground">Loading the tenant…</p>
    );
  }
  return <TenantView key={id} data={page.data} />;
}

type Action = 'invite' | 'disable' | 'enable' | 'archive' | 'unarchive';

// Said after disabling or archiving. The ban itself always holds; what can fail is ending
// the pages they already have open, which then run out by themselves (HANDOFF).
function sessionsNote(sessionsRevoked: boolean): string {
  return sessionsRevoked
    ? 'They have been logged out everywhere.'
    : "They can't log in again, but a page they already have open may work for up to 15 minutes.";
}

function phoneOrNull(phone: string | null): string | null {
  return phone === null ? null : formatPhone(phone);
}

function TenantView({ data }: { data: TenantPageData }) {
  const { tenant, leases } = data;
  const { id, name, email } = tenant;
  const archived = tenant.archivedAt !== null;
  const canInvite = !archived && tenant.loginEnabled && !tenant.hasPassword;
  const location = useLocation();
  const [notice, setNotice] = useState(() => noticeFrom(location.state));
  const [action, setAction] = useState<Action | null>(null);

  const sendInvite = useSendInvite(id);
  const disable = useDisableLogin(id);
  const enable = useEnableLogin(id);
  const archive = useArchiveTenant(id);
  const unarchive = useUnarchiveTenant(id);

  function open(next: Action) {
    setNotice(null);
    setAction(next);
  }

  const details: [string, ReactNode][] = [
    ['Email', email],
    ['Mobile', phoneOrNull(tenant.phone)],
    ['Another mobile', phoneOrNull(tenant.alternatePhone)],
    ['Occupation', tenant.occupation],
    ['Permanent address', tenant.permanentAddress],
    [
      'Emergency contact',
      [tenant.emergencyContactName, phoneOrNull(tenant.emergencyContactPhone)]
        .filter((part) => part !== null)
        .join(', ') || null,
    ],
    ['Notes', tenant.notes],
    [
      'Last login',
      tenant.lastLoginAt === null ? 'Never' : <DateTime key="login" iso={tenant.lastLoginAt} />,
    ],
  ];
  if (tenant.invite !== null) {
    details.push(['Invite works until', <DateTime key="invite" iso={tenant.invite.expiresAt} />]);
  }

  // One confirmation per action: what it says, and what it does. `run` returns the notice to
  // show when it worked; a refusal stays in the dialog (ConfirmDialog).
  const dialogs: {
    action: Action;
    title: string;
    description: string;
    confirmLabel: string;
    pendingLabel: string;
    destructive?: boolean;
    run: () => Promise<string>;
  }[] = [
    {
      action: 'invite',
      title: `Send ${name} an invite?`,
      description: `${email} gets a link to set their password. It works for 7 days, and any link sent before stops working.`,
      confirmLabel: 'Send invite',
      pendingLabel: 'Sending…',
      run: async () => {
        await sendInvite.mutateAsync(undefined);
        return `Emailed an invite to ${email}.`;
      },
    },
    {
      action: 'disable',
      title: `Turn off ${name}'s login?`,
      description:
        'They are logged out everywhere and can’t log in until you turn it on again. An invite they haven’t used stops working. Their leases and invoices don’t change.',
      confirmLabel: 'Turn off login',
      pendingLabel: 'Turning off…',
      destructive: true,
      run: async () => {
        const { sessionsRevoked } = await disable.mutateAsync(undefined);
        return `Turned off ${name}'s login. ${sessionsNote(sessionsRevoked)}`;
      },
    },
    {
      action: 'enable',
      title: `Turn on ${name}'s login?`,
      description: tenant.hasPassword
        ? 'They can log in again with their password.'
        : "They haven't set a password yet, so send them a new invite afterwards.",
      confirmLabel: 'Turn on login',
      pendingLabel: 'Turning on…',
      run: async () => {
        const saved = await enable.mutateAsync(undefined);
        return saved.tenant.hasPassword
          ? `Turned on ${name}'s login.`
          : `Turned on ${name}'s login. They have no password yet: send them an invite.`;
      },
    },
    {
      action: 'archive',
      title: `Archive ${name}?`,
      description:
        "They leave the lists and their login is turned off. Their history is kept. A tenant with an open lease, an unpaid invoice, or money still to settle can't be archived.",
      confirmLabel: 'Archive tenant',
      pendingLabel: 'Archiving…',
      run: async () => {
        const { sessionsRevoked } = await archive.mutateAsync(undefined);
        return `Archived ${name}. ${sessionsNote(sessionsRevoked)}`;
      },
    },
    {
      action: 'unarchive',
      title: `Unarchive ${name}?`,
      description: 'They can be put on leases again. Their login stays off until you turn it on.',
      confirmLabel: 'Unarchive tenant',
      pendingLabel: 'Unarchiving…',
      run: async () => {
        await unarchive.mutateAsync(undefined);
        return `Unarchived ${name}. Their login is still off: turn it on when they need it.`;
      },
    },
  ];

  return (
    <section className="space-y-6">
      <div className="space-y-1">
        <p className="text-sm">
          <Link to="/tenants" className="underline">
            Tenants
          </Link>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">{name}</h1>
          {archived && <Badge variant="outline">Archived</Badge>}
          <StatusBadge kind="account" status={tenant.accountStatus} />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {archived ? (
          <Button variant="outline" onClick={() => open('unarchive')}>
            Unarchive
          </Button>
        ) : (
          <>
            <ButtonLink to={`/tenants/${id}/edit`} variant="outline">
              Edit
            </ButtonLink>
            {canInvite && (
              <Button variant="outline" onClick={() => open('invite')}>
                {tenant.accountStatus === 'NO_INVITE' ? 'Send invite' : 'Send a new invite'}
              </Button>
            )}
            {tenant.loginEnabled ? (
              <Button variant="outline" onClick={() => open('disable')}>
                Turn off login
              </Button>
            ) : (
              <Button variant="outline" onClick={() => open('enable')}>
                Turn on login
              </Button>
            )}
            <Button variant="outline" onClick={() => open('archive')}>
              Archive
            </Button>
          </>
        )}
      </div>

      <DoneNotice message={notice} />

      <DetailList items={details} />

      <section className="space-y-3" aria-labelledby="leases-heading">
        <h2 id="leases-heading" className="text-lg font-semibold">
          Leases
        </h2>
        {leases.length === 0 ? (
          <p className="text-muted-foreground">They aren't on any lease yet.</p>
        ) : (
          <LeaseTable leases={leases} show="flat" />
        )}
      </section>

      {dialogs.map(({ action: kind, run, ...text }) => (
        <ConfirmDialog
          key={kind}
          {...text}
          open={action === kind}
          onOpenChange={(isOpen) => {
            if (!isOpen) {
              setAction(null);
            }
          }}
          onConfirm={async () => setNotice(await run())}
        />
      ))}
    </section>
  );
}
