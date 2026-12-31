import { createHash, createHmac, randomBytes } from 'node:crypto';
import path from 'node:path';

const MIME_TO_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function getR2Config(env = process.env) {
  const accountId = (env.R2_ACCOUNT_ID || '').trim();
  const endpoint = (env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).trim().replace(/\/+$/, '');
  const accessKeyId = (env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucket = (env.R2_BUCKET_NAME || '').trim();
  const publicUrl = (env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const prefix = (env.R2_KEY_PREFIX ?? 'blog').trim().replace(/^\/+|\/+$/g, '');
  const region = (env.R2_REGION || 'auto').trim();
  return { endpoint, accessKeyId, secretAccessKey, bucket, publicUrl, prefix, region };
}

export function r2Configured(env = process.env) {
  const cfg = getR2Config(env);
  return !!(cfg.endpoint && cfg.accessKeyId && cfg.secretAccessKey && cfg.bucket && cfg.publicUrl);
}

export function missingR2EnvKeys(env = process.env) {
  const cfg = getR2Config(env);
  const missing = [];
  if (!cfg.endpoint) missing.push('R2_ACCOUNT_ID (或 R2_ENDPOINT)');
  if (!cfg.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!cfg.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!cfg.bucket) missing.push('R2_BUCKET_NAME');
  if (!cfg.publicUrl) missing.push('R2_PUBLIC_URL');
  return missing;
}

export function buildR2ObjectKey({ filename, mime, slug = '', prefix = 'blog', now = new Date() }) {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const ext = MIME_TO_EXT.get(mime) || path.extname(String(filename || '')).toLowerCase() || '.png';
  const cleanSlug = String(slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const stem = path.basename(String(filename || 'image'), path.extname(String(filename || '')))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28) || 'img';
  const stamp = now.toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const rand = randomBytes(4).toString('hex');
  const name = [cleanSlug || 'post', stem, stamp, rand].filter(Boolean).join('-') + ext;
  return [prefix, yyyy, mm, name].filter(Boolean).join('/');
}

export function signR2PutRequest({ config, key, contentType, payloadHash, cacheControl = 'public, max-age=31536000, immutable', now = new Date() }) {
  const endpointUrl = new URL(config.endpoint);
  const encodedBucket = encodeRfc3986(config.bucket);
  const encodedKey = key.split('/').map(encodeRfc3986).join('/');
  const canonicalUri = `/${encodedBucket}/${encodedKey}`;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = endpointUrl.host;

  const headerEntries = [
    ['cache-control', cacheControl],
    ['content-type', contentType],
    ['host', host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = headerEntries.map(([k]) => k).join(';');
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const url = `${config.endpoint}${canonicalUri}`;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  return { url, headers, encodedKey };
}

export async function uploadImageToR2({ bytes, filename, mime, slug = '', env = process.env, fetchImpl = globalThis.fetch, now = new Date() }) {
  if (!r2Configured(env)) {
    const error = new Error(`Cloudflare R2 图床尚未配置，缺少环境变量：${missingR2EnvKeys(env).join('、')}`);
    error.status = 503;
    throw error;
  }
  const config = getR2Config(env);
  const key = buildR2ObjectKey({ filename, mime, slug, prefix: config.prefix, now });
  const payloadHash = sha256Hex(bytes);
  const { url, headers, encodedKey } = signR2PutRequest({ config, key, contentType: mime, payloadHash, now });

  const response = await fetchImpl(url, {
    method: 'PUT',
    headers,
    body: bytes,
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`R2 上传失败（HTTP ${response.status}）${detail ? '：请检查 R2 凭证、桶名称与写权限' : ''}`);
    error.status = 502;
    throw error;
  }
  return {
    key,
    url: `${config.publicUrl}/${encodedKey}`,
    size: bytes.length,
    mime,
  };
}
