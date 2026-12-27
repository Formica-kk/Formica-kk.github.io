/* 国土地理院の標準地図。地図の画像は利用者が保存した範囲に限って端末内で管理する。 */
(function (root) {
  'use strict';
  const $ = id => document.getElementById(id);
  const BASE = 'https://cyberjapandata.gsi.go.jp/xyz/std/';
  const STORE = 'collector-gsi-v1-';
  const LIMIT = 240;
  const MIN = 5, MAX = 18;
  const url = (z, x, y) => BASE + z + '/' + x + '/' + y + '.png';
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  // 現在の画面に交差するタイル。標準地図は各辺256px、ズームを1段上げると辺は2倍。
  function plan(bounds, z, depth) {
    const urls = [];
    const min = Math.max(MIN, z - 2), max = Math.min(MAX, z + depth);
    for (let at = min; at <= max; at++) {
      const scale = 2 ** (at - z) / 256;
      const low = value => Math.max(0, Math.floor(value * scale));
      const high = value => Math.min(2 ** at, Math.ceil(value * scale));
      for (let y = low(bounds.min.y); y < high(bounds.max.y); y++) {
        for (let x = low(bounds.min.x); x < high(bounds.max.x); x++) {
          urls.push(url(at,x,y));
          if (urls.length > LIMIT) return {urls,min,max};
        }
      }
    }
    return {urls,min,max};
  }

  async function imageResponse(src, signal) {
    const res = await fetch(src, { mode:'cors', credentials:'omit', referrerPolicy:'no-referrer', signal });
    if (!res.ok || !/^image\/png/i.test(res.headers.get('content-type') || '')) throw new Error('地図画像を取得できません');
    return res;
  }

  async function cached(src) {
    if (!root.caches) return undefined;
    try { return await caches.match(src, {ignoreVary:true}); }
    catch { return undefined; }
  }

  function create({ gps, openPoint, openEditModal, validPoint, toast }) {
    let map, tiles, markers, gpsMarker, ring, records = [], areas = [];
    let picking = false, resumed = false, saving = false, cancelled = false;
    let request, lastGps, revision = 0;
    const cacheOnly = () => $('savedOnly').checked || !navigator.onLine;
    const good = r => validPoint(r.lat,r.lon) && Math.abs(r.lat) <= 85.05112878;
    const selected = () => records.filter(r => !$('mapFilter').value || r.collection_date === $('mapFilter').value);
    const centerText = () => {
      const c = map.getCenter();
      return c.lat.toFixed(6) + ', ' + c.lng.toFixed(6);
    };
    function tileStatus() {
      const missing = $('fieldMap').querySelector('img[data-missing]');
      $('tileNotice').hidden = !missing;
      $('tileNotice').textContent = cacheOnly() ? '未保存の範囲・倍率です' : '一部の地図を取得できません';
    }

    // 画像を端末の保存領域から直接読む。確認モードではネットワークに渡さない。
    function makeTiles() {
      const LocalTiles = L.GridLayer.extend({
        createTile(coords, done) {
          const img = document.createElement('img');
          img.alt = '';
          const controller = new AbortController();
          img.cancel = () => {
            controller.abort();
            img.removed = true;
            if (img.blobURL) URL.revokeObjectURL(img.blobURL);
          };
          const finish = error => {
            if (img.blobURL) URL.revokeObjectURL(img.blobURL);
            if (img.removed) return;
            if (error) img.dataset.missing = '1';
            done(error, img);
            tileStatus();
          };
          const src = url(coords.z, coords.x, coords.y);
          const only = cacheOnly();
          const timer = setTimeout(() => controller.abort(), 15000);
          (async () => {
            let data = await cached(src);
            if (img.removed) return;
            if (!data && !only && !cacheOnly()) data = await imageResponse(src,controller.signal);
            if (!data) throw new Error('未保存');
            const blob = await data.blob();
            if (img.removed) return;
            img.onload = () => finish(null);
            img.onerror = () => finish(new Error('画像エラー'));
            img.src = img.blobURL = URL.createObjectURL(blob);
          })().catch(finish).finally(() => clearTimeout(timer));
          return img;
        }
      });
      const layer = new LocalTiles({
        minZoom:MIN, maxZoom:MAX, noWrap:true, keepBuffer:0, updateWhenIdle:true,
        attribution:'<a target="_blank" rel="noopener" href="https://maps.gsi.go.jp/development/ichiran.html#std">地理院タイル</a>（標準地図）'
      });
      layer.on('tileunload', e => { e.tile.cancel?.(); setTimeout(tileStatus,0); });
      return layer;
    }

    function pop(group) {
      const body = document.createElement('div');
      body.className = 'map-pop';
      for (const r of group) {
        const b = document.createElement('button');
        b.textContent = r.sample_id + '\n' + r.collection_date + ' ・ ' +
          (r.point_source === 'manual' ? '手動' : 'GPS') + (r.note ? '\n' + r.note : '') + '　›';
        b.onclick = () => openEditModal(r.id);
        body.appendChild(b);
      }
      return body;
    }

    function draw() {
      markers.clearLayers();
      const rows = selected();
      const grouped = new Map();
      for (const r of rows) {
        const key = r.lat.toFixed(6) + ',' + r.lon.toFixed(6);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(r);
      }
      for (const group of grouped.values()) {
        const r = group[0];
        const icon = L.divIcon({
          className:'field-pin' + (r.point_source === 'manual' ? ' hand' : '') + (group.length > 1 ? ' group' : ''),
          html: group.length > 1 ? String(group.length) : '', iconSize:[22,22]
        });
        const pin = L.marker([r.lat, r.lon], {icon, title: r.sample_id, keyboard:true, interactive:!picking});
        if (!picking) pin.bindPopup(() => pop(group), {minWidth:190, maxWidth:245, maxHeight:175});
        pin.addTo(markers);
      }
      $('mapCount').textContent = rows.length + '件・' + grouped.size + '地点';
    }

    function updateGPS() {
      if (!map || !$('mapView').classList.contains('active')) return;
      const p = gps();
      if (!p || !good(p)) {
        gpsMarker?.remove(); ring?.remove(); gpsMarker = ring = lastGps = null;
        return;
      }
      if (p === lastGps) return;
      lastGps = p;
      const here = [p.lat,p.lon];
      if (!gpsMarker) {
        ring = L.circle(here,{color:'#1366bc',weight:1,fillOpacity:.10,interactive:false}).addTo(map);
        gpsMarker = L.circleMarker(here,{radius:7,color:'white',weight:2,fillColor:'#1270d1',fillOpacity:1,interactive:false}).addTo(map);
      }
      ring.setLatLng(here).setRadius(p.accuracy_m || 0);
      gpsMarker.setLatLng(here);
    }

    function fit() {
      const rows = selected();
      if (!rows.length) return toast('表示できる記録がありません');
      map.fitBounds(rows.map(r => [r.lat,r.lon]),{padding:[32,32],maxZoom:16,animate:false});
    }

    async function refresh() {
      if (!map) return;
      const token = ++revision;
      const all = await DB.getAllRecords();
      if (token !== revision) return;
      records = all.filter(good).reverse();
      const select = $('mapFilter'), previous = select.value;
      const dates = Array.from(new Set(records.map(r => r.collection_date))).filter(Boolean).sort().reverse();
      select.replaceChildren(new Option('全期間',''));
      for (const d of dates) select.add(new Option(d,d));
      if (dates.includes(previous)) select.value = previous;
      map.closePopup();
      draw();
      updateGPS();
    }

    function pick(active) {
      picking = active;
      resumed = false;
      $('mapActions').hidden = active;
      $('pickPanel').hidden = $('crosshair').hidden = !active;
      if (active) {
        toggleAreas(false);
        map.closePopup();
        $('pickCoords').textContent = centerText();
      }
      draw();
    }
    async function saved(lat,lon,date) {
      if ($('mapFilter').value !== date) $('mapFilter').value = '';
      pick(false);
      map.panTo([lat,lon], {animate:false});
      await refresh();
    }

    function toggleAreas(visible) {
      $('areas').hidden = !visible;
      $('openAreas').setAttribute('aria-expanded', String(visible));
      if (visible) {
        estimate();
        $('shellStatus').textContent = 'アプリ本体を準備しています。オンラインでお待ちください。';
        if (navigator.serviceWorker) navigator.serviceWorker.ready.then(() => {
          $('shellStatus').textContent = 'アプリ本体のオフライン準備ができました。';
        });
        else $('shellStatus').textContent = 'この環境では圏外でアプリを再起動できません。';
        $('openAreas').scrollIntoView?.({block:'start'});
      }
    }

    // パネル開閉やブラウザのバーで画面端が少し変化しても隙間ができないよう余白を含める。
    const currentPlan = () => {
      const bounds = map.getPixelBounds();
      return plan({min:bounds.min.subtract([20,32]), max:bounds.max.add([20,32])},
        map.getZoom(),Number($('areaDepth').value));
    };
    function estimate() {
      const {min,max,urls} = currentPlan();
      const tooMany = urls.length > LIMIT || !urls.length;
      $('areaEstimate').textContent = tooMany
        ? '範囲が広すぎます。拡大段階を減らしてください（上限' + LIMIT + '枚）。'
        : 'ズーム ' + min + '〜' + max + ' ・ 地図画像 ' + urls.length + '枚';
      $('saveArea').disabled = saving || tooMany || cacheOnly() || !root.caches;
      if (!root.caches) $('areaEstimate').textContent = 'この環境では端末に保存できません。';
      else if (cacheOnly()) $('areaEstimate').textContent = '保存するにはオンラインに戻し、保存済みのみの表示を解除してください。';
    }

    function reopen(area) {
      map.setView(area.center,area.zoom,{animate:false});
      tiles.redraw();
      toggleAreas(false);
      $('mapView').scrollIntoView?.({block:'start'});
    }

    function listAreas() {
      const list = $('areaList');
      list.replaceChildren();
      if (!areas.length) list.textContent = '保存した地図はありません';
      for (const a of areas) {
        const row = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = a.name;
        const info = document.createElement('small');
        info.textContent = 'ズーム ' + a.min + '〜' + a.max + '　' +
          (a.done === a.urls.length ? '保存済み' : '未完了') + ' ' + a.done + '/' + a.urls.length + '枚';
        row.append(name,info);
        function action(label, fn, disabled = false) {
          const b = document.createElement('button');
          b.textContent = label; b.onclick = fn; b.disabled = disabled; row.appendChild(b);
        }
        action('開く', () => reopen(a));
        action(a.done < a.urls.length ? '続きから保存' : '保存を確認', () => save(a), saving || cacheOnly());
        action('削除', async () => {
          if (!confirm('「' + a.name + '」の地図だけを削除しますか？ 採集記録は残ります。')) return;
          await caches.delete(a.id);
          areas = areas.filter(x => x.id !== a.id);
          await DB.setSetting('map_areas',areas);
          listAreas();
          tiles.redraw();
          $('areaProgress').textContent = '';
        }, saving);
        list.appendChild(row);
      }
    }

    async function save(previous) {
      if (saving || cacheOnly() || !root.caches) return;
      const c = map.getCenter();
      const area = previous || {
        id: STORE + Date.now(), name: $('areaName').value.trim() || centerText(),
        center:[c.lat,c.lng], zoom:map.getZoom(), ...currentPlan(), done:0
      };
      if (area.urls.length > LIMIT || !area.urls.length) return;
      saving = true;
      cancelled = false;
      $('stopArea').hidden = false;
      const status = $('areaProgress');
      status.textContent = '保存を準備しています…';
      if (!previous) areas.unshift(area);
      listAreas();
      estimate();
      try {
        await DB.setSetting('map_areas',areas);
        const cache = await caches.open(area.id);
        const existing = new Set((await cache.keys()).map(req => req.url));
        area.done = area.urls.filter(src => existing.has(src)).length;
        let failures = 0;
        for (const src of area.urls) {
          if (cancelled || cacheOnly()) break;
          if (existing.has(src)) continue;
          request = new AbortController();
          const timer = setTimeout(() => request.abort(), 15000);
          try {
            const res = await cached(src) || await imageResponse(src,request.signal);
            if (cancelled || cacheOnly()) break;
            await cache.put(src,res);
            area.done++;
            failures = 0;
          } catch (e) {
            if (e.name === 'QuotaExceededError' || ++failures >= 3) throw e;
          } finally {
            clearTimeout(timer);
            request = null;
          }
          status.textContent = '保存中　' + area.done + ' / ' + area.urls.length + '枚';
          listAreas();
          if (area.done % 10 === 0) await DB.setSetting('map_areas',areas);
          await pause(160);
        }
        status.textContent = area.done === area.urls.length
          ? '保存完了。「保存済みの地図だけで表示」で確認できます。'
          : '保存は途中です。接続と対象範囲を確認し、続きから保存できます。';
        if (!previous) $('areaName').value = '';
      } catch (e) {
        status.textContent = e.name === 'QuotaExceededError' ? '端末の空き容量が不足しています。' : '保存を中断しました。通信状態や地図の提供範囲を確認してください。';
      } finally {
        try { await DB.setSetting('map_areas',areas); }
        catch { status.textContent = '保存先の情報を書き込めませんでした。空き容量を確認してください。'; }
        saving = false;
        $('stopArea').hidden = true;
        listAreas();
        estimate();
        tiles.redraw();
      }
    }

    function init() {
      map = L.map('fieldMap',{
        minZoom:MIN, maxZoom:MAX, zoomControl:false, zoomAnimation:false, fadeAnimation:false,
        maxBounds:[[-85.05112878,-180],[85.05112878,180]], maxBoundsViscosity:1
      });
      L.control.zoom({zoomInTitle:'拡大',zoomOutTitle:'縮小', position:'topright'}).addTo(map);
      L.control.scale({imperial:false, maxWidth:76}).addTo(map);
      map.attributionControl.setPrefix('<a href="https://leafletjs.com/" target="_blank" rel="noopener">Leaflet</a>');
      markers = L.layerGroup().addTo(map);
      tiles = makeTiles().addTo(map);
      map.on('moveend', () => {
        $('mapZoom').textContent = 'ズーム ' + map.getZoom();
        estimate();
      });
      map.on('move', () => { if (picking) $('pickCoords').textContent = centerText(); });
      map.on('click', e => { if (picking) map.panTo(e.latlng, {animate:false}); });
      $('centerGps').onclick = () => {
        const p = gps();
        if (!p || !good(p)) return toast('現在地を取得できません。地図から手動で追加できます。');
        map.setView([p.lat,p.lon],Math.max(16,map.getZoom()),{animate:false});
      };
      $('mapFilter').onchange = () => { draw(); if (!picking && selected().length) fit(); };
      $('fitPoints').onclick = () => { $('mapFilter').value = ''; draw(); fit(); };
      $('startPick').onclick = () => pick(true);
      $('cancelPick').onclick = () => pick(false);
      $('confirmPick').onclick = () => {
        map.stop();
        const c = map.getCenter();
        openPoint(c.lat,c.lng,resumed);
        resumed = true;
      };
      $('areaDepth').onchange = estimate;
      $('openAreas').onclick = () => toggleAreas($('areas').hidden);
      $('saveArea').onclick = () => save();
      $('stopArea').onclick = () => { cancelled = true; request?.abort(); };
      const switchSource = () => {
        tiles.redraw();
        estimate();
        listAreas();
        $('mapFrame').classList.toggle('offline-map',cacheOnly());
      };
      $('savedOnly').onchange = () => {
        DB.setSetting('map_only_cached',$('savedOnly').checked);
        switchSource();
      };
      root.addEventListener('online', switchSource);
      root.addEventListener('offline', switchSource);
      if (root.ResizeObserver) new ResizeObserver(() => {
        if ($('fieldMap').clientWidth) map.invalidateSize({pan:false});
      }).observe($('fieldMap'));
    }

    async function show() {
      if (!map) {
        areas = await DB.getSetting('map_areas',[]);
        $('savedOnly').checked = await DB.getSetting('map_only_cached',false);
        if (root.caches) {
          for (const a of areas) {
            try {
              const keys = await caches.has(a.id) ? await (await caches.open(a.id)).keys() : [];
              const present = new Set(keys.map(k => k.url));
              a.done = a.urls.filter(src => present.has(src)).length;
            } catch { a.done = 0; }
          }
        }
        if (map) return;
        init();
        listAreas();
        const rows = (await DB.getAllRecords()).filter(good);
        const last = rows[rows.length - 1];
        const here = gps();
        const saved = areas.find(a => a.done);
        if (saved && (cacheOnly() || (!last && !here))) map.setView(saved.center,saved.zoom);
        else if (last) map.setView([last.lat,last.lon],15);
        else if (here && good(here)) map.setView([here.lat,here.lon],15);
        else map.setView([36.3,138],6);
        $('mapFrame').classList.toggle('offline-map',cacheOnly());
      }
      map.invalidateSize();
      await refresh();
    }

    return {show,refresh,saved,updateGPS};
  }
  root.FieldMap = {create,plan};
})(typeof window === 'undefined' ? module.exports : window);
