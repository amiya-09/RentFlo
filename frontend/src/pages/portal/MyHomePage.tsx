import { useLocation } from 'react-router-dom';
import { DoneNotice } from '@/components/DoneNotice';
import { PageHeading } from '@/components/PageHeading';
import { useAuth } from '@/lib/auth';
import { noticeFrom } from '@/lib/routeNotice';

// A tenant's first screen.
export default function MyHomePage() {
  const { state } = useAuth();
  const location = useLocation();
  const name = state.status === 'signedIn' ? state.user.name : '';

  return (
    <section className="space-y-6">
      <PageHeading>{`Welcome, ${name}`}</PageHeading>
      <DoneNotice message={noticeFrom(location.state)} />
    </section>
  );
}
