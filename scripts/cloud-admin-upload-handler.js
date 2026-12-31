import { COOKIE, validSession } from './cloud-admin-core.js';
import { validateCmsImage, detectImageMime } from './cms-image-validation.js';
import { uploadImageToR2, r2Configured, missingR2EnvKeys } from './r2-storage.js';

export const MAX_CLOUD_IMAGE_BYTES = 4 * 1024 * 1024; // Keep under Vercel Serverless 4.5MB limit.

const MIME_DEFAULT_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

function reply(res, status, body) {
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

function allowedOrigin(env = process.env) {
  return (env.BLOG_ADMIN_ORIGIN || 'https://blog.anriri.pp.ua').replace(/\/+$/, '');
}

function normalizeUploadFilename(rawName, bytes, declaredMime) {
  const actualMime = detectImageMime(bytes);
  const ext = MIME_DEFAULT_EXT.get(actualMime || declaredMime) || '.png';
  const cleaned = String(rawName || '').trim();
  if (!cleaned || cleaned === 'blob' || cleaned === 'image') return `pasted-image${ext}`;
  if (!/\.[a-z0-9]{2,5}$/i.test(cleaned)) return `${cleaned}${ext}`;
  return cleaned;
}

export default async function uploadHandler(req, res, { fetchImpl = globalThis.fetch } = {}) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  try {
    const secret = process.env.BLOG_SESSION_SECRET;
    if (!secret || secret.length < 32 || !process.env.BLOG_ADMIN_PASSWORD_HASH) {
      return reply(res, 503, { error: '在线后台尚未完成服务器授权配置。' });
    }
    if (req.method !== 'POST') {
      return reply(res, 405, { error: '仅支持 POST 上传图片' });
    }
    const origin = String(req.headers.origin || '').replace(/\/+$/, '');
    if (origin !== allowedOrigin()) {
      return reply(res, 403, { error: '请求来源不正确，请从本站管理页面上传图片。' });
    }
    const token = String(req.headers.cookie || '')
      .split(';')
      .map(x => x.trim())
      .find(x => x.startsWith(COOKIE + '='))
      ?.slice(COOKIE.length + 1);
    if (!validSession(token, secret)) {
      return reply(res, 401, { error: '请先登录，或登录已过期。' });
    }
    if (!r2Configured()) {
      return reply(res, 503, {
        error: `Cloudflare R2 图床尚未配置，请在服务端环境变量中设置：${missingR2EnvKeys().join('、')}`,
        missingEnv: missingR2EnvKeys(),
      });
    }

    const bytes = Buffer.isBuffer(req.bytes) ? req.bytes : Buffer.from(req.bytes || []);
    if (bytes.length === 0) {
      return reply(res, 400, { error: '未收到图片内容' });
    }
    if (bytes.length > MAX_CLOUD_IMAGE_BYTES) {
      return reply(res, 413, { error: '单张图片超过 4MB，请压缩后再上传。' });
    }

    const declaredMime = String(req.mime || '').toLowerCase() === 'image/jpg'
      ? 'image/jpeg'
      : String(req.mime || detectImageMime(bytes) || '').toLowerCase();
    const filename = normalizeUploadFilename(req.filename, bytes, declaredMime);

    let validated;
    try {
      validated = validateCmsImage({ filename, mime: declaredMime, bytes });
    } catch (error) {
      return reply(res, 400, { error: error.message });
    }

    const uploaded = await uploadImageToR2({
      bytes,
      filename: validated.filename,
      mime: validated.mime,
      slug: req.slug || '',
      fetchImpl,
    });
    const alt = String(req.alt || '').trim().replace(/[\r\n\[\]]+/g, ' ');
    return reply(res, 200, {
      ok: true,
      url: uploaded.url,
      key: uploaded.key,
      filename: validated.filename,
      mime: uploaded.mime,
      size: uploaded.size,
      markdown: `![${alt}](${uploaded.url})`,
    });
  } catch (error) {
    console.error('Cloud admin upload failed:', error.status || 400, error.name);
    return reply(res, error.status || 400, {
      error: error.status ? error.message : '图片上传未完成，请稍后重试。',
    });
  }
}
