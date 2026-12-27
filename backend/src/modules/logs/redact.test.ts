import { describe, expect, it } from 'vitest';
import { redact, redactText } from './redact.js';

const TOKEN = 'q3Vn0Xw_8sK-bT2pL5rYh7Jc4Mf9Zd1Ga6Ue0Ri2OxNv'.slice(0, 43);

describe('redactText', () => {
  it('hides web addresses and long codes, and nothing people write', () => {
    expect(TOKEN).toHaveLength(43);
    expect(redactText(`See http://localhost:5173/reset-password#token=${TOKEN} now`)).toBe(
      'See [hidden] now',
    );
    expect(redactText(`Refused ${TOKEN}.`)).toBe('Refused [hidden].');
    for (const text of [
      'Moved to 12, MG Road; paid ₹15,000 on INV-2026-000123',
      '018f3c1e-7a4b-7c3d-9e2f-1a2b3c4d5e6f', // one of our ids
      'pay_MT48CvBhIC98MQ',
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });
});

describe('redact', () => {
  it('hides by name, at any depth, and leaves the rest as it was', () => {
    expect(
      redact({
        email: 'priya@example.com',
        passwordHash: 'scrypt$abc',
        inviteToken: null,
        nested: [{ resetUrl: 'x', note: `https://a.example/${TOKEN}`, amountPaise: 500, ok: true }],
        nothing: null,
      }),
    ).toEqual({
      email: 'priya@example.com',
      passwordHash: '[hidden]',
      inviteToken: '[hidden]',
      nested: [{ resetUrl: '[hidden]', note: '[hidden]', amountPaise: 500, ok: true }],
      nothing: null,
    });
    expect(redact(null)).toBeNull();
  });
});
