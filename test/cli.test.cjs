'use strict';

/*
 * The command line, end to end.
 *
 *   node test/cli.test.cjs
 *
 * Runs the real binary as a subprocess, the way someone in a terminal would,
 * rather than calling into it. Needs ffmpeg either vendored or on PATH.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, execSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');
const binaries = require('../src/kit/binaries.cjs');

let FFMPEG;
try { FFMPEG = binaries.binary('ffmpeg', { root: path.join(__dirname, '..'), allowPath: true }); } catch (e) { FFMPEG = null; }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-cli-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

function makeClip(name, seconds = 8) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast',
    '-b:v', '6000k', '-c:a', 'aac', '-pix_fmt', 'yuv420p', out]);
  return out;
}

// The first JSON line: the result, or the skip. A done line always follows it.
const first = (text) => JSON.parse(text.trim().split('\n')[0]);

const run = (args, opts = {}) =>
  execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });

test('--help lists the presets', () => {
  const out = run(['--help']);
  assert.match(out, /justfits <file>/);
  assert.match(out, /discord/);
  assert.match(out, /gmail/);
});

test('an unknown target is refused rather than guessed at', () => {
  assert.throws(() => run(['x.mp4', '--to', 'nonsense']), (e) =>
    /Unknown target/.test(e.stderr || ''));
});

test('a size can be given directly', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('size.mp4');
  const out = path.join(dir, 'size-out.mp4');
  const r = first(run([src, '--to', '2MB', '--out', out, '--json']));
  assert.equal(r.ok, true);
  assert.ok(r.after <= 2_000_000, `landed at ${r.after}`);
  assert.ok(fs.existsSync(out));
});

test('it writes beside the original and never over it', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('beside.mp4');
  const before = fs.readFileSync(src);
  run([src, '--to', '2MB', '--quiet']);
  assert.ok(fs.existsSync(path.join(dir, 'beside-fits.mp4')));
  assert.ok(before.equals(fs.readFileSync(src)), 'the original changed');
});

test('stdin in, stdout out, and stdout carries only the file', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('pipe.mp4');
  const out = path.join(dir, 'piped.mp4');
  // Piped through node rather than a shell, so it runs on Windows too: cat and
  // 2>/dev/null are POSIX only, and this test failed on the first Windows run.
  const r = spawnSync(process.execPath, [CLI, '--to', '2MB'], { input: fs.readFileSync(src), maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, String(r.stderr));
  fs.writeFileSync(out, r.stdout);
  const bytes = fs.statSync(out).size;
  assert.ok(bytes > 0 && bytes <= 2_000_000, `piped output was ${bytes} bytes`);
  // Not just any bytes: it has to be a real mp4
  const probe = execFileSync(binaries.binary('ffprobe', { root: path.join(__dirname, '..'), allowPath: true }),
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out], { encoding: 'utf8' });
  assert.ok(Number(probe.trim()) > 1, 'piped output is not a playable file');
});

test('a file that already fits is left alone', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('small.mp4', 2);
  const r = first(run([src, '--to', '500MB', '--json']));
  assert.equal(r.skipped, true);
});

test('-o never replaces an existing file, the input least of all', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('inplace.mp4', 2);
  const before = fs.readFileSync(src);
  assert.throws(() => run([src, '--to', '200KB', '-o', src]), (e) =>
    e.status === 2 && /Will not overwrite/.test(e.stderr || ''));
  assert.ok(before.equals(fs.readFileSync(src)), 'the original changed');
});

test('a missing option value is an error, not a silent default', () => {
  assert.throws(() => run(['x.mp4', '--to']), (e) => e.status === 2 && /needs a value/.test(e.stderr || ''));
  assert.throws(() => run(['x.mp4', '--to=']), (e) => e.status === 2 && /needs a value/.test(e.stderr || ''));
  assert.throws(() => run(['x.mp4', '-o', '--json']), (e) => e.status === 2 && /needs a value/.test(e.stderr || ''));
});

test('--json with the file on stdout puts the JSON on stderr', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('jsonpipe.mp4', 3);
  const out = path.join(dir, 'jsonpipe-out.mp4');
  const err = path.join(dir, 'jsonpipe.err');
  execSync(`${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} ${JSON.stringify(src)} --to 500KB -o - --json > ${JSON.stringify(out)} 2> ${JSON.stringify(err)}`);
  assert.equal(first(fs.readFileSync(err, 'utf8')).path, '-');
  assert.ok(!fs.readFileSync(out).subarray(-200).toString('latin1').includes('"ok"'), 'JSON ended up in the video');
});

test('already fits with -o still leaves the file at -o', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const src = makeClip('fitsout.mp4', 2);
  const out = path.join(dir, 'fitsout-copy.mp4');
  const r = first(run([src, '--to', '500MB', '-o', out, '--json']));
  assert.equal(r.skipped, true);
  assert.equal(r.path, out);
  assert.ok(fs.readFileSync(src).equals(fs.readFileSync(out)));
});

test('-o into a missing folder names that folder, before any encoding', () => {
  if (!FFMPEG) return;
  const desk = fs.mkdtempSync(path.join(dir, 'nodir-'));
  const src = path.join(desk, 'notprobed.mp4');
  fs.writeFileSync(src, 'never read: the folder check comes first');
  const out = path.join('nodir', 'out.mp4');
  assert.throws(() => run([src, '-o', out], { cwd: desk }), (e) =>
    e.status === 2 && (e.stderr || '').trim() === `The folder nodir does not exist.`);
  assert.throws(() => run([src, '-o', path.join('notprobed.mp4', 'out.mp4')], { cwd: desk }), (e) =>
    e.status === 2 && (e.stderr || '').trim() === `notprobed.mp4 is not a folder.`);
  assert.ok(!fs.readdirSync(desk).some((f) => f.includes('-fits')), 'an encode started');
});

test('-o refuses Windows device names on every platform', () => {
  if (!FFMPEG) return;
  const src = path.join(dir, 'notprobed.mp4');
  fs.writeFileSync(src, 'never read: the name check comes first');
  for (const name of ['con.mp4', 'NUL', 'nul.zip', 'Aux.mp4', 'com1.mp4', 'LPT9.tar.gz', 'prn.mp4', 'nul. ', 'sub\\con.mp4']) {
    assert.throws(() => run([src, '-o', name], { cwd: dir }), (e) =>
      e.status === 2 && (e.stderr || '').trim() === `${name.split(/[\\/]/).pop()} is a name Windows keeps for a device, so nothing would be saved. Choose another name.`, name);
  }
  // Only the whole stem is reserved, not names that merely start with one.
  assert.throws(() => run([src, '-o', 'console.mp4'], { cwd: dir }), (e) =>
    !/keeps for a device/.test(e.stderr || ''));
});

test('a size in bytes is refused, not read as megabytes', () => {
  for (const to of ['8b', '8B', '12 b']) {
    assert.throws(() => run(['x.mp4', '--to', to]), (e) =>
      e.status === 2 && /is in bytes\. Did you mean \d+MB or \d+KB\?/.test(e.stderr || ''), to);
  }
  // The units that mean something still work.
  for (const to of ['8', '8mb', '8MB', '800kb', '1.5GB', '25 MB']) {
    assert.throws(() => run([path.join(dir, 'missing.mp4'), '--to', to]), (e) =>
      e.status === 2 && /No such file/.test(e.stderr || ''), to);
  }
});

test('an animated WebP is refused before anything is written', () => {
  // RIFF, size, WEBP, then a VP8X chunk whose flags byte has the animation bit.
  const head = Buffer.alloc(30);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(22, 4);
  head.write('WEBP', 8, 'latin1'); head.write('VP8X', 12, 'latin1');
  head.writeUInt32LE(10, 16); head[20] = 0x02;
  const src = path.join(dir, 'moving.webp');
  fs.writeFileSync(src, head);
  const r = spawnSync(process.execPath, [CLI, src, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(first(r.stdout).code, 'animated-webp');
  assert.match(r.stderr, /moving\.webp is an animated WebP/);
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('moving-fits')));
});

test('a picture will not be written as an MP4, nor a video as a JPEG', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const pic = path.join(dir, 'pic.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', pic]);
  assert.throws(() => run([pic, '--to', '1KB', '-o', path.join(dir, 'pic-out.mp4')]), (e) =>
    e.status === 2 && /is a picture, so it comes out as a JPEG/.test(e.stderr || ''));
  const clip = makeClip('kind.mp4', 2);
  assert.throws(() => run([clip, '--to', '1KB', '-o', path.join(dir, 'kind-out.jpg')]), (e) =>
    e.status === 2 && /is a video, so it comes out as an MP4/.test(e.stderr || ''));
  assert.ok(!fs.existsSync(path.join(dir, 'pic-out.mp4')) && !fs.existsSync(path.join(dir, 'kind-out.jpg')));
});

test('-o: an already-fitting PNG may be copied to a .png, a video is never named .mov, stdin is not called "input"', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const small = path.join(dir, 'small.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x64', '-frames:v', '1', small]);
  const copy = path.join(dir, 'copy.png');
  run([small, '-o', copy, '-q']);
  assert.ok(fs.existsSync(copy), 'a picture that already fits is copied to the name asked for');
  // Not fitting: a picture still comes out as a JPEG.
  const big = path.join(dir, 'bigger.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', big]);
  assert.throws(() => run([big, '--to', '10KB', '-o', path.join(dir, 'bigger-out.png')]), (e) => e.status === 2 && /is a picture, so it comes out as a JPEG/.test(e.stderr || ''));
  const clip = makeClip('mov-name.mp4', 2);
  const mov = path.join(dir, 'named.mov');
  assert.throws(() => run([clip, '--to', '1KB', '-o', mov]), (e) => e.status === 2 && /comes out as an MP4/.test(e.stderr || ''));
  assert.ok(!fs.existsSync(mov), 'nothing was written under the .mov name');
  // Stdin has no name: the sentence says what arrived, not the temp file.
  const piped = spawnSync(process.execPath, [CLI, '-', '--to', '10KB', '-o', path.join(dir, 'stdin-out.png')], { input: fs.readFileSync(big), encoding: 'utf8' });
  assert.equal(piped.status, 2);
  assert.match(piped.stderr, /What arrived on stdin is a picture/);
  assert.ok(!/\binput\b/.test(piped.stderr), piped.stderr);
});

test('a damaged picture is refused, not called "already fits"', () => {
  const broken = path.join(dir, 'broken.jpg');
  fs.writeFileSync(broken, 'not a picture');
  const r = spawnSync(process.execPath, [CLI, broken, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(first(r.stdout).code, 'not-media');
  assert.match(r.stderr, /broken\.jpg is not a video, picture or sound file/);
});

test('--describe names .heic and the notes field', () => {
  const d = JSON.parse(run(['--describe']));
  assert.ok(d.accepts.extensions.includes('.heic'));
  assert.ok('notes' in d.result.fields);
});

test('a target far too small for the length is said before encoding, and noted', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const clip = makeClip('long.mp4', 20);
  const r = spawnSync(process.execPath, [CLI, clip, '--to', '40KB', '--json'], { encoding: 'utf8' });
  const res = first(r.stdout);
  assert.ok(Array.isArray(res.notes) && /too long for/.test(res.notes[0]), JSON.stringify(res));
  const plain = spawnSync(process.execPath, [CLI, clip, '--to', '40KB', '-o', path.join(dir, 'long-2.mp4')], { encoding: 'utf8' });
  assert.match(plain.stderr.split('\n')[0], /too long for 40KB/);
});

/* --- several files and folders ------------------------------------------ */

const lines = (text) => text.trim().split('\n').map((l) => JSON.parse(l));
const picture = (file, size = '1600x1200') => {
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}`, '-frames:v', '1', file]);
  return file;
};

test('several files are each fitted on their own, one JSON line each', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const a = makeClip('many-a.mp4', 2);
  const b = picture(path.join(dir, 'many-b.png'));
  const r = spawnSync(process.execPath, [CLI, a, b, '--to', '150KB', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = lines(r.stdout);
  assert.deepEqual(out.map((o) => o.type), ['result', 'result', 'done']);
  assert.deepEqual(out.slice(0, 2).map((o) => path.basename(o.input)), ['many-a.mp4', 'many-b.png']);
  for (const o of out.slice(0, 2)) {
    assert.equal(o.ok, true);
    assert.ok(o.after <= 150_000, `${o.input} landed at ${o.after}`);
    assert.ok(fs.existsSync(o.output) && path.dirname(o.output) === dir);
  }
  assert.equal(path.basename(out[1].output), 'many-b-fits.jpg');
  assert.deepEqual(out[2], { type: 'done', ok: true, results: 2, skipped: 0, failed: 0, over: 0, exit: 0 });
});

test('a folder is fitted file by file into a new "folder (fitted)", subfolders too, passing over hidden files and earlier results', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Trip');
  fs.mkdirSync(path.join(folder, 'day two'), { recursive: true });
  fs.mkdirSync(path.join(folder, '.cache'));
  fs.copyFileSync(makeClip('trip-src.mp4', 2), path.join(folder, 'clip.mp4'));
  picture(path.join(folder, 'day two', 'still.png'));
  picture(path.join(folder, 'tiny.png'), '64x64');
  fs.writeFileSync(path.join(folder, 'broken.mp4'), 'not a video');
  fs.writeFileSync(path.join(folder, '._clip.mp4'), 'resource fork');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'not media');
  fs.copyFileSync(path.join(folder, 'clip.mp4'), path.join(folder, '.cache', 'hidden.mp4'));
  fs.copyFileSync(path.join(folder, 'clip.mp4'), path.join(folder, 'old-fits.mp4'));

  const r = spawnSync(process.execPath, [CLI, folder, '--to', '150KB', '--json'], { encoding: 'utf8' });
  // Some done and one failed is exit 3, partly done.
  assert.equal(r.status, 3, r.stderr);
  const out = lines(r.stdout);
  const by = Object.fromEntries(out.filter((o) => o.input).map((o) => [path.relative(folder, o.input), o]));
  assert.deepEqual(Object.keys(by).sort(), ['broken.mp4', 'clip.mp4', path.join('day two', 'still.png'), 'tiny.png']);
  // A folder's results go into a new folder beside it, named for what was
  // done, subfolders mirrored, each named name-fits as it would be beside its original; the folder itself is untouched
  // (decided 2026-11-20).
  const results = folder + ' (fitted)';
  assert.equal(by['clip.mp4'].type, 'result');
  assert.equal(by['clip.mp4'].output, path.join(results, 'clip-fits.mp4'));
  assert.ok(fs.existsSync(path.join(results, 'clip-fits.mp4')));
  assert.equal(by[path.join('day two', 'still.png')].type, 'result');
  assert.ok(fs.existsSync(path.join(results, 'day two', 'still-fits.jpg')));
  // tiny.png already fits: copied in under its -fits name, so the folder is complete.
  assert.deepEqual(fs.readdirSync(results, { recursive: true }).sort(), ['clip-fits.mp4', 'day two', path.join('day two', 'still-fits.jpg'), 'tiny-fits.png']);
  assert.equal(by['tiny.png'].copied, true);
  assert.equal(by['tiny.png'].output, path.join(results, 'tiny-fits.png'));
  assert.equal(fs.readFileSync(path.join(results, 'tiny-fits.png')).equals(fs.readFileSync(path.join(folder, 'tiny.png'))), true);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['._clip.mp4', '.cache', 'broken.mp4', 'clip.mp4', 'day two', 'notes.txt', 'old-fits.mp4', 'tiny.png']);
  assert.equal(by['tiny.png'].type, 'skip');
  assert.equal(by['tiny.png'].reason, 'fits-already');
  assert.equal(by['broken.mp4'].type, 'error');
  assert.equal(by['broken.mp4'].code, 'not-media');
  assert.equal(by['broken.mp4'].message, 'broken.mp4 is not a video, picture or sound file that Just Fits can read.');
  assert.deepEqual(out[out.length - 1], { type: 'done', ok: false, results: 2, skipped: 1, failed: 1, over: 0, exit: 3 });
  assert.ok(!fs.existsSync(path.join(folder, 'old-fits-fits.mp4')), 'an earlier result was fitted again');
  assert.match(spawnSync(process.execPath, [CLI, folder, '--to', '150KB'], { encoding: 'utf8' }).stderr, /Saved in .*Trip \(fitted\) 2$/m, 'a second run goes into a new folder');
  assert.ok(fs.existsSync(path.join(folder + ' (fitted) 2', 'clip-fits.mp4')));

  // The parent folder: the results folders beside Trip are not taken in again.
  const parent = spawnSync(process.execPath, [CLI, dir, '--to', '150KB', '--dry-run', '--json'], { encoding: 'utf8' });
  assert.ok(!lines(parent.stdout).some((o) => o.input && o.input.includes('(fitted)')), 'a results folder was taken in again');
});

test('--beside saves a folder\'s results beside each original as name-fits, and makes no new folder', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const folder = path.join(fs.mkdtempSync(path.join(dir, 'beside-')), 'Shots');
  fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
  picture(path.join(folder, 'sub', 'big.png'));
  const r = spawnSync(process.execPath, [CLI, folder, '--to', '100KB', '--beside', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lines(r.stdout)[0].output, path.join(folder, 'sub', 'big-fits.jpg'));
  assert.deepEqual(fs.readdirSync(path.dirname(folder)), ['Shots']);
});

test('several files: all failing is exit 1, and a person sees a line per file', () => {
  const a = path.join(dir, 'bad-a.mp4');
  const b = path.join(dir, 'bad-b.mov');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(b, 'y');
  const r = spawnSync(process.execPath, [CLI, a, b], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^\[1\/2\] bad-a\.mp4: bad-a\.mp4 is not a video, picture or sound file/m);
  assert.match(r.stderr, /^\[2\/2\] bad-b\.mov: bad-b\.mov is not a video, picture or sound file/m);
  assert.match(r.stderr, /^2 files: 0 fitted, 2 failed\.$/m);
});

test('several files: -o, stdin, a missing path and an empty folder are usage errors, before any work', () => {
  const a = path.join(dir, 'u-a.mp4');
  const b = path.join(dir, 'u-b.mp4');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(b, 'y');
  const empty = fs.mkdtempSync(path.join(dir, 'empty-'));
  fs.writeFileSync(path.join(empty, 'readme.txt'), 'nothing to fit');
  const cases = [
    [[a, b, '-o', path.join(dir, 'u-out.mp4')], /-o names one file/],
    [[a, '-'], /stdin \("-"\) is one file on its own/],
    [[a, path.join(dir, 'nope.mp4')], /No such file: .*nope\.mp4/],
    [[empty], /There are no videos or pictures in/],
  ];
  for (const [args, msg] of cases) {
    const r = spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 2, args.join(' '));
    const out = lines(r.stdout);
    assert.equal(out[0].code, 'usage');
    assert.match(out[0].message, msg);
  }
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('u-') && f.includes('-fits')));
});

test('--dry-run over a folder says what would happen to each file and writes nothing', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const folder = fs.mkdtempSync(path.join(dir, 'dry-'));
  picture(path.join(folder, 'big.png'));
  picture(path.join(folder, 'small.png'), '64x64');
  const r = spawnSync(process.execPath, [CLI, folder, '--to', '100KB', '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = lines(r.stdout);
  assert.deepEqual(out.slice(0, 2).map((o) => [path.basename(o.input), o.fits, path.relative(dir, o.output)]),
    [['big.png', false, path.join(path.basename(folder) + ' (fitted)', 'big-fits.jpg')], ['small.png', true, path.join(path.basename(folder) + ' (fitted)', 'small-fits.png')]]);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['big.png', 'small.png']);
  assert.ok(!fs.existsSync(folder + ' (fitted)'), 'a dry run made the results folder');
});

// A phone export mixes a photo, a Live Photo pair (the same name, a still and a
// short movie) and an .AAE sidecar (an edit list in a small plist). The sidecar
// is not a picture or a video, so the folder intake passes it over without a
// word: it is not a failure and not a skipped file. The Live Photo's movie is a
// video like any other and is fitted as one.
test('a phone folder: the .AAE sidecar is passed over, the Live Photo movie is fitted as a video', { timeout: 300000 }, async () => {
  const folder = path.join(fs.mkdtempSync(path.join(dir, 'phone-')), 'Camera');
  fs.mkdirSync(folder);
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'phone-heic', 'portrait-arrow.heic'), path.join(folder, 'IMG_0001.HEIC'));
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-t', '3', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '4000k', '-pix_fmt', 'yuv420p', path.join(folder, 'IMG_0001.MOV')]);
  fs.writeFileSync(path.join(folder, 'IMG_0001.AAE'), '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>adjustmentFormatVersion</key><integer>1</integer></dict></plist>\n');

  // The intake, as the app and the command line both use it.
  const found = await require('../src/scan.cjs').scan([folder]);
  assert.deepEqual(found.files.map((f) => f.name).sort(), ['IMG_0001.HEIC', 'IMG_0001.MOV']);

  const r = spawnSync(process.execPath, [CLI, folder, '--to', '400KB', '--json'], { encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stderr);
  const out = lines(r.stdout);
  const done = out.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.failed, 0, 'the sidecar was counted as a failure');
  assert.equal(done.results, 2);
  const results = out.filter((o) => o.type === 'result');
  assert.deepEqual(results.map((o) => path.basename(o.input)).sort(), ['IMG_0001.HEIC', 'IMG_0001.MOV']);
  assert.ok(!out.some((o) => /\.AAE$/i.test(o.input || '')), 'the sidecar was mentioned');
  const mov = results.find((o) => /\.MOV$/.test(o.input));
  assert.ok(mov.after <= 400 * 1000, `the movie landed at ${mov.after}`);
  assert.ok(mov.output.endsWith('.mp4') || mov.output.endsWith('.MOV') || mov.output.endsWith('.mov'), mov.output);
  const into = folder + ' (fitted)';
  assert.deepEqual(fs.readdirSync(into).sort(), results.map((o) => path.basename(o.output)).sort());
  assert.deepEqual(fs.readdirSync(folder).sort(), ['IMG_0001.AAE', 'IMG_0001.HEIC', 'IMG_0001.MOV']);
});

// Cancel part way through a folder, from the command line: Ctrl-C (SIGINT)
// stops the file being fitted with no half-written result, keeps the files
// already finished, and starts no more. The window's own version of this is
// 'Cancel stops a folder run at once' in test/window.test.cjs.
test('Cancel part way through a folder: the finished file is kept, the one being fitted leaves nothing, no more start', { skip: process.platform === 'win32' && 'no POSIX signals', timeout: 300000 }, async () => {
  const folder = path.join(fs.mkdtempSync(path.join(dir, 'cancel-')), 'Batch');
  fs.mkdirSync(folder);
  // a.png is quick and done first; the long video after it is still encoding
  // when the signal comes; c.png must never start.
  picture(path.join(folder, 'a.png'));
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-t', '120', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4000k', '-pix_fmt', 'yuv420p', path.join(folder, 'b-long.mp4')]);
  picture(path.join(folder, 'c.png'));

  const child = require('node:child_process').spawn(process.execPath, [CLI, folder, '--to', '100KB', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let signalled = false;
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (!signalled && stdout.split('\n').slice(0, -1).map((l) => JSON.parse(l)).some((o) => o.type === 'result' && /a-fits/.test(o.path))) {
      signalled = true;
      setTimeout(() => child.kill('SIGINT'), 1500); // part way into b-long.mp4
    }
  });
  const code = await new Promise((resolve) => child.on('close', (c, s) => resolve(s || c)));
  assert.ok(signalled, 'the first file never finished: ' + stdout);
  assert.equal(code, 130, 'SIGINT is exit 130');
  const into = folder + ' (fitted)';
  const made = fs.existsSync(into) ? fs.readdirSync(into).sort() : [];
  assert.deepEqual(made.filter((f) => !/^a-fits\./.test(f)), [], 'something besides the finished file was left: ' + made.join(', '));
  assert.ok(made.some((f) => /^a-fits\./.test(f)), 'the finished file was not kept');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['a.png', 'b-long.mp4', 'c.png']);
  assert.ok(!lines(stdout).some((o) => /c\.png/.test(o.input || '')), 'the file after the stopped one was started');
});

// Sound on its own: a 30 second stereo WAV, about 5MB.
function makeSound(name) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=30', '-ac', '2', out]);
  return out;
}

test('a sound file comes out as an m4a, and the JSON says what it was made at', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const src = makeSound('voice.wav');
  const before = fs.readFileSync(src);
  const r = first(run([src, '--to', '500KB', '--json']));
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'audio');
  assert.ok(r.kbps >= 64 && r.kbps <= 192, `kbps ${r.kbps}`);
  assert.equal(r.channels, 2);
  assert.ok(r.before > 4_000_000 && r.after <= 500_000, `${r.before} to ${r.after}`);
  assert.equal(r.path, path.join(dir, 'voice-fits.m4a'));
  assert.ok(fs.existsSync(r.path));
  assert.equal('width' in r, false);
  assert.ok(before.equals(fs.readFileSync(src)), 'the original changed');

  const mono = first(run([src, '--to', '200KB', '--json']));
  assert.equal(mono.channels, 1);
  assert.equal(mono.path, path.join(dir, 'voice-fits 2.m4a'));
});

test('a sound file that already fits is left alone, as a video is', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const src = makeSound('fits.wav');
  const r = first(run([src, '--to', '500MB', '--json']));
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'fits-already');
  assert.equal(r.path, src);
});

test('a sound file named for the wrong kind is refused, and --dry-run says .m4a', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const src = makeSound('wrongname.wav');
  assert.throws(() => run([src, '--to', '500KB', '-o', path.join(dir, 'wrongname-out.mp4')]), (e) =>
    e.status === 2 && /is sound, so it comes out as an M4A/.test(e.stderr || ''));
  const d = first(run([src, '--to', '500KB', '--dry-run', '--json']));
  assert.equal(d.output, path.join(dir, 'wrongname-fits.m4a'));
  assert.equal(fs.existsSync(path.join(dir, 'wrongname-fits.m4a')), false);
});

test('a sound file that already fits is never copied under an .m4a name it is not', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const src = makeSound('fits-as-is.wav');
  const out = path.join(dir, 'fits-as-is-copy.m4a');
  assert.throws(() => run([src, '--to', '1GB', '-o', out]), (e) =>
    e.status === 2 && /already fits under .*Give -o a name ending in \.wav, or leave -o out/.test(e.stderr || ''));
  assert.equal(fs.existsSync(out), false);
  // Another sound extension gets the same answer, never a request for .m4a that the line above then refuses.
  assert.throws(() => run([src, '--to', '1GB', '-o', path.join(dir, 'fits-as-is-copy.flac')]), (e) =>
    e.status === 2 && /Give -o a name ending in \.wav/.test(e.stderr || '') && !/ending in \.m4a/.test(e.stderr || ''));
  const kept = path.join(dir, 'fits-as-is-copy.wav');
  const r = first(run([src, '--to', '1GB', '-o', kept, '--json']));
  assert.equal(r.output, kept);
  assert.equal(fs.readFileSync(kept).equals(fs.readFileSync(src)), true);
});

test('sound in a folder is taken, with the rest, and --help and --describe mention it', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Mixed sound');
  fs.mkdirSync(folder);
  fs.copyFileSync(makeSound('a.wav'), path.join(folder, 'a.wav'));
  const lines = run([folder, '--to', '500KB', '--json']).trim().split('\n').map((l) => JSON.parse(l));
  const results = lines.filter((l) => l.type === 'result');
  assert.equal(results.length, 1);
  assert.equal(results[0].kind, 'audio');
  assert.equal(path.basename(results[0].path), 'a-fits.m4a');
  assert.match(run(['--help']), /sound/);
  const d = JSON.parse(run(['--describe']));
  assert.ok(d.accepts.extensions.includes('.flac') && d.accepts.mediaTypes.includes('audio/*') && d.emits.extensions.includes('.m4a'));
});

test('--help lists the sound formats and the JSON fields', () => {
  const out = run(['--help']);
  const { EXTENSIONS } = require('../src/scan.cjs');
  for (const ext of EXTENSIONS) assert.ok(out.includes(ext), `--help leaves out ${ext}`);
  for (const f of ['input', 'output', 'path', 'before', 'after', 'kbps', 'channels', 'over', 'notes']) assert.match(out, new RegExp(`^  ${f} `, 'm'));
  assert.match(out, /done line: ok, results, skipped, failed, over, exit/);
});

test('empty stdin is a usage error with a plain line', () => {
  for (const args of [['-'], []]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { input: '', encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /Nothing arrived on stdin\. Name a file, or pipe one in\.\n$/);
  }
});

test('paths in results are absolute, for one file and for several', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const a = picture(path.join(dir, 'abs-a.png'));
  const b = picture(path.join(dir, 'abs-b.png'));
  const one = first(spawnSync(process.execPath, [CLI, 'abs-a.png', '--to', '20KB', '--json'], { cwd: dir, encoding: 'utf8' }).stdout);
  for (const k of ['input', 'output', 'path']) assert.ok(path.isAbsolute(one[k]), `${k}: ${one[k]}`);
  const many = lines(spawnSync(process.execPath, [CLI, 'abs-a.png', 'abs-b.png', '--to', '20KB', '--json'], { cwd: dir, encoding: 'utf8' }).stdout);
  for (const o of many.filter((l) => l.type === 'result')) for (const k of ['input', 'output', 'path']) assert.ok(path.isAbsolute(o[k]), `${k}: ${o[k]}`);
  const fits = lines(spawnSync(process.execPath, [CLI, 'abs-a.png', 'abs-b.png', '--to', '1GB', '--json'], { cwd: dir, encoding: 'utf8' }).stdout);
  for (const o of fits.filter((l) => l.type === 'skip')) for (const k of ['input', 'output', 'path']) assert.ok(path.isAbsolute(o[k]), `${k}: ${o[k]}`);
  void a; void b;
});

test('a result still over the target says so, and the done line counts it', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const clip = makeClip('over.mp4', 4);
  const r = spawnSync(process.execPath, [CLI, clip, '--to', '1KB', '--json', '-o', path.join(dir, 'over-out.mp4')], { encoding: 'utf8' });
  assert.equal(r.status, 4, r.stderr);
  const out = lines(r.stdout);
  assert.equal(out[0].over, true);
  assert.equal(out[0].ok, false);
  assert.equal(out.at(-1).over, 1);
});

test('an already-fitting picture or video is never copied under another kind\'s name', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const png = picture(path.join(dir, 'fit-kind.png'));
  assert.throws(() => run([png, '--to', '1GB', '-o', path.join(dir, 'fit-kind-copy.jpg')]), (e) =>
    e.status === 2 && /already fits under .*Give -o a name ending in \.png, or leave -o out/.test(e.stderr || ''));
  assert.equal(fs.existsSync(path.join(dir, 'fit-kind-copy.jpg')), false);
  const clip = makeClip('fit-kind.mp4', 2);
  const mov = path.join(dir, 'fit-kind-in.mov');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', clip, '-c', 'copy', mov]);
  assert.throws(() => run([mov, '--to', '1GB', '-o', path.join(dir, 'fit-kind-copy.mp4')]), (e) =>
    e.status === 2 && /Give -o a name ending in \.mov/.test(e.stderr || ''));
  assert.equal(fs.existsSync(path.join(dir, 'fit-kind-copy.mp4')), false);
  // Its own extension, or .jpg for a .jpeg, is still fine.
  const kept = path.join(dir, 'fit-kind-copy.png');
  run([png, '--to', '1GB', '-o', kept, '-q']);
  assert.ok(fs.existsSync(kept));
});

/* --- damaged, odd names, what is lost or kept, stopping ------------------ */

const media = (name, ...args) => {
  const out = path.join(dir, name);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, out]);
  return out;
};
const noise = (seconds, colour = 'pink') => ['-f', 'lavfi', '-i', `anoisesrc=d=${seconds}:c=${colour}:a=0.4:r=48000`];
const report = (args) => lines(spawnSync(process.execPath, [CLI, ...args, '--json'], { encoding: 'utf8', cwd: dir }).stdout);
const half = (from, name) => {
  const bytes = fs.readFileSync(from);
  const to = path.join(path.dirname(from), name);
  fs.writeFileSync(to, bytes.subarray(0, bytes.length >> 1));
  return to;
};

test('an empty or half-copied file is called so, and never "already fits"', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Damaged');
  const whole = media('Damaged/whole.png', '-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1');
  const cut = half(whole, 'cut.png');
  const empty = path.join(folder, 'empty.mp4');
  fs.writeFileSync(empty, '');
  assert.equal(report([cut])[0].message, 'cut.png is damaged or incomplete: the file stops part way.');
  assert.equal(report([empty])[0].message, 'empty.mp4 is empty.');
  const all = report([folder]);
  assert.deepEqual(all.filter((o) => o.type === 'error').map((o) => path.basename(o.input)), ['cut.png', 'empty.mp4']);
  assert.deepEqual(fs.readdirSync(folder + ' (fitted)'), ['whole-fits.png'], 'a cut file was copied in');
});

test('names with a colon or a leading dash are read', { timeout: 120000, skip: process.platform === 'win32' && 'no colon in a Windows name' }, () => {
  if (!FFMPEG) return;
  media('12:30.png'.replace(':', '-'), '-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1');
  fs.renameSync(path.join(dir, '12-30.png'), path.join(dir, '12:30.png'));
  fs.copyFileSync(path.join(dir, '12:30.png'), path.join(dir, '-shot.png'));
  for (const args of [['12:30.png', '--to', '10KB'], ['--to', '10KB', '--', '-shot.png']]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 0, r.stderr);
  }
});

test('.heif, .hif and camcorder videos in a folder are not left out', () => {
  const folder = path.join(dir, 'Endings');
  fs.mkdirSync(folder);
  const names = ['a.heif', 'b.hif', 'c.mpg', 'd.3gp', 'e.wmv', 'f.mts'];
  for (const n of names) fs.writeFileSync(path.join(folder, n), 'x');
  assert.deepEqual(report([folder, '--dry-run']).filter((o) => o.input).map((o) => path.basename(o.input)), names);
});

test('lost cover art, fewer channels and muffled sound are said, and only then', { timeout: 300000 }, () => {
  if (!FFMPEG) return;
  const cover = media('cover.jpg', '-f', 'lavfi', '-i', 'testsrc2=size=300x300', '-frames:v', '1');
  const song = media('song.mp3', ...noise(30), '-i', cover, '-map', '0:a', '-map', '1:v', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic');
  const surround = media('surround.wav', ...noise(20), '-ac', '6');
  const notesOf = (file, to) => report([file, '--to', to])[0].notes || [];
  assert.deepEqual(notesOf(song, '500KB'), ['The cover picture was left out.']);
  assert.deepEqual(notesOf(surround, '400KB'), ['The sound went from 6 channels to 2.']);
  assert.deepEqual(notesOf(song, '100KB').slice(0, 2), ['The cover picture was left out.', 'The sound went from 2 channels to 1.']);
  // How much treble goes depends on the ffmpeg (the newer one in Windows and Linux keeps more), so a sound every one of them cuts.
  const hiss = media('hiss.mp3', ...noise(30, 'white'), '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k');
  assert.ok(notesOf(hiss, '70KB').includes('The sound is muffled: much of the treble was lost.'));
  // Nothing high in it to lose.
  const low = media('hum.wav', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=30', '-ac', '1');
  assert.deepEqual(notesOf(low, '100KB'), []);
});

test('location and title that travel into the result are named', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const tags = ['-metadata', 'location=+10.0000+020.0000/', '-metadata', 'title=Somewhere'];
  const clip = media('tagged.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=4', '-c:v', 'libx264', '-b:v', '4000k', '-pix_fmt', 'yuv420p', ...tags);
  const sound = media('tagged.wav', ...noise(30), '-metadata', 'title=Somewhere');
  assert.deepEqual(report([clip, '--to', '500KB'])[0].notes, ['Kept from the original: location, title.']);
  assert.ok(report([sound, '--to', '500KB'])[0].notes.includes('Kept from the original: title.'));
  const plain = spawnSync(process.execPath, [CLI, clip, '--to', '500KB'], { encoding: 'utf8' });
  assert.match(plain.stderr, /^Kept from the original: location, title\.$/m);
});

test('-o with an ending that is not written is refused before anything is made', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const clip = media('ends.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-c:v', 'libx264', '-b:v', '2000k', '-pix_fmt', 'yuv420p');
  for (const name of ['ends-out.mpg', 'ends-out.wmv', 'ends-out.flv', 'ends-out.txt']) {
    assert.throws(() => run([clip, '--to', '100KB', '-o', path.join(dir, name)]), (e) =>
      e.status === 2 && /ends\.mp4 is a video, so it comes out as an MP4\. Give -o a name ending in \.mp4\./.test(e.stderr || ''), name);
    assert.ok(!fs.existsSync(path.join(dir, name)));
  }
  // An MP4 by its other name, and a name with no ending, are still written.
  for (const name of ['ends-out.m4v', 'ends-out-bare']) {
    run([clip, '--to', '100KB', '-o', path.join(dir, name), '--quiet']);
    assert.ok(fs.existsSync(path.join(dir, name)), name);
  }
});

test('a result, and a file copied as it is, take the source\'s dates', { timeout: 120000 }, () => {
  if (!FFMPEG) return;
  const desk = fs.mkdtempSync(path.join(dir, 'dates-'));
  const made = new Date('2019-01-02T12:00:00Z');
  const changed = new Date('2020-03-04T12:00:00Z');
  const source = (name, ...args) => {
    const file = path.join(desk, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, file]);
    fs.utimesSync(file, made, made);
    fs.utimesSync(file, changed, changed);
    return file;
  };
  const picture = (name, size) => source(name, '-f', 'lavfi', '-i', `testsrc2=size=${size}`, '-frames:v', '1');
  const big = picture('big.png', '1600x1200');
  const small = picture('small.png', '160x120');
  const clip = source('clip.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=2', '-c:v', 'libx264', '-b:v', '4000k', '-pix_fmt', 'yuv420p');
  const song = source('song.wav', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=20');
  picture('Holiday/big.png', '1600x1200');
  picture('Holiday/small.png', '160x120');

  for (const file of [big, clip, song]) run([file, '--to', '100KB', '--quiet']);
  run([big, '--to', '100KB', '-o', path.join(desk, 'named.jpg'), '--quiet']);
  run([small, '--to', '100KB', '-o', path.join(desk, 'copy.png'), '--quiet']);
  run([path.join(desk, 'Holiday'), '--to', '100KB', '--quiet']);
  for (const name of ['big-fits.jpg', 'clip-fits.mp4', 'song-fits.m4a', 'named.jpg', 'copy.png', 'Holiday (fitted)/big-fits.jpg', 'Holiday (fitted)/small-fits.png']) {
    const st = fs.statSync(path.join(desk, name));
    assert.equal(st.mtime.toISOString(), changed.toISOString(), `${name}: modified`);
    if (process.platform === 'darwin') assert.equal(st.birthtime.toISOString(), made.toISOString(), `${name}: created`);
  }
});

test('a file that may not be opened is called so', { skip: (process.platform === 'win32' || process.getuid() === 0) && 'no unreadable files here' }, () => {
  if (!FFMPEG) return;
  const file = path.join(dir, 'locked.png');
  fs.writeFileSync(file, 'x', { mode: 0 });
  assert.throws(() => run([file]), (e) => e.status === 1 && /^Just Fits is not allowed to open locked\.png\.$/m.test(e.stderr || ''));
});

// Signalled once `when` sees the run at the wanted point.
async function stopAt(args, signal, when) {
  const tmp = fs.mkdtempSync(path.join(dir, 'stop-tmp-'));
  const child = require('node:child_process').spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tmp } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  const closed = new Promise((resolve) => child.on('exit', (c, s) => resolve(s || c)));
  for (let i = 0; i < 2000 && !when(tmp); i++) await new Promise((r) => setTimeout(r, 50));
  child.kill(signal);
  const code = await closed;
  const ffmpeg = spawnSync('pgrep', ['-f', `ffmpeg.*${path.basename(dir)}`], { encoding: 'utf8' }).stdout.trim();
  return { code, stdout, stderr, tmp: fs.readdirSync(tmp), ffmpeg };
}

test('a terminate signal ends ffmpeg, removes the unfinished result and temp files, and says so', { skip: process.platform === 'win32' && 'no POSIX signals', timeout: 300000 }, async () => {
  if (!FFMPEG) return;
  const clip = media('stopped.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8000k', '-pix_fmt', 'yuv420p');
  const out = path.join(dir, 'stopped-fits.mp4');
  const r = await stopAt([clip, '--to', '8MB', '--json'], 'SIGTERM', () => fs.existsSync(out));
  assert.equal(r.code, 143);
  assert.equal(r.ffmpeg, '', 'ffmpeg was left running');
  assert.equal(fs.existsSync(out), false, 'an unfinished result was left');
  assert.deepEqual(r.tmp, []);
  assert.deepEqual(lines(r.stdout).at(-1), { type: 'done', ok: false, results: 0, skipped: 0, failed: 0, over: 0, exit: 143 });
});

test('a stopped folder run says what was saved, and ends with a done line', { skip: process.platform === 'win32' && 'no POSIX signals', timeout: 300000 }, async () => {
  if (!FFMPEG) return;
  const folder = path.join(dir, 'Stopping');
  media('Stopping/a.png', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1');
  media('Stopping/b.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8000k', '-pix_fmt', 'yuv420p');
  const into = folder + ' (fitted)';
  const writing = () => fs.existsSync(path.join(into, 'b-fits.mp4'));
  const r = await stopAt([folder, '--to', '8MB'], 'SIGINT', writing);
  assert.equal(r.code, 130);
  assert.deepEqual(fs.readdirSync(into), ['a-fits.png'], 'the finished file only');
  assert.ok(r.stderr.endsWith(`Stopped. 1 file was saved in ${into}.\n`), r.stderr);
});
