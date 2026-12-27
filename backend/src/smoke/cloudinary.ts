import { createHash } from 'node:crypto';

// Cloudinary, as far as we use it, played from memory. It checks what the real one checks:
// signatures (worked out here again, not with our own function), how old they are, the formats a
// signature allows, read from the file's first bytes, and who is asking.

export const CLOUDINARY = {
  CLOUDINARY_CLOUD_NAME: 'smoke-cloud',
  CLOUDINARY_API_KEY: 'smoke-key',
  CLOUDINARY_API_SECRET: 'smoke-not-a-secret',
};
const BASE = `/v1_1/${CLOUDINARY.CLOUDINARY_CLOUD_NAME}`;

export interface CloudinaryRequest {
  method: string;
  path: string; // with its query
  authorization: string | undefined;
  contentType: string | undefined;
  body: Buffer<ArrayBuffer>;
}

interface Answer {
  status: number;
  body: string | Buffer;
}

function formatOf(bytes: Buffer): string {
  const start = bytes.toString('latin1', 0, 12);
  if (start.startsWith('\xff\xd8\xff')) return 'jpg';
  if (start.startsWith('\x89PNG')) return 'png';
  if (start.startsWith('RIFF') && start.endsWith('WEBP')) return 'webp';
  if (start.startsWith('%PDF-')) return 'pdf';
  return 'unknown';
}

function signedCorrectly(params: Record<string, string>): boolean {
  const { signature, api_key: key, ...rest } = params;
  const text = Object.keys(rest)
    .sort()
    .map((name) => `${name}=${rest[name]}`)
    .join('&');
  const expected = createHash('sha256').update(`${text}${CLOUDINARY.CLOUDINARY_API_SECRET}`);
  return key === CLOUDINARY.CLOUDINARY_API_KEY && signature === expected.digest('hex');
}

const fail = (status: number, message: string): Answer => ({
  status,
  body: JSON.stringify({ error: { message } }),
});
const nowInSeconds = () => Date.now() / 1000;

export function fakeCloudinary() {
  const files = new Map<string, { bytes: Buffer; format: string }>();

  async function upload({ body, contentType = '' }: CloudinaryRequest): Promise<Answer> {
    const form = await new Response(body, { headers: { 'Content-Type': contentType } }).formData();
    const file = form.get('file');
    form.delete('file');
    const params = Object.fromEntries([...form].map(([name, value]) => [name, String(value)]));
    if (!signedCorrectly(params)) return fail(401, 'Invalid Signature');
    if (nowInSeconds() - Number(params['timestamp']) > 3600) return fail(400, 'Stale request');
    if (!(file instanceof Blob)) return fail(400, 'Missing required parameter - file');
    const bytes = Buffer.from(await file.arrayBuffer());
    const format = formatOf(bytes);
    if (!params['allowed_formats']!.split(',').includes(format)) {
      return fail(400, `Image file format ${format} not allowed`);
    }
    const id = `${params['type']}/${params['public_id']}`;
    if (!files.has(id) || params['overwrite'] !== 'false') {
      files.set(id, { bytes, format });
    }
    return { status: 200, body: JSON.stringify({ public_id: params['public_id'] }) };
  }

  function lookUp({ authorization }: CloudinaryRequest, id: string): Answer {
    const { CLOUDINARY_API_KEY: key, CLOUDINARY_API_SECRET: secret } = CLOUDINARY;
    if (authorization !== `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`) {
      return fail(401, 'Invalid credentials');
    }
    const file = files.get(id);
    return file === undefined
      ? fail(404, 'Resource not found')
      : {
          status: 200,
          body: JSON.stringify({ format: file.format, bytes: file.bytes.length }),
        };
  }

  function download(query: URLSearchParams): Answer {
    const params = Object.fromEntries(query);
    if (!signedCorrectly(params)) return fail(401, 'Invalid Signature');
    if (nowInSeconds() > Number(params['expires_at'])) return fail(401, 'Expired');
    const file = files.get(`${params['type']}/${params['public_id']}`);
    return file === undefined || file.format !== params['format']
      ? fail(404, 'Resource not found')
      : { status: 200, body: file.bytes };
  }

  // undefined: nothing here answers that.
  return async function answer(request: CloudinaryRequest): Promise<Answer | undefined> {
    const { pathname, searchParams } = new URL(request.path, 'http://cloudinary');
    if (request.method === 'POST' && pathname === `${BASE}/image/upload`) return upload(request);
    if (request.method !== 'GET') return undefined;
    if (pathname === `${BASE}/image/download`) return download(searchParams);
    const resources = `${BASE}/resources/image/`;
    if (pathname.startsWith(resources)) return lookUp(request, pathname.slice(resources.length));
    return undefined;
  };
}
