'use strict';

/*
 * The arithmetic that decides how to make a file fit.
 *
 * Pure functions. No ffmpeg, no filesystem, no Electron. Whether your video
 * comes in under the line is the one thing this app has to get right, so the
 * maths behind it is testable directly rather than trusted by eye.
 *
 * Everything here works in kbps and bytes. The caller turns the result into
 * ffmpeg arguments.
 */

// A name Windows keeps for a device is refused for -o (the kit's rule), on every
// platform, since a script written on a Mac may well be run on Windows.
const { isDeviceName } = require('./kit/options.cjs');

// Decimal megabytes, not mebibytes. Services are vague about which they mean,
// and being wrong in this direction leaves us slightly under the limit rather
// than slightly over it, which is the only direction that matters.
const MB = 1000 * 1000;

/*
 * Where people actually get stuck, with the real numbers.
 *
 * Checked August 2026. They move, so they live in one list rather than
 * scattered through the app, and the custom box is always there for when a
 * platform changes its mind.
 */

// Email attachments are base64 encoded in transit, which inflates them by
// about 37 percent. A provider advertising 25MB will bounce a 25MB file, so
// the ones marked `encoded` aim at the size the file has to be before that
// happens rather than the number on the tin.
const BASE64 = 1.37;

/*
 * The sentences this file and the engine say to a person go through
 * planWords.t and planWords.tn, so the window can have them in its language.
 * Until someone hands over other words they are the English, filled in
 * exactly as a template string would be, which is what the command line
 * prints: it stays English on purpose (its output is read by scripts and
 * assistants), so it never calls useWords and its output does not change by a
 * byte. The main side calls plan.useWords(words) with its kit language, so
 * what it sends the window is translated.
 */
const englishFill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
const english = {
  t: (source, vars) => englishFill(source, vars),   // strings: passes on
  tn: (n, one, other, vars = {}) => englishFill(n === 1 ? one : other, Object.assign({ n: String(n) }, vars)),
};
let planWords = english;

/** Hand over the words to say things in: { t, tn }, as kit/lang.cjs gives them. */
function useWords(w) {
  planWords = w && typeof w.t === 'function' && typeof w.tn === 'function' ? { t: w.t, tn: w.tn } : english;
  return planWords;
}

/** The words in use now, for the engine, which says things through the same hook. */
function words() {
  return planWords;
}

// The list, said in the words given: TARGETS below is it in English, for the
// command line; targets() is it in the words handed over, for the window.
// Brand names (Gmail, Signal, Discord Nitro) are not sentences, so they stay.
function targetList(w) {
  return [
    { id: 'discord', group: 'Discord', label: w.t('Discord, free account'), mb: 10,
      note: w.t('The usual one. A boosted server raises it for everyone in that server.') },
    { id: 'discord-basic', group: 'Discord', label: 'Discord Nitro Basic', mb: 50 },
    { id: 'discord-boost3', group: 'Discord', label: w.t('Discord, level 3 boosted server'), mb: 100,
      note: w.t('Server boosts count even if you have no Nitro yourself.') },
    { id: 'discord-nitro', group: 'Discord', label: 'Discord Nitro', mb: 500 },

    { id: 'gmail', group: w.t('Email'), label: 'Gmail', limitMb: 25, encoded: true },
    { id: 'outlook', group: w.t('Email'), label: w.t('Outlook and Microsoft 365'), limitMb: 20, encoded: true },

    { id: 'whatsapp', group: w.t('Messaging'), label: w.t('WhatsApp video'), mb: 16,
      note: w.t('Sending it as a document instead allows up to 2GB.') },
    { id: 'signal', group: w.t('Messaging'), label: 'Signal', mb: 100 },
    { id: 'imessage', group: w.t('Messaging'), label: 'iMessage', mb: 100 },
    { id: 'slack', group: w.t('Messaging'), label: 'Slack', mb: 1000 },
    { id: 'telegram', group: w.t('Messaging'), label: 'Telegram', mb: 2000 },
  ].map((t) => ({
    ...t,
    bytes: t.encoded ? Math.floor((t.limitMb * MB) / BASE64) : t.mb * MB,
    note: t.note || (t.encoded
      ? w.t('{limit}MB limit, but base64 encoding adds about 37% in transit, so the file has to be smaller than that.', { limit: t.limitMb })
      : ''),
  }));
}

const TARGETS = targetList(english);

/** The targets in the words handed over (the window's language). */
function targets() {
  return targetList(planWords);
}

// mp4 spends a couple of percent on headers, indexes and muxing that the
// bitrate maths cannot see, and x264 does not hit a requested bitrate exactly.
// Aim under the line rather than at it.
const HEADROOM = 0.95;

/*
 * How much of the budget goes to sound.
 *
 * Speech stays intelligible far below the point where video falls apart, so
 * audio gives way first. The last two rungs are mono, because at that budget
 * one clean channel beats two muddy ones.
 */
const AUDIO_LADDER = [
  { from: 700, kbps: 128, channels: 2 },
  { from: 400, kbps: 96, channels: 2 },
  { from: 200, kbps: 64, channels: 2 },
  { from: 110, kbps: 48, channels: 1 },
  { from: 0, kbps: 32, channels: 1 },
];

// Ladder rungs are the short edge, so a portrait clip steps down the same way
// a landscape one does.
const SHORT_EDGES = [2160, 1440, 1080, 720, 540, 432, 360, 270];

// Bits per pixel per frame.
//
// 0.08 is the low end of what YouTube recommends for an upload at a given
// resolution, and it is the bar a rung has to clear to be chosen. It was 0.09
// at first, which pushed a 30 second 1080p clip into a 10MB target down to
// 540p when 720p had 2400kbps available: comfortably inside YouTube's own
// 2500-4000 range for 720p30. Below 0.05 h264 smears on anything that moves,
// so that is the point where a smaller frame genuinely does look better.
const GOOD_BPP = 0.08;
const MIN_BPP = 0.05;

// Under this there is no point pretending. The caller warns the user.
const FLOOR_KBPS = 60;

function even(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}

/** Scale to a short edge, never upwards, always to even dimensions. */
function scaleToShortEdge(srcW, srcH, edge) {
  const src = Math.min(srcW, srcH);
  if (!src || edge >= src) return { width: even(srcW), height: even(srcH) };
  const k = edge / src;
  return { width: even(srcW * k), height: even(srcH * k) };
}

function audioFor(totalKbps, hasAudio, channels) {
  if (!hasAudio) return { kbps: 0, channels: 0 };
  const rung = AUDIO_LADDER.find((r) => totalKbps >= r.from) || AUDIO_LADDER[AUDIO_LADDER.length - 1];
  // Never let sound eat more than a quarter of the budget. Below 16kbps AAC
  // is not worth encoding, so a budget that tight is hopeless anyway and
  // planVideo flags it as such rather than this quietly papering over it.
  const cap = Math.floor(totalKbps * 0.25);
  // Never more channels than the source has. Asking ffmpeg to make mono into
  // stereo puts it 3dB down in each, so the fitted file played quieter.
  return { kbps: Math.max(16, Math.min(rung.kbps, cap)), channels: Math.min(rung.channels, channels) };
}

function bppFor(videoKbps, width, height, fps) {
  return (videoKbps * 1000) / (width * height * fps);
}

/**
 * Pick the largest frame that still gets enough bits, dropping frame rate
 * before resolution gets silly.
 */
function pickFrame(videoKbps, srcW, srcH, srcFps) {
  const rates = srcFps > 32 ? [srcFps, 30] : [srcFps];
  const shortEdge = Math.min(srcW, srcH);
  // Leaving the source alone is always the first option. Without this a clip
  // whose height falls between two rungs gets shrunk for no reason at all.
  const rungs = [shortEdge, ...SHORT_EDGES.filter((e) => e < shortEdge)];

  for (const bar of [GOOD_BPP, MIN_BPP]) {
    const largest = (fps) => {
      for (const edge of rungs) {
        const { width, height } = scaleToShortEdge(srcW, srcH, edge);
        if (bppFor(videoKbps, width, height, fps) >= bar) {
          return { width, height, fps, rough: bar === MIN_BPP };
        }
      }
      return null;
    };
    const atLast = largest(rates[rates.length - 1]);
    if (!atLast) continue;
    // A fast source keeps its rate only while that costs about one size step:
    // its picture at least two thirds of what 30 fps would allow.
    const own = largest(rates[0]);
    return own && Math.min(own.width, own.height) * 3 >= Math.min(atLast.width, atLast.height) * 2 ? own : atLast;
  }

  // Nothing clears even the low bar. Take the smallest rung and be honest
  // about it rather than shipping a plan that pretends otherwise.
  const edge = rungs[rungs.length - 1];
  const { width, height } = scaleToShortEdge(srcW, srcH, edge);
  return { width, height, fps: Math.min(srcFps, 30), rough: true };
}

/**
 * Work out one encode.
 *
 * `correction` carries what the previous attempt actually produced, so a
 * second pass can aim lower without starting the reasoning again.
 */
function planVideo({ durationSec, targetBytes, hasAudio = true, width, height, fps = 30, channels = 2, correction = 1 }) {
  if (!(durationSec > 0)) throw new Error(planWords.t('Cannot plan an encode without a duration'));
  if (!(targetBytes > 0)) throw new Error(planWords.t('Cannot plan an encode without a target size'));

  const budgetBytes = targetBytes * HEADROOM * correction;
  const totalKbps = (budgetBytes * 8) / durationSec / 1000;

  const audio = audioFor(totalKbps, hasAudio, channels);
  const videoKbps = Math.floor(totalKbps - audio.kbps);

  // Too long for the target at any quality worth producing.
  if (videoKbps < FLOOR_KBPS) {
    const frame = pickFrame(Math.max(videoKbps, 1), width, height, fps);
    return {
      videoKbps: Math.max(videoKbps, 20),
      audioKbps: audio.kbps,
      audioChannels: audio.channels,
      ...frame,
      rough: true,
      hopeless: true,
    };
  }

  const frame = pickFrame(videoKbps, width, height, fps);
  return {
    videoKbps,
    audioKbps: audio.kbps,
    audioChannels: audio.channels,
    ...frame,
    hopeless: false,
  };
}

/*
 * Sound on its own: a song, a voice memo, a recording. The same budget as a
 * video's, all of it spent on one AAC track.
 *
 * The container (the m4a's headers and index) weighs a few KB that the
 * bitrate maths cannot see, so it is taken off the budget first. Never above
 * the source's own bitrate (more would only make a bigger file of the same
 * sound) and never above 192kbps, past which nobody hears the difference.
 * Stereo from 64kbps; under that one clean channel beats two muddy ones, but
 * only a source that has two to begin with is made mono.
 */
const AUDIO_CONTAINER_BYTES = 4000;
const AUDIO_MAX_KBPS = 192;
const AUDIO_STEREO_FROM = 64;
// Under this AAC is not worth encoding, the same floor audioFor uses.
const AUDIO_FLOOR_KBPS = 16;

function planAudio({ durationSec, targetBytes, channels = 2, sourceKbps = 0, correction = 1 }) {
  if (!(durationSec > 0)) throw new Error(planWords.t('Cannot plan an encode without a duration'));
  if (!(targetBytes > 0)) throw new Error(planWords.t('Cannot plan an encode without a target size'));

  const budgetBytes = Math.max(0, targetBytes * HEADROOM * correction - AUDIO_CONTAINER_BYTES);
  const budgetKbps = Math.floor((budgetBytes * 8) / durationSec / 1000);

  // Too long for the target at any quality worth producing: the same answer
  // planVideo gives at its floor, so the window and the command line say the
  // same thing about it.
  if (budgetKbps < AUDIO_FLOOR_KBPS) {
    return { sound: true, kbps: AUDIO_FLOOR_KBPS, channels: 1, rough: true, hopeless: true };
  }

  const cap = sourceKbps > 0 ? Math.min(AUDIO_MAX_KBPS, Math.floor(sourceKbps)) : AUDIO_MAX_KBPS;
  const kbps = Math.max(AUDIO_FLOOR_KBPS, Math.min(budgetKbps, cap));
  return {
    sound: true,
    kbps,
    channels: channels >= 2 && kbps >= AUDIO_STEREO_FROM ? 2 : 1,
    hopeless: false,
  };
}

/**
 * After an encode lands, how much to scale the next attempt by.
 *
 * x264 overshoots on hard content and undershoots on easy content, so rather
 * than guessing better we measure and correct. The extra 2 percent stops a
 * near miss from needing a third go.
 */
function correctionFor(actualBytes, targetBytes, previous = 1) {
  if (!(actualBytes > 0)) return previous;
  const next = previous * (targetBytes / actualBytes) * 0.98;
  // Never chase below a tenth of the original guess: something else is wrong.
  return Math.max(0.1, Math.min(next, previous));
}

/** A share of the size, in even numbers. */
function scaleBy(width, height, share) {
  return { width: even(width * share), height: even(height * share) };
}

/** A still image, where quality is a dial rather than a bitrate. */
function planImage({ targetBytes, width, height, attempt = 0 }) {
  // JPEG quality in ffmpeg's -q:v scale, where 2 is best and 31 is worst.
  const quality = [3, 6, 10, 16, 24][Math.min(attempt, 4)];
  const shrink = [1, 1, 0.8, 0.6, 0.45][Math.min(attempt, 4)];
  return {
    quality,
    width: even(width * shrink),
    height: even(height * shrink),
    lastResort: attempt >= 4,
    targetBytes,
  };
}

// The sentence for a video too long for its target, the same words in the
// window and on the command line. Empty when the picture will be fine.
function lengthNote(p, size) {
  if (!p) return '';
  if (p.sound) {
    if (!p.hopeless) return '';
    return size
      ? planWords.t('This is too long for {size}: the sound will be thin and muffled, and it may still come out over. A bigger target or a shorter recording would sound far better.', { size })
      : planWords.t('This is too long for that size: the sound will be thin and muffled, and it may still come out over. A bigger target or a shorter recording would sound far better.');
  }
  // Whole sentences, with and without the size, so each reads right in any language.
  if (p.hopeless) {
    return size
      ? planWords.t('This is too long for {size}: expect a small, blurry picture, and it may still come out over. A bigger target or a shorter clip would look far better.', { size })
      : planWords.t('This is too long for that size: expect a small, blurry picture, and it may still come out over. A bigger target or a shorter clip would look far better.');
  }
  if (p.rough) {
    return size
      ? planWords.t('This is long for {size}, so the picture will be softer than the original.', { size })
      : planWords.t('This is long for that size, so the picture will be softer than the original.');
  }
  return '';
}

// The length note a run starts with, from its first plan: what the command line
// says before encoding and the window on its done card and rows.
function noteBefore(info, targetBytes, size) {
  if (info.kind !== 'video' && info.kind !== 'audio') return '';
  return lengthNote((info.kind === 'audio' ? planAudio : planVideo)({ ...info, targetBytes }), size);
}

/*
 * Said when sound made mono could not be brought back to the original's
 * loudness without clipping (the engine's quieterDb).
 */
function soundNote(quieterDb) {
  if (!(quieterDb > 0)) return '';
  return planWords.t('The sound is {db} dB quieter than the original: it was made mono to fit, and any louder would distort.', { db: quieterDb });
}

// What else the sound lost on the way to fitting (the engine's lost), each said
// only when it happened. soundNote and lengthNote may already have said it.
function lossNotes({ lost = {}, quieterDb, plan: p } = {}) {
  const notes = [];
  if (lost.cover) notes.push(planWords.t('The cover picture was left out.'));
  if (lost.to < lost.from && !(quieterDb > 0)) notes.push(planWords.t('The sound went from {from} channels to {to}.', { from: lost.from, to: lost.to }));
  if (lost.muffled && !(p && p.sound && p.hopeless)) notes.push(planWords.t('The sound is muffled: much of the treble was lost.'));
  return notes;
}

// The private details a result still carries (the engine's keptDetails), named.
function keptNote(kept = []) {
  if (!kept.length) return '';
  const names = { location: planWords.t('location'), title: planWords.t('title'), comment: planWords.t('comment') };
  return planWords.t('Kept from the original: {names}.', { names: kept.map((n) => names[n]).join(', ') });
}

module.exports = {
  keptNote,
  lossNotes,
  soundNote,
  MB,
  lengthNote,
  noteBefore,
  BASE64,
  TARGETS,
  targets,
  useWords,
  words,
  HEADROOM,
  planVideo,
  planImage,
  scaleBy,
  planAudio,
  correctionFor,
  scaleToShortEdge,
  audioFor,
  bppFor,
  isDeviceName,
};
