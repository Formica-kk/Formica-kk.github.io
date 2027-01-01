/**
 * app.js
 * 画面制御・GPS取得・記録/一覧/設定のイベントハンドラをまとめる。
 */
(function () {
  'use strict';

  // ---------------- 状態 ----------------
  let currentPosition = null; // { lat, lon, accuracy_m, altitude, altitude_accuracy_m, updated_at }
  let gpsState = { running: false, message: 'GPSは停止中です', fresh: false };
  let recording = false;
  let initialized = false;
  const gps = CollectorGps.create(navigator.geolocation, state => {
    currentPosition = state.position;
    gpsState = state;
    mapController?.updateGPS();
    renderGps();
  });
  let selectedTagKeys = new Set();
  let tagDefs = [];
  let lastRecordId = null; // undo用
  let editingRecordId = null;

  // ---------------- 共通ユーティリティ ----------------
  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return Array.from(document.querySelectorAll(sel)); }

  function toast(msg, ms = 2200) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function vibrate(pattern) {
    if (navigator.vibrate) navigator.vibrate(pattern);
  }

  async function getEffectiveDateStr() {
    const overrideEnabled = await DB.getSetting('date_override_enabled', false);
    if (overrideEnabled) {
      const val = await DB.getSetting('date_override_value', null);
      if (val) return val;
    }
    return IdLogic.todayLocalDateStr();
  }

  // ---------------- タブ切り替え ----------------
  function initTabs() {
    $all('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        $all('.tab-btn').forEach(b => b.classList.remove('active'));
        $all('.view').forEach(v => v.classList.remove('active'));
        btn.classList.add('active');
        $('#' + btn.dataset.view).classList.add('active');
        document.documentElement.scrollTop = 0; // タブは固定表示。切り替えたら先頭から見せる。
        if (btn.dataset.view === 'mapView') showMap().catch(e => toast('地図を表示できません　' + e.message));
        if (btn.dataset.view === 'listView') refreshListView();
        if (btn.dataset.view === 'settingsView') refreshSettingsView();
        if (btn.dataset.view === 'recordView') refreshNextIdPreview();
      });
    });
  }

  // ---------------- GPS ----------------
  function classifyAccuracy(acc) {
    if (acc == null) return { cls: '', label: '--' };
    if (acc <= 10) return { cls: 'good', label: `±${acc.toFixed(0)}m (良好)` };
    if (acc <= 30) return { cls: 'fair', label: `±${acc.toFixed(0)}m (普通)` };
    return { cls: 'poor', label: `±${acc.toFixed(0)}m (低精度)` };
  }

  function renderGps() {
    $('#gpsMessage').textContent = gpsState.message;
    const accEl = $('#gpsAccuracy');
    const badgeEl = $('#gpsBadge');
    const latEl = $('#gpsLat');
    const lonEl = $('#gpsLon');
    const altEl = $('#gpsAlt');
    const updEl = $('#gpsUpdated');

    if (!currentPosition) {
      accEl.textContent = gpsState.running ? '取得中…' : '停止中';
      badgeEl.textContent = '--';
      badgeEl.className = 'gps-badge';
      latEl.textContent = '--';
      lonEl.textContent = '--';
      altEl.textContent = '--';
      updEl.textContent = '最終更新: --';
      return;
    }
    const { cls, label } = classifyAccuracy(currentPosition.accuracy_m);
    accEl.textContent = label;
    badgeEl.textContent = cls === 'good' ? '良好' : cls === 'fair' ? '普通' : cls === 'poor' ? '低精度' : '--';
    badgeEl.className = 'gps-badge ' + cls;
    latEl.textContent = currentPosition.lat.toFixed(6);
    lonEl.textContent = currentPosition.lon.toFixed(6);
    altEl.textContent = currentPosition.altitude != null
      ? `${currentPosition.altitude.toFixed(1)} m (${currentPosition.altitude_accuracy_m == null ? '誤差不明' : `誤差±${currentPosition.altitude_accuracy_m.toFixed(0)}m`})`
      : '取得不可';
    const secondsAgo = Math.round((Date.now() - currentPosition.updated_at) / 1000);
    updEl.textContent = `最終更新: ${secondsAgo}秒前`;
    if (!gpsState.fresh) {
      badgeEl.textContent = '更新待ち';
      badgeEl.className = 'gps-badge poor';
    }
  }

  // ---------------- タグパネル ----------------
  async function loadTagDefs() {
    tagDefs = await DB.ensureDefaultTagDefs();
    tagDefs = await DB.getAllTagDefs();
  }

  function renderRecordTagPanelClean() {
    const container = $('#tagPanel');
    container.innerHTML = '';
    tagDefs.forEach(def => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tag-toggle' + (selectedTagKeys.has(def.key) ? ' on' : '');
      btn.textContent = `${def.label} (${def.suffix})`;
      btn.addEventListener('click', () => {
        if (selectedTagKeys.has(def.key)) selectedTagKeys.delete(def.key);
        else selectedTagKeys.add(def.key);
        renderRecordTagPanelClean();
        refreshNextIdPreview();
      });
      container.appendChild(btn);
    });
  }

  // ---------------- ID プレビュー ----------------
  let prefixes = [];
  let pointTags = new Set();
  let mapController;
  let previewVersion = 0;
  let manualVersion = 0;
  const idKeys = ['id_rules','id_prefix','id_presets','sent_ids','next_number'];

  function idOptions(dateStr, manual = false) {
    return { dateStr, prefix: $(manual ? '#pointPrefix' : '#prefixInput').value.trim(),
      tagKeys: Array.from(manual ? pointTags : selectedTagKeys), tagDefs };
  }

  async function refreshNextIdPreview() {
    const version = ++previewVersion;
    const opts = idOptions(await getEffectiveDateStr());
    const result = await DB.candidate(opts).catch(e => ({ sample_id: e.message }));
    if (version !== previewVersion) return;
    $('#nextIdPreview').textContent = $('#settingsId').textContent = result.sample_id;
    $('#skipWarning').hidden = !result.skipped;
  }

  async function previewPoint() {
    const version = ++manualVersion;
    const date = $('#pointDate').value;
    const result = date && await DB.candidate(idOptions(date, true)).catch(e => ({ sample_id:e.message }));
    if (version === manualVersion) $('#pointId').textContent = result ? result.sample_id : '採集日を指定してください';
  }

  function chip(container, label, action, active = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tag-toggle' + (active ? ' on' : '');
    button.textContent = label;
    button.onclick = action;
    $(container).appendChild(button);
  }

  function drawPrefixes() {
    for (const id of ['#prefixChoices','#pointChoices','#presetList']) $(id).replaceChildren();
    for (const prefix of prefixes) {
      chip('#prefixChoices', prefix, () => setPrefix(prefix), prefix === $('#prefixInput').value);
      chip('#pointChoices', prefix, () => { $('#pointPrefix').value = prefix; drawPrefixes(); previewPoint(); },
        prefix === $('#pointPrefix').value);
      chip('#presetList', prefix + ' ×', async () => {
        if (!confirm('候補「' + prefix + '」を削除しますか？')) return;
        prefixes = prefixes.filter(p => p !== prefix);
        await DB.setSetting('id_presets', prefixes);
        drawPrefixes();
      });
    }
  }

  function setPrefix(value) {
    $('#prefixInput').value = value;
    drawPrefixes();
    DB.setSetting('id_prefix', value);
    refreshNextIdPreview();
  }

  async function populateIdSettings() {
    const rules = IdLogic.normalizeRules(await DB.getSetting('id_rules'));
    $('#idDate').value = rules.date;
    $('#idSeparator').value = rules.separator;
    $('#idDigits').value = rules.digits;
    $('#idMode').value = rules.mode;
    $('#idSeparator').disabled = rules.date === 'none';
    $('#counterBox').hidden = rules.mode !== 'manual';
    $('#prefixInput').value = await DB.getSetting('id_prefix', '');
    prefixes = await DB.getSetting('id_presets', []);
    drawPrefixes();
    await refreshNextIdPreview();
  }

  function initIdControls() {
    $('#prefixInput').oninput = e => setPrefix(e.target.value);
    $('#clearPrefix').onclick = () => setPrefix('');
    $('#addPrefix').onclick = async () => {
      const value = $('#newPrefix').value.trim();
      if (!IdLogic.validId(value)) return toast('先頭文字を入力してください。先頭に = + - @ は使えません');
      if (prefixes.includes(value)) return toast('すでに登録されています');
      prefixes.push(value);
      await DB.setSetting('id_presets', prefixes);
      $('#newPrefix').value = '';
      drawPrefixes();
    };
    for (const el of $all('.id-card select')) el.onchange = async () => {
      const rules = { date:$('#idDate').value, separator:$('#idSeparator').value,
        digits:Number($('#idDigits').value), mode:$('#idMode').value };
      $('#idSeparator').disabled = rules.date === 'none';
      $('#counterBox').hidden = rules.mode !== 'manual';
      await DB.setSetting('id_rules', rules);
      refreshNextIdPreview();
    };
    $('#restartCounter').onclick = async () => {
      const n = $('#restartValue').valueAsNumber;
      if (!Number.isInteger(n) || !$('#restartValue').checkValidity()) return toast('1以上の整数を入力してください');
      if (!confirm('次の連番を ' + n + ' から始めますか？ 使用済みのIDは飛ばします。')) return;
      await DB.setSetting('next_number', n);
      await refreshNextIdPreview();
      toast('次のID　' + $('#nextIdPreview').textContent);
    };
  }

  // 手動登録はGPSの入力中のメモ、タグ、日付の固定設定を変えない。
  function drawPointTags() {
    $('#pointTags').replaceChildren();
    for (const def of tagDefs) chip('#pointTags', def.label + ' (' + def.suffix + ')', () => {
      if (pointTags.has(def.key)) pointTags.delete(def.key);
      else pointTags.add(def.key);
      drawPointTags();
      previewPoint();
    }, pointTags.has(def.key));
  }

  async function openPoint(lat, lon, resume) {
    $('#pointLat').value = lat.toFixed(6);
    $('#pointLon').value = lon.toFixed(6);
    if (!resume) {
      pointTags = new Set(selectedTagKeys);
      $('#pointDate').value = await getEffectiveDateStr();
      $('#pointPrefix').value = $('#prefixInput').value;
      $('#pointNote').value = '';
    }
    drawPointTags();
    drawPrefixes();
    previewPoint();
    $('#pointModal').classList.remove('hidden');
    $('#pointModal .modal-content').scrollTop = 0;
  }

  function initPointControls() {
    $('#pointDate').oninput = previewPoint;
    $('#pointPrefix').oninput = () => { drawPrefixes(); previewPoint(); };
    $('#backToMap').onclick = () => $('#pointModal').classList.add('hidden');
    $('#savePoint').onclick = async () => {
      if (recording) return;
      const date = $('#pointDate').value;
      const lat = $('#pointLat').valueAsNumber, lon = $('#pointLon').valueAsNumber;
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('採集日を確認してください');
      if (!validPoint(lat,lon)) return toast('緯度と経度の範囲を確認してください');
      recording = $('#savePoint').disabled = true;
      try {
        await saveRecord(idOptions(date,true), {lat,lon}, true);
        $('#pointModal').classList.add('hidden');
        mapController.saved(lat, lon, date);
      } catch (e) { toast(e.message || '保存できませんでした', 4000); }
      finally { recording = $('#savePoint').disabled = false; }
    };
  }

  function validPoint(lat,lon) {
    return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  }

  async function showMap() {
    if (!window.FieldMap || !window.L) return toast('オンラインでアプリを開き直して地図を読み込んでください',5000);
    if (!mapController) mapController = FieldMap.create({
      gps: () => gpsState.fresh ? currentPosition : null, openPoint, openEditModal, validPoint, toast
    });
    await mapController.show();
  }

  async function saveRecord(opts, position, manual) {
    const nowIso = new Date().toISOString();
    const result = await DB.recordPoint(opts, {
      lat: position.lat, lon: position.lon,
      accuracy_m: position.accuracy_m ?? null,
      altitude: position.altitude ?? null,
      altitude_accuracy_m: position.altitude_accuracy_m ?? null,
      point_source: manual ? 'manual' : 'gps',
      timestamp_iso: nowIso,
      note: $(manual ? '#pointNote' : '#noteInput').value.trim(),
      synced: false, created_at: nowIso, updated_at: nowIso,
    });
    lastRecordId = result.id;
    vibrate(80);
    toast('記録しました　' + result.sample_id);
    if (!manual) $('#noteInput').value = '';
    $('#lastRecordInfo').textContent = '直前の記録: ' + result.sample_id;
    $('#undoBtn').disabled = false;
    refreshNextIdPreview();
    maybeSyncInBackground();
  }

  async function doRecord() {
    if (recording || document.hidden) return;
    recording = true;
    $('#recordBtn').disabled = true;
    $('#recordBtn').textContent = '位置を確認中…';
    try {
      const position = await gps.getFresh();
      if (document.hidden) throw new Error('記録を中止しました。画面を開いて再度記録してください');
      await saveRecord(idOptions(await getEffectiveDateStr()), position, false);
    } catch (error) {
      toast(error.message || '保存できませんでした。もう一度お試しください', 5000);
    } finally {
      recording = false;
      $('#recordBtn').disabled = false;
      $('#recordBtn').textContent = '記録する';
    }
  }

  async function doUndo() {
    if (lastRecordId == null) {
      toast('取り消せる記録がありません');
      return;
    }
    const rec = await DB.getRecord(lastRecordId);
    if (!rec) {
      toast('対象の記録が見つかりません（既に編集・削除された可能性があります）');
      lastRecordId = null;
      $('#undoBtn').disabled = true;
      return;
    }
    if (!confirm(`直前の記録「${rec.sample_id}」を取り消します。よろしいですか？`)) return;
    await DB.deleteRecord(lastRecordId);
    toast(`取り消しました: ${rec.sample_id}`);
    lastRecordId = null;
    $('#undoBtn').disabled = true;
    $('#lastRecordInfo').textContent = 'まだ今日の記録はありません';
    await refreshNextIdPreview();
  }

  async function refreshLastRecordLabel() {
    const last = await DB.getLastRecord();
    if (!last) {
      lastRecordId = null;
      $('#undoBtn').disabled = true;
      $('#lastRecordInfo').textContent = '記録はありません';
    }
    if (last) {
      $('#lastRecordInfo').textContent = `直前の記録: ${last.sample_id}`;
      lastRecordId = last.id;
      $('#undoBtn').disabled = false;
    }
  }

  // ---------------- ネットワーク状態 / 同期 ----------------
  function renderNetStatus() {
    const el = $('#netStatus');
    if (navigator.onLine) {
      el.textContent = 'オンライン';
      el.className = 'net-status online';
    } else {
      el.textContent = 'オフライン';
      el.className = 'net-status offline';
    }
  }

  async function maybeSyncInBackground() {
    if (!navigator.onLine) return;
    const gasUrl = await Sync.getGasUrl();
    if (!gasUrl) return;
    Sync.syncAll().then(res => {
      if (res.ok && (res.sent > 0 || res.failed > 0)) {
        console.log('background sync', res);
      }
    });
  }

  window.addEventListener('online', () => {
    renderNetStatus();
    toast('オンラインになりました。同期します…');
    maybeSyncInBackground();
  });
  window.addEventListener('offline', renderNetStatus);

  // ---------------- 一覧画面 ----------------
  async function refreshListView() {
    const dateFilter = $('#listDateFilter').value;
    const all = dateFilter ? await DB.getRecordsByDate(dateFilter) : await DB.getAllRecords();
    all.sort((a, b) => b.id - a.id);
    const ul = $('#recordList');
    ul.innerHTML = '';
    if (all.length === 0) {
      ul.innerHTML = '<li style="text-align:center;color:#999;">記録がありません</li>';
    }
    for (const r of all) {
      const li = document.createElement('li');
      li.innerHTML = `
        <span class="sync-flag ${r.synced ? 'synced' : 'pending'}">${r.synced ? '同期済' : '未同期'}</span>
        <div class="rid">${escapeHtml(r.sample_id)}</div>
        <div class="rmeta">${r.point_source === 'manual' ? escapeHtml(r.collection_date) + ' ・ 手動' : r.timestamp_iso ? new Date(r.timestamp_iso).toLocaleString('ja-JP') : ''} ・
          ${r.lat != null ? r.lat.toFixed(5) : '?'}, ${r.lon != null ? r.lon.toFixed(5) : '?'}
          ${r.accuracy_m != null ? `(±${r.accuracy_m.toFixed(0)}m)` : ''}
        </div>
        ${r.note ? `<div class="rnote">${escapeHtml(r.note)}</div>` : ''}
      `;
      li.addEventListener('click', () => openEditModal(r.id));
      ul.appendChild(li);
    }
    const pendingCount = (await DB.getUnsyncedRecords()).length;
    $('#syncStatusLine').textContent = `未同期: ${pendingCount}件`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  async function openEditModal(id) {
    const rec = await DB.getRecord(id);
    if (!rec) return;
    editingRecordId = id;
    $('#editId').value = rec.sample_id;
    $('#editDate').value = rec.collection_date;
    $('#editLat').value = rec.lat ?? '';
    $('#editLon').value = rec.lon ?? '';
    $('#editAlt').value = rec.altitude ?? '';
    $('#editNote').value = rec.note ?? '';
    const editSelected = new Set(rec.tag_keys || []);
    renderEditTagPanel(editSelected);
    $('#editMeta').textContent =
      `内部ID: ${rec.id} / 作成: ${new Date(rec.created_at).toLocaleString('ja-JP')} / ` +
      `更新: ${new Date(rec.updated_at).toLocaleString('ja-JP')} / ${rec.synced ? '同期済み' : '未同期'}`;
    $('#editModal').dataset.tagSelection = JSON.stringify(Array.from(editSelected));
    $('#editModal').classList.remove('hidden');
  }

  function renderEditTagPanel(selectedSet) {
    const container = $('#editTagPanel');
    container.innerHTML = '';
    tagDefs.forEach(def => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tag-toggle' + (selectedSet.has(def.key) ? ' on' : '');
      btn.textContent = `${def.label} (${def.suffix})`;
      btn.addEventListener('click', () => {
        if (selectedSet.has(def.key)) selectedSet.delete(def.key);
        else selectedSet.add(def.key);
        renderEditTagPanel(selectedSet);
        $('#editModal').dataset.tagSelection = JSON.stringify(Array.from(selectedSet));
      });
      container.appendChild(btn);
    });
  }

  function closeEditModal() {
    $('#editModal').classList.add('hidden');
    editingRecordId = null;
  }

  async function saveEditModal() {
    if (editingRecordId == null) return;
    const rec = await DB.getRecord(editingRecordId);
    if (!rec) return;
    const before = { ...rec };
    rec.sample_id = $('#editId').value.trim();
    rec.collection_date = $('#editDate').value;
    rec.lat = $('#editLat').value === '' ? null : parseFloat($('#editLat').value);
    rec.lon = $('#editLon').value === '' ? null : parseFloat($('#editLon').value);
    rec.altitude = $('#editAlt').value === '' ? null : parseFloat($('#editAlt').value);
    if (!IdLogic.validId(rec.sample_id) || !rec.collection_date) return toast('IDと採集日を確認してください');
    if ((rec.lat !== null || rec.lon !== null) && !validPoint(rec.lat,rec.lon)) return toast('緯度と経度を確認してください');
    if (before.lat !== rec.lat || before.lon !== rec.lon) {
      rec.point_source = 'manual';
      rec.accuracy_m = rec.altitude_accuracy_m = null;
      if (rec.altitude === before.altitude) rec.altitude = null;
    }
    if (before.synced && before.sample_id !== rec.sample_id &&
        !confirm('IDを変更すると、同期先には変更前の行も残ります。変更しますか？')) return;
    rec.note = $('#editNote').value;
    rec.tag_keys = JSON.parse($('#editModal').dataset.tagSelection || '[]');
    rec.updated_at = new Date().toISOString();
    // 手動編集されたレコードは、再同期して整合を取るため未同期に戻す
    rec.synced = false;
    try { await DB.editUnique(rec); }
    catch (e) { return toast(e.message); }
    toast('保存しました');
    closeEditModal();
    maybeSyncInBackground();
    refreshListView();
    mapController?.refresh();
    refreshNextIdPreview();
    refreshLastRecordLabel();
  }

  async function deleteEditModal() {
    if (editingRecordId == null) return;
    if (!confirm('この記録を削除しますか？')) return;
    await DB.deleteRecord(editingRecordId);
    toast('削除しました');
    closeEditModal();
    refreshListView();
    mapController?.refresh();
    refreshNextIdPreview();
    refreshLastRecordLabel();
  }

  // ---------------- CSV / JSON エクスポート ----------------
  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function toCsv(records) {
    const cols = ['sample_id', 'collection_date', 'seq', 'tag_keys', 'lat', 'lon', 'accuracy_m',
      'altitude', 'altitude_accuracy_m', 'timestamp_iso', 'note', 'synced', 'created_at', 'updated_at', 'point_source'];
    const lines = [cols.join(',')];
    for (const r of records) {
      const row = cols.map(c => {
        let v = c === 'point_source' ? (r[c] || 'gps') : r[c];
        if (Array.isArray(v)) v = v.join('|');
        if (v == null) v = '';
        v = String(v).replace(/"/g, '""');
        if (/[",\n]/.test(v)) v = `"${v}"`;
        return v;
      });
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  async function exportCsv() {
    const all = await DB.getAllRecords();
    all.sort((a, b) => a.id - b.id);
    const csv = toCsv(all);
    const ts = new Date().toISOString().slice(0, 10);
    download(`collector_records_${ts}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8');
  }

  async function exportAllJson() {
    const records = await DB.getAllRecords();
    const defs = await DB.getAllTagDefs();
    const numbering = {};
    for (const key of idKeys) numbering[key] = await DB.getSetting(key);
    const dump = { exported_at: new Date().toISOString(), records, tag_definitions: defs, numbering };
    const ts = new Date().toISOString().slice(0, 10);
    download(`collector_backup_${ts}.json`, JSON.stringify(dump, null, 2), 'application/json');
  }

  async function importJson(file) {
    const text = await file.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      toast('JSONの解析に失敗しました');
      return;
    }
    if (!Array.isArray(data?.records)) {
      toast('records が見つかりません');
      return;
    }
    let imported = 0;
    const ids = new Set((await DB.getAllRecords()).map(r => r.sample_id));
    const fresh = !ids.size;
    for (const r of data.records) {
      if (!r || !IdLogic.validId(r.sample_id) || ids.has(r.sample_id) ||
          ((r.lat != null || r.lon != null) && !validPoint(r.lat,r.lon))) continue;
      ids.add(r.sample_id);
      const clone = Object.assign({}, r);
      delete clone.id; // 内部主キーは再採番させる（重複防止）
      await DB.addRecord(clone);
      imported++;
    }
    if (data.tag_definitions) {
      for (const d of data.tag_definitions) await DB.putTagDef(d);
      await loadTagDefs();
    }
    const config = data.numbering;
    if (config && fresh && confirm('バックアップのID設定と連番も復元しますか？')) {
      const strings = v => Array.isArray(v) ? v.filter(s => typeof s === 'string') : [];
      const reserved = await DB.getSetting('sent_ids', []);
      await DB.setSetting('sent_ids', Array.from(new Set([...reserved, ...strings(config.sent_ids)])));
      await DB.setSetting('id_rules', IdLogic.normalizeRules(config.id_rules));
      await DB.setSetting('id_prefix', typeof config.id_prefix === 'string' ? config.id_prefix : '');
      await DB.setSetting('id_presets', strings(config.id_presets));
      if (Number.isSafeInteger(config.next_number)) await DB.setSetting('next_number', config.next_number);
    }
    renderRecordTagPanelClean();
    refreshSettingsView();
    refreshLastRecordLabel();
    toast(imported + '件を追加、重複・形式違い ' + (data.records.length-imported) + '件を除外');
    refreshListView();
  }

  // ---------------- 設定画面 ----------------
  async function refreshSettingsView() {
    const overrideEnabled = await DB.getSetting('date_override_enabled', false);
    const overrideValue = await DB.getSetting('date_override_value', '');
    $('#dateOverrideEnabled').checked = !!overrideEnabled;
    $('#dateOverrideValue').disabled = !overrideEnabled;
    $('#dateOverrideValue').value = overrideValue || '';

    const gasUrl = await Sync.getGasUrl();
    $('#gasUrlInput').value = gasUrl || '';

    renderTagDefList();
    await populateIdSettings();
  }

  function renderTagDefList() {
    const ul = $('#tagDefList');
    ul.innerHTML = '';
    tagDefs.forEach(def => {
      const li = document.createElement('li');
      li.innerHTML = `<span>${escapeHtml(def.label)} → ID末尾に「${escapeHtml(def.suffix)}」を付加</span>`;
      const delBtn = document.createElement('button');
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`タグ「${def.label}」を削除しますか？`)) return;
        await DB.deleteTagDef(def.key);
        selectedTagKeys.delete(def.key);
        refreshNextIdPreview();
        await loadTagDefs();
        renderTagDefList();
        renderRecordTagPanelClean();
      });
      li.appendChild(delBtn);
      ul.appendChild(li);
    });
  }

  // ---------------- 初期化 ----------------
  async function init() {
    if (initialized) return;
    initialized = true;
    initTabs();
    initIdControls();
    initPointControls();
    renderNetStatus();
    renderGps();
    let previousDay = IdLogic.todayLocalDateStr();
    setInterval(() => {
      gps.refresh();
      const today = IdLogic.todayLocalDateStr();
      if (previousDay !== today) { previousDay = today; refreshNextIdPreview(); }
    }, 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) gps.stop('GPSを停止しました。画面に戻ると自動で再開します');
      else { gps.start(); refreshNextIdPreview(); maybeSyncInBackground(); }
    });
    window.addEventListener('pagehide', () => gps.stop());
    window.addEventListener('pageshow', () => {
      if (!document.hidden) gps.start();
    });

    await loadTagDefs();
    const existing = await DB.getAllRecords();
    const reserved = await DB.getSetting('sent_ids', []);
    const combined = new Set([...reserved, ...existing.filter(r => r.synced).map(r => r.sample_id)]);
    if (combined.size > reserved.length) await DB.setSetting('sent_ids',Array.from(combined));
    renderRecordTagPanelClean();
    await populateIdSettings();
    await refreshLastRecordLabel();
    if (!document.hidden) gps.start();
    maybeSyncInBackground();

    $('#recordBtn').addEventListener('click', doRecord);
    $('#undoBtn').addEventListener('click', doUndo);

    $('#listDateFilter').addEventListener('change', refreshListView);
    $('#clearFilterBtn').addEventListener('click', () => { $('#listDateFilter').value = ''; refreshListView(); });
    $('#exportCsvBtn').addEventListener('click', exportCsv);
    $('#syncNowBtn').addEventListener('click', async () => {
      const res = await Sync.syncAll();
      if (res.skipped) toast('同期処理が既に実行中です。少し待ってから再度お試しください');
      else if (res.reason === 'no_url') toast('設定画面でGASのURLを登録してください');
      else if (res.reason === 'offline') toast('オフラインです');
      else toast(`同期完了: 成功${res.sent}件 / 失敗${res.failed}件`);
      refreshListView();
    });

    $('#editSaveBtn').addEventListener('click', saveEditModal);
    $('#editDeleteBtn').addEventListener('click', deleteEditModal);
    $('#editCancelBtn').addEventListener('click', closeEditModal);

    $('#dateOverrideEnabled').addEventListener('change', async (e) => {
      await DB.setSetting('date_override_enabled', e.target.checked);
      $('#dateOverrideValue').disabled = !e.target.checked;
      refreshNextIdPreview();
    });
    $('#dateOverrideValue').addEventListener('change', async (e) => {
      await DB.setSetting('date_override_value', e.target.value);
      refreshNextIdPreview();
    });

    $('#addTagBtn').addEventListener('click', async () => {
      const label = $('#newTagLabel').value.trim();
      const suffix = $('#newTagSuffix').value.trim();
      if (!label || !suffix) { toast('表示する名前と、末尾に付ける文字の両方を入力してください'); return; }
      if (tagDefs.some(t => t.label === label)) { toast('その名前のタグは既にあります'); return; }
      // key はアプリ内部でのみ使う識別子。ユーザーには見せず自動生成する。
      const key = `tag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const order = tagDefs.length + 1;
      await DB.putTagDef({ key, label, suffix, order });
      await loadTagDefs();
      renderTagDefList();
      renderRecordTagPanelClean();
      $('#newTagLabel').value = '';
      $('#newTagSuffix').value = '';
      toast('タグを追加しました');
    });

    $('#saveGasUrlBtn').addEventListener('click', async () => {
      await DB.setSetting('gas_url', $('#gasUrlInput').value.trim());
      toast('保存しました');
    });

    $('#exportAllJsonBtn').addEventListener('click', exportAllJson);
    $('#importJsonBtn').addEventListener('click', () => $('#importJsonFile').click());
    $('#importJsonFile').addEventListener('change', (e) => {
      if (e.target.files[0]) importJson(e.target.files[0]);
      e.target.value = '';
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('service-worker.js').catch(err => console.warn('SW registration failed', err));
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
