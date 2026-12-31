import { createHmac, timingSafeEqual, scryptSync } from 'node:crypto';
import matter from 'gray-matter';
import { normalizePostDate, resolvePostDates } from './post-dates.js';

export const PAGES = ['about', 'friends', 'reference', 'changelog', 'memoirs/hometown', 'memoirs/northeast-asia', 'memoirs/jiangnan'].map(p => `src/pages/${p}.mdx`);
export const COOKIE = '__Host-blog-admin';
export const CARD_VARIANTS = ['plain', 'material', 'full', 'blur'];

export function allowedOrigin(env = process.env) {
  return (env.BLOG_ADMIN_ORIGIN || 'https://blog.anriri.pp.ua').replace(/\/+$/, '');
}

export function allowedPath(path) {
  return typeof path === 'string' && (PAGES.includes(path) || /^src\/content\/blog\/(?!.*(?:\.\.|\\|%))[\p{L}\p{N}_ -]+(?:\/index)?\.mdx?$/u.test(path));
}

export function equal(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x, y);
}

export function checkPassword(password, stored) {
  if (typeof password !== 'string' || password.length > 256) return false;
  const [salt, hash] = (stored || '').split(':');
  return !!salt && !!hash && equal(scryptSync(password, salt, 64).toString('hex'), hash);
}

export function session(secret, expiry = Date.now() + 8 * 3600_000) {
  const payload = String(expiry);
  return payload + '.' + createHmac('sha256', secret).update(payload).digest('hex');
}

export function validSession(token, secret, now = Date.now()) {
  if (!secret || typeof token !== 'string') return false;
  const [expiry] = token.split('.');
  return Number(expiry) > now && Number(expiry) <= now + 8 * 3600_000 && equal(token, session(secret, Number(expiry)));
}

export function isScheduledMeta(meta, now = Date.now()) {
  if (!meta || meta.draft === true || !meta.scheduledAt) return false;
  const ts = Date.parse(meta.scheduledAt);
  return Number.isFinite(ts) && ts > now;
}

export function isPubliclyPublished(meta, now = Date.now()) {
  if (!meta || meta.draft === true) return false;
  if (meta.scheduledAt) {
    const ts = Date.parse(meta.scheduledAt);
    if (Number.isFinite(ts) && ts > now) return false;
  }
  return true;
}

export function documentLifecycleState({ meta, sha, version, hasDraft, working_source, deleted }, now = Date.now()) {
  if (deleted) return 'trashed';
  if (!sha && !version) return 'new';
  if (isScheduledMeta(meta, now)) return 'scheduled';
  if (isPubliclyPublished(meta, now)) return (hasDraft || working_source) ? 'published_pending' : 'published';
  return 'draft';
}

export function validateCoverImageUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (url.length > 2000) throw new Error('封面图链接过长');
  if (!/^(https?:\/\/|\/(?!\/))/.test(url) || /[\s"'<>]/.test(url)) {
    throw new Error('封面图请填写有效的 https:// 链接或站内相对路径');
  }
  return url;
}

export function validatePermalink(value) {
  const slug = String(value || '').trim();
  if (!slug) return '';
  if (slug.length > 120 || !/^[\p{L}\p{N}_-]+$/u.test(slug)) {
    throw new Error('自定义链接仅支持字母、数字、中文、连字符和下划线（最多 120 字符）');
  }
  return slug;
}

export function parseDocument(path, source, sha) {
  const { data, content } = matter(source);
  let body = content;
  if (path === 'src/pages/about.mdx') {
    body = body.replace(/^import MemoirEntrances from ['"]@\/components\/MemoirEntrances\.astro['"];?\s*/m, '').replace('<MemoirEntrances />', '<!-- 三色团子入口 -->');
  }
  return { path, sha, meta: data, body: body.trim(), kind: PAGES.includes(path) ? 'page' : 'post' };
}

export function updateDocument(path, input, previous, { publishing = true, scheduling = false, now = new Date() } = {}) {
  if (!allowedPath(path)) throw new Error('不允许修改这个文件');
  if (typeof input.body !== 'string' || Buffer.byteLength(input.body) > 500_000) throw new Error('正文过长或格式不正确');
  if ((publishing || scheduling) && input.body.includes('](uploading://')) {
    throw new Error('正文中仍有正在上传的图片占位符，请等待图片上传完成后再发布');
  }
  if (!input.meta || typeof input.meta.title !== 'string' || !input.meta.title.trim() || input.meta.title.length > 250) throw new Error('请填写有效标题');
  const old = previous ? matter(previous).data : {};
  const meta = { ...old, title: input.meta.title.trim() };
  let body = input.body;
  if (PAGES.includes(path)) {
    meta.layout = '@/layouts/MarkdownLayout.astro';
    meta.description = String(input.meta.description ?? old.description ?? '').slice(0, 1000);
    for (const key of ['comment', 'sidebar']) if (typeof input.meta[key] === 'boolean') meta[key] = input.meta[key];
    if (path === 'src/pages/about.mdx') {
      if (publishing && !body.includes('<!-- 三色团子入口 -->')) throw new Error('请保留“三色团子入口”标记，可以把它移到其他位置');
      body = "import MemoirEntrances from '@/components/MemoirEntrances.astro';\n\n" + body.replace('<!-- 三色团子入口 -->', '<MemoirEntrances />');
    }
  } else {
    meta.draft = scheduling ? false : input.meta.draft === true;
    meta.author = old.author || 'default';
    if (input.meta.cardVariant !== undefined) {
      if (!CARD_VARIANTS.includes(input.meta.cardVariant)) throw new Error('卡片样式不正确');
      meta.cardVariant = input.meta.cardVariant;
    } else {
      meta.cardVariant = old.cardVariant || 'plain';
    }
    if (input.meta.image !== undefined) {
      const image = validateCoverImageUrl(input.meta.image);
      if (image) meta.image = image;
      else delete meta.image;
    }
    if (input.meta.permalink !== undefined) {
      const slug = validatePermalink(input.meta.permalink);
      if (slug) meta.permalink = slug;
      else delete meta.permalink;
    }
    if (input.meta.access !== undefined) {
      if (!input.meta.access || !String(input.meta.access.password || '').trim()) {
        delete meta.access;
      } else {
        const password = String(input.meta.access.password).trim();
        if (password.length > 128) throw new Error('访问密码过长');
        const nextAccess = { password };
        const hint = String(input.meta.access.hint || '').trim().slice(0, 200);
        const excerpt = String(input.meta.access.excerpt || '').trim().slice(0, 300);
        if (hint) nextAccess.hint = hint;
        if (excerpt) nextAccess.excerpt = excerpt;
        meta.access = nextAccess;
      }
    }
    for (const key of ['tags', 'category']) {
      if (!Array.isArray(input.meta[key]) || input.meta[key].some(x => typeof x !== 'string' || x.length > 80) || input.meta[key].length > 30) throw new Error('分类或标签格式不正确');
      meta[key] = [...new Set(input.meta[key].map(x => x.trim()).filter(Boolean))];
    }
    if (scheduling) {
      const scheduledIso = normalizePostDate(input.meta.scheduledAt);
      if (!scheduledIso) throw new Error('定时发布需要指定未来的发布时间');
      if (Date.parse(scheduledIso) <= now.getTime()) throw new Error('定时发布时间必须晚于当前时间');
      meta.scheduledAt = new Date(scheduledIso);
      const dates = resolvePostDates({ ...input.meta, date: scheduledIso, draft: false }, old, now);
      for (const [key, val] of Object.entries(dates)) {
        if (val) meta[key] = new Date(val);
        else delete meta[key];
      }
    } else {
      delete meta.scheduledAt;
      const wasFutureScheduled = isScheduledMeta(old, now.getTime());
      const dateBase = wasFutureScheduled ? { ...old, date: undefined } : old;
      const dates = resolvePostDates({ ...input.meta, draft: meta.draft }, dateBase, now);
      for (const [key, val] of Object.entries(dates)) {
        if (val) meta[key] = new Date(val);
        else delete meta[key];
      }
    }
  }
  return matter.stringify('\n' + body.trim() + '\n', meta);
}
