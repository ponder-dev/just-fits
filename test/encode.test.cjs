'use strict';

/*
 * The real thing: makes a video, compresses it, checks it actually fits.
 *
 *   node test/encode.test.cjs
 *
 * Needs vendor/ffmpeg populated. Takes a minute or two, because it runs
 * genuine two-pass encodes rather than pretending.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const engine = require('../src/engine.cjs');
const plan = require('../src/plan.js');

const binaries = require('../src/kit/binaries.cjs');
// The app's own lookup, so this test follows the vendor naming the app does.
const FFMPEG = binaries.binary('ffmpeg', { root: path.join(__dirname, '..'), allowPath: true });
const FFPROBE = binaries.binary('ffprobe', { root: path.join(__dirname, '..'), allowPath: true });
const MB = 1000 * 1000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-test-'));

// Noisy moving source, so x264 cannot cheat its way to a tiny file and the
// size targeting is actually put under load.
function makeVideo(name, seconds, size, rate) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '9000k',
    '-c:a', 'aac', '-b:a', '192k', '-pix_fmt', 'yuv420p', out,
  ]);
  return out;
}

test('a big clip is brought under a Discord free limit', { timeout: 600000 }, async () => {
  const src = makeVideo('big.mp4', 30, '1920x1080', 30);
  const before = fs.statSync(src).size;
  assert.ok(before > 10 * MB, `source should be over the limit, was ${(before / MB).toFixed(1)}MB`);

  const info = await engine.probe(FFPROBE, src);
  assert.equal(info.kind, 'video');
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs(info.durationSec - 30) < 1);

  const r = await engine.fitVideo({ ffmpeg: FFMPEG, file: src, info, targetBytes: 10 * MB });

  assert.ok(!r.over, 'should have got under the limit');
  assert.ok(r.bytes <= 10 * MB, `landed at ${(r.bytes / MB).toFixed(2)}MB`);
  assert.ok(r.bytes > 6 * MB, `should use the budget, only used ${(r.bytes / MB).toFixed(2)}MB`);

  // The output must be a real, playable file, not just the right size.
  const out = await engine.probe(FFPROBE, r.path);
  assert.equal(out.hasAudio, true, 'sound survived');
  assert.ok(Math.abs(out.durationSec - info.durationSec) < 1, 'full length survived');

  console.log(`    ${(before / MB).toFixed(1)}MB -> ${(r.bytes / MB).toFixed(2)}MB ` +
    `(${out.width}x${out.height}, ${r.attempts} attempt${r.attempts > 1 ? 's' : ''})`);
});

test('the original is never touched', { timeout: 600000 }, async () => {
  const src = makeVideo('keep.mp4', 6, '1280x720', 30);
  const before = { size: fs.statSync(src).size, bytes: fs.readFileSync(src) };

  const info = await engine.probe(FFPROBE, src);
  const r = await engine.fitVideo({ ffmpeg: FFMPEG, file: src, info, targetBytes: 2 * MB });

  assert.notEqual(r.path, src, 'wrote somewhere else');
  assert.equal(fs.statSync(src).size, before.size, 'source size unchanged');
  assert.ok(before.bytes.equals(fs.readFileSync(src)), 'source bytes unchanged');
});

// How loud a file is: integrated loudness (LUFS) and mean volume (dB).
function loudness(file) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true,volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return {
    lufs: Number(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(r.stderr)[1]),
    peak: Number(/True peak:\s+Peak:\s+(-?[\d.]+) dBFS/.exec(r.stderr)[1]),
    mean: Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)[1]),
  };
}

for (const [label, channels] of [['mono', 1], ['stereo', 2]]) {
  test(`a video with ${label} sound keeps its loudness and its channels`, { timeout: 120000 }, async () => {
    const src = path.join(dir, `loud-${label}.mp4`);
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-ac', String(channels), src]);
    const info = await engine.probe(FFPROBE, src);
    const r = await engine.fitVideo({ ffmpeg: FFMPEG, file: src, info, targetBytes: 2 * MB });
    const before = loudness(src);
    const after = loudness(r.path);
    assert.ok(Math.abs(after.lufs - before.lufs) <= 1, `loudness went from ${before.lufs} to ${after.lufs} LUFS`);
    assert.ok(Math.abs(after.mean - before.mean) <= 1, `mean volume went from ${before.mean} to ${after.mean} dB`);
    assert.equal((await engine.probe(FFPROBE, r.path)).channels, channels);
  });
}

// A stereo clip fitted so tightly that its sound is made mono. The two
// channels are two expressions of aevalsrc, over a picture or on their own.
async function monoFit(label, exprs, kind) {
  const src = path.join(dir, `down-${label}.${kind === 'video' ? 'mp4' : 'wav'}`);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    ...(kind === 'video' ? ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=20'] : []),
    '-f', 'lavfi', '-i', `aevalsrc=exprs='${exprs}':s=48000:d=20`,
    ...(kind === 'video' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k'] : []),
    src]);
  const info = await engine.probe(FFPROBE, src);
  const targetBytes = kind === 'video' ? 250 * 1000 : 130 * 1000;
  const fit = kind === 'video' ? engine.fitVideo : engine.fitAudio;
  const r = await fit({ ffmpeg: FFMPEG, file: src, info, targetBytes, outDir: dir, suffix: '-small' });
  assert.equal((await engine.probe(FFPROBE, r.path)).channels, 1, 'made mono to fit');
  return { r, before: loudness(src), after: loudness(r.path) };
}

const TONE = (hz, amp) => `${amp}*sin(2*PI*${hz}*t)`;

for (const kind of ['video', 'audio']) {
  for (const [label, exprs] of [
    ['identical', `${TONE(440, 0.2)}|${TONE(440, 0.2)}`],
    ['different', `${TONE(440, 0.2)}|${TONE(660, 0.2)}`],
  ]) {
    test(`${kind} with ${label} channels made mono keeps its loudness without clipping`, { timeout: 180000 }, async () => {
      const { r, before, after } = await monoFit(`${kind}-${label}`, exprs, kind);
      assert.ok(Math.abs(after.lufs - before.lufs) <= 1, `loudness went from ${before.lufs} to ${after.lufs} LUFS`);
      assert.ok(after.peak <= -1, `true peak ${after.peak} dBTP`);
      assert.equal(r.quieterDb, undefined);
    });
  }

  test(`${kind} too loud to be brought back stays under -1 dBTP and says so`, { timeout: 180000 }, async () => {
    const { r, before, after } = await monoFit(`${kind}-loud`, `${TONE(440, 0.85)}|${TONE(440, 0.85)}`, kind);
    assert.ok(after.peak <= -1, `true peak ${after.peak} dBTP`);
    assert.ok(r.quieterDb >= 0.5, `short by ${r.quieterDb}`);
    assert.ok(Math.abs((before.lufs - after.lufs) - r.quieterDb) <= 0.3, `said ${r.quieterDb}, is ${before.lufs - after.lufs}`);
    assert.match(plan.soundNote(r.quieterDb), /dB quieter than the original/);
  });
}

test('a second file does not overwrite the first result', () => {
  const a = path.join(dir, 'clash.mp4');
  fs.writeFileSync(a, 'x');
  fs.writeFileSync(path.join(dir, 'clash-fits.mp4'), 'x');
  const chosen = engine.outputPath(a, '.mp4');
  assert.equal(path.basename(chosen), 'clash-fits 2.mp4');
});

test('a still image is recognized and shrunk', { timeout: 300000 }, async () => {
  const src = path.join(dir, 'big.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=4000x3000', '-frames:v', '1', src]);

  const info = await engine.probe(FFPROBE, src);
  assert.equal(info.kind, 'image');

  const r = await engine.fitImage({ ffmpeg: FFMPEG, file: src, info, targetBytes: 400 * 1000 });
  assert.ok(r.bytes <= 400 * 1000, `landed at ${Math.round(r.bytes / 1000)}KB`);
  console.log(`    ${Math.round(info.bytes / 1000)}KB -> ${Math.round(r.bytes / 1000)}KB`);
});

test('cancelling stops the encode and reports it', { timeout: 300000 }, async () => {
  const src = makeVideo('cancel.mp4', 20, '1920x1080', 30);
  const info = await engine.probe(FFPROBE, src);
  const ctl = engine.control();

  const work = engine.fitVideo({ ffmpeg: FFMPEG, file: src, info, targetBytes: 5 * MB, ctl });
  setTimeout(() => ctl.cancel(), 700);

  await assert.rejects(work, (err) => err.cancelled === true);
  // A half-written file under a "fits" name would look sendable.
  assert.ok(!fs.existsSync(path.join(dir, 'cancel-fits.mp4')), 'cancel left a partial output behind');
  // x264's two-pass logs, the ones it was still writing (.temp) included.
  const left = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`justfits-${process.pid}-`));
  assert.deepEqual(left, [], 'cancel left pass logs in the temp folder');
});

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// An ffprobe older than 7.0 has no -show_stream_groups and refuses it, as
// Debian 12's and Ubuntu 24.04's do. Stood in for by a wrapper that refuses it
// the way they do and passes anything else to the real one.
test('an ffprobe without stream groups still reads files', { skip: process.platform === 'win32' && 'the stand-in is a shell script', timeout: 120000 }, async () => {
  const old = path.join(dir, 'old-ffprobe');
  fs.writeFileSync(old, `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-show_stream_groups" ]; then
    echo "Unrecognized option 'show_stream_groups'." >&2
    echo "Error splitting the argument list: Option not found" >&2
    exit 1
  fi
done
exec ${JSON.stringify(path.resolve(FFPROBE))} "$@"
`, { mode: 0o755 });
  const src = makeVideo('old-probe.mp4', 2, '320x240', 25);
  const info = await engine.probe(old, src);
  assert.equal(info.width, 320);
  assert.equal(info.height, 240);
  await assert.rejects(engine.probe(old, path.join(dir, 'missing.mp4')));
});

// A portrait photo from a phone is a landscape grid of tiles with its rotation
// on the grid, not on the first tile. ffmpeg turns the joined picture upright
// before the scale, so the size has to be the upright one or the photo comes
// out squashed into a landscape frame. Stood in for by an ffprobe that answers
// the way the real one does for an iPhone portrait (4032x3024 grid, -90).
// Builds differ on where they put the turn: some on the grid's component,
// newer ones (late 2026) on the group itself. Both have to read upright.
test('a rotated tiled HEIC reads in the shape it is shown', { skip: process.platform === 'win32' && 'the stand-in is a shell script' }, async () => {
  const turn = (rotation) => (rotation === undefined ? [] : [{ side_data_type: 'Display Matrix', rotation }]);
  const answer = (rotation, onGroup = false) => JSON.stringify({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', nb_streams: 2 },
    streams: [{ index: 0, codec_type: 'video', width: 512, height: 512, r_frame_rate: '1/1', nb_frames: '1', disposition: { attached_pic: 0 } }],
    stream_groups: [{ index: 0, type: 'Tile Grid', components: [{
      nb_tiles: 48, width: 4032, height: 3024,
      side_data_list: [{ side_data_type: 'EXIF metadata' }, ...(onGroup ? [] : turn(rotation))],
    }], ...(onGroup ? { side_data_list: [{ side_data_type: 'EXIF metadata' }, ...turn(rotation)] } : {}) }],
  });
  const photo = path.join(dir, 'portrait.heic');
  fs.writeFileSync(photo, 'not read: the stand-in answers for it');
  const standIn = (name, rotation, onGroup) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\ncat <<'JSON'\n${answer(rotation, onGroup)}\nJSON\n`, { mode: 0o755 });
    return file;
  };

  const portrait = await engine.probe(standIn('grid-portrait-ffprobe', -90), photo);
  assert.equal(portrait.width, 3024);
  assert.equal(portrait.height, 4032);
  assert.equal(portrait.shown.stream, 'g:0');

  const onGroup = await engine.probe(standIn('grid-portrait-group-ffprobe', -90, true), photo);
  assert.equal(onGroup.width, 3024, 'the turn on the group, as newer ffprobe builds give it');
  assert.equal(onGroup.height, 4032);

  const landscape = await engine.probe(standIn('grid-landscape-ffprobe'), photo);
  assert.equal(landscape.width, 4032);
  assert.equal(landscape.height, 3024);
});

// Some phones (an iPhone 7, for one) write a portrait HEIC with no rotation box
// and only the turn in EXIF, which ffmpeg ignores for HEIC. The turn is read
// from the file itself and the picture is turned before the scale. The file
// here is built by hand (a HEIF skeleton with an Exif item and no irot), since
// ffmpeg here cannot encode HEIC, and the ffprobe is stood in as above.
function heifWithOrientation(orientation, { irot = false } = {}) {
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const full = (type, ...parts) => box(type, Buffer.alloc(4), ...parts);
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

  // TIFF, little endian, one IFD0 entry: Orientation (0x0112), SHORT
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); tiff.writeUInt16LE(0x0112, 10); tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(orientation, 18);
  const exif = Buffer.concat([u32(0), tiff]);

  const ftyp = box('ftyp', Buffer.from('heic'), u32(0), Buffer.from('mif1heic'));
  const props = irot ? box('irot', Buffer.from([1])) : box('pixi', Buffer.from([0]));
  const iprp = box('iprp', box('ipco', props));
  const ilocFor = (offset) => full('iloc', Buffer.from([0x44, 0x00]), u16(1), u16(1), u16(0), u16(1), u32(offset), u32(exif.length));
  // infe is a FullBox with version 2: the version byte is the first of its four
  const infe = box('infe', Buffer.from([2, 0, 0, 0]), u16(1), u16(0), Buffer.from('Exif'), Buffer.from([0]));
  const iinf2 = full('iinf', u16(1), infe);
  const metaLen = (o) => full('meta', iinf2, ilocFor(o), iprp).length;
  const offset = ftyp.length + metaLen(0);
  return Buffer.concat([ftyp, full('meta', iinf2, ilocFor(offset), iprp), exif]);
}

test('a HEIC whose turn is only in its EXIF is read upright and turned', { skip: process.platform === 'win32' && 'the stand-in is a shell script', timeout: 120000 }, async () => {
  const { orientation } = require('../src/kit/picture.cjs');
  const turnOf = (file) => orientation(fs.readFileSync(file));
  const write = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
  const exifOnly = write('exif6.heic', heifWithOrientation(6));
  assert.equal(turnOf(exifOnly), 6);
  // A rotation box already carries the turn: ffmpeg applies it, so it is not turned twice.
  assert.equal(turnOf(write('irot.heic', heifWithOrientation(6, { irot: true }))), 1);
  assert.equal(turnOf(write('upright.heic', heifWithOrientation(1))), 1);

  const ffprobe = path.join(dir, 'exif-only-ffprobe');
  fs.writeFileSync(ffprobe, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', nb_streams: 2 },
    streams: [{ index: 0, codec_type: 'video', width: 512, height: 512, r_frame_rate: '1/1', nb_frames: '1', disposition: { attached_pic: 0 } }],
    stream_groups: [{ index: 0, type: 'Tile Grid', components: [{ nb_tiles: 48, width: 4032, height: 3024, side_data_list: [{ side_data_type: 'EXIF metadata' }] }] }],
  })}\nJSON\n`, { mode: 0o755 });
  const info = await engine.probe(ffprobe, exifOnly);
  assert.equal(info.width, 3024);
  assert.equal(info.height, 4032);
  assert.deepEqual(info.shown.filters, ['transpose=1']);
  const flat = await engine.probe(ffprobe, write('upright2.heic', heifWithOrientation(1)));
  assert.equal(flat.width, 4032);
  assert.deepEqual(flat.shown.filters, []);

  // The turn itself, with the real ffmpeg: a landscape picture asked to turn 6 comes out portrait.
  const src = path.join(dir, 'wide.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=400x200', '-frames:v', '1', src]);
  const out = await engine.fitImage({ ffmpeg: FFMPEG, file: src, info: { width: 200, height: 400, shown: { input: ['-noautorotate', '-i', src], stream: '0', filters: ['transpose=1'] } }, targetBytes: 5 * MB, outDir: dir, suffix: '-turned' });
  const size = execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out.path]).toString().trim();
  assert.equal(size, '200,400');
});

// A real iPhone portrait photo (a tiled grid with a rotation box), through the
// real engine and the bundled ffmpeg and ffprobe, nothing stood in: the result
// has to be portrait. See test/fixtures/phone-heic/README.md for where it is from.
test('a real iPhone portrait HEIC is fitted and comes out portrait', { timeout: 300000 }, async () => {
  const photo = path.join(__dirname, 'fixtures', 'phone-heic', 'portrait-arrow.heic');
  const info = await engine.probe(FFPROBE, photo);
  assert.equal(info.kind, 'image');
  assert.ok(info.height > info.width, `probed as ${info.width}x${info.height}`);
  const target = 300 * 1000;
  const r = await engine.fitImage({ ffmpeg: FFMPEG, file: photo, info, targetBytes: target, outDir: dir, suffix: '-iphone' });
  assert.ok(r.bytes <= target, `landed at ${Math.round(r.bytes / 1000)}KB`);
  const [w, h] = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', r.path]).toString().trim().split(',').map(Number);
  assert.ok(h > w, `the result is ${w}x${h}, not portrait`);
});

// Sound on its own, with the real ffmpeg. A 30 second stereo sine as a WAV is
// about 5MB, which is far over every limit below.
function makeSound(name, args = []) {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=30',
    '-ac', '2', ...args, out,
  ]);
  return out;
}

const audioStreams = (file) => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', file]).toString()).streams;

test('a WAV is fitted to an m4a, stereo when the limit allows it', { timeout: 120000 }, async () => {
  const src = makeSound('tone-stereo.wav');
  const before = fs.readFileSync(src);
  const info = await engine.probe(FFPROBE, src);
  assert.equal(info.kind, 'audio');
  assert.equal(info.channels, 2);
  assert.ok(Math.abs(info.durationSec - 30) < 0.5);

  const limit = 500 * 1000;
  const r = await engine.fitAudio({ ffmpeg: FFMPEG, file: src, info, targetBytes: limit });
  assert.ok(!r.over && r.bytes <= limit, `landed at ${r.bytes}`);
  assert.ok(r.bytes > limit * 0.7, `should use the budget, used ${r.bytes}`);
  assert.equal(r.plan.channels, 2);
  assert.match(path.basename(r.path), /^tone-stereo-fits\.m4a$/);

  const out = audioStreams(r.path);
  assert.equal(out.length, 1);
  assert.equal(out[0].codec_name, 'aac');
  assert.equal(out[0].channels, 2);
  const after = await engine.probe(FFPROBE, r.path);
  assert.equal(after.kind, 'audio');
  assert.ok(Math.abs(after.durationSec - 30) < 0.5, 'full length survived');
  assert.ok(before.equals(fs.readFileSync(src)), 'the original changed');
});

test('a limit too tight for stereo makes it mono', { timeout: 120000 }, async () => {
  const src = makeSound('tone-mono.wav');
  const info = await engine.probe(FFPROBE, src);
  const limit = 200 * 1000;
  const r = await engine.fitAudio({ ffmpeg: FFMPEG, file: src, info, targetBytes: limit });
  assert.ok(!r.over && r.bytes <= limit, `landed at ${r.bytes}`);
  assert.equal(r.plan.channels, 1);
  assert.equal(audioStreams(r.path)[0].channels, 1);
});

test('a limit nothing can fit in is reported as over, with the closest result kept', { timeout: 120000 }, async () => {
  const src = makeSound('tone-tiny.wav');
  const info = await engine.probe(FFPROBE, src);
  const r = await engine.fitAudio({ ffmpeg: FFMPEG, file: src, info, targetBytes: 12 * 1000 });
  assert.equal(r.over, true);
  assert.ok(r.bytes > 12 * 1000);
  assert.ok(fs.existsSync(r.path));
  assert.equal(r.plan.hopeless, true);
});

test('cover art is left out and tags are kept, and an mp3 with art still counts as sound', { timeout: 120000 }, async () => {
  const wav = makeSound('tone-art-src.wav');
  const art = path.join(dir, 'art.png');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=300x300', '-frames:v', '1', art]);
  const mp3 = path.join(dir, 'tone-art.mp3');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-i', art, '-map', '0:a', '-map', '1:v',
    '-c:a', 'libmp3lame', '-b:a', '256k', '-c:v', 'png', '-id3v2_version', '3', '-metadata', 'title=Sine', '-disposition:v', 'attached_pic', mp3]);
  assert.ok(audioStreams(mp3).length >= 1);
  const info = await engine.probe(FFPROBE, mp3);
  assert.equal(info.kind, 'audio', 'an attached picture is not a video');
  const r = await engine.fitAudio({ ffmpeg: FFMPEG, file: mp3, info, targetBytes: 300 * 1000 });
  assert.ok(!r.over);
  const streams = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', r.path]).toString());
  assert.deepEqual(streams.streams.map((s) => s.codec_type), ['audio']);
  assert.equal(streams.format.tags && streams.format.tags.title, 'Sine');
});

const streamSize = (file) => execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file]).toString().trim();
const lavfi = (name, source, ...args) => {
  const out = path.join(dir, name);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, ...args, out]);
  return out;
};

test('a portrait JPEG turned only by its EXIF tag comes out portrait', { timeout: 120000 }, async () => {
  const wide = fs.readFileSync(lavfi('untagged.jpg', 'testsrc2=size=800x600', '-frames:v', '1'));
  // An EXIF block with one entry: Orientation 6, a quarter turn.
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0])]);
  const head = Buffer.from([0xff, 0xe1, 0, exif.length + 2]);
  const src = path.join(dir, 'turned.jpg');
  fs.writeFileSync(src, Buffer.concat([wide.subarray(0, 2), head, exif, wide.subarray(2)]));
  const info = await engine.probe(FFPROBE, src);
  assert.deepEqual([info.width, info.height], [600, 800]);
  const r = await engine.fitImage({ ffmpeg: FFMPEG, file: src, info, targetBytes: 15 * 1000 });
  const [w, h] = streamSize(r.path).split(',').map(Number);
  assert.ok(h > w, `the result is ${w}x${h}, not portrait`);
});

test('a picture that has to be shrunk still uses most of the limit', { timeout: 300000 }, async () => {
  const src = lavfi('noisy.png', 'testsrc2=size=2016x1512', '-vf', 'noise=alls=20:allf=u', '-frames:v', '1');
  const info = await engine.probe(FFPROBE, src);
  const target = 75 * 1000;
  const r = await engine.fitImage({ ffmpeg: FFMPEG, file: src, info, targetBytes: target });
  assert.ok(r.bytes <= target, `landed at ${r.bytes}`);
  assert.ok(r.bytes >= target * 0.8, `used ${r.bytes} of ${target} at ${r.plan.width}x${r.plan.height}`);
  assert.equal(streamSize(r.path), `${r.plan.width},${r.plan.height}`);
});

test('a still GIF over the limit is fitted to a JPEG', { timeout: 120000 }, async () => {
  const src = lavfi('still.gif', 'testsrc2=size=800x600', '-vf', 'noise=alls=30:allf=u', '-frames:v', '1');
  const info = await engine.probe(FFPROBE, src);
  const r = await engine.fitImage({ ffmpeg: FFMPEG, file: src, info, targetBytes: 100 * 1000 });
  assert.ok(r.bytes <= 100 * 1000, `landed at ${r.bytes}`);
});

test('a file that stops part way is refused, not read as whole', async () => {
  const whole = fs.readFileSync(lavfi('uncut.png', 'testsrc2=size=640x480', '-frames:v', '1'));
  const src = path.join(dir, 'half.png');
  fs.writeFileSync(src, whole.subarray(0, whole.length >> 1));
  await assert.rejects(engine.probe(FFPROBE, src), { code: 'cut-off' });
});

test('a result whose notes cannot be read still stands, without the note', async () => {
  const notes = await engine.resultNotes(FFPROBE, { kind: 'video' }, { path: path.join(dir, 'gone.mp4') });
  assert.ok(Array.isArray(notes) && !notes.some((n) => /Kept from/.test(n)), JSON.stringify(notes));
});
