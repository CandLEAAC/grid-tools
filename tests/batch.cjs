// Run with Node, Playwright and Edge. Use a temporary browser profile's private
// filesystem for real writes without opening a native folder dialog.
const { chromium } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { zipSync, strToU8 } = require('../assets/vendor/fflate.min.js');

(async () => {
  const local = process.argv[2];
  const channel = process.env.BATCH_BROWSER || (local ? 'chrome' : 'msedge');
  const browser = await chromium.launch({ channel });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    if (!local) await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost' || !/^\/(index.html|assets\/)/.test(url.pathname)) return route.abort();
      return route.fulfill({ path: path.join(__dirname, '..', url.pathname) });
    });
    await page.goto(local || 'http://localhost/index.html');
    assert.equal(await page.textContent('footer small'), 'Version 1.1');
    assert.doesNotMatch(await page.textContent('#startup'), /\.cmd|index\.html/);
    for (const question of ['multiple grid sets', 'two saving options', 'overwritten']) {
      const item = page.locator('details').filter({has:page.locator('summary', {hasText:question})});
      await item.locator('summary').click();
      assert(await item.locator('p').first().isVisible());
    }
    const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
    const file = { name: 'Lesson.gridset', mimeType: 'application/octet-stream',
      buffer: Buffer.from(zipSync({
        'Settings0/settings.xml': strToU8('<Settings/>'),
        'Grids/Home/grid.xml': strToU8('<Grid/>'),
        'Grids/Home/image.png': Buffer.from(png, 'base64'),
      })) };
    const input = page.locator('#file-input');
    const manyEntries = Buffer.from(file.buffer);
    manyEntries.writeUInt32LE(0xffffffff, manyEntries.length - 22 + 8);
    await input.setInputFiles({...file, buffer:manyEntries});
    await page.waitForSelector('#step-error');
    assert.match(await page.textContent('#error-message'), /ZIP64/);
    assert.doesNotMatch(await page.textContent('#step-error'), /4 GB/);
    await page.click('#error-button');
    const choosing = page.waitForEvent('filechooser');
    await page.locator('#drop-zone .button').click();
    await (await choosing).setFiles(file);
    await page.waitForSelector('#step-done');
    await page.click('#again-button');
    await page.evaluate(() => {
      window.showDirectoryPicker = async () => { throw new DOMException('', 'AbortError'); };
    });
    await input.setInputFiles([file, { ...file, name: 'Broken.gridset', buffer: Buffer.from('bad') }, file]);
    await page.click('#save-now');
    await page.getByText(/Your files are still selected/).waitFor();
    await page.click('#save-later');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.textContent('#batch-title'), '2 of 3 grid sets ready');
    assert.equal(await page.locator('#batch-results li').nth(1).textContent(),
      "Broken.gridsetWe couldn't open this file. Try exporting it again from Grid 3.");
    assert.equal(await page.locator('#batch-results a').count(), 2);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.click('#save-all');
    assert.match(await page.textContent('#save-status'), /cancelled/);
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('Lessons', { create: true });
      const existing = await folder.getFileHandle('Lesson.gridset', { create: true });
      const writer = await existing.createWritable();
      await writer.write('original');
      await writer.close();
      window.showDirectoryPicker = async () => folder;
    });
    await page.click('#save-all');
    await page.getByText('Saved 2 of 2 to Lessons.').waitFor();
    for (let i = 0; i < 2; i++) {
      const event = page.waitForEvent('download');
      await page.locator('#batch-results a').nth(i).click();
      const download = await event;
      const saved = await page.evaluate(async index => {
        const folder = await window.showDirectoryPicker();
        const read = async name => (await folder.getFileHandle(name)).getFile();
        if (await (await read('Lesson.gridset')).text() !== 'original') throw Error('Overwritten');
        return Array.from(new Uint8Array(await (await read('Lesson (' + (index + 2) + ').gridset')).arrayBuffer()));
      }, i);
      assert.deepEqual(fs.readFileSync(await download.path()), Buffer.from(saved));
    }
    await page.click('#batch-again');
    const optimised = await page.evaluate(async () => {
      const folder = await window.showDirectoryPicker();
      const handle = await folder.getFileHandle('Lesson (2).gridset');
      return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    });
    const repeat = {...file, name:'Repeat.gridset', buffer:Buffer.from(optimised)};
    await input.setInputFiles(repeat);
    await page.waitForSelector('#step-done');
    assert.equal(await page.textContent('#done-summary'), 'Already optimised.');
    assert.equal(await page.textContent('#download-link'), 'Download original grid set');
    await page.click('#again-button');
    for (const mode of ['now','later']) {
      await input.setInputFiles([repeat,repeat]);
      await page.click('#save-' + mode);
      await page.waitForSelector('#step-batch');
      assert.equal(await page.locator('#batch-results li').filter({hasText:'Already optimised.'}).count(), 2);
      await page.click('#batch-again');
    }
    // A write failure after getFileHandle(create) must not leave an empty grid set.
    await page.evaluate(() => {
      const write = FileSystemWritableFileStream.prototype.write;
      FileSystemWritableFileStream.prototype.write = function () {
        FileSystemWritableFileStream.prototype.write = write;
        throw new DOMException('Full', 'QuotaExceededError');
      };
    });
    await input.setInputFiles([{ ...file, name: 'Full.gridset' }, { ...file, name: 'Next.gridset' }]);
    await page.click('#save-now');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.textContent('#batch-title'), '1 of 2 grid sets saved');
    assert.deepEqual(await page.evaluate(async () => {
      const folder = await window.showDirectoryPicker();
      const names = [];
      for await (const name of folder.keys()) if (/Full|Next/.test(name)) names.push(name);
      return names;
    }), ['Next.gridset']);
    await page.click('#batch-again');
    // Keep the first result when stopping during the next file's read.
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        if (this.name === 'Cancel.gridset') {
          File.prototype.arrayBuffer = read;
          document.querySelector('#cancel-button').click();
        }
        return read.call(this);
      };
    });
    await input.setInputFiles([file, { ...file, name: 'Cancel.gridset' }, file]);
    await page.locator('#save-later').press('Enter');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.textContent('#batch-title'), '1 of 3 grid sets ready');
    assert.equal(await page.locator('#batch-results a').count(), 1);
    assert.match(await page.textContent('#save-status'), /Stopped/);
    await page.click('#batch-again');
    const licensed = Buffer.from(file.buffer);
    // Simulate a protected ZIP entry without using any licensed content.
    licensed[licensed.indexOf(Buffer.from('504b0102','hex')) + 8] |= 1;
    const protectedFile = {...file, name:'Licensed.gridsetx', buffer:licensed};
    const textOnly = {...file, name:'Text.gridset', buffer:Buffer.from(zipSync({
      'Settings0/settings.xml': strToU8('<Settings/>'),
      'Grids/Home/grid.xml': strToU8('<Grid/>'),
    }))};
    for (const mode of ['now', 'later']) {
      await input.setInputFiles([textOnly, protectedFile]);
      await page.click('#save-' + mode);
      await page.waitForSelector('#step-batch');
      assert.equal(await page.locator('#batch-results li').first().textContent(),
        textOnly.name + 'This grid set has no photos or screenshots to shrink.');
      await page.click('#batch-again');
    }
    const notice = 'This grid set is licensed. Please get it unlicensed before shrinking it.';
    await input.setInputFiles(protectedFile);
    await page.waitForSelector('#step-error');
    assert.equal((await page.textContent('#error-title')) + '. ' + await page.textContent('#error-message'), notice);
    await page.click('#error-button');
    await input.setInputFiles([protectedFile, protectedFile]);
    await page.click('#save-now');
    await page.waitForSelector('#step-batch');
    assert.deepEqual(await page.locator('#batch-results li').allTextContents(),
      Array(2).fill(protectedFile.name + notice));
    await page.click('#batch-again');
    await input.setInputFiles([{...file, name:'Licensed.gridsetx', buffer:licensed},
      {...file, name:'Unexpected.txt'}, file]);
    await page.click('#options-back');
    await input.setInputFiles([{...file, name:'Licensed.gridsetx', buffer:licensed},
      {...file, name:'Unexpected.txt'}, file]);
    await page.click('#save-later');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.locator('#batch-results li').first().textContent(), protectedFile.name + notice);
    assert.match(await page.textContent('#batch-results'), /not a grid set/);
    assert.equal(await page.textContent('#batch-title'), '1 of 3 grid sets ready');
    await page.click('#batch-again');
    // A failed deferred save must leave every individual download available.
    await page.evaluate(() => {
      const pick = window.showDirectoryPicker;
      window.originalPick = pick;
      window.showDirectoryPicker = async () => {
        const folder = await pick();
        return {name: folder.name, getFileHandle(name, options) {
          if (name === 'Retry.gridset') throw new DOMException('Denied', 'NotAllowedError');
          return folder.getFileHandle(name, options);
        }};
      };
    });
    await input.setInputFiles([{...file, name:'Retry.gridset'}, {...file, name:'Good.gridset'}]);
    await page.click('#save-later');
    await page.click('#save-all');
    await page.getByText('Saved 1 of 2 to Lessons.').waitFor();
    assert.match(await page.textContent('#batch-results'), /Could not save this copy/);
    assert.equal(await page.locator('#batch-results a').count(), 2);
    const retryEvent = page.waitForEvent('download');
    await page.locator('#batch-results a').first().click();
    const retry = await retryEvent;
    assert.equal(retry.suggestedFilename(), 'Retry.gridset');
    const goodCopy = await page.evaluate(async () => {
      const folder = await window.originalPick();
      const handle = await folder.getFileHandle('Good.gridset');
      return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    });
    assert.deepEqual(fs.readFileSync(await retry.path()), Buffer.from(goodCopy));
    await page.evaluate(() => { window.showDirectoryPicker = window.originalPick; });
    await page.click('#batch-again');
    await page.evaluate(() => {
      const createURL = URL.createObjectURL;
      window.urls = 0;
      URL.createObjectURL = blob => { window.urls++; return createURL(blob); };
      const pick = window.showDirectoryPicker;
      window.showDirectoryPicker = async () => {
        const folder = await pick();
        return { name: folder.name, getFileHandle(name, options) {
          if (name === 'Denied.gridset') throw new DOMException('Denied', 'NotAllowedError');
          return folder.getFileHandle(name, options);
        }};
      };
    });
    await input.setInputFiles([file, { ...file, name: 'Denied.gridset' }, file]);
    await page.click('#save-now');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.textContent('#batch-title'), '2 of 3 grid sets saved');
    assert.match(await page.textContent('#batch-results'), /Save failed/);
    assert.match(await page.textContent('#batch-results'), /✓ Saved as Lesson \(5\)/);
    assert.equal(await page.evaluate(() => window.urls), 0);
    assert(await page.isHidden('#save-all'));
    await page.click('#batch-again');
    await page.evaluate(() => {
      const write = FileSystemWritableFileStream.prototype.write;
      FileSystemWritableFileStream.prototype.write = async function (data) {
        document.querySelector('#cancel-button').click();
        return write.call(this, data);
      };
    });
    await input.setInputFiles([file, file]);
    await page.click('#save-now');
    await page.waitForSelector('#step-batch');
    assert.equal(await page.textContent('#batch-title'), '1 of 2 grid sets saved');
    assert.match(await page.textContent('#save-status'), /Stopped/);
    assert(await page.evaluate(async () => {
      const folder = await window.showDirectoryPicker();
      return (await (await folder.getFileHandle('Lesson (6).gridset')).getFile()).size > 0;
    }));
    await page.click('#batch-again');
    await page.evaluate(async bytes => {
      window.showDirectoryPicker = undefined;
      const dataTransfer = new DataTransfer();
      for (const name of ['A.gridset', 'B.gridset']) dataTransfer.items.add(new File([new Uint8Array(bytes)], name));
      document.querySelector('#drop-zone').dispatchEvent(new DragEvent('drop', { dataTransfer }));
    }, Array.from(file.buffer));
    await page.waitForSelector('#step-batch');
    assert(await page.isHidden('#save-all'));
    assert.equal(await page.locator('#batch-results a').count(), 2);
    assert.deepEqual(errors, []);
    console.log(channel, 'batch checks passed');
  } finally {
    await browser.close();
  }
})();
