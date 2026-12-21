/**
 * @file scripts/lib/fake-idb.mjs
 * @role P59-R6 测试用最小 IndexedDB 垫片（纯内存，零依赖）：足够跑 mobile/db.js 的 v1→v2。
 * @exports createFakeIndexedDB, cloneValue
 * @note 只实现本项目用到的 API：open / upgrade / objectStore / transaction / get / getAll /
 *       getAllKeys / put / delete / clear / count / index(name) / createIndex / clear。
 *       值按 structured clone 语义深拷贝（Uint8Array 单独复制），避免测试拿到同一引用。
 *       不是完整 IndexedDB（没有游标、范围、唯一索引、版本回滚）；够用即可，不引入 npm 包。
 */

/** structured-clone 的近似：普通对象/数组/Date/Uint8Array/ArrayBuffer。 */
export function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(cloneValue);
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
  return out;
}

function namesApi(map) {
  return {
    contains: (name) => map.has(String(name)),
    get length() { return map.size; },
    item: (index) => [...map.keys()][index] ?? null,
    [Symbol.iterator]: () => map.keys(),
  };
}

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.readyState = 'pending';
    this.onsuccess = null;
    this.onerror = null;
  }

  succeed(result) {
    this.result = cloneValue(result);
    this.readyState = 'done';
    queueMicrotask(() => { try { this.onsuccess?.({ target: this }); } catch { /* 测试里由断言暴露 */ } });
  }

  fail(error) {
    this.error = error;
    this.readyState = 'done';
    queueMicrotask(() => { try { this.onerror?.({ target: this }); } catch { /* 同上 */ } });
  }
}

class FakeIndex {
  constructor(name, keyPath) {
    this.name = name;
    this.keyPath = keyPath;
    this.unique = false;
  }
}

class FakeStore {
  constructor(name, { keyPath = null } = {}) {
    this.name = name;
    this.keyPath = keyPath || null;
    this.records = new Map();
    this.indexes = new Map();
  }

  get indexNames() { return namesApi(this.indexes); }

  createIndex(name, keyPath) {
    this.indexes.set(String(name), new FakeIndex(String(name), String(keyPath)));
    return this.indexes.get(String(name));
  }

  primaryKeyOf(value, explicitKey) {
    if (this.keyPath) return value?.[this.keyPath];
    return explicitKey;
  }
}

class FakeStoreView {
  constructor(store, tx) {
    this._store = store;
    this._tx = tx;
  }

  get name() { return this._store.name; }
  get keyPath() { return this._store.keyPath; }
  get indexNames() { return this._store.indexNames; }

  createIndex(name, keyPath) { return this._store.createIndex(name, keyPath); }

  _queue(work) {
    const request = new FakeRequest();
    this._tx._issue(request, work);
    return request;
  }

  get(key) { return this._queue(() => this._store.records.get(key)); }

  getAll(key) {
    return this._queue(() => {
      const all = [...this._store.records.values()];
      if (key === undefined) return all;
      return all.filter((row) => this._store.primaryKeyOf(row) === key);
    });
  }

  getAllKeys(key) {
    return this._queue(() => {
      const out = [];
      for (const [primary, row] of this._store.records.entries()) {
        if (key === undefined || this._store.primaryKeyOf(row) === key) out.push(primary);
      }
      return out;
    });
  }

  count(key) {
    return this._queue(() => {
      if (key === undefined) return this._store.records.size;
      return [...this._store.records.values()].filter((row) => this._store.primaryKeyOf(row) === key).length;
    });
  }

  put(value, explicitKey) {
    return this._queue(() => {
      const copy = cloneValue(value);
      const primary = this._store.primaryKeyOf(copy, explicitKey);
      if (primary === undefined || primary === null) throw new Error('FakeIDB: 缺少主键');
      this._store.records.set(primary, copy);
      return primary;
    });
  }

  add(value, explicitKey) {
    return this._queue(() => {
      const copy = cloneValue(value);
      const primary = this._store.primaryKeyOf(copy, explicitKey);
      if (this._store.records.has(primary)) throw new Error('FakeIDB: 主键已存在');
      this._store.records.set(primary, copy);
      return primary;
    });
  }

  delete(key) { return this._queue(() => { this._store.records.delete(key); return undefined; }); }

  clear() { return this._queue(() => { this._store.records.clear(); return undefined; }); }

  index(name) {
    const index = this._store.indexes.get(String(name));
    if (!index) throw new Error(`FakeIDB: 没有索引 ${name}`);
    return new FakeIndexView(this._store, index, this._tx);
  }
}

class FakeIndexView {
  constructor(store, index, tx) {
    this._store = store;
    this._index = index;
    this._tx = tx;
  }

  _match(row, key) {
    return key === undefined || row?.[this._index.keyPath] === key;
  }

  _queue(work) {
    const request = new FakeRequest();
    this._tx._issue(request, work);
    return request;
  }

  get(key) {
    return this._queue(() => {
      for (const row of this._store.records.values()) if (this._match(row, key)) return row;
      return undefined;
    });
  }

  getAll(key) {
    return this._queue(() => [...this._store.records.values()].filter((row) => this._match(row, key)));
  }

  getAllKeys(key) {
    return this._queue(() => {
      const out = [];
      for (const [primary, row] of this._store.records.entries()) if (this._match(row, key)) out.push(primary);
      return out;
    });
  }

  count(key) {
    return this._queue(() => [...this._store.records.values()].filter((row) => this._match(row, key)).length);
  }
}

class FakeTransaction {
  constructor(db, names, mode, { upgrade = false } = {}) {
    this.db = db;
    this.mode = mode;
    this._names = Array.isArray(names) ? names : [names];
    this._upgrade = upgrade;
    this._active = true;
    this._pending = 0;
    this._error = null;
    this._completeScheduled = false;
    this._onDone = null;
    this.oncomplete = null;
    this.onerror = null;
    this.onabort = null;
    this.error = null;
    this._scheduleComplete();
  }

  objectStore(name) {
    const store = this.db._stores.get(String(name));
    if (!store) throw new Error(`FakeIDB: 没有 store ${name}`);
    if (!this._upgrade && !this._names.includes(String(name))) {
      throw new Error(`FakeIDB: 事务没有包含 store ${name}`);
    }
    return new FakeStoreView(store, this);
  }

  _issue(request, work) {
    if (!this._active) { request.fail(new Error('FakeIDB: 事务已结束')); return; }
    this._pending += 1;
    this._completeScheduled = false;
    queueMicrotask(() => {
      let result;
      try { result = work(); } catch (error) { this._error = this._error || error; request.fail(error); }
      if (!this._error) request.succeed(result);
      this._pending -= 1;
      this._scheduleComplete();
    });
  }

  _scheduleComplete() {
    if (this._upgrade) {
      if (this._pending !== 0 || this._completeScheduled) return;
      this._completeScheduled = true;
      setTimeout(() => {
        this._completeScheduled = false;
        if (this._pending !== 0) return;
        this._active = false;
        if (typeof this._onDone === 'function') this._onDone();
      }, 0);
      return;
    }
    if (this._pending !== 0 || this._completeScheduled) return;
    this._completeScheduled = true;
    setTimeout(() => {
      this._completeScheduled = false;
      if (!this._active || this._pending !== 0) return;
      this._active = false;
      if (this._error) {
        this.error = this._error;
        try { this.onerror?.({ target: this }); } catch {}
        try { this.onabort?.({ target: this }); } catch {}
      } else {
        try { this.oncomplete?.({ target: this }); } catch {}
      }
    }, 0);
  }
}

class FakeDatabase {
  constructor(name, version, stores) {
    this.name = name;
    this.version = version;
    this._stores = stores;
    this._closed = false;
  }

  get objectStoreNames() { return namesApi(this._stores); }

  createObjectStore(name, options = {}) {
    const store = new FakeStore(String(name), options);
    this._stores.set(String(name), store);
    return store;
  }

  deleteObjectStore(name) { this._stores.delete(String(name)); }

  transaction(names, mode = 'readonly') {
    if (this._closed) throw new Error('FakeIDB: 数据库已关闭');
    return new FakeTransaction(this, names, mode);
  }

  close() { this._closed = true; }
}

class FakeOpenRequest extends FakeRequest {
  constructor() {
    super();
    this.transaction = null;
    this.onupgradeneeded = null;
    this.onblocked = null;
  }

  // open 的 result 是数据库对象，不能被 structured-clone（否则方法全没了）。
  succeed(db) {
    this.result = db;
    this.readyState = 'done';
    queueMicrotask(() => { try { this.onsuccess?.({ target: this }); } catch { /* 断言里暴露 */ } });
  }
}

/**
 * 创建一个内存 IndexedDB 工厂。
 * @returns {{indexedDB:{open:Function, deleteDatabase:Function}, databases:Map, reset:Function}}
 */
export function createFakeIndexedDB() {
  const databases = new Map(); // name → { version, stores }
  const factory = {
    databases,
    indexedDB: {
      open(name, version) {
        const request = new FakeOpenRequest();
        const dbName = String(name);
        queueMicrotask(() => {
          try {
            const existing = databases.get(dbName);
            const oldVersion = existing ? existing.version : 0;
            const target = version === undefined ? (oldVersion || 1) : Number(version);
            if (!Number.isInteger(target) || target < 1 || target < oldVersion) {
              request.fail(new Error('FakeIDB: 版本不合法'));
              return;
            }
            if (!existing) databases.set(dbName, { version: target, stores: new Map() });
            const record = databases.get(dbName);
            const db = new FakeDatabase(dbName, target, record.stores);
            request.result = db;
            if (target > oldVersion) {
              const tx = new FakeTransaction(db, [...record.stores.keys()], 'versionchange', { upgrade: true });
              request.transaction = tx;
              tx._onDone = () => {
                record.version = target;
                db.version = target;
                request.succeed(db);
              };
              queueMicrotask(() => {
                try {
                  request.onupgradeneeded?.({ target: request, oldVersion, newVersion: target });
                } catch (error) {
                  try { request.onerror?.({ target: request }); } catch {}
                  request.error = error;
                }
                tx._scheduleComplete();
              });
            } else {
              request.succeed(db);
            }
          } catch (error) {
            request.fail(error);
          }
        });
        return request;
      },
      deleteDatabase(name) {
        const request = new FakeRequest();
        queueMicrotask(() => { databases.delete(String(name)); request.succeed(undefined); });
        return request;
      },
    },
    reset() { databases.clear(); },
  };
  return factory;
}
