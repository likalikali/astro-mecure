import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildR2ObjectKey, signR2PutRequest, r2Configured, missingR2EnvKeys } from '../r2-storage.js';
import uploadHandler, { MAX_CLOUD_IMAGE_BYTES } from '../cloud-admin-upload-handler.js';
import { session } from '../cloud-admin-core.js';

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
]);

function setR2Env(overrides = {}) {
  const base = {
    BLOG_SESSION_SECRET: 's'.repeat(40),
    BLOG_ADMIN_PASSWORD_HASH: 'salt:hash',
    R2_ACCOUNT_ID: 'acc123456',
    R2_ACCESS_KEY_ID: 'AKIA_TEST_KEY',
    R2_SECRET_ACCESS_KEY: 'SECRET_TEST_VALUE_XYZ',
    R2_BUCKET_NAME: 'anriri-blog',
    R2_PUBLIC_URL: 'https://img.anriri.pp.ua',
    R2_KEY_PREFIX: 'blog',
    ...overrides,
  };
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function clearR2Env() {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_PUBLIC_URL', 'R2_KEY_PREFIX']) {
    delete process.env[k];
  }
}

test('R2 config detection and AWS SigV4 signing produce valid deterministic headers', () => {
  clearR2Env();
  assert.equal(r2Configured(), false);
  assert.ok(missingR2EnvKeys().includes('R2_BUCKET_NAME'));

  const key = buildR2ObjectKey({
    filename: '屏幕截图 2026.png',
    mime: 'image/png',
    slug: 'kyoto-trip',
    prefix: 'blog',
    now: new Date('2026-12-31T08:00:00.000Z'),
  });
  assert.match(key, /^blog\/2026\/12\/kyoto-trip-[a-z0-9-]+-20261231080000-[0-9a-f]{8}\.png$/);

  const payloadHash = createHash('sha256').update(PNG_BYTES).digest('hex');
  const signed = signR2PutRequest({
    config: {
      endpoint: 'https://acc123456.r2.cloudflarestorage.com',
      accessKeyId: 'AKIA_TEST_KEY',
      secretAccessKey: 'SECRET_TEST_VALUE_XYZ',
      bucket: 'anriri-blog',
      region: 'auto',
    },
    key: 'blog/2026/12/test.png',
    contentType: 'image/png',
    payloadHash,
    now: new Date('2026-12-31T08:00:00.000Z'),
  });
  assert.equal(signed.url, 'https://acc123456.r2.cloudflarestorage.com/anriri-blog/blog/2026/12/test.png');
  assert.equal(signed.headers['x-amz-date'], '20261231T080000Z');
  assert.equal(signed.headers['x-amz-content-sha256'], payloadHash);
  assert.match(
    signed.headers.Authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\/20261231\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
  );
});

test('upload handler enforces auth, origin, R2 config, size limit, and magic-byte validation', async () => {
  setR2Env();
  const token = session(process.env.BLOG_SESSION_SECRET);
  const validHeaders = {
    origin: 'https://blog.anriri.pp.ua',
    cookie: `__Host-blog-admin=${token}`,
  };
  const invoke = async (req, fetchImpl) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { this.body = JSON.parse(text); } };
    await uploadHandler(req, res, { fetchImpl });
    return res;
  };

  try {
    // Unauthenticated
    assert.equal((await invoke({ method: 'POST', headers: { origin: 'https://blog.anriri.pp.ua' }, bytes: PNG_BYTES })).statusCode, 401);
    // Cross-origin
    assert.equal((await invoke({ method: 'POST', headers: { origin: 'https://evil.example', cookie: validHeaders.cookie }, bytes: PNG_BYTES })).statusCode, 403);
    // Wrong method
    assert.equal((await invoke({ method: 'GET', headers: validHeaders })).statusCode, 405);
    // Oversized
    assert.equal((await invoke({ method: 'POST', headers: validHeaders, bytes: Buffer.alloc(MAX_CLOUD_IMAGE_BYTES + 1), filename: 'big.png', mime: 'image/png' })).statusCode, 413);
    // Spoofed SVG / bad magic bytes
    assert.equal((await invoke({ method: 'POST', headers: validHeaders, bytes: Buffer.from('<svg></svg>'), filename: 'evil.svg', mime: 'image/svg+xml' })).statusCode, 400);
    assert.equal((await invoke({ method: 'POST', headers: validHeaders, bytes: Buffer.from('not-a-png'), filename: 'fake.png', mime: 'image/png' })).statusCode, 400);

    // Valid paste with generic clipboard filename "blob"
    let sentUrl = '';
    let sentMethod = '';
    let sentAuth = '';
    const ok = await invoke(
      { method: 'POST', headers: validHeaders, bytes: PNG_BYTES, filename: 'blob', mime: 'image/png', slug: 'my-post' },
      async (url, opts) => {
        sentUrl = url;
        sentMethod = opts.method;
        sentAuth = opts.headers.Authorization;
        return { ok: true, status: 200, text: async () => '' };
      }
    );
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(sentMethod, 'PUT');
    assert.ok(sentUrl.startsWith('https://acc123456.r2.cloudflarestorage.com/anriri-blog/blog/'));
    assert.ok(sentAuth.startsWith('AWS4-HMAC-SHA256 '));
    assert.ok(ok.body.url.startsWith('https://img.anriri.pp.ua/blog/'));
    assert.equal(ok.body.markdown, `![](${ok.body.url})`);

    // R2 failure returns 502 and never leaks secret
    const failed = await invoke(
      { method: 'POST', headers: validHeaders, bytes: PNG_BYTES, filename: 'shot.png', mime: 'image/png' },
      async () => ({ ok: false, status: 403, text: async () => 'AccessDenied' })
    );
    assert.equal(failed.statusCode, 502);
    assert.ok(!failed.body.error.includes('SECRET_TEST_VALUE_XYZ'));

    // Unconfigured R2 returns 503 with missing env hint
    clearR2Env();
    const uncfg = await invoke({ method: 'POST', headers: validHeaders, bytes: PNG_BYTES, filename: 'shot.png', mime: 'image/png' });
    assert.equal(uncfg.statusCode, 503);
    assert.ok(Array.isArray(uncfg.body.missingEnv) && uncfg.body.missingEnv.length > 0);
  } finally {
    clearR2Env();
  }
});
