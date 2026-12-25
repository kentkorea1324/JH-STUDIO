/* =========================================================================
   JH Studio V4 · 웹 버전 어댑터 (정적 호스팅용)
   -------------------------------------------------------------------------
   GitHub Pages 처럼 서버(app.py)가 없는 곳에서도 앱이 그대로 동작하도록,
   앱이 부르는 상대 주소 `api/...` 요청을 브라우저 안에서 처리한다.

     · 프로젝트 · 설정 · 목록  →  localStorage      (앱 원래 저장 방식 그대로)
     · 사진 · 글꼴 같은 큰 파일 →  IndexedDB         (이 파일이 만든 저장소)
     · 앱이 쓰는 api/load, api/blob/*, api/storage 를 모두 가로채 응답한다.

   앱 본체(index.html)는 건드리지 않고 이 스크립트만 먼저 불러온다.
   ========================================================================= */
(function () {
  'use strict';

  var CHUNK_MAX = 120 * 1024;            /* 앱의 blob 청크 크기와 같음 */
  var BLOB_MAX = 64 * 1024 * 1024;
  var DB_NAME = 'jh-studio-web-blobs';
  var DB_VER = 1;
  var META = 'blobs';                    /* { id, name, mime, bytes, chunkSize, chunks, status, created, committed } */
  var CHUNK = 'chunks';                  /* { key: '<blobId>:<idx>', blobId, idx, size, buf } */

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  var dbPromise = null;
  var memMode = false;
  var memMeta = Object.create(null);
  var memChunk = Object.create(null);

  /* ---------------- IndexedDB ---------------- */
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { memMode = true; reject(new Error('no-idb')); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (e) { memMode = true; reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(CHUNK)) {
          var cs = db.createObjectStore(CHUNK, { keyPath: 'key' });
          cs.createIndex('blobId', 'blobId', { unique: false });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        try { db.onversionchange = function () { try { db.close(); } catch (e) {} dbPromise = null; }; } catch (e) {}
        resolve(db);
      };
      req.onerror = function () { memMode = true; reject(req.error || new Error('idb-open')); };
      req.onblocked = function () { memMode = true; reject(new Error('idb-blocked')); };
    }).catch(function (e) {
      memMode = true;
      throw e;
    });
    return dbPromise;
  }

  function withStore(name, mode, work) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var out;
        var tx;
        try { tx = db.transaction(name, mode); } catch (e) { reject(e); return; }
        tx.oncomplete = function () { resolve(out); };
        tx.onerror = function () { reject(tx.error || new Error('idb-tx')); };
        tx.onabort = function () { reject(tx.error || new Error('idb-abort')); };
        try { work(tx, function (v) { out = v; }); }
        catch (e) { try { tx.abort(); } catch (e2) {} reject(e); }
      });
    });
  }

  /* ---------------- blob 메타 ---------------- */
  function metaGet(id) {
    if (memMode) return Promise.resolve(memMeta[id] || null);
    return withStore(META, 'readonly', function (tx, set) {
      var r = tx.objectStore(META).get(id);
      r.onsuccess = function () { set(r.result || null); };
    });
  }
  function metaPut(m) {
    if (memMode) { memMeta[m.id] = m; return Promise.resolve(m); }
    return withStore(META, 'readwrite', function (tx, set) {
      tx.objectStore(META).put(m); set(m);
    });
  }
  function metaDel(id) {
    if (memMode) { delete memMeta[id]; return Promise.resolve(true); }
    return withStore(META, 'readwrite', function (tx, set) {
      tx.objectStore(META).delete(id); set(true);
    });
  }
  function metaAll() {
    if (memMode) return Promise.resolve(Object.keys(memMeta).map(function (k) { return memMeta[k]; }));
    return withStore(META, 'readonly', function (tx, set) {
      var r = tx.objectStore(META).getAll();
      r.onsuccess = function () { set(r.result || []); };
    });
  }

  /* ---------------- blob 본문(청크) ---------------- */
  function chunkKey(blobId, idx) { return blobId + ':' + idx; }

  function chunkPut(blobId, idx, u8) {
    if (memMode) {
      memChunk[chunkKey(blobId, idx)] = { key: chunkKey(blobId, idx), blobId: blobId, idx: idx, size: u8.byteLength, buf: u8.slice().buffer };
      return Promise.resolve();
    }
    var copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    return withStore(CHUNK, 'readwrite', function (tx, set) {
      tx.objectStore(CHUNK).put({ key: chunkKey(blobId, idx), blobId: blobId, idx: idx, size: copy.byteLength, buf: copy.buffer });
      set(true);
    });
  }

  function chunkGetAll(blobId) {
    if (memMode) {
      var out = [];
      Object.keys(memChunk).forEach(function (k) { if (memChunk[k].blobId === blobId) out.push(memChunk[k]); });
      return Promise.resolve(out);
    }
    return withStore(CHUNK, 'readonly', function (tx, set) {
      var r = tx.objectStore(CHUNK).getAll();
      r.onsuccess = function () {
        var all = r.result || [];
        set(all.filter(function (c) { return c && c.blobId === blobId; }));
      };
    });
  }

  function chunkDelAll(blobId) {
    if (memMode) {
      Object.keys(memChunk).forEach(function (k) { if (memChunk[k].blobId === blobId) delete memChunk[k]; });
      return Promise.resolve();
    }
    return withStore(CHUNK, 'readwrite', function (tx) {
      var store = tx.objectStore(CHUNK);
      var idx = store.index('blobId');
      var r = idx.openKeyCursor(IDBKeyRange.only(blobId));
      r.onsuccess = function () {
        var c = r.result;
        if (c) { store.delete(c.primaryKey); c.continue(); }
      };
    });
  }

  /* ---------------- 작은 도우미 ---------------- */
  function jsonResp(obj, status) {
    return new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
  function bufResp(buf, mime) {
    return new Response(buf, {
      status: 200,
      headers: { 'Content-Type': mime || 'application/octet-stream', 'Cache-Control': 'no-store' }
    });
  }
  function headerOf(init, name) {
    var h = init && init.headers;
    if (!h) return '';
    try {
      if (typeof h.get === 'function') return h.get(name) || '';
      name = String(name).toLowerCase();
      for (var k in h) if (String(k).toLowerCase() === name) return String(h[k]);
    } catch (e) {}
    return '';
  }
  function parseJSON(v) {
    if (!v) return {};
    if (typeof v !== 'string') return {};
    try { return JSON.parse(v); } catch (e) { return {}; }
  }
  function randHex(n) {
    var s = '';
    try {
      var a = new Uint8Array(Math.ceil(n / 2));
      crypto.getRandomValues(a);
      for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
    } catch (e) {
      for (var j = 0; j < n; j++) s += Math.floor(Math.random() * 16).toString(16);
    }
    return s.slice(0, n);
  }
  function b64ToU8(str) {
    var bin = atob(str);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bodyBytes(init) {
    var b = init && init.body;
    if (b == null) return Promise.resolve(new Uint8Array(0));
    if (typeof b === 'string') {
      try { return Promise.resolve(new TextEncoder().encode(b)); }
      catch (e) { return Promise.reject(e); }
    }
    if (typeof Blob !== 'undefined' && b instanceof Blob) {
      return b.arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
    }
    if (typeof ArrayBuffer !== 'undefined' && b instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(b));
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(b)) {
      return Promise.resolve(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
    }
    return Promise.reject(new Error('unsupported-body'));
  }
  function metaOut(m) {
    return {
      blobId: m.id, name: m.name, mime: m.mime, bytes: m.bytes, chunks: m.chunks,
      chunkSize: m.chunkSize, ready: m.status === 'ready',
      createdAt: m.created ? Math.floor(m.created / 1000) : null
    };
  }
  function byIdx(a, b) { return (a.idx || 0) - (b.idx || 0); }
  function bufOf(rec) {
    if (!rec) return null;
    if (rec.buf instanceof ArrayBuffer) return rec.buf;
    if (rec.buf && rec.buf.buffer) return rec.buf.buffer.slice(rec.buf.byteOffset || 0, (rec.buf.byteOffset || 0) + rec.buf.byteLength);
    return null;
  }

  function hexOf(ab) {
    var u = new Uint8Array(ab), s = '', h = '0123456789abcdef';
    for (var i = 0; i < u.length; i++) s += h[(u[i] >> 4) & 15] + h[u[i] & 15];
    return s;
  }

  async function dropBlob(id) {
    await chunkDelAll(id);
    await metaDel(id);
  }

  /* ---------------- API 처리 ---------------- */
  async function handleApi(sub, url, init) {
    var method = String((init && init.method) || 'GET').toUpperCase();
    var q = url.searchParams;

    /* 앱이 시작할 때 서버가 있는지 확인하는 주소 */
    if (sub === 'load' && method === 'GET') {
      return jsonResp({ app: 'jh-studio-v4', api: 1, blob: 1, maxChunk: CHUNK_MAX, static: true });
    }

    /* 저장 공간 시트 — 브라우저(IndexedDB)에 쌓인 큰 파일 현황 */
    if (sub === 'storage' && method === 'GET') {
      var all = await metaAll();
      var ready = all.filter(function (m) { return m.status === 'ready'; });
      var pending = all.filter(function (m) { return m.status !== 'ready'; });
      var sum = function (arr, f) { return arr.reduce(function (a, m) { return a + (f(m) || 0); }, 0); };
      var isFont = function (m) { return /^font\//i.test(String(m.mime || '')); };
      var fonts = ready.filter(isFont), others = ready.filter(function (m) { return !isFont(m); });
      return jsonResp({
        ok: true,
        blobs: ready.length, bytes: sum(ready, function (m) { return m.bytes; }),
        pending: pending.length, pendingBytes: sum(pending, function (m) { return m.bytes; }),
        fonts: fonts.length, fontBytes: sum(fonts, function (m) { return m.bytes; }),
        others: others.length, otherBytes: sum(others, function (m) { return m.bytes; }),
        maxChunk: CHUNK_MAX, static: true
      });
    }

    /* 파일 하나 올리기 시작 */
    if (sub === 'blob/init' && method === 'POST') {
      var ib = parseJSON(init.body);
      var bytes = parseInt(ib.bytes, 10) || 0;
      if (bytes <= 0) return jsonResp({ error: 'bytes-required' }, 400);
      if (bytes > BLOB_MAX) return jsonResp({ error: 'too-large' }, 413);
      var nchunks = parseInt(ib.chunks, 10) || Math.ceil(bytes / CHUNK_MAX);
      if (nchunks <= 0 || nchunks * CHUNK_MAX < bytes) return jsonResp({ error: 'bad-chunks' }, 400);
      var blobId = 'bl_' + randHex(16);
      var now = Date.now();
      /* 6시간 넘게 commit 되지 않은 찌꺼기 정리 */
      try {
        var old = await metaAll();
        for (var oi = 0; oi < old.length; oi++) {
          var om = old[oi];
          if (om.status !== 'ready' && now - (om.created || 0) > 6 * 3600 * 1000) await dropBlob(om.id);
        }
      } catch (e) {}
      await metaPut({
        id: blobId, name: String(ib.name || 'file').slice(0, 120), mime: String(ib.mime || 'application/octet-stream').slice(0, 80),
        bytes: bytes, chunkSize: CHUNK_MAX, chunks: nchunks, status: 'init', created: now, committed: 0
      });
      return jsonResp({ blobId: blobId, chunkSize: CHUNK_MAX, chunks: nchunks });
    }

    /* 청크 하나 올리기 */
    if (sub === 'blob/chunk' && method === 'POST') {
      var cid = q.get('blob') || '';
      var idx = parseInt(q.get('i') || '0', 10);
      if (!cid) return jsonResp({ error: 'no-blob' }, 400);
      if (!isFinite(idx) || idx < 0) return jsonResp({ error: 'bad-index' }, 400);
      var cm = await metaGet(cid);
      if (!cm) return jsonResp({ error: 'no-such-blob' }, 404);
      if (idx >= cm.chunks) return jsonResp({ error: 'index-out-of-range' }, 400);
      var data;
      var ctype = String(headerOf(init, 'content-type') || '').toLowerCase();
      if (ctype.indexOf('json') >= 0) {
        var jb = parseJSON(init.body);
        if (!jb.data || typeof jb.data !== 'string') return jsonResp({ error: 'no-data' }, 400);
        data = b64ToU8(jb.data);
      } else {
        data = await bodyBytes(init);
      }
      if (!data || !data.byteLength) return jsonResp({ error: 'empty-chunk' }, 400);
      if (data.byteLength > CHUNK_MAX) return jsonResp({ error: 'chunk-too-large', max: CHUNK_MAX }, 413);
      await chunkPut(cid, idx, data);
      var have = await chunkGetAll(cid);
      var storedBytes = have.reduce(function (a, c) { return a + (c.size || 0); }, 0);
      return jsonResp({ ok: true, idx: idx, size: data.byteLength, stored: have.length, storedBytes: storedBytes });
    }

    /* 올리기 확정 */
    if (sub === 'blob/commit' && method === 'POST') {
      var cb = parseJSON(init.body);
      var kid = String(cb.blobId || '');
      if (!kid) return jsonResp({ error: 'no-blob' }, 400);
      var km = await metaGet(kid);
      if (!km) return jsonResp({ error: 'no-such-blob' }, 404);
      var parts = (await chunkGetAll(kid)).sort(byIdx);
      var total = parts.reduce(function (a, c) { return a + (c.size || 0); }, 0);
      if (parts.length !== km.chunks || total !== km.bytes) {
        var haveI = Object.create(null);
        parts.forEach(function (c) { haveI[c.idx] = 1; });
        var missing = [];
        for (var ci = 0; ci < km.chunks && missing.length < 50; ci++) if (!haveI[ci]) missing.push(ci);
        return jsonResp({ error: 'incomplete', chunks: parts.length, expected: km.chunks, missing: missing }, 409);
      }
      km.status = 'ready';
      km.committed = Date.now();
      var sha = '';
      try {
        if (window.crypto && crypto.subtle && crypto.subtle.digest) {
          var whole = new Uint8Array(total), at = 0;
          for (var pi = 0; pi < parts.length; pi++) { whole.set(new Uint8Array(bufOf(parts[pi])), at); at += parts[pi].size || 0; }
          sha = hexOf(await crypto.subtle.digest('SHA-256', whole));
          km.sha256 = sha;
        }
      } catch (e) {}
      await metaPut(km);
      var kout = metaOut(km);
      if (sha) kout.sha256 = sha;
      return jsonResp(kout);
    }

    /* 참조하지 않는 blob 정리 */
    if (sub === 'blob/prune' && method === 'POST') {
      var pb = parseJSON(init.body);
      var keep = pb.keep;
      if (!keep || !keep.length) return jsonResp({ error: 'keep-required' }, 400);
      var age = (pb.age == null) ? 600 : parseInt(pb.age, 10) || 0;
      var keepSet = Object.create(null);
      keep.forEach(function (x) { keepSet[String(x)] = 1; });
      var cutoff = Date.now() - age * 1000;
      var pa = await metaAll();
      var removed = 0, freed = 0;
      for (var p = 0; p < pa.length && removed < 200; p++) {
        var pm = pa[p];
        if (pm.status === 'ready' && pm.committed && pm.committed < cutoff && !keepSet[pm.id]) {
          await dropBlob(pm.id); removed++; freed += pm.bytes || 0;
        }
      }
      return jsonResp({ ok: true, removed: removed, bytes: freed });
    }

    /* 이름·크기로 완료된 blob 찾기 (본문을 잃었을 때 다시 연결) */
    if (sub === 'blob/find' && method === 'GET') {
      var fname = (q.get('name') || '').trim();
      var fmime = (q.get('mime') || '').trim();
      var fbytes = parseInt(q.get('bytes') || '0', 10) || 0;
      if (!fname && !fbytes) return jsonResp({ error: 'name-or-bytes-required' }, 400);
      var fa = (await metaAll()).filter(function (m) { return m.status === 'ready'; });
      var match = fa.filter(function (m) {
        if (fbytes && m.bytes !== fbytes) return false;
        if (fname && m.name !== fname) return false;
        if (fmime && m.mime !== fmime) return false;
        return true;
      });
      if (!match.length && fname && fbytes) {
        match = fa.filter(function (m) { return m.name === fname; });
      }
      match.sort(function (a, b) { return (b.committed || 0) - (a.committed || 0); });
      return jsonResp({
        ok: true,
        blobs: match.slice(0, 8).map(function (m) {
          return { blobId: m.id, name: m.name, mime: m.mime, bytes: m.bytes, chunks: m.chunks };
        })
      });
    }

    /* blob 하나 통째로 */
    var mFull = sub.match(/^blob\/([^/]+)\/(full|meta)$/);
    if (mFull && method === 'GET') {
      var fid = decodeURIComponent(mFull[1]);
      var fm = await metaGet(fid);
      if (!fm) return jsonResp({ error: 'no-such-blob' }, 404);
      if (mFull[2] === 'meta') return jsonResp(metaOut(fm));
      if (fm.status !== 'ready') return jsonResp({ error: 'no-such-blob' }, 404);
      var fparts = (await chunkGetAll(fid)).sort(byIdx);
      if (fparts.length !== fm.chunks) return jsonResp({ error: 'incomplete' }, 409);
      var fsize = 0;
      fparts.forEach(function (c) { fsize += c.size || 0; });
      if (fsize !== fm.bytes) return jsonResp({ error: 'size-mismatch' }, 409);
      var fout = new Uint8Array(fsize), fat = 0;
      for (var fi = 0; fi < fparts.length; fi++) { fout.set(new Uint8Array(bufOf(fparts[fi])), fat); fat += fparts[fi].size || 0; }
      return bufResp(fout.buffer, fm.mime || 'application/octet-stream');
    }

    /* blob 청크 하나 읽기 */
    var mChunk = sub.match(/^blob\/([^/]+)\/chunk\/(\d+)$/);
    if (mChunk && method === 'GET') {
      var gid = decodeURIComponent(mChunk[1]);
      var gidx = parseInt(mChunk[2], 10);
      var got = (await chunkGetAll(gid)).filter(function (c) { return c.idx === gidx; })[0];
      if (!got) return jsonResp({ error: 'no-such-chunk' }, 404);
      var gbuf = bufOf(got);
      if (!gbuf) return jsonResp({ error: 'no-such-chunk' }, 404);
      return bufResp(gbuf);
    }

    /* blob 삭제 */
    var mDel = sub.match(/^blob\/([^/]+)$/);
    if (mDel && method === 'DELETE') {
      var did = decodeURIComponent(mDel[1]);
      var dm = await metaGet(did);
      if (!dm) return jsonResp({ ok: true, removed: 0 });
      await dropBlob(did);
      return jsonResp({ ok: true, removed: 1 });
    }

    return jsonResp({ error: 'not-found' }, 404);
  }

  /* ---------------- fetch 가로채기 ---------------- */
  if (realFetch) {
    window.fetch = function (input, init) {
      var urlStr = '';
      try { urlStr = (typeof input === 'string') ? input : ((input && input.url) || ''); } catch (e) {}
      if (urlStr) {
        var u = null;
        try { u = new URL(urlStr, location.href); } catch (e) { u = null; }
        if (u && u.origin === location.origin) {
          var base = location.pathname.replace(/[^/]*$/, '');
          var prefix = base + 'api/';
          if (u.pathname.indexOf(prefix) === 0) {
            var sub = u.pathname.slice(prefix.length);
            return handleApi(sub, u, init || {}).catch(function (err) {
              try { console.warn('[static-adapter] api ' + sub + ' failed', err); } catch (e) {}
              return jsonResp({ error: String((err && err.message) || err || 'error') }, 500);
            });
          }
        }
      }
      return realFetch(input, init);
    };
  }

  /* ---------------- 피클 채팅 전용 링크(prompt:) ---------------- */
  /* 웹 버전에는 채팅이 없으므로, 누르면 페이지를 떠나지 않고 안내만 띄운다. */
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var a = null;
    try { a = (t && t.closest) ? t.closest('a[href^="prompt:"]') : null; } catch (e) { a = null; }
    if (!a) return;
    ev.preventDefault();
    var msg = '웹 버전에서는 채팅으로 보낼 수 없어요.';
    if (a.id === 'btnExportChat') msg = '웹 버전에서는 채팅으로 보낼 수 없어요 · 내보낸 뒤 저장 버튼을 눌러 내려받으세요.';
    else if (a.id === 'aiSend') msg = '웹 버전에서는 채팅 요청을 보낼 수 없어요 · ‘즉시 그리기’를 눌러 보세요.';
    try { if (typeof window.toast === 'function') window.toast(msg); } catch (e) {}
  }, true);
})();
