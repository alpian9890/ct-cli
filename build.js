'use strict';
/**
 * build.js — membangun satu binary `ctsolver` memakai Node SEA
 * (Single Executable Application), tanpa dependency eksternal.
 *
 * Langkah:
 *   1. gabungkan semua modul menjadi satu skrip (bundler sederhana)
 *   2. buat blob SEA
 *   3. suntikkan blob ke salinan binary node
 *
 * Pemakaian: node build.js [--out dist/ctsolver]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = __dirname;
const OUT_DIR = path.join(ROOT, 'dist');
const ENTRY = 'ctsolver.js';

// ---------------------------------------------------------------------------
// bundler sederhana: resolusi require relatif -> satu file
// ---------------------------------------------------------------------------

const BUILTINS = new Set(require('module').builtinModules);

/**
 * Baca modul secara rekursif, ubah setiap `require('./x')` menjadi akses ke
 * tabel modul internal.
 */
function bundle(entry) {
  const modules = new Map(); // path absolut -> { id, source }
  let nextId = 0;

  const resolveReq = (fromDir, req) => {
    if (!req.startsWith('.')) return null; // builtin / paket eksternal
    const base = path.resolve(fromDir, req);
    for (const cand of [base, base + '.js', base + '.json', path.join(base, 'index.js')]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
    throw new Error(`tidak bisa me-resolve require('${req}') dari ${fromDir}`);
  };

  const walk = (file) => {
    const abs = path.resolve(file);
    if (modules.has(abs)) return modules.get(abs).id;

    const id = nextId++;
    modules.set(abs, { id, source: '' }); // placeholder (hindari rekursi)
    const dir = path.dirname(abs);
    let src = fs.readFileSync(abs, 'utf8');

    // JSON dijadikan modul
    if (abs.endsWith('.json')) {
      modules.get(abs).source = `module.exports = ${src};`;
      return id;
    }

    // buang shebang: hanya boleh ada di baris pertama file hasil bundling
    src = src.replace(/^#![^\n]*\n/, '');

    // ganti require relatif
    src = src.replace(/require\(\s*(['"])(\.[^'"]*)\1\s*\)/g, (m, q, req) => {
      const target = resolveReq(dir, req);
      if (!target) return m;
      const childId = walk(target);
      return `__require(${childId})`;
    });

    // require bawaan -> tetap
    modules.get(abs).source = src;
    return id;
  };

  const rootId = walk(path.join(ROOT, entry));

  const parts = [];
  parts.push(`'use strict';`);
  parts.push(`const __modules = new Map();`);
  parts.push(`const __cache = new Map();`);
  parts.push(`function __require(id) {`);
  parts.push(`  if (__cache.has(id)) return __cache.get(id).exports;`);
  parts.push(`  const mod = { exports: {} };`);
  parts.push(`  __cache.set(id, mod);`);
  parts.push(`  __modules.get(id)(mod, mod.exports, __require);`);
  parts.push(`  return mod.exports;`);
  parts.push(`}`);

  for (const [abs, { id, source }] of [...modules.entries()].sort((a, b) => a[1].id - b[1].id)) {
    parts.push(`// ---- ${path.relative(ROOT, abs)}`);
    parts.push(`__modules.set(${id}, function(module, exports, __require) {`);
    parts.push(source);
    parts.push(`});`);
  }

  // --- aset web (webapp/public) ditanam sebagai tabel agar tetap satu binary
  const assetsDir = path.join(ROOT, 'webapp', 'public');
  const assets = {};
  if (fs.existsSync(assetsDir)) {
    for (const name of fs.readdirSync(assetsDir)) {
      const f = path.join(assetsDir, name);
      if (fs.statSync(f).isFile()) assets[name] = fs.readFileSync(f, 'utf8');
    }
  }
  parts.push(`globalThis.__CT_ASSETS = ${JSON.stringify(assets)};`);

  parts.push(`__require(${rootId});`);
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// bangun SEA
// ---------------------------------------------------------------------------

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...opts });
}

function main() {
  const argv = process.argv.slice(2);
  const outArg = argv.indexOf('--out');
  const outFile = outArg >= 0
    ? path.resolve(argv[outArg + 1])
    : path.join(OUT_DIR, 'ctsolver');

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('[1/4] bundling modul...');
  const code = bundle(ENTRY);
  const bundleFile = path.join(OUT_DIR, 'bundle.js');
  fs.writeFileSync(bundleFile, code);
  console.log(`      ${(code.length / 1024).toFixed(0)} KB -> ${path.relative(ROOT, bundleFile)}`);

  console.log('[2/4] menyiapkan sea-config.json...');
  const seaConfig = path.join(OUT_DIR, 'sea-config.json');
  fs.writeFileSync(seaConfig, JSON.stringify({
    main: bundleFile,
    output: path.join(OUT_DIR, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  }, null, 2));

  console.log('[3/4] membuat blob SEA...');
  sh(process.execPath, ['--experimental-sea-config', seaConfig]);
  // Node >= 20 menulis blob ke lokasi output yang kita tentukan
  const blob = path.join(OUT_DIR, 'sea-prep.blob');
  if (!fs.existsSync(blob)) throw new Error('blob SEA tidak terbentuk');
  console.log(`      ${(fs.statSync(blob).size / 1024 / 1024).toFixed(1)} MB`);

  console.log('[4/4] menyuntikkan ke binary node...');
  fs.copyFileSync(process.execPath, outFile);
  fs.chmodSync(outFile, 0o755);

  // postject dibutuhkan untuk injeksi; gunakan yang tersedia bila ada
  let injected = false;
  try {
    sh('npx', ['--yes', 'postject@1.0.0-alpha.6', outFile, 'NODE_SEA_BLOB', blob,
      '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { stdio: 'inherit' });
    injected = true;
  } catch (e) {
    console.warn('      postject tidak tersedia:', e.message.split('\n')[0]);
  }

  if (!injected) {
    console.log('\nCATATAN: binary belum disuntik.');
    console.log('Alternatif tanpa postject: jalankan langsung bundle:');
    console.log(`  node ${path.relative(ROOT, bundleFile)} --help`);
    return 1;
  }

  const ver = sh(outFile, ['--version']).trim();
  console.log(`\nSELESAI: ${outFile}`);
  console.log(`  ${ver}`);
  console.log(`  ${(fs.statSync(outFile).size / 1024 / 1024).toFixed(1)} MB`);
  return 0;
}

process.exitCode = main();
