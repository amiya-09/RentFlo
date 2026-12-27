import { prisma } from '../lib/prisma.js';
import type { Story, TenantAccount } from './story.js';

// Everybody and every place in the demo is made up. The addresses end in @example.com, a domain
// set aside for examples, so an email to one can never reach a person.

export const OWNER = { name: 'Meenakshi Rao', email: 'owner@example.com' };
export const BUSINESS = {
  businessName: 'Demo Homes',
  businessAddress: '1 Example Road, Pune, Maharashtra 411001',
};

export const PEOPLE = {
  priya: { name: 'Priya Sharma', email: 'priya.sharma@example.com', occupation: 'Architect' },
  rohan: { name: 'Rohan Mehta', email: 'rohan.mehta@example.com', occupation: 'Chef' },
  arjun: { name: 'Arjun Nair', email: 'arjun.nair@example.com', occupation: 'Teacher' },
  anita: { name: 'अनिता देशमुख', email: 'anita.deshmukh@example.com', occupation: 'Nurse' },
  vikram: { name: 'Vikram Singh', email: 'vikram.singh@example.com', occupation: 'Pilot' },
  fatima: { name: 'Fatima Khan', email: 'fatima.khan@example.com', occupation: 'Student' },
  sunil: { name: 'Sunil Joshi', email: 'sunil.joshi@example.com', occupation: 'Tailor' },
  kavita: { name: 'Kavita Joshi', email: 'kavita.joshi@example.com', occupation: 'Baker' },
  kabir: { name: 'Kabir Das', email: 'kabir.das@example.com', occupation: 'Musician' },
  sneha: { name: 'Sneha Iyer', email: 'sneha.iyer@example.com', occupation: 'Engineer' },
  imran: { name: 'Imran Sheikh', email: 'imran.sheikh@example.com', occupation: 'Driver' },
  meera: { name: 'Meera Pillai', email: 'meera.pillai@example.com', occupation: 'Writer' },
} as const;

export type PersonKey = keyof typeof PEOPLE;
export type People = Record<PersonKey, TenantAccount>;

export const FLATS = {
  'G-01': { bedrooms: 1, areaSqft: 480, rent: 10_000 },
  '101': { bedrooms: 2, areaSqft: 850, rent: 18_000 },
  '102': { bedrooms: 2, areaSqft: 820, rent: 15_000 },
  '201': { bedrooms: 3, areaSqft: 1100, rent: 22_000 },
  '202': { bedrooms: 3, areaSqft: 1080, rent: 20_000 },
  'A-101': { bedrooms: 1, areaSqft: 520, rent: 14_000 },
  'A-102': { bedrooms: 2, areaSqft: 760, rent: 15_000 },
  'A-201': { bedrooms: 1, areaSqft: 500, rent: 12_000 },
  'A-202': { bedrooms: 1, areaSqft: 300, rent: 6_000 }, // archived: a store room now
} as const;

export type FlatNumber = keyof typeof FLATS;

export interface Places {
  sunrise: string;
  lakeview: string;
  flats: Record<FlatNumber, string>;
}

const PLACE = { city: 'Pune', state: 'Maharashtra' };

export async function addPlaces(s: Story): Promise<Places> {
  const building = async (name: string, addressLine1: string, pincode: string) =>
    (
      await s.post<{ building: { id: string } }>(s.owner, '/buildings', {
        ...PLACE,
        name,
        addressLine1,
        pincode,
      })
    ).building.id;
  const flats: Partial<Record<FlatNumber, string>> = {};
  const floor = async (buildingId: string, number: number, on: FlatNumber[], label?: string) => {
    const added = await s.post<{ floor: { id: string } }>(
      s.owner,
      `/buildings/${buildingId}/floors`,
      { number, label },
    );
    for (const flatNumber of on) {
      const { rent, ...size } = FLATS[flatNumber];
      const { flat } = await s.post<{ flat: { id: string } }>(
        s.owner,
        `/floors/${added.floor.id}/flats`,
        {
          ...size,
          number: flatNumber,
          defaultRentPaise: rent * 100,
          defaultDepositPaise: rent * 200,
        },
      );
      flats[flatNumber] = flat.id;
    }
  };

  const sunrise = await building('Sunrise Residency', '12 Example Road', '411001');
  await floor(sunrise, 0, ['G-01'], 'Ground');
  await floor(sunrise, 1, ['101', '102']);
  await floor(sunrise, 2, ['201', '202']);
  const lakeview = await building('Lakeview Apartments', '34 Sample Lane', '411045');
  await floor(lakeview, 1, ['A-101', 'A-102']);
  await floor(lakeview, 2, ['A-201', 'A-202']);
  await s.post(s.owner, `/flats/${flats['A-202']}/archive`);

  const sold = await building('Old Mill House', '56 Placeholder Street', '411030');
  await floor(sold, 1, []);
  await s.post(s.owner, `/buildings/${sold}/archive`);

  return { sunrise, lakeview, flats: flats as Places['flats'] };
}

// Invited as usual. The password is then set here, because the demo has no inbox to open the
// invite from; `null` leaves somebody who hasn't accepted yet.
export async function addPerson(
  s: Story,
  key: PersonKey,
  passwordHash: string | null,
): Promise<TenantAccount> {
  const { name, email, occupation } = PEOPLE[key];
  const { tenant } = await s.post<{ tenant: { id: string } }>(s.owner, '/tenants', { name, email });
  await s.patch(s.owner, `/tenants/${tenant.id}`, { occupation });
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
  if (passwordHash !== null) {
    await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    await prisma.authToken.updateMany({ where: { userId }, data: { usedAt: new Date() } });
  }
  return { userId, role: 'TENANT', tenantId: tenant.id };
}
