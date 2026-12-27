/* PonderDev kit 1.9.0, built from kit/src. Do not edit: run bin/kit-sync. */
'use strict';
/*
 * kit, main side: does a picture or sound file stop part way?
 *
 *   const { cutOff } = require('./kit/cut-off.cjs');
 *   if (cutOff(file)) // the file says it is longer than it is: never call it fine
 *
 * Read from the file's own structure, nothing decoded. true only when the structure proves it, so false means
 * "no sign of it", not "whole". Judged: JPEG, PNG, WAV, RF64, BW64, AIFF, WebP, AVI, MP4 family (M4A, MOV,
 * HEIC, AVIF), WebM and MKV, FLAC, Ogg, TIFF (its first page). Not judged (they carry no length that can be trusted): MP3, AAC, AMR,
 * WMA, GIF, BigTIFF, camera raw, BMP, TS, FLV; nor a file written as a stream, which says no length.
 */
const fs = require('node:fs');

/* What a program writing to a pipe puts where the length goes. */
const unsaid = (n) => n === 0 || (n >= 0x7ffff000 && n <= 0x80000000) || n >= 0xfffff000;

function jpeg(at, size) {
  const b = at(0, size);
  let p = 2;
  // segment by segment, so the end of a preview kept inside one is never taken for the picture's
  while (p + 4 <= size && b[p] === 0xff && b[p + 1] !== 0xda) p += b[p + 1] === 0xff ? 1 : 2 + b.readUInt16BE(p + 2);
  if (p + 4 > size) return true;
  return b[p] === 0xff && b.indexOf('\xff\xd9', p + 2, 'latin1') < 0;
}

function png(at, size) {
  for (let p = 8; p + 12 <= size; p += 12 + at(p, 4).readUInt32BE(0)) {
    if (at(p + 4, 4).toString('latin1') === 'IEND') return false;
  }
  return true;
}

function riff(at, size) {
  const head = at(0, 12).toString('latin1');
  const big = head.startsWith('FORM');
  const num = (b, o) => (big ? b.readUInt32BE(o) : b.readUInt32LE(o));
  const declared = num(at(4, 4), 0);
  const form = head.slice(8);
  const sound = form === 'WAVE' ? 'data' : /^AIF[FC]$/.test(form) ? 'SSND' : null;
  if (!sound) return /^(WEBP|AVI )$/.test(form) && !unsaid(declared) && declared + 8 > size + 1;
  let long = null; // RF64 and BW64 keep the real length in ds64
  for (let p = 12; p + 8 <= size;) {
    const chunk = at(p, 8);
    const id = chunk.toString('latin1', 0, 4);
    let n = num(chunk, 4);
    if (id === 'ds64') long = Number(at(p + 16, 8).readBigUInt64LE(0));
    if (id === sound) {
      if (n === 0xffffffff && long !== null) n = long;
      else if (unsaid(n)) return false;
      return p + 8 + n > size + 1;
    }
    p += 8 + n + (n & 1);
  }
  return !unsaid(declared) && declared + 8 > size + 1;
}

function mp4(at, size) {
  for (let p = 0; p + 8 <= size;) {
    const b = at(p, 16);
    let n = b.readUInt32BE(0);
    if (n === 1 && b.length === 16) n = Number(b.readBigUInt64BE(8));
    if (n < 8) return false; // 0 is "to the end of the file"
    // only the boxes that matter: bytes a tagger left after the last one can look like a long box of any name
    if (p + n > size) return /^(moov|mdat|moof|meta)$/.test(b.toString('latin1', 4, 8));
    p += n;
  }
  return false;
}

/* WebM and MKV: the one Segment says its length, unless it was written live. */
function matroska(at, size) {
  const number = (p) => {
    const b = at(p, 8);
    const length = Math.clz32(b[0]) - 23;
    let n = BigInt(b[0] & (0xff >> length));
    for (let i = 1; i < length; i++) n = (n << 8n) | BigInt(b[i]);
    return { length, n: Number(n), unknown: n === (1n << BigInt(7 * length)) - 1n };
  };
  const header = number(4);
  const segment = 4 + header.length + header.n;
  if (at(segment, 4).toString('hex') !== '18538067') return false;
  const s = number(segment + 4);
  return !s.unknown && segment + 4 + s.length + s.n > size;
}

const crc8 = (b) => b.reduce((c, byte) => {
  c ^= byte;
  for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 7) & 0xff : (c << 1) & 0xff;
  return c;
}, 0);

/* FLAC: the header says how many samples there are, each frame says where it starts. */
function flac(at, size) {
  const info = at(8, 34);
  const block = info.readUInt16BE(2);
  const total = (info[13] & 0x0f) * 2 ** 32 + info.readUInt32BE(14);
  if (!total) return false;
  const tail = at(Math.max(42, size - (1 << 21)), 1 << 21);
  let seen = false;
  for (let p = tail.length - 6; p >= 0; p--) {
    if (tail[p] !== 0xff || (tail[p + 1] & 0xfe) !== 0xf8) continue;
    const code = tail[p + 2] >> 4;
    const rate = tail[p + 2] & 0x0f;
    let q = p + 4;
    let ones = 0;
    while (ones < 7 && tail[q] & (0x80 >> ones)) ones++;
    let number = tail[q++] & (0x7f >> ones);
    for (let i = 1; i < ones; i++) number = number * 64 + (tail[q++] & 0x3f);
    let samples = code === 1 ? 192 : code < 6 ? 576 << (code - 2) : 256 << (code - 8);
    if (code === 6) samples = tail[q++] + 1;
    if (code === 7) { samples = (tail[q] * 256 + tail[q + 1]) + 1; q += 2; }
    q += rate === 12 ? 1 : rate === 13 || rate === 14 ? 2 : 0;
    if (!code || q >= tail.length || crc8(tail.subarray(p, q)) !== tail[q]) continue;
    // any frame that reaches the end will do, so a chance match can never call a whole file cut
    if ((tail[p + 1] & 1 ? number : number * block) + samples >= total) return false;
    seen = true;
  }
  return seen;
}

/* Ogg: the last page must be all there. */
function ogg(at, size) {
  const tail = at(Math.max(0, size - (1 << 17)), 1 << 17);
  const p = tail.lastIndexOf('OggS');
  if (p < 0) return false;
  if (p + 27 > tail.length || p + 27 + tail[p + 26] > tail.length) return true;
  return p + 27 + tail[p + 26] + tail.subarray(p + 27, p + 27 + tail[p + 26]).reduce((a, n) => a + n, 0) > tail.length;
}

/* TIFF: a directory anywhere in the file says where each strip or tile of the picture is, and how long. */
function tiff(at, size) {
  const little = at(0, 1)[0] === 0x49;
  const u16 = (b, o) => (little ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b, o) => (little ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const start = u32(at(4, 4), 0);
  if (start + 2 > size) return true;
  const count = u16(at(start, 2), 0);
  if (start + 2 + count * 12 > size) return true;
  const entries = at(start + 2, count * 12);
  const values = (...tags) => {
    for (let e = 0; e < entries.length; e += 12) {
      if (!tags.includes(u16(entries, e))) continue;
      const wide = u16(entries, e + 2) === 4;
      const n = u32(entries, e + 4);
      const bytes = n * (wide ? 4 : 2);
      const b = bytes <= 4 ? entries.subarray(e + 8, e + 12) : at(u32(entries, e + 8), bytes);
      return b.length < bytes ? null : Array.from({ length: n }, (_, i) => (wide ? u32(b, i * 4) : u16(b, i * 2)));
    }
    return [];
  };
  const where = values(273, 324);
  const long = values(279, 325);
  return !where || !long || where.some((p, i) => p + (long[i] || 0) > size);
}

const KINDS = [
  [/^\xff\xd8\xff/, jpeg], [/^\x89PNG\r\n\x1a\n/, png], [/^(RIFF|RF64|BW64|FORM)/, riff],
  [/^....(ftyp|moov|mdat|wide)/s, mp4], [/^\x1a\x45\xdf\xa3/, matroska], [/^fLaC/, flac], [/^OggS/, ogg],
  [/^(II\*\0|MM\0\*)/, tiff],
];

function cutOff(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const at = (p, n) => {
      const b = Buffer.alloc(Math.max(0, Math.min(n, size - p)));
      fs.readSync(fd, b, 0, b.length, p);
      return b;
    };
    const head = at(0, 12).toString('latin1');
    const kind = KINDS.find(([sign]) => sign.test(head));
    // a camera raw file is a TIFF inside, and its own reader says more about what is wrong with it
    if (!kind || (kind[1] === tiff && !/\.tiff?$/i.test(file))) return false;
    return kind[1](at, size);
  } catch {
    return false; // unreadable or too odd to follow: the tool's own reader has the word
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { cutOff };
