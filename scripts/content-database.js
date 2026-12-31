import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { compileDocument } from './content-renderer.js';
import { parseDocument, isPubliclyPublished } from './cloud-admin-core.js';

export const contentScope = new AsyncLocalStorage();
export function databaseConfigured() { return !!process.env.BLOG_DATABASE_URL && !!process.env.BLOG_DATABASE_SECRET; }

export async function tableRequest(table, query, options = {}) {
  if (!databaseConfigured()) throw new Error('内容数据库尚未配置');
  const key = process.env.BLOG_DATABASE_SECRET;
  const response = await fetch(`${process.env.BLOG_DATABASE_URL}/rest/v1/${table}${query}`, {
    ...options, cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: { apikey: key, ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}), 'Content-Type': 'application/json', Prefer: 'return=representation', ...options.headers }
  });
  if (!response.ok) {
    const error = new Error(response.status === 409 ? '内容已存在或链接地址（slug）重复，请调整后重试。' : '内容数据库暂时无法访问，请稍后重试。');
    error.status = response.status === 409 ? 409 : 503;
    throw error;
  }
  return response.status === 204 ? [] : response.json();
}

export async function databaseRequest(query, options = {}) {
  return tableRequest('blog_documents', query, options);
}

export async function listDocuments() {
  const scope = contentScope.getStore();
  if (scope?.documents) return scope.documents;
  const load = async () => {
    const records = [];
    for (let offset = 0; ; offset += 500) {
      const page = await databaseRequest(`?deleted=eq.false&order=path&limit=500&offset=${offset}`);
      records.push(...page); if (page.length < 500) break;
    }
    return records;
  };
  const promise = load(); if (scope) scope.documents = promise;
  return promise;
}

export async function listTrashedDocuments() {
  return databaseRequest('?deleted=eq.true&order=saved_at.desc&limit=500');
}

export async function readDocument(path, { includeDeleted = false } = {}) {
  const params = includeDeleted ? { path: 'eq.' + path } : { path: 'eq.' + path, deleted: 'eq.false' };
  const [doc] = await databaseRequest('?' + new URLSearchParams(params));
  if (!doc) { const e = new Error('内容不存在'); e.status = 404; throw e; }
  return doc;
}

export async function saveDocument(path, source, expectedVersion) {
  const compiled = await compileDocument(path, source);
  const record = { ...compiled, working_source: null, version: randomUUID(), saved_at: new Date().toISOString(), deleted: false };
  const result = await databaseRequest(expectedVersion ? '?' + new URLSearchParams({ path: 'eq.' + path, version: 'eq.' + expectedVersion, deleted: 'eq.false' }) : '', {
    method: expectedVersion ? 'PATCH' : 'POST', body: JSON.stringify(record)
  });
  if (result.length !== 1) { const e = new Error('内容已被其他窗口修改，请先复制正文，再重新载入。'); e.status = 409; throw e; }
  return result[0];
}

export async function patchDocument(path, expectedVersion, changes, { requireDeleted = false } = {}) {
  const result = await databaseRequest('?' + new URLSearchParams({ path: 'eq.' + path, version: 'eq.' + expectedVersion, deleted: `eq.${requireDeleted}` }), {
    method: 'PATCH', body: JSON.stringify({ ...changes, version: randomUUID(), saved_at: new Date().toISOString() })
  });
  if (result.length !== 1) { const e = new Error('内容已被其他窗口修改，请先保留正文，再重新载入。'); e.status = 409; throw e; }
  return result[0];
}

export async function saveDraftDocument(path, source, previous) {
  const oldMeta = previous && (previous.meta || parseDocument(path, previous.source).meta);
  if (previous && isPubliclyPublished(oldMeta)) {
    return patchDocument(path, previous.version, { working_source: source });
  }
  const doc = parseDocument(path, source);
  const record = { path, kind: doc.kind, slug: doc.meta.permalink || path.replace(/^src\/content\/blog\//, '').replace(/\/index\.mdx?$/, '').replace(/\.mdx?$/, ''), source, meta: doc.meta, html: '', headings: [], excerpt: '', word_count: 0, working_source: null };
  if (previous) return patchDocument(path, previous.version, record);
  const [saved] = await databaseRequest('', { method: 'POST', body: JSON.stringify({ ...record, version: randomUUID(), saved_at: new Date().toISOString() }) });
  return saved;
}

export async function deleteDocument(path, expectedVersion) {
  if (!expectedVersion) { const e = new Error('缺少内容版本，请重新载入'); e.status = 400; throw e; }
  const result = await databaseRequest('?' + new URLSearchParams({ path: 'eq.' + path, version: 'eq.' + expectedVersion, deleted: 'eq.false' }), {
    method: 'PATCH', body: JSON.stringify({ deleted: true, version: randomUUID(), saved_at: new Date().toISOString() })
  });
  if (result.length !== 1) { const e = new Error('内容已更新，请重新载入后再删除'); e.status = 409; throw e; }
}

export async function restoreDocument(path, expectedVersion, source) {
  if (!expectedVersion) { const e = new Error('缺少内容版本，请重新载入'); e.status = 400; throw e; }
  const doc = parseDocument(path, source);
  const slug = doc.meta.permalink || path.replace(/^src\/content\/blog\//, '').replace(/\/index\.mdx?$/, '').replace(/\.mdx?$/, '');
  return patchDocument(path, expectedVersion, {
    deleted: false,
    slug,
    source,
    meta: doc.meta,
    html: '',
    headings: [],
    excerpt: '',
    word_count: 0,
    working_source: null,
  }, { requireDeleted: true });
}

export async function purgeDocument(path, expectedVersion) {
  if (!expectedVersion) { const e = new Error('缺少内容版本，请重新载入'); e.status = 400; throw e; }
  const result = await databaseRequest('?' + new URLSearchParams({ path: 'eq.' + path, version: 'eq.' + expectedVersion, deleted: 'eq.true' }), {
    method: 'DELETE',
  });
  if (result.length !== 1) { const e = new Error('回收站中的内容状态已变化，请刷新后再试'); e.status = 409; throw e; }
}

export async function listDocumentVersions(path, limit = 30) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 30));
  return tableRequest('blog_document_versions', '?' + new URLSearchParams({
    path: 'eq.' + path,
    order: 'recorded_at.desc',
    limit: String(safeLimit),
    select: 'id,path,version,recorded_at,snapshot',
  }));
}

export async function readDocumentVersion(path, id) {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    const e = new Error('历史版本编号无效'); e.status = 400; throw e;
  }
  const [row] = await tableRequest('blog_document_versions', '?' + new URLSearchParams({
    path: 'eq.' + path,
    id: 'eq.' + numericId,
    limit: '1',
    select: 'id,path,version,recorded_at,snapshot',
  }));
  if (!row) { const e = new Error('未找到对应的历史版本'); e.status = 404; throw e; }
  return row;
}
