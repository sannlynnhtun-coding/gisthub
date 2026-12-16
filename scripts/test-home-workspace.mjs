import assert from 'node:assert/strict';

export async function checkHomeWorkspace({ evaluate, send, sessionId, waitFor }) {
  const homeUrl = await evaluate('document.baseURI');
  await send('Page.navigate', { url: homeUrl }, sessionId);
  const titles = `Array.from(document.querySelectorAll('.home-prompt-grid h3'), heading => heading.textContent)`;
  const tools = `Array.from(document.querySelectorAll('.home-tool-list button'), button => button.textContent.trim())`;
  await waitFor(`!!document.querySelector('.home-workspace a[href="login"]')`, 'guest Home', 60000);
  assert.deepEqual(await evaluate(tools), [
    'JSON Parser', 'Markdown Live Preview', 'Base64 Encode / Decode', 'Cron Expression',
  ]);
  assert.equal(await evaluate(`Boolean(document.querySelector('#home-prompts-title').compareDocumentPosition(
    document.querySelector('#home-quick-tools-title')) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    !document.querySelector('.dashboard')`), true);

  const dailyKey = 'daily-prompts.v1:guest';
  await evaluate(`document.querySelector('[data-new-prompt]').click()`);
  await waitFor(`!!document.querySelector('.daily dialog[open] textarea')`, 'local prompt editor');
  await evaluate(`(() => {
    const dialog = document.querySelector('.daily dialog');
    const change = (input, value) => {
      input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    change(dialog.querySelector('input'), 'Guest template');
    change(dialog.querySelector('textarea'), 'Explain in {{language}}.');
    for (const box of dialog.querySelectorAll('input[type=checkbox]')) box.click();
    dialog.querySelector('.solid').click();
  })()`);
  await waitFor(`!!document.querySelector('.daily article .copy')`, 'guest prompt');
  await evaluate(`document.querySelector('.daily article .copy').click()`);
  await waitFor(`!!document.querySelector('.daily dialog[open] input')`, 'template fields');
  await evaluate(`(() => {
    const input = document.querySelector('.daily dialog input');
    input.value = 'Burmese';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    window.copyToClipboard = text => { window.homeCopied = text; return true; };
    document.querySelector('.daily dialog .solid').click();
  })()`);
  await waitFor(`window.homeCopied === 'Explain in Burmese.'`, 'filled template copy');
  await evaluate(`document.querySelector('.daily .modes button:last-child').click()`);
  await waitFor(`!!document.querySelector('.daily .dual')`, 'split preview');
  const saved = await evaluate(`JSON.parse(localStorage.getItem('${dailyKey}'))`);
  assert.deepEqual(saved.pins, [saved.prompts[0].id]);
  assert.deepEqual(saved.favorites, saved.pins);
  assert.equal(saved.copies[saved.pins[0]].count, 1);
  assert.equal(JSON.stringify(saved).includes('Burmese'), false);
  await send('Page.reload', {}, sessionId);
  await waitFor(`document.querySelector('.daily .dual .reader h2')?.textContent === 'Guest template'`,
    'local prompts and view mode after refresh', 60000);

  const readGists = `(async () => (await import('/js/indexedDb.js')).getAllItems('gists'))()`;
  const fullPrompt = 'Second. A saved prompt for clipboard testing. '.repeat(60);
  await evaluate(`(async () => {
    const db = await import('/js/indexedDb.js');
    await db.saveItem('profiles', {id: 'home-profile', name: 'Home Test', githubUsername: 'home-user', accessToken: 'fixture-token'});
    const rows = [
      ['Fourth', 0, 'home-user', true, '2026-01-03'],
      ['Second', 9, 'home-user', true, '2026-01-01'],
      ['Foreign', 1, 'other-user', true, '2026-02-01'],
      ['First', 2, 'home-user', true, '2026-01-02'],
      ['Third', 0, 'home-user', true, '2026-01-04'],
      ['Unbookmarked', 1, 'home-user', false, '2026-03-01'],
    ];
    for (const [description, bookmarkOrder, cacheOwnerUsername, isBookmarked, date] of rows) {
      const id = description.toLowerCase();
      const filename = id + '.txt';
      await db.saveItem('gists', {
        id, storageKey: cacheOwnerUsername + ':' + id, cacheOwnerUsername, description,
        files: {[filename]: {filename, content: id === 'first' ? ${JSON.stringify(fullPrompt)} : id},
          ...(id === 'fourth' ? {'notes.txt': {filename: 'notes.txt', content: 'Secondary file text'}} : {})},
        updated_at: date + 'T00:00:00Z', isBookmarked, bookmarkOrder,
      });
    }
    (await import('/js/quickAccess.js')).save(['my-collection', 'cron-expression', 'json-parser']);
  })()`);
  const originalGists = await evaluate(readGists);
  await send('Page.reload', {}, sessionId);

  const expected = ['First', 'Second', 'Third'];
  await waitFor(`JSON.stringify(${titles}) === ${JSON.stringify(JSON.stringify(expected))}`, 'ordered Home bookmarks', 60000);
  assert.equal(await evaluate(`document.querySelector('.daily').textContent.includes('Guest template')`), false);
  await waitFor(`(${tools}).join(',') === 'Cron Expression,JSON Parser'`, 'saved Quick Tools order');

  await evaluate(`window.copyToClipboard = text => { window.homeCopied = text; return true; };
    document.querySelector('.home-prompt-grid [aria-label="Copy raw content"]').click()`);
  await waitFor(`document.querySelector('.home-prompt-grid [role="status"]').textContent === 'Copied!'`, 'clipboard confirmation');
  assert.equal(await evaluate('window.homeCopied'), fullPrompt);
  assert.equal(await evaluate(`localStorage.getItem('daily-prompts.v1:github:home-user').includes('A saved prompt')`), false);

  const search = `document.querySelector('[aria-label="Search bookmarked prompts"]')`;
  await evaluate(`${search}.value = 'fourth.txt'; ${search}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await waitFor(`(${titles}).join(',') === 'Fourth'`, 'search beyond the first three bookmarks');
  for (const [index, layout] of ['cards', 'compact', 'dual'].entries()) {
    await evaluate(`document.querySelectorAll('.daily .modes button')[${index}].click();
      ${search}.value = 'secondary   TEXT';
      ${search}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await waitFor(`document.querySelector('.daily .${layout} article h3')?.textContent.includes('notes.txt')`,
      'matching file in ' + layout);
    await evaluate(`window.homeCopied = null; document.querySelector('.daily article .copy').click()`);
    await waitFor(`window.homeCopied === 'Secondary file text'`, 'one-click copy in ' + layout);
    await evaluate(`${search}.focus(); ${search}.value = 'second';
      ${search}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await waitFor(`document.querySelector('.daily article.current h3')?.textContent === 'Second'`,
      'exact title before body matches in ' + layout);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' }, sessionId);
    await waitFor(`window.homeCopied === 'second'`, 'Enter copies best match in ' + layout);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' }, sessionId);
  }
  await evaluate(`${search}.value = ''; ${search}.dispatchEvent(new Event('input', { bubbles: true }))`);

  await evaluate(`document.querySelector('.home-tool-list button').click()`);
  await waitFor(`!!document.querySelector('[data-tool-name="Cron Expression"]')`, 'Quick Tool opens in the workspace');
  await evaluate(`document.querySelector('[aria-label="Back from Cron Expression"]').click()`);
  await waitFor(`document.activeElement.textContent.trim() === 'Cron Expression' &&
    document.activeElement.closest('.home-tool-list') !== null`, 'focus restored to the Quick Tool');
  await evaluate(`document.querySelectorAll('.home-tool-list button')[1].click()`);
  await waitFor(`!!document.querySelector('[role="dialog"][aria-labelledby="json-parser-title"]')`, 'Quick Tool opens its dialog');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }, sessionId);
  await waitFor(`document.activeElement.textContent.trim() === 'JSON Parser' &&
    document.activeElement.closest('.home-tool-list') !== null`, 'focus restored after closing the dialog');

  await evaluate(`document.querySelector('#workspace-tab-Data').click()`);
  const pinBase64 = `document.querySelector('[data-quick-access-toggle="base64"]')`;
  await waitFor(`!!${pinBase64} && !${pinBase64}.disabled`, 'Base64 pin button');
  await evaluate(`${pinBase64}.click()`);
  await waitFor(`(${tools}).join(',') === 'Cron Expression,JSON Parser,Base64 Encode / Decode'`, 'changing pins refreshes Home');

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.home-prompt-grid')).gridTemplateColumns.split(' ').length`), 1);
  await send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
  assert.deepEqual(await evaluate(readGists), originalGists, 'Viewing, searching and copying must preserve all stored gist records.');

  await evaluate(`document.querySelector('.home-workspace a[href="my-gists?favorites=true"]').click()`);
  await waitFor(`document.querySelectorAll('.bookmark-draggable').length === 4`, 'all bookmarks link');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.bookmark-draggable h3'), heading => heading.textContent)`),
    [...expected, 'Fourth']);
  console.log('PASS: Home bookmark order, account isolation, clipboard, Quick Tools, mobile layout and read-only gist access.');
}
