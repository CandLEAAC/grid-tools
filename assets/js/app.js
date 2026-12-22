/*
 * Page logic: choose a grid set, shrink its pictures in background workers,
 * then offer the smaller grid set as a download. Nothing leaves the browser.
 */
const C = window.GridCore;

const $ = (id) => document.getElementById(id);
const steps = ['step-choose', 'step-options', 'step-working', 'step-done', 'step-error', 'step-batch'];
function show(step) {
  for (const s of steps) $(s).hidden = s !== step;
}

function formatSize(bytes) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(2) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1e3)) + ' KB';
}

function setProgress(done, total, text) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  $('progress-bar').style.width = pct + '%';
  $('progress-bar').parentElement.setAttribute('aria-valuenow', String(pct));
  if (text) $('working-status').textContent = text;
}

function showError(title, message) {
  $('error-title').textContent = title;
  $('error-message').textContent = message;
  show('step-error');
  $('error-button').focus();
}

/* ------------------------------------------------------------------ */
/* Worker pool                                                         */
/* ------------------------------------------------------------------ */
class Pool {
  constructor(size) {
    this.size = size;
    this.workers = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
    this.cancelled = false;
    try {
      for (let i = 0; i < size; i++) this.spawn();
    } catch (err) {
      this.terminate(err);
      throw err;
    }
  }

  spawn() {
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
    w.busy = null;
    w.onmessage = (e) => this.finish(w, e.data);
    w.onerror = (e) => {
      e.preventDefault();
      // A broken worker script must not cause an endless respawn loop.
      this.terminate(new Error('The picture worker could not run.'));
    };
    this.workers.push(w);
    this.pump();
  }

  run(bytes, method) {
    return new Promise((resolve, reject) => {
      if (this.cancelled) { reject(new Error('The picture worker is unavailable.')); return; }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.queue.push({ id, bytes, method });
      this.pump();
    });
  }

  pump() {
    for (const w of this.workers) {
      if (w.busy || !this.queue.length) continue;
      const job = this.queue.shift();
      w.busy = job;
      // Copy, so the original bytes stay available for the zip.
      const copy = job.bytes.slice().buffer;
      w.postMessage({ id: job.id, bytes: copy, method: job.method }, [copy]);
    }
  }

  finish(worker, msg) {
    if (worker) worker.busy = null;
    const p = this.pending.get(msg.id);
    if (p) {
      this.pending.delete(msg.id);
      if (msg.fatal) p.reject(new Error(msg.error));
      else p.resolve(msg);
    }
    this.pump();
  }

  terminate(error = new Error('cancelled')) {
    this.cancelled = true;
    for (const w of this.workers) w.terminate();
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.queue = [];
  }
}

/* ------------------------------------------------------------------ */
/* Main flow                                                           */
/* ------------------------------------------------------------------ */
let currentPool = null;
let currentUrl = null;
let runId = 0;

async function handleFile(file, id = ++runId, report = showError, position = '') {
  if (!file) return;
  if (currentPool) { currentPool.terminate(); currentPool = null; }
  if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }

  if (!/\.gridsetx?$/i.test(file.name)) {
    report('This is not a grid set', 'Choose a .gridset file exported from Grid 3.');
    return;
  }

  $('working-name').textContent = position + file.name;
  const starting = $('step-working').hidden;
  setProgress(0, 1, 'Opening the grid set…');
  show('step-working');
  if (starting) $('cancel-button').focus();

  let zip;
  let zipBuffer;
  let inputSize;
  try {
    const buffer = await file.arrayBuffer();
    if (id !== runId) return;
    // Measure the data we actually read, not possibly stale file metadata.
    inputSize = buffer.byteLength;
    zipBuffer = buffer;
    zip = C.readZip(new Uint8Array(buffer));
    C.inspectGridset(zip);
  } catch (err) {
    if (id !== runId) return;
    // ZIP64 markers can indicate a high entry count even in a small file.
    if ((inputSize ?? file.size) >= 2 ** 32 && (!(err instanceof C.GridsetError) || err.code === 'zip64')) {
      report('File too large', 'This tool only supports grid sets under 4 GB.', false);
    } else if (err instanceof C.GridsetError) {
      if (err.code === 'encrypted') {
        report('This grid set is licensed', 'Please get it unlicensed before shrinking it.');
      } else if (err.code === 'zip64') {
        report('Unsupported format', err.message, false);
      } else if (err.code === 'unsupported') {
        report('Unsupported format', 'Export this grid set again from Grid 3.');
      } else {
        report("We couldn't open this file", 'Try exporting it again from Grid 3.');
      }
    } else {
      console.error(err);
      report("We couldn't read this file", 'Check that it’s available on this device and try again.');
    }
    return;
  }

  // Find pictures. Identical pictures (very common) are only processed once.
  const groups = new Map();
  for (const e of zip.entries) {
    if (!C.isCandidateImage(e)) continue;
    const key = `${e.crc}:${e.usize}:${e.method}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }

  const jobs = [];
  for (const entries of groups.values()) {
    const first = entries[0];
    let bytes;
    try { bytes = C.inflateEntry(first); } catch (err) { continue; }
    const kind = C.sniff(bytes);
    if (kind === 'other') continue; // sounds, vector symbols, etc. are left alone
    jobs.push({ entries, bytes });
  }

  const total = jobs.length;
  if (!total) {
    report('No pictures to shrink', 'This grid set has no photos or screenshots to shrink.', false);
    return;
  }

  // Each worker has its own image codecs and decoded pixel buffers.
  const size = Math.max(1, Math.min(total, position ? 3 : 6, (navigator.hardwareConcurrency || 4) - 1));
  let pool;
  let done = 0;
  const outcome = { shrunk: 0, kept: 0, reasons: new Map(), methods: new Map() };
  setProgress(0, total, `Shrinking pictures: 0 of ${total}`);

  try {
    pool = (currentPool = new Pool(size));
    const processPicture = async (job) => {
      const pending = pool.run(job.bytes, job.entries[0].method);
      // The worker has its own copy. Release the inflated input immediately.
      job.bytes = null;
      const res = await pending;
      const n = job.entries.length;
      if (res.status === 'shrunk') {
        const packed = res.packed;
        for (const e of job.entries) e.replacement = packed;
        outcome.shrunk += n;
        outcome.methods.set(res.method, (outcome.methods.get(res.method) || 0) + n);
      } else {
        outcome.kept += n;
        outcome.reasons.set(res.reason, (outcome.reasons.get(res.reason) || 0) + n);
      }
      done++;
      setProgress(done, total, `Shrinking pictures: ${done} of ${total}`);
    };
    let next = 0;
    await Promise.all(Array.from({ length: size }, async () => {
      while (next < jobs.length && !pool.cancelled) await processPicture(jobs[next++]);
    }));
  } catch (err) {
    pool?.terminate();
    if (id !== runId) return; // cancelled or superseded
    currentPool = null;
    console.error(err);
    report('The picture tools couldn’t start', 'Try the latest version of Chrome or Edge.');
    return;
  }
  pool.terminate();
  if (currentPool !== pool) return;
  currentPool = null;

  setProgress(total, total, 'Putting the grid set back together…');
  try {
    const parts = outcome.shrunk ? C.writeZip(zip.entries, zip.comment) : [];
    // Never offer a larger archive or repack a file that needed no changes.
    const smaller = parts.length && parts.reduce((sum, part) => sum + part.byteLength, 0) < inputSize;
    const blob = new Blob(smaller ? parts : [zipBuffer], { type: 'application/octet-stream' });
    if (position) return { blob, inputSize, reason: smaller ? '' : unchangedReason(outcome) };
    currentUrl = URL.createObjectURL(blob);
    showResult(file, blob, outcome, inputSize);
  } catch (err) {
    console.error(err);
    report('Couldn’t create the copy', 'Close other tabs and try again.');
  }
}

function unchangedReason({ shrunk, reasons }) {
  if (shrunk) return 'Smaller pictures didn’t reduce the overall file size.';
  const messages = [];
  const already = reasons.has('already shrunk before');
  if (already && reasons.size === 1) return 'Already optimised.';
  if (already) messages.push('Some pictures were already optimised.');
  if (reasons.has('already as small as it can be')) {
    messages.push(reasons.size === 1
      ? 'No picture could be made at least 5% smaller while keeping its quality.'
      : 'Some pictures couldn’t be made 5% smaller while keeping their quality.');
  }
  if (reasons.has('picture could not be read') || reasons.has('picture could not be processed')) {
    messages.push('Some pictures couldn’t be processed.');
  }
  if (reasons.has('very large picture')) messages.push('Some pictures were too large to process.');
  if (['animation or display metadata', 'rotated photo', 'has a colour profile', 'print (CMYK) colours']
    .some(r => reasons.has(r))) {
    messages.push('Pictures were kept to preserve their appearance or animation.');
  }
  return messages.join(' ') || 'No pictures could be made smaller.';
}

function showResult(file, blob, outcome, inputSize) {
  const before = inputSize, after = blob.size;
  const saving = Math.max(0, 1 - after / before);
  $('size-before').textContent = formatSize(before);
  $('size-after').textContent = formatSize(after);
  $('size-saving').textContent = saving > 0 && saving < 0.01 ? '<1%' : Math.round(saving * 100) + '%';

  const link = $('download-link');
  link.href = currentUrl;
  link.download = file.name;

  link.textContent = saving ? 'Download smaller grid set' : 'Download original grid set';
  if (!saving) {
    $('done-title').textContent = 'Grid set unchanged';
    $('done-summary').textContent = unchangedReason(outcome);
  } else {
    $('done-title').textContent = 'Your grid set is ready';
    $('done-summary').textContent = `${outcome.shrunk} ${outcome.shrunk === 1 ? 'picture was' : 'pictures were'} made smaller. Nothing else was changed.`;
  }

  const labels = {
    lossless: 'stored more efficiently (no change at all)',
    colours: 'saved with a smaller colour palette',
    jpeg: 'saved as compressed photos',
  };
  const list = $('done-details');
  list.replaceChildren();
  const add = (text) => { const li = document.createElement('li'); li.textContent = text; list.append(li); };
  if (saving) for (const [m, n] of outcome.methods) add(`${n} ${n === 1 ? 'picture' : 'pictures'} ${labels[m] || m}`);
  for (const [r, n] of outcome.reasons) add(`${n} ${n === 1 ? 'picture' : 'pictures'} left as they were (${r})`);
  add('Text, symbols, sounds, cell commands and settings were not changed.');

  show('step-done');
  link.focus();
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */
let results = [];
let savingFolder = false;
let selectionFiles = [];
let writingCopy = false;
let stopAfterWrite = false;
let cancelBatch = null;

function clearResults() {
  for (const item of results) URL.revokeObjectURL(item.url);
  results = [];
  $('batch-results').replaceChildren();
}

function handleFiles(selection) {
  const files = Array.from(selection);
  if (files.length <= 1) return handleFile(files[0]);
  if (typeof window.showDirectoryPicker !== 'function') return runBatch(files);
  selectionFiles = files;
  $('options-title').textContent = 'How would you like to save ' + files.length + ' grid sets?';
  $('folder-help').textContent = 'Choose a folder first. Each copy is saved before the next file starts. Matching names get a number.';
  show('step-options');
  $('options-title').focus();
}

$('options-back').addEventListener('click', reset);
$('save-later').addEventListener('click', () => runBatch(selectionFiles));
$('save-now').addEventListener('click', async () => {
  const buttons = ['save-now', 'save-later', 'options-back'];
  for (const button of buttons) $(button).disabled = true;
  let folder;
  try {
    folder = await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (error) {
    $('folder-help').textContent = error.name === 'AbortError'
      ? 'Folder selection cancelled. Your files are still selected.'
      : 'Could not access that folder. Choose another folder or download when finished.';
    return;
  } finally {
    for (const button of buttons) $(button).disabled = false;
  }
  return runBatch(selectionFiles, folder);
});

async function runBatch(files, folder) {
  const id = ++runId;
  selectionFiles = [];
  $('file-input').value = '';
  clearResults();
  stopAfterWrite = false;
  let completed = 0;
  let reduction = 0;
  const summary = () => reduction > 0 ? formatSize(reduction) + ' saved in total' : 'No overall size reduction';
  const list = $('batch-results');
  $('running-results').append(list);
  $('running-total').textContent = '';
  cancelBatch = () => {
    stopAfterWrite = true;
    runId++;
    if (currentPool) { currentPool.terminate(); currentPool = null; }
  };
  $('cancel-button').textContent = 'Cancel remaining files';
  for (const [i, file] of files.entries()) {
    const row = document.createElement('li');
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = file.name;
    info.append(title);
    row.append(info);
    list.append(row);
    const report = (heading, message, includeHeading = true) =>
      info.append(includeHeading ? heading + '. ' + message : message);
    try {
      const result = await handleFile(file, id, report, `${i + 1} of ${files.length} · `);
      if (id !== runId) {
        info.append('Cancelled');
        break;
      }
      if (!result) continue;
      const { blob, inputSize, reason } = result;
      const percent = Math.round(100 * (1 - blob.size / inputSize));
      const saving = blob.size > inputSize * 0.99 ? '<1' : percent;
      info.append(reason ? `${formatSize(inputSize)} · ${reason}`
        : `${formatSize(inputSize)} → ${formatSize(blob.size)} · ${saving}% smaller`);
      if (folder) {
        writingCopy = true;
        $('working-status').textContent = 'Saving to ' + folder.name + '…';
        const status = document.createElement('small');
        info.append(status);
        try {
          const name = await saveCopy(folder, { name: file.name, blob });
          status.textContent = '✓ Saved as ' + name;
          completed++;
          reduction += inputSize - blob.size;
          $('running-total').textContent = completed + ' saved to ' + folder.name + ' · ' + summary();
        } catch {
          status.textContent = 'Save failed. Try another folder.';
        } finally {
          writingCopy = false;
        }
        if (stopAfterWrite) break;
        continue;
      }
      const link = document.createElement('a');
      link.className = 'button button-secondary';
      link.download = file.name;
      link.href = URL.createObjectURL(blob);
      link.textContent = 'Download';
      link.setAttribute('aria-label', 'Download ' + file.name);
      row.append(link);
      const status = document.createElement('small');
      info.append(status);
      results.push({ name: file.name, blob, url: link.href, status });
      completed++;
      reduction += inputSize - blob.size;
      $('running-total').textContent = completed + ' ready · ' + summary();
    } catch (error) {
      if (id !== runId) { info.append('Cancelled'); break; }
      console.error(error);
      info.append('Could not process this file. Try exporting it again.');
    }
  }
  cancelBatch = null;
  $('cancel-button').textContent = 'Cancel';
  $('running-total').textContent = '';
  $('finished-results').append(list);
  $('batch-title').textContent = `${completed} of ${files.length} grid sets ${folder ? 'saved' : 'ready'}`;
  $('batch-total').textContent = completed ? summary() : '';
  const supported = typeof window.showDirectoryPicker === 'function';
  $('save-all').hidden = !supported || !results.length;
  $('save-status').textContent = folder ? 'Destination folder · ' + folder.name
    : !results.length ? 'Check the messages below.' : supported
    ? 'Existing files will be kept. Copies with matching names get a number.'
    : 'Download each file below. For folder saving, try Chrome or Edge on a computer.';
  if (stopAfterWrite) $('save-status').prepend('Stopped. ');
  show('step-batch');
  $('batch-title').focus();
}

function saveCopy(folder, item) {
  // Serialise name selection and creation across Shrinker tabs on this origin.
  const write = () => writeNumberedCopy(folder, item);
  return navigator.locks ? navigator.locks.request('grid-shrinker-save', write) : write();
}

async function writeNumberedCopy(folder, item) {
  const stem = item.name.replace(/\.gridset$/i, '');
  for (let n = 1; ; n++) {
    const name = n === 1 ? item.name : `${stem} (${n}).gridset`;
    try {
      await folder.getFileHandle(name);
      continue;
    } catch (error) {
      if (error.name === 'TypeMismatchError') continue; // directory with this name
      if (error.name !== 'NotFoundError') throw error;
    }
    const file = await folder.getFileHandle(name, { create: true });
    // Another application may have created this name since the lookup.
    if ((await file.getFile()).size) continue;
    let stream;
    try {
      stream = await file.createWritable();
      await stream.write(item.blob);
      await stream.close();
      return name;
    } catch (error) {
      if (stream) await stream.abort().catch(() => {});
      // A failed write can leave our new, empty placeholder behind.
      try {
        const current = await folder.getFileHandle(name);
        if (await file.isSameEntry(current) && (await current.getFile()).size === 0) {
          await folder.removeEntry(name);
        }
      } catch { /* The folder may no longer be available. */ }
      throw error;
    }
  }
}

$('save-all').addEventListener('click', async () => {
  if (savingFolder) return;
  savingFolder = $('save-all').disabled = $('batch-again').disabled = true;
  const status = $('save-status');
  try {
    const folder = await window.showDirectoryPicker({ mode: 'readwrite' });
    let saved = 0;
    for (const [i, item] of results.entries()) {
      status.textContent = `Saving ${i + 1} of ${results.length}…`;
      try {
        const name = await saveCopy(folder, item);
        item.status.textContent = 'Saved as ' + name;
        saved++;
      } catch {
        item.status.textContent = 'Could not save this copy. Use Download.';
      }
    }
    status.textContent = `Saved ${saved} of ${results.length} to ${folder.name}.`;
  } catch (error) {
    status.textContent = error.name === 'AbortError' ? 'Folder selection cancelled.'
      : 'Could not access that folder. Choose another folder or download individually.';
  } finally {
    savingFolder = $('save-all').disabled = $('batch-again').disabled = false;
  }
});

function reset() {
  runId++;
  selectionFiles = [];
  $('cancel-button').textContent = 'Cancel';
  clearResults();
  if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
  $('file-input').value = '';
  show('step-choose');
  $('file-input').focus();
}

$('file-input').addEventListener('change', (e) => handleFiles(e.target.files));
$('batch-again').addEventListener('click', reset);

const zone = $('drop-zone');
['dragenter', 'dragover'].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.add('is-dragging'); }));
['dragleave', 'drop'].forEach((t) => zone.addEventListener(t, () => zone.classList.remove('is-dragging')));
zone.addEventListener('drop', (e) => {
  e.preventDefault();
  handleFiles(e.dataTransfer.files);
});
// Dropping a file anywhere else should not make the browser open it.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

$('cancel-button').addEventListener('click', () => {
  if (writingCopy) {
    stopAfterWrite = true;
    $('working-status').textContent = 'Finishing this save before stopping…';
    return;
  }
  if (cancelBatch) {
    cancelBatch();
    return;
  }
  if (currentPool) { const p = currentPool; currentPool = null; p.terminate(); }
  reset();
});
$('again-button').addEventListener('click', reset);
$('error-button').addEventListener('click', reset);

window.addEventListener('beforeunload', (e) => {
  if (currentPool || savingFolder || cancelBatch) { e.preventDefault(); e.returnValue = ''; }
});

// Only offer the file picker once its handlers are attached.
if (C && window.fflate) {
  $('startup').hidden = true;
  show('step-choose');
}
