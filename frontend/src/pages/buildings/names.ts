import type { Building, Floor } from '@/api/property';

// How buildings and floors are named on screen, in one place so every page and message
// agrees.

// "Sunrise Road, Near the park, Pune, Maharashtra 411001"
export function addressOf(building: Building): string {
  // TypeScript works out that the filter leaves only strings (an inferred type predicate).
  const lines = [building.addressLine1, building.addressLine2].filter((line) => line !== null);
  return `${lines.join(', ')}, ${building.city}, ${building.state} ${building.pincode}`;
}

// "Floor 2", "Floor 0 (Ground)", "Floor -1 (Basement)": the number always, because that's
// what the API and its messages use ("Floor 2 already exists").
export function floorName(floor: Pick<Floor, 'number' | 'label'>): string {
  return floor.label === null ? `Floor ${floor.number}` : `Floor ${floor.number} (${floor.label})`;
}
