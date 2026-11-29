#!/usr/bin/env node
'use strict';
/**
 * ctsolver.js — entrypoint CLI (menjadi binary `ctsolver`).
 *
 * Semua subcommand memakai signature 1:1 dari ct-droid.apk v1.4.6.
 * Tidak ada dependency eksternal: PNG decoder & renderer memakai modul
 * bawaan Node, sehingga hasil build bisa berupa satu file binary.
 */

const cmds = require('./lib/commands');
const settings = require('./lib/settings');
const { APP_VERSION } = require('./appclient');
const out = require('./lib/ui');

function usage() {
  const b = out.bold;
  console.log(`${b('ctsolver')} ${out.dim('v' + APP_VERSION + ' — CAPTCHATypers worker client')}`);
  console.log(`
${b('PENGGUNAAN')}
  ctsolver <perintah> [argumen]

${b('PERINTAH')}
  start                 mulai bekerja (terminal, seperti tombol Start APK)
  start --local [port]  mulai dengan UI web di http://localhost:<port>
  login                 login dan simpan sesi (cookies.json)
  logout                akhiri sesi di server
  status                status sesi + browser
  probe                 cek kesehatan semua endpoint
  setting [opsi]        lihat/ubah pengaturan
  install [opsi]        pasang binary + direktori konfigurasi
  uninstall [opsi]      hapus binary + konfigurasi
  account [opsi]        kelola akun (worker/admin)
  types                 daftar tipe captcha yang didukung
  task [n]              kerjakan n captcha secara manual (default 1)
  solve                 alias task 1
  browser [start|stop|status]
  doctor                periksa lingkungan (node, browser, sesi)
  proxy [status|guide]  cara menyetel proxy verifikasi di browser
  version, --version, -v
  help, --help, -h

${b('OPSI GLOBAL')}
  --no-color            matikan warna
  --json                keluaran JSON (untuk perintah tertentu)
  --profile <nama>      profil sesi (default: default)

${b('INSTALL / UNINSTALL')}
  ctsolver install status                      info instalasi + path
  ctsolver install --from <bin> --bin <path>   pasang binary
  ctsolver install                            pasang dari dist/ atau binary aktif
  ctsolver uninstall [--keep-config]          hapus binary + konfigurasi
  ctsolver uninstall --yes                    lewati konfirmasi
  ctsolver uninstall --dry-run                lihat tanpa menghapus

  default: root -> /usr/local/bin · non-root -> $HOME/.local/bin
  konfigurasi: $HOME/.ctsolver (ikut user, override CTSOLVER_HOME)

${b('AKUN (account)')}
  ctsolver account                          daftar akun
  ctsolver account show [nama]              detail akun terpilih
  ctsolver account add <nama> <user> <pass> [--role worker|admin]
  ctsolver account rm <nama>                hapus dari file akun
  ctsolver account use <nama>               jadikan akun default

${b('PENGATURAN (setting)')}
  ctsolver setting                     tampilkan semua
  ctsolver setting get <kunci>
  ctsolver setting set <kunci> <nilai>
  ctsolver setting reset [kunci]

  kunci: idleMs, maxTokens, rssLimitMb, cdpPort, browser, maxRetries,
         retryDelayMs, account
`);
}

async function main() {
  const argv = process.argv.slice(2);

  // opsi global
  const flags = new Set();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-color') { flags.add('no-color'); out.setColor(false); continue; }
    if (a === '--json') { flags.add('json'); continue; }
    if (a === '--profile') { rest.push('--profile'); rest.push(argv[++i]); continue; }
    rest.push(a);
  }

  const [cmd = 'help', ...args] = rest;

  // akun default dari konfigurasi (bila tidak diberikan lewat env/argumen)
  const cfgAccount = settings.get('account');
  if (cfgAccount && !process.env.CTSOLVER_ACCOUNT) {
    process.env.CTSOLVER_ACCOUNT = cfgAccount;
  }

  switch (cmd) {
    case 'version':
    case '--version':
    case '-v':
      console.log(`ctsolver ${APP_VERSION}`);
      return 0;

    case 'help':
    case '--help':
    case '-h':
      usage();
      return 0;

    case 'install': return cmds.install(args, flags);
    case 'uninstall': return cmds.uninstall(args, flags);
    case 'account':
    case 'accounts': return cmds.account(args, flags);
    case 'start': return cmds.start(args, flags);
    case 'login': return cmds.login(args, flags);
    case 'logout': return cmds.logout(args, flags);
    case 'status': return cmds.status(args, flags);
    case 'probe': return cmds.probe(args, flags);
    case 'setting':
    case 'settings': return cmds.setting(args, flags);
    case 'types': return cmds.types(args, flags);
    case 'task': return cmds.task(args, flags);
    case 'solve': return cmds.task(['1', ...args], flags);
    case 'browser': return cmds.browser(args, flags);
    case 'doctor': return cmds.doctor(args, flags);
    case 'proxy': return cmds.proxy(args, flags);

    default:
      out.error(`perintah tidak dikenal: ${cmd}`);
      usage();
      return 2;
  }
}

main()
  .then((code) => { process.exitCode = code || 0; })
  .catch((e) => {
    out.error(e && e.message ? e.message : String(e));
    process.exitCode = 1;
  });
