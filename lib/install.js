'use strict';
/**
 * install.js — pemasangan & penghapusan ctsolver.
 *
 * Prinsip keamanan:
 *   1. Menimpa binary yang SEDANG BERJALAN tidak boleh merusak diri sendiri.
 *      Strategi: tulis ke file sementara di direktori tujuan, lalu rename
 *      atomik. Bila rename gagal (ETXTBSY karena binary yang sama sedang
 *      dieksekusi), pakai fallback: salin ke nama baru + beri pesan agar
 *      menjalankan ulang, ATAU unlink-lalu-tulis hanya bila target bukan
 *      file yang sedang dieksekusi.
 *   2. Tidak pernah menghapus berkas yang bukan milik ctsolver.
 *   3. Semua path mengikuti user aktif (os.homedir), bukan /root tetap.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const paths = require('./paths');
const settings = require('./settings');
const ui = require('./ui');

const MARKER = 'ctsolver';           // penanda isi binary
const STATE_MARKER = 'ctsolver-install';

// ---------------------------------------------------------------------------
// helper
// ---------------------------------------------------------------------------

/** Lokasi sidecar pemilik di samping binary. */
function ownerSidecar(binFile) {
  return path.join(path.dirname(binFile), '.ctsolver.owner.json');
}

/** Metadata pemilik dari sidecar di samping binary, atau null. */
function readSidecarMeta(binFile) {
  try {
    const meta = paths.readJson(ownerSidecar(binFile));
    return meta && meta.marker === STATE_MARKER && meta.owner ? meta : null;
  } catch {
    return null;
  }
}

/** Metadata instalasi (install.json), atau null. */
function readInstallMeta() {
  try {
    const meta = paths.readJson(path.join(paths.DATA_DIR, 'install.json'));
    return meta && meta.marker === STATE_MARKER ? meta : null;
  } catch {
    return null;
  }
}

/** Info user yang menjalankan proses ini. */
function currentUser() {
  let name = 'unknown';
  try {
    name = os.userInfo().username || process.env.USER || process.env.LOGNAME || 'unknown';
  } catch {
    name = process.env.USER || 'unknown';
  }
  let uid = null;
  try { uid = typeof process.getuid === 'function' ? process.getuid() : null; } catch { uid = null; }
  let gid = null;
  try { gid = typeof process.getgid === 'function' ? process.getgid() : null; } catch { gid = null; }
  const isRoot = uid === 0;
  return {
    name,
    uid,
    gid,
    isRoot,
    home: os.homedir(),
    label: isRoot ? `${name} (root)` : name,
  };
}

/** Pemilik berkas di disk. */
function fileOwner(file) {
  try {
    const st = fs.statSync(file);
    const uid = st.uid;
    let name = String(uid);
    try {
      const info = require('child_process').execFileSync('id', ['-nu', String(uid)], { encoding: 'utf8' }).trim();
      if (info) name = info;
    } catch { /* pakai uid numerik */ }
    return { uid, gid: st.gid, name, isRoot: uid === 0, writable: canWrite(file) };
  } catch {
    return null;
  }
}

/**
 * Bisa menghapus berkas? Yang menentukan bukan izin berkas, melainkan izin
 * TULIS pada DIREKTORI induk (unlink butuh write+execute pada direktori).
 */
function canDelete(file) {
  try {
    const dir = path.dirname(file);
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function canWrite(file) {
  try { fs.accessSync(file, fs.constants.W_OK); return true; } catch { return false; }
}

/** SHA-256 berkas, atau null bila tak terbaca. */
function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Apakah berkas terlihat sebagai ctsolver?
 *
 * Blob SEA disuntikkan di bagian AKHIR binary, jadi isi awal file adalah
 * binary Node biasa. Kita periksa dua jendela: 8 KB awal (skrip/shebang)
 * dan 32 MB terakhir (binary SEA hasil build).
 */
function looksLikeCtsolver(file) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    fd = fs.openSync(file, 'r');

    // jendela awal
    const headLen = Math.min(size, 8192);
    const head = Buffer.alloc(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    if (head.includes(MARKER)) return true;

    // jendela akhir (blob SEA + metadata)
    const tailLen = Math.min(size, 32 * 1024 * 1024);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    return tail.includes(MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* abaikan */ }
    }
  }
}

/** Path binary yang sedang dieksekusi. */
function currentExecutable() {
  try {
    return fs.realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

/** Apakah `file` adalah binary yang sedang berjalan? */
function isRunningFile(file) {
  try {
    return fs.realpathSync(file) === currentExecutable();
  } catch {
    return false;
  }
}

/**
 * Susun daftar kandidat sumber binary, urut prioritas:
 *   1. argumen --from <path>
 *   2. binary yang sedang berjalan (bila memang ctsolver, bukan node)
 *   3. dist/ctsolver (dari repo)
 */
function resolveSource(explicit) {
  if (explicit) {
    const p = path.resolve(explicit);
    if (!fs.existsSync(p)) throw new Error(`sumber tidak ditemukan: ${p}`);
    return p;
  }

  const exe = currentExecutable();
  const exeName = path.basename(exe).toLowerCase();
  if (exeName !== 'node' && exeName !== 'node.exe' && looksLikeCtsolver(exe)) {
    return exe;
  }

  const dist = path.join(__dirname, '..', 'dist', 'ctsolver');
  if (fs.existsSync(dist) && looksLikeCtsolver(dist)) return dist;

  throw new Error(
    'tidak menemukan binary ctsolver. Jalankan `node build.js` lebih dulu, '
    + 'atau gunakan: ctsolver install --from /path/ke/ctsolver',
  );
}

/**
 * Apakah direktori ini milik ctsolver?
 *
 * Aman untuk CTSOLVER_HOME kustom maupun default: cukup ada penanda
 * install.json/config.json buatan ctsolver, atau direktori bernama .ctsolver.
 * Ini mencegah `uninstall` menghapus direktori acak.
 */
function isOwnedDataDir(dir) {
  try {
    const markerFile = path.join(dir, 'install.json');
    const cfgFile = path.join(dir, 'config.json');
    if (fs.existsSync(markerFile)) {
      const meta = paths.readJson(markerFile);
      if (meta && meta.marker === STATE_MARKER) return true;
    }
    if (fs.existsSync(cfgFile)) {
      const cfg = paths.readJson(cfgFile);
      // config ctsolver selalu memiliki kunci-kunci ini
      if (cfg && typeof cfg === 'object'
        && ('idleMs' in cfg || 'cdpPort' in cfg || 'maxTokens' in cfg)) return true;
    }
    return path.basename(dir) === '.ctsolver';
  } catch {
    return false;
  }
}

/** Direktori tujuan default menurut user aktif. */
function defaultBinDir() {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) return '/usr/local/bin';
  // non-root: ~/.local/bin (tanpa sudo), ikut $HOME user tsb
  return path.join(os.homedir(), '.local', 'bin');
}

function binPath(dir) {
  return path.join(dir, process.platform === 'win32' ? 'ctsolver.exe' : 'ctsolver');
}

/** Daftar direktori yang dipertimbangkan uninstall. */
function candidateBinPaths() {
  const out = [];
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) out.push('/usr/local/bin/ctsolver');
  out.push(binPath(defaultBinDir()));
  out.push(path.join(os.homedir(), '.local', 'bin', 'ctsolver'));
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// isi direktori data
// ---------------------------------------------------------------------------

const DATA_FILES = [
  paths.FILES.config,
  paths.FILES.accounts,
  paths.FILES.cookies,
  paths.FILES.browserState,
];
const DATA_DIRS = [paths.FILES.profile];

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

/**
 * Pasang binary + siapkan direktori konfigurasi.
 * @param {{from?:string, bin?:string, force?:boolean}} opts
 */
function install(opts = {}) {
  const src = resolveSource(opts.from);
  const targetDir = opts.bin ? path.dirname(path.resolve(opts.bin)) : defaultBinDir();
  const target = opts.bin ? path.resolve(opts.bin) : binPath(targetDir);

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
  }

  // cegah menimpa berkas asing
  if (fs.existsSync(target) && !looksLikeCtsolver(target) && !opts.force) {
    throw new Error(
      `target sudah ada dan bukan ctsolver: ${target}\n`
      + '  gunakan --force bila memang ingin menimpanya',
    );
  }

  // 1) salin ke berkas sementara di direktori yang sama (agar rename atomik)
  const tmp = path.join(targetDir, `.ctsolver.new-${process.pid}`);
  let tmpCreated = false;
  try {
    fs.copyFileSync(src, tmp);
    fs.chmodSync(tmp, 0o755);
    tmpCreated = true;

    const srcHash = sha256(src);
    const tmpHash = sha256(tmp);
    if (srcHash && tmpHash && srcHash !== tmpHash) {
      throw new Error('salinan tidak identik (hash berbeda)');
    }

    // 2) pindahkan ke target
    let reusedSelf = false;
    try {
      fs.renameSync(tmp, target);
      tmpCreated = false;
    } catch (e) {
      // ETXTBSY: target sedang dieksekusi
      if (e.code === 'ETXTBSY' || e.code === 'EPERM' || e.code === 'EBUSY') {
        reusedSelf = true;
        // hindari menimpa diri sendiri: biarkan berkas sementara sebagai hasil
        const alt = `${target}.new`;
        try { fs.renameSync(tmp, alt); } catch { /* abaikan */ }
        tmpCreated = false;
        return {
          ok: true,
          target,
          source: src,
          needsSwap: true,
          alt,
          notes: [
            `target sedang dipakai proses berjalan: ${target}`,
            `binary baru disiapkan di: ${alt}`,
            `tutup proses lalu jalankan: mv -f ${alt} ${target}`,
          ],
        };
      }
      throw e;
    }

    // 3) siapkan direktori konfigurasi
    const dataDir = paths.ensureDataDir();
    settings.initialise();          // config.json berisi nilai default lengkap

    // 4) catat metadata instalasi (untuk uninstall yang aman)
    const user = currentUser();
    paths.writeJson(path.join(dataDir, 'install.json'), {
      marker: STATE_MARKER,
      version: process.env.CTSOLVER_VERSION || '1.4.6',
      installedAt: new Date().toISOString(),
      binary: target,
      source: src,
      sha256: sha256(target),
      owner: { name: user.name, uid: user.uid, gid: user.gid, isRoot: user.isRoot },
      dataDir,
      reusedSelf: reusedSelf || undefined,
    });

    // 5) sidecar pemilik DI SAMPING binary.
    // Diperlukan karena pada filesystem dengan uid-mapping (container/overlay)
    // stat() bisa melaporkan user lain sebagai "pemilik", sehingga user tak
    // berhak bisa menghapus instalasi orang lain. Sidecar ini dibaca lebih
    // dulu oleh uninstall.
    try {
      paths.writeJson(ownerSidecar(target), {
        marker: STATE_MARKER,
        owner: { name: user.name, uid: user.uid, gid: user.gid, isRoot: user.isRoot },
        binary: target,
        version: process.env.CTSOLVER_VERSION || '1.4.6',
        sha256: sha256(target),
        installedAt: new Date().toISOString(),
      });
    } catch { /* opsional: /usr/local/bin mungkin read-only bagi user */ }

    return {
      ok: true,
      target,
      source: src,
      dataDir,
      user,
      owner: fileOwner(target),
      needsSwap: false,
      notes: [],
    };
  } finally {
    if (tmpCreated) {
      try { fs.unlinkSync(tmp); } catch { /* abaikan */ }
    }
  }
}

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

/**
 * Hapus binary + direktori konfigurasi.
 * @param {{bin?:string, keepConfig?:boolean, force?:boolean, dryRun?:boolean}} opts
 */
function uninstall(opts = {}) {
  const removed = [];
  const skipped = [];
  const notes = [];
  const me = currentUser();

  const targets = opts.bin ? [path.resolve(opts.bin)] : candidateBinPaths();

  for (const file of targets) {
    if (!fs.existsSync(file)) {
      skipped.push({ file, reason: 'tidak ada' });
      continue;
    }
    if (isRunningFile(file)) {
      skipped.push({
        file,
        reason: 'sedang berjalan — jalankan `ctsolver uninstall` lagi setelah keluar',
        running: true,
      });
      continue;
    }
    // Kepemilikan: pakai metadata instalasi sebagai sumber kebenaran.
    // stat() saja tidak cukup: pada beberapa filesystem (overlay/user-ns)
    // uid yang dilaporkan bisa berbeda bagi user lain, sehingga pemeriksaan
    // berbasis stat bisa keliru menganggap berkas milik user tersebut.
    const own = fileOwner(file);
    const meta = readSidecarMeta(file) || readInstallMeta();
    const iAmRoot = me.uid === 0;

    if (meta && meta.owner && !iAmRoot) {
      const metaOwner = meta.owner;
      const sameUser = metaOwner.name === me.name
        || (metaOwner.uid !== null && metaOwner.uid !== undefined && metaOwner.uid === me.uid);
      if (!sameUser) {
        skipped.push({
          file,
          reason: `dipasang oleh ${metaOwner.name}${metaOwner.isRoot ? ' (root)' : ''}`
            + ' — hanya pemilik atau root yang boleh menghapus',
          owner: metaOwner,
        });
        continue;
      }
    } else if (!meta && own && !iAmRoot && own.isRoot) {
      // tanpa metadata: hanya tolak bila jelas milik root
      skipped.push({
        file,
        reason: 'milik root — jalankan sebagai root',
        owner: own,
      });
      continue;
    }
    if (!canDelete(file)) {
      skipped.push({
        file,
        reason: `tidak punya izin tulis pada direktori ${path.dirname(file)}`,
        owner: own,
      });
      continue;
    }
    if (!looksLikeCtsolver(file) && !opts.force) {
      skipped.push({ file, reason: 'bukan ctsolver (dilewati)' });
      continue;
    }
    if (opts.dryRun) {
      removed.push({ file, reason: 'dry-run' });
      continue;
    }
    try {
      fs.unlinkSync(file);
      removed.push({ file, reason: 'dihapus' });
      // bersihkan sidecar pemilik
      try { fs.unlinkSync(ownerSidecar(file)); } catch { /* mungkin tak ada */ }
    } catch (e) {
      skipped.push({ file, reason: e.code || e.message });
    }
  }

  // konfigurasi: hapus hanya bila direktori itu memang milik ctsolver
  if (!opts.keepConfig && paths.dataDirExists()) {
    const owned = isOwnedDataDir(paths.DATA_DIR);
    const dirOwner = fileOwner(paths.DATA_DIR);
    const iAmRoot = me.uid === 0;
    const iOwnDir = dirOwner && me.uid !== null && dirOwner.uid === me.uid;
    if (dirOwner && !iAmRoot && !iOwnDir) {
      skipped.push({
        file: paths.DATA_DIR,
        reason: `milik ${dirOwner.name}${dirOwner.isRoot ? ' (root)' : ''} — hanya pemilik atau root`,
      });
    } else if (!owned && !opts.force) {
      skipped.push({
        file: paths.DATA_DIR,
        reason: 'bukan direktori data ctsolver (gunakan --force bila yakin)',
      });
    } else if (opts.dryRun) {
      removed.push({ file: paths.DATA_DIR, reason: 'dry-run' });
    } else {
      try {
        for (const d of DATA_DIRS) {
          try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* abaikan */ }
        }
        fs.rmSync(paths.DATA_DIR, { recursive: true, force: true });
        removed.push({ file: paths.DATA_DIR, reason: 'dihapus' });
      } catch (e) {
        skipped.push({ file: paths.DATA_DIR, reason: e.code || e.message });
      }
    }
  }

  // peringatkan bila binary lain masih tertinggal
  for (const file of targets) {
    if (fs.existsSync(file) && !removed.some((r) => r.file === file)) {
      notes.push(`masih ada: ${file}`);
    }
  }

  // info pemilik dari metadata instalasi (bila ada)
  let installedBy = null;
  try {
    const meta = paths.readJson(path.join(paths.DATA_DIR, 'install.json'));
    if (meta && meta.owner) installedBy = meta.owner;
  } catch { /* abaikan */ }

  return { removed, skipped, notes, dryRun: !!opts.dryRun, user: me, installedBy };
}

/**
 * Status instalasi: apa yang terpasang, di mana, milik siapa.
 * Tidak mengubah apa pun.
 */
function status(opts = {}) {
  const pathsToCheck = opts.bin ? [path.resolve(opts.bin)] : candidateBinPaths();
  const me = currentUser();

  const installs = [];
  for (const file of pathsToCheck) {
    if (!fs.existsSync(file)) continue;
    const isCts = looksLikeCtsolver(file);
    const own = fileOwner(file);
    const meta = readSidecarMeta(file) || readInstallMeta();
    installs.push({
      path: file,
      exists: true,
      isCtsolver: isCts,
      owner: own,
      installedBy: meta && meta.owner ? meta.owner : null,
      installedAt: meta ? meta.installedAt : null,
      version: meta ? meta.version : null,
      sha256: meta ? meta.sha256 : null,
      writable: canDelete(file),
    });
  }

  const dataDir = {
    path: paths.DATA_DIR,
    exists: paths.dataDirExists(),
    owned: paths.dataDirExists() ? isOwnedDataDir(paths.DATA_DIR) : false,
    owner: paths.dataDirExists() ? fileOwner(paths.DATA_DIR) : null,
    files: [],
  };

  if (dataDir.exists) {
    for (const [name, f] of Object.entries({
      config: paths.FILES.config,
      accounts: paths.FILES.accounts,
      cookies: paths.FILES.cookies,
      browserState: paths.FILES.browserState,
      install: path.join(paths.DATA_DIR, 'install.json'),
    })) {
      if (fs.existsSync(f)) {
        dataDir.files.push({ name, path: f, size: fs.statSync(f).size });
      }
    }
  }

  return { user: me, installs, dataDir, binCandidates: pathsToCheck };
}

module.exports = {
  install, uninstall, status, resolveSource, defaultBinDir, candidateBinPaths, isOwnedDataDir,
  currentUser, fileOwner, canDelete, readInstallMeta, readSidecarMeta, ownerSidecar,
  looksLikeCtsolver, isRunningFile, sha256, DATA_FILES,
};
