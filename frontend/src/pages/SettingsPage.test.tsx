import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '@/App';
import type { Settings } from '@/api/settings';
import { mockApi } from '@/test/mockApi';
import { renderWithApp } from '@/test/renderWithApp';
import { refusal } from '@/test/replies';

const SAVED: Settings = {
  businessName: 'Sharma Properties',
  businessAddress: '12 MG Road, Pune',
  invoiceGenerationDay: 1,
  invoiceDueDay: 5,
  timezone: 'Asia/Kolkata',
  updatedAt: '2026-12-23T10:35:00.000Z', // 4:05 pm in Kolkata
};

function settingsReply(settings: Settings = SAVED) {
  return { body: { settings } };
}

// The <Field> around a labelled input, so a test can check a message is under that input.
function fieldOf(label: string): HTMLElement {
  const field = screen.getByLabelText(label).closest<HTMLElement>('[data-slot="field"]');
  if (field === null) {
    throw new Error(`No field around ${label}`);
  }
  return field;
}

async function openSettings(routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ 'GET /api/v1/settings': settingsReply(), ...routes });
  const view = renderWithApp(<App />, { route: '/settings' });
  await screen.findByDisplayValue('Sharma Properties');
  return { api, ...view };
}

const saveButton = () => screen.getByRole('button', { name: 'Save changes' });

describe('Settings: showing what is saved', () => {
  it('fills the form from GET /settings, with the time in the Owner zone', async () => {
    await openSettings();

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeVisible();
    expect(screen.getByLabelText('Business address')).toHaveValue('12 MG Road, Pune');
    expect(screen.getByLabelText('Rent invoices are issued on day')).toHaveValue('1');
    expect(screen.getByLabelText('Rent is due on day')).toHaveValue('5');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Asia/Kolkata');
    expect(screen.getByText('Last changed 23 Dec 2026, 4:05 pm.')).toBeVisible();
    // Nothing changed yet, so nothing to save.
    expect(saveButton()).toBeDisabled();
  });

  it('is in the navigation', async () => {
    await openSettings();

    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('a page that could not load says why and asks again on Try again', async () => {
    mockApi({
      'GET /api/v1/settings': [
        refusal(503, 'SERVICE_UNAVAILABLE', 'The database is not answering.'),
        settingsReply(),
      ],
    });
    const { user } = renderWithApp(<App />, { route: '/settings' });

    expect(await screen.findByText("Couldn't load the settings")).toBeVisible();
    expect(screen.getByText('The database is not answering.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue('Sharma Properties')).toBeVisible();
  });
});

describe('Settings: saving', () => {
  it('sends only the field that changed, trimmed, then shows it saved', async () => {
    const changed = {
      ...SAVED,
      businessName: 'Sharma Homes',
      updatedAt: '2026-12-23T11:00:00.000Z',
    };
    const { api, user } = await openSettings({
      'PATCH /api/v1/settings': settingsReply(changed),
    });

    await user.clear(screen.getByLabelText('Business name'));
    await user.type(screen.getByLabelText('Business name'), '  Sharma Homes  ');
    await user.click(saveButton());

    expect(await screen.findByRole('status')).toHaveTextContent('Saved.');
    const patch = api.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({ businessName: 'Sharma Homes' });
    expect(screen.getByLabelText('Business name')).toHaveValue('Sharma Homes');
    expect(screen.getByText('Last changed 23 Dec 2026, 4:30 pm.')).toBeVisible();
    // The saved values are the form's new starting point: nothing left to save.
    expect(saveButton()).toBeDisabled();

    // Editing again takes "Saved." away.
    await user.type(screen.getByLabelText('Business name'), '!');
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });

  it('sends the billing days as numbers', async () => {
    const { api, user } = await openSettings({
      'PATCH /api/v1/settings': settingsReply({
        ...SAVED,
        invoiceGenerationDay: 3,
        invoiceDueDay: 10,
      }),
    });

    await user.selectOptions(screen.getByLabelText('Rent is due on day'), '10');
    await user.selectOptions(screen.getByLabelText('Rent invoices are issued on day'), '3');
    await user.click(saveButton());

    await screen.findByText('Saved.');
    expect(api.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      invoiceGenerationDay: 3,
      invoiceDueDay: 10,
    });
  });
});

describe('Settings: refusals, before sending and from the server', () => {
  it('a due day before the generation day is refused under the due day, nothing sent', async () => {
    const { api, user } = await openSettings();

    await user.selectOptions(screen.getByLabelText('Rent invoices are issued on day'), '10');
    await user.click(saveButton());

    expect(
      await within(fieldOf('Rent is due on day')).findByText(
        'The due day (5) must be on or after the generation day (10)',
      ),
    ).toBeVisible();
    expect(screen.getByLabelText('Rent is due on day')).toHaveAttribute('aria-invalid', 'true');
    expect(api.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);

    // Putting the generation day back clears the message under the due day at once.
    await user.selectOptions(screen.getByLabelText('Rent invoices are issued on day'), '1');
    await waitFor(() =>
      expect(screen.queryByText(/must be on or after the generation day/)).not.toBeInTheDocument(),
    );
  });

  it('an empty name or an unknown time zone is refused under its field, nothing sent', async () => {
    const { api, user } = await openSettings();

    await user.clear(screen.getByLabelText('Business name'));
    await user.clear(screen.getByLabelText('Time zone'));
    await user.type(screen.getByLabelText('Time zone'), 'Mars/Olympus');
    await user.click(saveButton());

    expect(
      await within(fieldOf('Business name')).findByText('Enter the business name.'),
    ).toBeVisible();
    expect(
      within(fieldOf('Time zone')).getByText(
        'Unknown time zone. Use an IANA name such as Asia/Kolkata.',
      ),
    ).toBeVisible();
    expect(api.requests.filter((r) => r.method === 'PATCH')).toHaveLength(0);
  });

  it("the server's field details land under their fields; others go to the banner", async () => {
    const { user } = await openSettings({
      'PATCH /api/v1/settings': {
        status: 400,
        body: {
          error: {
            message: 'Validation failed',
            code: 'VALIDATION_ERROR',
            details: [
              {
                path: ['invoiceGenerationDay'],
                message: 'The generation day (3) must be on or before the due day (2)',
              },
              { path: ['somethingElse'], message: 'Not a field this form has.' },
            ],
          },
        },
      },
    });

    // Another tab moved the due day to 2 since this page loaded: the server knows, the page doesn't.
    await user.selectOptions(screen.getByLabelText('Rent invoices are issued on day'), '3');
    await user.click(saveButton());

    expect(
      await within(fieldOf('Rent invoices are issued on day')).findByText(
        'The generation day (3) must be on or before the due day (2)',
      ),
    ).toBeVisible();
    expect(screen.getByText('Not a field this form has.')).toBeVisible();
  });

  it('no answer: says so in the banner and keeps what was typed', async () => {
    const { user } = await openSettings({ 'PATCH /api/v1/settings': { networkError: true } });

    await user.type(screen.getByLabelText('Business name'), ' Ltd');
    await user.click(saveButton());

    expect(
      await screen.findByText("Couldn't reach the server. Check your connection and try again."),
    ).toBeVisible();
    expect(screen.getByLabelText('Business name')).toHaveValue('Sharma Properties Ltd');
    expect(saveButton()).toBeEnabled();
  });

  it('429: the button counts down instead of sending again', async () => {
    const { user } = await openSettings({
      'PATCH /api/v1/settings': {
        ...refusal(429, 'RATE_LIMITED', 'Too many requests. Try again in a minute.'),
        headers: { 'Retry-After': '30' },
      },
    });

    await user.type(screen.getByLabelText('Business name'), ' Ltd');
    await user.click(saveButton());

    const button = await screen.findByRole('button', { name: 'Try again in 30 s' });
    expect(button).toBeDisabled();
    expect(screen.getByText('Too many requests. Try again in a minute.')).toBeVisible();
  });
});

describe('Settings: the page waits', () => {
  it('shows Loading until the settings arrive', async () => {
    let answer: (reply: { body: unknown }) => void = () => undefined;
    mockApi({
      'GET /api/v1/settings': () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    renderWithApp(<App />, { route: '/settings' });

    expect(await screen.findByText('Loading settings…')).toBeVisible();
    answer(settingsReply());
    await waitFor(() => expect(screen.getByLabelText('Business name')).toBeVisible());
  });
});
