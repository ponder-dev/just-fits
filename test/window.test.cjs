'use strict';
process.env.KIT_NO_EXTERNAL = '1';   // never the person's real browser: the kit's guard records every external open instead
const { fitCheck } = require('../scripts/kit/window-test.cjs');   // before main: this is what puts the guard in

/*
 * Boots the real window offscreen and checks it renders.
 *
 *   electron test/window.test.cjs [screenshot.png]
 *
 * Catches the things a node test cannot: a preload that fails to expose its
 * bridge, a renderer that throws on load, a Content Security Policy that
 * blocks its own stylesheet.
 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const binaries = require('../src/kit/binaries.cjs');

// Clean-up never throws: on Windows a folder the app still holds (one just
// dropped on the window, say) cannot be deleted yet, and a throw here left
// the test waiting on its own time limit instead of finishing.
function tidy(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left for the system's temp clean-up */ }
}
// Anything thrown and not caught ends the test at once, saying what, instead
// of leaving it to wait on its time limit.
process.on('unhandledRejection', (err) => { console.error('\n  window test: ' + ((err && err.stack) || err)); app.exit(1); });

// Its own Electron profile for every run, removed on exit: a test that hangs
// cannot leave its language (localStorage) or anything else set for the next
// tool's test, and two runs at once never share a profile.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), path.basename(path.resolve(__dirname, '..')) + '-window-test-'));
app.setPath('userData', profile);
process.on('exit', () => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* left for the system's temp clean-up */ } });

// The real handlers, so this checks the window against what main actually
// provides rather than against a stub written to make the test pass. Set
// before the require so main registers nothing and opens no window itself.
process.env.JUST_TEST_NO_WINDOW = '1';
require('../src/main.cjs').registerHandlers();
if (!require('electron').shell.openExternal.kitGuard) throw new Error('shell.openExternal is not guarded, so a click in this test could open the real browser (KIT_NO_EXTERNAL and the kit guard in scripts/kit/window-test.cjs)');

// The screenshot path is the first plain argument after this script's own
// name; with no name on argv (a packaged app running the test as its main),
// none, so a picture is never written over the app itself.
const self = process.argv.findIndex((a) => a.endsWith('window.test.cjs'));
const shot = self >= 0 ? process.argv.slice(self + 1).find((a) => !a.startsWith('-')) : undefined;
const problems = [];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  // The kit's frame, as main gives every window (the kit check makes sure it does).
  const { frame, dress } = require('../src/kit/window.cjs');
  const win = new BrowserWindow({
    ...frame(),
    width: 720, height: 900, show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
    },
  });

  dress(win);
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) problems.push('console: ' + message);
  });
  win.webContents.on('preload-error', (_e, file, err) => {
    problems.push(`preload ${file}: ${err.message}`);
  });

  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await new Promise((r) => setTimeout(r, 1200));

  // Seen means laid out on screen: a control inside something hidden has no
  // offsetParent.
  const seen = `const seen = (n) => !!n && !!n.offsetParent;`;

  const checks = await win.webContents.executeJavaScript(`(() => { ${seen} return {
    bridge: typeof window.fits === 'object' && typeof window.fits.fit === 'function',
    pathFor: typeof window.fits.pathFor === 'function',
    kit: typeof window.Kit === 'object' && typeof window.Kit.VERSION === 'string',
    targets: document.querySelectorAll('#target option').length,
    groups: document.querySelectorAll('#target optgroup').length,
    aim: document.getElementById('aim').textContent,
    styled: getComputedStyle(document.body).backgroundColor,
    bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
    name: document.querySelector('#start h1').textContent,
    line: document.querySelector('#start .sub').textContent,
    zone: seen(document.querySelector('#start .k-zone')),
    say: document.querySelector('#start .k-zone-say').textContent,
    browse: seen(document.getElementById('browse')) && document.getElementById('browse').textContent,
    targetSeen: seen(document.getElementById('target')),
    goSeen: seen(document.getElementById('go')),
    fileSeen: seen(document.querySelector('#start .k-file')),
    promise: (document.querySelector('#footer > .k-footer-promise') || {}).textContent,
    poweredBy: document.getElementById('site').innerText.trim(),
    hasLicences: !!document.getElementById('licences'),
    licencesFirst: (() => {
      // The licences lead the left place, which the language shares.
      const kids = [...document.querySelectorAll('#footer > *')].map((n) => n.id || n.className);
      const left = document.querySelector('#footer > .k-footer-start');
      return kids.join(',') === 'k-footer-start,k-footer-promise,site' && !!left && !!left.firstElementChild && left.firstElementChild.id === 'licences';
    })(),
    // The window's language (the kit's, kit/lang.cjs): main follows it, and a
    // wrong translation opens the tool's own issue page.
    languageBridge: typeof window.fits.language === 'function' && typeof window.fits.translationMistake === 'function' && typeof window.fits.reloadWindow === 'function',
    // A sibling tool's page, by id (the kit's family hints).
    siblingBridge: typeof window.fits.openSibling === 'function',
    // The language button is there only when there is a choice to make: with
    // English alone it is absent.
    offered: window.Kit.offered().map(([code]) => code),
    languageButton: !!document.getElementById('language'),
  }; })()`);

  if (!checks.bridge) problems.push('preload did not expose window.fits');
  if (!checks.pathFor) problems.push('pathFor missing, drag and drop would break');
  if (!checks.kit) problems.push('the kit did not load, check kit/kit.js and the CSP');
  if (checks.targets < 10) problems.push(`expected the full preset list, saw ${checks.targets}`);
  if (checks.groups < 3) problems.push(`presets should be grouped, saw ${checks.groups} groups`);
  if (!/^Aiming for \d/.test(checks.aim)) problems.push('no target is aimed at on load: ' + checks.aim);
  if (checks.styled === 'rgba(0, 0, 0, 0)') problems.push('stylesheet did not apply, check the CSP');
  // The window paints backgroundColor before the page does, so the two have
  // to be the same colour or the window flashes as it opens.
  const painted = '#' + win.getBackgroundColor().replace('#', '').slice(-6).toLowerCase();
  if (painted !== checks.bg.toLowerCase()) problems.push(`the window's backgroundColor ${painted} is not the page's --bg ${checks.bg}`);
  // Before a file: the start screen and nothing else.
  if (checks.name !== 'Just Fits' || checks.line !== 'Makes a file small enough to send.') problems.push(`start screen heading is wrong: ${checks.name} / ${checks.line}`);
  if (!checks.zone) problems.push('the drop zone is not showing');
  if (checks.say !== 'Drop videos, pictures, sound or a folder here') problems.push('drop zone sentence is wrong: ' + checks.say);
  if (checks.browse !== 'Choose a file') problems.push('the choose button is not showing: ' + checks.browse);
  if (checks.targetSeen || checks.goSeen || checks.fileSeen) problems.push('before a file, only the start screen should show (target, Compress or a file row is showing)');
  if (checks.promise !== 'Nothing is uploaded, and your originals are never touched.') problems.push('footer promise is wrong: ' + checks.promise);
  if (!/^Powered by PonderDev$/.test(checks.poweredBy)) problems.push('footer credit is wrong: ' + checks.poweredBy);
  if (!checks.hasLicences) problems.push('no licences link, which the GPL notices need');
  if (!checks.licencesFirst) problems.push('the footer is the licences (with the language), then the promise, then the credit: the order is wrong');
  if (!checks.languageBridge) problems.push('the bridge has no language, translationMistake or reloadWindow');
  if (!checks.siblingBridge) problems.push('the bridge has no openSibling');
  if (checks.languageButton !== (checks.offered.length > 1)) problems.push(`the language button should show only when more than one language is offered: ${checks.offered.join(', ')} / ${checks.languageButton}`);
  // The main side answers the language it is told (kit/lang.cjs through the bridge).
  const told = await win.webContents.executeJavaScript(`window.fits.language('en')`);
  if (told !== 'en') problems.push('main did not take the window\'s language: ' + told);
  if (!fs.existsSync(path.join(__dirname, '..', 'src', 'renderer', 'licenses.html'))) {
    problems.push('licenses.html missing, run: node scripts/make-licenses.mjs');
  }

  // The skill line under the drop zone: Copy skill hands the app's own
  // SKILL.md, read by main, to the page's clipboard, and What's this? has a way
  // to the page. An offscreen window is never focused, and the clipboard
  // refuses an unfocused page, so the write is caught in the page instead of
  // landing on this machine's clipboard.
  const skillFile = fs.readFileSync(path.join(__dirname, '..', 'agents', 'skills', 'justfits', 'SKILL.md'), 'utf8');
  const skill = await win.webContents.executeJavaScript(`(async () => { ${seen}
    const line = document.querySelector('#start .k-skill');
    const buttons = line ? [...line.querySelectorAll('button')] : [];
    const copy = buttons.find((b) => b.textContent === 'Copy skill');
    let written = null;
    navigator.clipboard.writeText = async (t) => { written = t; };
    const out = {
      line: seen(line) && line.textContent,
      bridge: typeof window.fits.skillText === 'function' && typeof window.fits.openHowItWorks === 'function',
      text: await window.fits.skillText(),
    };
    if (copy) { copy.click(); await new Promise((r) => setTimeout(r, 300)); out.copied = copy.textContent; }
    out.written = written;
    return out;
  })()`);
  if (!skill.bridge) problems.push('the bridge has no skillText or openHowItWorks');
  if (!skill.line || !/^Use it with your assistant.*Copy skill.*What's this\?$/.test(skill.line)) problems.push('the skill line is not under the drop zone: ' + skill.line);
  if (skill.text !== skillFile) problems.push('skillText did not return the shipped SKILL.md');
  if (skill.copied !== 'Copied' || skill.written !== skillFile) problems.push(`Copy skill did not copy SKILL.md (button said ${skill.copied})`);

  // A picture, through the real probe handler: it lands in the file row and
  // only then do the settings and Compress come in. At 10 MB it already fits,
  // which the done card says without offering a file to show; Start again goes
  // back to the start screen.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  const png = path.join(dir, 'dot.png');
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  const landed = await win.webContents.executeJavaScript(`(async () => { ${seen}
    await take(${JSON.stringify(png)});
    const out = {
      landed: document.getElementById('start').classList.contains('landed'),
      zone: seen(document.querySelector('#start .k-zone')),
      name: document.querySelector('#start .k-file-name').textContent,
      facts: document.querySelector('#start .k-file-facts').textContent,
      icon: document.querySelector('#start .k-file > svg').dataset.icon,
      target: seen(document.getElementById('target')),
      go: seen(document.getElementById('go')) && !document.getElementById('go').disabled,
      aim: seen(document.getElementById('aim')),
    };
    document.getElementById('go').click();
    await new Promise((r) => setTimeout(r, 50));
    out.state = document.getElementById('run').dataset.state;
    out.title = document.querySelector('#run .k-run-done-title').textContent;
    out.done = seen(document.querySelector('#run .k-run-done'));
    await new Promise((r) => setTimeout(r, 500));
    { const r = document.getElementById('run').getBoundingClientRect(), g = document.getElementById('go').getBoundingClientRect();
      out.card = { under: r.top >= g.bottom - 1, inView: r.bottom <= innerHeight + 1, tab: Boolean(document.querySelector('[data-value="k-run"]')) }; }
    out.reveal = seen(document.getElementById('reveal'));
    out.noteAfter = document.getElementById('aim').textContent;
    document.getElementById('again').click();
    out.backToStart = !document.getElementById('start').classList.contains('landed') && seen(document.querySelector('#start .k-zone')) && !seen(document.getElementById('go'));
    return out;
  })()`);
  if (!landed.landed || landed.zone) problems.push('a picture did not replace the drop zone with the file row');
  if (landed.icon !== 'photo') problems.push('a picture should show the photo icon in the file row, saw ' + landed.icon);
  if (landed.name !== 'dot.png' || !/^\d+ (KB|MB) · 1x1$/.test(landed.facts)) problems.push(`file row is wrong: ${landed.name} / ${landed.facts}`);
  if (!landed.target || !landed.go || !landed.aim) problems.push('after a file, the target, the estimate and an enabled Compress should show');
  if (landed.state !== 'done' || !landed.done || landed.title !== 'That already fits.') problems.push(`a file under the limit should say it already fits, saw ${landed.state}: ${landed.title}`);
  if (!landed.card.under || !landed.card.inView || landed.card.tab) problems.push('after a file run the done card should sit under Compress, wholly in view, with no run tab: ' + JSON.stringify(landed.card));
  if (landed.reveal) problems.push('"Show me the file" shows when no file was made');
  if (landed.noteAfter) problems.push('the estimate stayed above the button beside the done card: ' + landed.noteAfter);
  if (!landed.backToStart) problems.push('Start again did not go back to the start screen');

  // A file that is not a video, through the real probe handler: the window
  // should name it in a sentence, not show ffprobe's line with the whole path,
  // and stay on (or go back to) the start screen.
  const bad = path.join(dir, 'not-a-video.mp4');
  fs.writeFileSync(bad, 'hello');
  const failed = await win.webContents.executeJavaScript(`(async () => { ${seen}
    await take(${JSON.stringify(png)});
    await take(${JSON.stringify(bad)});
    const e = document.querySelector('#start .k-error');
    return { shown: seen(e), text: e.textContent, landed: document.getElementById('start').classList.contains('landed'), go: seen(document.getElementById('go')) };
  })()`);
  tidy(dir);
  if (!failed.shown) problems.push('a file that is not a video showed no error');
  if (failed.text !== 'not-a-video.mp4 is not a video, picture or sound file that Just Fits can read.') {
    problems.push('a bad file should be named in a plain sentence, saw: ' + failed.text);
  }
  if (failed.landed || failed.go) problems.push('after a bad file, the previous file and Compress were left showing');

  // Family hints. A document it cannot shrink is refused as before,
  // with one line pointing to Just Zip; Try Just Zip asks main for that
  // sibling by id, and main opens its ponderdev.com page and nothing else. A
  // HEIC goes in as ever, with a line for Just JPEG; a folder holding more
  // than media points to Just Zip while its media still come in; Start again
  // clears the line. The system's browser is stood in for, so nothing opens.
  const { shell } = require('electron');
  const opened = [];
  const realOpen = shell.openExternal;
  shell.openExternal = async (url) => { opened.push(url); };
  const familyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  const pdf = path.join(familyDir, 'report.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 not a picture');
  const mixed = path.join(familyDir, 'Mixed');
  fs.mkdirSync(mixed);
  const dot = path.join(mixed, 'dot.png');
  fs.writeFileSync(dot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  fs.writeFileSync(path.join(mixed, 'notes.pdf'), '%PDF-1.4');
  const heic = path.join(__dirname, 'fixtures', 'phone-heic', 'portrait-arrow.heic');
  const hints = await win.webContents.executeJavaScript(`(async () => { ${seen}
    const read = () => { const h = document.getElementById('family-hint'); const b = h.querySelector('.k-hint-go');
      return { seen: seen(h), text: (h.querySelector('span') || {}).textContent, button: b && b.textContent, sibling: b && b.dataset.sibling }; };
    await take(${JSON.stringify(pdf)});
    const doc = { ...read(), error: document.querySelector('#start .k-error').textContent };
    document.querySelector('#family-hint .k-hint-go').click();
    await new Promise((r) => setTimeout(r, 100));
    const url = await window.fits.openSibling('https://example.com');
    await take(${JSON.stringify(heic)});
    const photo = { ...read(), landed: document.getElementById('start').classList.contains('landed') };
    again();
    const cleared = read();
    await intake([${JSON.stringify(mixed)}]);
    const folder = { ...read(), facts: document.querySelector('#start .k-file-facts').textContent };
    again();
    await take(${JSON.stringify(dot)});
    const plain = read();
    again();
    return { doc, url, photo, cleared, folder, plain };
  })()`);
  shell.openExternal = realOpen;
  tidy(familyDir);
  const zipSay = 'Just Fits shrinks videos, pictures and sound. To send this as it is, Just Zip packs it into one file.';
  if (!hints.doc.seen || hints.doc.text !== zipSay || hints.doc.button !== 'Try Just Zip' || hints.doc.sibling !== 'justzip' || !/report\.pdf/.test(hints.doc.error)) problems.push('a document should be refused with the Just Zip line: ' + JSON.stringify(hints.doc));
  if (opened.join(',') !== 'https://ponderdev.com/justzip') problems.push('Try Just Zip did not ask main to open Just Zip\'s page: ' + opened.join(', '));
  if (hints.url !== false) problems.push('main opened something for an address instead of a family id: ' + hints.url);
  if (!hints.photo.landed || !hints.photo.seen || hints.photo.text !== 'Need it as a JPEG instead?' || hints.photo.sibling !== 'justjpeg') problems.push('a HEIC should come in with the Just JPEG line: ' + JSON.stringify(hints.photo));
  if (hints.cleared.seen) problems.push('Start again left the family hint showing');
  if (!hints.folder.seen || hints.folder.text !== 'To send them as one file, try Just Zip.' || !/^1 picture/.test(hints.folder.facts)) problems.push('a folder with more than media should come in with the Just Zip line: ' + JSON.stringify(hints.folder));
  if (hints.plain.seen) problems.push('a plain picture showed a family hint: ' + JSON.stringify(hints.plain));
  console.log(`${hints.doc.seen && hints.photo.seen && hints.folder.seen && !hints.cleared.seen && opened.length === 1 ? 'ok' : 'not ok'} - family hints: a document points to Just Zip, a HEIC to Just JPEG, a mixed folder to Just Zip, and Try opens only a family page`);

  // A drop anywhere in the window goes to the same intake as the button. A
  // file made in the page has no path on disk, so the intake says so, which
  // shows the drop reached it; the veil is gone once the drop is in. (The veil
  // is fixed, which has no offsetParent, so it is read by hidden.)
  const dropped = await win.webContents.executeJavaScript(`(async () => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'made-up.mp4', { type: 'video/mp4' }));
    document.body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    const veil = !document.querySelector('.k-veil').hidden;
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 100));
    return { veil, after: !document.querySelector('.k-veil').hidden, text: document.querySelector('#start .k-error').textContent };
  })()`);
  if (!dropped.veil || dropped.after) problems.push(`the drag veil should show while a file is held and go on the drop (${dropped.veil}, ${dropped.after})`);
  if (dropped.text !== 'Could not tell where that file is. Try "Choose a file" instead.') problems.push('a drop on the window did not reach the intake: ' + dropped.text);

  // A real folder dropped on the window, through Chromium's own drop path
  // (the same one a drag from Finder, Explorer or a Linux file manager takes),
  // so the path comes from the bridge as it would for a person. The folder
  // comes in whole: its name on the file row, what is in it beside.
  const dropDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-')), 'Dropped folder');
  fs.mkdirSync(dropDir);
  execFileSync(binaries.binary('ffmpeg', { root: path.join(__dirname, '..'), allowPath: true }), ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240', '-frames:v', '1', path.join(dropDir, 'still.png')]);
  const cdp = win.webContents.debugger;
  cdp.attach('1.3');
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.sendCommand('Input.dispatchDragEvent', { type, x: 360, y: 300, data: { items: [], files: [dropDir], dragOperationsMask: 1 } });
  }
  cdp.detach();
  const droppedFolder = await win.webContents.executeJavaScript(`(async () => {
    for (let i = 0; i < 50 && !document.getElementById('start').classList.contains('landed'); i++) await new Promise((r) => setTimeout(r, 100));
    return {
      name: document.querySelector('#start .k-file-name').textContent,
      facts: document.querySelector('#start .k-file-facts').textContent,
      error: document.querySelector('#start .k-error').textContent,
    };
  })()`);
  tidy(path.dirname(dropDir));
  if (droppedFolder.name !== 'Dropped folder' || !/^1 picture · \d+(\.\d)? (KB|MB)$/.test(droppedFolder.facts) || droppedFolder.error) {
    problems.push('a folder dropped on the window did not come in: ' + JSON.stringify(droppedFolder));
  }

  // A folder, fitted end to end: a short video and a picture are each fitted
  // to the same small target beside their originals, a file that only looks
  // like a video gets a failed row with its reason, a Mac's AppleDouble file
  // and Just Fits' own earlier result are passed over, and the done card says
  // how it went.
  const ffmpeg = binaries.binary('ffmpeg', { root: path.join(__dirname, '..'), allowPath: true });
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-')), 'Beach day');
  fs.mkdirSync(path.join(folder, 'more'), { recursive: true });
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-t', '1', '-c:v', 'libx264', '-b:v', '3000k', '-pix_fmt', 'yuv420p', path.join(folder, 'clip.mp4')]);
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200',
    '-frames:v', '1', path.join(folder, 'more', 'still.png')]);
  fs.writeFileSync(path.join(folder, 'notes.mp4'), 'not a video');
  fs.writeFileSync(path.join(folder, '._clip.mp4'), 'resource fork');
  fs.copyFileSync(path.join(folder, 'clip.mp4'), path.join(folder, 'old-fits.mp4'));
  // already under the target: copied into the results folder as it is
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x64',
    '-frames:v', '1', path.join(folder, 'tiny.png')]);
  // One file in, at the opening size: the Save card shows its one line whole,
  // with room above and below it, not squashed onto the card's edge.
  {
    win.setContentSize(720, 780);
    await new Promise((r) => setTimeout(r, 300));
    const save = await win.webContents.executeJavaScript(`(async () => {
      await intake([${JSON.stringify(path.join(folder, 'clip.mp4'))}]);
      await new Promise((r) => setTimeout(r, 500));
      const card = document.getElementById('panel-save').getBoundingClientRect();
      const range = document.createRange(); range.selectNodeContents(document.getElementById('where-file')); const line = range.getBoundingClientRect();
      return { shown: line.height > 0, above: Math.round(line.top - card.top), below: Math.round(card.bottom - line.bottom) };
    })()`);
    if (!save.shown || save.above < 6 || save.below < 6) problems.push('one file in, the Save card does not show its line whole: ' + JSON.stringify(save));
  }
  // A short window (an 800x600 screen leaves about 520 for the page): with a
  // folder in, Compress stays in view at the foot instead of going below it
  // (decided 2026-11-20). The settings sit in tabs now, so they no longer
  // run past the fold here, and the page may or may not scroll.
  {
    const was = win.getContentSize();
    const least = win.getMinimumSize();
    win.setMinimumSize(320, 320);
    win.setContentSize(720, 520);
    await new Promise((r) => setTimeout(r, 300));
    const small = await win.webContents.executeJavaScript(`(async () => {
      await intake([${JSON.stringify(folder)}]);
      await new Promise((r) => setTimeout(r, 200));
      const app = document.getElementById('app') || document.scrollingElement;
      const b = document.getElementById('go').getBoundingClientRect();
      const box = (document.getElementById('app') || document.body).getBoundingClientRect();
      return { bottom: Math.round(b.bottom), top: Math.round(b.top), view: Math.round(Math.min(innerHeight, box.bottom)), scrolls: app.scrollHeight > app.clientHeight };
    })()`);
    win.setMinimumSize(...least);
    win.setContentSize(...was);
    if (small.bottom > small.view || small.top < 0) problems.push('in a short window Compress is out of view: ' + JSON.stringify(small));
  }
  // At the opening size the settings are one plain panel with no tabs, and on
  // the Mac there is room to spare (Linux's type is taller).
  {
    win.setContentSize(720, 780);
    await new Promise((r) => setTimeout(r, 500));
    const plain = await win.webContents.executeJavaScript(`(() => {
      const row = document.getElementById('side-tabs'), g = document.getElementById('go').getBoundingClientRect();
      const panels = ['panel-target', 'panel-size', 'panel-save'].map((id) => { const e = document.getElementById(id); return !e.hidden && e.getBoundingClientRect().height > 0; });
      return { row: row.hidden || row.getBoundingClientRect().width === 0, panels, spare: Math.round(innerHeight - g.bottom) };
    })()`);
    console.log('folder in, opening size: ' + JSON.stringify(plain));
    if (!plain.row || !plain.panels.every(Boolean)) problems.push('with a folder in at the opening size the settings should be one plain panel: ' + JSON.stringify(plain));
    if (process.platform === 'darwin' && plain.spare < 180) problems.push('less than 180 pixels spare under Compress at the opening size: ' + plain.spare);
  }
  // At the opening size and the smallest height the window allows, with the
  // folder in, every setting and Compress are in view with nothing to scroll.
  problems.push(...(await fitCheck(win, [[720, 780], [720, 640]])).map((line) => 'with a folder in, ' + line));
  // The same after a run: while it works, when it is done, and when it failed,
  // the card sits under Compress (no tab of its own) and Compress stays in view.
  {
    const sizes = [[720, 780], [720, 640]];
    const rows = JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ name: `clip-${i + 1}.mp4`, state: i < 3 ? 'done' : i === 3 ? 'now' : 'waiting' })));
    for (const [state, code] of [
      ['working', `run.working({ what: 'Fitting', count: '4 of 6', fraction: 0.5, file: 'clip-4.mp4' }); run.queue(${rows});`],
      ['done', `run.done({ title: 'Done. 6 fitted.', detail: '48 MB to 24 MB in 9 seconds', where: 'Saved 6 files in Beach day (fitted)' });`],
      ['failed', `run.reset(); run.failed('The folder it was saving to is gone.');`],
    ]) {
      await win.webContents.executeJavaScript(`(() => { ${code} })()`);
      await new Promise((r) => setTimeout(r, 200));
      const card = await win.webContents.executeJavaScript(`(() => {
        const r = document.getElementById('run').getBoundingClientRect(), g = document.getElementById('go').getBoundingClientRect();
        return { tab: Boolean(document.querySelector('[data-value="k-run"], [id$="-k-run"]')), under: r.top >= g.bottom - 1 };
      })()`);
      if (card.tab) problems.push(`${state}: there is a run tab`);
      if (!card.under) problems.push(`${state}: the run card is not under Compress`);
      for (const line of await fitCheck(win, sizes)) problems.push(`${state}, with a folder in, ${line}`);
    }
    await win.webContents.executeJavaScript(`run.reset()`);
    await new Promise((r) => setTimeout(r, 200));
  }

  const many = await win.webContents.executeJavaScript(`(async () => { ${seen}
    await intake([${JSON.stringify(folder)}]);
    const out = {
      name: document.querySelector('#start .k-file-name').textContent,
      facts: document.querySelector('#start .k-file-facts').textContent,
      go: seen(document.getElementById('go')) && !document.getElementById('go').disabled,
    };
    const custom = document.getElementById('custom');
    custom.value = '0.1';
    custom.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('go').click();
    // nothing measured yet: the bar sweeps rather than sitting at nothing
    out.sweep = document.querySelector('#run .k-run-bar').classList.contains('unknown');
    await new Promise((r) => setTimeout(r, 50));
    out.working = document.querySelector('#run .k-run-what').textContent;
    for (let i = 0; i < 600 && document.getElementById('run').dataset.state === 'working'; i++) await new Promise((r) => setTimeout(r, 100));
    out.state = document.getElementById('run').dataset.state;
    out.rows = [...document.querySelectorAll('#run .k-run-queue li')].map((li) => [li.dataset.q, li.querySelector('.k-q-name').textContent, (li.querySelector('.k-q-note') || {}).textContent || '']);
    out.title = document.querySelector('#run .k-run-done-title').textContent;
    out.detail = document.querySelector('#run .k-run-done-detail').textContent;
    out.where = document.querySelector('#run .k-run-done-where').textContent;
    out.reveal = seen(document.getElementById('reveal'));
    out.revealText = document.getElementById('reveal').textContent;
    out.queueSeen = seen(document.querySelector('#run .k-run-queue'));
    await new Promise((r) => setTimeout(r, 500));
    { const r = document.getElementById('run').getBoundingClientRect(), g = document.getElementById('go').getBoundingClientRect();
      out.card = { under: r.top >= g.bottom - 1, inView: r.bottom <= innerHeight + 1, tab: Boolean(document.querySelector('[data-value="k-run"]')) }; }
    return out;
  })()`);
  const list = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map((f) => f.split(path.sep).join('/')).sort() : [];
  const results = folder + ' (fitted)';
  const made = list(results);
  const untouched = list(folder);
  if (many.name !== 'Beach day' || !/^1 video, 2 pictures, 1 it cannot read · \d+(\.\d)? (KB|MB)$/.test(many.facts)) problems.push(`a folder's file row is wrong: ${many.name} / ${many.facts}`);
  if (!many.go) problems.push('a folder in should bring in an enabled Compress');
  if (!many.sweep) problems.push('before anything is measured the bar should sweep (in progress), not sit at nothing');
  if (!/^Fitting 1 of 4$/.test(many.working)) problems.push('a batch run should say which file of how many: ' + many.working);
  if (many.state !== 'done') problems.push('the folder run did not finish: ' + many.state);
  const want = [
    ['done', 'clip.mp4', /^\d+(\.\d)? (KB|MB) to \d+ KB$/],
    ['done', 'still.png', /^\d+(\.\d)? (KB|MB) to \d+ KB$/],
    ['failed', 'notes.mp4', /^Not a video, picture or sound file Just Fits can read$/],
    ['done', 'tiny.png', /^Already small enough, copied in$/],
  ];
  const rowsOk = many.rows.length === 4 && want.every(([q, name, note], i) => many.rows[i][0] === q && many.rows[i][1] === name && note.test(many.rows[i][2]));
  if (!rowsOk || !many.queueSeen) problems.push('the queue rows are wrong: ' + JSON.stringify(many.rows));
  if (many.title !== 'Done. 2 fitted, 1 already small enough, 1 could not be read or fitted.') problems.push('the folder done line is wrong: ' + many.title);
  if (!many.card.under || !many.card.inView || many.card.tab) problems.push('after a folder run the done card should sit under Compress, wholly in view, with no run tab: ' + JSON.stringify(many.card));
  if (!/^\d+(\.\d)? (KB|MB) to \d+ KB in \d+ seconds?$/.test(many.detail)) problems.push('the folder detail line is wrong: ' + many.detail);
  // A folder's results go into a new folder beside it, named for what was
  // done, its subfolders mirrored and the folder itself untouched (decided
  // 2026-11-20); Show me the folder opens it.
  if (many.where !== 'Saved 3 files in Beach day (fitted)' || !many.reveal || many.revealText !== 'Show me the folder') problems.push(`the folder where line or Show me the folder is wrong: ${many.where} / ${many.reveal} / ${many.revealText}`);
  if (made.join(',') !== 'clip-fits.mp4,more,more/still-fits.jpg,tiny-fits.png') problems.push('the results folder should hold clip-fits.mp4, more/still-fits.jpg and tiny-fits.png: ' + made.join(', '));
  if (untouched.join(',') !== '._clip.mp4,clip.mp4,more,more/still.png,notes.mp4,old-fits.mp4,tiny.png') problems.push('the folder itself was changed: ' + untouched.join(', '));

  // The same folder again: a new results folder, never into the first; and
  // the setting shows only with a folder in, saying where they go.
  const again2 = await win.webContents.executeJavaScript(`(async () => { ${seen}
    document.getElementById('again').click();
    await intake([${JSON.stringify(folder)}]);
    const saveTab = document.getElementById('side-tabs-save');
    if (saveTab && saveTab.getBoundingClientRect().width > 0) saveTab.click();
    const out = { field: seen(document.getElementById('where-field')), hint: document.getElementById('where-hint').textContent, ticked: document.getElementById('beside').checked };
    document.getElementById('go').click();
    for (let i = 0; i < 600 && document.getElementById('run').dataset.state !== 'done'; i++) await new Promise((r) => setTimeout(r, 100));
    out.where = document.querySelector('#run .k-run-done-where').textContent;
    return out;
  })()`);
  if (!again2.field || again2.ticked || again2.hint !== 'Otherwise they go in a new folder beside it, Beach day (fitted), and the folder itself is left as it is.') problems.push('the Save next to the originals setting is wrong with a folder in: ' + JSON.stringify(again2));
  if (again2.where !== 'Saved 3 files in Beach day (fitted) 2' || list(results + ' 2').join(',') !== 'clip-fits.mp4,more,more/still-fits.jpg,tiny-fits.png') problems.push('a second run should go into Beach day (fitted) 2: ' + again2.where + ' / ' + list(results + ' 2').join(', '));

  // Save next to the originals instead: each result beside its original as
  // name-fits, as before; the choice is kept for next time.
  const beside = await win.webContents.executeJavaScript(`(async () => {
    document.getElementById('again').click();
    await intake([${JSON.stringify(folder)}]);
    const box = document.getElementById('beside');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    const hint = document.getElementById('where-hint').textContent;
    document.getElementById('go').click();
    for (let i = 0; i < 600 && document.getElementById('run').dataset.state !== 'done'; i++) await new Promise((r) => setTimeout(r, 100));
    const where = document.querySelector('#run .k-run-done-where').textContent;
    const reveal = document.getElementById('reveal').textContent;
    document.getElementById('again').click();
    const kept = settings.get('beside');
    settings.set('beside', false);
    return { hint, where, reveal, kept };
  })()`);
  const besideMade = list(folder);
  tidy(path.dirname(folder));
  if (beside.where !== 'Saved next to each original' || beside.reveal !== 'Show me the file' || !beside.kept || beside.hint !== 'Each one is saved beside its original, as name-fits.') problems.push('Save next to the originals is wrong: ' + JSON.stringify(beside));
  for (const f of ['clip-fits.mp4', 'more/still-fits.jpg']) if (!besideMade.includes(f)) problems.push(`${f} was not saved beside its original: ${besideMade.join(', ')}`);
  if (besideMade.includes('old-fits-fits.mp4') || besideMade.includes('notes-fits.mp4') || besideMade.includes('tiny-fits.png')) problems.push('an earlier result or an unreadable file was fitted: ' + besideMade.join(', '));

  const problemsBeforeCancel = problems.length;
  // Cancel stops a folder run at once (decided 2026-11-20): the video being
  // fitted is stopped, no half-written result is left, and nothing after it
  // starts. Start again first, so the run part is back to the start.
  await win.webContents.executeJavaScript(`document.getElementById('again').click()`);
  const folder2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-')), 'Stop me');
  fs.mkdirSync(folder2);
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-t', '90', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4000k', '-pix_fmt', 'yuv420p', path.join(folder2, 'a-long.mp4')]);
  for (const n of ['b.png', 'c.png']) execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200',
    '-frames:v', '1', path.join(folder2, n)]);
  const stop = await win.webContents.executeJavaScript(`(async () => {
    await intake([${JSON.stringify(folder2)}]);
    const custom = document.getElementById('custom');
    custom.value = '0.1';
    custom.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('go').click();
    await new Promise((r) => setTimeout(r, 400));
    const before = document.getElementById('run').dataset.state;
    const t0 = Date.now();
    document.getElementById('cancel').click();
    for (let i = 0; i < 100 && document.getElementById('run').dataset.state === 'working'; i++) await new Promise((r) => setTimeout(r, 50));
    return {
      before,
      ms: Date.now() - t0,
      state: document.getElementById('run').dataset.state,
      title: document.querySelector('#run .k-run-done-title').textContent,
      rows: [...document.querySelectorAll('#run .k-run-queue li')].map((li) => [li.dataset.q, li.querySelector('.k-q-name').textContent, (li.querySelector('.k-q-note') || {}).textContent || '']),
    };
  })()`);
  const left = fs.readdirSync(folder2).sort();
  const beside2 = fs.readdirSync(path.dirname(folder2)).sort();
  tidy(path.dirname(folder2));
  if (beside2.join(',') !== 'Stop me') problems.push('a stopped run left a results folder behind: ' + beside2.join(', '));
  if (stop.before !== 'working') problems.push('the long folder run had already ended before Cancel: ' + stop.before);
  if (stop.state !== 'done' || stop.ms > 3000) problems.push(`Cancel did not stop the folder run at once: ${stop.state} after ${stop.ms} ms`);
  if (stop.title !== 'Stopped. None of the 3 files were changed.') problems.push('the stopped line is wrong: ' + stop.title);
  // the video that was being fitted says it was stopped, not that it never started; the rest never started
  const rowsSay = stop.rows.map((r) => r[1] + ': ' + r[2]).join(' / ');
  if (!(stop.rows.length === 3 && stop.rows.every((r) => r[0] === 'waiting')) || rowsSay !== 'a-long.mp4: Stopped part way, nothing kept / b.png: Not started / c.png: Not started') problems.push('after Cancel the rows are wrong: ' + JSON.stringify(stop.rows));
  if (left.join(',') !== 'a-long.mp4,b.png,c.png') problems.push('Cancel left something behind: ' + left.join(', '));
  // Named in the output, so a reader of the log can see this case was run and how it went.
  console.log(`${problems.length === problemsBeforeCancel ? 'ok' : 'not ok'} - Cancel stops a folder run at once: the file being fitted is left as it was, nothing is kept half-written, no more are started`);

  // Windows and Linux pickers cannot take files and folders in one, so there
  // the start screen has Choose a folder; a Mac's picker takes both.
  const folderButton = await win.webContents.executeJavaScript(`(() => { const b = document.getElementById('browse-folder'); return b ? b.textContent : null; })()`);
  if (process.platform === 'darwin' ? folderButton !== null : folderButton !== 'Choose a folder') problems.push(`Choose a folder on ${process.platform}: ${folderButton}`);
  // Once a folder is in, the file row changes it the same two ways there
  // (Change file, Change folder), so a folder can be swapped for another
  // folder without Start again; a Mac keeps the one Change.
  const row = await win.webContents.executeJavaScript(`(() => {
    const seen = (n) => !!n && !!n.offsetParent;
    const c = document.getElementById('change'), f = document.getElementById('change-folder');
    return { change: seen(c) && c.textContent, folder: f ? seen(f) && f.textContent : null };
  })()`);
  if (process.platform === 'darwin' ? (row.change !== 'Change' || row.folder !== null) : (row.change !== 'Change file' || row.folder !== 'Change folder')) problems.push(`the file row's change buttons on ${process.platform}: ${JSON.stringify(row)}`);

  // A drop while a file is being fitted is refused: no veil is drawn for it
  // (the kit's `when`), so a drop is never taken and then ignored.
  const busyDrop = await win.webContents.executeJavaScript(`(async () => {
    const dt = new DataTransfer();
    dt.items.add(new File(['x'], 'made-up.mp4', { type: 'video/mp4' }));
    const veilOn = () => !document.querySelector('.k-veil').hidden;
    start.error('');
    busy = true;
    document.body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    const during = veilOn();
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 100));
    const out = { during, error: document.querySelector('#start .k-error').textContent };
    busy = false;
    document.body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    out.idle = veilOn();
    document.body.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
    return out;
  })()`);
  if (busyDrop.during) problems.push('the drag veil showed while a file was being fitted');
  if (!busyDrop.idle) problems.push('the drag veil did not come back once the run was over');
  if (busyDrop.error) problems.push('a drop during a run was taken: ' + busyDrop.error);

  // A failed card belonged to the old limit: changing the target clears it,
  // as it does a done card.
  const failedCard = await win.webContents.executeJavaScript(`(async () => {
    run.failed('Something went wrong');
    const before = document.getElementById('run').dataset.state;
    const select = document.getElementById('target');
    select.value = TARGETS[1].id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    select.value = TARGETS[0].id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { before, after: document.getElementById('run').dataset.state };
  })()`);
  if (failedCard.before !== 'failed' || failedCard.after !== 'idle') problems.push('a new target should clear a failed card: ' + JSON.stringify(failedCard));

  // The title strip: under the traffic lights on a Mac; on Windows and Linux
  // the app's own dark title bar, the system buttons' height, with the
  // window's name in it (the kit's frame, decided 2026-11-20).
  const strip = await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.titlebar'); const n = t && t.querySelector('.k-titlebar-name');
    return t ? { h: t.offsetHeight, name: n ? n.textContent : null, title: document.title, drag: getComputedStyle(t).webkitAppRegion || getComputedStyle(t).getPropertyValue('-webkit-app-region') } : null; })()`);
  if (process.platform === 'darwin') { if (!strip || strip.h !== 28 || strip.name !== null) problems.push(`the title strip on a Mac: ${JSON.stringify(strip)}`); }
  else if (!strip || strip.h !== 32 || strip.name !== strip.title || !strip.title) problems.push(`the title bar on ${process.platform}: ${JSON.stringify(strip)}`);

  // The window says a too-long video in the command line's words.
  const longDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  const longClip = path.join(longDir, 'long.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '3000k', '-pix_fmt', 'yuv420p', longClip]);
  const longRun = await win.webContents.executeJavaScript(`window.fits.fit(${JSON.stringify(longClip)}, 40000)`);
  tidy(longDir);
  if (!/^This is too long for \d+(\.\d)? (KB|MB): expect a small, blurry picture/.test(longRun.note || '')) problems.push('a too-long video should come back with the shared note: ' + JSON.stringify(longRun.note));

  // A sound file goes through the same queue and done screen as a video: it
  // comes in with the sound icon, its size and its length (no frame, no NaN),
  // is fitted to an m4a, and the card says how long it is and what it was
  // made at. No Just Zip line comes with it.
  const soundDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  const song = path.join(soundDir, 'song.wav');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=10', '-ac', '2', song]);
  const sound = await win.webContents.executeJavaScript(`(async () => { ${seen}
    const out = {};
    await take(${JSON.stringify(song)});
    out.icon = document.querySelector('#start .k-file-icon') ? document.querySelector('#start .k-file-icon').innerHTML : '';
    out.facts = document.querySelector('#start .k-file-facts').textContent;
    out.name = document.querySelector('#start .k-file-name').textContent;
    const h = document.getElementById('family-hint');
    out.hint = seen(h);
    const custom = document.getElementById('custom');
    custom.value = '0.3';
    custom.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('go').click();
    for (let i = 0; i < 300 && runState() !== 'done' && runState() !== 'failed'; i++) await new Promise((r) => setTimeout(r, 100));
    out.state = runState();
    out.title = (document.querySelector('#run .k-run-done-title') || {}).textContent || document.querySelector('#run').textContent;
    out.detail = (document.querySelector('#run .k-run-done-detail') || {}).textContent || '';
    out.where = (document.querySelector('#run .k-run-done-where') || {}).textContent || '';
    out.reveal = seen(document.getElementById('reveal'));
    again();
    return out;
  })()`);
  if (!/^\d+(\.\d)? (KB|MB) · 0:10$/.test(sound.facts) || sound.name !== 'song.wav') problems.push('a sound file row should show its size and length, saw: ' + sound.name + ' / ' + sound.facts);
  if (/NaN|undefined|null|x0|fps/.test(sound.facts + sound.detail)) problems.push('a sound file showed a frame or a broken number: ' + sound.facts + ' / ' + sound.detail);
  if (sound.hint) problems.push('a sound file came in with a family hint');
  if (sound.state !== 'done' || !/^Done\. .* to .*, \d+% smaller\.$/.test(sound.title)) problems.push('a sound file should reach done: ' + JSON.stringify(sound));
  if (!/^0:10 · \d+ kbps$/.test(sound.detail)) problems.push('the done card should give the length and the bitrate in kbps: ' + sound.detail);
  if (!/^Saved as song-fits\.m4a, next to the original in /.test(sound.where) || !sound.reveal) problems.push('the done card should name song-fits.m4a: ' + sound.where);
  if (!fs.existsSync(path.join(soundDir, 'song-fits.m4a'))) problems.push('no song-fits.m4a was written');
  console.log(`${sound.state === 'done' && /^0:10 · \d+ kbps$/.test(sound.detail) ? 'ok' : 'not ok'} - a sound file comes in with its length, is fitted to an m4a, and reaches done`);
  tidy(soundDir);

  // The Done card says where the output went, since there is no Save window.
  const where = await win.webContents.executeJavaScript(`[
    whereText('C:\\\\Users\\\\pnd\\\\Documents\\\\Desk\\\\long-fits.mp4'),
    whereText('C:\\\\long-fits.mp4'),
    whereText('/media/me/Movies/clip-fits.mp4'),
  ]`);
  const expected = [
    'Saved as long-fits.mp4, next to the original in C:\\Users\\pnd\\Documents\\Desk',
    'Saved as long-fits.mp4, next to the original in C:\\',
    'Saved as clip-fits.mp4, next to the original in /media/me/Movies',
  ];
  where.forEach((w, i) => { if (w !== expected[i]) problems.push(`Done card location: expected "${expected[i]}", saw "${w}"`); });

  // The language, picked through the footer. A page's own reload is a
  // navigation, which a window that cancels every will-navigate refuses, so
  // the kit has main reload the window instead (the bridge's reloadWindow).
  // The cancel is put on here the way a tool's main would, so this fails
  // wherever the switch still depends on the page reloading itself.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  const es = (() => { const w = {}; new Function('window', 'module', fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'strings.js'), 'utf8'))(w); return w.KitStrings; })().es;   // the built strings: every sentence the window says, the kit's shared ones too
  const spanish = es['Drop videos, pictures, sound or a folder here'];

  // Switching language keeps the person's work: the files, the target and a
  // typed size, Save next to the originals, and a finished result with where
  // it went, all put back in the new language, and the run counter carried on
  // (main still holds the last run's results folder). A folder run first, then
  // a single picture going the other way.
  const exec = (js) => win.webContents.executeJavaScript(js);
  const pick = async (code, back) => {
    const clicked = await exec(`(() => { const b = document.getElementById('language'); if (!b) return 'no language button'; b.click(); const m = document.querySelector('.k-menu [data-value="${code}"]'); if (!m) return 'no menu item ${code}'; m.click(); return 'ok'; })()`);
    if (clicked !== 'ok') throw new Error('picking ' + code + ': ' + clicked);
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const now = await exec(`document.documentElement.lang + '/' + document.getElementById('run').dataset.state + '/' + (typeof taken)`).catch(() => '');
      // the page is in the new language; what was kept is put back a moment after
      if (now.startsWith(code + '/') && now.endsWith('/object')) {
        if (!back) { await new Promise((r) => setTimeout(r, 2500)); return; }
        if (await exec(`document.getElementById('run').dataset.state === 'done'`)) return;
      }
    }
  };
  const look = () => exec(`(() => { const seen = (n) => !!n && !!n.offsetParent; return {
    lang: document.documentElement.lang,
    state: document.getElementById('run').dataset.state,
    row: (document.querySelector('#start .k-file-name') || {}).textContent || '',
    landed: seen(document.querySelector('#start .k-file')),
    target: document.getElementById('target').value,
    custom: document.getElementById('custom').value,
    beside: document.getElementById('beside').checked,
    runNo,
    title: (document.querySelector('#run .k-run-done-title') || {}).textContent || '',
    where: (document.querySelector('#run .k-run-done-where') || {}).textContent || '',
    reveal: seen(document.getElementById('reveal')) && document.getElementById('reveal').textContent,
    rows: [...document.querySelectorAll('#run .k-run-queue li')].map((li) => [li.dataset.q, li.querySelector('.k-q-name').textContent, (li.querySelector('.k-q-note') || {}).textContent || '']),
  }; })()`);
  const finish = `for (let i = 0; i < 600 && document.getElementById('run').dataset.state !== 'done'; i++) await new Promise((r) => setTimeout(r, 100));`;
  const keepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  const keepFolder = path.join(keepDir, 'Keep me');
  fs.mkdirSync(keepFolder);
  for (const n of ['a.png', 'b.png']) execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', path.join(keepFolder, n)]);
  const keepPic = path.join(keepDir, 'one.png');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', keepPic]);
  try {
    await exec(`window.localStorage.clear()`);
    // A folder, a target other than the first, a typed size, Save next to the
    // originals, run to the end.
    await exec(`(async () => {
      await intake([${JSON.stringify(keepFolder)}]);
      const select = document.getElementById('target');
      select.value = TARGETS[2].id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const custom = document.getElementById('custom');
      custom.value = '0.08';
      custom.dispatchEvent(new Event('input', { bubbles: true }));
      const box = document.getElementById('beside');
      box.checked = true;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('go').click();
      ${finish}
    })()`);
    const before = await look();
    const targetId = before.target;
    await pick('es', true);
    const afterEs = await look();
    const done = es['Done. {results}.'].split('{results}')[0];
    if (before.state !== 'done' || before.runNo < 1 || before.rows.length !== 2) problems.push('language switch setup (folder): ' + JSON.stringify(before));
    if (afterEs.lang !== 'es') problems.push('the folder switch did not land in Spanish: ' + afterEs.lang);
    if (!afterEs.landed || afterEs.row !== 'Keep me') problems.push('after a language switch the folder is not in the file row: ' + JSON.stringify(afterEs.row));
    if (afterEs.target !== targetId || afterEs.custom !== '0.08' || !afterEs.beside) problems.push('after a language switch the target, typed size or Save next to the originals is lost: ' + JSON.stringify([afterEs.target, afterEs.custom, afterEs.beside]));
    if (afterEs.state !== 'done' || !afterEs.title.startsWith(done) || afterEs.where !== es['Saved next to each original'] || afterEs.reveal !== es['Show me the file']) problems.push('after a language switch the result card is not back in Spanish: ' + JSON.stringify([afterEs.state, afterEs.title, afterEs.where, afterEs.reveal]));
    if (afterEs.rows.length !== 2 || afterEs.rows.some((r) => r[0] !== 'done' || !r[2])) problems.push('after a language switch the queue is not back: ' + JSON.stringify(afterEs.rows));
    if (afterEs.runNo !== before.runNo) problems.push(`the run counter restarted across the switch: ${before.runNo} then ${afterEs.runNo}`);

    // One picture the other way, to English; a file that has gone is left out.
    await exec(`(async () => {
      document.getElementById('again').click();
      await intake([${JSON.stringify(keepPic)}]);
      const custom = document.getElementById('custom');
      custom.value = '0.08';
      custom.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('go').click();
      ${finish}
    })()`);
    const one = await look();
    await pick('en', true);
    const oneEn = await look();
    if (one.state !== 'done') problems.push('language switch setup (picture): ' + JSON.stringify(one));
    if (oneEn.lang !== 'en' || !oneEn.landed || oneEn.row !== 'one.png' || oneEn.custom !== '0.08') problems.push('after a language switch the picture or its size is lost: ' + JSON.stringify([oneEn.lang, oneEn.row, oneEn.custom]));
    if (oneEn.state !== 'done' || !/^Done\. /.test(oneEn.title) || !/^Saved as one-fits\.jpg, next to the original in /.test(oneEn.where) || oneEn.reveal !== 'Show me the file') problems.push('after a language switch the picture result is not back: ' + JSON.stringify([oneEn.state, oneEn.title, oneEn.where, oneEn.reveal]));
    // Show me the file still works: the path is the one main reported.
    const shownPath = await exec(`made`);
    if (!shownPath || !/one-fits\.jpg$/.test(shownPath) || !fs.existsSync(shownPath)) problems.push('after a language switch Show me the file has no file to show: ' + shownPath);

    // Gone since: the picture is deleted, then the switch; the start screen.
    fs.rmSync(keepPic);
    await pick('es');
    const gone = await look();
    if (gone.landed || gone.state !== 'idle') problems.push('a file that has gone should leave the start screen after a switch: ' + JSON.stringify([gone.landed, gone.state]));

    // A file that was refused keeps its message across a switch, said again in the new language.
    const notMedia = path.join(keepDir, 'notes.txt');
    fs.writeFileSync(notMedia, 'not a picture or a video');
    const refusal = () => exec(`(document.querySelector('#start .k-error') || {}).textContent || ''`);
    await exec(`intake([${JSON.stringify(notMedia)}])`);
    await new Promise((r) => setTimeout(r, 800));
    const refusedEs = await refusal();
    await pick('en');
    const refusedEn = await refusal();
    if (!refusedEs) problems.push('refusal setup: no message for a file that is not media');
    if (!refusedEn || refusedEn === refusedEs) problems.push('a refused file lost its message across a language switch: ' + JSON.stringify([refusedEs, refusedEn]));
  } catch (err) {
    problems.push('language switch keeps the work: ' + (err && err.stack || err));
  } finally {
    await exec(`window.localStorage.clear()`).catch(() => {});
    tidy(keepDir);
  }
  // An empty file and a half-copied one are called so, as the command line does.
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  try {
    const empty = path.join(badDir, 'empty.mp4');
    const half = path.join(badDir, 'half.jpg');
    fs.writeFileSync(empty, '');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', half]);
    fs.truncateSync(half, Math.floor(fs.statSync(half).size * 0.3));
    const said = await exec(`Promise.all(${JSON.stringify([empty, half])}.map(async (f) => (await window.fits.probe(f)).message))`);
    const rows = await exec(`(async () => { await intake(${JSON.stringify([empty, half])}); document.getElementById('go').click();
      for (let i = 0; i < 100 && document.getElementById('run').dataset.state === 'working'; i++) await new Promise((r) => setTimeout(r, 100));
      return [...document.querySelectorAll('#run .k-run-queue li')].map((li) => li.querySelector('.k-q-name').textContent + ': ' + li.querySelector('.k-q-note').textContent).sort(); })()`);
    if (said[0] !== 'empty.mp4 is empty.' || said[1] !== 'half.jpg is damaged or incomplete: the file stops part way.') problems.push('an empty or half-copied file should be called so: ' + JSON.stringify(said));
    if (rows.join('|') !== 'empty.mp4: Empty|half.jpg: Damaged or incomplete') problems.push('the queue should call them so too: ' + JSON.stringify(rows));
  } catch (err) {
    problems.push('damaged files: ' + (err && err.stack || err));
  } finally {
    tidy(badDir);
  }

  // A result the window makes, and a file it copies in as it is, take the
  // source's dates.
  const datesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  try {
    const folder = path.join(datesDir, 'Old');
    fs.mkdirSync(folder);
    const made = new Date('2019-01-02T12:00:00Z');
    const changed = new Date('2020-03-04T12:00:00Z');
    for (const [name, size] of [['big.png', '1600x1200'], ['small.png', '160x120']]) {
      const file = path.join(folder, name);
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}`, '-frames:v', '1', file]);
      fs.utimesSync(file, made, made);
      fs.utimesSync(file, changed, changed);
    }
    await exec(`(async () => {
      await intake([${JSON.stringify(folder)}]);
      const custom = document.getElementById('custom');
      custom.value = '0.1';
      custom.dispatchEvent(new Event('input', { bubbles: true }));
      const box = document.getElementById('beside');
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('go').click();
      ${finish}
    })()`);
    for (const name of ['big-fits.jpg', 'small-fits.png']) {
      const st = fs.statSync(path.join(datesDir, 'Old (fitted)', name));
      const wrong = st.mtime.toISOString() !== changed.toISOString() || (process.platform === 'darwin' && st.birthtime.toISOString() !== made.toISOString());
      if (wrong) problems.push(`${name} did not take its source's dates: created ${st.birthtime.toISOString()}, modified ${st.mtime.toISOString()}`);
    }
  } catch (err) {
    problems.push('dates: ' + (err && err.stack || err));
  } finally {
    await exec(`window.localStorage.clear()`).catch(() => {});
    tidy(datesDir);
  }

  // Several files at once say each file's notes under its row, the same ones
  // as one file's done card and the command line, and keep them across a
  // language switch.
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-'));
  try {
    const at = (n) => path.join(notesDir, n);
    const q = (...args) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    const lavfi = (src) => ['-f', 'lavfi', '-i', src];
    q(...lavfi('testsrc2=size=300x300'), '-frames:v', '1', at('cover.jpg'));
    q(...lavfi('anoisesrc=d=30:c=pink:a=0.5'), '-i', at('cover.jpg'), '-map', '0:a', '-map', '1:v', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '192k', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic', at('song.mp3'));
    q(...lavfi('testsrc2=size=1280x720:rate=30:duration=4'), '-c:v', 'libx264', '-b:v', '4000k', '-pix_fmt', 'yuv420p', '-metadata', 'location=+10.0000+020.0000/', '-metadata', 'title=Somewhere', at('tagged.mp4'));
    q(...lavfi('testsrc2=size=160x120'), '-frames:v', '1', at('small.png'));
    fs.rmSync(at('cover.jpg'));
    await exec(`(async () => {
      await intake(${JSON.stringify([at('song.mp3'), at('tagged.mp4'), at('small.png')])});
      const custom = document.getElementById('custom');
      custom.value = '0.1';
      custom.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('go').click();
      ${finish}
    })()`);
    const under = () => exec(`[...document.querySelectorAll('#run .k-run-queue li')].map((li) => {
      const more = li.querySelector('.q-more');
      const name = li.querySelector('.k-q-name').getBoundingClientRect();
      return !more ? '' : more.getBoundingClientRect().top >= name.bottom - 1 && more.scrollWidth <= more.clientWidth + 1 ? more.textContent : 'not under the row: ' + more.textContent;
    })`);
    const rows = await under();
    // The treble left depends on the ffmpeg; the command line test holds that note to a sound every one cuts.
    if (!/^The cover picture was left out\. The sound went from 2 channels to 1\.( The sound is muffled: much of the treble was lost\.)?$/.test(rows[1]) || !/Kept from the original: location, title\.$/.test(rows[2]) || rows[0] !== '') problems.push('several files should say each file\'s notes under its row: ' + JSON.stringify(rows));
    await pick('es', true);
    await pick('en', true);
    const back = await under();
    if (JSON.stringify(back) !== JSON.stringify(rows)) problems.push('the notes under the rows are gone after a language switch: ' + JSON.stringify(back));
    await exec(`(async () => { await take(${JSON.stringify(at('tagged.mp4'))}); document.getElementById('go').click(); ${finish} })()`);
    const one = await exec(`document.querySelector('#run .k-run-done-where').textContent`);
    if (!/Kept from the original: location, title\. Saved as /.test(one)) problems.push('one file\'s done card should name what was kept from the original: ' + one);
  } catch (err) {
    problems.push('notes under the rows: ' + (err && err.stack || err));
  } finally {
    await exec(`window.localStorage.clear()`).catch(() => {});
    tidy(notesDir);
  }

  // Your turn in a flow (CONTRACT.md section 13). The belt opens the window with --belt-turn <handoff.json>:
  // a handoff that is not understood leaves the start screen alone; a good one loads the files as if
  // dropped and shows the bar; the results land in the flow's folder (a file already small enough is
  // passed on too) and nothing is written beside the originals; Done writes the done file with the
  // outputs, Skip writes skipped; the bar costs the window nothing.
  {
    const belt = require('../src/main.cjs').turn();
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-turn-')));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (code) => win.webContents.executeJavaScript(code);
    const until = async (code, ms = 20000) => { for (let n = 0; n < ms / 100; n++) { if (await js(code)) return true; await wait(100); } return false; };
    const run = path.join(root, 'run');
    const input = path.join(root, 'in');
    const flow = (what) => problems.push('turn: ' + what);
    const handoff = (n, files, extra = {}) => {
      const work = path.join(run, `turn-${n}`);
      fs.mkdirSync(work, { recursive: true });
      const h = { schema: 'ponderdev.turn/1', flow: 'Send the photos', step: n, of: 4, tool: 'justfits', files, address: null, args: [],
        workDir: work, done: path.join(run, `turn-${n}.done.json`), rest: [{ tool: 'justzip', mode: 'auto' }, { tool: 'justjpeg', mode: 'turn' }], ...extra };
      const file = path.join(run, `turn-${n}.json`);
      fs.writeFileSync(file, JSON.stringify(h));
      return { h, file };
    };
    const reopen = async () => { await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html')); await wait(900); };
    const bar = () => js(`(() => { const b = document.querySelector('.k-turn'); if (!b || b.hidden) return null;
      return { where: b.querySelector('.k-turn-where').textContent, next: b.querySelector('.k-turn-next').textContent,
        done: b.querySelector('.k-turn-done').disabled, actions: !b.querySelector('.k-turn-actions').hidden,
        high: Math.round(b.getBoundingClientRect().height) }; })()`);
    try {
      fs.mkdirSync(input, { recursive: true });
      const big = path.join(input, 'big.png');
      const small = path.join(input, 'small.png');
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', big]);
      fs.writeFileSync(small, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
      const originals = fs.readdirSync(input).sort().join();
      const bridgeTurn = await js("(() => { const t = window.fits.turn; return t ? Object.keys(t).sort().join(',') + ':' + Object.values(t).every((f) => typeof f === 'function') : null; })()");
      if (bridgeTurn !== 'answer,current,onTurn:true') flow('the bridge\'s turn is not answer, current and onTurn: ' + bridgeTurn);

      // 1. Not understood: the app starts as it always did.
      const bad = handoff(1, [big], { schema: 'ponderdev.turn/9' });
      if (belt.take(['app', '--belt-turn', bad.file])) flow('a handoff with another schema was taken');
      if (belt.take(['app', '--belt-turn', path.join(run, 'nothing.json')])) flow('a handoff that is not there was taken');
      if (belt.take(['app', '--belt-turn'])) flow('a flag with no file was taken');
      await reopen();
      if (await bar()) flow('a handoff that was not understood still showed the bar');
      if (await js(`document.getElementById('start').classList.contains('landed')`)) flow('a handoff that was not understood did not leave the start screen');

      // 2. A good one: two files loaded as if dropped, the bar says where this is.
      const one = handoff(2, [big, small]);
      if (!belt.take(['app', '--belt-turn', one.file])) flow('a good handoff was refused');
      await reopen();
      if (!(await until(`document.getElementById('start').classList.contains('landed')`))) flow('the handed files did not land');
      if (await js(`document.querySelector('#start .k-file-name').textContent`) !== '2 files') flow('the handed files landed as ' + await js(`document.querySelector('#start .k-file-name').textContent`));
      let b = await bar();
      if (!b || b.where !== 'Step 2 of 4 in Send the photos' || b.next !== 'Next: Just Zip, then 1 more step') flow('the bar says ' + JSON.stringify(b));
      if (b && (!b.done || !b.actions)) flow('Done was awake before there was a result: ' + JSON.stringify(b));
      if (b && b.high > 40) flow('the bar is ' + b.high + ' pixels tall, it should be one slim strip');
      if (await js(`['where-field', 'where-file'].some((id) => !document.getElementById(id).hidden)`)) flow('in a flow the next-to-the-original lines still showed');
      // the bar costs the window nothing, at both sizes and at its narrowest
      for (const line of await fitCheck(win, [[720, 780], [720, 640]])) problems.push('in a flow, ' + line);
      {
        const least = win.getMinimumSize();
        win.setMinimumSize(320, 320);
        try { problems.push(...(await fitCheck(win, [[least[0], least[1]]])).filter((l) => /flow bar/.test(l)).map((l) => `in a flow (smallest): ${l}`)); } finally { win.setMinimumSize(...least); }
      }
      // a small limit, so the picture has to be fitted; the small one is passed on as it is
      await js(`(() => { const c = document.getElementById('custom'); c.value = '0.05'; c.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('go').click(); })()`);
      if (!(await until(`document.getElementById('run').dataset.state === 'done' || document.getElementById('run').dataset.state === 'failed'`, 60000))) flow('the run did not finish');
      const made = fs.readdirSync(one.h.workDir).sort();
      if (made.length !== 2 || !made.every((f) => /-fits\./.test(f))) flow('the flow\'s folder holds ' + JSON.stringify(made));
      if (fs.readdirSync(input).sort().join() !== originals) flow('something was written beside the originals: ' + fs.readdirSync(input).join());
      b = await bar();
      if (!b || b.done) flow('Done did not wake up after the run: ' + JSON.stringify(b));
      if (fs.existsSync(one.h.done)) flow('the done file was written before Done was pressed');
      await js(`document.querySelector('.k-turn-done').click()`);
      if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`, 10000))) flow('the bar did not say the flow carries on');
      const o = fs.existsSync(one.h.done) ? JSON.parse(fs.readFileSync(one.h.done, 'utf8')) : null;
      if (!o || o.schema !== 'ponderdev.turn-done/1' || o.status !== 'done' || o.outputs.length !== 2 || !o.outputs.every((f) => f.startsWith(one.h.workDir + path.sep))) flow('the done file says ' + JSON.stringify(o));
      if (fs.readdirSync(run).some((f) => f.endsWith('.tmp'))) flow('a .tmp file was left by the done file');
      if (belt.active) flow('the turn is still open after Done');

      // 3. One file, and Skip: nothing carried, nothing left in the folder.
      const two = handoff(3, [small]);
      if (!belt.take(['app', '--belt-turn', two.file])) flow('the second handoff was refused');
      await reopen();
      if (!(await until(`document.getElementById('start').classList.contains('landed')`))) flow('the single handed file did not land');
      b = await bar();
      if (!b || b.where !== 'Step 3 of 4 in Send the photos') flow('the second bar says ' + JSON.stringify(b));
      // a single file already small enough is still passed on, into the flow's folder
      await js(`document.getElementById('go').click()`);
      if (!(await until(`document.getElementById('run').dataset.state === 'done'`, 30000))) flow('the single run did not finish');
      if (fs.readdirSync(two.h.workDir).length !== 1) flow('a file already small enough was not passed on into the flow\'s folder: ' + JSON.stringify(fs.readdirSync(two.h.workDir)));
      b = await bar();
      if (!b || b.done) flow('Done did not wake up for a file passed on as it was: ' + JSON.stringify(b));
      for (const f of fs.readdirSync(two.h.workDir)) fs.rmSync(path.join(two.h.workDir, f));
      await js(`document.querySelector('.k-turn-skip').click()`);
      if (!(await until(`/carries on/.test(document.querySelector('.k-turn-next').textContent)`, 10000))) flow('Skip did not say the flow carries on');
      const sk = fs.existsSync(two.h.done) ? JSON.parse(fs.readFileSync(two.h.done, 'utf8')) : null;
      if (!sk || sk.status !== 'skipped' || sk.outputs.length) flow('Skip wrote ' + JSON.stringify(sk));
    } catch (err) {
      flow(err.stack || String(err));
    } finally {
      tidy(root);
    }
  }
  try {
    await win.webContents.executeJavaScript(`window.localStorage.clear()`);
    await win.webContents.executeJavaScript(`document.getElementById('language').click()`);
    await win.webContents.executeJavaScript(`document.querySelector('.k-menu [data-value="es"]').click()`);
    let said = null;
    for (let i = 0; i < 50 && said !== spanish; i++) {
      await new Promise((r) => setTimeout(r, 100));
      said = await win.webContents.executeJavaScript(`(document.querySelector('#start .k-zone-say') || {}).textContent`).catch(() => null);
    }
    if (said !== spanish) problems.push('picking Español in the footer did not change the window: it still says ' + JSON.stringify(said));
    const lang = await win.webContents.executeJavaScript(`document.documentElement.lang`).catch(() => null);
    if (lang !== 'es') problems.push('the page language after the switch is ' + lang);
  } catch (err) {
    problems.push('language switch: ' + (err && err.stack || err));
  } finally {
    await win.webContents.executeJavaScript(`window.localStorage.clear()`).catch(() => {});
  }

  // The app ending while a file is being fitted ends ffmpeg and leaves nothing
  // half done. Last, since nothing can be fitted after it.
  const quitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justfits-window-quit-'));
  try {
    const clip = path.join(quitDir, 'slow.mp4');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', clip]);
    const logs = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`justfits-${process.pid}-`));
    // Which ffmpegs have this test's clip open (no pgrep on Windows).
    const encoders = () => { try { return execFileSync('pgrep', ['-f', path.basename(quitDir)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number); } catch { return []; } };
    await win.webContents.executeJavaScript(`void window.fits.fit(${JSON.stringify(clip)}, 8e6)`);
    for (let i = 0; i < 100 && !logs().length; i++) await new Promise((r) => setTimeout(r, 100));
    const had = logs().length;
    app.emit('will-quit', { preventDefault() {} });
    await new Promise((r) => setTimeout(r, 500));
    const left = process.platform === 'win32' ? [] : encoders();
    if (!had) problems.push('quitting setup: the encode had not started');
    if (left.length || logs().length || fs.readdirSync(quitDir).join() !== 'slow.mp4') problems.push(`quitting mid-run left ffmpeg ${left.join(' ') || 'ended'}, logs ${logs().join(' ') || 'none'}, files ${fs.readdirSync(quitDir).join(' ')}`);
    for (const pid of left) process.kill(pid, 'SIGKILL');   // started by this test
  } catch (err) {
    problems.push('quitting mid-run: ' + (err && err.stack || err));
  } finally {
    tidy(quitDir);
  }

  if (shot) {
    fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
  }

  console.log(problems.length ? 'PROBLEMS:\n  ' + problems.join('\n  ') : 'window ok: ' + JSON.stringify(checks));
  app.exit(problems.length ? 1 : 0);
});

setTimeout(() => { console.error('timed out'); app.exit(2); }, 150000);
