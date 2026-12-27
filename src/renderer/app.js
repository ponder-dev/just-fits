'use strict';

/* The window. Holds no logic worth testing: the decisions live in plan.js.
   The start screen, the file row, the run part and the footer come from the
   kit (kit/kit.js); this file fills them with Just Fits' own words.

   Every word it shows goes through the kit's language (Kit.t and Kit.tn, the
   English sentence as the key), and what it hands the kit's parts is already
   translated: the kit does not translate what it is given. What main sends
   (the targets, a probe's reason, the progress stage, a length note) comes
   translated from main, which has the same language. ffmpeg's own lines are
   shown as ffmpeg wrote them. Sizes (10 MB, 1.5 GB), a frame size (1280x720)
   and a frame rate (30fps) are left as they are. */

const MB = 1000 * 1000;

const el = (id) => document.getElementById(id);

// The language first, before anything shows a word: main is told it, so what
// it sends the window is in it too.
Kit.languages({ tell: window.fits.language, mistake: window.fits.translationMistake, busy: () => busy, reload: window.fits.reloadWindow, keep: () => keepForSwitch() });
const { t, tn } = Kit;

// A whole percent, written the way the window's language writes one ("50 %"
// in French, "50%" in English).
const percent = (fraction) => Kit.num(Math.round(fraction * 100) / 100, { style: 'percent' });

// The strip at the top is room for the Mac's traffic lights, which sit over the
// page. Windows and Linux have a native title bar of their own, so there it
// would only be an empty band under it.
let chosen = null;      // the file being worked on
let targetBytes = 10 * MB;
let busy = false;
let made = null;        // the file the last run saved, for "Show me the file"
let batch = null;       // several files or a folder, instead of chosen (see take below)
let runNo = 0;          // each press of Compress on a batch, so main picks a folder's results folder once per run

// A folder's results go into a new folder beside it ("Holiday (fitted)")
// unless Save next to the originals instead is ticked (decided 2026-11-20).
const settings = Kit.store('justfits', { beside: false, carry: {} });

// What is on screen, as plain data: the paths that came in, the last result
// card drawn (shown), and the paths as they were taken (taken). Kept across a
// language switch (see the end of this file), where the page is rebuilt.
let taken = null;
let shown = null;

function human(bytes) {
  if (bytes >= 1000 * MB) return trim(bytes / 1000 / MB) + ' GB';
  if (bytes >= MB) return trim(bytes / MB) + ' MB';
  return Math.max(1, Math.round(bytes / 1000)) + ' KB';
}

// 10 rather than 10.0, but 9.5 rather than 10.
function trim(n) {
  return n.toFixed(n >= 100 ? 0 : 1).replace(/\.0$/, '');
}

function clock(seconds) {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* --- the parts ---------------------------------------------------------- */

async function choose() {
  const picked = await window.fits.pickFile();
  if (picked && picked.length) intake(picked);
}

// Windows and Linux pickers take files or folders, never both in one, so
// there a folder has a button of its own. A Mac's picker takes either.
async function chooseFolder() {
  const picked = await window.fits.pickFolder();
  if (picked && picked.length) intake(picked);
}

// Option A: nothing but the drop zone until a file is in.
const start = Kit.start(el('start'), {
  name: 'Just Fits',
  version: window.fits.version,
  line: t('Makes a file small enough to send.'),
  icon: 'video',
  say: t('Drop videos, pictures, sound or a folder here'),
  choose: t('Choose a file'),
  takes: t('A video, picture or sound file, or several, or a folder of them'),
  onChoose: choose,
  also: window.fits.folderButton ? { label: t('Choose a folder'), onClick: chooseFolder, change: t('Change folder') } : null,
  // Copy skill puts the app's own SKILL.md on the clipboard; What's this?
  // says what a skill is, with How it works opening the page through main.
  skill: {
    copy: () => window.fits.skillText(),
    about: () => window.fits.openHowItWorks(),
  },
  // No onDrop here: the veil takes a drop anywhere in the window, the drop
  // zone included, so a drop on the zone is not taken twice.
});
start.buttons.choose.id = 'browse';
start.buttons.change.id = 'change';
if (start.buttons.also) start.buttons.also.id = 'browse-folder';
if (start.buttons.changeAlso) start.buttons.changeAlso.id = 'change-folder';

const run = Kit.run(el('run'), {
  onCancel: () => cancel(),
  onReveal: () => { if (made) window.fits.reveal(made); },
  onAgain: () => again(),
  onRetry: () => (batch ? compressMany() : compress()),
});
// The run's card sits under Compress, as it always has (no tab of its own):
// inView() scrolls it into sight when a run starts and when it ends, since a
// short window would otherwise leave progress and the result below the fold.
// A long queue of results scrolls in its own box (the kit marks it).
run.buttons.cancel.id = 'cancel';
run.buttons.reveal.id = 'reveal';
run.buttons.again.id = 'again';
run.buttons.retry.id = 'retry';

const veil = Kit.veil({
  say: t('Drop videos, pictures, sound or a folder'),
  icon: 'video',
  // While a file is being fitted a drop is refused: no veil, and the pointer
  // shows it will not be taken, rather than a drop that does nothing.
  when: () => !busy,
  onDrop: (files) => {
    if (files.length) intake(files.map((f) => (window.fits.pathFor ? window.fits.pathFor(f) : f.path)));
  },
});
// Without a veil handler of its own, a drop outside the page's own targets
// would have the window navigate to the file.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

Kit.footer(el('footer'), {
  onSite: () => window.fits.openSite(),
  onLicences: () => window.fits.openLicences(),
});

// A sibling tool for what Just Fits does not do: Just Zip for files
// it cannot shrink, Just JPEG for a HEIC picture. One line, never in the way.
const familyHint = Kit.hint(el('family-hint'), { open: (id) => window.fits.openSibling(id) });
const MEDIA = ['video', 'picture', 'heic', 'audio'];
const notMedia = (name) => !MEDIA.includes(Kit.kindOf(name));

// One plain panel when the settings fit, tabs when they do not (Kit.tabs),
// so none sits under a scroll. The kit measures and decides; the tool only
// says which tab it was on.
const SIDE_TABS = [['target', t('Target')], ['size', t('Size')], ['save', t('Save')]];
let sideTab = 'target';
const sideTabs = Kit.tabs(el('side-tabs'), SIDE_TABS, {
  value: sideTab,
  onChange: (v) => { sideTab = v; },
  panels: { target: el('panel-target'), size: el('panel-size'), save: el('panel-save') },
});

const runState = () => el('run').dataset.state;

// The estimate above the main button is for before a run; once the button is
// pressed the run part says what is happening instead.
function note() {
  el('aim').textContent = runState() === 'idle' ? t('Aiming for {size}', { size: human(targetBytes) }) : '';
}

function veilSay() {
  veil.say(batch ? t('Drop to use these instead') : chosen ? t('Drop to use this file instead') : t('Drop videos, pictures, sound or a folder'));
}

/* --- target picking ----------------------------------------------------- */

let TARGETS = [];

async function drawTargets() {
  TARGETS = await window.fits.targets();
  const select = el('target');
  // Built as elements rather than HTML: the labels come in the window's
  // language, and a translation may hold a character HTML would read.
  select.replaceChildren();
  let group = null;
  for (const target of TARGETS) {
    if (!group || group.label !== target.group) {
      group = document.createElement('optgroup');
      group.label = target.group;
      select.append(group);
    }
    const size = target.bytes >= 1000 * MB ? `${target.bytes / 1000 / MB}GB` : `${Math.round(target.bytes / MB)}MB`;
    const option = document.createElement('option');
    option.value = target.id;
    option.textContent = `${target.label} \u00b7 ${size}`;
    group.append(option);
  }
  select.value = TARGETS[0].id;
  useTarget(TARGETS[0]);
}

// The done card was for the old limit, and kept saying so beside the new one.
// A failed card goes the same way: its reason belonged to the old limit.
function dropDone() {
  if (!busy && (runState() === 'done' || runState() === 'failed')) run.reset();
}

function useTarget(target) {
  dropDone();
  targetBytes = target.bytes;
  el('why').textContent = target.note || '';
  note();
}

el('target').addEventListener('change', (e) => {
  const target = TARGETS.find((x) => x.id === e.target.value);
  if (!target || busy) return;
  el('custom').value = '';
  useTarget(target);
});

el('custom').addEventListener('input', (e) => {
  const mb = Number(e.target.value);
  if (!(mb > 0)) {
    // Cleared or nonsense: fall back to what the dropdown shows, rather than
    // quietly keeping the last custom size while the dropdown says otherwise.
    const target = TARGETS.find((x) => x.id === el('target').value);
    if (target) useTarget(target);
    return;
  }
  dropDone();
  targetBytes = mb * MB;
  el('why').textContent = '';
  note();
});

/* --- your turn in a flow ------------------------------------------------- */

// Opened by a flow for one step: handed-in files take the dropped-file path (intake), a bar says
// where this is, and Done and Skip answer (the kit's turn part). In a flow the results go into the
// flow's own folder (main makes sure of it, whatever beside says). Outside a flow it does nothing.
let flowDir = null;
const belt = Kit.turn({
  bridge: window.fits.turn,
  onFiles: (paths, admitted, info) => {
    if (info && info.workDir) flowDir = info.workDir;
    intake(paths);
  },
});

/* --- picking a file ----------------------------------------------------- */

// Whatever came in, by the picker or a drop: one file goes the way it always
// has (take), and several files or a folder become a batch (takeMany).
// What was last given to intake, and, when it was refused, the same list kept
// so a language switch can ask again and say the refusal in the new language.
let attempt = null;
let refused = null;
async function intake(paths) {
  if (busy) return;
  paths = paths.filter(Boolean);
  attempt = paths;
  // No path at all (a drop from somewhere that is not a file on disk): take
  // says so in its own words.
  if (!paths.length) return take('');
  const g = await window.fits.gather(paths);
  taken = paths;
  refused = null;
  if (g.single) return take(paths[0]);
  return takeMany(paths, g);
}

async function take(filePath) {
  if (busy) return;
  start.error('');
  familyHint.clear();
  run.reset();
  made = null;
  batch = null;
  whereField(null);

  // A drop that carries no path (dragged from somewhere that is not a real
  // file on disk) would otherwise surface ffprobe's ": No such file" with no name.
  const r = filePath
    ? await window.fits.probe(filePath)
    : { ok: false, message: t('Could not tell where that file is. Try "Choose a file" instead.') };
  if (!r.ok) {
    chosen = null;
    taken = null;
    refused = attempt;
    // Back to the start, so the previous file's name is not left beside an
    // error about another; the reason goes under the drop zone.
    start.reset();
    note();
    veilSay();
    start.error(r.message);
    // Read but not a video or picture (a PDF, a document, anything else): Just
    // Zip sends it as it is. Not for a file that is gone or cannot be opened.
    if (r.code === 'unreadable' && notMedia(filePath)) {
      familyHint.show('justzip', t('Just Fits shrinks videos, pictures and sound. To send this as it is, Just Zip packs it into one file.'));
    }
    el('start').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }

  chosen = { path: filePath, info: r.info };
  // A HEIC fits like any picture; this only says Just JPEG is there for one.
  if (Kit.kindOf(filePath) === 'heic') familyHint.show('justjpeg', t('Need it as a JPEG instead?'));
  start.landed({
    name: filePath.split(/[\\/]/).pop(),
    icon: r.info.kind === 'image' ? 'photo' : r.info.kind === 'audio' ? 'audio' : 'video',
    facts: [
      human(r.info.bytes),
      r.info.width && `${r.info.width}x${r.info.height}`,
      (r.info.kind === 'video' || r.info.kind === 'audio') && r.info.durationSec && clock(r.info.durationSec),
      r.info.kind === 'video' && `${Math.round(r.info.fps)}fps`,
      r.info.kind === 'video' && (r.info.hasAudio ? t('with sound') : t('silent')),
    ].filter(Boolean).join(' · '),
  });
  el('go').disabled = false;
  note();
  veilSay();
}

// Several files or a folder. Each is probed first, so the file row can say
// what came in and the run knows which ones it cannot read before it starts.
async function takeMany(paths, g) {
  if (busy) return;
  start.error('');
  familyHint.clear();
  run.reset();
  made = null;
  chosen = null;
  batch = null;
  whereField(null);
  const label = paths.length === 1 && g.folders === 1 ? paths[0].replace(/[\\/]+$/, '').split(/[\\/]/).pop() : tn(g.files.length, '{n} file', '{n} files');
  // Some of them are not videos or pictures (in a folder, or named): the media
  // ones are fitted as ever, and Just Zip sends the lot as one file.
  const zipHint = () => familyHint.show('justzip', t('To send them as one file, try Just Zip.'));
  if (!g.files.length) {
    taken = null;
    refused = attempt;
    start.reset();
    note();
    veilSay();
    start.error(g.missing.length
      ? t('Could not find {name}. It may have been moved or deleted.', { name: g.missing[0].split(/[\\/]/).pop() })
      : t('There are no videos or pictures in {name}.', { name: label }));
    if (g.others) zipHint();
    return;
  }

  // A few at a time: a folder of hundreds should not wait on each in turn.
  const items = g.files.map((f) => ({ path: f.path, name: f.name, bytes: f.bytes, from: f.from, info: null, message: '', code: '' }));
  for (let i = 0; i < items.length; i += 4) {
    await Promise.all(items.slice(i, i + 4).map(async (it) => {
      const r = await window.fits.probe(it.path);
      if (r.ok) it.info = r.info; else { it.message = r.message; it.code = r.code || ''; }
    }));
  }
  if (busy) return;

  const videos = items.filter((it) => it.info && it.info.kind === 'video').length;
  const pictures = items.filter((it) => it.info && it.info.kind === 'image').length;
  const sounds = items.filter((it) => it.info && it.info.kind === 'audio').length;
  const unreadable = items.length - videos - pictures - sounds;
  const kinds = [
    videos && tn(videos, '{n} video', '{n} videos'),
    pictures && tn(pictures, '{n} picture', '{n} pictures'),
    sounds && tn(sounds, '{n} sound file', '{n} sound files'),
    unreadable && tn(unreadable, '{n} it cannot read', '{n} it cannot read'),
  ].filter(Boolean);
  batch = { label, items };
  if (g.others || items.some((it) => notMedia(it.name))) zipHint();
  whereField(items.find((it) => it.from));
  start.landed({
    name: label,
    icon: g.folders ? 'folder' : videos ? 'video' : sounds && !pictures ? 'audio' : 'photos',
    facts: `${kinds.join(', ')} · ${human(items.reduce((n, it) => n + it.bytes, 0))}`,
  });
  el('go').disabled = false;
  note();
  veilSay();
}

// Save next to the originals instead: shown only with a folder in, with a
// line saying where the results go otherwise (the first folder's name).
function whereField(fromFolder) {
  // In a flow the results go into the flow's folder, and the bar says so: neither line applies.
  el('where-field').hidden = !fromFolder || Boolean(flowDir);
  el('where-file').hidden = Boolean(fromFolder) || Boolean(flowDir);
  if (!fromFolder || flowDir) return;
  const name = fromFolder.from.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  el('beside').checked = settings.get('beside');
  el('where-hint').textContent = el('beside').checked
    ? t('Each one is saved beside its original, as name-fits.')
    // The results folder's real name on disk, which is always "(fitted)".
    : t('Otherwise they go in a new folder beside it, {folder}, and the folder itself is left as it is.', { folder: `${name} (fitted)` });
}
el('beside').addEventListener('change', () => {
  settings.set('beside', el('beside').checked);
  whereField(batch && batch.items.find((it) => it.from));
});

// Start again: back to the drop zone, with the target left as it was.
function again() {
  if (busy) return;
  familyHint.clear();
  chosen = null;
  batch = null;
  taken = null;
  whereField(null);
  made = null;
  start.error('');
  run.reset();
  start.reset();
  note();
  veilSay();
}

/* --- the work ----------------------------------------------------------- */

// At 800x600 the window is short enough that progress, the result and errors
// all land below the fold, and a grayed button alone looks the same as nothing
// happening. So whatever the user is now waiting on, or has just got, scrolls
// into view.
function inView() {
  el('run').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// The output goes beside the original with no Save window, so the Done card
// says what it is called and where it is, rather than leaving the user to find
// out through "Show me the file". Split by hand: the page has no path module.
function whereText(file) {
  const cut = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  const name = file.slice(cut + 1);
  // A file at the top of a drive or the root keeps its separator: C:\ and /.
  const folder = cut > 0 && !/:$/.test(file.slice(0, cut)) ? file.slice(0, cut) : file.slice(0, cut + 1);
  if (flowDir) return t('Saved as {name}', { name });
  return folder ? t('Saved as {name}, next to the original in {folder}', { name, folder }) : t('Saved as {name}', { name });
}

// The time left, from how fast this attempt has gone so far. Each attempt
// starts its progress again, so the clock starts again with it.
let pace = null;
function timeLeft(p) {
  const now = Date.now();
  if (!pace || pace.attempt !== p.attempt || p.progress < pace.from) pace = { attempt: p.attempt, from: p.progress, at: now };
  const done = p.progress - pace.from;
  const spent = (now - pace.at) / 1000;
  if (spent < 2 || done < 0.02) return '';
  return aboutLeft(spent / done * (1 - p.progress));
}

// "About 9 seconds left", whole, in the window's language.
function aboutLeft(seconds) {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return tn(s, 'About {n} second left', 'About {n} seconds left');
  return tn(Math.round(s / 60), 'About {n} minute left', 'About {n} minutes left');
}

window.fits.onProgress((p) => {
  if (!busy) return;
  if (batch) return manyProgress(p);
  run.working({
    // The stage comes from main in the window's language.
    what: p.attempt > 0 ? t('{stage}, attempt {n}, aiming lower', { stage: p.stage, n: p.attempt + 1 }) : p.stage,
    // Until ffmpeg says how far it is (a slow machine's first pass can take
    // a while to say anything, and a picture says nothing), the bar sweeps.
    count: p.progress > 0 ? percent(p.progress) : '',
    fraction: p.progress,
    unknown: !(p.progress > 0),
    file: chosen ? chosen.path.split(/[\\/]/).pop() : '',
    left: timeLeft(p),
  });
});

function finished({ title, detail = '', where = '', file = null, folder = false, over = false }) {
  made = file;
  run.done({ title, detail, where, reveal: Boolean(file), revealLabel: folder ? t('Show me the folder') : t('Show me the file'), tone: over ? 'over' : '' });
  note();
  inView();
}

async function compress() {
  if (!chosen || busy) return;

  // In a flow a file already small enough is still passed on: main copies it into the flow's folder.
  if (chosen.info.bytes <= targetBytes && !flowDir) {
    showSingle({ k: 'fits', size: chosen.info.bytes, limit: targetBytes });
    return;
  }

  busy = true;
  pace = null;
  el('go').disabled = true;
  veilSay();
  run.working({ what: t('Working'), unknown: true, file: chosen.path.split(/[\\/]/).pop() });
  note();
  inView();

  const r = await window.fits.fit(chosen.path, targetBytes);

  busy = false;
  el('go').disabled = false;
  veilSay();

  if (!r.ok) {
    // Cancelled: say so, or the window just goes back to how it was.
    showSingle(r.cancelled ? { k: 'stopped' } : { k: 'failed', message: r.message });
    return;
  }
  if (r.copied) {
    showSingle({ k: 'fits', size: chosen.info.bytes, limit: targetBytes });
    belt.made(r.path);
    return;
  }

  showSingle({
    k: 'done',
    before: r.before, bytes: r.bytes, over: Boolean(r.over), kind: r.kind, path: r.path, attempts: r.attempts, note: r.note || '', duration: r.durationSec || 0,
    plan: r.plan ? { width: r.plan.width, height: r.plan.height, fps: r.plan.fps, videoKbps: r.plan.videoKbps, audioKbps: r.plan.audioKbps } : null,
  });
}

// A single file's result card, drawn from plain data so it can be drawn again
// in another language after a switch (what main said in its own words, the
// length note and a failure's message, stays as it was).
function showSingle(res) {
  shown = { single: res };
  if (res.k === 'fits') {
    finished({
      title: t('That already fits.'),
      detail: t('{size}, under the {limit} limit. Nothing to do.', { size: human(res.size), limit: human(res.limit) }),
    });
    return;
  }
  if (res.k === 'failed') {
    run.failed(res.message);
    note();
    inView();
    return;
  }
  if (res.k === 'stopped') {
    finished({ title: t('Stopped.'), detail: t('Nothing was saved, and the original is untouched.') });
    return;
  }

  belt.made(res.path);   // in a flow, a result in the flow's folder wakes Done up
  const saved = Math.round((1 - res.bytes / res.before) * 100);
  const title = res.over
    ? t('Got it to {size}, still over the line.', { size: human(res.bytes) })
    : t('Done. {before} to {after}, {percent}% smaller.', { before: human(res.before), after: human(res.bytes), percent: saved });

  const bits = [];
  if (res.plan && res.kind === 'video') {
    bits.push(`${res.plan.width}x${res.plan.height}`);
    bits.push(`${Math.round(res.plan.fps)}fps`);
    bits.push(t('{kbps}k video', { kbps: res.plan.videoKbps }));
    if (res.plan.audioKbps) bits.push(t('{kbps}k audio', { kbps: res.plan.audioKbps }));
  }
  // Sound has no frame to describe: how long it is and what it was made at.
  if (res.plan && res.kind === 'audio') {
    if (res.duration) bits.push(clock(res.duration));
    if (res.plan.audioKbps) bits.push(t('{kbps} kbps', { kbps: res.plan.audioKbps }));
  }
  if (res.attempts > 1) bits.push(tn(res.attempts, '{n} attempt', '{n} attempts'));
  // The plan knew when the target was too small for the length; say it here
  // too, so a soft picture is explained rather than a surprise. The sentence
  // is the command line's, from plan.lengthNote through main.
  const rough = res.note || '';

  // the facts stay a facts line; the plain-words warning leads the line under it
  finished({ title, detail: bits.join(' · '), where: (rough ? rough + ' ' : '') + whereText(res.path), file: res.path, over: res.over });
}

/* --- several files ------------------------------------------------------ */

// Cancel stops at once, in a batch too: the file being fitted is stopped and
// its half-written result removed (the engine does that), and no more start.
// Files already fitted stay fitted.
let stopping = false;
function cancel() {
  if (batch) {
    stopping = true;
    if (manyAt) manyProgress(manyAt.last);
  }
  window.fits.cancel();
}

let manyAt = null;      // where a batch run is: which file, since when

// What the queue says beside a file, from what happened to it, so it can be
// said again in another language after a switch.
function noteOf(it) {
  if (it.mark === 'part') return t('Stopped part way, nothing kept');
  if (it.mark === 'unstarted') return t('Not started');
  if (it.result === 'failed') return shortReason(it.message, it.code);
  if (it.result === 'skipped') return it.copied ? t('Already small enough, copied in') : t('Already small enough');
  if (it.result === 'over') return t('Could not get under {limit}, got to {size}', { limit: human(it.limit), size: human(it.after) });
  if (it.result === 'fitted') return t('{before} to {after}', { before: human(it.before), after: human(it.after) });
  return '';
}

function rows() {
  return batch.items.map((it) => ({ name: it.name, state: it.state || 'waiting', note: noteOf(it) }));
}

// The queue shows every file, so the one being fitted is kept in sight in it.
function showQueue() {
  run.queue(rows());
  const box = el('run').querySelector('.k-run-queue');
  // Each file's notes, on a line of their own under its row.
  if (box) box.querySelectorAll('li').forEach((li, i) => {
    if (!batch.items[i].more) return;
    const line = document.createElement('span');
    line.className = 'q-more';
    line.textContent = batch.items[i].more;
    li.append(line);
  });
  const now = box && box.querySelector('li[data-q="working"]');
  if (now) box.scrollTop = Math.max(0, now.offsetTop - box.clientHeight / 2);
}

function manyProgress(p) {
  if (!manyAt) return;
  manyAt.last = p;
  const n = batch.items.length;
  // Weighed by size, not by count: a video among photos is most of the work,
  // and counting files said "3 seconds left" as it started on it.
  const items = batch.items;
  const total = items.reduce((t, it) => t + it.bytes, 0) || 1;
  const before = items.slice(0, manyAt.index).reduce((t, it) => t + it.bytes, 0);
  const overall = Math.min(1, (before + items[manyAt.index].bytes * (p ? p.progress : 0)) / total);
  const spent = (Date.now() - manyAt.started) / 1000;
  const left = spent > 3 && overall > 0.02 ? aboutLeft(spent / overall * (1 - overall)) : '';
  const at = { at: manyAt.index + 1, total: n };
  run.working({
    what: stopping ? t('Stopping')
      : p && p.attempt > 0 ? t('Fitting {at} of {total}, attempt {n}', { ...at, n: p.attempt + 1 })
        : t('Fitting {at} of {total}', at),
    count: overall > 0 ? percent(overall) : '',
    fraction: overall,
    unknown: !(overall > 0),
    file: batch.items[manyAt.index].name,
    left,
  });
}

// A short reason for the queue; the whole sentence is in the probe's message.
// Told by the probe's code, not its words, which are in the window's language.
function shortReason(message, code) {
  if (code === 'unreadable') return t('Not a video, picture or sound file Just Fits can read');
  if (code === 'animated-webp') return t('An animated WebP, which it cannot shrink');
  if (code === 'missing') return t('It was moved or deleted');
  if (code === 'cut-off') return t('Damaged or incomplete');
  if (code === 'empty') return t('Empty');
  return String(message || t('Failed')).split('\n')[0];
}

async function compressMany() {
  if (!batch || busy) return;
  const items = batch.items;
  for (const it of items) { it.state = 'waiting'; it.mark = ''; it.out = null; it.folder = null; it.copied = false; it.result = null; it.more = ''; }
  const run1 = ++runNo;
  const beside = settings.get('beside');

  busy = true;
  stopping = false;
  made = null;
  el('go').disabled = true;
  veilSay();
  manyAt = { index: 0, started: Date.now(), last: null };
  manyProgress(null);
  showQueue();
  note();
  inView();

  const target = targetBytes;
  let stoppedAt = null;
  for (let i = 0; i < items.length; i++) {
    if (stopping) { stoppedAt = i; break; }
    const it = items[i];
    manyAt.index = i;
    manyAt.last = null;
    it.state = 'working';
    manyProgress(null);
    showQueue();

    if (!it.info) {
      it.result = 'failed';
      it.state = 'failed';
    } else if (it.info.bytes <= target && (beside || !it.from) && !flowDir) {
      it.result = 'skipped';
      it.state = 'done';
    } else {
      const r = await window.fits.fit(it.path, target, { beside, run: run1 });
      if (r.cancelled) {
        // stopped part way: nothing of it was kept, and the queue says so
        it.state = 'waiting';
        it.mark = 'part';
        stoppedAt = i;
        break;
      } else if (!r.ok) {
        it.result = 'failed';
        it.state = 'failed';
        it.message = r.message || '';
        it.code = r.code || '';
      } else if (r.copied) {
        // already small enough, copied into the results folder as it is
        it.result = 'skipped';
        it.state = 'done';
        it.out = r.path;
        it.folder = r.folder;
        it.copied = true;
      } else {
        it.out = r.path;
        it.folder = r.folder || null;
        it.before = r.before;
        it.after = r.bytes;
        it.more = r.note || '';
        if (!made) made = r.path;
        if (r.over) {
          it.result = 'over';
          it.state = 'failed';
          it.limit = target;
        } else {
          it.result = 'fitted';
          it.state = 'done';
        }
      }
    }
  }
  const seconds = (Date.now() - manyAt.started) / 1000;
  manyAt = null;
  busy = false;
  el('go').disabled = false;
  veilSay();
  for (const it of items) if (it.state === 'waiting' && stoppedAt !== null && !it.mark) it.mark = 'unstarted';
  showMany({ seconds, stoppedAt, target });
}

// A batch's result card and queue, from what happened to each file, so they
// can be drawn again in another language after a switch.
function showMany({ seconds, stoppedAt, target }) {
  const items = batch.items;
  shown = { many: { seconds, stoppedAt, target } };
  showQueue();

  const tally = (k) => items.filter((it) => it.result === k).length;
  const fitted = tally('fitted');
  const skipped = tally('skipped');
  const over = tally('over');
  const failed = tally('failed');
  const tried = fitted + skipped + over + failed;

  if (stoppedAt === null && failed === items.length) {
    run.failed(tn(items.length, 'The file could not be fitted. The list says why.', 'None of the {n} files could be fitted. The list says why for each.'));
    note();
    inView();
    return;
  }

  // Each count is a whole phrase of its own; the list of them goes into the
  // title as one slot.
  const parts = [];
  if (fitted || (!skipped && !over && !failed)) parts.push(tn(fitted, '{n} fitted', '{n} fitted'));
  if (skipped) parts.push(tn(skipped, '{n} already small enough', '{n} already small enough'));
  if (over) parts.push(tn(over, '{n} could not get under {limit}', '{n} could not get under {limit}', { limit: human(target) }));
  if (failed) parts.push(tn(failed, '{n} could not be read or fitted', '{n} could not be read or fitted'));
  const results = parts.join(', ');
  let title;
  if (stoppedAt !== null && !tried) title = tn(items.length, 'Stopped. The file was not changed.', 'Stopped. None of the {n} files were changed.');
  else if (stoppedAt !== null) title = t('Stopped after {done} of {total}. {results}.', { done: tried, total: items.length, results });
  else if (skipped === items.length) title = tn(items.length, 'It already fits under {limit}.', 'All {n} already fit under {limit}.', { limit: human(target) });
  else title = t('Done. {results}.', { results });
  title = title.charAt(0).toUpperCase() + title.slice(1);

  const changed = items.filter((it) => it.out && !it.copied);
  const written = items.filter((it) => it.out);
  const before = changed.reduce((n, it) => n + it.before, 0);
  const after = changed.reduce((n, it) => n + it.after, 0);
  const took = Math.max(1, Math.round(seconds));
  const sizes = { before: human(before), after: human(after) };
  const detail = !changed.length ? ''
    : took < 60 ? tn(took, '{before} to {after} in {n} second', '{before} to {after} in {n} seconds', sizes)
      : tn(Math.round(took / 60), '{before} to {after} in {n} minute', '{before} to {after} in {n} minutes', sizes);
  for (const it of written) belt.made(it.out);   // in a flow, what is in the flow's folder wakes Done up
  const folders = [...new Set(written.map((it) => it.folder).filter(Boolean))];
  const besideCount = written.filter((it) => !it.folder).length;
  const nameOf = (p) => p.split(/[\\/]/).pop();
  let where = '';
  if (folders.length === 1 && !besideCount) where = tn(written.length, 'Saved {n} file in {folder}', 'Saved {n} files in {folder}', { folder: nameOf(folders[0]) });
  else if (folders.length > 1 && !besideCount) where = tn(written.length, 'Saved {n} file in {count} new folders beside the originals', 'Saved {n} files in {count} new folders beside the originals', { count: folders.length });
  else if (folders.length) {
    // Two counts in one sentence: the folders and the files beside their
    // originals are each said whole and go into the files' sentence as slots.
    where = tn(written.length - besideCount, 'Saved {n} file in {folder}, {beside}', 'Saved {n} files in {folder}, {beside}', {
      folder: folders.length === 1 ? nameOf(folders[0]) : tn(folders.length, '{n} new folder', '{n} new folders'),
      beside: tn(besideCount, '{n} next to its original', '{n} next to their originals'),
    });
  } else if (written.length) where = t('Saved next to each original');
  if (where && stoppedAt !== null) where = t('{saved}. The rest were left as they were.', { saved: where });
  finished({
    title,
    detail,
    where,
    // Show me the file: the results folder when they all went into one.
    file: folders.length === 1 && !besideCount ? folders[0] : made,
    folder: folders.length === 1 && !besideCount,
    over: over > 0,
  });
}

el('go').addEventListener('click', () => (batch ? compressMany() : compress()));

/* --- across a language switch -------------------------------------------- */

/*
 * Picking another language reloads the window, which would drop what is on
 * screen. Told just before, this keeps a plain description of it (the paths
 * that came in, the target and custom size, and a finished, stopped or failed
 * result) once, for the page that loads next to put back in the new language.
 * The files come back through intake, the way a drop does, so main's checks
 * all apply; a file that has gone is left out. Save next to the originals is
 * already kept by its own setting.
 */
const KEPT_FOR = 60 * 1000;
const PICK = ['fitted', 'skipped', 'over', 'failed'];

function keepForSwitch() {
  const carry = { at: Date.now(), runNo };
  const state = runState();
  if (taken && (chosen || batch)) {
    carry.paths = taken;
    carry.target = el('target').value;
    carry.custom = el('custom').value;
    carry.tab = sideTab;
    if (!busy && (state === 'done' || state === 'failed') && shown) {
      if (shown.single) carry.single = shown.single;
      else if (shown.many && batch) {
        carry.many = {
          ...shown.many,
          made,
          items: batch.items.map((it) => ({
            path: it.path, state: it.state, result: it.result, mark: it.mark, message: it.message, code: it.code, limit: it.limit,
            before: it.before, after: it.after, out: it.out, folder: it.folder, copied: it.copied, more: it.more,
          })),
        };
      }
    }
  } else if (refused) carry.refused = refused;
  settings.set('carry', carry);
}

// Only what is the right shape goes back, and nothing here throws: on any
// doubt the start screen is what the person sees.
const text = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

async function restore() {
  const carry = settings.get('carry');
  settings.set('carry', {});
  await drawTargets();
  try {
    if (carry && Number.isInteger(carry.runNo) && carry.runNo > runNo) runNo = carry.runNo;
    // A file that was refused: asked again, so the same reason is said in the
    // new language. Nothing is put back but the reason.
    if (carry && Array.isArray(carry.refused) && Date.now() - carry.at < KEPT_FOR) {
      await intake(carry.refused.map(String));
      return;
    }
    if (!carry || !Array.isArray(carry.paths) || !carry.paths.length || !(Date.now() - carry.at < KEPT_FOR)) return;
    const target = TARGETS.find((x) => x.id === carry.target);
    if (target) {
      el('target').value = target.id;
      useTarget(target);
    }
    const mb = Number(carry.custom);
    if (carry.custom && mb > 0) {
      el('custom').value = String(carry.custom);
      el('custom').dispatchEvent(new Event('input', { bubbles: true }));
    }
    await intake(carry.paths.map(String));
    if (SIDE_TABS.some(([v]) => v === carry.tab)) sideTabs.set(carry.tab);
    if (!chosen && !batch) {
      // Nothing came back (the file has gone): no error from a file the
      // person did not just pick.
      start.error('');
      familyHint.clear();
      return;
    }
    if (busy) return;
    if (carry.single && chosen) {
      const s = carry.single;
      if (s.k === 'fits') showSingle({ k: 'fits', size: num(s.size), limit: num(s.limit) });
      else if (s.k === 'stopped') showSingle({ k: 'stopped' });
      else if (s.k === 'failed') showSingle({ k: 'failed', message: text(s.message) });
      else if (s.k === 'done') {
        showSingle({
          k: 'done', before: num(s.before), bytes: num(s.bytes), over: Boolean(s.over), kind: text(s.kind), path: text(s.path),
          attempts: num(s.attempts), note: text(s.note), duration: num(s.duration),
          plan: s.plan ? { width: num(s.plan.width), height: num(s.plan.height), fps: num(s.plan.fps), videoKbps: num(s.plan.videoKbps), audioKbps: num(s.plan.audioKbps) } : null,
        });
        made = text(s.path) || null;
      }
    } else if (carry.many && batch) {
      const m = carry.many;
      const saved = Array.isArray(m.items) ? m.items : [];
      // The same files, in the same order, or the result is not put back: it
      // would describe a different set.
      if (saved.length !== batch.items.length || !saved.every((x, i) => x && x.path === batch.items[i].path)) return;
      saved.forEach((x, i) => {
        const it = batch.items[i];
        it.state = text(x.state); it.result = PICK.includes(x.result) ? x.result : null; it.mark = text(x.mark);
        it.message = text(x.message); it.code = text(x.code); it.limit = num(x.limit);
        it.before = num(x.before); it.after = num(x.after); it.out = text(x.out) || null; it.folder = text(x.folder) || null; it.copied = Boolean(x.copied); it.more = text(x.more);
      });
      made = text(m.made) || null;
      showMany({ seconds: num(m.seconds), stoppedAt: Number.isInteger(m.stoppedAt) ? m.stoppedAt : null, target: num(m.target) });
    }
  } catch (err) { /* nothing to put back; the start screen is there */ }
}

restore();
