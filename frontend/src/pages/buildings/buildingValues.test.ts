import { describe, expect, it } from 'vitest';
import { aBuilding, aFloor } from '@/test/fixtures';
import { buildingChangesOf, buildingSchema, EMPTY_BUILDING, newBuildingOf } from './buildingValues';
import { addressOf, floorName } from './names';

const FILLED = {
  name: 'Sunrise Apartments',
  addressLine1: '12 MG Road',
  addressLine2: '',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
};

describe('buildingSchema', () => {
  it.each([
    ['411 001', '411001'],
    [' 560001 ', '560001'],
  ])('PIN %j → %j', (typed, sent) => {
    expect(buildingSchema.parse({ ...FILLED, pincode: typed }).pincode).toBe(sent);
  });

  it.each(['011001', '41100', '4110011', '41100A'])('refuses the PIN %j', (pincode) => {
    expect(buildingSchema.safeParse({ ...FILLED, pincode }).success).toBe(false);
  });

  it('allows a blank second line but not 201 characters', () => {
    expect(buildingSchema.safeParse(FILLED).success).toBe(true);
    expect(buildingSchema.safeParse({ ...FILLED, addressLine2: 'x'.repeat(201) }).success).toBe(
      false,
    );
  });

  it('a blank form has a message for each required field and none for line 2', () => {
    const result = buildingSchema.safeParse(EMPTY_BUILDING);
    const paths = result.error?.issues.map((issue) => issue.path[0]);
    expect(paths).toEqual(['name', 'addressLine1', 'city', 'state', 'pincode']);
  });
});

describe('what is sent', () => {
  it('a new building leaves out a blank second line and keeps a filled one', () => {
    expect(newBuildingOf(FILLED)).not.toHaveProperty('addressLine2');
    expect(newBuildingOf({ ...FILLED, addressLine2: 'Near the park' }).addressLine2).toBe(
      'Near the park',
    );
  });

  it('changes hold only the changed fields; a cleared second line is null', () => {
    expect(buildingChangesOf(FILLED, ['city'])).toEqual({ city: 'Pune' });
    expect(buildingChangesOf(FILLED, ['addressLine2', 'name'])).toEqual({
      addressLine2: null,
      name: 'Sunrise Apartments',
    });
    expect(buildingChangesOf({ ...FILLED, addressLine2: 'Gate 2' }, ['addressLine2'])).toEqual({
      addressLine2: 'Gate 2',
    });
    expect(buildingChangesOf(FILLED, [])).toEqual({});
  });
});

describe('names', () => {
  it('addressOf joins the lines it has', () => {
    expect(addressOf(aBuilding())).toBe('12 MG Road, Pune, Maharashtra 411001');
    expect(addressOf(aBuilding({ addressLine2: 'Near the park' }))).toBe(
      '12 MG Road, Near the park, Pune, Maharashtra 411001',
    );
  });

  it('floorName always has the number', () => {
    expect(floorName(aFloor({ number: 2 }))).toBe('Floor 2');
    expect(floorName(aFloor({ number: -1, label: 'Basement' }))).toBe('Floor -1 (Basement)');
  });
});
