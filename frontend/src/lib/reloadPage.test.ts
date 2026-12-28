import { expect, it, vi } from 'vitest';
import { mockApi, type Reply } from '@/test/mockApi';
import { TEST_TENANT } from '@/test/renderWithApp';
import { sessionReply } from '@/test/replies';

// Each with a session.ts of its own: once a page is leaving, that isn't undone.
async function freshSession() {
  vi.resetModules();
  return import('./session');
}

it('waits for a refresh that is out: cut off, it would leave the browser with a used cookie', async () => {
  const session = await freshSession();
  let answer: (reply: Reply) => void = () => undefined;
  mockApi({
    'POST /api/v1/auth/refresh': () => new Promise<Reply>((resolve) => (answer = resolve)),
  });
  const refresh = session.refreshSession();
  const mayLoad = vi.fn();
  const finished = session.finishRefresh().then(mayLoad);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mayLoad).not.toHaveBeenCalled();

  answer(sessionReply(TEST_TENANT));
  await finished;
  expect(await refresh).toEqual(TEST_TENANT);
});

it('starts none on a page that is going, also after one that failed', async () => {
  const session = await freshSession();
  const api = mockApi({ 'POST /api/v1/auth/refresh': { networkError: true } });
  void session.refreshSession().catch(() => undefined);
  await session.finishRefresh();
  void session.refreshSession();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(api.requests).toHaveLength(1);
});
