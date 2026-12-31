export function editorState(doc, dirty, busy = '') {
  if (!doc) return null;
  const deleted = doc.deleted === true;
  const scheduled = !deleted && doc.scheduled === true;
  const published = !deleted && doc.published === true;
  const pending = published && !!doc.hasDraft;
  const fresh = !deleted && !doc.sha;
  const isPost = doc.kind === 'post';

  if (deleted) {
    return {
      lifecycle: 'trashed',
      publication: '回收站',
      work: busy || '文章已移入回收站，仅只读预览；恢复后将安全回到“未发布草稿”状态。',
      hint: '回收站中的文章已从公网下线。你可以恢复为草稿继续编辑，或彻底删除。',
      draftLabel: '暂存草稿',
      publishLabel: '发布文章',
      canDraft: false,
      canPublish: false,
      canSchedule: false,
      canCancelSchedule: false,
      canWithdraw: false,
      canDiscard: false,
      canDelete: false,
      canRestore: !busy,
      canPurge: !busy,
      readOnly: true,
    };
  }

  if (scheduled) {
    return {
      lifecycle: 'scheduled',
      publication: '定时发布',
      work: busy || (dirty ? '有未保存的修改' : '已排期，到点自动在公网发布'),
      hint: '定时发布到达设定时间后自动公开。你可以调整排期、立即发布，或取消排期退回草稿。',
      draftLabel: '保存排期修改',
      publishLabel: '立即发布',
      canDraft: dirty && !busy,
      canPublish: !busy,
      canSchedule: dirty && !busy,
      canCancelSchedule: !dirty && !busy,
      canWithdraw: false,
      canDiscard: false,
      canDelete: isPost && !busy,
      canRestore: false,
      canPurge: false,
      readOnly: false,
    };
  }

  return {
    lifecycle: published ? (pending ? 'published_pending' : 'published') : (fresh ? 'new' : 'draft'),
    publication: published ? (pending ? '已发布 · 待更新' : '已发布') : (fresh ? '新文章' : '未发布草稿'),
    work: busy || (dirty ? '有未保存的修改' : fresh ? '尚未保存' : pending ? '修改已暂存，尚未发布' : published ? '当前内容与线上一致' : '草稿已保存，尚未发布'),
    hint: published
      ? '暂存仅保存到后台，线上版本保持不变；发布更新才会替换线上内容。'
      : '暂存后只有你能在后台看到；发布或定时发布后访客才能访问。',
    draftLabel: published ? '暂存修改' : '暂存草稿',
    publishLabel: published ? '发布更新' : '发布文章',
    canDraft: dirty && !busy,
    canPublish: !busy && (dirty || pending || (!published && !fresh)),
    canSchedule: isPost && !published && !busy && (dirty || !fresh),
    canCancelSchedule: false,
    canWithdraw: published && isPost && !dirty && !busy,
    canDiscard: pending && !dirty && !busy,
    canDelete: isPost && !fresh && !busy,
    canRestore: false,
    canPurge: false,
    readOnly: false,
  };
}
