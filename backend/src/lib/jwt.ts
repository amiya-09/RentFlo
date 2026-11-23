import { errors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { z } from 'zod';
import { Role } from '../../generated/prisma/enums.js';
import { env } from '../config/env.js';
import { AppError } from './AppError.js';

// Access tokens are short-lived and stateless: verifying one needs only the secret,
// not Redis or Postgres. Revocation happens at refresh time (see ARCHITECTURE.md §5 Auth).
const ALGORITHM = 'HS256';
const ISSUER = 'rentflo-api';
const AUDIENCE = 'rentflo-app';
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

// jose wants the HMAC key as raw bytes, not a string.
const secretKey = new TextEncoder().encode(env.JWT_ACCESS_SECRET);

// What the rest of the app knows about the caller once the token is verified.
export interface AccessTokenClaims {
  userId: string;
  role: Role;
}

// jose checks the signature, but the payload is still just JSON someone signed.
// Re-parsing it means a token signed by an older version of the code, with a different
// shape, is rejected instead of crashing a handler later.
const payloadSchema = z.object({
  sub: z.uuid(),
  role: z.enum(Role),
});

export async function signAccessToken(claims: AccessTokenClaims): Promise<string> {
  return new SignJWT({ role: claims.role })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(secretKey);
}

export async function verifyAccessToken(token: string): Promise<AccessTokenClaims> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, secretKey, {
      // Only accept HS256. Without this pin, an attacker could send "alg: none"
      // or switch algorithms to trick the verifier.
      algorithms: [ALGORITHM],
      issuer: ISSUER,
      audience: AUDIENCE,
      requiredClaims: ['sub', 'iat', 'exp'],
    }));
  } catch (err) {
    if (err instanceof errors.JWTExpired) {
      throw new AppError(401, 'Access token expired', 'TOKEN_EXPIRED');
    }
    if (err instanceof errors.JOSEError) {
      throw new AppError(401, 'Invalid access token', 'INVALID_TOKEN');
    }
    throw err; // not a token problem (a bug), so let it surface as a 500
  }

  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AppError(401, 'Invalid access token', 'INVALID_TOKEN');
  }
  return { userId: parsed.data.sub, role: parsed.data.role };
}
