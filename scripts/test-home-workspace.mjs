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

  const readGists = `(async () => (await import('/js/indexedDb.js')).getAllItems('gists'))()`;
  const fullPrompt = 'A saved prompt for clipboard testing. '.repeat(60);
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
        files: {[filename]: {filename, content: id === 'first' ? ${JSON.stringify(fullPrompt)} : id}},
        updated_at: date + 'T00:00:00Z', isBookmarked, bookmarkOrder,
      });
    }
    (await import('/js/quickAccess.js')).save(['my-collection', 'cron-expression', 'json-parser']);
  })()`);
  const originalGists = await evaluate(readGists);
  await send('Page.reload', {}, sessionId);

  const expected = ['First', 'Second', 'Third'];
  await waitFor(`JSON.stringify(${titles}) === ${JSON.stringify(JSON.stringify(expected))}`, 'ordered Home bookmarks', 60000);
  await waitFor(`(${tools}).join(',') === 'Cron Expression,JSON Parser'`, 'saved Quick Tools order');

  await evaluate(`window.copyToClipboard = text => { window.homeCopied = text; return true; };
    document.querySelector('.home-prompt-grid [aria-label="Copy raw content"]').click()`);
  await waitFor(`document.querySelector('.home-prompt-grid [role="status"]').textContent === 'Copied!'`, 'clipboard confirmation');
  assert.equal(await evaluate('window.homeCopied'), fullPrompt);

  const search = `document.querySelector('[aria-label="Search bookmarked prompts"]')`;
  await evaluate(`${search}.value = 'fourth.txt'; ${search}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await waitFor(`(${titles}).join(',') === 'Fourth'`, 'search beyond the first three bookmarks');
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
