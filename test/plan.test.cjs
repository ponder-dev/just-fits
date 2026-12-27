'use strict';

/*
 * The maths that decides whether a file fits.
 *
 *   node test/plan.test.cjs
 *
 * No framework. If it prints "ok" and exits 0, the arithmetic holds.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const plan = require('../src/plan.js');

const MB = plan.MB;

// What the planned bitrates would actually weigh, in bytes.
function weigh(p, durationSec) {
  return ((p.videoKbps + p.audioKbps) * 1000 * durationSec) / 8;
}

test('a plan lands under the target, not on it', () => {
  for (const seconds of [5, 30, 60, 300, 1800]) {
    const p = plan.planVideo({
      durationSec: seconds,
      targetBytes: 10 * MB,
      width: 1920,
      height: 1080,
      fps: 30,
    });
    assert.ok(weigh(p, seconds) < 10 * MB, `${seconds}s should fit`);
    assert.ok(weigh(p, seconds) > 10 * MB * 0.8, `${seconds}s should not waste the budget`);
  }
});

test('sound gives way before picture does', () => {
  const roomy = plan.planVideo({ durationSec: 20, targetBytes: 50 * MB, width: 1920, height: 1080, fps: 30 });
  const tight = plan.planVideo({ durationSec: 900, targetBytes: 10 * MB, width: 1920, height: 1080, fps: 30 });
  assert.equal(roomy.audioKbps, 128);
  assert.ok(tight.audioKbps <= 48, 'a long clip in a small target should shed audio bitrate');
  assert.equal(tight.audioChannels, 1, 'and drop to mono');
});

test('audio never eats the budget on a plan we call viable', () => {
  const p = plan.planVideo({ durationSec: 600, targetBytes: 10 * MB, width: 1280, height: 720, fps: 30 });
  assert.equal(p.hopeless, false);
  assert.ok(p.audioKbps <= (p.videoKbps + p.audioKbps) * 0.25 + 1);
});

test('a budget too small for sound and picture both is called hopeless', () => {
  // 16kbps is the floor worth encoding, so anything this tight cannot be
  // planned honestly. It must say so rather than silently spend the file
  // on audio and hand back a slideshow.
  const p = plan.planVideo({ durationSec: 600, targetBytes: 2 * MB, width: 1280, height: 720, fps: 30 });
  assert.equal(p.hopeless, true);
});

test('a silent clip spends everything on picture', () => {
  const p = plan.planVideo({ durationSec: 30, targetBytes: 10 * MB, hasAudio: false, width: 1920, height: 1080, fps: 30 });
  assert.equal(p.audioKbps, 0);
  assert.equal(p.audioChannels, 0);
});

test('a starved encode is scaled down rather than smeared', () => {
  const p = plan.planVideo({ durationSec: 600, targetBytes: 10 * MB, width: 1920, height: 1080, fps: 30 });
  assert.ok(p.height < 1080, 'ten minutes into 10MB cannot stay at 1080p');
  assert.ok(plan.bppFor(p.videoKbps, p.width, p.height, p.fps) >= 0.05 || p.rough);
});

test('a short clip in a big target keeps its resolution', () => {
  const p = plan.planVideo({ durationSec: 10, targetBytes: 500 * MB, width: 1920, height: 1080, fps: 30 });
  assert.equal(p.width, 1920);
  assert.equal(p.height, 1080);
});

test('nothing is ever upscaled', () => {
  const p = plan.planVideo({ durationSec: 3, targetBytes: 500 * MB, width: 640, height: 480, fps: 30 });
  assert.equal(p.width, 640);
  assert.equal(p.height, 480);
});

test('high frame rate is halved before resolution collapses', () => {
  const sixty = plan.planVideo({ durationSec: 120, targetBytes: 10 * MB, width: 1920, height: 1080, fps: 60 });
  assert.ok(sixty.fps <= 30, 'a starved 60fps clip should drop to 30');
});

test('portrait video steps down by its short edge', () => {
  const p = plan.planVideo({ durationSec: 300, targetBytes: 10 * MB, width: 1080, height: 1920, fps: 30 });
  assert.ok(p.width < p.height, 'still portrait');
  assert.ok(p.width <= 720, 'the short edge is what steps down');
});

test('dimensions stay even, because h264 demands it', () => {
  for (const [w, h] of [[1919, 1079], [1081, 1921], [641, 481]]) {
    const p = plan.planVideo({ durationSec: 240, targetBytes: 10 * MB, width: w, height: h, fps: 30 });
    assert.equal(p.width % 2, 0, `${w}x${h} width`);
    assert.equal(p.height % 2, 0, `${w}x${h} height`);
  }
});

test('an impossible ask is flagged rather than faked', () => {
  const p = plan.planVideo({ durationSec: 4 * 3600, targetBytes: 10 * MB, width: 1920, height: 1080, fps: 30 });
  assert.equal(p.hopeless, true);
  assert.ok(p.videoKbps > 0, 'still returns something encodable');
});

test('correction converges when the encoder overshoots', () => {
  const target = 10 * MB;
  let correction = 1;
  // Pretend the encoder always lands 18 percent over what was asked for.
  let actual = target * 1.18;
  for (let i = 0; i < 4 && actual > target; i++) {
    correction = plan.correctionFor(actual, target, correction);
    actual = target * 1.18 * correction;
  }
  assert.ok(actual < target, `should converge under target, landed at ${(actual / MB).toFixed(2)}MB`);
});

test('correction never chases upward', () => {
  const under = plan.correctionFor(1 * MB, 10 * MB, 1);
  assert.ok(under <= 1, 'an undershoot must not inflate the next attempt past the original plan');
});

test('bad input is refused rather than guessed at', () => {
  assert.throws(() => plan.planVideo({ durationSec: 0, targetBytes: 10 * MB, width: 100, height: 100 }));
  assert.throws(() => plan.planVideo({ durationSec: 10, targetBytes: 0, width: 100, height: 100 }));
});

test('image plans get progressively harsher', () => {
  const first = plan.planImage({ targetBytes: 1 * MB, width: 4000, height: 3000, attempt: 0 });
  const last = plan.planImage({ targetBytes: 1 * MB, width: 4000, height: 3000, attempt: 4 });
  assert.ok(last.quality > first.quality, 'quality number rises as quality falls');
  assert.ok(last.width < first.width, 'and the image shrinks');
  assert.equal(last.lastResort, true);
});

test('Windows device names are spotted in any case, with or without an extension', () => {
  for (const name of ['con', 'CON.mp4', 'nul.zip', 'Aux.tar.gz', 'com1.mp4', 'LPT9', 'nul. ', 'dir/prn.mp4', 'dir\\con.mp4']) {
    assert.equal(plan.isDeviceName(name), true, name);
  }
  for (const name of ['console.mp4', 'com0.mp4', 'com10.mp4', 'my-con.mp4', 'con/clip.mp4', '', null]) {
    assert.equal(plan.isDeviceName(name), false, String(name));
  }
});

test('the too-long sentence is one, for the window and the command line', () => {
  assert.equal(plan.lengthNote({ hopeless: false, rough: false }, '10MB'), '');
  assert.match(plan.lengthNote({ hopeless: false, rough: true }, '10MB'), /^This is long for 10MB, so the picture will be softer/);
  assert.match(plan.lengthNote({ hopeless: true, rough: true }, '10MB'), /^This is too long for 10MB: expect a small, blurry picture/);
  assert.match(plan.lengthNote({ sound: true, hopeless: true, rough: true }, '10MB'), /^This is too long for 10MB: the sound will be thin and muffled/);
  assert.equal(plan.lengthNote({ sound: true, hopeless: false, kbps: 96, channels: 2 }, '10MB'), '');
  assert.match(plan.lengthNote({ hopeless: true }), /too long for that size/);
});

test('an ffmpeg complaint names the person\'s file, never a temp file', () => {
  const engine = require('../src/engine.cjs');
  const err = engine.plainError(new Error('/tmp/justfits-1-2-0.log: Permission denied\n/tmp/justfits-x/input: Invalid data'),
    [['/tmp/justfits-1-2', 'its working file'], ['/tmp/justfits-x/input', 'what arrived on stdin']]);
  assert.equal(err.message, 'its working file: Permission denied\nwhat arrived on stdin: Invalid data');
});

test('a Cancel pressed before ffmpeg starts is not lost', async () => {
  const engine = require('../src/engine.cjs');
  const ctl = engine.control();
  ctl.cancel();
  await assert.rejects(engine.run(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { ctl }), (e) => e.cancelled === true);
});

// Sound on its own. Eight seconds makes the maths easy to read: a bitrate in
// kbps is the budget in bytes divided by 1000.
test('sound is never planned above 192kbps or above its own bitrate', () => {
  const roomy = plan.planAudio({ durationSec: 30, targetBytes: 50 * MB, channels: 2, sourceKbps: 1411 });
  assert.equal(roomy.kbps, 192);
  assert.equal(roomy.channels, 2);
  assert.equal(roomy.hopeless, false);
  const small = plan.planAudio({ durationSec: 30, targetBytes: 50 * MB, channels: 2, sourceKbps: 96 });
  assert.equal(small.kbps, 96);
  // no bitrate known for the source: only the 192 cap applies
  assert.equal(plan.planAudio({ durationSec: 30, targetBytes: 50 * MB, channels: 2 }).kbps, 192);
});

test('sound lands under the target, with room for the container', () => {
  for (const seconds of [20, 90, 600, 3600]) {
    const p = plan.planAudio({ durationSec: seconds, targetBytes: 10 * MB, channels: 2, sourceKbps: 1411 });
    const bytes = (p.kbps * 1000 * seconds) / 8;
    assert.ok(bytes < 10 * MB * plan.HEADROOM, `${seconds}s at ${p.kbps}kbps weighs ${bytes}`);
    assert.ok(p.kbps === 192 || bytes > 10 * MB * 0.85, `${seconds}s should not waste the budget`);
  }
});

test('sound is stereo from 64kbps and mono below, at the edge exactly', () => {
  // 8 s: a target of 71600 bytes leaves a budget of 64.02kbps, 71500 leaves 63.9
  const at = plan.planAudio({ durationSec: 8, targetBytes: 71600, channels: 2, sourceKbps: 320 });
  assert.equal(at.kbps, 64);
  assert.equal(at.channels, 2);
  const under = plan.planAudio({ durationSec: 8, targetBytes: 71500, channels: 2, sourceKbps: 320 });
  assert.equal(under.kbps, 63);
  assert.equal(under.channels, 1);
});

test('a mono source stays mono, and mono is never made stereo', () => {
  const p = plan.planAudio({ durationSec: 30, targetBytes: 50 * MB, channels: 1, sourceKbps: 256 });
  assert.equal(p.channels, 1);
  assert.equal(p.kbps, 192);
});

test('sound under 16kbps cannot fit, the way a video under its floor cannot', () => {
  const edge = plan.planAudio({ durationSec: 8, targetBytes: 21100, channels: 2, sourceKbps: 128 });
  assert.equal(edge.hopeless, false);
  assert.equal(edge.kbps, 16);
  const p = plan.planAudio({ durationSec: 8, targetBytes: 21000, channels: 2, sourceKbps: 128 });
  assert.equal(p.hopeless, true);
  assert.equal(p.kbps, 16);
  assert.equal(p.channels, 1);
  // a target smaller than the container alone is no different
  assert.equal(plan.planAudio({ durationSec: 8, targetBytes: 3000, channels: 2 }).hopeless, true);
  // and it is said in the words a hopeless video is said in
  assert.match(plan.lengthNote(p, '21KB'), /^This is too long for 21KB/);
});

test('a sound correction aims lower, and a bad ask is refused', () => {
  const first = plan.planAudio({ durationSec: 600, targetBytes: 2 * MB, channels: 2, sourceKbps: 320 });
  const again = plan.planAudio({ durationSec: 600, targetBytes: 2 * MB, channels: 2, sourceKbps: 320, correction: 0.9 });
  assert.ok(again.kbps < first.kbps);
  assert.throws(() => plan.planAudio({ durationSec: 0, targetBytes: MB }), /without a duration/);
  assert.throws(() => plan.planAudio({ durationSec: 5, targetBytes: 0 }), /without a target size/);
});

test('60 frames a second are not kept at the price of a much smaller picture', () => {
  const at = (fps, targetBytes, durationSec = 16) => plan.planVideo({ durationSec, targetBytes, width: 1920, height: 1080, fps });
  // 30 fps gets 432p here; 60 fps would get 270p.
  const starved = at(60, 2 * MB);
  assert.equal(starved.fps, 30);
  assert.equal(starved.height, at(30, 2 * MB).height);
  // One step smaller is a fair price for the smoother motion.
  const roomy = at(60, 10 * MB);
  assert.equal(roomy.fps, 60);
  assert.ok(roomy.height >= at(30, 10 * MB).height * 2 / 3, `${roomy.height}`);
});
