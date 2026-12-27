'use strict';

/*
 * Driving ffmpeg.
 *
 * Knows nothing about Electron, so the whole compression path can be run and
 * tested from a plain node script. main.cjs supplies the binary paths and
 * turns the callbacks into IPC.
 *
 * The original file is only ever read. Everything is written to a new path.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plan = require('./plan.js');
const { picture, graph } = require('./kit/picture.cjs');
const { cutOff } = require('./kit/cut-off.cjs');

// What this file says to a person goes through plan's words (plan.useWords):
// English for the command line, the window's language once main hands its
// words over. ffmpeg's own lines are passed on as ffmpeg wrote them.
const say = () => plan.words();

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

// The first go is the plan; the rest correct for what x264 actually produced,
// which varies with how hard the footage is to compress.
const MAX_ATTEMPTS = 3;

/** A handle the caller can cancel through. */
function control() {
  return { child: null, cancelled: false, cancel() {
    this.cancelled = true;
    if (this.child) this.child.kill();
  } };
}

// What is running, and how to remove each file that is not finished yet, for
// a command line that is told to stop. After stopAll() nothing here settles,
// so the caller goes no further while it says what was saved and exits.
const running = new Set();
const unfinished = new Set();
let stopped = false;

function start(bin, args) {
  const child = spawn(bin, args, { windowsHide: true });
  running.add(child);
  child.on('close', () => running.delete(child));
  return child;
}

function stopAll() {
  stopped = true;
  for (const child of running) child.kill('SIGKILL');
  // Windows holds a file a moment after its program is ended, so a few goes.
  for (let i = 0; i < 40 && [...unfinished].filter((remove) => !remove()).length; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

const isGone = (err) => err.code === 'ENOENT';

function run(bin, args, { onProgress, durationSec, ctl } = {}) {
  return new Promise((resolve, reject) => {
    // Cancel pressed before this started (while the file was being read, say):
    // nothing is spawned, or the press would be lost and the encode would run on.
    if (ctl && ctl.cancelled) return reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
    if (stopped) return;
    const child = start(bin, args);
    if (ctl) ctl.child = child;
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      if (!onProgress || !durationSec) return;
      // -progress emits key=value lines, which beats scraping the banner.
      for (const line of String(chunk).split('\n')) {
        const m = /^out_time_us=(\d+)/.exec(line.trim());
        if (m) onProgress(Math.max(0, Math.min(1, Number(m[1]) / 1e6 / durationSec)));
      }
    });

    // Keep the tail only. A failing ffmpeg says why in the last few lines and
    // a working one can produce megabytes we would otherwise hold in memory.
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });

    child.on('error', reject);
    child.on('close', (code) => {
      if (stopped) return;
      if (ctl) ctl.child = null;
      if (ctl && ctl.cancelled) return reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
      if (code !== 0) {
        const why = stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n');
        return reject(new Error(why || say().t('ffmpeg exited with {code}', { code })));
      }
      resolve(stderr);
    });
  });
}

function ffprobeOut(ffprobe, args) {
  return new Promise((resolve, reject) => {
    if (stopped) return;
    const child = start(ffprobe, args);
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    // ffprobe's own lines carry a demuxer tag and a memory address
    // ("[mov,mp4,... @ 0x1234] moov atom not found"), which changes every run
    // and means nothing to a person or a script; the line after it says why.
    const reason = () => err.split('\n').map((l) => l.trim())
      .filter((l) => l && !/^\[[^\]]* @ 0x[0-9a-f]+\]/i.test(l)).pop();
    child.on('close', (code) => {
      if (stopped) return;
      if (code === 0) resolve(out);
      else reject(new Error(reason() || say().t('Could not read that file')));
    });
  });
}

// "00:01:02.500000000", as Matroska writes its DURATION tag.
function clockSeconds(value) {
  const m = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(String(value || '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

// The last packet's timestamp. Only reached for files whose header carries no
// duration at all (a webm recorded live by a browser), so the cost of reading
// every packet header is paid only when there is no other way to know.
async function scanDuration(ffprobe, file, stream = 'v:0') {
  try {
    const packets = await ffprobeOut(ffprobe, ['-v', 'error', '-select_streams', stream,
      '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
    let last = 0;
    for (const line of packets.split('\n')) {
      const t = Number(line.split(',')[0]);
      if (Number.isFinite(t) && t > last) last = t;
    }
    return last;
  } catch {
    return 0;
  }
}

// The animation flag in a WebP's extended header (VP8X): RIFF, size, WEBP,
// then the VP8X chunk, whose flags byte carries 0x02 for animation.
function isAnimatedWebp(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(21);
    try { fs.readSync(fd, head, 0, 21, 0); } finally { fs.closeSync(fd); }
    return head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP' &&
      head.toString('latin1', 12, 16) === 'VP8X' && (head[20] & 0x02) !== 0;
  } catch {
    return false;
  }
}

// Why a file could not be read, as plainly as can be told: the same sentence
// for the window and the command line, and a code for the window's short one.
function unread(err, file, name) {
  const reason = String(err.message || err);
  const why = (code, message) => ({ code, message });
  if (err.code === 'cut-off') return why('cut-off', say().t('{name} is damaged or incomplete: the file stops part way.', { name }));
  if (/no such file/i.test(reason)) return why('missing', say().t('Could not find {name}. It may have been moved or deleted.', { name }));
  if (/permission denied|operation not permitted/i.test(reason)) return why('denied', say().t('Just Fits is not allowed to open {name}.', { name }));
  try { if (!fs.statSync(file).size) return why('empty', say().t('{name} is empty.', { name })); } catch { /* said below */ }
  return why('unreadable', say().t('{name} is not a video, picture or sound file that Just Fits can read.', { name }));
}

async function probe(ffprobe, given) {
  // A whole path, so ffmpeg never reads "12:30.jpg" as a protocol or "-clip.mp4" as an option.
  const file = path.resolve(given);
  // ffmpeg reads only the first frame of an animated WebP, so it would come
  // out as one still JPEG while saying it worked. Refused instead, from the
  // file's own header, whatever this ffprobe makes of it.
  if (isAnimatedWebp(file)) {
    throw Object.assign(new Error(say().t('{name} is an animated WebP, which Just Fits cannot shrink without losing the animation. Convert it to a video first.', { name: path.basename(file) })), { code: 'animated-webp' });
  }
  // Stops part way: never fitted, copied or called fine.
  if (cutOff(file)) {
    throw Object.assign(new Error(say().t('{name} is not a video, picture or sound file that Just Fits can read.', { name: path.basename(file) })), { code: 'cut-off' });
  }
  // Stream groups (how a phone's HEIC says its tiles make one picture) came in
  // ffprobe 7.0, and an older one refuses the option outright. The command line
  // uses whatever ffprobe is on the PATH, and Debian 12 and Ubuntu 24.04 ship
  // older ones, so it asks again without it rather than calling every file
  // unreadable. A tiled HEIC then reads as its first tile, as before 1.3.0.
  const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams'];
  let json;
  try {
    json = await ffprobeOut(ffprobe, [...args, '-show_stream_groups', file]);
  } catch {
    // Its message is only "Option not found" on the last line, so any failure
    // is asked again; a file that is really unreadable fails the second time too.
    json = await ffprobeOut(ffprobe, [...args, file]);
  }

  const info = JSON.parse(json);
  const streams = info.streams || [];
  // Cover art in an mp3 or m4a is a video stream too, but it is not the
  // picture anyone means to send, so it never counts as one.
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audio = streams.find((s) => s.codec_type === 'audio');
  // Sound and nothing to look at (an attached cover picture does not count):
  // a song, a voice memo. It has no picture, and is not refused for that.
  if (!video && audio) {
    let durationSec = Number(info.format && info.format.duration) || Number(audio.duration) ||
      clockSeconds(audio.tags && (audio.tags.DURATION || audio.tags.duration)) || 0;
    if (!durationSec) durationSec = await scanDuration(ffprobe, file, 'a:0');
    if (!(durationSec > 0)) throw new Error(say().t('Could not read that file'));
    const bitRate = Number(audio.bit_rate) || Number(info.format && info.format.bit_rate) || 0;
    return {
      kind: 'audio',
      // A cover picture, which the .m4a leaves out.
      cover: streams.some((s) => s.disposition && s.disposition.attached_pic),
      durationSec,
      hasAudio: true,
      channels: Number(audio.channels) || 2,
      sourceKbps: Math.round(bitRate / 1000),
      bytes: fs.statSync(file).size,
    };
  }
  if (!video) throw new Error(say().t('There is no picture in that file'));
  // A damaged picture can still be named a stream, with no size: a few stray
  // bytes called .jpg would otherwise be "already small enough".
  if (!(video.width > 0 && video.height > 0)) throw new Error(say().t('There is no picture in that file'));

  const imageFormat = /^(image2|png_pipe|jpeg_pipe|webp_pipe)/.test((info.format && info.format.format_name) || '');
  let durationSec = Number(info.format && info.format.duration) ||
    Number(video.duration) ||
    clockSeconds(video.tags && (video.tags.DURATION || video.tags.duration)) || 0;
  // No duration in the header does not make a video a still: a live-recorded
  // webm has none, and treating it as an image turned it into one JPEG frame.
  if (!durationSec && !imageFormat && video.nb_frames !== '1') {
    durationSec = await scanDuration(ffprobe, file);
  }
  // A still is a video stream with no duration and a single frame.
  const still = !durationSec || video.nb_frames === '1' || imageFormat;

  // The size as it is shown: a phone's tiles joined, and turned the way its tags say.
  const shown = picture(file, info);

  const [num, den] = String(video.r_frame_rate || '30/1').split('/').map(Number);
  const fps = den ? num / den : 30;

  return {
    kind: still ? 'image' : 'video',
    durationSec,
    width: shown.width,
    height: shown.height,
    fps: Number.isFinite(fps) && fps > 0 ? fps : 30,
    hasAudio: Boolean(audio),
    // The most channels any track has, the one ffmpeg picks for the output.
    ...(audio ? { channels: Math.max(...streams.filter((s) => s.codec_type === 'audio').map((s) => Number(s.channels) || 2)) } : {}),
    bytes: fs.statSync(file).size,
    ...(still ? { shown } : {}),
  };
}

/*
 * Stereo made mono to fit changes how loud it is: two channels that differ
 * come out about 3 dB down. So the mono sound is brought back to the
 * original's integrated loudness with a plain gain, never so far that its
 * true peak passes -1 dBTP. ffmpeg mixes in floating point, so a sum over
 * full scale is still whole when the gain reaches it.
 */
const DOWNMIX = 'aformat=sample_fmts=fltp,aformat=channel_layouts=mono';
const PEAK_CEILING = -1;
const GAIN_TRIES = 4;
// More, only while no try has stayed under the ceiling.
const GAIN_TRIES_UNSAFE = 12;
// A shortfall smaller than this is not worth a note.
const QUIETER_WORTH_SAYING = 0.5;

// The integrated loudness (LUFS) and true peak (dBTP) of a file's sound.
async function loudness(ffmpeg, file, map, ctl) {
  const said = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, ...map, '-vn', '-sn', '-dn',
    '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-'], { ctl });
  const last = (re) => {
    const found = [...said.matchAll(re)].pop();
    if (!found) return NaN;
    return found[1] === '-inf' ? -Infinity : Number(found[1]);
  };
  return { lufs: last(/\bI:\s+(-?inf|-?[\d.]+) LUFS/g), peak: last(/\bPeak:\s+(-?inf|-?[\d.]+) dBFS/g) };
}

/*
 * The audio filter for a downmix at this bitrate, and how many dB short of the
 * original it stays (0 when it got there). The sound alone is encoded as it
 * will be and measured, since AAC moves the peaks a little.
 */
async function monoSound({ ffmpeg, file, map, kbps, original, ctl }) {
  // Silence, or too short to have a loudness: nothing to bring it back to.
  if (!(original.lufs > -70)) return { filter: DOWNMIX, quieterDb: 0 };
  const trial = path.join(os.tmpdir(), `justfits-sound-${process.pid}-${Date.now()}.m4a`);
  const withGain = (gain) => `${DOWNMIX},volume=${gain.toFixed(2)}dB`;
  let gain = 0;
  let best = null;
  let last = null;
  const removeTrial = () => { try { fs.unlinkSync(trial); } catch (err) { return isGone(err); } return true; };
  unfinished.add(removeTrial);
  try {
    for (let i = 0; i < GAIN_TRIES || (!best && i < GAIN_TRIES_UNSAFE); i++) {
      await run(ffmpeg, ['-hide_banner', '-nostats', '-y', '-i', file, ...map, '-vn', '-sn', '-dn',
        '-af', withGain(gain), '-c:a', 'aac', '-b:a', `${kbps}k`, '-ac', '1', trial], { ctl });
      const m = await loudness(ffmpeg, trial, [], ctl);
      const safe = m.peak <= PEAK_CEILING;
      last = { gain, lufs: m.lufs };
      if (safe && (!best || Math.abs(original.lufs - m.lufs) < Math.abs(original.lufs - best.lufs))) best = { gain, lufs: m.lufs };
      // Aim a hair under the ceiling, so the next try does not land just over.
      const next = Math.min(gain + original.lufs - m.lufs, gain + PEAK_CEILING - 0.1 - m.peak);
      if (!Number.isFinite(next) || (safe && Math.abs(next - gain) < 0.2)) break;
      gain = next;
    }
  } finally {
    removeTrial();
    unfinished.delete(removeTrial);
  }
  // If no try stayed under the ceiling, the last and lowest one.
  const chosen = best || last;
  const short = original.lufs - chosen.lufs;
  return { filter: withGain(chosen.gain), quieterDb: short >= QUIETER_WORTH_SAYING ? Math.round(short * 10) / 10 : 0 };
}

// monoSound for each bitrate a run tries, measuring the original once.
function downmixer({ ffmpeg, file, map = [], ctl }) {
  let original = null;
  const done = new Map();
  return async (kbps) => {
    if (!original) original = await loudness(ffmpeg, file, map, ctl);
    if (!done.has(kbps)) done.set(kbps, await monoSound({ ffmpeg, file, map, kbps, original, ctl }));
    return done.get(kbps);
  };
}

/*
 * AAC cuts the treble at low bitrates. Measured above 7kHz, so it is only said
 * of a sound that had something up there and lost most of it.
 */
const TREBLE_SAFE_KBPS = 32;   // for each channel
async function treble(ffmpeg, file, map, ctl) {
  const said = await run(ffmpeg, ['-hide_banner', '-nostats', '-i', file, ...map, '-vn', '-sn', '-dn',
    '-af', 'highpass=f=7000,highpass=f=7000,volumedetect', '-f', 'null', '-'], { ctl });
  const found = /mean_volume: (-?[\d.]+) dB/.exec(said);
  return found ? Number(found[1]) : -Infinity;
}

// What the sound lost besides loudness: its cover, channels, treble.
async function lostSound({ ffmpeg, file, info, out, map = [], kbps, channels, ctl }) {
  let muffled = false;
  if (kbps && kbps / channels <= TREBLE_SAFE_KBPS) {
    try {
      const had = await treble(ffmpeg, file, map, ctl);
      muffled = had > -50 && await treble(ffmpeg, out, [], ctl) < had - 6;
    } catch (err) {
      if (err.cancelled) throw err;   // else the result stands, unmeasured
    }
  }
  return { cover: Boolean(info.cover), from: kbps ? info.channels : 0, to: channels, muffled };
}

// The private details a result still carries. When they cannot be read the
// result still stands, so the note is left out and nothing stops.
async function keptDetails(ffprobe, file) {
  let tags;
  try {
    const json = await ffprobeOut(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_entries', 'format_tags', file]);
    tags = Object.keys((JSON.parse(json).format || {}).tags || {}).map((k) => k.toLowerCase());
  } catch (err) {
    if (err.cancelled) throw err;
    return [];
  }
  return ['location', 'title', 'comment'].filter((n) => tags.some((k) => k === n || k.startsWith(`${n}-`)));
}

// What a finished video or sound file lost, and what it still says about where
// and what it was, as sentences: the same for the command line and the window.
async function resultNotes(ffprobe, info, result) {
  if (info.kind === 'image') return [];
  const kept = await keptDetails(ffprobe, result.path);
  return [plan.soundNote(result.quieterDb), ...plan.lossNotes(result), plan.keptNote(kept)].filter(Boolean);
}

/*
 * A result, or a copy, takes its source's dates. Set to the created date first
 * and then to the modified one: on a Mac that moves the created date back too.
 * A disk that will not take them leaves the result as it is.
 */
function keepDates(source, out) {
  try {
    const st = fs.statSync(source);
    if (st.birthtimeMs > 0) fs.utimesSync(out, st.atime, st.birthtime);
    fs.utimesSync(out, st.atime, st.mtime);
  } catch {}
}

/*
 * Beside the original, never over it. The source is the one file here that
 * cannot be recreated, so it is never a candidate for the output path. The
 * suffix is always -fits today; it stays a parameter for a caller that needs
 * another.
 */
function outputPath(source, ext, exists = fs.existsSync, suffix = '-fits') {
  const dir = path.dirname(source);
  const base = path.basename(source, path.extname(source));
  let candidate = path.join(dir, `${base}${suffix}${ext}`);
  for (let n = 2; exists(candidate) && n < 1000; n++) {
    candidate = path.join(dir, `${base}${suffix} ${n}${ext}`);
  }
  return candidate;
}

/*
 * ffmpeg's complaints name the files it was handed: the pass log in the temp
 * folder, and for a pipe the temp file it was buffered into. Neither means
 * anything to a person, so the log becomes "its working file" and the input
 * goes back to the name the person knows (called, or the file's own).
 */
function plainError(err, replacements) {
  if (!err || typeof err.message !== 'string') return err;
  let message = err.message;
  for (const [from, to] of replacements) {
    if (!from) continue;
    // A name that ends where the log's suffix ("-0.log.mbtree") ends, whole.
    const re = new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (to === 'its working file' ? '[\\w.-]*' : ''), 'g');
    message = message.replace(re, to);
  }
  if (message !== err.message) err.message = message;
  return err;
}

async function fitVideo({ ffmpeg, file, info, targetBytes, outDir, suffix, called, onProgress = () => {}, ctl = control() }) {
  const out = outputPath(outDir ? path.join(outDir, path.basename(file)) : file, '.mp4', fs.existsSync, suffix);
  const logFile = path.join(os.tmpdir(), `justfits-${process.pid}-${Date.now()}`);
  let correction = 1;
  let result = null;
  let lastPlan = null;
  const downmix = downmixer({ ffmpeg, file, ctl });
  // x264 writes each pass log as .temp and renames it when the pass ends, so
  // an encode stopped mid-pass (Cancel, which on Windows ends ffmpeg outright)
  // leaves the .temp forms.
  const removeLogs = () => ['-0.log', '-0.log.mbtree', '.log', '.log.mbtree', '-0.log.temp', '-0.log.mbtree.temp', '.log.temp', '.log.mbtree.temp']
    .filter((suffix) => { try { fs.unlinkSync(logFile + suffix); } catch (err) { return !isGone(err); } return false; }).length === 0;
  const removeOut = () => { try { fs.unlinkSync(out); } catch (err) { return isGone(err); } return true; };
  unfinished.add(removeLogs);

  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const p = plan.planVideo({ ...info, targetBytes, correction });
      // At the floors a smaller correction changes nothing, and encoding the
      // same plan again only repeats a slow two-pass for the same result.
      const key = [p.width, p.height, p.fps, p.videoKbps, p.audioKbps, p.audioChannels].join(',');
      if (key === lastPlan) break;
      lastPlan = key;

      const filters = [];
      if (p.width !== info.width || p.height !== info.height) {
        filters.push(`scale=${p.width}:${p.height}:flags=lanczos`);
      }
      if (Math.abs(p.fps - info.fps) > 0.01) filters.push(`fps=${p.fps}`);

      const common = [
        '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
        '-i', file,
        '-c:v', 'libx264', '-b:v', `${p.videoKbps}k`,
        '-preset', 'slow', '-pix_fmt', 'yuv420p',
        ...(filters.length ? ['-vf', filters.join(',')] : []),
        // Scoped to the video stream. Unscoped, -pass also reaches the audio
        // encoder in pass 2, and the Windows ffmpeg build then looks for a
        // two-pass log for the audio, finds none, and fails the encode.
        '-passlogfile:v', logFile,
      ];

      // Two passes, because hitting a size is precisely what two-pass is for.
      // The first sees the whole clip so the second can spend the budget
      // where the picture actually needs it.
      await run(ffmpeg, [...common, '-pass:v', '1', '-an', '-f', 'mp4', NULL_DEVICE], {
        durationSec: info.durationSec, ctl,
        onProgress: (v) => onProgress({ stage: say().t('Looking at the video'), progress: v * 0.35, attempt }),
      });

      const mono = p.audioKbps && p.audioChannels === 1 && info.channels > 1 ? await downmix(p.audioKbps) : null;
      const audioArgs = p.audioKbps
        ? [...(mono ? ['-af', mono.filter] : []), '-c:a', 'aac', '-b:a', `${p.audioKbps}k`, '-ac', String(p.audioChannels)]
        : ['-an'];

      unfinished.add(removeOut);
      await run(ffmpeg, [...common, '-pass:v', '2', ...audioArgs, '-movflags', '+faststart', out], {
        durationSec: info.durationSec, ctl,
        onProgress: (v) => onProgress({ stage: say().t('Compressing'), progress: 0.35 + v * 0.65, attempt }),
      });

      const bytes = fs.statSync(out).size;
      result = { path: out, bytes, plan: p, attempts: attempt + 1, ...(mono && mono.quieterDb ? { quieterDb: mono.quieterDb } : {}) };
      if (bytes <= targetBytes) break;

      // Overshot. Measure by how much and aim lower rather than guess again.
      correction = plan.correctionFor(bytes, targetBytes, correction);
    }
    result.lost = await lostSound({ ffmpeg, file, info, out, kbps: result.plan.audioKbps, channels: result.plan.audioChannels, ctl });
  } catch (err) {
    // A cancelled or failed encode leaves a half-written file under a name
    // that says it fits. Nothing should be left that looks sendable.
    try { fs.unlinkSync(out); } catch {}
    plainError(err, [[logFile, 'its working file'], [file, called || path.basename(file)]]);
    // Fedora's default ffmpeg and other LGPL builds have no x264, and ffmpeg's
    // own wording for that does not say what to do about it.
    if (/Unknown encoder 'libx264'/.test(err.message) && !err.cancelled) {
      throw new Error(`${say().t('This ffmpeg has no H.264 encoder (libx264), which video needs. Install a full ffmpeg build.')}\n${err.message}`);
    }
    throw err;
  } finally {
    removeLogs();
    unfinished.delete(removeLogs);
    unfinished.delete(removeOut);
  }

  keepDates(file, result.path);
  return result.bytes <= targetBytes ? result : { ...result, over: true };
}

/*
 * Sound on its own, to an AAC .m4a. One pass is enough (AAC at a set bitrate
 * lands within a percent or two of the plan), and if it still comes out over
 * there is one more try, aimed lower by what the first one measured. Cover
 * art is left out: the size is the point.
 */
const AUDIO_ATTEMPTS = 2;

async function fitAudio({ ffmpeg, file, info, targetBytes, outDir, suffix, called, onProgress = () => {}, ctl = control() }) {
  const out = outputPath(outDir ? path.join(outDir, path.basename(file)) : file, '.m4a', fs.existsSync, suffix);
  let correction = 1;
  let result = null;
  let lastPlan = null;
  const downmix = downmixer({ ffmpeg, file, map: ['-map', '0:a:0'], ctl });
  const removeOut = () => { try { fs.unlinkSync(out); } catch (err) { return isGone(err); } return true; };

  try {
    for (let attempt = 0; attempt < AUDIO_ATTEMPTS; attempt++) {
      const p = plan.planAudio({ ...info, targetBytes, correction });
      const key = `${p.kbps},${p.channels}`;
      if (key === lastPlan) break;
      lastPlan = key;

      const mono = p.channels === 1 && info.channels > 1 ? await downmix(p.kbps) : null;

      unfinished.add(removeOut);
      await run(ffmpeg, [
        '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
        '-i', file,
        '-map', '0:a:0', '-vn',
        ...(mono ? ['-af', mono.filter] : []),
        '-c:a', 'aac', '-b:a', `${p.kbps}k`, '-ac', String(p.channels),
        '-map_metadata', '0', '-movflags', '+faststart', out,
      ], {
        durationSec: info.durationSec, ctl,
        onProgress: (v) => onProgress({ stage: say().t('Compressing'), progress: v, attempt }),
      });

      const bytes = fs.statSync(out).size;
      result = { path: out, bytes, plan: { ...p, audioKbps: p.kbps, audioChannels: p.channels }, attempts: attempt + 1, durationSec: info.durationSec, ...(mono && mono.quieterDb ? { quieterDb: mono.quieterDb } : {}) };
      if (bytes <= targetBytes) break;
      correction = plan.correctionFor(bytes, targetBytes, correction);
    }
    result.lost = await lostSound({ ffmpeg, file, info, out, map: ['-map', '0:a:0'], kbps: result.plan.audioKbps, channels: result.plan.audioChannels, ctl });
  } catch (err) {
    try { fs.unlinkSync(out); } catch {}
    throw plainError(err, [[file, called || path.basename(file)]]);
  } finally {
    unfinished.delete(removeOut);
  }

  keepDates(file, result.path);
  return result.bytes <= targetBytes ? result : { ...result, over: true };
}

async function fitImage({ ffmpeg, file, info, targetBytes, outDir, suffix, called, onProgress = () => {}, ctl = control() }) {
  const out = outputPath(outDir ? path.join(outDir, path.basename(file)) : file, '.jpg', fs.existsSync, suffix);
  const trial = path.join(os.tmpdir(), `justfits-picture-${process.pid}-${Date.now()}.jpg`);
  const removeOut = () => { try { fs.unlinkSync(out); } catch (err) { return isGone(err); } return true; };
  const removeTrial = () => { try { fs.unlinkSync(trial); } catch (err) { return isGone(err); } return true; };
  const encode = async (p, to) => {
    await run(ffmpeg, [
      '-hide_banner', '-nostats', '-y', ...info.shown.input,
      '-filter_complex', graph(info.shown, 0, `scale=${p.width}:${p.height}:flags=lanczos`, ...(info.shown.filters.length ? ['format=yuvj420p'] : [])),
      // One frame: a still GIF lasts long enough to be read as several.
      '-frames:v', '1', '-q:v', String(p.quality), to,
    ], { ctl });
    return fs.statSync(to).size;
  };
  let result = null;
  unfinished.add(removeOut);
  unfinished.add(removeTrial);

  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const p = plan.planImage({ targetBytes, width: info.width, height: info.height, attempt });
      onProgress({ stage: attempt ? say().t('Trying harder') : say().t('Compressing'), progress: attempt / 5, attempt });

      const bytes = await encode(p, out);
      result = { path: out, bytes, plan: p, attempts: attempt + 1 };
      if (bytes > targetBytes) continue;

      // The size steps are coarse. Shrunk and well under: try a larger size
      // at the same quality, and keep it only if it still fits.
      let scale = p.width / info.width;
      let over = 1;
      for (let more = 0; more < 2 && p.width < info.width && result.bytes < targetBytes * 0.8; more++) {
        const next = Math.min((scale + over) / 2, scale * Math.sqrt((targetBytes * 0.95) / result.bytes));
        const bigger = { ...p, ...plan.scaleBy(info.width, info.height, next) };
        const size = await encode(bigger, trial);
        if (size > targetBytes) { over = next; continue; }
        scale = next;
        if (size <= result.bytes) break;
        fs.copyFileSync(trial, out);
        result = { path: out, bytes: size, plan: bigger, attempts: result.attempts };
      }
      keepDates(file, out);
      return result;
    }
  } catch (err) {
    // Same as video: no half-written file left behind under a "fits" name.
    removeOut();
    throw plainError(err, [[file, called || path.basename(file)]]);
  } finally {
    removeTrial();
    unfinished.delete(removeOut);
    unfinished.delete(removeTrial);
  }

  keepDates(file, out);
  return { ...result, over: true };
}

module.exports = { run, stopAll, unread, keepDates, resultNotes, plainError, control, probe, outputPath, fitVideo, fitAudio, fitImage, isAnimatedWebp, MAX_ATTEMPTS };
