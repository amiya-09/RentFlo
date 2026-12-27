// Loaded into the API and the worker before their own code, only by the smoke scripts: every
// fetch to another company goes to the harness's fake server, at /<host>/<path>, and any other
// host is refused. So a smoke run can't send an email, move money or use up an allowance, even if
// real keys were around.

const outside = process.env['SMOKE_OUTSIDE_URL'];
if (outside === undefined) {
  throw new Error('smoke preload: SMOKE_OUTSIDE_URL is not set');
}

const FAKED = [
  'api.resend.com',
  'api.pwnedpasswords.com',
  'api.razorpay.com',
  'api.cloudinary.com',
];
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!FAKED.includes(url.host)) {
    throw new Error(`smoke preload: a request to ${url.host} was refused`);
  }
  return realFetch(`${outside}/${url.host}${url.pathname}${url.search}`, init);
};
