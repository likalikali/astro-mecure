import {
  COOKIE, PAGES, allowedOrigin, allowedPath, checkPassword, session, validSession,
  parseDocument, updateDocument, isPubliclyPublished, isScheduledMeta, documentLifecycleState
} from './cloud-admin-core.js';
import {
  databaseConfigured, listDocuments, listTrashedDocuments, readDocument,
  saveDocument, saveDraftDocument, patchDocument, deleteDocument,
  restoreDocument, purgeDocument, listDocumentVersions, readDocumentVersion
} from './content-database.js';
import { renderMarkdown } from './content-renderer.js';
import { r2Configured, missingR2EnvKeys } from './r2-storage.js';
import { MAX_CLOUD_IMAGE_BYTES } from './cloud-admin-upload-handler.js';

const attempts = new Map();
function reply(res, status, body) { res.statusCode = status; res.end(JSON.stringify(body)); }

export function editorDocument(doc, now = Date.now()) {
  const parsed = parseDocument(doc.path, doc.working_source || doc.source, doc.version);
  const liveMeta = doc.meta || parseDocument(doc.path, doc.source).meta;
  const deleted = doc.deleted === true;
  const scheduled = !deleted && isScheduledMeta(liveMeta, now);
  const published = !deleted && isPubliclyPublished(liveMeta, now);
  const hasDraft = !deleted && published && !!doc.working_source;
  const slug = doc.slug || liveMeta.permalink || doc.path.replace(/^src\/content\/blog\//, '').replace(/\/index\.mdx?$/, '').replace(/\.mdx?$/, '');
  const lifecycle = documentLifecycleState({ meta: liveMeta, version: doc.version, hasDraft, deleted }, now);
  return {
    ...parsed,
    slug,
    published,
    scheduled,
    scheduledAt: scheduled ? new Date(liveMeta.scheduledAt).toISOString() : null,
    deleted,
    hasDraft,
    lifecycle,
    savedAt: doc.saved_at,
    wordCount: doc.word_count || 0,
    publicUrl: published
      ? (parsed.kind === 'page' ? '/' + doc.path.replace(/^src\/pages\//, '').replace(/\.mdx$/, '') + '/' : '/posts/' + slug + '/')
      : null,
  };
}

function listItemFromDoc(doc) {
  const e = editorDocument(doc);
  return {
    path: e.path,
    slug: e.slug,
    title: e.meta.title,
    kind: e.kind,
    draft: !e.published && !e.scheduled && !e.deleted,
    published: e.published,
    scheduled: e.scheduled,
    scheduledAt: e.scheduledAt,
    deleted: e.deleted,
    hasDraft: e.hasDraft,
    lifecycle: e.lifecycle,
    savedAt: e.savedAt,
    wordCount: e.wordCount,
    tags: Array.isArray(e.meta.tags) ? e.meta.tags : [],
    category: Array.isArray(e.meta.category) ? e.meta.category : [],
    date: e.meta.date || null,
    updateDate: e.meta.updateDate || null,
    sha: e.sha,
  };
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  try {
    const secret = process.env.BLOG_SESSION_SECRET;
    if (!secret || secret.length < 32 || !process.env.BLOG_ADMIN_PASSWORD_HASH || !databaseConfigured()) {
      return reply(res, 503, { error: '在线后台尚未完成服务器授权配置。' });
    }
    const origin = allowedOrigin();
    const url = new URL(req.url, origin), op = url.searchParams.get('op');
    if (!['GET', 'POST'].includes(req.method)) return reply(res, 405, { error: '不支持此操作' });
    if (req.method === 'POST' && (String(req.headers.origin || '').replace(/\/+$/, '') !== origin || !String(req.headers['content-type']).startsWith('application/json'))) {
      return reply(res, 403, { error: '请求来源不正确，请从本站管理页面操作。' });
    }
    let input = {};
    if (req.method === 'POST') {
      input = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!input || Buffer.byteLength(JSON.stringify(input)) > 600_000) return reply(res, 413, { error: '内容过大' });
    }
    if (op === 'login' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0];
      const now = Date.now();
      if (attempts.size > 2000) attempts.clear();
      const attempt = attempts.get(ip) || { count: 0, until: now + 600_000 };
      if (attempt.until < now) { attempt.count = 0; attempt.until = now + 600_000; }
      if (attempt.count >= 8) return reply(res, 429, { error: '尝试次数过多，请十分钟后再试。' });
      attempt.count++; attempts.set(ip, attempt);
      if (!checkPassword(input.password, process.env.BLOG_ADMIN_PASSWORD_HASH)) return reply(res, 401, { error: '密码不正确' });
      attempts.delete(ip);
      res.setHeader('Set-Cookie', `${COOKIE}=${session(secret)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`);
      return reply(res, 200, { ok: true });
    }
    const token = String(req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
    if (!validSession(token, secret)) return reply(res, 401, { error: '请先登录，或登录已过期。' });
    if (op === 'logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return reply(res, 200, { ok: true });
    }
    if (op === 'session' && req.method === 'GET') {
      const mediaEnabled = r2Configured();
      return reply(res, 200, {
        ok: true,
        media: {
          enabled: mediaEnabled,
          missingEnv: mediaEnabled ? [] : missingR2EnvKeys(),
          maxBytes: MAX_CLOUD_IMAGE_BYTES,
        },
      });
    }
    if (op === 'list' && req.method === 'GET') {
      const docs = await listDocuments();
      return reply(res, 200, { entries: docs.map(listItemFromDoc) });
    }
    if (op === 'trash-list' && req.method === 'GET') {
      const docs = await listTrashedDocuments();
      return reply(res, 200, { entries: docs.map(listItemFromDoc) });
    }
    if (op === 'preview' && req.method === 'POST') {
      if (typeof input.body !== 'string' || Buffer.byteLength(input.body) > 500_000) {
        return reply(res, 400, { error: '预览内容格式不正确或过长' });
      }
      const rendered = await renderMarkdown(input.body);
      return reply(res, 200, rendered);
    }

    const path = req.method === 'GET' ? url.searchParams.get('path') : input.path;
    if (!allowedPath(path)) return reply(res, 400, { error: '不允许访问这个文件' });

    if (op === 'read' && req.method === 'GET') {
      const includeDeleted = url.searchParams.get('includeDeleted') === '1';
      const doc = await readDocument(path, { includeDeleted });
      return reply(res, 200, editorDocument(doc));
    }
    if (op === 'versions' && req.method === 'GET') {
      const rows = await listDocumentVersions(path, url.searchParams.get('limit'));
      const versions = rows.map(row => {
        const snap = row.snapshot || {};
        const parsed = snap.source ? parseDocument(path, snap.working_source || snap.source, row.version) : { meta: snap.meta || {}, body: '' };
        const liveMeta = snap.meta || parsed.meta || {};
        return {
          id: row.id,
          version: row.version,
          recordedAt: row.recorded_at,
          title: liveMeta.title || '未命名文章',
          lifecycle: documentLifecycleState({ meta: liveMeta, version: row.version, hasDraft: !!snap.working_source, deleted: snap.deleted === true }, Date.parse(row.recorded_at) || Date.now()),
          hasDraft: !!snap.working_source,
          deleted: snap.deleted === true,
          wordCount: snap.word_count || 0,
          excerpt: (parsed.body || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        };
      });
      return reply(res, 200, { versions });
    }
    if (op === 'version-read' && req.method === 'GET') {
      const row = await readDocumentVersion(path, url.searchParams.get('id'));
      const snap = row.snapshot || {};
      const parsed = parseDocument(path, snap.working_source || snap.source || '', row.version);
      return reply(res, 200, {
        id: row.id,
        version: row.version,
        recordedAt: row.recorded_at,
        hasDraft: !!snap.working_source,
        deleted: snap.deleted === true,
        meta: parsed.meta,
        body: parsed.body,
      });
    }
    if (op === 'save' && req.method === 'POST') {
      let previous;
      try { previous = await readDocument(path); } catch (error) { if (error.status !== 404 || input.sha) throw error; }
      if (PAGES.includes(path) && !previous) return reply(res, 400, { error: '不能新建此页面' });
      if ((previous?.version || '') !== (input.sha || '')) return reply(res, 409, { error: '内容已更新，请先复制未保存正文，再重新载入。' });
      const intent = input.intent || (input.meta?.draft ? 'draft' : 'publish');
      if (!['draft', 'publish', 'schedule'].includes(intent)) return reply(res, 400, { error: '请选择暂存、定时发布或发布操作' });
      if (intent === 'schedule') {
        if (PAGES.includes(path)) return reply(res, 400, { error: '独立页面不支持定时发布，请使用暂存修改或发布更新。' });
        if (previous && isPubliclyPublished(previous.meta || parseDocument(path, previous.source).meta)) {
          return reply(res, 400, { error: '已发布文章不支持重新设为定时发布，如需下线重排请先撤回为草稿。' });
        }
      }
      if ((intent === 'publish' || intent === 'schedule') && (!input.meta?.title?.trim() || !input.body?.trim())) {
        return reply(res, 400, { error: '发布前请填写标题和正文。内容还没写完可以先暂存。' });
      }
      const meta = { ...input.meta, title: input.meta?.title?.trim() || '未命名文章', draft: intent === 'draft' };
      let source;
      try {
        source = updateDocument(
          path,
          { ...input, meta },
          previous?.working_source || previous?.source,
          { publishing: intent === 'publish', scheduling: intent === 'schedule' }
        );
      } catch (error) { return reply(res, 400, { error: error.message }); }
      const saved = intent === 'draft'
        ? await saveDraftDocument(path, source, previous)
        : await saveDocument(path, source, previous?.version);
      return reply(res, 200, { ...editorDocument(saved), action: intent });
    }
    if (['withdraw', 'discard-draft', 'cancel-schedule'].includes(op) && req.method === 'POST') {
      const previous = await readDocument(path);
      if (previous.version !== input.sha) return reply(res, 409, { error: '内容已更新，请重新载入后再操作。' });
      if (op === 'discard-draft') {
        if (!previous.working_source) return reply(res, 400, { error: '没有可放弃的暂存修改' });
        return reply(res, 200, { ...editorDocument(await patchDocument(path, input.sha, { working_source: null })), action: op });
      }
      if (PAGES.includes(path)) return reply(res, 400, { error: '独立页面不能撤回，可暂存修改或发布更新。' });
      const doc = editorDocument(previous);
      if (op === 'cancel-schedule') {
        if (!doc.scheduled) return reply(res, 400, { error: '当前文章未处于定时发布状态。' });
        const source = updateDocument(path, { ...doc, meta: { ...doc.meta, draft: true, scheduledAt: '' } }, previous.source, { publishing: false });
        const parsed = parseDocument(path, source);
        const saved = await patchDocument(path, input.sha, { source, meta: parsed.meta, html: '', headings: [], excerpt: '', word_count: 0, working_source: null });
        return reply(res, 200, { ...editorDocument(saved), action: op });
      }
      if (!doc.published) return reply(res, 400, { error: '文章尚未发布，无需撤回。' });
      const source = updateDocument(path, { ...doc, meta: { ...doc.meta, draft: true } }, previous.working_source || previous.source, { publishing: false });
      const parsed = parseDocument(path, source);
      const saved = await patchDocument(path, input.sha, { source, meta: parsed.meta, html: '', headings: [], excerpt: '', word_count: 0, working_source: null });
      return reply(res, 200, { ...editorDocument(saved), action: op });
    }
    if (op === 'delete' && req.method === 'POST') {
      if (PAGES.includes(path)) return reply(res, 400, { error: '固定页面可编辑，不可删除。' });
      await deleteDocument(path, input.sha);
      return reply(res, 200, { ok: true, action: 'delete' });
    }
    if (op === 'restore' && req.method === 'POST') {
      if (PAGES.includes(path)) return reply(res, 400, { error: '独立页面无需从回收站恢复。' });
      const previous = await readDocument(path, { includeDeleted: true });
      if (!previous.deleted) return reply(res, 400, { error: '该文章不在回收站中。' });
      if (previous.version !== input.sha) return reply(res, 409, { error: '回收站中的内容状态已更新，请刷新后重试。' });
      const parsed = parseDocument(path, previous.working_source || previous.source, previous.version);
      const source = updateDocument(path, {
        ...parsed,
        meta: { ...parsed.meta, draft: true, scheduledAt: '' },
      }, previous.working_source || previous.source, { publishing: false });
      const restored = await restoreDocument(path, input.sha, source);
      return reply(res, 200, { ...editorDocument(restored), action: 'restore' });
    }
    if (op === 'purge' && req.method === 'POST') {
      if (PAGES.includes(path)) return reply(res, 400, { error: '固定页面不可彻底删除。' });
      await purgeDocument(path, input.sha);
      return reply(res, 200, { ok: true, action: 'purge' });
    }
    return reply(res, 404, { error: '操作不存在' });
  } catch (error) {
    console.error('Cloud admin request failed:', error.status || 400, error.name);
    return reply(res, error.status || 400, { error: error.status ? error.message : '操作未完成，请检查内容格式或稍后重试。未确认保存前请保留正文。' });
  }
}
