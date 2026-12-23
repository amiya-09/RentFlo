import { useAuth } from '@/lib/auth';

// A placeholder until piece 51's "Needs attention". Each piece adds its screens to the
// navigation as they are built.
export default function HomePage() {
  const { state } = useAuth();
  const name = state.status === 'signedIn' ? state.user.name : '';
  return (
    <section className="space-y-2">
      <h1 className="text-xl font-semibold">Welcome, {name}</h1>
      <p className="text-muted-foreground">
        The Owner screens arrive piece by piece, starting with buildings, floors and flats.
      </p>
    </section>
  );
}
