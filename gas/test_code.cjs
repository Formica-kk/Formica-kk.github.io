const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/Code.gs', 'utf8');
const ID = 1, TIME = 10, NOTE = 11;

// Googleシートの自動書式を模す。文字列形式（@）以外のセルでは、数字だけの文字列が数値になる。
function env() {
  const data = [], formats = {};
  const store = (r, c, value) => {
    data[r] ||= [];
    data[r][c] = typeof value === 'string' && /^\d+$/.test(value) && formats[r + ',' + c] !== '@' ? Number(value) : value;
  };
  const sheet = {
    getLastRow: () => data.length,
    setFrozenRows() {},
    appendRow(row) { const r = data.length; row.forEach((v, c) => store(r, c, v)); },
    getRange(r, c, nr = 1, nc = 1) {
      return {
        getValue: () => data[r - 1]?.[c - 1] ?? '',
        getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => data[r - 1 + i]?.[c - 1 + j] ?? '')),
        setValue(v) { store(r - 1, c - 1, v); return this; },
        setValues(rows) { rows.forEach((row, i) => row.forEach((v, j) => store(r - 1 + i, c - 1 + j, v))); return this; },
        setNumberFormat(f) { formats[(r - 1) + ',' + (c - 1)] = f; return this; },
      };
    },
  };
  const context = vm.createContext({
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => sheet }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ContentService: { MimeType: {}, createTextOutput: text => ({ setMimeType: () => text }) },
  });
  vm.runInContext(source, context);
  const send = (sample_id, note, timestamp_iso = '2026-08-25T01:00:00.000Z') => JSON.parse(context.doPost({
    postData: { contents: JSON.stringify({ sample_id, collection_date: '2026-08-25', seq: 1, lat: 35, lon: 139, timestamp_iso, note }) },
  }));
  return { send, data, rows: () => data.slice(1) };
}

test('Resending an edited record updates its row, including digit-only IDs', () => {
  for (const id of ['20260825-01', 'FR-0001', '260825001', '0001', '20260825001']) {
    const e = env();
    assert.equal(e.send(id, 'first').status, 'ok');
    assert.equal(e.send(id, 'edited').status, 'ok');
    assert.equal(e.rows().length, 1, id);
    assert.equal(e.rows()[0][ID], id);
    assert.equal(e.rows()[0][NOTE], 'edited');
  }
});

test('IDs that differ only by leading zeros stay separate', () => {
  const e = env();
  e.send('0001', 'a', '2026-08-25T01:00:00.000Z');
  e.send('1', 'b', '2026-08-25T02:00:00.000Z');
  e.send('001', 'c', '2026-08-25T03:00:00.000Z');
  e.send('1', 'b2', '2026-08-25T02:00:00.000Z');
  assert.deepEqual(e.rows().map(r => [r[ID], r[NOTE]]), [['0001', 'a'], ['1', 'b2'], ['001', 'c']]);
});

test('A row stored as a number by the previous version is reused and restored as text', () => {
  const e = env();
  e.send('dummy', 'header');
  e.data.push(['', 1, '2026-08-25', 1, '', 35, 139, '', '', '', '2026-08-25T01:00:00.000Z', 'old']);
  e.send('0001', 'edited', '2026-08-25T01:00:00.000Z');
  assert.equal(e.rows().length, 2);
  assert.equal(e.rows()[1][ID], '0001');
  assert.equal(e.rows()[1][NOTE], 'edited');
});

test('A numeric row from another record is never overwritten', () => {
  const e = env();
  e.send('dummy', 'header');
  e.data.push(['', 1, '2026-08-25', 1, '', 35, 139, '', '', '', '2026-08-25T01:00:00.000Z', 'other record']);
  e.send('1', 'new', '2026-08-26T05:00:00.000Z');
  assert.equal(e.rows().length, 3);
  assert.equal(e.rows()[1][NOTE], 'other record');
  assert.equal(e.rows()[1][TIME], '2026-08-25T01:00:00.000Z');
  assert.equal(e.rows()[2][ID], '1');
});
