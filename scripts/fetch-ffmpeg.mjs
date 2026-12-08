/*
 * Puts ffmpeg and ffprobe into vendor/ffmpeg, and refuses to leave anything
 * there that Just Fits would not be allowed to ship.
 *
 *   node scripts/fetch-ffmpeg.mjs            just this machine's arch
 *   node scripts/fetch-ffmpeg.mjs --all      everything a release needs
 *   node scripts/fetch-ffmpeg.mjs --mac      (or --win, --linux) one platform's builds
 *   node scripts/fetch-ffmpeg.mjs --verify   check what is already there, fetch nothing
 *
 * They are ~40-80MB each, they are not ours to redistribute through our own
 * git history, and they change on someone else's schedule. So vendor/ is
 * ignored and this fetches on demand.
 *
 * If a host ever moves, drop the binaries into vendor/ffmpeg by hand using
 * the names below and run --verify. Nothing else in the app cares where they
 * came from.
 *
 *   ffmpeg-darwin-x64    ffmpeg-darwin-arm64    ffmpeg-linux-x64    ffmpeg-win32-x64.exe
 *   ffprobe-darwin-x64   ffprobe-darwin-arm64   ffprobe-linux-x64   ffprobe-win32-x64.exe
 *
 * Linux x64 is fetched as a shared build instead, a folder found ahead of the
 * single files: linux-x64/bin/ffmpeg and ffprobe, and linux-x64/lib/ with
 * FFmpeg's libraries under their sonames (libavcodec.so.63 and the rest).
 *
 * Every build must be GPL enabled with libx264 and never nonfree, or the app
 * cannot encode or cannot be shipped. Each one is checked by its configure
 * line (scripts/fetch-lib.cjs says what is refused and why), whether this run
 * fetched it or found it already there.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const {
  wanted: wantedBuilds, unzipCommand, NONFREE_MARK, configFromVersion, configFromBytes, licenceProblem, licenceOf, hasX264,
} = createRequire(import.meta.url)('./fetch-lib.cjs');

// The hosts are small third parties and now and then refuse or stall a
// connection from a CI runner. Every download is checked by sha256 or by the
// licence gate afterwards, so trying again is safe. --fail makes an error page
// count as a failure, so it is retried instead of saved as the archive.
const RETRY = ['--fail', '--retry', '5', '--retry-delay', '20', '--retry-all-errors', '--connect-timeout', '30'];

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.join(here, '..', 'vendor', 'ffmpeg');

// The Mac builds come from our own copies of the exact published files, at
// github.com/ponder-dev/ffmpeg-builds (where each came from, its configure line,
// FFmpeg's source), so no third party's download page can break a build. Each is
// the plain binary, checked against its SHA-256 here before it is installed.
// Their publishers, for the record: evermeet.cx (Intel, FFmpeg 9.1) and
// osxexperts.net (Apple silicon, FFmpeg 9.0, no longer served there).
const MAC_BUILDS = 'https://github.com/ponder-dev/ffmpeg-builds/releases/download/macos-1/';
const MAC = {
  x64: {
    ffmpeg: { file: 'ffmpeg-9.1-darwin-x64', sha256: '1e3026f19f8b8d67c5fa0987aa3bac376d45c7b0e0485dc22515fc011546f8c2' },
    ffprobe: { file: 'ffprobe-9.1-darwin-x64', sha256: '272759075855b9d34a37b60dfef2274f599f12fe97735019aa5c763a2bf89e75' },
  },
  arm64: {
    ffmpeg: { file: 'ffmpeg-9.0-darwin-arm64', sha256: '591260c945d0eef150e3bf82b0ef988bd36a9cecc18ff05d6679617159f0a95e' },
    ffprobe: { file: 'ffprobe-9.0-darwin-arm64', sha256: 'e11c17e8200b3ee4c4c186d245e2b4053f01d56957336c1817fca0b997469106' },
  },
};

// Windows and Linux come from our own copies (ponder-dev/ffmpeg-builds), the
// publishers' archives kept byte for byte, each checked against its SHA-256
// before anything is taken out of it, so a build made today and one made next
// month ship the same ffmpeg. ("latest" moved under us once: a newer ffprobe
// put a phone photo's turn somewhere the old code did not look.) Windows:
// BtbN's GPL win64 build of FFmpeg at ae9f4540cb. Linux x64: BtbN's GPL shared
// build of the same commit, ffmpeg and ffprobe in bin/ with the FFmpeg
// libraries in lib/ beside them (they find lib/ through their own rpath), about
// 210MB where the two static programs were 340MB. Linux arm64, which no release
// builds: John Van Sickle's static FFmpeg 7.0.2.
const OWN = 'https://github.com/ponder-dev/ffmpeg-builds/releases/download/';
const WIN_ZIP = {
  url: OWN + 'windows-1/ffmpeg-N-129166-gae9f4540cb-win64-gpl.zip',
  sha256: '4f7e54b17b37ee7d8c539129efb839291929f27998f00f812828aeed1be9ce14',
};
const LINUX = {
  x64: {
    url: OWN + 'linux-1/ffmpeg-N-129166-gae9f4540cb-linux64-gpl-shared.tar.xz',
    sha256: '9e2962a0f2a32fe3a005b969e91d04a419ae812fd1087246e66c6f1d176bd694',
    shared: true,
  },
  arm64: {
    url: OWN + 'linux-1/ffmpeg-7.0.2-arm64-static.tar.xz',
    sha256: 'f4149bb2b0784e30e99bdda85471c9b5930d3402014e934a5098b41d0f7201b1',
  },
};

// An archive is installed only when it is the one pinned above.
function checkArchive(file, want, what) {
  const got = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (got !== want) {
    throw new Error(
      `${what} archive checksum mismatch.\n  expected ${want}\n  got      ${got}\n` +
      'Refusing to install it.',
    );
  }
}

const verifyOnly = process.argv.includes('--verify');
const wanted = wantedBuilds(process.argv, process.platform, process.arch);

fs.mkdirSync(vendor, { recursive: true });

function unzip(zip, dir) {
  const [cmd, args] = unzipCommand(process.platform, zip, dir);
  sh(cmd, args);
}

function sh(cmd, args) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
}

function inspect(file, platform) {
  // The self-report is read from the bytes either way, because a nonfree build
  // announces itself in a string that -version does not print.
  const buf = fs.readFileSync(file);
  const marked = buf.indexOf(NONFREE_MARK) !== -1;

  // Same platform is worth attempting whatever the arch says: a mac may run
  // both, one through Rosetta. If the spawn fails (wrong arch, no Rosetta, a
  // quarantined download, a missing library), the byte scan picks it up rather
  // than let an execution problem look like a clean pass.
  if (platform === process.platform) {
    try {
      const out = execFileSync(file, ['-version'], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 }).toString();
      return { how: 'ran it', config: configFromVersion(out), marked };
    } catch { /* fall through to the bytes */ }
  }
  return { how: 'read the configure line out of the binary', config: configFromBytes(buf), marked };
}

const checked = [];

function check(file, tool, platform, fresh) {
  const name = path.basename(file);
  const { how, config, marked } = inspect(file, platform);
  const why = licenceProblem(tool, config, marked);

  // A binary this run downloaded is deleted on refusal, because leaving it
  // there means the next run finds it and skips the fetch. One that was
  // already there is somebody's own file: say what is wrong with it loudly and
  // let them remove it.
  if (why) {
    if (fresh) fs.rmSync(file, { force: true });
    throw new Error(
      `${name} refused.\n  ${why}\n  configuration: ${config || '(none found)'}\n` +
      (fresh
        ? '  It has been deleted rather than left where a build would pick it up.'
        : `  Delete ${file} and fetch a build that passes.`),
    );
  }

  const x264 = hasX264(config);
  const licence = licenceOf(config);
  checked.push({ name, file, licence });
  console.log(`  ${name}: ${licence}${x264 ? ', libx264' : ''}, not nonfree (${how})`);
  if (tool === 'ffprobe' && !x264) {
    console.log('    note: no libx264 in this ffprobe. It never encodes, so this is only odd, not fatal.');
  }
}

async function macTool(tool, arch) {
  const target = path.join(vendor, `${tool}-darwin-${arch}`);
  if (fs.existsSync(target)) {
    console.log(`  have ${tool}-darwin-${arch}`);
    return check(target, tool, 'darwin', false);
  }

  const { file, sha256 } = MAC[arch][tool];
  const tmp = path.join(os.tmpdir(), `${tool}-${arch}-${process.pid}-${Date.now()}`);
  console.log(`  fetching ${file}`);
  sh('curl', ['-sL', '--fail', '--retry', '3', '--retry-delay', '5', '--retry-all-errors', '--max-time', '900', '-o', tmp, MAC_BUILDS + file]);
  const got = createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
  if (got !== sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(
      `${tool}-darwin-${arch} checksum mismatch.\n  expected ${sha256}\n  got      ${got}\n` +
      'Refusing to install it: the file at our own address should never change.',
    );
  }
  fs.copyFileSync(tmp, target);
  fs.chmodSync(target, 0o755);
  fs.rmSync(tmp, { force: true });
  console.log(`  ${tool}-darwin-${arch} checksum ok`);
  return check(target, tool, 'darwin', arch, true);
}

async function windows() {
  const tools = ['ffmpeg', 'ffprobe'];
  const need = tools.filter((t) => !fs.existsSync(path.join(vendor, `${t}-win32-x64.exe`)));
  if (need.length) await windowsFetch(need);
  else console.log('  have both windows binaries');
  for (const tool of tools) check(path.join(vendor, `${tool}-win32-x64.exe`), tool, 'win32', need.includes(tool));
}

async function windowsFetch(need) {
  const tmp = path.join(os.tmpdir(), `ffmpeg-win-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  console.log('  fetching ffmpeg and ffprobe for windows x64 (~200MB)');
  sh('curl', [...RETRY, '-sL', '--max-time', '900', '-o', path.join(tmp, 'w.zip'), WIN_ZIP.url]);
  checkArchive(path.join(tmp, 'w.zip'), WIN_ZIP.sha256, 'windows');
  unzip(path.join(tmp, 'w.zip'), tmp);

  for (const tool of need) {
    // The zip nests everything under a versioned folder, so go and find it.
    const found = findFile(tmp, `${tool}.exe`);
    if (!found) throw new Error(`${tool}.exe was not in the windows archive`);
    fs.copyFileSync(found, path.join(vendor, `${tool}-win32-x64.exe`));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function linux(arch) {
  const pin = LINUX[arch];
  if (!pin) return console.log(`  no linux build published for ${arch}`);
  if (pin.shared) return linuxShared(arch, pin);
  const tools = ['ffmpeg', 'ffprobe'];
  const need = tools.filter((t) => !fs.existsSync(path.join(vendor, `${t}-linux-${arch}`)));
  if (need.length) await linuxFetch(arch, pin, need);
  else console.log(`  have both linux ${arch} binaries`);
  for (const tool of tools) check(path.join(vendor, `${tool}-linux-${arch}`), tool, 'linux', need.includes(tool));
}

async function linuxFetch(arch, pin, need) {
  const tmp = path.join(os.tmpdir(), `ffmpeg-linux-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  console.log(`  fetching ffmpeg and ffprobe for linux ${arch} (~150MB)`);
  sh('curl', [...RETRY, '-sL', '--max-time', '900', '-o', path.join(tmp, 'f.tar.xz'), pin.url]);
  checkArchive(path.join(tmp, 'f.tar.xz'), pin.sha256, `linux ${arch}`);
  sh('tar', ['xf', path.join(tmp, 'f.tar.xz'), '-C', tmp]);

  for (const tool of need) {
    const found = findFile(tmp, tool);
    if (!found) throw new Error(`${tool} was not in the linux archive`);
    const target = path.join(vendor, `${tool}-linux-${arch}`);
    fs.copyFileSync(found, target);
    fs.chmodSync(target, 0o755);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`  linux ${arch} done`);
}

// The shared build: vendor/ffmpeg/linux-<arch>/bin/{ffmpeg,ffprobe} and lib/
// with each library under the name the programs ask for (its soname), as a
// plain file, since a link may not survive packing. The single static files of
// an older fetch are removed, so a build carries one ffmpeg, not two.
async function linuxShared(arch, pin) {
  const dir = path.join(vendor, `linux-${arch}`);
  const tools = ['ffmpeg', 'ffprobe'];
  const have = tools.every((t) => fs.existsSync(path.join(dir, 'bin', t))) && fs.existsSync(path.join(dir, 'lib'));
  if (!have) {
    const tmp = path.join(os.tmpdir(), `ffmpeg-linux-${process.pid}-${Date.now()}`);
    fs.mkdirSync(tmp, { recursive: true });
    console.log(`  fetching the shared ffmpeg build for linux ${arch} (~70MB)`);
    sh('curl', [...RETRY, '-sL', '--max-time', '900', '-o', path.join(tmp, 'f.tar.xz'), pin.url]);
    checkArchive(path.join(tmp, 'f.tar.xz'), pin.sha256, `linux ${arch}`);
    sh('tar', ['xf', path.join(tmp, 'f.tar.xz'), '-C', tmp]);
    const top = path.dirname(path.dirname(findFile(tmp, 'ffmpeg') || ''));
    if (!fs.existsSync(path.join(top, 'lib'))) throw new Error('the shared linux archive has no lib/ beside bin/');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    for (const tool of tools) {
      fs.copyFileSync(path.join(top, 'bin', tool), path.join(dir, 'bin', tool));
      fs.chmodSync(path.join(dir, 'bin', tool), 0o755);
    }
    // libavcodec.so.63 and the rest: the soname links, each copied as the
    // file it points at.
    for (const name of fs.readdirSync(path.join(top, 'lib'))) {
      if (!/\.so\.\d+$/.test(name)) continue;
      fs.copyFileSync(fs.realpathSync(path.join(top, 'lib', name)), path.join(dir, 'lib', name));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`  linux ${arch} done`);
  } else {
    console.log(`  have the shared linux ${arch} build`);
  }
  for (const tool of tools) fs.rmSync(path.join(vendor, `${tool}-linux-${arch}`), { force: true });
  for (const tool of tools) check(path.join(dir, 'bin', tool), tool, 'linux', !have);
}

function sizeOf(p) {
  const st = fs.statSync(p);
  return st.isDirectory() ? fs.readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0) : st.size;
}

function findFile(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(full, name);
      if (hit) return hit;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

function verify() {
  const present = fs.readdirSync(vendor).filter((f) => /^(ffmpeg|ffprobe)-/.test(f));
  if (!present.length && !fs.readdirSync(vendor).some((f) => /^linux-/.test(f))) {
    // Nothing to check is not a pass: a release that runs --verify on an empty
    // folder has nothing to ship.
    throw new Error('vendor/ffmpeg is empty. Run this without --verify to fetch.');
  }
  for (const name of present.sort()) {
    const [, tool, platform] = /^(ffmpeg|ffprobe)-([a-z0-9]+)-([a-z0-9]+)(?:\.exe)?$/.exec(name) || [];
    if (!tool) {
      console.log(`  skipping ${name}, not a name this app looks for`);
      continue;
    }
    check(path.join(vendor, name), tool, platform, false);
  }
  for (const dir of fs.readdirSync(vendor).filter((f) => /^linux-[a-z0-9]+$/.test(f)).sort()) {
    if (!fs.existsSync(path.join(vendor, dir, 'lib'))) throw new Error(`vendor/ffmpeg/${dir} has no lib/, so its programs cannot start`);
    for (const tool of ['ffmpeg', 'ffprobe']) check(path.join(vendor, dir, 'bin', tool), tool, 'linux', false);
  }
}

async function main() {
  if (verifyOnly) {
    verify();
  } else {
    for (const [platform, arch] of wanted) {
      console.log(`${platform} ${arch}`);
      if (platform === 'darwin') {
        await macTool('ffmpeg', arch);
        await macTool('ffprobe', arch);
      } else if (platform === 'win32') {
        await windows();
      } else if (platform === 'linux') {
        await linux(arch);
      } else {
        console.log('  no automatic source for this platform, install ffmpeg yourself');
      }
    }
  }

  console.log('\nvendor/ffmpeg now holds:');
  for (const f of fs.readdirSync(vendor).sort()) {
    const full = path.join(vendor, f);
    const size = (sizeOf(full) / 1e6).toFixed(0) + 'MB';
    const seen = checked.find((c) => c.name === f || c.file === path.join(full, 'bin', 'ffmpeg'));
    const shown = fs.statSync(full).isDirectory() ? f + '/ (shared)' : f;
    console.log(' ', shown.padEnd(24), size.padStart(6), seen ? ` ${seen.licence}` : '  not checked this run');
  }
}

try {
  await main();
} catch (err) {
  // These failures are the point of the script, so they get read rather than
  // grepped out of a stack trace.
  console.error(`\n${err.message}\n`);
  process.exit(1);
}
