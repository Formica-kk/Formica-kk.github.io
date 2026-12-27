const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { JSDOM } = require('jsdom'), { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const ids = require('../idlogic.js'), { FieldMap } = require('../fieldmap.js');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const opts = { dateStr:'2026-08-25', tagKeys:[], tagDefs:[] };
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
async function until(fn) {
  for (let it=0; it<100; it++) { if (await fn()) return; await wait(10); }
  assert.fail('Timed out waiting for ' + String(fn));
}

async function fixture(t, ui = false) {
  const dom = new JSDOM(read('index.html'), {url:'https://example.test/',runScripts:'outside-only',pretendToBeVisual:true});
  const w = dom.window;
  t.after(() => w.close());
  w.indexedDB = new IDBFactory(); w.IDBKeyRange = IDBKeyRange;
  w.confirm = () => true;
  for (const file of ['idlogic.js','db.js','gps.js','sync.js']) w.eval(read(file));
  if (ui) {
    // Make the Leaflet viewport measurable in jsdom. No geolocation and no network.
    const div = w.document.querySelector('#fieldMap');
    Object.defineProperties(div, {clientWidth:{value:362},clientHeight:{value:442}});
    w.fetch = async () => { throw new Error('offline'); };
    Object.defineProperty(w.navigator,'onLine',{value:false});
    w.eval(read('leaflet.js')); w.eval(read('fieldmap.js')); w.eval(read('app.js'));
    await until(() => w.document.querySelector('#nextIdPreview').textContent !== '--');
    await wait(25);
  }
  return w;
}

test('full/short/no date, manual prefix and suffix, variable padding, no separators', () => {
  const basic = {...opts,seq:13};
  assert.equal(ids.formatSampleId(basic),'20260825-13');
  for(const separator of ['','-','_']) for(const date of ['full','short','none']) {
    const rules = {separator,date,digits:4};
    const stamp = date === 'none' ? '' : (date==='short' ? '260825' : '20260825') + separator;
    assert.equal(ids.formatSampleId({...basic,prefix:'TK-',tagKeys:['c'],tagDefs:[{key:'c',suffix:'C'}],rules}),'TK-'+stamp+'0013C');
  }
  assert.equal(ids.formatSampleId({...basic,rules:{digits:1,date:'none'}}),'13');
  assert.throws(() => ids.nextId([],{...opts,prefix:'=SUM'}));
});
test('manual sequence continues across days, deletion & reset, daily numbering unchanged', async t => {
  const db = (await fixture(t)).DB;
  await db.setSetting('id_rules',{mode:'manual'});
  const a = await db.recordPoint(opts,{}); assert.equal(a.seq,1);
  const tomorrow = {...opts,dateStr:'2026-08-26'};
  const b = await db.recordPoint(tomorrow,{}); assert.equal(b.seq,2);
  await db.deleteRecord(b.id);
  assert.equal((await db.candidate(tomorrow)).seq,3);
  await db.setSetting('next_number',1);
  assert.equal((await db.candidate(opts)).seq,2);
  assert.equal((await db.candidate(tomorrow)).seq,1);
  await db.setSetting('id_rules',{mode:'daily'});
  assert.equal((await db.candidate(tomorrow)).seq,1);
  assert.equal((await db.candidate(opts)).seq,2);
});
test('no date avoids collisions after midnight, including deleted sent records and edits',async t => {
  const db = (await fixture(t)).DB;
  await db.setSetting('id_rules',{date:'none'});
  const a = await db.recordPoint(opts,{});
  await db.reserveSentId(a.sample_id);
  await db.deleteRecord(a.id);
  const b = await db.recordPoint({...opts,dateStr:'2026-09-02'},{});
  assert.equal(b.sample_id,'02');
  assert.equal((await db.candidate(opts)).sample_id,'03');
  await assert.rejects(db.editUnique({...b,sample_id:'01'}),/使用済み/);
  assert.equal((await db.getRecord(b.id)).sample_id,'02');
});
test('number allocation and record are committed together across rapid saves',async t => {
  const db = (await fixture(t)).DB;
  await db.setSetting('id_rules',{mode:'manual',date:'none'});
  const all = await Promise.all(Array.from({length:10},()=>db.recordPoint(opts,{})));
  assert.equal(new Set(all.map(r=>r.sample_id)).size,10);
  assert.equal((await db.candidate(opts)).sample_id,'11');
});
test('tile coverage includes corners, clamps zoom, stops oversized work and deduplicates', () => {
  const area = FieldMap.plan({min:{x:256,y:256},max:{x:512,y:512}},5,1);
  assert.deepEqual([area.min,area.max,area.urls.length],[5,6,5]);
  assert(area.urls.some(s=>s.endsWith('/6/3/3.png')));
  assert.equal(new Set(area.urls).size,area.urls.length);
  const big=FieldMap.plan({min:{x:0,y:0},max:{x:1e7,y:1e7}},18,2);
  assert.equal(big.max,18); assert.equal(big.urls.length,241);
});
test('offline manual point without GPS: edit date/coords, validate, save, group, reopen/edit',async t=>{
  const w=await fixture(t,true), $=s=>w.document.querySelector(s);
  const input=(selector,value,event='input')=>{const el=$(selector);el.value=value;el.dispatchEvent(new w.Event(event));};
  input('#idMode','manual','change'); input('#idDate','none','change');input('#idDigits','4','change');
  input('#newPrefix','TK-'); $('#addPrefix').click();
  await until(()=>$('#prefixChoices button'));
  $('#prefixChoices button').click();
  input('#noteInput','GPS draft');
  $('[data-view=mapView]').click();
  await until(()=>$('#mapCount').textContent.includes('0件'));
  for(let n=1;n<=2;n++) {
    $('#startPick').click(); $('#confirmPick').click();
    await until(()=>!$('#pointModal').classList.contains('hidden'));
    input('#pointDate','2026-08-2'+n);
    input('#pointLat','91'); input('#pointLon','139.77');
    $('#savePoint').click(); assert.equal((await w.DB.getAllRecords()).length,n-1);
    input('#pointLat','35.68'); input('#pointNote','manual');$('#pointTags button').click();
    await until(()=>$('#pointId').textContent==='TK-000'+n+'C');
    $('#savePoint').click();
    await until(()=>$('#mapCount').textContent===n+'件・1地点');
  }
  assert.equal($('#noteInput').value,'GPS draft');
  const rec = (await w.DB.getAllRecords())[0];
  assert.equal(rec.point_source,'manual');assert.equal(rec.collection_date,'2026-08-21');
  assert.equal(rec.accuracy_m,null);assert.equal(rec.altitude,null);assert.equal(rec.synced,false);
  assert.equal(rec.sample_id,'TK-0001C');
  assert.equal($('.field-pin').textContent,'2');
  input('#mapFilter','2026-08-21','change');
  assert.equal($('#mapCount').textContent,'1件・1地点');
  $('.field-pin').click(); await until(()=>$('.map-pop button'));
  $('.map-pop button').click(); await until(()=>!$('#editModal').classList.contains('hidden'));
  input('#editNote','edited'); $('#editSaveBtn').click();
  await until(async()=> (await w.DB.getRecord(rec.id)).note==='edited');
  assert.equal($('#nextIdPreview').textContent,'TK-0003');
});
test('shell works without network and updating the app preserves map caches',async()=>{
  const listeners={}, names=['collector-app-shell-v3','collector-gsi-v1-abc','other-app'];
  const stored=new Set(),removed=[];
  const cache={addAll: async files=>{ for(const f of files) { const rel=new URL(f.url).pathname.slice(1);assert(read(rel||'index.html').length>0);stored.add(f.url); } },
    match:async key=>stored.has(key)?'offline':null};
  vm.runInNewContext(read('service-worker.js'),{URL,Request,Promise,Set,
    self:{registration:{scope:'https://example.test/'},clients:{claim:async()=>{}},skipWaiting:async()=>{},addEventListener:(k,fn)=>listeners[k]=fn},
    caches:{open:async()=>cache,keys:async()=>names,delete:async key=>removed.push(key)},
    fetch:async()=>{throw Error('unexpected network')}});
  let job;
  for(const k of ['install','activate']) { listeners[k]({waitUntil:p=>job=p});await job; }
  assert.deepEqual(removed,['collector-app-shell-v3']);
  for(const rel of ['','index.html','fieldmap.js','leaflet.js','leaflet.css','style.css','app.js','gps.js','idlogic.js','db.js','sync.js']) {
    job=null;
    listeners.fetch({request:new Request('https://example.test/'+rel),respondWith:p=>job=p});
    assert.equal(await job,'offline');
  }
});
