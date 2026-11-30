'use strict';

/*
 * The language path: what plan and the engine say to a person goes through
 * the words they are handed, and the command line, which never hands any
 * over, keeps its English.
 *
 *   node test/words.test.cjs
 *
 * Main hands over the kit's words (plan.useWords); a stand-in here wraps
 * every sentence in brackets, so a sentence that missed the hook shows up
 * bare. The command line is spawned, because what matters there is the bytes
 * it prints, and it is a separate process with plan's own English.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const plan = require('../src/plan.js');
const engine = require('../src/engine.cjs');

const CLI = path.join(__dirname, '..', 'src', 'cli.cjs');

// Filled the way the kit fills a sentence, then wrapped.
const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
const bracketed = {
  t: (source, vars) => `[${fill(source, vars)}]`,
  tn: (n, one, other, vars = {}) => `[${fill(n === 1 ? one : other, { n, ...vars })}]`,
};

test('until words are handed over, plan says its English', () => {
  assert.equal(plan.lengthNote({ rough: true }), 'This is long for that size, so the picture will be softer than the original.');
  assert.equal(plan.lengthNote({ hopeless: true }, '10MB'), 'This is too long for 10MB: expect a small, blurry picture, and it may still come out over. A bigger target or a shorter clip would look far better.');
  assert.deepEqual(plan.targets(), plan.TARGETS);
  assert.equal(plan.TARGETS.find((t) => t.id === 'gmail').note, '25MB limit, but base64 encoding adds about 37% in transit, so the file has to be smaller than that.');
});

test('plan and the engine say what reaches the window through the words handed over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-words-'));
  try {
    plan.useWords(bracketed);
    assert.equal(plan.lengthNote({ rough: true }), '[This is long for that size, so the picture will be softer than the original.]');
    assert.equal(plan.lengthNote({ hopeless: true }, '10MB'), '[This is too long for 10MB: expect a small, blurry picture, and it may still come out over. A bigger target or a shorter clip would look far better.]');
    const targets = plan.targets();
    const discord = targets.find((t) => t.id === 'discord');
    assert.equal(discord.label, '[Discord, free account]');
    assert.equal(discord.note, '[The usual one. A boosted server raises it for everyone in that server.]');
    assert.equal(targets.find((t) => t.id === 'outlook').note, '[20MB limit, but base64 encoding adds about 37% in transit, so the file has to be smaller than that.]');
    assert.equal(targets.find((t) => t.id === 'whatsapp').group, '[Messaging]');
    // a brand name is not a sentence, and the sizes do not move
    assert.equal(targets.find((t) => t.id === 'gmail').label, 'Gmail');
    assert.deepEqual(targets.map((t) => t.bytes), plan.TARGETS.map((t) => t.bytes));
    // the English list the command line prints is untouched
    assert.equal(plan.TARGETS.find((t) => t.id === 'discord').label, 'Discord, free account');
    assert.throws(() => plan.planVideo({ targetBytes: 1 }), /^Error: \[Cannot plan an encode without a duration\]$/);

    // the engine: an animated WebP is refused in the words handed over
    const webp = path.join(dir, 'moving.webp');
    const head = Buffer.alloc(30);
    head.write('RIFF', 0, 'latin1'); head.write('WEBP', 8, 'latin1'); head.write('VP8X', 12, 'latin1'); head[20] = 0x02;
    fs.writeFileSync(webp, head);
    await assert.rejects(engine.probe('ffprobe-not-needed', webp), (err) => err.code === 'animated-webp'
      && err.message === '[moving.webp is an animated WebP, which Just Fits cannot shrink without losing the animation. Convert it to a video first.]');
  } finally {
    plan.useWords(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handing over nothing goes back to English', () => {
  plan.useWords(bracketed);
  plan.useWords(null);
  assert.equal(plan.words().t('Compressing'), 'Compressing');
  assert.equal(plan.words().tn(2, '{n} file', '{n} files'), '2 files');
});

test('the command line still prints plain English', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-words-'));
  try {
    const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: dir, encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /discord-boost3 +100MB {3}Discord, level 3 boosted server\n/);
    assert.doesNotMatch(help.stdout, /[[\]]{2}/);

    const head = Buffer.alloc(30);
    head.write('RIFF', 0, 'latin1'); head.write('WEBP', 8, 'latin1'); head.write('VP8X', 12, 'latin1'); head[20] = 0x02;
    fs.writeFileSync(path.join(dir, 'moving.webp'), head);
    const refused = spawnSync(process.execPath, [CLI, 'moving.webp'], { cwd: dir, encoding: 'utf8' });
    assert.match(refused.stdout + refused.stderr, /moving\.webp is an animated WebP, which Just Fits cannot shrink without losing the animation\. Convert it to a video first\./);
    assert.doesNotMatch(refused.stdout + refused.stderr, /\[/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
