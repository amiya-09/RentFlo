// The Content-Security-Policy: what the browser may load and run on our pages. If somebody ever
// gets a script tag or an image address into a page, the browser refuses it.
//
// Caddy sends it (deploy/Caddyfile), and so does `npm run preview`. csp.test.ts checks that the two
// are the same. The dev server has none: Vite's own reload code is an inline script.
//
// Razorpay is the only outsider. Its script comes from one address; its window is a frame and asks
// several of its own. Their docs don't list them, hence the "*." (tried with their real script).
// Inline *styles* are allowed: their script and our components set them. Inline scripts are not.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://checkout.razorpay.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.razorpay.com",
  "font-src 'self' data: https://*.razorpay.com",
  "connect-src 'self' https://*.razorpay.com",
  'frame-src https://*.razorpay.com',
  "form-action 'self' https://*.razorpay.com",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');
