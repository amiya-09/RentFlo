import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import HealthPage from './HealthPage';

// The first screen test: it shows the setup works end to end (jsdom, Testing Library,
// jest-dom's matchers, TanStack Query, the fake fetch). Later screens follow this shape.
describe('HealthPage', () => {
  it('shows each service as the API reports it', async () => {
    mockApi({
      'GET /health': { status: 503, body: { status: 'degraded', postgres: 'up', redis: 'down' } },
    });

    renderWithApp(<HealthPage />);

    expect(screen.getByText('Checking…')).toBeInTheDocument();
    const redis = await screen.findByText('Redis');
    expect(redis.nextElementSibling).toHaveTextContent('down');
    expect(screen.getByText('Postgres').nextElementSibling).toHaveTextContent('up');
    expect(screen.getByText('API').nextElementSibling).toHaveTextContent('down');
    expect(screen.queryByText('Checking…')).not.toBeInTheDocument();
  });

  it('re-checks when the button is clicked', async () => {
    const api = mockApi({
      'GET /health': [
        { status: 503, body: { status: 'degraded', postgres: 'up', redis: 'down' } },
        { body: { status: 'ok', postgres: 'up', redis: 'up' } },
      ],
    });
    const { user } = renderWithApp(<HealthPage />);
    expect(await screen.findByText('Redis')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Re-check' }));

    expect(await screen.findAllByText('up')).toHaveLength(3);
    expect(api.requests).toHaveLength(2);
  });

  it('says so when the API is unreachable', async () => {
    mockApi({ 'GET /health': { networkError: true } });

    renderWithApp(<HealthPage />);

    expect(await screen.findByText('Failed to fetch')).toBeInTheDocument();
  });
});
