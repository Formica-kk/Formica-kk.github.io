/**
 * db.js
 * IndexedDB ラッパー。全操作は Promise ベース。
 *
 * DB名: collector-db  (version 1)
 * ストア:
 *   records          - keyPath: 'id' (自動採番のDB内部連番、Number)
 *     フィールド:
 *       id                 : number (autoIncrement, 内部主キー。サンプルIDとは別物)
 *       sample_id          : string  例 "20260825-01C"
 *       collection_date    : string  "YYYY-MM-DD" (ID採番の基準日)
 *       seq                : number  その日の連番 (タグ付与前の素の番号)
 *       tag_keys           : string[] 選択されていたタグキー
 *       lat                : number | null
 *       lon                : number | null
 *       accuracy_m         : number | null  (Geolocation の accuracy)
 *       altitude           : number | null
 *       altitude_accuracy_m: number | null
 *       timestamp_iso      : string  記録した瞬間のISO時刻
 *       note               : string
 *       synced             : boolean
 *       created_at         : string ISO
 *       updated_at         : string ISO
 *     インデックス: by_date (collection_date), by_synced (synced)
 *
 *   tag_definitions  - keyPath: 'key' (string, ユーザー定義の一意キー)
 *     フィールド: key, label, suffix, order, color
 *
 *   settings         - keyPath: 'key' (string)
 *     フィールド: key, value  (単純な key-value ストア。gas_url, date_override 等)
 */
(function (root) {
  const DB_NAME = 'collector-db';
  const DB_VERSION = 1;

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('records')) {
          const store = db.createObjectStore('records', { keyPath: 'id', autoIncrement: true });
          store.createIndex('by_date', 'collection_date', { unique: false });
          store.createIndex('by_synced', 'synced', { unique: false });
        }
        if (!db.objectStoreNames.contains('tag_definitions')) {
          db.createObjectStore('tag_definitions', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function tx(db, storeNames, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = db.transaction(storeNames, mode);
      const stores = Array.isArray(storeNames)
        ? storeNames.map(n => t.objectStore(n))
        : t.objectStore(storeNames);
      let result;
      Promise.resolve(fn(stores, t))
        .then(r => { result = r; })
        .catch(reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Transaction aborted'));
    });
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // プレビューと確定時に同じ候補計算を使う。確定時は複数タブの書き込みも直列化する。
  async function allocate(db, opts, record) {
    return tx(db, ['records', 'settings'], record ? 'readwrite' : 'readonly', async ([store, settings]) => {
      const [rows, counter, reserved, rules] = await Promise.all([
        store.getAll(), settings.get('next_number'), settings.get('sent_ids'), settings.get('id_rules')
      ].map(reqToPromise));
      const options = { ...opts, rules: rules?.value };
      const result = root.IdLogic.nextId(rows, options, counter?.value, reserved?.value);
      if (record) {
        const { sample_id, seq } = result;
        const added = store.add({ ...record, sample_id, seq, collection_date: opts.dateStr, tag_keys: opts.tagKeys });
        if (options.rules?.mode === 'manual') settings.put({ key: 'next_number', value: seq + 1 });
        result.id = await reqToPromise(added);
      }
      return result;
    });
  }

  const DB = {
    async candidate(opts) { return allocate(await this.db(), opts); },
    async recordPoint(opts, record) { return allocate(await this.db(), opts, record); },

    // 端末から消えても同期先に残るIDを再利用しない。送信中の取り消しにも対応。
    async reserveSentId(sampleId) {
      return tx(await this.db(), 'settings', 'readwrite', async store => {
        const sent = (await reqToPromise(store.get('sent_ids')))?.value || [];
        if (!sent.includes(sampleId)) store.put({ key: 'sent_ids', value: [...sent, sampleId] });
      });
    },

    async editUnique(record) {
      return tx(await this.db(), ['records','settings'], 'readwrite', async ([store, settings]) => {
        const [rows, sent] = await Promise.all([reqToPromise(store.getAll()), reqToPromise(settings.get('sent_ids'))]);
        const old = rows.find(r => r.id === record.id);
        if (!old) throw new Error('すでに削除されています');
        if (old.sample_id !== record.sample_id &&
            (rows.some(r => r.sample_id === record.sample_id) || sent?.value.includes(record.sample_id))) {
          throw new Error('このIDは使用済みです');
        }
        store.put(record);
      });
    },

    _dbPromise: null,

    async db() {
      if (!this._dbPromise) this._dbPromise = openDb();
      return this._dbPromise;
    },

    // ---------- records ----------
    async addRecord(record) {
      const db = await this.db();
      return tx(db, 'records', 'readwrite', (store) => reqToPromise(store.add(record)));
    },

    async updateRecord(record) {
      const db = await this.db();
      return tx(db, 'records', 'readwrite', (store) => reqToPromise(store.put(record)));
    },

    // A sync response must not overwrite an edit or resurrect a deleted record.
    async markSyncedIfUnchanged(snapshot) {
      const db = await this.db();
      return tx(db, 'records', 'readwrite', store => new Promise((resolve, reject) => {
        const request = store.get(snapshot.id);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const current = request.result;
          if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) { resolve(false); return; }
          current.synced = true;
          const write = store.put(current);
          write.onsuccess = () => resolve(true);
          write.onerror = () => reject(write.error);
        };
      }));
    },

    async deleteRecord(id) {
      const db = await this.db();
      return tx(db, 'records', 'readwrite', (store) => reqToPromise(store.delete(id)));
    },

    async getRecord(id) {
      const db = await this.db();
      return tx(db, 'records', 'readonly', (store) => reqToPromise(store.get(id)));
    },

    async getAllRecords() {
      const db = await this.db();
      return tx(db, 'records', 'readonly', (store) => reqToPromise(store.getAll()));
    },

    async getRecordsByDate(dateStr) {
      const db = await this.db();
      return tx(db, 'records', 'readonly', (store) => {
        const idx = store.index('by_date');
        return reqToPromise(idx.getAll(IDBKeyRange.only(dateStr)));
      });
    },

    async getUnsyncedRecords() {
      const all = await this.getAllRecords();
      return all.filter(r => !r.synced);
    },

    async getLastRecord() {
      const all = await this.getAllRecords();
      if (all.length === 0) return null;
      return all.reduce((a, b) => (a.id > b.id ? a : b));
    },

    // ---------- tag_definitions ----------
    async getAllTagDefs() {
      const db = await this.db();
      const defs = await tx(db, 'tag_definitions', 'readonly', (store) => reqToPromise(store.getAll()));
      return defs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    },

    async putTagDef(def) {
      const db = await this.db();
      return tx(db, 'tag_definitions', 'readwrite', (store) => reqToPromise(store.put(def)));
    },

    async deleteTagDef(key) {
      const db = await this.db();
      return tx(db, 'tag_definitions', 'readwrite', (store) => reqToPromise(store.delete(key)));
    },

    async ensureDefaultTagDefs() {
      const existing = await this.getAllTagDefs();
      if (existing.length > 0) return existing;
      const defaults = [
        { key: 'colony', label: 'コロニー', suffix: 'C', order: 1 },
      ];
      for (const d of defaults) await this.putTagDef(d);
      return defaults;
    },

    // ---------- settings ----------
    async getSetting(key, fallback = null) {
      const db = await this.db();
      const row = await tx(db, 'settings', 'readonly', (store) => reqToPromise(store.get(key)));
      return row ? row.value : fallback;
    },

    async setSetting(key, value) {
      const db = await this.db();
      return tx(db, 'settings', 'readwrite', (store) => reqToPromise(store.put({ key, value })));
    },
  };

  root.DB = DB;
})(typeof self !== 'undefined' ? self : this);
