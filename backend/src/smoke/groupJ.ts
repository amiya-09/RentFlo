import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startChrome } from './chrome.js';
import { Album, DESKTOP, Desk, refusal } from './desk.js';
import { freePort, linkToken, OWNER, smoke, until, type Person } from './harness.js';
import { DOWN_PAISE, REFUSED_PAISE } from './razorpay.js';
import { startWeb } from './web.js';

// Group J in a real browser: the tenant portal, paying, the pages behind our emails, and the two
// Owner forms that can be sent again. The demo data, the real API and worker, and the built app
// behind deploy/Caddyfile with its security header. Razorpay is a stand-in at both ends (desk.ts,
// razorpay.ts); what its real window needs is for the real run.
//
//   npm run smoke:j        then open smoke-j/index.html

const PICTURES = resolve(import.meta.dirname, '../../smoke-j');
const PASSWORD = OWNER.password; // everybody's, in the demo data
const email = (name: string) => `${name}@example.com`;

const port = await freePort();
const appUrl = `http://localhost:${port}`;

await smoke(
  'J',
  async (s) => {
    const { check, must } = s;
    await rm(PICTURES, { recursive: true, force: true });
    await mkdir(PICTURES);
    const album = new Album(s, PICTURES);

    const [chrome] = await Promise.all([startChrome(), startWeb(s, port)]);
    s.atTheEnd(() => chrome.close());
    await until('the app behind Caddy', () =>
      fetch(`${appUrl}/health`).then(
        (res) => (res.ok ? true : undefined),
        () => undefined,
      ),
    );
    const sitDown = async () => Desk.open(s, await chrome.person(), appUrl);
    const tenant = async (name: string) => {
      const desk = await sitDown();
      await desk.go('/login');
      await desk.logIn(email(name), PASSWORD, 'Welcome,');
      return desk;
    };

    // ── Setting up, over the API ──
    const owner = s.person();
    must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);
    const api = async (name: string): Promise<Person> => {
      const person = s.person();
      const body = { email: email(name), password: PASSWORD };
      must(`${name} logs in`, await person.logIn('/auth/login', body), 200);
      return person;
    };
    const leaseOf = async (person: Person): Promise<string> =>
      (await person.get('/me/leases')).body.items.find(
        (lease: { status: string }) => lease.status !== 'ENDED',
      ).id;
    const charge = async (leaseId: string, description: string, amountPaise: number) => {
      const lines = [{ kind: 'OTHER', description, amountPaise }];
      const made = await owner.post('/invoices', { requestId: randomUUID(), leaseId, lines });
      return must(`bills "${description}"`, made, 201).invoice as { id: string; number: string };
    };
    const payPath = ({ id }: { id: string }) => `/my/invoices/${id}/pay`;
    const orders = async (invoice: { id: string }) =>
      (await s.sql(`SELECT id FROM "Payment" WHERE "invoiceId" = $1`, [invoice.id])).length;

    // ── The portal's screens ──
    const portal = async () => {
      const PORTAL = '1. The tenant portal';
      const desk = await tenant('priya.sharma');
      const { tab } = desk;
      await tab.see('Last payments');
      await tab.see('Your home');
      await album.take(desk, PORTAL, 'Home');
      await tab.click('Invoices');
      await tab.see('Rent, ');
      await album.take(desk, PORTAL, 'Invoices');
      const priya = await api('priya.sharma');
      const leaseId = await leaseOf(priya);
      const { items } = (await priya.get('/me/invoices?limit=100')).body;
      // The one with a credit note.
      const details = await Promise.all(
        items.map(async ({ id }: { id: string }) => (await priya.get(`/me/invoices/${id}`)).body),
      );
      const noted = details.find(({ invoice }) => invoice.creditNotes.length > 0).invoice.id;
      await desk.go(`/my/invoices/${noted}`);
      await tab.see("What it's for");
      await album.take(desk, PORTAL, 'An invoice');
      const cancelled = items.find((invoice: { status: string }) => invoice.status === 'VOID');
      await desk.go(`/my/invoices/${cancelled.id}`);
      await tab.see('Cancelled by the Owner');
      await album.take(desk, PORTAL, 'An invoice the Owner cancelled');
      await desk.go('/my/payments');
      await tab.see('Rohan Mehta');
      await album.take(desk, PORTAL, 'Payments');
      await desk.go(`/my/leases/${leaseId}`);
      await tab.see('Deposit and credit');
      await album.take(desk, PORTAL, 'A lease');
      await desk.go(`/my/leases/${leaseId}/deposit`);
      await tab.see('Deposit');
      await album.take(desk, PORTAL, 'The deposit');
      await desk.go(`/my/leases/${leaseId}/credit`);
      await tab.see('credit');
      await album.take(desk, PORTAL, 'Credit');
      await desk.go('/my/nothing-here');
      await tab.see('not found');
      await album.take(desk, PORTAL, "An address that isn't there");

      const settling = await tenant('sunil.joshi');
      await settling.tab.see('Last payments');
      await album.take(settling, PORTAL, 'Home, after moving out');
      const sunil = await api('sunil.joshi');
      const ended = (await sunil.get('/me/leases')).body.items[0].id as string;
      await settling.go(`/my/leases/${ended}/deposit`);
      await settling.tab.see('RFD-');
      await album.take(settling, PORTAL, 'A deposit being paid back, with an undone refund');

      const late = await tenant('anita.deshmukh');
      await late.tab.see('Overdue');
      await album.take(late, PORTAL, 'Home, with something overdue');
    };

    // ── Before Razorpay's window opens ──
    const BEFORE = "2. Paying, before Razorpay's window opens";
    const before = async () => {
      const anita = await api('anita.deshmukh');
      const leaseId = await leaseOf(anita);
      const desk = await tenant('anita.deshmukh');
      const { tab } = desk;
      const water = await charge(leaseId, 'Water, first bill', 120_000);

      await desk.go(payPath(water));
      await tab.see('at most ₹1,200 now');
      await album.take(desk, BEFORE, 'The payment screen');
      check('nothing of Razorpay is loaded before Pay', await desk.razorpayIsGone());

      desk.script = 'refused';
      await tab.click('Pay');
      await tab.see("Razorpay's payment window couldn't be loaded, so nothing was started");
      await album.take(desk, BEFORE, "Razorpay's script didn't load");
      check('no order was made for it', (await orders(water)) === 0);
      desk.script = 'loads';

      // The security header blocks something of Razorpay's: once its script, once its window.
      for (const [what, rule] of [
        ['script', /script-src [^;]*/],
        ['window', /frame-src [^;]*/],
      ] as const) {
        const name = rule.source.split(' ')[0];
        desk.policy = (csp) => csp.replace(rule, `${name} 'self'`);
        await desk.go(payPath(water));
        await tab.click('Pay');
        await tab.see("security settings blocked Razorpay's payment window");
        await tab.see("you haven't been charged");
        const title = `The security header blocks Razorpay's ${what}`;
        await album.take(desk, BEFORE, title, { mayComplain: true });
        check(`${title}: no order was made`, (await orders(water)) === 0);
      }
      desk.policy = null;

      const refused = await charge(leaseId, 'Key, copied', REFUSED_PAISE);
      await desk.go(payPath(refused));
      await tab.click('Pay');
      await tab.see('Try a smaller amount or ask the Owner');
      await album.take(desk, BEFORE, 'Razorpay refuses the amount');

      const paid = await charge(leaseId, 'Lamp', 50_000);
      await desk.go(payPath(paid));
      await tab.see('at most ₹500 now');
      const me = (await owner.get('/tenants?search=anita')).body.items[0].id as string;
      const cash = {
        requestId: randomUUID(),
        amountPaise: 50_000,
        method: 'CASH',
        payerTenantId: me,
        paidOn: s.today,
      };
      must('the Owner records cash', await owner.post(`/invoices/${paid.id}/payments`, cash), 201);
      await tab.click('Pay');
      await tab.see('is already paid.');
      await album.take(desk, BEFORE, 'Paid meanwhile');

      // An earlier payment of hers: closed the window, but had paid.
      await desk.go(payPath(water));
      await tab.click('Pay');
      await desk.windowOpens();
      const orderId = await tab.run<string>('standIn.options.order_id');
      s.razorpay.attempt(orderId, { status: 'authorized' });
      await tab.run('standIn.close()');
      await tab.see('The payment window was closed');
      await tab.fill('Amount', '700');
      await tab.click('Pay');
      await tab.see('Your bank has approved your payment');
      await album.take(desk, BEFORE, 'The bank approved an earlier one');
      s.razorpay.attempt(orderId);
      await tab.click('Pay');
      await tab.see('has just arrived, so nothing new was started');
      await album.take(desk, BEFORE, 'An earlier one has just arrived');
      check('and no second payment was made', (await orders(water)) === 1);
    };

    const beforeTwo = async () => {
      const arjun = await api('arjun.nair');
      const leaseId = await leaseOf(arjun);
      const desk = await tenant('arjun.nair');
      const { tab } = desk;
      const bill = await charge(leaseId, 'New shower head', 90_000);
      const pay = /\/pay$/;
      const tryIt = async (title: string, see: string, reply: Parameters<Desk['instead']>[2]) => {
        desk.instead('POST', pay, reply);
        await desk.go(payPath(bill));
        await tab.click('Pay');
        await tab.see(see);
        await album.take(desk, BEFORE, title);
      };
      await tryIt(
        'Just started in another window',
        'in another window',
        refusal(
          409,
          'PAYMENT_IN_PROGRESS',
          `You've just started paying ₹900 on ${bill.number} in another window. Try again.`,
        ),
      );
      await tryIt(
        'Too many tries',
        'Try again in',
        refusal(429, 'RATE_LIMITED', "You've started many payments. Wait a little.", 540),
      );
      await tryIt(
        'Our server is busy',
        'Nothing was changed',
        refusal(
          503,
          'SERVER_BUSY',
          'The server is busy right now. Nothing was changed. Try again in a few seconds.',
          5,
        ),
      );
      await tryIt(
        "We can't tell",
        "We couldn't tell whether the payment was started.",
        'answer lost',
      );
      // It had been started. The same amount goes on with it.
      await tab.click('Pay');
      await desk.windowOpens();
      check('Pay again after no answer goes on with the same payment', (await orders(bill)) === 1);
      s.razorpay.lose(await tab.run<string>('standIn.options.order_id'));
      await tab.run('standIn.close()');
      await tab.see('No payment has reached us yet');
      await tab.click('Pay');
      await tab.see('whether your earlier payment of ₹900 went through');
      await album.take(desk, BEFORE, "Razorpay can't say what became of an earlier one");

      const down = await charge(leaseId, 'New tap', DOWN_PAISE);
      await desk.go(payPath(down));
      await tab.click('Pay');
      await tab.see("Razorpay didn't answer");
      await album.take(desk, BEFORE, "Razorpay doesn't answer");

      // The session ends while the script is in memory.
      must('every session of his ends', await arjun.post('/auth/logout-all'), 204);
      desk.instead('POST', pay, refusal(401, 'TOKEN_EXPIRED', 'expired'));
      await tab.click('Pay');
      await tab.see('Your session has ended');
      await tab.until('a page without the script', 'window.Razorpay === undefined');
      await tab.see('Your session has ended');
      await album.take(desk, BEFORE, 'The session ended');
      await tab.fill('Email', email('arjun.nair'));
      await tab.fill('Password', PASSWORD);
      await tab.click('Log in');
      await tab.see('at most');
      check('login leads back to the payment', (await desk.path()) === payPath(down));
    };

    // Kabir's last payment waits for the Owner.
    const needsCheck = async () => {
      const kabir = await api('kabir.das');
      const waiting = (await kabir.get('/me/payments?limit=100')).body.items.find(
        (payment: { status: string }) => payment.status === 'NEEDS_CHECK',
      );
      const desk = await tenant('kabir.das');
      const { tab } = desk;
      await desk.go(payPath(waiting.invoice));
      await tab.click('Pay');
      await tab.see('Before you pay');
      await album.take(desk, BEFORE, 'An earlier payment waits for the Owner');
      await tab.click('Pay anyway');
      await desk.windowOpens();
      await tab.run('standIn.close()');
    };

    // ── In and after the window ──
    const AFTER = '3. Paying, in and after the window';
    const after = async () => {
      const vikram = await api('vikram.singh');
      const leaseId = await leaseOf(vikram);
      const desk = await tenant('vikram.singh');
      const { tab } = desk;
      const next = async (what: string, amountPaise = 80_000) => {
        const bill = await charge(leaseId, what, amountPaise);
        await desk.go(payPath(bill));
        await tab.click('Pay');
        await desk.windowOpens();
        return bill;
      };

      await next('Paint');
      await album.take(desk, AFTER, "Razorpay's window over the page");
      await tab.run('standIn.close()');
      await tab.see('The payment window was closed. No payment has reached us yet.');
      await album.take(desk, AFTER, 'Closed without a result');
      await tab.click('Pay');
      await desk.windowOpens();
      await tab.run(`standIn.decline('Your card was declined by the bank.')`);
      await tab.run('standIn.close()');
      await tab.see(
        'Razorpay says: Your card was declined by the bank. No payment has reached us.',
      );
      await album.take(desk, AFTER, 'Closed after a declined try');
      await tab.click('Pay');
      await desk.windowOpens();
      await desk.paysInWindow();
      await tab.see('₹800 received.');
      await album.take(desk, AFTER, 'Paid and confirmed');

      // The bank approved it and Razorpay is still collecting it. Our server says so, and hears the
      // rest from Razorpay's message.
      await next('Curtain rail');
      const attempt = await desk.paysInWindow({ status: 'authorized' });
      await tab.see("We're confirming your payment. Don't pay again.");
      await album.take(desk, AFTER, 'Being confirmed');
      await tab.click('Payments');
      await tab.see("We're confirming your payment of ₹800");
      await album.take(desk, AFTER, 'Being confirmed, on another page');
      check('the script stays while a payment is confirmed', !(await desk.razorpayIsGone()));
      await s.captured(attempt);
      await tab.see('₹800 received. Receipt');
      await tab.until('a page without the script', 'window.Razorpay === undefined');
      await tab.see('₹800 received. Receipt');
      check('and is gone as soon as it is confirmed', await desk.razorpayIsGone());
      await album.take(desk, AFTER, 'Confirmed, on another page');

      await next('Door handle');
      desk.instead('POST', /\/verify$/, 'never sent', 1);
      await desk.paysInWindow();
      await tab.see("Razorpay says you've paid. We couldn't confirm it yet. Don't pay again.");
      await album.take(desk, AFTER, "Our server didn't answer");
      await tab.see('₹800 received.');
      check('it asked again by itself', true);

      await next('Mirror');
      await desk.paysInWindow({ signature: 'f'.repeat(64) });
      await tab.see("We couldn't confirm this payment. If you were charged");
      await album.take(desk, AFTER, 'The signature is refused');

      await next('Shelf');
      await desk.paysInWindow({ amount: 10_000 });
      await tab.see('Your payment reached Razorpay but needs a check by the Owner.');
      await album.take(desk, AFTER, 'Razorpay took something else');

      const lamp = await next('Hall lamp');
      const id = (await s.sql(`SELECT id FROM "Payment" WHERE "invoiceId" = $1`, [lamp.id]))[0]![
        'id'
      ];
      const pending = (await vikram.get(`/me/payments/${id as string}`)).body.payment;
      desk.instead('GET', /\/me\/payments\/[^/]+$/, {
        status: 200,
        body: { payment: { ...pending, status: 'FAILED', failureReason: 'The bank said no.' } },
      });
      await desk.paysInWindow({ status: 'authorized' });
      await tab.see("This payment wasn't completed: The bank said no.");
      await album.take(desk, AFTER, "It wasn't completed after all");

      // The header lets the window open, and then blocks something it needs.
      const bell = await charge(leaseId, 'Doorbell', 30_000);
      desk.policy = (csp) => csp.replace(/connect-src [^;]*/, "connect-src 'self'");
      await desk.go(payPath(bell));
      await tab.click('Pay');
      await desk.windowOpens();
      await tab.run(`fetch('https://lumberjack.razorpay.com/v1/track').catch(() => {})`);
      await tab.see("security settings blocked part of Razorpay's window, so we closed it.");
      await tab.until('the page loaded again', 'window.Razorpay === undefined');
      await tab.see('blocked part of');
      check('its window is gone', await desk.razorpayIsGone());
      await album.take(desk, AFTER, 'The security header blocks something in the open window', {
        mayComplain: true,
      });
      desk.policy = null;

      check(
        'nothing in the browser asked a stranger',
        tab.requests.every(({ url }) =>
          /^(about:|data:|blob:|http:\/\/localhost|https:\/\/([a-z]+\.)?razorpay\.com)/.test(url),
        ),
        [...new Set(tab.requests.map(({ url }) => new URL(url).origin))],
      );
    };

    // ── Roommates, the keyboard, and several people in one browser ──
    const PEOPLE = '4. The keyboard, and people sharing a browser';
    const people = async () => {
      const priya = await api('priya.sharma');
      const leaseId = await leaseOf(priya);
      const bill = await charge(leaseId, 'Repairing the balcony door', 150_000);
      const rohan = await tenant('rohan.mehta');
      await rohan.go(payPath(bill));
      await rohan.tab.fill('Amount', '1000');
      await rohan.tab.click('Pay');
      await rohan.windowOpens();

      // Priya, with the keyboard only, on a phone.
      const desk = await tenant('priya.sharma');
      const { tab } = desk;
      await tab.size(360, 740);
      await desk.go(`/my/invoices/${bill.id}`);
      await tab.see('Rohan Mehta is paying ₹1,000 now');
      await album.take(desk, PEOPLE, 'A roommate is paying a part');
      const focus = () =>
        tab.run<string>(
          `(document.activeElement.getAttribute('aria-label') ?? document.activeElement.id) || document.activeElement.textContent`,
        );
      const tabTo = async (name: string) => {
        for (let presses = 0; presses < 30; presses += 1) {
          await tab.press('Tab');
          if ((await focus()) === name) return;
        }
        throw new Error(`Tab never reached ${name}`);
      };
      await tabTo(`Pay ${bill.number}`);
      await tab.press('Enter');
      await tab.see('at most ₹500 now');
      check('the new page takes the focus', (await focus()).startsWith('Pay: '), await focus());
      await tabTo('amount');
      await tab.run('document.activeElement.select()');
      await tab.send('Input.insertText', { text: '1500' });
      await tab.press('Enter');
      await tab.see('₹1,000 is being paid by Rohan Mehta');
      check('a refused amount gets the focus back', (await focus()) === 'amount', await focus());
      const { nodes } = await tab.send('Accessibility.getFullAXTree');
      const field = nodes.find(
        (node: { role?: { value: string } }) => node.role?.value === 'textbox',
      );
      check(
        'a screen reader hears its name and why it was refused',
        field.name.value === 'Amount' && field.description.value.includes('being paid by Rohan'),
        { name: field.name, description: field.description },
      );
      await album.take(desk, BEFORE, 'More than is still free');
      await tab.size(360, 740);
      await tab.run('document.activeElement.select()');
      await tab.send('Input.insertText', { text: '500' });
      await tab.press('Tab');
      check('Tab goes on to the Pay button', (await focus()) === 'Pay', await focus());
      await tab.press('Enter');
      await desk.windowOpens();
      await tab.run('standIn.close()');
      await tab.see('The payment window was closed');
      const at = await focus();
      check('after the window the message has the focus', at.startsWith('The payment window'), at);
      await tabTo('Pay');
      await tab.press(' ');
      await desk.windowOpens();
      await desk.paysInWindow();
      await tab.see('₹500 received.');
      check('so has the result', (await focus()) === '₹500 received.', await focus());
      await album.take(desk, PEOPLE, 'Paid with the keyboard only');

      // Leaving the payment screen: a page load, and nothing of Razorpay's is left.
      check('the script is in this page', !(await desk.razorpayIsGone()));
      await tab.run('window.sameDocument = true');
      await tab.click('See the invoice');
      await tab.until('a new document', 'window.sameDocument === undefined');
      await tab.see("What it's for");
      check('after leaving the payment screen it is gone', await desk.razorpayIsGone());

      // Rohan starts again with less, in another window. The first one's amount is free again, and
      // then it's paid after all: more than was left for it.
      const again = await (
        await api('rohan.mehta')
      ).post(`/me/invoices/${bill.id}/pay`, {
        amountPaise: 40_000,
      });
      must('Rohan starts a smaller payment elsewhere', again, 201);
      await rohan.paysInWindow();
      await rohan.tab.see('was more than was still due and is kept as credit');
      await album.take(rohan, AFTER, 'More than was still due');

      // Priya logs out, Anita logs in: nothing of Priya's is there, on the screen or behind Back.
      const LEFT = ['Priya', 'balcony', 'Rohan', 'Sunrise Residency, 101', bill.number];
      const nothingOf = async (what: string, words: string[]) => {
        const page = await tab.run<string>('document.body.innerText + document.title');
        const left = words.filter((word) => page.includes(word));
        check(what, left.length === 0, left);
      };
      await tab.click('Log out');
      await tab.see('Log in to RentFlo');
      await nothingOf('after logging out nothing of hers is on the page', LEFT);
      tab.requests.length = 0;
      await desk.logIn(email('anita.deshmukh'), PASSWORD, 'Welcome, अनिता');
      await tab.see('Last payments');
      await nothingOf('the next tenant sees nothing of the first', LEFT);
      await tab.run('history.back()');
      await tab.run('history.back()').catch(() => undefined);
      await new Promise((done) => setTimeout(done, 1500));
      await nothingOf('nor with Back', LEFT);
      check(
        'Back shows no other home',
        !(await desk.path()).startsWith('/login'),
        await desk.path(),
      );

      // The other side's addresses.
      for (const path of ['/', '/tenants', '/leases/new', '/settings']) {
        await desk.go(path);
        await tab.see('Welcome, अनिता');
        check(`a tenant who opens ${path} lands at home`, (await desk.path()) === '/my');
      }
      const ownerDesk = await sitDown();
      await ownerDesk.go('/login?from=%2Fmy%2Finvoices');
      await ownerDesk.logIn(OWNER.email, PASSWORD, 'Needs attention');
      check('an Owner sent to a tenant address lands at home', (await ownerDesk.path()) === '/');
      await ownerDesk.go('/my/payments');
      await ownerDesk.tab.see('Needs attention');
      check('also when it is typed', (await ownerDesk.path()) === '/');
      await ownerDesk.go('/tenants');
      await ownerDesk.tab.see('Kabir Das');
      await ownerDesk.tab.click('Log out');
      await ownerDesk.tab.see('Log in to RentFlo');
      await ownerDesk.logIn(email('sneha.iyer'), PASSWORD, 'Welcome, Sneha Iyer');
      await ownerDesk.tab.see('Last payments');
      const text = await ownerDesk.tab.run<string>('document.body.innerText');
      const seen = ['Kabir', 'Needs attention', 'Buildings', 'Demo Homes'];
      check(
        "a tenant after the Owner sees nothing of the Owner's",
        !seen.some((word) => text.includes(word)),
        text.slice(0, 400),
      );
      await album.take(ownerDesk, PEOPLE, 'A tenant logs in after the Owner, in one browser');

      // Leaving the payment screen just when the access token has run out. The page load must not cut
      // the refresh off, or the browser keeps a used cookie.
      rohan.instead('GET', /\/me\/payments$/, refusal(401, 'TOKEN_EXPIRED', 'expired'));
      await rohan.tab.run('window.sameDocument = true');
      await rohan.tab.click('Payments');
      await rohan.tab.until('a new document', 'window.sameDocument === undefined');
      await rohan.tab.see('Download receipt');
      check(
        'leaving with an old token: still logged in, script gone',
        await rohan.razorpayIsGone(),
      );

      // Two tabs of one browser: Priya logs in in the second one, and the first finds out at its
      // next refresh.
      const second = await Desk.open(s, await chrome.person(rohan.tab), appUrl);
      await second.go('/my');
      await second.tab.see('Welcome, Rohan Mehta');
      await second.tab.click('Log out');
      await second.logIn(email('priya.sharma'), PASSWORD, 'Welcome, Priya Sharma');
      rohan.instead('GET', /\/me\/invoices$/, refusal(401, 'TOKEN_EXPIRED', 'expired'));
      await rohan.tab.click('Invoices');
      await rohan.tab.see("You're now logged in as Priya Sharma, from another tab.");
      await rohan.tab.see('Welcome, Priya Sharma');
      check("the first tab is at the new person's home", (await rohan.path()) === '/my');
      await album.take(rohan, PEOPLE, 'Somebody else logged in in another tab');

      check(
        'no page complained',
        tab.problems.every((line) => line.includes('Failed to load')),
        [...tab.problems],
      );
    };

    // ── The pages behind our emails ──
    const links = async () => {
      const EMAILS = '5. The pages behind our emails';
      const desk = await sitDown();
      const { tab } = desk;
      await desk.go('/login');
      await tab.see('Log in to RentFlo');
      await album.take(desk, EMAILS, 'Log in');
      await tab.click('Forgot your password?');
      await tab.fill('Email', email('meera.pillai'));
      await tab.see("We'll email you a link");
      await album.take(desk, EMAILS, 'Forgot your password?');
      await tab.fill('Email', email('vikram.singh'));
      await tab.click('Send me a link');
      await tab.see('Check your email');
      await album.take(desk, EMAILS, 'The link is on its way');
      const reset = linkToken(await s.waitForEmail(email('vikram.singh'), /Choose a new/));

      const opened = async (path: string, token: string, see: string) => {
        tab.requests.length = 0;
        await desk.go(`${path}#token=${token}`);
        await tab.see(see);
        const address = await tab.run<string>('location.href + JSON.stringify(history.state)');
        check(`${path}: the token leaves the address bar at once`, !address.includes(token));
      };
      const kept = (path: string, token: string) => {
        // Chrome puts the part after # beside the address of the page itself; it isn't sent.
        const said = tab.requests.filter(
          ({ url, referer, body }) =>
            url.split('#')[0]!.includes(token) ||
            (referer ?? '').includes(token) ||
            (body.includes(token) && !url.startsWith(`${appUrl}/api/v1/auth/`)),
        );
        check(
          `${path}: the token is in no address, no referer and at no other site`,
          !said.length,
          said,
        );
        const strangers = tab.requests.filter(
          ({ url }) => !url.startsWith(appUrl) && !url.startsWith('about:'),
        );
        check(`${path}: the page asks nobody else for anything`, !strangers.length, strangers);
        const { server, worker } = s.logs();
        check(`${path}: the token is in no log`, !(server + worker).includes(token));
      };

      await opened('/reset-password', reset, 'Choose a new password');
      await album.take(desk, EMAILS, 'Choose a new password');
      await tab.fill('New password', 'a quite new password');
      await tab.fill('The same password again', 'another one, by mistake');
      await tab.click('Change password');
      await tab.see("The two passwords don't match.");
      await album.take(desk, EMAILS, "The two passwords don't match");
      await tab.fill('The same password again', 'a quite new password');
      await tab.click('Change password');
      await tab.see("You've been logged out everywhere");
      await album.take(desk, EMAILS, 'The new password is saved');
      kept('/reset-password', reset);

      await opened('/reset-password', reset, 'Choose a new password');
      await tab.fill('New password', 'a third password, late');
      await tab.fill('The same password again', 'a third password, late');
      await tab.click('Change password');
      await tab.see('link');
      await tab.until('a refusal', `!!document.querySelector('[role=alert]')`);
      await album.take(desk, EMAILS, 'A link that was used already');
      await desk.go('/reset-password');
      await tab.see('Open it again from the email');
      await album.take(desk, EMAILS, 'A link without its token');

      const vikram = (await owner.get('/tenants?search=vikram')).body.items[0].id as string;
      const newAddress = email('vikram.s');
      const changed = await owner.post(`/tenants/${vikram}/email`, { email: newAddress });
      check('the Owner changes his address', changed.status < 300, changed.body);
      const confirm = linkToken(await s.waitForEmail(newAddress, /Confirm your email/));
      await opened('/confirm-email', confirm, 'Confirm your new email address');
      await album.take(desk, EMAILS, 'Confirm a new address');
      await tab.fill('Your current password', 'a quite new password');
      await tab.click('Confirm the address');
      await tab.see('Your new email address is confirmed');
      await album.take(desk, EMAILS, 'The new address is confirmed');
      kept('/confirm-email', confirm);

      const guest = await owner.post('/tenants', { name: 'Leela Nair', email: email('leela') });
      must('invites somebody', guest, 201);
      const invite = linkToken(await s.waitForEmail(email('leela'), /invited to RentFlo/));
      await opened('/accept-invite', invite, 'Choose your password');
      await album.take(desk, EMAILS, 'Accept an invite');
      await tab.fill('New password', 'the password of Leela');
      await tab.fill('The same password again', 'the password of Leela');
      await tab.press('Enter');
      await tab.see('Welcome, Leela Nair');
      kept('/accept-invite', invite);
      await tab.see('You have no lease right now.');
      await album.take(desk, EMAILS, 'And in: a tenant without a lease yet');
    };

    // ── The Owner's side ──
    const FORMS = '6. A charge and a credit note whose answer got lost';
    const owners = async () => {
      const desk = await sitDown();
      const { tab } = desk;
      await desk.go('/login');
      await desk.logIn(OWNER.email, PASSWORD, 'Needs attention');
      const leases = (await owner.get('/leases?status=ACTIVE&limit=100')).body.items;
      const lease = leases.find((one: { flat: { number: string } }) => one.flat.number === '102');

      const count = async () =>
        Number(
          (
            await s.sql(`SELECT count(*)::int AS n FROM "InvoiceLine" WHERE description = 'Hedge'`)
          )[0]!['n'],
        );
      await desk.go(`/leases/${lease.id}/charge`);
      await tab.fill('What it is for', 'Hedge');
      await tab.fill('Amount', '350');
      desk.instead('POST', /\/invoices$/, 'answer lost');
      await tab.click('Raise the charge');
      await tab.see("We couldn't tell if that was saved.");
      const locked = await tab.run<boolean>(
        `[...document.querySelectorAll('main input, main select')].every((el) => el.matches(':disabled'))`,
      );
      check('after an unknown answer the details are locked', locked);
      await album.take(desk, FORMS, 'A charge: we could not tell');
      check('it had been saved once', (await count()) === 1);
      await tab.click('Send it again');
      await tab.until(
        'the invoice',
        `/^\\/(invoices|leases)\\//.test(location.pathname) && !location.pathname.endsWith('/charge')`,
      );
      check('sent again: still one charge', (await count()) === 1);
      await tab.see('350');
      await album.take(desk, FORMS, 'A charge: sent again, one invoice');

      const bill = await charge(lease.id, 'Letterbox', 60_000);
      const notes = async () =>
        (await owner.get(`/invoices/${bill.id}`)).body.invoice.creditNotes.length as number;
      await desk.go(`/invoices/${bill.id}/credit-note`);
      await tab.fill('Amount to take off', '100');
      await tab.fill('Reason', 'It was scratched');
      desk.instead('POST', /\/credit-notes$/, 'never sent');
      await tab.click('Issue credit note');
      await tab.see("We couldn't tell if that was saved.");
      await album.take(desk, FORMS, 'A credit note: we could not tell');
      await tab.click("It isn't there: let me change it");
      await tab.fill('Amount to take off', '150');
      desk.instead('POST', /\/credit-notes$/, 'answer lost');
      await tab.press('Enter');
      await tab.see('Send it again');
      check('saved once', (await notes()) === 1, await notes());
      await tab.click('Send it again');
      await tab.until('the invoice', `location.pathname === '/invoices/${bill.id}'`);
      check('sent again: still one credit note', (await notes()) === 1);
      await tab.see('₹150');
      await album.take(desk, FORMS, 'A credit note: sent again, one reduction');

      // Every other screen of the Owner's, now that a security header comes with it.
      const first = async (path: string, key = 'items') => (await owner.get(path)).body[key][0].id;
      const [building, flat, person, invoice, deposit] = await Promise.all([
        first('/buildings'),
        first('/flats'),
        first('/tenants'),
        first('/invoices'),
        first('/deposits'),
      ]);
      const TOUR = "7. The Owner's screens, with the new security header";
      for (const path of [
        '/',
        '/buildings',
        `/buildings/${building}`,
        `/buildings/${building}/edit`,
        '/flats',
        `/flats/${flat}`,
        '/tenants',
        `/tenants/${person}`,
        '/leases',
        `/leases/${lease.id}`,
        `/leases/${lease.id}/end`,
        `/leases/${lease.id}/notice`,
        `/leases/${lease.id}/credit`,
        '/invoices',
        `/invoices/${invoice}`,
        '/payments',
        '/deposits',
        `/deposits/${deposit}`,
        '/refunds',
        '/settings',
      ]) {
        await desk.go(path);
        await tab.until(
          `${path} to be there`,
          `!!document.querySelector('h1') && !/Loading…|Checking/.test(document.body.innerText)`,
        );
        await album.take(desk, TOUR, path.replace(/[0-9a-f-]{36}/, ':id'), { sizes: [DESKTOP] });
      }
    };

    // Side by side: each has its own people and invoices.
    const parts = { portal, before, beforeTwo, needsCheck, after, people, owners };
    const run = async (all: Record<string, () => Promise<void>>) => {
      const ends = await Promise.allSettled(Object.values(all).map((part) => part()));
      ends.forEach((end, index) => {
        const name = Object.keys(all)[index];
        const why = end.status === 'rejected' ? String(end.reason?.stack ?? end.reason) : undefined;
        check(`"${name}" reached its end`, end.status === 'fulfilled', why);
      });
    };
    await run(parts);
    await run({ links }); // afterwards: it changes somebody's password
    await writeFile(join(PICTURES, 'index.html'), album.html());
    console.log(`\n${album.pictures.length} screens: open ${join(PICTURES, 'index.html')}`);
  },
  { demo: true, appUrl },
);
