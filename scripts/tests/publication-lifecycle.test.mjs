import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../cloud-admin-handler.js';
import {session} from '../cloud-admin-core.js';

test('published version stays live through private drafts, discard, withdrawal and republishing',async()=>{
 const originalFetch=globalThis.fetch,records=new Map();
 process.env.BLOG_SESSION_SECRET='s'.repeat(40);process.env.BLOG_ADMIN_PASSWORD_HASH='salt:hash';process.env.BLOG_DATABASE_URL='https://test.invalid';process.env.BLOG_DATABASE_SECRET='test';
 globalThis.fetch=async(url,options)=>{
  const q=new URL(url).searchParams,path=q.get('path')?.slice(3),version=q.get('version')?.slice(3);
  if(options.method==='POST'){const record=JSON.parse(options.body);records.set(record.path,record);return {ok:true,json:async()=>[record]};}
  if(options.method==='PATCH'){const old=records.get(path);if(!old||old.deleted||old.version!==version)return {ok:true,json:async()=>[]};const record={...old,...JSON.parse(options.body)};records.set(path,record);return {ok:true,json:async()=>[record]};}
  return {ok:true,json:async()=>[...records.values()].filter(r=>(!path||r.path===path)&&!r.deleted)};
 };
 const request=async(op,input,query={})=>{
  const response={setHeader(){},end(text){this.body=JSON.parse(text);}};
  await handler({method:input?'POST':'GET',url:'/api/admin?'+new URLSearchParams({op,...query}),body:input,headers:{origin:'https://blog.anriri.pp.ua','content-type':'application/json',cookie:'__Host-blog-admin='+session(process.env.BLOG_SESSION_SECRET)}},response);
  return response;
 };
 const save=async(input)=>{const r=await request('save',input);assert.equal(r.statusCode,200,JSON.stringify(r.body));return r.body;};
 try{
  const path='src/content/blog/lifecycle.md';
  let doc=await save({path,sha:'',intent:'draft',body:'First',meta:{title:'Test',tags:[],category:[]}});
  assert.equal(doc.published,false);assert.equal(doc.meta.date,undefined);
  doc=await save({...doc,intent:'publish'});assert.equal(doc.published,true);const firstDate=doc.meta.date;
  const live=records.get(path);const source=live.source,html=live.html,date=live.meta.updateDate;
  const publishedVersion=doc.sha;
  doc=await save({...doc,intent:'draft',body:'Private changes',meta:{...doc.meta,updateDate:''}});
  assert.equal(doc.published,true);assert.equal(doc.hasDraft,true);assert.equal(doc.body,'Private changes');
  assert.equal(records.get(path).source,source);assert.equal(records.get(path).html,html);assert.equal(records.get(path).meta.updateDate,date);
  assert.equal((await request('read',null,{path})).body.body,'Private changes');
  assert.equal((await request('list')).body.entries[0].hasDraft,true);
  assert.equal((await request('save',{...doc,sha:publishedVersion,intent:'publish'})).statusCode,409);
  doc=await save({...doc,intent:'publish'});assert.equal(doc.hasDraft,false);assert.ok(records.get(path).html.includes('Private changes'));assert.equal(doc.meta.date,firstDate);
  doc=await save({...doc,intent:'draft',body:'Discard this'});
  doc=(await request('discard-draft',{path,sha:doc.sha})).body;assert.equal(doc.body,'Private changes');assert.equal(doc.hasDraft,false);
  doc=await save({...doc,intent:'draft',body:'Keep after withdrawal'});
  doc=(await request('withdraw',{path,sha:doc.sha})).body;assert.equal(doc.published,false);assert.equal(doc.body,'Keep after withdrawal');assert.equal(records.get(path).meta.draft,true);
  doc=await save({...doc,intent:'publish'});assert.equal(doc.meta.date,firstDate);assert.equal(doc.published,true);
  assert.equal((await request('save',{...doc,intent:'publish',body:''})).statusCode,400);
  await request('delete',{path,sha:doc.sha});assert.equal((await request('read',null,{path})).statusCode,404);
  const pagePath='src/pages/about.mdx';
  records.set(pagePath,{path:pagePath,version:'page-v1',kind:'page',source:'---\ntitle: About\ncomment: true\nsidebar: true\n---\n<!-- 三色团子入口 -->\nOnline',meta:{title:'About',comment:true,sidebar:true},html:'Online'});
  let about=(await request('read',null,{path:pagePath})).body;
  about=await save({...about,intent:'draft',body:'Unfinished',meta:{...about.meta,comment:false,sidebar:false}});
  assert.equal(about.hasDraft,true);assert.equal(records.get(pagePath).html,'Online');assert.equal(records.get(pagePath).meta.comment,true);
  assert.equal((await request('save',{...about,intent:'publish'})).statusCode,400);
  assert.equal((await request('withdraw',{path:pagePath,sha:about.sha})).statusCode,400);
  about=await save({...about,intent:'publish',body:'<!-- 三色团子入口 -->\nUpdated About'});
  assert.equal(about.hasDraft,false);assert.equal(records.get(pagePath).meta.comment,false);assert.equal(records.get(pagePath).meta.sidebar,false);
 }finally{globalThis.fetch=originalFetch;delete process.env.BLOG_DATABASE_SECRET;}
});

test('extended lifecycle supports scheduled publishing, trash restore/purge, versions, cover/permalink, and preview',async()=>{
 const originalFetch=globalThis.fetch,records=new Map(),versions=[];
 let versionSeq=0;
 process.env.BLOG_SESSION_SECRET='s'.repeat(40);process.env.BLOG_ADMIN_PASSWORD_HASH='salt:hash';process.env.BLOG_DATABASE_URL='https://test.invalid';process.env.BLOG_DATABASE_SECRET='test';
 globalThis.fetch=async(url,options)=>{
  const u=new URL(url),q=u.searchParams,isVersions=u.pathname.endsWith('/blog_document_versions');
  const path=q.get('path')?.slice(3),version=q.get('version')?.slice(3),deletedFilter=q.get('deleted');
  if(isVersions){
   const idFilter=q.get('id')?.slice(3);
   const matched=versions.filter(v=>v.path===path&&(!idFilter||String(v.id)===idFilter)).reverse();
   return {ok:true,json:async()=>matched};
  }
  if(options.method==='POST'){
   const record={deleted:false,...JSON.parse(options.body)};
   records.set(record.path,record);
   versions.push({id:++versionSeq,path:record.path,version:record.version,recorded_at:record.saved_at,snapshot:structuredClone(record)});
   return {ok:true,json:async()=>[record]};
  }
  if(options.method==='PATCH'){
   const old=records.get(path);
   const wantDeleted=deletedFilter==='eq.true';
   if(!old||Boolean(old.deleted)!==wantDeleted||old.version!==version)return {ok:true,json:async()=>[]};
   const record={...old,...JSON.parse(options.body)};
   records.set(path,record);
   versions.push({id:++versionSeq,path:record.path,version:record.version,recorded_at:record.saved_at,snapshot:structuredClone(record)});
   return {ok:true,json:async()=>[record]};
  }
  if(options.method==='DELETE'){
   const old=records.get(path);
   if(!old||!old.deleted||old.version!==version)return {ok:true,json:async()=>[]};
   records.delete(path);
   return {ok:true,json:async()=>[old]};
  }
  const filtered=[...records.values()].filter(r=>(!path||r.path===path)&&(deletedFilter==='eq.true'?r.deleted:deletedFilter==='eq.false'?!r.deleted:true));
  return {ok:true,json:async()=>filtered};
 };
 const request=async(op,input,query={})=>{
  const response={setHeader(){},end(text){this.body=JSON.parse(text);}};
  await handler({method:input?'POST':'GET',url:'/api/admin?'+new URLSearchParams({op,...query}),body:input,headers:{origin:'https://blog.anriri.pp.ua','content-type':'application/json',cookie:'__Host-blog-admin='+session(process.env.BLOG_SESSION_SECRET)}},response);
  return response;
 };
 try{
  const path='src/content/blog/extended.md';
  const future='2099-06-01T09:00:00+08:00';
  // Uploading placeholder blocks publish/schedule
  assert.equal((await request('save',{path,sha:'',intent:'publish',body:'![正在上传](uploading://123)',meta:{title:'Test',tags:[],category:[]}})).statusCode,400);
  // Past schedule rejected
  assert.equal((await request('save',{path,sha:'',intent:'schedule',body:'Hello',meta:{title:'Test',tags:[],category:[],scheduledAt:'2020-01-01T00:00:00+08:00'}})).statusCode,400);
  // Valid scheduled publish with cover image, cardVariant, and custom permalink
  let doc=(await request('save',{path,sha:'',intent:'schedule',body:'Scheduled body',meta:{title:'Scheduled Post',tags:['计划'],category:['随笔'],scheduledAt:future,image:'https://img.anriri.pp.ua/blog/cover.webp',cardVariant:'full',permalink:'my-custom-slug'}})).body;
  assert.equal(doc.scheduled,true);assert.equal(doc.published,false);assert.equal(doc.lifecycle,'scheduled');
  assert.equal(doc.slug,'my-custom-slug');assert.equal(doc.meta.image,'https://img.anriri.pp.ua/blog/cover.webp');assert.equal(doc.meta.cardVariant,'full');
  // Cancel schedule -> draft
  doc=(await request('cancel-schedule',{path,sha:doc.sha})).body;
  assert.equal(doc.scheduled,false);assert.equal(doc.published,false);assert.equal(doc.lifecycle,'draft');
  // Immediate publish
  doc=(await request('save',{...doc,intent:'publish',body:'Live now'})).body;
  assert.equal(doc.published,true);assert.equal(doc.publicUrl,'/posts/my-custom-slug/');
  // Soft delete -> appears in trash-list, hidden from list
  assert.equal((await request('delete',{path,sha:doc.sha})).statusCode,200);
  assert.equal((await request('list')).body.entries.length,0);
  const trash=(await request('trash-list')).body.entries;
  assert.equal(trash.length,1);assert.equal(trash[0].deleted,true);
  // Read from trash and restore -> safely returns as draft
  const trashedDoc=(await request('read',null,{path,includeDeleted:'1'})).body;
  assert.equal(trashedDoc.deleted,true);assert.equal(trashedDoc.lifecycle,'trashed');
  const restored=(await request('restore',{path,sha:trashedDoc.sha})).body;
  assert.equal(restored.deleted,false);assert.equal(restored.published,false);assert.equal(restored.lifecycle,'draft');
  // Version history lists snapshots & reads specific version
  const hist=(await request('versions',null,{path})).body.versions;
  assert.ok(hist.length>=4);
  const snap=(await request('version-read',null,{path,id:String(hist[hist.length-1].id)})).body;
  assert.equal(snap.body,'Scheduled body');
  // Preview sanitizes HTML
  const prev=(await request('preview',{body:'## Hi\n\n<script>alert(1)</script>'})).body;
  assert.ok(prev.html.includes('id="section-hi"'));assert.ok(!prev.html.includes('<script'));
  // Delete again and permanently purge
  assert.equal((await request('delete',{path,sha:restored.sha})).statusCode,200);
  const trashedAgain=(await request('read',null,{path,includeDeleted:'1'})).body;
  assert.equal((await request('purge',{path,sha:trashedAgain.sha})).statusCode,200);
  assert.equal((await request('read',null,{path,includeDeleted:'1'})).statusCode,404);
  // Session exposes media readiness
  const sess=(await request('session')).body;
  assert.equal(typeof sess.media.enabled,'boolean');
 }finally{globalThis.fetch=originalFetch;delete process.env.BLOG_DATABASE_SECRET;}
});
