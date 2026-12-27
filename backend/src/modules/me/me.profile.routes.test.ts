import request from 'supertest';
import { expect, it } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { me, portalWorld, privateValues, tokenOf } from '../../test/portalHelpers.js';

// GET and PATCH /me/profile: a tenant's own details, and nobody else's.

const patchMe = (token: string, body: object) =>
  request(app).patch('/api/v1/me/profile').set('Authorization', `Bearer ${token}`).send(body);

it("shows the tenant's own details, without the Owner's notes or anybody else", async () => {
  const world = await portalWorld();
  await prisma.tenant.update({ where: { id: world.priya }, data: { notes: 'Pays late' } });
  const others = await privateValues([world.arjun, world.asha, world.meera]);
  const res = await me(await tokenOf(world.priya), '/profile');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    profile: {
      name: 'Priya Sharma',
      email: 'priya@example.com',
      phone: null,
      emergencyContactName: null,
      emergencyContactPhone: null,
    },
  });
  for (const value of others) expect(JSON.stringify(res.body)).not.toContain(value);
});

it('changes the phone and emergency contact of that tenant only', async () => {
  const world = await portalWorld();
  const others = {
    where: { tenant: { id: { not: world.priya } } },
    orderBy: { id: 'asc' },
  } as const;
  const before = await prisma.user.findMany({ ...others, include: { tenant: true } });
  const token = await tokenOf(world.priya);
  const res = await patchMe(token, {
    phone: '98765 43210',
    emergencyContactName: ' Ravi ',
    emergencyContactPhone: '9876543211',
  });
  expect(res.status).toBe(200);
  expect(res.body.profile).toMatchObject({
    name: 'Priya Sharma',
    phone: '+919876543210',
    emergencyContactName: 'Ravi',
    emergencyContactPhone: '+919876543211',
  });
  const cleared = await patchMe(token, { emergencyContactName: null });
  expect(cleared.body.profile).toMatchObject({
    phone: '+919876543210',
    emergencyContactName: null,
    emergencyContactPhone: '+919876543211',
  });
  expect(await prisma.user.findMany({ ...others, include: { tenant: true } })).toEqual(before);
});

it('refuses name, email, notes, somebody else’s id and an empty body', async () => {
  const world = await portalWorld();
  const token = await tokenOf(world.priya);
  const bodies = [
    { name: 'New Name' },
    { email: 'new@example.com' },
    { notes: 'x' },
    { tenantId: world.arjun, phone: '9876543210' },
    { phone: '123' },
    {},
  ];
  for (const body of bodies) expect((await patchMe(token, body)).status).toBe(400);
  expect((await patchMe(world.owner, { phone: '9876543210' })).status).toBe(403);
  expect((await request(app).get('/api/v1/me/profile')).status).toBe(401);
});
