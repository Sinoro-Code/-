'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('VisionPOS server API & persistence', () => {
  let tmpDir;
  let serverMod;
  let baseUrl;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiku-server-test-'));
    process.env.VISIONPOS_DATA_DIR = tmpDir;
    const serverPath = require.resolve('../server.js');
    delete require.cache[serverPath];
    serverMod = require('../server.js');

    await new Promise((resolve) => {
      serverMod.server.listen(0, '127.0.0.1', () => {
        const addr = serverMod.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (serverMod && serverMod.server) {
      await new Promise((resolve) => serverMod.server.close(resolve));
    }
    if (serverMod && typeof serverMod.flushDiskWriteSync === 'function') {
      serverMod.flushDiskWriteSync();
    }
    delete process.env.VISIONPOS_DATA_DIR;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/products create & update preserve neuralDescriptors and photo*Slots while stripping _f32* caches', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '測試紅茶拿鐵',
        price: 65,
        cost: 30,
        stock: 15,
        expiryDate: '2027-01-01',
        category: '飲品',
        photoSlots: ['thumb-0', 'thumb-1'],
        photoFullSlots: ['full-0', 'full-1'],
        photoDescriptorSlots: [['q1:aaa'], ['q1:bbb']],
        photoNeuralSlots: ['N2:slot0', 'N2:slot1'],
        descriptors: ['q1:aaa', 'q1:bbb'],
        neuralDescriptors: ['N2:slot0', 'N2:slot1'],
        descriptorVersion: 4,
        isCameraRegistered: true,
        _f32Neural: [[1, 2, 3]],
        _f32Descs: [[4, 5, 6]]
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.deepEqual(created.product.neuralDescriptors, ['N2:slot0', 'N2:slot1']);
    assert.deepEqual(created.product.photoSlots, ['thumb-0', 'thumb-1']);
    assert.deepEqual(created.product.photoFullSlots, ['full-0', 'full-1']);
    assert.deepEqual(created.product.photoDescriptorSlots, [['q1:aaa'], ['q1:bbb']]);
    assert.deepEqual(created.product.photoNeuralSlots, ['N2:slot0', 'N2:slot1']);
    assert.equal(created.product.descriptorVersion, 4);
    assert.equal(created.product._f32Neural, undefined);
    assert.equal(created.product._f32Descs, undefined);

    // Update product preserving new arrays and stripping injected _ keys
    const updateRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: created.product.id,
        name: '測試紅茶拿鐵(升級)',
        price: 70,
        neuralDescriptors: ['N2:slot0', 'N2:slot1', 'N2:slot2'],
        photoFullSlots: ['full-0', 'full-1', 'full-2'],
        _f32NeuralLen: 3
      })
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.ok, true);
    assert.equal(updated.mode, 'updated');
    assert.deepEqual(updated.product.neuralDescriptors, ['N2:slot0', 'N2:slot1', 'N2:slot2']);
    assert.deepEqual(updated.product.photoFullSlots, ['full-0', 'full-1', 'full-2']);
    assert.equal(updated.product._f32NeuralLen, undefined);
  });

  it('PATCH /api/products/:id supports up to 40 descriptors and neuralDescriptors updates', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '四十特徵商品',
        price: 100,
        stock: 5
      })
    });
    const { product } = await createRes.json();
    const fortyDescs = Array.from({ length: 40 }, (_, i) => `q1:desc-${i}`);

    const patchRes = await fetch(`${baseUrl}/api/products/${encodeURIComponent(product.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        descriptors: fortyDescs,
        neuralDescriptors: ['N2:patched'],
        photoNeuralSlots: ['N2:patched', null],
        _f32Neural: ['bad']
      })
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.product.descriptors.length, 40);
    assert.deepEqual(patched.product.neuralDescriptors, ['N2:patched']);
    assert.deepEqual(patched.product.photoNeuralSlots, ['N2:patched', null]);
    assert.equal(patched.product._f32Neural, undefined);
  });

  it('POST /api/products/bulk handles omitted stock/minStock without NaN, respects stock=0, and retains neural fields', async () => {
    const bulkRes = await fetch(`${baseUrl}/api/products/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        products: [
          {
            id: 'bulk-default-stock',
            name: '省略庫存預設商品',
            price: 50,
            neuralDescriptors: ['N2:bulk1'],
            photoFullSlots: ['full-bulk-1'],
            _f32Neural: [999]
          },
          {
            id: 'bulk-zero-stock',
            name: '零庫存商品',
            price: 80,
            stock: 0,
            minStock: 0
          }
        ]
      })
    });
    assert.equal(bulkRes.status, 200);
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.ok, true);

    const defItem = bulkData.products.find((p) => p.id === 'bulk-default-stock');
    const zeroItem = bulkData.products.find((p) => p.id === 'bulk-zero-stock');
    assert.equal(defItem.stock, 10);
    assert.equal(defItem.minStock, 5);
    assert.deepEqual(defItem.neuralDescriptors, ['N2:bulk1']);
    assert.deepEqual(defItem.photoFullSlots, ['full-bulk-1']);
    assert.equal(defItem._f32Neural, undefined);

    assert.equal(zeroItem.stock, 0);
    assert.equal(zeroItem.minStock, 0);
  });

  it('POST /api/checkout aggregates duplicate productId quantities and prevents negative stock', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '限量茶葉',
        price: 200,
        stock: 4
      })
    });
    const { product } = await createRes.json();

    // Duplicate line items summing to 6 > stock 4 must fail atomically with 400
    const badRes = await fetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { productId: product.id, quantity: 3 },
          { productId: product.id, quantity: 3 }
        ]
      })
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.ok, false);

    // Stock must remain untouched at 4
    const stateRes = await fetch(`${baseUrl}/api/state`);
    const stateBody = await stateRes.json();
    const afterBad = stateBody.products.find((p) => p.id === product.id);
    assert.equal(afterBad.stock, 4);

    // Duplicate line items summing to 4 <= stock 4 succeeds and deduplicates updatedProducts
    const okRes = await fetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [
          { productId: product.id, quantity: 2 },
          { productId: product.id, quantity: 2 }
        ]
      })
    });
    assert.equal(okRes.status, 201);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.updatedProducts.length, 1);
    assert.equal(okBody.updatedProducts[0].stock, 0);

    // Sync flush writes clean store.json
    serverMod.flushDiskWriteSync();
    const savedRaw = fs.readFileSync(path.join(tmpDir, 'store.json'), 'utf8');
    assert.equal(savedRaw.includes('_f32Neural'), false);
    assert.equal(savedRaw.includes('_f32Descs'), false);
  });

  it('GET /api/health returns 3.9.0 status telemetry and security headers', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'healthy');
    assert.equal(body.version, '3.9.0');
    assert.equal(Number.isInteger(body.productCount), true);
  });

  it('VISIONPOS_ADMIN_PIN protects seed(force), reset, delete, backup, and restore with constant-time check', async () => {
    process.env.VISIONPOS_ADMIN_PIN = '2468';
    try {
      const noPinBackup = await fetch(`${baseUrl}/api/backup`);
      assert.equal(noPinBackup.status, 403);

      const badPinSeed = await fetch(`${baseUrl}/api/seed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-pin': '9999' },
        body: JSON.stringify({ force: true, products: [{ name: 'ShouldBlock', price: 10 }] })
      });
      assert.equal(badPinSeed.status, 403);

      const badPinRestore = await fetch(`${baseUrl}/api/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-pin': '0000' },
        body: JSON.stringify({ products: [] })
      });
      assert.equal(badPinRestore.status, 403);

      const badPinDelete = await fetch(`${baseUrl}/api/products/missing-id`, {
        method: 'DELETE',
        headers: { 'x-admin-pin': '0000' }
      });
      assert.equal(badPinDelete.status, 403);

      const okPinBackup = await fetch(`${baseUrl}/api/backup`, {
        headers: { 'x-admin-pin': '2468' }
      });
      assert.equal(okPinBackup.status, 200);

      const okPinDelete = await fetch(`${baseUrl}/api/products/missing-id`, {
        method: 'DELETE',
        headers: { 'x-admin-pin': '2468' }
      });
      assert.equal(okPinDelete.status, 404);
    } finally {
      delete process.env.VISIONPOS_ADMIN_PIN;
    }
  });

  it('GET /api/backup and POST /api/restore round-trip store data and strip _f32* caches', async () => {
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'backup-prod-1',
        name: '備份還原商品',
        price: 150,
        stock: 7
      })
    });
    assert.equal(createRes.status, 201);

    const backupRes = await fetch(`${baseUrl}/api/backup`);
    assert.equal(backupRes.status, 200);
    assert.ok((backupRes.headers.get('content-disposition') || '').includes('jiku-backup-'));
    const snapshot = await backupRes.json();
    assert.equal(snapshot.schemaVersion, 2);
    assert.ok(snapshot.products.some((p) => p.id === 'backup-prod-1'));

    const resetRes = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: [] })
    });
    assert.equal(resetRes.status, 200);

    snapshot.products[0]._f32Neural = [1, 2, 3];
    const restoreRes = await fetch(`${baseUrl}/api/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot)
    });
    assert.equal(restoreRes.status, 200);
    const restoredMeta = await restoreRes.json();
    assert.equal(restoredMeta.ok, true);
    assert.ok(restoredMeta.restoredProducts >= 1);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    const stateBody = await stateRes.json();
    const restoredProd = stateBody.products.find((p) => p.id === 'backup-prod-1');
    assert.ok(restoredProd);
    assert.equal(restoredProd._f32Neural, undefined);
  });

  it('Rolling store.json.bak crash recovery restores valid catalog when store.json is corrupted', () => {
    const recoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jiku-recovery-'));
    const serverPath = require.resolve('../server.js');
    try {
      process.env.VISIONPOS_DATA_DIR = recoveryDir;
      delete require.cache[serverPath];
      const mod1 = require('../server.js');
      mod1.store.products.push({ id: 'rec-1', name: '災難復原商品', price: 99, stock: 5 });
      mod1.flushDiskWriteSync();
      mod1.flushDiskWriteSync(); // Second flush copies previous store.json -> store.json.bak

      assert.equal(fs.existsSync(path.join(recoveryDir, 'store.json.bak')), true);
      fs.writeFileSync(path.join(recoveryDir, 'store.json'), '{CORRUPT_JSON_PAYLOAD', 'utf8');

      delete require.cache[serverPath];
      const mod2 = require('../server.js');
      assert.ok(mod2.store.products.some((p) => p.id === 'rec-1'));
      assert.ok(fs.readdirSync(recoveryDir).some((f) => f.startsWith('store.json.corrupt.')));
    } finally {
      delete require.cache[serverPath];
      process.env.VISIONPOS_DATA_DIR = tmpDir;
      fs.rmSync(recoveryDir, { recursive: true, force: true });
    }
  });

  it('Neutralizes CSV formulas, enforces 413 payload limit, blocks static traversal, and defaults descriptorVersion to 5', async () => {
    const http = require('node:http');

    // 1. Default descriptorVersion === 5 on create and bulk
    const createRes = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'csv-formula-prod',
        name: '=SUM(A1:A2)',
        price: 100,
        stock: 5
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.product.descriptorVersion, 5);

    const bulkRes = await fetch(`${baseUrl}/api/products/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products: [{ id: 'bulk-v5', name: 'BulkV5', price: 50 }] })
    });
    assert.equal(bulkRes.status, 200);
    const bulkBody = await bulkRes.json();
    assert.equal(bulkBody.products.find((p) => p.id === 'bulk-v5').descriptorVersion, 5);

    // 2. CSV formula injection prevention
    const checkoutRes = await fetch(`${baseUrl}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ productId: 'csv-formula-prod', quantity: 1 }] })
    });
    assert.equal(checkoutRes.status, 201);

    const exportRes = await fetch(`${baseUrl}/api/orders/export`);
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.headers.get('x-content-type-options'), 'nosniff');
    const csvText = await exportRes.text();
    assert.ok(csvText.includes(`"'=SUM(A1:A2)x1"`), `Expected CSV formula prefix neutralization in: ${csvText}`);

    // 3. Payload size 413 handling
    process.env.VISIONPOS_MAX_BODY_BYTES = '1024';
    try {
      const bigRes = await fetch(`${baseUrl}/api/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Big', spec: 'A'.repeat(2048) })
      });
      assert.equal(bigRes.status, 413);
    } finally {
      delete process.env.VISIONPOS_MAX_BODY_BYTES;
    }

    // 4. Encoded path traversal blocked
    const parsedUrl = new URL(baseUrl);
    const traversalStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: parsedUrl.hostname, port: parsedUrl.port, path: '/%2e%2e/server.js', method: 'GET' },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.ok(traversalStatus === 403 || traversalStatus === 404, `Expected 403/404, got ${traversalStatus}`);
  });

  it('Multi-origin CORS automatically permits Android APK origin unless opted out', async () => {
    const prevCors = process.env.VISIONPOS_CORS_ORIGIN;
    const prevAllowApk = process.env.VISIONPOS_ALLOW_APK_ORIGIN;
    process.env.VISIONPOS_CORS_ORIGIN = 'https://jiku.example.com, https://admin.example.com/';
    delete process.env.VISIONPOS_ALLOW_APK_ORIGIN;

    try {
      // 1. Allowed configured web origin
      const resWeb = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://jiku.example.com' }
      });
      assert.equal(resWeb.status, 200);
      assert.equal(resWeb.headers.get('access-control-allow-origin'), 'https://jiku.example.com');
      assert.ok((resWeb.headers.get('vary') || '').includes('Origin'));

      // 2. Android APK virtual origin automatically allowed
      const resApk = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://visionpos.local' }
      });
      assert.equal(resApk.status, 200);
      assert.equal(resApk.headers.get('access-control-allow-origin'), 'https://visionpos.local');
      assert.ok((resApk.headers.get('vary') || '').includes('Origin'));

      // 3. Preflight OPTIONS echoes matching APK origin with Vary: Origin
      const resOpt = await fetch(`${baseUrl}/api/products`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://visionpos.local' }
      });
      assert.equal(resOpt.status, 204);
      assert.equal(resOpt.headers.get('access-control-allow-origin'), 'https://visionpos.local');
      assert.ok((resOpt.headers.get('vary') || '').includes('Origin'));

      // 4. Untrusted origin does NOT receive echoed origin or '*'
      const resEvil = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://evil.example.net' }
      });
      assert.equal(resEvil.status, 200);
      assert.equal(resEvil.headers.get('access-control-allow-origin'), 'https://jiku.example.com');

      // 5. Explicit opt-out blocks APK origin
      process.env.VISIONPOS_ALLOW_APK_ORIGIN = 'false';
      const resApkBlocked = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://visionpos.local' }
      });
      assert.equal(resApkBlocked.status, 200);
      assert.equal(resApkBlocked.headers.get('access-control-allow-origin'), 'https://jiku.example.com');
    } finally {
      if (prevCors === undefined) delete process.env.VISIONPOS_CORS_ORIGIN;
      else process.env.VISIONPOS_CORS_ORIGIN = prevCors;
      if (prevAllowApk === undefined) delete process.env.VISIONPOS_ALLOW_APK_ORIGIN;
      else process.env.VISIONPOS_ALLOW_APK_ORIGIN = prevAllowApk;
    }
  });
});
