// Local-only comparison with existing housekeeping manifests. Never read live profiles.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const mode = process.argv[2];
assert(['now', 'later'].includes(mode));
const repeat = process.env.RECHECK_OUTPUTS === '1';
const sample = process.env.MIXED_SAMPLE === '1';
const files = [];
for (const dir of process.argv.slice(3)) {
  const rollback = fs.readdirSync(dir).filter(n => n.startsWith('Rollback '));
  assert.equal(rollback.length, 1);
  for (const r of JSON.parse(fs.readFileSync(path.join(dir, 'verified.json'), 'utf8'))) {
    assert.equal(path.basename(r.file), r.file);
    const input = path.resolve(dir, r.changed && !repeat ? rollback[0] : 'Review copies', r.file);
    assert.equal(sha(fs.readFileSync(input)), repeat ? r.output : r.sha);
    assert.equal(sha(fs.readFileSync(path.join(dir,'Review copies',r.file))),r.output);
    files.push({ ...r, input, size: repeat ? r.after : r.size });
  }
}
assert(files.length > 1);
if (sample) {
  // Exercise real multi-image files, a large archive, a skip and a name collision.
  const changed = files.filter(f => f.changed).sort((a,b) => a.size - b.size);
  const subset = [changed[0], changed.at(-1), files.find(f => !f.pics), changed[0], changed[8]];
  files.splice(0, files.length, ...subset);
}
const expected = files.filter(f => f.pics);
const channel = process.env.BATCH_BROWSER || (mode === 'now' ? 'chrome' : 'msedge');
(async () => {
  const browser = await chromium.launch({ channel });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost' || !/^\/(index.html|assets\/)/.test(url.pathname)) return route.abort();
      return route.fulfill({ path: path.join(__dirname, '..', url.pathname) });
    });
    await page.goto('http://localhost/index.html');
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      window.testDir = await root.getDirectoryHandle('Review', {create:true});
      window.showDirectoryPicker = async options => {
        if (options.mode !== 'readwrite') throw Error('Wrong permission');
        return window.testDir;
      };
      window.active = new Set();
      const make = URL.createObjectURL, revoke = URL.revokeObjectURL;
      URL.createObjectURL = blob => { const url = make(blob); active.add(url); return url; };
      URL.revokeObjectURL = url => { active.delete(url); revoke(url); };
      window.peak = 0;
      window.maxGap = 0;
      let last = performance.now();
      setInterval(() => {
        const now = performance.now();
        maxGap = Math.max(maxGap, now - last);
        last = now;
        peak = Math.max(peak, performance.memory.usedJSHeapSize);
      }, 100);
    });
    const input = page.locator('#file-input');
    if (sample) {
      await page.setViewportSize({width:320,height:720});
      await page.evaluate(() => {
        const source = document.createElement('input');
        source.id = 'drag-source';
        source.type = 'file';
        source.multiple = true;
        source.hidden = true;
        document.body.append(source);
      });
      await page.locator('#drag-source').setInputFiles(files.map(f => f.input));
      await page.evaluate(() => {
        const dataTransfer = new DataTransfer();
        for (const f of document.querySelector('#drag-source').files) dataTransfer.items.add(f);
        document.querySelector('#drop-zone').dispatchEvent(new DragEvent('drop', { dataTransfer }));
      });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    } else await input.setInputFiles(files.map(f => f.input));
    await page.click('#save-' + mode);
    const timer = setInterval(async () => {
      try { console.log(mode, await page.locator('#batch-results li').count(), 'of', files.length); } catch {}
    }, 60000);
    try {
      await page.waitForSelector('#step-batch', {timeout:3600000});
    } finally { clearInterval(timer); }
    const links = page.locator('#batch-results a');
    const savings = expected.reduce((s,f)=>s+f.size-f.after,0);
    assert.equal(await page.textContent('#batch-title'),
      expected.length + ' of ' + files.length + ' grid sets ' + (mode === 'now' ? 'saved' : 'ready'));
    if (!savings) assert.equal(await page.textContent('#batch-total'), 'No overall size reduction');
    if (savings >= 1e6) assert.equal(await page.textContent('#batch-total'),
      (savings / 1e6).toFixed(1) + ' MB saved in total');
    if (sample) assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log(mode, await page.textContent('#batch-title'),await page.textContent('#batch-total'),
      await page.evaluate(() => ({peak,maxGap,urls:active.size})));
    const rows = await page.locator('#batch-results li').allTextContents();
    assert.equal(rows.length, files.length);
    for (const [i,f] of files.entries()) {
      if (!f.pics) assert.equal(rows[i], f.file + 'This grid set has no photos or screenshots to shrink.');
      else if (f.after < f.size) assert.match(rows[i], /→/);
      else assert.doesNotMatch(rows[i], /→/);
    }
    if (mode === 'later') {
      await page.click('#save-all');
      await page.waitForFunction(() => !document.querySelector('#save-all').disabled);
      console.log(await page.textContent('#save-status'));
    }
    const hashes = await page.evaluate(async () => {
      const result = [];
      for await (const entry of testDir.values()) {
        const file = await entry.getFile();
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
        result.push(Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,'0')).join(''));
      }
      return result.sort();
    });
    const want = expected.map(f => f.output).sort();
    console.log('Verified folder files',hashes.length,'unexpected hashes',hashes.filter(h=>!want.includes(h)).length);
    assert.deepEqual(hashes, want);
    assert.equal(await page.evaluate(() => active.size), mode === 'later' ? expected.length : 0);
    if (mode === 'later') {
      for (const [i,f] of expected.entries()) {
        const event = page.waitForEvent('download');
        await links.nth(i).click();
        const download = await event;
        assert.equal(sha(fs.readFileSync(await download.path())), f.output);
        await download.delete();
      }
    }
    await page.click('#batch-again');
    assert.equal(await page.evaluate(() => active.size), 0);
    assert.deepEqual(errors, []);
    console.log(channel,mode,'PASS',files.length,expected.length,expected.reduce((s,f)=>s+f.size-f.after,0));
  } finally { await browser.close(); }
})();
