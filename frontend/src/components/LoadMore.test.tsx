import { screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { allItems, usePagedList } from '@/api/common';
import { mockApi, type RecordedRequest, type Reply } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { LoadMore } from './LoadMore';

interface Thing {
  id: string;
  name: string;
}

// A list screen in miniature: the infinite query, its rows, and LoadMore at the foot.
function ThingList({ status = 'ACTIVE' }: { status?: string }) {
  const list = usePagedList<Thing>(['things'], '/things', { status });
  return (
    <>
      <ul>
        {allItems(list.data).map((thing) => (
          <li key={thing.id}>{thing.name}</li>
        ))}
      </ul>
      <LoadMore {...list} />
    </>
  );
}

// The same list with a filter the Owner can change.
function FilteredThings() {
  const [status, setStatus] = useState('ACTIVE');
  return (
    <>
      <button onClick={() => setStatus('ENDED')}>Show ended</button>
      <ThingList status={status} />
    </>
  );
}

const PAGE_ONE = {
  items: [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Bravo' },
  ],
  nextCursor: 'b',
};
const PAGE_TWO = { items: [{ id: 'c', name: 'Charlie' }], nextCursor: null };

// Answers by the cursor asked for, so the test also checks which page was requested.
function pages(secondPage: Reply[]) {
  let second = 0;
  return (request: RecordedRequest): Reply => {
    if (request.query['cursor'] === undefined) {
      return { body: PAGE_ONE };
    }
    if (request.query['cursor'] !== 'b') {
      throw new Error(`unexpected cursor ${request.query['cursor']}`);
    }
    const reply = secondPage[second++];
    if (reply === undefined) {
      throw new Error('no more replies for page two');
    }
    return reply;
  };
}

const rows = () => screen.getAllByRole('listitem').map((li) => li.textContent);

describe('LoadMore with usePagedList', () => {
  it('asks for the next page by its cursor, with the same filters, then stops', async () => {
    const api = mockApi({ 'GET /api/v1/things': pages([{ body: PAGE_TWO }]) });
    const { user } = renderWithApp(<ThingList />);

    expect(await screen.findByText('Alpha')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await screen.findByText('Charlie')).toBeVisible();
    expect(rows()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(api.requests.map((r) => r.query)).toEqual([
      { status: 'ACTIVE' },
      { status: 'ACTIVE', cursor: 'b' },
    ]);
    // The last page: no button.
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a single page shows no button', async () => {
    mockApi({ 'GET /api/v1/things': { body: { items: PAGE_ONE.items, nextCursor: null } } });
    renderWithApp(<ThingList />);

    expect(await screen.findByText('Bravo')).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a next page that fails keeps the rows, says why, and can be asked again', async () => {
    mockApi({
      'GET /api/v1/things': pages([{ networkError: true }, { body: PAGE_TWO }]),
    });
    const { user } = renderWithApp(<ThingList />);

    await screen.findByText('Alpha');
    await user.click(screen.getByRole('button', { name: 'Load more' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't load more. Couldn't reach the server.",
    );
    expect(rows()).toEqual(['Alpha', 'Bravo']);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Charlie')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('another filter is another list: asked for, not served from the first one', async () => {
    const api = mockApi({
      'GET /api/v1/things': (request) => ({
        body: {
          items: [{ id: request.query['status'] ?? '', name: `Only ${request.query['status']}` }],
          nextCursor: null,
        },
      }),
    });
    const { user } = renderWithApp(<FilteredThings />);
    expect(await screen.findByText('Only ACTIVE')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Show ended' }));
    expect(await screen.findByText('Only ENDED')).toBeVisible();
    expect(api.requests.map((r) => r.query['status'])).toEqual(['ACTIVE', 'ENDED']);
  });
});
