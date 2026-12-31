import test from 'node:test';
import assert from 'node:assert/strict';
import { editorState } from '../../public/admin/editor-state.js';
test('new, saved draft, published and pending edits expose different actions',()=>{
 const fresh={kind:'post',sha:'',published:false};
 assert.equal(editorState(fresh,false).canPublish,false);
 assert.equal(editorState(fresh,true).draftLabel,'暂存草稿');
 assert.equal(editorState({...fresh,sha:'saved'},false).canPublish,true);
 const published={...fresh,sha:'saved',published:true};
 assert.equal(editorState(published,false).canPublish,false);
 assert.equal(editorState(published,true).work,'有未保存的修改');
 assert.equal(editorState(published,true).canWithdraw,false);
 assert.equal(editorState({...published,hasDraft:true},false).canPublish,true);
 assert.equal(editorState({...published,hasDraft:true},false).work,'修改已暂存，尚未发布');
 assert.equal(editorState({...published,kind:'page'},false).canWithdraw,false);
 for(const state of [fresh,published,{...published,hasDraft:true}]){
  const loading=editorState(state,true,'正在发布…');
  assert.equal(loading.canDraft,false);assert.equal(loading.canPublish,false);assert.equal(loading.canWithdraw,false);
 }
 const scheduled={...fresh,sha:'sched',published:false,scheduled:true,scheduledAt:'2099-01-01T00:00:00.000Z'};
 assert.equal(editorState(scheduled,false).lifecycle,'scheduled');
 assert.equal(editorState(scheduled,false).publication,'定时发布');
 assert.equal(editorState(scheduled,false).canCancelSchedule,true);
 assert.equal(editorState(scheduled,true).canCancelSchedule,false);
 assert.equal(editorState(scheduled,false).canPublish,true);

 const trashed={...fresh,sha:'trash',deleted:true,published:false};
 assert.equal(editorState(trashed,false).lifecycle,'trashed');
 assert.equal(editorState(trashed,false).readOnly,true);
 assert.equal(editorState(trashed,false).canRestore,true);
 assert.equal(editorState(trashed,false).canPurge,true);
 assert.equal(editorState(trashed,false).canPublish,false);
});
