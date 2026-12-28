import { createCircuitBreaker } from './circuitBreaker.js';

// This process's circuit breaker for Razorpay (piece 81). The client (lib/razorpay.ts) runs every
// call through it. In a file of its own because checkout also looks at it, before it counts a
// tenant's try.
export const razorpayBreaker = createCircuitBreaker({
  service: 'Razorpay',
  failures: 5,
  openMs: 30_000,
});
