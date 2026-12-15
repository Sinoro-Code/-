'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadVisionEngine() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vision-engine.js'), 'utf8');
  const sandbox = {
    Buffer,
    console,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Float32Array,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    window: {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'vision-engine.js' });
  return sandbox.VisionEngine;
}

function makeNeuralVector(dim, seed) {
  const vec = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    vec[i] = Math.sin((i + 1) * (seed + 1) * 0.37);
  }
  let mean = 0;
  for (let i = 0; i < dim; i++) mean += vec[i];
  mean /= dim;
  let norm = 0;
  for (let i = 0; i < dim; i++) {
    vec[i] -= mean;
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

function dotProduct(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i] * b[i];
  return d;
}

test('ensureProductNeuralCache keeps _f32Neural* non-enumerable and invalidates on same-length array swap', () => {
  const VisionEngine = loadVisionEngine();
  const vecA = makeNeuralVector(1280, 1);
  const vecB = makeNeuralVector(1280, 9);
  const packedA = VisionEngine.packNeuralInt8(vecA);
  const packedB = VisionEngine.packNeuralInt8(vecB);

  const product = {
    id: 'prd-1',
    name: '測試商品',
    neuralDescriptors: [packedA]
  };

  const cachedA = VisionEngine.ensureProductNeuralCache(product);
  assert.equal(cachedA.length, 1);
  assert.ok(dotProduct(cachedA[0], vecA) > 0.99);

  // Cache properties must not leak into Object.keys or JSON.stringify
  assert.deepEqual(Object.keys(product), ['id', 'name', 'neuralDescriptors']);
  const serialized = JSON.stringify(product);
  assert.equal(serialized.includes('_f32Neural'), false);
  assert.equal(serialized.includes('_f32NeuralLen'), false);
  assert.equal(serialized.includes('_f32NeuralSource'), false);

  // Swap neuralDescriptors with a new array of the SAME length (1)
  product.neuralDescriptors = [packedB];
  const cachedB = VisionEngine.ensureProductNeuralCache(product);
  assert.equal(cachedB.length, 1);
  assert.ok(dotProduct(cachedB[0], vecB) > 0.99, 'Expected cache invalidation to decode vecB');
  assert.ok(dotProduct(cachedB[0], vecA) < 0.3, 'Expected stale vecA cache not to be returned');
});

test('matchNeuralProducts skips unregistered virtual presets and reports skippedCount for non-neural products', () => {
  const VisionEngine = loadVisionEngine();
  const vecA = makeNeuralVector(1280, 2);
  const vecOther = makeNeuralVector(1280, 17);
  const packedA = VisionEngine.packNeuralInt8(vecA);
  const packedOther = VisionEngine.packNeuralInt8(vecOther);

  const virtualPreset = {
    id: 'prd-preset-coffee',
    name: '虛擬咖啡',
    virtualPresetId: 'preset-coffee',
    isCameraRegistered: false,
    neuralDescriptors: [packedOther]
  };

  const nonNeuralMerchant = {
    id: 'prd-non-neural',
    name: '未升級CCVD商品',
    isCameraRegistered: true,
    descriptors: ['q1:dummy']
  };

  const neuralMerchant = {
    id: 'prd-neural',
    name: '已升級神經商品',
    isCameraRegistered: true,
    neuralDescriptors: [packedA]
  };

  // Match case: neuralMerchant matches vecA, virtualPreset skipped, nonNeuralMerchant counted as skipped
  const hitRes = VisionEngine.matchNeuralProducts(vecA, [virtualPreset, nonNeuralMerchant, neuralMerchant], 0.58);
  assert.ok(hitRes);
  assert.equal(hitRes.matched, true);
  assert.equal(hitRes.product.id, 'prd-neural');
  assert.equal(hitRes.evaluatedCount, 1);
  assert.equal(hitRes.skippedCount, 1);

  // Miss case: query matches virtualPreset only -> must NOT match virtualPreset, and reports skippedCount=1
  const missRes = VisionEngine.matchNeuralProducts(vecOther, [virtualPreset, nonNeuralMerchant, neuralMerchant], 0.58);
  assert.ok(missRes);
  assert.equal(missRes.matched, false);
  assert.equal(missRes.product, null);
  assert.equal(missRes.evaluatedCount, 1);
  assert.equal(missRes.skippedCount, 1);

  // All-skipped case -> returns null so caller falls back directly to CCVD
  const noneRes = VisionEngine.matchNeuralProducts(vecOther, [virtualPreset, nonNeuralMerchant], 0.58);
  assert.equal(noneRes, null);
});

test('computeSceneTextureEnergy distinguishes blank scenes from textured scenes', () => {
  const VisionEngine = loadVisionEngine();
  const size = VisionEngine.ATLAS_SIZE; // 88
  const blank = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < blank.length; i += 4) {
    blank[i] = 240;
    blank[i + 1] = 240;
    blank[i + 2] = 240;
    blank[i + 3] = 255;
  }
  const blankEnergy = VisionEngine.computeSceneTextureEnergy(blank, size);
  assert.ok(blankEnergy < 3.0, `Expected blank energy < 3.0, got ${blankEnergy}`);

  const textured = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const val = ((x >> 2) + (y >> 2)) % 2 === 0 ? 235 : 25;
      textured[idx] = val;
      textured[idx + 1] = val;
      textured[idx + 2] = val;
      textured[idx + 3] = 255;
    }
  }
  const texturedEnergy = VisionEngine.computeSceneTextureEnergy(textured, size);
  assert.ok(texturedEnergy > 10.0, `Expected textured energy > 10.0, got ${texturedEnergy}`);
});

function loadVisionEngineWithEnv(custom = {}) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vision-engine.js'), 'utf8');
  const headChildren = [];
  const attrsSymbolMap = new WeakMap();
  const makeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      src: '',
      async: false,
      type: '',
      textContent: '',
      parentNode: null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatchEvent: (ev) => {
        const list = listeners.get(ev.type) || [];
        list.forEach((fn) => fn(ev));
      }
    };
    attrsSymbolMap.set(node, attrs);
    return node;
  };

  const sandbox = {
    Buffer,
    console,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    Map,
    Set,
    Float32Array,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    document: custom.document || {
      head: {
        appendChild: (node) => {
          node.parentNode = {
            removeChild: (child) => {
              const idx = headChildren.indexOf(child);
              if (idx >= 0) headChildren.splice(idx, 1);
              child.parentNode = null;
            }
          };
          headChildren.push(node);
          if (custom.onAppendScript) {
            custom.onAppendScript(node, sandbox, headChildren);
          }
        }
      },
      querySelector: (sel) => {
        const m = /script\[data-neural-src="([^"]+)"\]/.exec(sel);
        if (m) {
          return headChildren.find((n) => n.getAttribute('data-neural-src') === m[1]) || null;
        }
        return null;
      },
      createElement: (tag) => {
        if (tag === 'canvas') {
          return {
            width: 224,
            height: 224,
            getContext: () => ({
              drawImage: () => {}
            })
          };
        }
        return makeNode(tag);
      }
    },
    caches: custom.caches,
    fetch: custom.fetch,
    tf: custom.tf,
    mobilenet: custom.mobilenet,
    Image: custom.Image,
    window: {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'vision-engine.js' });
  return { VisionEngine: sandbox.VisionEngine, sandbox, headChildren };
}

function makeOrthogonalBasis(dim, count) {
  const basis = [];
  for (let b = 0; b < count; b++) {
    const v = new Float32Array(dim);
    for (let i = 0; i < dim; i++) {
      v[i] = Math.sin((i + 1) * (b + 1) * 0.43 + b * 1.1);
    }
    for (let prev = 0; prev < b; prev++) {
      let d = 0;
      for (let i = 0; i < dim; i++) d += v[i] * basis[prev][i];
      for (let i = 0; i < dim; i++) v[i] -= d * basis[prev][i];
    }
    let norm = 0;
    for (let i = 0; i < dim; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    for (let i = 0; i < dim; i++) v[i] /= norm;
    basis.push(v);
  }
  return basis;
}

function sliceCosine(a, b, start, end) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = start; i < end; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-8 ? dot / denom : 0;
}

test('CCVD-144 v5 exposes version 5 and preserves white-balance chromaticity under warm shift', () => {
  const VisionEngine = loadVisionEngine();
  assert.equal(VisionEngine.CCVD_DESCRIPTOR_VERSION, 5);

  const size = VisionEngine.SAMPLE_SIZE;
  const neutralRgba = new Uint8ClampedArray(size * size * 4);
  const warmRgba = new Uint8ClampedArray(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = x / size;
      const ny = y / size;
      const inCenter = nx > 0.25 && nx < 0.75 && ny > 0.25 && ny < 0.75;
      let r = 24;
      let g = 28;
      let b = 34;
      if (inCenter) {
        const stripe = ((x >> 2) + (y >> 2)) % 2 === 0;
        r = stripe ? 175 : 50;
        g = stripe ? 95 : 150;
        b = stripe ? 40 : 160;
      }
      neutralRgba[idx] = r;
      neutralRgba[idx + 1] = g;
      neutralRgba[idx + 2] = b;
      neutralRgba[idx + 3] = 255;

      warmRgba[idx] = Math.min(255, Math.round(r * 1.18));
      warmRgba[idx + 1] = Math.min(255, Math.round(g * 1.0));
      warmRgba[idx + 2] = Math.min(255, Math.round(b * 0.84));
      warmRgba[idx + 3] = 255;
    }
  }

  const vecNeutral = VisionEngine.extractCCVD144(neutralRgba, new Float32Array(VisionEngine.DESCRIPTOR_DIM));
  const vecWarm = VisionEngine.extractCCVD144(warmRgba, new Float32Array(VisionEngine.DESCRIPTOR_DIM));

  const fullSim = VisionEngine.cosineSimilarity144(vecNeutral, vecWarm);
  const partDSim = sliceCosine(vecNeutral, vecWarm, 128, 141);
  assert.ok(fullSim > 0.85, `Expected CCVD v5 similarity > 0.85 under warm WB shift, got ${fullSim}`);
  assert.ok(partDSim > 0.90, `Expected Part D white-balance chromaticity sim > 0.90, got ${partDSim}`);
});

test('matchProducts Stage 3 requires a single reference descriptor to pass both Color and Structure gates', () => {
  const VisionEngine = loadVisionEngine();

  const buildUnitVec = (colorIdx, structIdx, ringIdx, partDIdx, colorScale, structScale) => {
    const v = new Float32Array(VisionEngine.DESCRIPTOR_DIM);
    v[colorIdx] = colorScale;
    v[structIdx] = structScale;
    v[ringIdx] = 0.52;
    v[partDIdx] = 0.62;
    let norm = 0;
    for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
    norm = Math.sqrt(norm);
    for (let i = 0; i < v.length; i++) v[i] /= norm;
    return v;
  };

  // Query has strong Color [2] + Structure [80] + shared Ring [50] + Part D [130]
  const queryVec = buildUnitVec(2, 80, 50, 130, 0.41, 0.41);
  // refColorOnly matches Color [2] + shared dims, orthogonal Structure [92]
  const refColorOnly = buildUnitVec(2, 92, 50, 130, 0.41, 0.41);
  // refStructOnly matches Structure [80] + shared dims, orthogonal Color [10]
  const refStructOnly = buildUnitVec(10, 80, 50, 130, 0.41, 0.41);

  const prodSplit = {
    id: 'prd-split',
    name: 'Split Subvector Product',
    isCameraRegistered: true,
    descriptors: [
      VisionEngine.packDescriptorInt8(refColorOnly),
      VisionEngine.packDescriptorInt8(refStructOnly)
    ]
  };

  const splitRes = VisionEngine.matchProducts(queryVec, [prodSplit], 0.70, null, { sourceMode: 'webcam' });
  assert.ok(splitRes.similarity >= 0.75, `Expected combined cosine >= 0.75, got ${splitRes.similarity}`);
  assert.equal(splitRes.matched, false, 'Expected paired Stage 3 gate to reject split color/struct references');

  const prodPaired = {
    id: 'prd-paired',
    name: 'Paired Subvector Product',
    isCameraRegistered: true,
    descriptors: [VisionEngine.packDescriptorInt8(queryVec)]
  };
  const pairedRes = VisionEngine.matchProducts(queryVec, [prodPaired], 0.70, null, { sourceMode: 'webcam' });
  assert.equal(pairedRes.matched, true, 'Expected paired single reference to pass Stage 3 gate');
});

test('initNeuralEngine caches MobileNetV2 to IndexedDB on cold boot and reloads with inputRange [0, 1]', async () => {
  let coldLoadCfg = null;
  let savedUrl = null;
  let warmupDataCount = 0;
  let warmupDisposeCount = 0;

  const coldEnv = loadVisionEngineWithEnv({
    tf: {
      setBackend: async () => true,
      ready: async () => true,
      backend: () => null,
      tidy: (fn) => fn(),
      zeros: () => ({}),
      io: {
        listModels: async () => ({})
      }
    },
    mobilenet: {
      load: async (cfg) => {
        coldLoadCfg = cfg;
        return {
          model: {
            save: async (url) => {
              savedUrl = url;
              return {};
            }
          },
          infer: () => ({
            data: async () => {
              warmupDataCount++;
              return new Float32Array(1280);
            },
            dispose: () => {
              warmupDisposeCount++;
            }
          })
        };
      }
    }
  });

  const coldReady = await coldEnv.VisionEngine.initNeuralEngine();
  assert.equal(coldReady, true);
  assert.equal(coldEnv.VisionEngine.getNeuralStatus(), 'ready');
  assert.deepEqual(JSON.parse(JSON.stringify(coldLoadCfg)), { version: 2, alpha: 1.0 });
  assert.equal(savedUrl, 'indexeddb://jiku-mobilenet-v2-a10');
  assert.equal(warmupDataCount, 1);
  assert.equal(warmupDisposeCount, 1);

  let warmLoadCfg = null;
  let warmSaveCount = 0;
  const warmEnv = loadVisionEngineWithEnv({
    tf: {
      setBackend: async () => true,
      ready: async () => true,
      backend: () => null,
      tidy: (fn) => fn(),
      zeros: () => ({}),
      io: {
        listModels: async () => ({
          'indexeddb://jiku-mobilenet-v2-a10': { dateSaved: new Date() }
        })
      }
    },
    mobilenet: {
      load: async (cfg) => {
        warmLoadCfg = cfg;
        return {
          model: {
            save: async () => {
              warmSaveCount++;
            }
          },
          infer: () => ({
            data: async () => new Float32Array(1280),
            dispose: () => {}
          })
        };
      }
    }
  });

  const warmReady = await warmEnv.VisionEngine.initNeuralEngine();
  assert.equal(warmReady, true);
  assert.deepEqual(JSON.parse(JSON.stringify(warmLoadCfg)), {
    version: 2,
    alpha: 1.0,
    modelUrl: 'indexeddb://jiku-mobilenet-v2-a10',
    inputRange: [0, 1]
  });
  assert.equal(warmSaveCount, 0);
});

test('loadExternalScriptOnce cleans up failed scripts and retries via Cache Storage inline injection', async () => {
  let failNetwork = true;
  const mlCacheStore = new Map();

  const env = loadVisionEngineWithEnv({
    caches: {
      open: async (name) => ({
        match: async (url) => {
          const text = mlCacheStore.get(`${name}:${url}`);
          return text ? { ok: true, text: async () => text } : undefined;
        },
        put: async (url, res) => {
          const t = await res.text();
          mlCacheStore.set(`${name}:${url}`, t);
        }
      })
    },
    fetch: async () => {
      throw new Error('offline');
    },
    onAppendScript: (node, sandbox) => {
      if (node.textContent) {
        vm.runInContext(node.textContent, sandbox);
        return;
      }
      if (failNetwork) {
        queueMicrotask(() => node.onerror && node.onerror(new Error('network error')));
      }
    }
  });

  const firstAttempt = await env.VisionEngine.initNeuralEngine();
  assert.equal(firstAttempt, false);
  assert.equal(env.VisionEngine.getNeuralStatus(), 'offline');
  assert.equal(env.headChildren.length, 0, 'Failed <script> element must be removed for clean retry');

  failNetwork = false;
  mlCacheStore.set(
    'jiku-ml-v1:https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js',
    'globalThis.tf = { setBackend: async () => true, ready: async () => true, backend: () => null, tidy: (fn) => fn(), zeros: () => ({}), io: { listModels: async () => ({}) } };'
  );
  mlCacheStore.set(
    'jiku-ml-v1:https://cdn.jsdelivr.net/npm/@tensorflow-models/mobilenet@2.1.1/dist/mobilenet.min.js',
    'globalThis.mobilenet = { load: async () => ({ model: { save: async () => ({}) }, infer: () => ({ data: async () => new Float32Array(1280), dispose: () => {} }) }) };'
  );

  const retryAttempt = await env.VisionEngine.initNeuralEngine();
  assert.equal(retryAttempt, true);
  assert.equal(env.VisionEngine.getNeuralStatus(), 'ready');
  assert.equal(env.headChildren.length, 2);
  assert.equal(env.headChildren[0].getAttribute('data-loaded'), '1');
});

test('extractNeuralEmbeddingAsync awaits emb.data(), disposes tensor, and recovers WebGL context loss', async () => {
  let dataCalls = 0;
  let dataSyncCalls = 0;
  let disposeCalls = 0;
  let setBackendCalls = 0;
  let readyCalls = 0;
  let rejectNext = false;

  const glListeners = new Map();
  const glCanvas = {
    addEventListener: (type, fn) => {
      if (!glListeners.has(type)) glListeners.set(type, []);
      glListeners.get(type).push(fn);
    }
  };

  const env = loadVisionEngineWithEnv({
    tf: {
      setBackend: async () => {
        setBackendCalls++;
        return true;
      },
      ready: async () => {
        readyCalls++;
        return true;
      },
      backend: () => ({ gpgpu: { gl: { canvas: glCanvas } } }),
      tidy: (fn) => fn(),
      zeros: () => ({}),
      io: { listModels: async () => ({}) }
    },
    mobilenet: {
      load: async () => ({
        model: { save: async () => ({}) },
        infer: () => ({
          data: async () => {
            dataCalls++;
            if (rejectNext) throw new Error('WebGL error');
            return makeNeuralVector(1280, 4);
          },
          dataSync: () => {
            dataSyncCalls++;
            return makeNeuralVector(1280, 4);
          },
          dispose: () => {
            disposeCalls++;
          }
        })
      })
    }
  });

  await env.VisionEngine.initNeuralEngine();
  const beforeDataCalls = dataCalls;
  const beforeDisposeCalls = disposeCalls;
  const beforeBackendCalls = setBackendCalls;

  const vec = await env.VisionEngine.extractNeuralEmbeddingAsync(
    { videoWidth: 64, videoHeight: 64 },
    { sx: 0, sy: 0, sw: 64, sh: 64 },
    false
  );
  assert.ok(vec instanceof Float32Array && vec.length === 1280);
  assert.equal(dataSyncCalls, 0);
  assert.equal(dataCalls - beforeDataCalls, 1);
  assert.equal(disposeCalls - beforeDisposeCalls, 1);

  rejectNext = true;
  const failed = await env.VisionEngine.extractNeuralEmbeddingAsync(
    { videoWidth: 64, videoHeight: 64 },
    null,
    false
  );
  assert.equal(failed, null);
  assert.equal(disposeCalls - beforeDisposeCalls, 2, 'Tensor must be disposed even when data() rejects');
  rejectNext = false;

  let prevented = false;
  (glListeners.get('webglcontextlost') || []).forEach((fn) =>
    fn({ preventDefault: () => { prevented = true; } })
  );
  assert.equal(prevented, true);
  assert.equal(env.VisionEngine.getNeuralStatus(), 'recovering');

  const recoveredVec = await env.VisionEngine.extractNeuralEmbeddingAsync(
    { videoWidth: 64, videoHeight: 64 },
    null,
    false
  );
  assert.ok(recoveredVec instanceof Float32Array);
  assert.ok(setBackendCalls > beforeBackendCalls);
  assert.ok(readyCalls >= 2);
  assert.equal(env.VisionEngine.getNeuralStatus(), 'ready');
});

test('ensureFlatNeuralIndex builds flat matrix at >= 16 products, caches, and invalidates on update', () => {
  const VisionEngine = loadVisionEngine();
  const makeProducts = (count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        id: `prd-n-${i}`,
        name: `Product ${i}`,
        isCameraRegistered: true,
        updatedAt: 1000 + i,
        neuralDescriptors: [VisionEngine.packNeuralInt8(makeNeuralVector(1280, i + 1))]
      });
    }
    return out;
  };

  assert.equal(VisionEngine.ensureFlatNeuralIndex(makeProducts(15)), null);

  const prods20 = makeProducts(20);
  const idx1 = VisionEngine.ensureFlatNeuralIndex(prods20);
  assert.ok(idx1);
  assert.equal(idx1.count, 20);
  assert.equal(idx1.dim, 1280);
  assert.equal(idx1.matrix.length, 20 * 1280);

  const idx2 = VisionEngine.ensureFlatNeuralIndex(prods20);
  assert.equal(idx2.matrix, idx1.matrix, 'Expected flat neural matrix cache hit');

  prods20[0].updatedAt += 500;
  const idx3 = VisionEngine.ensureFlatNeuralIndex(prods20);
  assert.notEqual(idx3.matrix, idx1.matrix, 'Expected flat neural matrix invalidation after updatedAt change');

  const queryVec = makeNeuralVector(1280, 6); // Matches index 5 (seed = i + 1 = 6)
  const res = VisionEngine.matchNeuralProducts(queryVec, prods20, 0.58);
  assert.ok(res && res.matched);
  assert.equal(res.product.id, 'prd-n-5');
});

test('matchNeuralProducts applies hybrid CCVD+Neural fusion and Color Guard rejection', () => {
  const VisionEngine = loadVisionEngine();
  const [u1, u2, u3] = makeOrthogonalBasis(1280, 3);

  const combineNeural = (w1, basisOther) => {
    const wOther = Math.sqrt(Math.max(0, 1 - w1 * w1));
    const v = new Float32Array(1280);
    for (let i = 0; i < 1280; i++) v[i] = w1 * u1[i] + wOther * basisOther[i];
    return v;
  };

  const makeCcvdVec = (colorIdx, structIdx) => {
    const v = new Float32Array(VisionEngine.DESCRIPTOR_DIM);
    v[colorIdx] = 0.70;
    v[structIdx] = 0.70;
    return v;
  };

  const liveCCVD = makeCcvdVec(2, 75);
  const rightCcvd = makeCcvdVec(2, 75);
  const mildMismatchCcvd = new Float32Array(VisionEngine.DESCRIPTOR_DIM);
  mildMismatchCcvd[2] = 0.30;
  mildMismatchCcvd[14] = 0.63; // Color cosine ~ 0.43 (>= 0.38 guard)
  mildMismatchCcvd[88] = 0.70; // Structure orthogonal -> ccvdAux low

  const vWrong = combineNeural(0.78, u2);
  const vRight = combineNeural(0.76, u3);

  const prodWrongColor = {
    id: 'prd-wrong-color',
    name: '草莓味(略高神經分但視覺圖紋不符)',
    isCameraRegistered: true,
    descriptors: [VisionEngine.packDescriptorInt8(mildMismatchCcvd)],
    neuralDescriptors: [VisionEngine.packNeuralInt8(vWrong)]
  };
  const prodRightColor = {
    id: 'prd-right-color',
    name: '原味(真實顏色與結構雙吻合)',
    isCameraRegistered: true,
    descriptors: [VisionEngine.packDescriptorInt8(rightCcvd)],
    neuralDescriptors: [VisionEngine.packNeuralInt8(vRight)]
  };

  const fusionRes = VisionEngine.matchNeuralProducts(u1, [prodWrongColor, prodRightColor], 0.58, liveCCVD);
  assert.ok(fusionRes && fusionRes.matched, 'Expected hybrid fusion to match strongly color-consistent candidate');
  assert.equal(fusionRes.product.id, 'prd-right-color');

  // Color Guard rejection: neural ~0.75 (< 0.86) + conflicting color (< 0.38)
  const oppositeColorCcvd = makeCcvdVec(20, 75);
  const prodColorConflict = {
    id: 'prd-conflict',
    name: '異色同牌商品',
    isCameraRegistered: true,
    descriptors: [VisionEngine.packDescriptorInt8(oppositeColorCcvd)],
    neuralDescriptors: [VisionEngine.packNeuralInt8(combineNeural(0.75, u2))]
  };

  const guardedRes = VisionEngine.matchNeuralProducts(u1, [prodColorConflict], 0.58, liveCCVD);
  assert.ok(guardedRes);
  assert.equal(guardedRes.matched, false, 'Expected Color Guard to reject conflicting color below 0.38');
  assert.ok(guardedRes.colorSimilarity < 0.38);
});
