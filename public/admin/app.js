import { editorState } from './editor-state.js';
import { installMarkdownEditing } from './markdown-edit.js';
import { extractImageFiles, uploadImageFile, insertTextAtCursor, replacePlaceholderInTextarea } from './media-upload.js';

const $ = id => document.getElementById(id);
installMarkdownEditing($('body'), $('formatToolbar'));

const RECOVERY_PREFIX = 'anriri-cms-recovery:';
let entries = [];
let trashEntries = [];
let current = null;
let baseline = '';
let unsaved = false;
let busy = '';
let expired = false;
let mediaConfig = { enabled: false, missingEnv: [], maxBytes: 4 * 1024 * 1024 };
let activeUploads = 0;
let viewMode = 'edit';
let previewTimer = null;
let previewReqId = 0;
let recoveryTimer = null;
let pendingRecovery = null;
let selectedVersionSnapshot = null;

const notice = text => { $('notice').textContent = text; };
function feedback(text = '', tone = 'info') {
  $('feedback').textContent = text;
  $('feedback').dataset.tone = tone;
  $('feedback').hidden = !text;
}

async function api(op, data, query = {}) {
  let res;
  try {
    res = await fetch(
      '/api/admin?' + new URLSearchParams({ op, ...query }),
      data === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
    );
  } catch {
    throw new Error('网络连接失败，尚未确认操作结果。修改仍在编辑器中；请保留正文，联网后重新载入核对。');
  }
  const result = await res.json().catch(() => {
    throw new Error('服务器没有返回完整结果，请保留正文后重新载入核对。');
  });
  if (!res.ok) {
    const e = new Error(result.error || '操作未完成');
    e.status = res.status;
    throw e;
  }
  return result;
}

function handleError(e) {
  if (e.status === 401) {
    expired = true;
    $('loginPanel').hidden = false;
    $('workspace').hidden = true;
    $('logout').hidden = true;
    $('mediaStatus').hidden = true;
    $('loginHint').textContent = '登录已过期。当前编辑内容已保留，请登录后继续操作。';
    notice('请重新登录，当前修改不会被清空。');
    $('password').focus();
  } else if (current) {
    feedback(e.message + (e.status === 409 ? ' 可先复制正文，再重新载入最新版本。' : ''), 'error');
  } else {
    notice(e.message);
  }
}

function localDate(value, withSeconds = true) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, withSeconds ? 19 : 16);
}

function formatDisplayTime(value) {
  if (!value) return '';
  const iso = localDate(value, true);
  return iso ? iso.replace('T', ' ') + ' (UTC+8)' : '';
}

function countWords(text) {
  const cleaned = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  return (cleaned.match(/[\p{Script=Han}]|[\p{L}\p{N}]+/gu) || []).length;
}

function updateWordStats() {
  const words = countWords($('body').value);
  const mins = Math.max(1, Math.ceil(words / 300));
  $('wordStats').textContent = `${words} 字 · 约 ${mins} 分钟阅读`;
  $('savedAtLabel').textContent = current?.savedAt ? `上次保存：${formatDisplayTime(current.savedAt)}` : '';
}

function updateSlugPreview() {
  if (!current || current.kind === 'page') return;
  const custom = $('permalink').value.trim();
  const fallback = current.path.replace(/^src\/content\/blog\//, '').replace(/\/index\.mdx?$/, '').replace(/\.mdx?$/, '');
  const slug = custom || fallback;
  $('slugPreview').textContent = `公网访问路径：/posts/${slug}/${current.published && custom && custom !== current.slug ? '（修改已发布文章的自定义链接会改变原 URL）' : ''}`;
}

function updateCoverPreview() {
  const url = $('coverImage').value.trim();
  const show = /^(https?:\/\/|\/(?!\/))/.test(url);
  $('coverPreviewWrap').hidden = !show;
  $('clearCoverBtn').hidden = !url;
  if (show) $('coverPreview').src = url;
  else $('coverPreview').removeAttribute('src');
}

function renderMediaPill() {
  const pill = $('mediaStatus');
  pill.hidden = false;
  if (mediaConfig.enabled) {
    pill.dataset.ready = 'true';
    pill.textContent = 'R2 图床已就绪 · 支持粘贴传图';
    pill.title = '在正文或封面区直接 Ctrl / ⌘ + V 粘贴图片即可自动上传至 Cloudflare R2';
  } else {
    pill.dataset.ready = 'false';
    pill.textContent = 'R2 图床待配置';
    const missing = (mediaConfig.missingEnv || []).join('、');
    pill.title = missing ? `缺少环境变量：${missing}` : '请在服务端配置 Cloudflare R2 环境变量';
  }
}

function formState() {
  return Object.fromEntries(
    [
      'title', 'body', 'createdDate', 'date', 'updateDate',
      'tags', 'category', 'description', 'autoModified', 'comment', 'sidebar',
      'coverImage', 'cardVariant', 'permalink', 'accessPassword', 'accessHint', 'accessExcerpt',
      'scheduledAt',
    ].map(id => [id, $(id).type === 'checkbox' ? $(id).checked : $(id).value])
  );
}

function currentSlugForUpload() {
  if (!current) return 'post';
  return $('permalink').value.trim()
    || current.slug
    || current.path.replace(/^src\/(content\/blog|pages)\//, '').replace(/\/index\.mdx?$/, '').replace(/\.mdx?$/, '');
}

function recoveryKey(path) { return RECOVERY_PREFIX + path; }
function clearRecovery(path) {
  if (!path) return;
  try { localStorage.removeItem(recoveryKey(path)); } catch {}
  if (current?.path === path) { pendingRecovery = null; $('recoveryBanner').hidden = true; }
}
function saveRecoverySnapshot() {
  if (!current || current.deleted || !unsaved) return;
  try {
    localStorage.setItem(recoveryKey(current.path), JSON.stringify({
      savedAt: Date.now(),
      sha: current.sha || '',
      state: formState(),
    }));
  } catch {}
}
function checkRecoveryFor(doc) {
  pendingRecovery = null;
  $('recoveryBanner').hidden = true;
  if (!doc || doc.deleted) return;
  try {
    const raw = localStorage.getItem(recoveryKey(doc.path));
    if (!raw) return;
    const snap = JSON.parse(raw);
    if (!snap?.state || JSON.stringify(snap.state) === baseline) {
      localStorage.removeItem(recoveryKey(doc.path));
      return;
    }
    pendingRecovery = snap;
    $('recoveryText').textContent = `检测到本地未提交草稿（${formatDisplayTime(snap.savedAt)}），是否恢复？`;
    $('recoveryBanner').hidden = false;
  } catch {}
}

function renderState() {
  for (const id of ['new', 'refresh', 'logout']) $(id).disabled = !!busy;
  for (const el of $('entries').querySelectorAll('button')) el.disabled = !!busy;
  if (!current) return;

  const s = editorState(current, unsaved, busy);
  $('publication').textContent = s.publication;
  $('publication').dataset.state = s.lifecycle;
  $('dirty').textContent = s.work;
  $('stateHint').textContent = current.scheduled && current.scheduledAt
    ? `预约发布时间：${formatDisplayTime(current.scheduledAt)}。${s.hint}`
    : s.hint;

  $('editForm').setAttribute('aria-busy', String(!!busy));
  const lockInputs = !!busy || s.readOnly;
  for (const field of $('editForm').querySelectorAll('input,textarea,select,button')) {
    field.disabled = lockInputs;
  }
  // Keep view mode switcher & version history & copy usable when read-only (unless busy)
  for (const btn of $('viewModeBar').querySelectorAll('button')) btn.disabled = !!busy;
  $('copyBody').disabled = !!busy;
  $('openVersions').hidden = !current.sha;
  $('openVersions').disabled = !!busy;

  $('updateDate').disabled = lockInputs || $('autoModified').checked;

  $('saveDraft').hidden = s.readOnly;
  $('saveDraft').textContent = busy === '正在暂存…' ? '正在暂存…' : s.draftLabel;
  $('saveDraft').disabled = !s.canDraft;

  $('publish').hidden = s.readOnly;
  $('publish').textContent = busy === '正在发布…' ? '正在发布…' : s.publishLabel;
  $('publish').disabled = !s.canPublish || activeUploads > 0;

  $('scheduleBtn').hidden = !(current.kind === 'post' && !current.published && !current.deleted);
  $('scheduleBtn').textContent = current.scheduled ? '调整排期' : '定时发布';
  $('scheduleBtn').disabled = !!busy || (!s.canSchedule && !current.scheduled);

  $('cancelSchedule').hidden = !current.scheduled;
  $('cancelSchedule').disabled = !s.canCancelSchedule;

  $('withdraw').hidden = !current.published || current.kind !== 'post' || current.deleted;
  $('withdraw').disabled = !s.canWithdraw;

  $('discardDraft').hidden = !current.hasDraft || current.deleted;
  $('discardDraft').disabled = !s.canDiscard;

  $('delete').hidden = current.kind === 'page' || !current.sha || current.deleted;
  $('delete').disabled = !s.canDelete;

  $('restoreBtn').hidden = !current.deleted;
  $('restoreBtn').disabled = !s.canRestore;

  $('purgeBtn').hidden = !current.deleted;
  $('purgeBtn').disabled = !s.canPurge;

  $('reload').disabled = !!busy || !current.sha;
  $('viewLive').hidden = !current.published || current.deleted;
  if (current.publicUrl) $('viewLive').href = current.publicUrl;

  if (s.readOnly) $('scheduleBar').hidden = true;
}

function setBusy(value) { busy = value; renderState(); }

function edited() {
  if (!current || current.deleted) return;
  unsaved = JSON.stringify(formState()) !== baseline;
  feedback();
  notice('');
  updateWordStats();
  updateSlugPreview();
  updateCoverPreview();
  renderState();
  clearTimeout(recoveryTimer);
  if (unsaved) recoveryTimer = setTimeout(saveRecoverySnapshot, 500);
  else clearRecovery(current.path);
  if (viewMode !== 'edit') schedulePreview();
}

const mayLeave = () => !unsaved || confirm('当前修改尚未暂存。离开会丢失这些修改，确定离开吗？');

function renderSuggestions() {
  const catSet = new Set();
  const tagSet = new Set();
  for (const e of entries) {
    if (e.kind !== 'post') continue;
    if (Array.isArray(e.category) && e.category.length) catSet.add(e.category.join(' / '));
    for (const t of e.tags || []) tagSet.add(t);
  }
  const catBox = $('categorySuggestions');
  catBox.replaceChildren();
  for (const cat of [...catSet].sort((a, b) => a.localeCompare(b, 'zh')).slice(0, 12)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = cat;
    btn.onclick = () => {
      if ($('category').disabled) return;
      $('category').value = cat;
      edited();
    };
    catBox.append(btn);
  }
  const tagBox = $('tagSuggestions');
  tagBox.replaceChildren();
  for (const tag of [...tagSet].sort((a, b) => a.localeCompare(b, 'zh')).slice(0, 18)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '#' + tag;
    btn.onclick = () => {
      if ($('tags').disabled) return;
      const existing = $('tags').value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      if (!existing.includes(tag)) {
        existing.push(tag);
        $('tags').value = existing.join('，');
        edited();
      }
    };
    tagBox.append(btn);
  }
}

function renderStatsBar() {
  const bar = $('statsBar');
  const activeFilter = $('filter').value;
  const counts = {
    all: entries.length,
    post: entries.filter(e => e.kind === 'post' && e.published).length,
    pending: entries.filter(e => e.hasDraft).length,
    scheduled: entries.filter(e => e.scheduled).length,
    draft: entries.filter(e => e.kind === 'post' && !e.published && !e.scheduled).length,
    trash: trashEntries.length,
  };
  const items = [
    ['all', `全部 ${counts.all}`],
    ['post', `已发布 ${counts.post}`],
    ['pending', `待更新 ${counts.pending}`],
    ['scheduled', `定时 ${counts.scheduled}`],
    ['draft', `草稿 ${counts.draft}`],
    ['trash', `回收站${counts.trash ? ' ' + counts.trash : ''}`],
  ];
  bar.replaceChildren();
  for (const [val, label] of items) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'stat-chip';
    chip.textContent = label;
    chip.dataset.active = String(activeFilter === val);
    chip.onclick = async () => {
      $('filter').value = val;
      if (val === 'trash') await loadTrash();
      renderList();
    };
    bar.append(chip);
  }
}

function lifecycleLabel(e) {
  if (e.deleted) return '回收站';
  const prefix = e.kind === 'page' ? '页面 · ' : '';
  if (e.scheduled) return `${prefix}定时发布`;
  if (e.published) return `${prefix}${e.hasDraft ? '已发布 · 待更新' : '已发布'}`;
  return `${prefix}未发布草稿`;
}

function renderList() {
  renderStatsBar();
  const q = $('search').value.toLowerCase().trim();
  const filter = $('filter').value;
  const sort = $('sort').value;
  const source = filter === 'trash' ? trashEntries : entries;

  const shown = source.filter(e => {
    const haystack = [e.title, ...(e.tags || []), ...(e.category || [])].join(' ').toLowerCase();
    if (q && !haystack.includes(q)) return false;
    if (filter === 'trash') return true;
    return (
      filter === 'all'
      || (filter === 'page' && e.kind === 'page')
      || (filter === 'draft' && e.kind === 'post' && !e.published && !e.scheduled)
      || (filter === 'scheduled' && e.scheduled)
      || (filter === 'post' && e.kind === 'post' && e.published)
      || (filter === 'pending' && e.hasDraft)
    );
  });

  shown.sort((a, b) => {
    if (sort === 'title') {
      return (a.kind === 'page' ? 0 : 1) - (b.kind === 'page' ? 0 : 1) || a.title.localeCompare(b.title, 'zh');
    }
    if (sort === 'published') {
      const ta = Date.parse(a.date || a.savedAt || 0) || 0;
      const tb = Date.parse(b.date || b.savedAt || 0) || 0;
      return tb - ta || a.title.localeCompare(b.title, 'zh');
    }
    // Default: pages pinned or sorted by recent save
    const ta = Date.parse(a.savedAt || a.updateDate || a.date || 0) || 0;
    const tb = Date.parse(b.savedAt || b.updateDate || b.date || 0) || 0;
    return tb - ta || a.title.localeCompare(b.title, 'zh');
  });

  $('count').textContent = `${shown.length} 项内容`;
  $('entries').replaceChildren();
  for (const e of shown) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = e.title;
    button.disabled = !!busy;
    button.setAttribute('aria-current', String(current?.path === e.path && !!current?.deleted === !!e.deleted));
    const badge = document.createElement('small');
    const extra = e.scheduled && e.scheduledAt ? ` · ${localDate(e.scheduledAt, false).replace('T', ' ')}` : '';
    badge.textContent = lifecycleLabel(e) + extra;
    button.append(badge);
    button.onclick = () => open(e.path, { includeDeleted: !!e.deleted });
    $('entries').append(button);
  }
}

async function loadTrash({ silent = false } = {}) {
  try {
    trashEntries = (await api('trash-list')).entries || [];
    renderStatsBar();
  } catch (e) {
    if (!silent) handleError(e);
  }
}

async function refresh() {
  if (busy) return;
  setBusy('正在刷新列表…');
  $('listStatus').textContent = '正在读取最新内容…';
  try {
    const [listRes, trashRes] = await Promise.all([
      api('list'),
      api('trash-list').catch(() => ({ entries: [] })),
    ]);
    entries = listRes.entries || [];
    trashEntries = trashRes.entries || [];
    renderSuggestions();
    renderList();
    $('listStatus').textContent = '';
  } catch (e) {
    $('listStatus').textContent = '列表刷新失败';
    handleError(e);
  } finally {
    setBusy('');
  }
}

function display(doc) {
  current = doc;
  const page = doc.kind === 'page', m = doc.meta || {};
  $('empty').hidden = true;
  $('editForm').hidden = false;
  $('postFields').hidden = page;
  $('pageFields').hidden = !page;
  $('kind').textContent = page ? '独立页面' : '文章';
  $('title').value = m.title || '';
  $('body').value = doc.body || '';
  for (const key of ['createdDate', 'date', 'updateDate']) $(key).value = localDate(m[key]);
  $('autoModified').checked = true;
  $('tags').value = (m.tags || []).join('，');
  $('category').value = (m.category || []).join(' / ');
  $('description').value = m.description || '';
  $('comment').checked = m.comment === true;
  $('sidebar').checked = m.sidebar !== false;

  $('coverImage').value = m.image || '';
  $('cardVariant').value = m.cardVariant || 'plain';
  $('permalink').value = m.permalink || '';
  $('accessPassword').value = m.access?.password || '';
  $('accessHint').value = m.access?.hint || '';
  $('accessExcerpt').value = m.access?.excerpt || '';
  $('scheduledAt').value = doc.scheduled && doc.scheduledAt ? localDate(doc.scheduledAt, false) : '';
  $('scheduleBar').hidden = !doc.scheduled;

  $('pageHint').hidden = doc.path !== 'src/pages/about.mdx';
  baseline = JSON.stringify(formState());
  unsaved = false;
  feedback();
  notice('');
  updateWordStats();
  updateSlugPreview();
  updateCoverPreview();
  checkRecoveryFor(doc);
  renderList();
  renderState();
  if (viewMode !== 'edit') schedulePreview(true);
}

function updateEntry(doc) {
  entries = entries.filter(e => e.path !== doc.path);
  if (!doc.deleted) {
    entries.push({
      path: doc.path,
      slug: doc.slug,
      kind: doc.kind,
      title: doc.meta.title,
      published: doc.published,
      scheduled: doc.scheduled,
      scheduledAt: doc.scheduledAt,
      deleted: false,
      hasDraft: doc.hasDraft,
      savedAt: doc.savedAt,
      tags: doc.meta.tags || [],
      category: doc.meta.category || [],
      date: doc.meta.date || null,
      updateDate: doc.meta.updateDate || null,
    });
  }
  renderSuggestions();
}

async function open(path, { includeDeleted = false } = {}) {
  if (busy || !mayLeave()) return;
  feedback();
  setBusy('正在打开…');
  try {
    const query = includeDeleted ? { path, includeDeleted: '1' } : { path };
    display(await api('read', undefined, query));
  } catch (e) {
    handleError(e);
  } finally {
    setBusy('');
  }
}

function collectMeta() {
  const m = {
    title: $('title').value,
    tags: $('tags').value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
    category: $('category').value.split('/').map(s => s.trim()).filter(Boolean),
    description: $('description').value,
    comment: $('comment').checked,
    sidebar: $('sidebar').checked,
  };
  if (current?.kind === 'post') {
    m.image = $('coverImage').value.trim();
    m.cardVariant = $('cardVariant').value;
    m.permalink = $('permalink').value.trim();
    const pwd = $('accessPassword').value.trim();
    m.access = pwd
      ? { password: pwd, hint: $('accessHint').value.trim(), excerpt: $('accessExcerpt').value.trim() }
      : null;
    const sched = $('scheduledAt').value;
    if (sched) m.scheduledAt = sched + ':00+08:00';
  }
  for (const key of ['createdDate', 'date', 'updateDate']) {
    const v = $(key).value;
    m[key] = key === 'updateDate' && $('autoModified').checked
      ? ''
      : v === localDate(current.meta[key])
        ? (current.meta[key] || '')
        : v ? v + '+08:00' : '';
  }
  return m;
}

async function save(intent) {
  if (busy || !current || current.deleted) return;
  const effectiveIntent = intent === 'draft' && current.scheduled ? 'schedule' : intent;
  const s = editorState(current, unsaved);
  if (effectiveIntent === 'draft' && !s.canDraft) return;
  if (effectiveIntent === 'publish' && !s.canPublish) return;
  if (effectiveIntent === 'schedule' && !current.scheduled && !s.canSchedule) return;

  if (effectiveIntent === 'publish' || effectiveIntent === 'schedule') {
    if (activeUploads > 0 || $('body').value.includes('](uploading://')) {
      feedback('仍有图片正在上传中，请等待上传完成后再发布。', 'error');
      return;
    }
    if (!$('title').value.trim()) {
      $('title').focus();
      feedback('发布前请填写标题。还没想好标题可以先暂存。', 'error');
      return;
    }
    if (!$('body').value.trim()) {
      $('body').focus();
      feedback('发布前请填写正文。内容还没写完可以先暂存。', 'error');
      return;
    }
  }
  if (effectiveIntent === 'schedule') {
    const sched = $('scheduledAt').value;
    if (!sched) {
      $('scheduleBar').hidden = false;
      $('scheduledAt').focus();
      feedback('请先选择未来的定时发布时间。', 'error');
      return;
    }
    if (Date.parse(sched + ':00+08:00') <= Date.now()) {
      $('scheduledAt').focus();
      feedback('定时发布时间必须晚于当前时间。', 'error');
      return;
    }
  }

  const input = {
    path: current.path,
    sha: current.sha,
    body: $('body').value,
    meta: collectMeta(),
    intent: effectiveIntent,
  };
  feedback();
  notice('');
  setBusy(effectiveIntent === 'draft' ? '正在暂存…' : effectiveIntent === 'schedule' ? '正在保存排期…' : '正在发布…');
  try {
    const doc = await api('save', input);
    clearRecovery(doc.path);
    updateEntry(doc);
    display(doc);
    const msg = effectiveIntent === 'draft'
      ? (doc.published ? '修改已暂存。线上仍展示上次发布的版本。' : '草稿已暂存，仅你在后台可见。')
      : effectiveIntent === 'schedule'
        ? `定时发布已排期：将在 ${formatDisplayTime(doc.scheduledAt)} 自动上线。`
        : '发布成功，线上已更新。';
    feedback(msg, 'success');
  } catch (e) {
    handleError(e);
  } finally {
    setBusy('');
  }
}

async function transition(op) {
  if (busy || !current) return;
  if (['withdraw', 'discard-draft', 'cancel-schedule'].includes(op) && unsaved) {
    feedback('请先暂存当前修改，再进行此操作。');
    return;
  }
  const messages = {
    withdraw: '撤回后访客将无法访问这篇文章。内容和暂存修改会保留为草稿，确定撤回？',
    'discard-draft': '放弃已暂存的修改，恢复上次发布的内容？线上版本不会改变。',
    'cancel-schedule': '取消定时发布排期？文章会安全退回为“未发布草稿”。',
    delete: `确定删除“${current.meta.title}”吗？${current.published ? '文章会立即从公网下线并移入回收站。' : '文章会移入回收站，可随时恢复。'}${unsaved ? '当前未保存的修改也会丢失。' : ''}`,
    restore: `将“${current.meta.title}”从回收站恢复为未发布草稿？恢复后不会直接上线，你可以继续编辑。`,
    purge: `⚠️ 确定要彻底删除“${current.meta.title}”吗？此操作无法撤销，文章记录将从数据库永久清除！`,
  };
  if (!confirm(messages[op])) return;
  feedback();
  const busyText = {
    delete: '正在删除…',
    withdraw: '正在撤回…',
    'discard-draft': '正在恢复线上版本…',
    'cancel-schedule': '正在取消排期…',
    restore: '正在恢复为草稿…',
    purge: '正在彻底删除…',
  }[op];
  setBusy(busyText);
  try {
    const doc = await api(op, { path: current.path, sha: current.sha });
    if (op === 'delete') {
      clearRecovery(current.path);
      entries = entries.filter(e => e.path !== current.path);
      current = null; baseline = ''; unsaved = false;
      $('editForm').hidden = true; $('empty').hidden = false;
      feedback();
      notice('文章已删除，已从公网移除。');
      await loadTrash({ silent: true });
      renderSuggestions();
      renderList();
    } else if (op === 'purge') {
      trashEntries = trashEntries.filter(e => e.path !== current.path);
      current = null; baseline = ''; unsaved = false;
      $('editForm').hidden = true; $('empty').hidden = false;
      feedback();
      notice('文章已从回收站彻底删除。');
      renderList();
    } else if (op === 'restore') {
      trashEntries = trashEntries.filter(e => e.path !== doc.path);
      if ($('filter').value === 'trash') $('filter').value = 'draft';
      updateEntry(doc);
      display(doc);
      feedback('已从回收站恢复为未发布草稿，可随时编辑或发布。', 'success');
    } else {
      clearRecovery(doc.path);
      updateEntry(doc);
      display(doc);
      const msg = op === 'withdraw'
        ? '已撤回发布，内容保留为草稿。'
        : op === 'cancel-schedule'
          ? '已取消定时发布，文章已退回为未发布草稿。'
          : '已放弃暂存修改，当前内容与线上一致。';
      feedback(msg, 'success');
    }
  } catch (e) {
    handleError(e);
  } finally {
    setBusy('');
  }
}

// --- Image Upload (Paste / Drop / Button) to Cloudflare R2 ---
function updateUploadProgress() {
  const el = $('uploadProgress');
  if (activeUploads > 0) {
    el.hidden = false;
    el.textContent = `正在上传图片到 R2 (${activeUploads})…`;
  } else {
    el.hidden = true;
    el.textContent = '';
  }
  renderState();
}

async function uploadFilesIntoBody(files) {
  if (!files.length || !current || current.deleted || busy) return;
  const textarea = $('body');
  const slug = currentSlugForUpload();
  let uploadedCount = 0;

  for (const file of files) {
    const token = `uploading://${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const displayName = (file.name || 'image.png').replace(/[\r\n\[\]()]+/g, '');
    const placeholder = `![正在上传 ${displayName}…](${token})`;
    const needsNewline = textarea.selectionStart > 0 && textarea.value[textarea.selectionStart - 1] !== '\n';
    insertTextAtCursor(textarea, (needsNewline ? '\n' : '') + placeholder + '\n');
    edited();

    activeUploads++;
    updateUploadProgress();
    try {
      const result = await uploadImageFile(file, { slug, alt: '' });
      replacePlaceholderInTextarea(textarea, placeholder, result.markdown);
      uploadedCount++;
    } catch (e) {
      replacePlaceholderInTextarea(textarea, placeholder + '\n', '') || replacePlaceholderInTextarea(textarea, placeholder, '');
      handleError(e);
    } finally {
      activeUploads = Math.max(0, activeUploads - 1);
      updateUploadProgress();
    }
  }
  if (uploadedCount > 0) {
    feedback(`已上传 ${uploadedCount} 张图片至 Cloudflare R2 并自动插入正文。`, 'success');
  }
}

async function uploadFileAsCover(file) {
  if (!file || !current || current.deleted || current.kind !== 'post' || busy) return;
  activeUploads++;
  updateUploadProgress();
  try {
    const result = await uploadImageFile(file, { slug: currentSlugForUpload() + '-cover' });
    $('coverImage').value = result.url;
    edited();
    feedback('封面图已上传至 Cloudflare R2。', 'success');
  } catch (e) {
    handleError(e);
  } finally {
    activeUploads = Math.max(0, activeUploads - 1);
    updateUploadProgress();
  }
}

// Body paste & drag-drop
$('body').addEventListener('paste', event => {
  if (!current || current.deleted || busy) return;
  const files = extractImageFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  uploadFilesIntoBody(files);
});

let bodyDragDepth = 0;
$('bodyWrap').addEventListener('dragenter', event => {
  if (!current || current.deleted || busy) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  bodyDragDepth++;
  $('bodyWrap').classList.add('drag-over');
  $('dropOverlay').hidden = false;
});
$('bodyWrap').addEventListener('dragover', event => {
  if (!current || current.deleted || busy) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
});
$('bodyWrap').addEventListener('dragleave', () => {
  bodyDragDepth = Math.max(0, bodyDragDepth - 1);
  if (bodyDragDepth === 0) {
    $('bodyWrap').classList.remove('drag-over');
    $('dropOverlay').hidden = true;
  }
});
$('bodyWrap').addEventListener('drop', event => {
  bodyDragDepth = 0;
  $('bodyWrap').classList.remove('drag-over');
  $('dropOverlay').hidden = true;
  if (!current || current.deleted || busy) return;
  const files = extractImageFiles(event.dataTransfer);
  if (!files.length) return;
  event.preventDefault();
  uploadFilesIntoBody(files);
});

$('uploadBodyImageBtn').onclick = () => $('bodyImageInput').click();
$('bodyImageInput').onchange = e => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (files.length) uploadFilesIntoBody(files);
};

// Cover image paste, drop & button
$('coverBox').addEventListener('paste', event => {
  if (!current || current.deleted || busy) return;
  const files = extractImageFiles(event.clipboardData);
  if (!files.length) return;
  event.preventDefault();
  uploadFileAsCover(files[0]);
});
$('coverBox').addEventListener('dragover', event => {
  if (!current || current.deleted || busy) return;
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  $('coverBox').classList.add('drag-over');
});
$('coverBox').addEventListener('dragleave', () => $('coverBox').classList.remove('drag-over'));
$('coverBox').addEventListener('drop', event => {
  $('coverBox').classList.remove('drag-over');
  if (!current || current.deleted || busy) return;
  const files = extractImageFiles(event.dataTransfer);
  if (!files.length) return;
  event.preventDefault();
  uploadFileAsCover(files[0]);
});
$('uploadCoverBtn').onclick = () => $('coverFileInput').click();
$('coverFileInput').onchange = e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (file) uploadFileAsCover(file);
};
$('clearCoverBtn').onclick = () => {
  $('coverImage').value = '';
  edited();
};

// --- Live Markdown Preview ---
function setViewMode(mode) {
  viewMode = mode;
  $('editorPane').dataset.mode = mode;
  $('bodyWrap').hidden = mode === 'preview';
  $('previewPane').hidden = mode === 'edit';
  for (const btn of $('viewModeBar').querySelectorAll('button')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
  }
  if (mode !== 'edit') schedulePreview(true);
}

function schedulePreview(immediate = false) {
  clearTimeout(previewTimer);
  const run = async () => {
    const reqId = ++previewReqId;
    const body = $('body').value;
    if (!body.trim()) {
      $('previewStatus').textContent = '空白正文';
      $('previewContent').innerHTML = '';
      return;
    }
    $('previewStatus').textContent = '正在渲染预览…';
    try {
      const res = await api('preview', { body });
      if (reqId !== previewReqId) return;
      $('previewStatus').textContent = `渲染结果与线上引擎一致 · ${res.wordCount} 字`;
      $('previewContent').innerHTML = res.html;
    } catch (e) {
      if (reqId !== previewReqId) return;
      $('previewStatus').textContent = '预览渲染失败：' + e.message;
    }
  };
  if (immediate) run();
  else previewTimer = setTimeout(run, 350);
}

$('viewModeBar').addEventListener('click', e => {
  const btn = e.target.closest('button[data-mode]');
  if (btn) setViewMode(btn.dataset.mode);
});

// --- Schedule Presets ---
function applySchedulePreset(preset) {
  const now = new Date();
  let target;
  if (preset === '1h') {
    target = new Date(now.getTime() + 3600_000);
  } else {
    const bjNow = new Date(now.getTime() + 8 * 3600_000);
    const tomorrow = new Date(Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() + 1));
    const hour = preset === 'tomorrow9' ? 9 : 20;
    target = new Date(tomorrow.getTime() + (hour - 8) * 3600_000);
  }
  $('scheduledAt').value = localDate(target, false);
  edited();
}

$('scheduleBtn').onclick = () => {
  $('scheduleBar').hidden = false;
  if (!$('scheduledAt').value) applySchedulePreset('tomorrow9');
  $('scheduledAt').focus();
};
$('closeScheduleBar').onclick = () => {
  if (!current?.scheduled) {
    $('scheduleBar').hidden = true;
    if ($('scheduledAt').value) { $('scheduledAt').value = ''; edited(); }
  }
};
$('confirmSchedule').onclick = () => save('schedule');
$('scheduleBar').addEventListener('click', e => {
  const btn = e.target.closest('button[data-preset]');
  if (btn) applySchedulePreset(btn.dataset.preset);
});

// --- Version History Dialog ---
const lifecycleNames = {
  new: '新文章',
  draft: '草稿',
  scheduled: '定时发布',
  published: '已发布',
  published_pending: '已发布 · 待更新',
  trashed: '回收站',
};

async function openVersionsDialog() {
  if (!current?.sha || busy) return;
  selectedVersionSnapshot = null;
  $('loadVersionBtn').disabled = true;
  $('versionMeta').textContent = '正在加载历史版本…';
  $('versionContent').textContent = '';
  $('versionsList').replaceChildren();
  $('versionsDialog').showModal();
  try {
    const { versions } = await api('versions', undefined, { path: current.path, limit: '30' });
    if (!versions.length) {
      $('versionMeta').textContent = '暂无历史版本记录。';
      return;
    }
    $('versionMeta').textContent = `共找到 ${versions.length} 个历史快照，点击左侧查看详情。`;
    for (const v of versions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = v.title || '未命名文章';
      const meta = document.createElement('small');
      meta.textContent = `${formatDisplayTime(v.recordedAt)} · ${lifecycleNames[v.lifecycle] || v.lifecycle} · ${v.wordCount} 字`;
      btn.append(meta);
      btn.onclick = async () => {
        for (const b of $('versionsList').querySelectorAll('button')) b.setAttribute('aria-current', 'false');
        btn.setAttribute('aria-current', 'true');
        $('versionMeta').textContent = '正在读取快照内容…';
        $('loadVersionBtn').disabled = true;
        try {
          const snap = await api('version-read', undefined, { path: current.path, id: String(v.id) });
          selectedVersionSnapshot = snap;
          $('versionMeta').textContent = `版本 #${snap.id} · 记录于 ${formatDisplayTime(snap.recordedAt)} · 标题：${snap.meta?.title || ''}`;
          $('versionContent').textContent = snap.body || '（空白正文）';
          $('loadVersionBtn').disabled = !!current.deleted;
        } catch (err) {
          $('versionMeta').textContent = '读取快照失败：' + err.message;
        }
      };
      $('versionsList').append(btn);
    }
  } catch (e) {
    $('versionMeta').textContent = '加载失败：' + e.message;
  }
}

$('openVersions').onclick = openVersionsDialog;
$('closeVersions').onclick = () => $('versionsDialog').close();
$('loadVersionBtn').onclick = () => {
  if (!selectedVersionSnapshot || !current || current.deleted) return;
  if (!confirm('将该历史版本的标题与正文载入当前编辑区？（不会直接覆盖线上，你可以核对后再暂存或发布）')) return;
  $('title').value = selectedVersionSnapshot.meta?.title || $('title').value;
  $('body').value = selectedVersionSnapshot.body || '';
  if (current.kind === 'post') {
    if (Array.isArray(selectedVersionSnapshot.meta?.tags)) $('tags').value = selectedVersionSnapshot.meta.tags.join('，');
    if (Array.isArray(selectedVersionSnapshot.meta?.category)) $('category').value = selectedVersionSnapshot.meta.category.join(' / ');
    if (typeof selectedVersionSnapshot.meta?.image === 'string') $('coverImage').value = selectedVersionSnapshot.meta.image;
  }
  $('versionsDialog').close();
  edited();
  feedback(`已将历史版本 #${selectedVersionSnapshot.id} 载入编辑区，请核对后暂存或发布。`, 'info');
};

// --- Local Recovery Banner ---
$('applyRecovery').onclick = () => {
  if (!pendingRecovery?.state || !current || current.deleted) return;
  for (const [id, val] of Object.entries(pendingRecovery.state)) {
    const el = $(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!val;
    else el.value = val;
  }
  $('recoveryBanner').hidden = true;
  pendingRecovery = null;
  edited();
  feedback('已恢复本地草稿内容，请确认后点击暂存或发布。', 'info');
};
$('dismissRecovery').onclick = () => { if (current) clearRecovery(current.path); };

// --- Media Status Hint ---
$('mediaStatus').onclick = () => {
  if (mediaConfig.enabled) return;
  const missing = (mediaConfig.missingEnv || []).join('、');
  alert(`尚未完成 Cloudflare R2 图床配置。\n\n请在 Vercel 环境变量（或本地 .env）中添加：\n${missing || 'R2_ACCOUNT_ID、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY、R2_BUCKET_NAME、R2_PUBLIC_URL'}\n\n配置完成后重新部署即可在编辑器直接 Ctrl+V 粘贴上传图片。`);
};

// --- Auth, Navigation & Events ---
async function initSession() {
  const res = await api('session');
  if (res.media) mediaConfig = res.media;
  renderMediaPill();
  $('loginPanel').hidden = true;
  $('workspace').hidden = false;
  $('logout').hidden = false;
  await refresh();
}

$('loginForm').onsubmit = async e => {
  e.preventDefault();
  e.submitter.disabled = true;
  try {
    await api('login', { password: $('password').value });
    $('password').value = '';
    const sessionRes = await api('session').catch(() => ({}));
    if (sessionRes.media) mediaConfig = sessionRes.media;
    renderMediaPill();
    $('loginPanel').hidden = true;
    $('workspace').hidden = false;
    $('logout').hidden = false;
    notice('');
    const resumed = expired;
    expired = false;
    await refresh();
    if (resumed && current) feedback('已重新登录，修改已保留。请继续暂存或发布。');
  } catch (err) {
    notice(err.message);
  } finally {
    e.submitter.disabled = false;
  }
};

$('logout').onclick = async () => {
  if (busy || !mayLeave()) return;
  setBusy('正在退出…');
  try {
    await api('logout', {});
    unsaved = false; busy = ''; location.reload();
  } catch (e) {
    handleError(e); setBusy('');
  }
};

$('refresh').onclick = refresh;
$('search').oninput = renderList;
$('filter').onchange = async () => {
  if ($('filter').value === 'trash') await loadTrash();
  renderList();
};
$('sort').onchange = renderList;

$('new').onclick = () => {
  if (busy || !mayLeave()) return;
  if ($('filter').value === 'trash') $('filter').value = 'all';
  display({
    kind: 'post',
    path: `src/content/blog/post-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.md`,
    sha: '',
    published: false,
    scheduled: false,
    deleted: false,
    hasDraft: false,
    meta: { title: '', tags: [], category: [], cardVariant: 'plain' },
    body: '',
  });
  $('title').focus();
};

$('editForm').oninput = () => { if (!busy) edited(); };
$('editForm').onchange = () => { if (!busy) edited(); };
$('editForm').onsubmit = e => e.preventDefault();
$('saveDraft').onclick = () => save('draft');
$('publish').onclick = () => save('publish');
$('reload').onclick = () => current && open(current.path, { includeDeleted: !!current.deleted });

for (const [id, op] of [
  ['withdraw', 'withdraw'],
  ['discardDraft', 'discard-draft'],
  ['cancelSchedule', 'cancel-schedule'],
  ['delete', 'delete'],
  ['restoreBtn', 'restore'],
  ['purgeBtn', 'purge'],
]) {
  $(id).onclick = () => transition(op);
}

$('copyBody').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('body').value);
    feedback('正文已复制，可以保留后再重新载入。');
  } catch {
    feedback('复制失败，请选中正文后手动复制。', 'error');
  }
};

window.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && current && !current.deleted && !expired) {
    e.preventDefault();
    save('draft');
  }
});

window.addEventListener('beforeunload', e => {
  if (unsaved || busy || activeUploads > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

initSession().catch(e => { if (e.status !== 401) notice(e.message); });
