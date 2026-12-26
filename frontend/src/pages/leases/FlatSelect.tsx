import type { FlatListItem } from '@/api/property';
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from '@/components/ui/native-select';

// Every live flat, grouped by building. An occupied one can be chosen: a draft for the next
// tenants is normal, and the server then says it can only be activated once the flat is free.
export function FlatSelect({
  id,
  flats,
  value,
  onChange,
  invalid,
}: {
  id: string;
  flats: FlatListItem[];
  value: string;
  onChange: (flatId: string) => void;
  invalid: boolean;
}) {
  const buildings = new Map(flats.map(({ building }) => [building.id, building.name]));
  return (
    <NativeSelect
      id={id}
      value={value}
      aria-invalid={invalid}
      onChange={(e) => onChange(e.target.value)}
    >
      <NativeSelectOption value="">Choose a flat</NativeSelectOption>
      {[...buildings].map(([buildingId, name]) => (
        <NativeSelectOptGroup key={buildingId} label={name}>
          {flats
            .filter((flat) => flat.building.id === buildingId)
            .map((flat) => (
              <NativeSelectOption key={flat.id} value={flat.id}>
                {flat.number}
                {flat.occupied ? ' (occupied)' : ''}
              </NativeSelectOption>
            ))}
        </NativeSelectOptGroup>
      ))}
    </NativeSelect>
  );
}
