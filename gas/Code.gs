/**
 * Code.gs
 * 採集記録アプリ用 Google Apps Script。
 * PWA から POST された1レコードを、紐づいたスプレッドシートの
 * 「records」シートに1行として追記する。
 *
 * セットアップ手順は ../README.md を参照。
 */

const SHEET_NAME = 'records';
const HEADER = [
  'received_at',       // サーバー側で受信した時刻（重複検知の補助情報）
  'sample_id',
  'collection_date',
  'seq',
  'tag_keys',
  'lat',
  'lon',
  'accuracy_m',
  'altitude',
  'altitude_accuracy_m',
  'timestamp_iso',
  'note',
];

function getOrCreateSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  if (sheet.getRange(1, 1).getValue() !== HEADER[0]) {
    sheet.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * 同じ sample_id が既に存在するか調べる（同期リトライ等での重複追記を防ぐ）。
 * sample_id 列 (HEADER中のインデックス1 = B列) を対象に検索する。
 *
 * 数字だけのIDは、以前の版ではシートの自動書式で数値に変わり、先頭の0も失われた。
 * 0001 と 1 を取り違えて別の記録を上書きしないよう、数値の行は記録時刻も同じ場合だけ一致とする。
 */
function findExistingRow_(sheet, sampleId, timestampIso) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const idCol = HEADER.indexOf('sample_id') + 1; // 1-indexed
  const timeCol = HEADER.indexOf('timestamp_iso') + 1;
  const values = sheet.getRange(2, idCol, lastRow - 1, timeCol - idCol + 1).getValues();
  const exact = values.findIndex(row => row[0] === sampleId);
  if (exact >= 0) return exact + 2; // シート上の行番号
  if (!/^\d+$/.test(sampleId) || !timestampIso) return -1;
  const time = new Date(timestampIso).getTime();
  const numeric = values.findIndex(row => typeof row[0] === 'number' && row[0] === Number(sampleId) &&
    new Date(row[timeCol - idCol]).getTime() === time);
  return numeric >= 0 ? numeric + 2 : -1;
}

/** 書き込んだIDがシート側で数値や日付に変わったときは、文字列として書き直す。 */
function keepIdAsText_(sheet, row, sampleId) {
  const cell = sheet.getRange(row, HEADER.indexOf('sample_id') + 1);
  if (cell.getValue() !== sampleId) cell.setNumberFormat('@').setValue(sampleId);
}

function doPost(e) {
  let payload;
  try {
    payload = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonResponse_({ status: 'error', message: 'invalid_json' });
  }

  if (!payload.sample_id) {
    return jsonResponse_({ status: 'error', message: 'missing_sample_id' });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return jsonResponse_({ status: 'error', message: 'busy_retry' });
  try {
  const sheet = getOrCreateSheet_();

  // 同じsample_idの行が既にあれば上書き更新（編集後の再送信に対応）、
  // なければ新規追加する。
  const sampleId = String(payload.sample_id);
  const existingRow = findExistingRow_(sheet, sampleId, payload.timestamp_iso);
  const row = [
    new Date(),
    sampleId,
    payload.collection_date || '',
    payload.seq || '',
    payload.tag_keys || '',
    payload.lat != null ? payload.lat : '',
    payload.lon != null ? payload.lon : '',
    payload.accuracy_m != null ? payload.accuracy_m : '',
    payload.altitude != null ? payload.altitude : '',
    payload.altitude_accuracy_m != null ? payload.altitude_accuracy_m : '',
    payload.timestamp_iso || '',
    payload.note || '',
  ];

  if (existingRow > 0) {
    sheet.getRange(existingRow, 1, 1, row.length).setValues([row]);
  } else {
    sheet.appendRow(row);
  }
  keepIdAsText_(sheet, existingRow > 0 ? existingRow : sheet.getLastRow(), sampleId);

  return jsonResponse_({ status: 'ok' });
  } finally { lock.releaseLock(); }
}

function doGet(e) {
  // ヘルスチェック用。ブラウザでURLを直接開いたときの動作確認に使う。
  return jsonResponse_({ status: 'ok', message: 'collector-app sync endpoint is running' });
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
