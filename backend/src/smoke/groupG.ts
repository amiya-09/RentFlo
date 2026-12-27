import { randomUUID } from 'node:crypto';
import { addDays, linkToken, OWNER, smoke, type Person } from './harness.js';

// Group G over HTTP: photos and documents through a fake Cloudinary, the frozen agreement and
// names in Hindi. Priya and Meera are next-door neighbours.

const PASSWORD = 'a smoke test password';
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a leaking tap')]);
const PDF = Buffer.from('%PDF-1.7 a scan of something');

await smoke('G', async (s) => {
  const { check, must, person, waitForEmail } = s;
  const owner = person();
  must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);
  const settings = { timezone: s.timezone, businessName: 'श्री Ganesh Rentals' };
  must('names the business in Hindi and English', await owner.patch('/settings', settings), 200);
  const address = { addressLine1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
  const building = must(
    'adds a building',
    await owner.post('/buildings', { name: 'सूर्योदय Apartments', ...address }),
    201,
  ).building.id as string;
  const floorId = must(
    'adds a floor',
    await owner.post(`/buildings/${building}/floors`, { number: 1 }),
    201,
  ).floor.id as string;

  async function draftFor(number: string, name: string, email: string) {
    const flat = await owner.post(`/floors/${floorId}/flats`, { number });
    const flatId = must(`adds flat ${number}`, flat, 201).flat.id as string;
    const { tenant } = must(`invites ${name}`, await owner.post('/tenants', { name, email }), 201);
    const token = linkToken(await waitForEmail(email, /invited to RentFlo/));
    const user = person();
    const accepted = await user.logIn('/auth/invite/accept', { token, password: PASSWORD });
    must('who accepts', accepted, 200);
    const drafted = await owner.post('/leases', {
      flatId,
      primaryTenantId: tenant.id,
      startDate: s.today,
      endDate: addDays(s.today, 330),
      monthlyRentPaise: 1_500_000,
      depositPaise: 3_000_000,
      terms: 'पालतू जानवर नहीं। No loud music after 22:00.',
    });
    const leaseId = must('drafts their lease', drafted, 201).lease.id as string;
    return { user, tenantId: tenant.id as string, flatId, leaseId };
  }
  const priya = await draftFor('101', 'प्रिया शर्मा', 'priya@example.com');
  const meera = await draftFor('102', 'Meera Nair', 'meera@example.com');

  // ── The agreement ──
  const agreementOf = (who: Person, path: string) => who.get(`${path}/${priya.leaseId}/agreement`);
  const isPdf = (body: unknown) =>
    Buffer.isBuffer(body) && body.toString('latin1', 0, 5) === '%PDF-';
  const frozen = async () => {
    const sql = 'SELECT content, "atActivation" FROM "LeaseAgreement" WHERE "leaseId" = $1';
    return (await s.sql(sql, [priya.leaseId]))[0] ?? null;
  };
  const draft = await agreementOf(owner, '/leases');
  check('a draft has an agreement to read', draft.status === 200 && isPdf(draft.body));
  check('that is not stored', (await frozen()) === null);
  const hers = await agreementOf(priya.user, '/me/leases');
  check('and that Priya cannot see yet', hers.status === 404, hers.body);
  for (const { leaseId } of [priya, meera]) {
    must('activates a lease', await owner.post(`/leases/${leaseId}/activate`), 200);
  }
  const text = JSON.stringify(await frozen());
  check(
    'activation freezes it, with her name in Hindi',
    ['प्रिया शर्मा', 'सूर्योदय', 'श्री Ganesh', 'when the lease was activated', 'पालतू'].every(
      (word) => text.includes(word),
    ),
    text,
  );
  must('her name is changed', await owner.patch(`/tenants/${priya.tenantId}`, { name: 'P' }), 200);
  must('so is the flat', await owner.patch(`/flats/${priya.flatId}`, { number: '999' }), 200);
  must('and the due day', await owner.patch('/settings', { invoiceDueDay: 20 }), 200);
  const signed = must('Priya downloads it', await agreementOf(priya.user, '/me/leases'), 200);
  check('as a PDF with Hindi letters', signed.toString('latin1').includes('NotoSansDevanagari'));
  check('its text is as agreed', JSON.stringify(await frozen()) === text);
  const nosy = await agreementOf(meera.user, '/me/leases');
  check('Meera is refused it', nosy.status === 404, nosy.body);
  // As a lease from before this feature: active, with nothing frozen.
  await s.sql('DELETE FROM "LeaseAgreement" WHERE "leaseId" = $1', [priya.leaseId]);
  must('an older lease has one too', await agreementOf(owner, '/leases'), 200);
  const late = await frozen();
  check(
    'that says it is not the text from activation',
    late?.['atActivation'] === false && JSON.stringify(late).includes('It is not the text from'),
    late,
  );

  // ── Files, as a browser sends and opens them ──
  type Upload = { url: string; fields: Record<string, string>; publicId: string };
  async function send({ url, fields }: Upload, bytes: Buffer<ArrayBuffer>) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append('file', new Blob([bytes]));
    return (await fetch(s.outside(url), { method: 'POST', body: form })).status;
  }
  async function open(url: string): Promise<Buffer | number> {
    const res = await fetch(s.outside(url));
    return res.ok ? Buffer.from(await res.arrayBuffer()) : res.status;
  }

  // ── A photo ──
  const raised = await priya.user.post('/me/maintenance', {
    requestId: randomUUID(),
    leaseId: priya.leaseId,
    title: 'Leaking tap',
    description: 'It drips.',
    category: 'PLUMBING',
  });
  const requestId = must('Priya raises a request', raised, 201).request.id as string;
  const sign = (who: Person) =>
    who.post('/me/documents/upload-signature', { maintenanceRequestId: requestId });
  const attach = (who: Person, publicId: string) =>
    who.post(`/me/maintenance/${requestId}/attachments`, { publicId, originalFilename: 'tap.jpg' });
  const upload = must('asks to add a photo', await sign(priya.user), 200).upload as Upload;
  const early = await attach(priya.user, upload.publicId);
  check('not before it arrives', early.body.error?.code === 'UPLOAD_REFUSED', early.body);
  check('Cloudinary refuses a PDF there', (await send(upload, PDF)) === 400);
  const moved = { ...upload, fields: { ...upload.fields, public_id: 'somewhere/else' } };
  check('and another name', (await send(moved, JPG)) === 401);
  check('and takes the photo', (await send(upload, JPG)) === 200);
  const added = must('it is saved', await attach(priya.user, upload.publicId), 201);
  const photo = added.request.attachments[0];
  check('and opens', JPG.equals((await open(photo.link.url)) as Buffer));
  const tampered = photo.link.url.replace(/expires_at=\d+/, 'expires_at=9999999999');
  check('a link cannot be made to last', (await open(tampered)) === 401);
  const twice = await attach(priya.user, upload.publicId);
  check('it is saved once', twice.body.error?.code === 'ALREADY_REGISTERED', twice.body);
  const seen = await owner.get(`/maintenance/${requestId}`);
  check('the Owner sees it', seen.body.request.attachments[0].id === photo.id, seen.body);
  const refused = [
    await meera.user.get(`/me/maintenance/${requestId}`),
    await meera.user.get(`/me/documents/${photo.id}/url`),
    await sign(meera.user),
    await attach(meera.user, upload.publicId),
  ].map(({ status }) => status);
  check(
    'Meera is refused it: listing, opening, adding',
    refused.every((status) => status === 404),
    refused,
  );

  // ── A document ──
  const place = { tenantId: priya.tenantId, category: 'ID_PROOF' };
  const signature = await owner.post('/documents/upload-signature', place);
  const scan = must('the Owner uploads an ID proof', signature, 200).upload as Upload;
  check('a PDF this time', (await send(scan, PDF)) === 200);
  const saved = await owner.post('/documents', {
    ...place,
    publicId: scan.publicId,
    originalFilename: 'आधार.jpg',
  });
  const { document } = must('and saves it', saved, 201);
  check('as what it is', document.mimeType === 'application/pdf', document);
  const link = () => priya.user.get(`/me/documents/${document.id}/url`);
  check('Priya cannot open it yet', (await link()).status === 404);
  const show = (visibleToTenant: boolean) =>
    owner.patch(`/documents/${document.id}`, { visibleToTenant });
  must('it is shown to her', await show(true), 200);
  const list = await priya.user.get('/me/documents');
  check('it is on her list', list.body.items?.[0]?.id === document.id, list.body);
  check('she opens it', PDF.equals((await open((await link()).body.url)) as Buffer));
  const other = await meera.user.get(`/me/documents/${document.id}/url`);
  check('Meera cannot', other.status === 404, other.body);
  must('it is hidden again', await show(false), 200);
  check('and Priya loses it', (await link()).status === 404);
  must('shown', await show(true), 200);
  must('and archived', await owner.post(`/documents/${document.id}/archive`), 200);
  check('she loses it that way too', (await link()).status === 404);
  const kept = await owner.get(`/documents/${document.id}/url`);
  check('the Owner still has it', PDF.equals((await open(kept.body.url)) as Buffer));
  const tenantAsOwner = await priya.user.get('/documents');
  check("a tenant can't open the Owner's list", tenantAsOwner.status === 403);

  // ── A receipt in Hindi ──
  const { items } = (await owner.get(`/invoices?leaseId=${priya.leaseId}`)).body;
  must(
    'her name is in Hindi again',
    await owner.patch(`/tenants/${priya.tenantId}`, { name: 'प्रिया Sharma' }),
    200,
  );
  const paid = await owner.post(`/invoices/${items[0].id}/payments`, {
    method: 'CASH',
    amountPaise: 100_000,
    paidOn: s.today,
    payerTenantId: priya.tenantId,
    requestId: randomUUID(),
  });
  const paymentId = must('she pays something', paid, 201).payment.id as string;
  const receipt = must(
    'her receipt',
    await priya.user.get(`/me/payments/${paymentId}/receipt`),
    200,
  );
  check('has Hindi letters', receipt.toString('latin1').includes('NotoSansDevanagari'));
  check(
    'Meera is refused it',
    (await meera.user.get(`/me/payments/${paymentId}/receipt`)).status === 404,
  );
});
