import { screen } from '@testing-library/react';
import { expect } from 'vitest';

// Lookups several screen tests share.

// The <Field> around a labelled input, so a test can check a message is under that input.
export function fieldOf(label: string): HTMLElement {
  const field = screen.getByLabelText(label).closest<HTMLElement>('[data-slot="field"]');
  if (field === null) {
    throw new Error(`No field around ${label}`);
  }
  return field;
}

// A "done" notice (DoneNotice), announced politely. Found by its text: LocationProbe's
// <output> has the status role too.
export function expectNotice(text: string) {
  expect(screen.getByText(text).closest('[role="status"]')).not.toBeNull();
}
