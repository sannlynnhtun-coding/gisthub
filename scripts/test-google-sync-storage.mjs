import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const fixture = JSON.parse(await readFile(new URL('../GistHub.RegressionTests/Fixtures/GoogleSheetsSync/legacy-v4.json', import.meta.url)));
const appModule = await readFile(new URL('../GistHub/wwwroot/js/indexedDb.js', import.meta.url));
const browser = process.env.GOOGLE_SYNC_TEST_BROWSER ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
assert(browser, 'Set GOOGLE_SYNC_TEST_BROWSER to a Chromium executable.');

async function checkStorage(fixture, name) {
  const checks = [];
  function check(condition, message) {
    if (!condition) throw new Error(message);
  }
  const equal = (actual, expected, message) => check(JSON.stringify(actual) === JSON.stringify(expected), message);
  function result(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  function done(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error ?? new Error('Transaction aborted'));
    });
  }
  function open(factory, version, upgrade) {
    const request = factory.open(name, version);
    if (upgrade) request.onupgradeneeded = () => upgrade(request.result, request.transaction);
    return request;
  }
  const legacyKeys = { profiles: 'id', gists: 'storageKey', groups: 'id' };
  const syncKeys = {
    scopedMetadata: ['libraryId', 'entityId'],
    syncConnections: 'connectionId',
    syncOutbox: ['connectionId', 'opId'],
    syncJournal: ['workspaceId', 'libraryId', 'opId'],
    syncConflicts: ['workspaceId', 'libraryId', 'field'],
    syncImports: ['connectionId', 'previewDigest']
  };

  function seedLegacy(db) {
    for (const [name, keyPath] of Object.entries(legacyKeys)) {
      const store = db.createObjectStore(name, { keyPath });
      for (const entry of fixture[name]) store.put(entry);
    }
  }
  const app = await import('/indexedDb.js');
  const appRequest = indexedDB.open('GistHubDB', fixture.databaseVersion);
  appRequest.onupgradeneeded = () => seedLegacy(appRequest.result);
  const held = await result(appRequest);
  try {
    await app.initDb();
    throw new Error('App upgrade did not block');
  } catch (error) {
    check(/blocked by another open GistHub tab/.test(error.message), 'Unexpected app upgrade result');
  } finally {
    held.close();
  }
  await app.initDb();
  const upgraded = await result(indexedDB.open('GistHubDB'));
  equal(upgraded.version, 5, 'App schema version');
  for (const [name, key] of Object.entries(legacyKeys)) {
    equal(await app.getAllItems(name), [...fixture[name]].sort((a, b) => indexedDB.cmp(a[key], b[key])), 'App upgrade changed '+name);
  }
  for (const name of Object.keys(syncKeys)) {
    equal(await app.getAllItems(name), [], 'App upgrade inferred data for '+name);
  }
  const schema = upgraded.transaction(Object.keys(syncKeys));
  equal(schema.objectStore('syncOutbox').keyPath, ['connectionId', 'opId'], 'Outbox key is not scoped');
  equal(schema.objectStore('syncJournal').index('byField').keyPath.slice(0, 2), ['workspaceId', 'libraryId'], 'Journal field index is not scoped');
  equal(schema.objectStore('syncConflicts').index('byWorkspaceLibrary').keyPath, ['workspaceId', 'libraryId'], 'Conflict index is not scoped');
  upgraded.close();
  checks.push('production upgrade code preserves the copied v4 fixture and recovers from a blocked tab');

  const libraryId = '9007199254740993';
  const scope = { libraryId, workspaceId: 'original' };
  const key = { libraryId, entityType: 'bookmark', entityId: fixture.expected.metadataOnlyReference, field: 'present' };
  const connection = { connectionId: 'fixture-origin', identity: { githubUserId: libraryId, workspaceId: scope.workspaceId }, status: 'disconnected', generation: 1 };
  await app.saveItem('syncConnections', connection);
  const row = { ...key, ...scope, opId: 'local', payloadHash: 'local-hash', payloadJson: 'local-body' };
  await app.commitSyncEdit({ ...key, value: true }, connection.connectionId, row);
  await app.commitSyncEdit({ ...key, value: true }, connection.connectionId, row);
  const appPending = await app.getAllItems('syncOutbox');
  equal(appPending.length, 1, 'Production retry duplicated outbox');
  equal(appPending[0].origin, connection.identity, 'Production outbox lost disconnected origin');
  const incomingRow = { ...row, opId: 'remote', payloadHash: 'remote-hash', payloadJson: 'remote-body' };
  const corrupt = { ...row, payloadHash: 'bad' };
  try {
    await app.commitSyncReplay(connection.connectionId, scope, 1, [incomingRow, row, corrupt], []);
    throw new Error('Corrupt replay unexpectedly succeeded');
  } catch (error) {
    check(/different content/.test(error.message), 'Unexpected production rollback error');
  }
  equal((await app.getAllItems('syncJournal')).map(entry => entry.opId), ['local'], 'Aborted replay left a journal entry');
  equal((await app.getAllItems('syncOutbox'))[0].status, 'pending', 'Aborted replay acknowledged a pending operation');
  const field = { ...key, ...scope, isConflict: false, candidates: [{ value: false }] };
  await app.commitSyncReplay(connection.connectionId, scope, 1, [incomingRow, row], [field]);
  equal((await app.getAllItems('syncOutbox')).map(entry => [entry.opId, entry.status]), [['local', 'acknowledged']], 'Replay echoed or did not acknowledge');
  equal((await app.getAllItems('scopedMetadata'))[0].value, true, 'Disconnected replay changed active projection');
  await app.saveItem('syncConnections', { ...connection, status: 'connected', generation: 2 });
  await app.commitSyncReplay(connection.connectionId, scope, 1, [row, incomingRow], [field]);
  equal((await app.getAllItems('scopedMetadata'))[0].value, true, 'Stale replay changed active projection');
  await app.commitSyncReplay(connection.connectionId, scope, 2, [incomingRow], [field]);
  equal((await app.getAllItems('scopedMetadata'))[0].value, true, 'Incomplete replay overwrote a local edit');
  await app.commitSyncReplay(connection.connectionId, scope, 2, [row, incomingRow], [field]);
  equal((await app.getAllItems('scopedMetadata'))[0].value, false, 'Current replay was not applied');
  checks.push('production edit and replay verify immutable retries, rollback, acknowledgement without echo and generation-scoped projection');

  const identity = { ...connection.identity, googlePermissionId: 'fixture-owner', spreadsheetId: 'fixture-destination' };
  await app.saveItem('syncConnections', { ...connection, identity, status: 'connected', generation: 2 });
  const nextIdentity = { ...identity, spreadsheetId: 'fixture-other-sheet', workspaceId: 'other-workspace' };
  const activated = await app.activateSyncConnection('second', nextIdentity, connection.connectionId);
  equal((await app.getActiveSyncConnection(libraryId)).connectionId, activated.connectionId, 'Active connection did not switch');
  const originalRecord = (await app.getAllItems('syncConnections')).find(item => item.connectionId === connection.connectionId);
  equal([originalRecord.status, originalRecord.generation], ['disconnected', 3], 'Original connection was not invalidated');
  equal((await app.getAllItems('syncOutbox'))[0].connectionId, connection.connectionId, 'Switching rewrote original outbox');
  try {
    await app.activateSyncConnection('third', nextIdentity, connection.connectionId);
    throw new Error('Stale switch unexpectedly succeeded');
  } catch (error) {
    check(/active sync connection changed/.test(error.message), 'Unexpected stale switch error');
  }
  try {
    await app.activateSyncConnection('second', identity, activated.connectionId);
    throw new Error('Identity rewrite unexpectedly succeeded');
  } catch (error) {
    check(/identity cannot change/.test(error.message), 'Unexpected immutable identity error');
  }
  checks.push('production connection switch retains immutable identity and old outbox and rejects stale activation');

  const receipt = { receiptId: 'receipt', destinationConnectionId: 'second', previewDigest: 'fixture-preview',
    sourceCandidateMap: { sourceA: 'destination-a', sourceB: 'destination-b' }, acknowledgedOperationIds: [] };
  await app.saveSyncImportReceipt(receipt);
  await Promise.all(['destination-a', 'destination-b'].map(id =>
    app.saveSyncImportReceipt({ ...receipt, acknowledgedOperationIds: [id] })));
  try {
    await app.saveSyncImportReceipt({ ...receipt, acknowledgedOperationIds: ['outside'] });
    throw new Error('Unexpected receipt acknowledgement succeeded');
  } catch (error) {
    check(/outside the confirmed receipt/.test(error.message), 'Unexpected receipt acknowledgement error');
  }
  const [savedReceipt] = await app.getAllItems('syncImports');
  equal(savedReceipt.acknowledgedOperationIds, ['destination-a', 'destination-b'], 'Receipt lost verified progress');
  equal(savedReceipt.sourceCandidateMap, receipt.sourceCandidateMap, 'Receipt retry changed source provenance');
  checks.push('production import receipt retry preserves provenance and unions verified progress');

  const confirmedIdentity = { ...identity, spreadsheetId: 'confirmed-sheet', workspaceId: 'verified-workspace' };
  const target = await app.stageSyncConnection('verified', confirmedIdentity);
  const verifiedScope = { libraryId, workspaceId: confirmedIdentity.workspaceId };
  const verifiedRow = { ...incomingRow, ...verifiedScope };
  const verifiedField = { ...field, ...verifiedScope, candidates: [{ value: true }] };
  try {
    await app.commitSyncReplay(target.connectionId, verifiedScope, target.generation, [verifiedRow],
      [{ ...verifiedField, libraryId: '123' }], true, activated.connectionId);
    throw new Error('Invalid verified merge unexpectedly succeeded');
  } catch (error) {
    check(/Wrong replay field scope/.test(error.message), 'Unexpected verified merge rollback error');
  }
  equal((await app.getActiveSyncConnection(libraryId)).connectionId, activated.connectionId,
    'Invalid merge switched the active connection');
  await app.commitSyncReplay(target.connectionId, verifiedScope, target.generation, [verifiedRow], [verifiedField],
    true, activated.connectionId);
  equal((await app.getActiveSyncConnection(libraryId)).connectionId, target.connectionId, 'Verified merge did not activate');
  equal((await app.getAllItems('scopedMetadata'))[0].value, true, 'Verified merge was not projected');
  checks.push('production verified merge applies projection and switches connection atomically');

  const legacy = await result(open(indexedDB, fixture.databaseVersion, seedLegacy));
  const frame = document.createElement('iframe');
  const loaded = new Promise(resolve => { frame.onload = resolve; });
  frame.src = '/peer';
  document.body.append(frame);
  await loaded;
  const peerFactory = frame.contentWindow.indexedDB;
  const peerApp = await frame.contentWindow.loadFixtureStorage();
  const concurrent = ['one', 'two'].map(opId => ({ ...row, opId, field: 'position', payloadJson: opId }));
  await Promise.all(concurrent.map((operation, index) =>
    (index === 0 ? app : peerApp).commitSyncEdit({ ...key, field: 'position', value: operation.opId }, connection.connectionId, operation)));
  const reopenedApp = await result(indexedDB.open('GistHubDB'));
  const saved = await result(reopenedApp.transaction('syncOutbox').objectStore('syncOutbox').getAll());
  equal(saved.map(entry => entry.opId), ['local', 'one', 'two'], 'Production cross-context writes did not survive reopening');
  reopenedApp.close();
  checks.push('production cross-context edits retain both operations after reopening');

  const abortedUpgrade = open(peerFactory, 5, (db, transaction) => {
    db.createObjectStore('rolledBack');
    transaction.objectStore('profiles').clear();
    transaction.abort();
  });
  let wasBlocked = false;
  abortedUpgrade.onblocked = () => { wasBlocked = true; legacy.close(); };
  try {
    await result(abortedUpgrade);
    throw new Error('Upgrade unexpectedly succeeded');
  } catch (error) {
    check(error.name === 'AbortError' && wasBlocked, 'Upgrade did not block and roll back');
  }
  const reopenedLegacy = await result(open(indexedDB, 4));
  check(!reopenedLegacy.objectStoreNames.contains('rolledBack'), 'Aborted schema change survived');
  equal(await result(reopenedLegacy.transaction('profiles').objectStore('profiles').getAll()), fixture.profiles, 'Aborted upgrade changed legacy profiles');
  reopenedLegacy.close();

  // A reference upgrade in this disposable database defines the fixture contract for T009.
  const primary = await result(open(indexedDB, 5, db => {
    for (const [name, keyPath] of Object.entries(syncKeys)) db.createObjectStore(name, { keyPath });
  }));
  for (const name of Object.keys(legacyKeys)) {
    const rows = await result(primary.transaction(name).objectStore(name).getAll());
    equal(rows, [...fixture[name]].sort((a, b) => a[legacyKeys[name]] < b[legacyKeys[name]] ? -1 : 1), 'Copied '+name+' changed during upgrade');
  }
  equal(await result(primary.transaction('scopedMetadata').objectStore('scopedMetadata').getAll()), [], 'Upgrade inferred ownership for legacy groups');
  checks.push('blocked-upgrade recovery, upgrade rollback and preservation of copied profiles, gist bodies and groups');

  const aliasToLibrary = new Map([['alice', '9007199254740993'], ['bob', '9007199254740994']]);
  const scoped = fixture.gists.map(gist => ({
    libraryId: aliasToLibrary.get(gist.cacheOwnerUsername.trim().toLowerCase()),
    entityId: gist.id,
    bookmarked: gist.isBookmarked
  }));
  check(scoped.every(row => row.libraryId), 'An authenticated numeric mapping was missing');
  const mapping = primary.transaction('scopedMetadata', 'readwrite');
  const mapped = done(mapping);
  for (const row of scoped) mapping.objectStore('scopedMetadata').put(row);
  await mapped;
  const get = (db, store, key) => result(db.transaction(store).objectStore(store).get(key));
  const [alice, bob] = scoped.map(row => row.libraryId);
  equal((await get(primary, 'scopedMetadata', [alice, 'shared'])).bookmarked, true, 'Alice metadata was overwritten');
  equal((await get(primary, 'scopedMetadata', [bob, 'shared'])).bookmarked, false, 'Bob metadata was overwritten');
  checks.push('numeric library mapping preserves same-gist isolation');

  const original = { connectionId: 'origin', libraryId: alice, workspaceId: 'workspace-a', disconnected: true };
  const replacement = { connectionId: 'replacement', libraryId: alice, workspaceId: 'workspace-b', disconnected: false };
  const item = fixture.expected.metadataOnlyReference;
  const peer = await result(open(peerFactory, 5));
  function edit(db, opId, abort = false) {
    const transaction = db.transaction(['scopedMetadata', 'syncConnections', 'syncOutbox', 'syncJournal'], 'readwrite');
    const completed = done(transaction);
    const metadata = transaction.objectStore('scopedMetadata');
    const request = metadata.get([alice, item]);
    request.onsuccess = () => {
      const count = (request.result?.count ?? 0) + 1;
      const operation = { ...original, opId, entityId: item, count };
      metadata.put({ libraryId: alice, entityId: item, count });
      transaction.objectStore('syncConnections').put(original);
      transaction.objectStore('syncOutbox').put(operation);
      transaction.objectStore('syncJournal').put(operation);
      if (abort) transaction.abort();
    };
    return completed;
  }
  try {
    await edit(primary, 'abort', true);
    throw new Error('Fault injection did not abort');
  } catch (error) {
    check(error.message === 'Transaction aborted', 'Unexpected rollback error');
  }
  for (const [store, key] of [
    ['scopedMetadata', [alice, item]], ['syncConnections', 'origin'],
    ['syncOutbox', ['origin', 'abort']], ['syncJournal', ['workspace-a', alice, 'abort']]
  ]) equal(await get(peer, store, key), undefined, 'Uncommitted data survived in '+store);
  await Promise.all([edit(primary, 'local-1'), edit(peer, 'local-2')]);
  equal((await get(primary, 'scopedMetadata', [alice, item])).count, 2, 'Cross-context edit lost an update');

  const incoming = primary.transaction(['scopedMetadata', 'syncConnections', 'syncJournal'], 'readwrite');
  const replayed = done(incoming);
  incoming.objectStore('syncConnections').put(replacement);
  incoming.objectStore('syncJournal').put({ ...replacement, opId: 'remote', entityId: item, count: 3 });
  incoming.objectStore('scopedMetadata').put({ libraryId: alice, entityId: item, count: 3 });
  await replayed;
  primary.close();
  peer.close();
  frame.remove();

  // Reopen through a new browsing context and verify committed and rolled-back data.
  const reloadFrame = document.createElement('iframe');
  const reloaded = new Promise(resolve => { reloadFrame.onload = resolve; });
  reloadFrame.src = '/peer';
  document.body.append(reloadFrame);
  await reloaded;
  const recovered = await result(open(reloadFrame.contentWindow.indexedDB, 5));
  equal((await get(recovered, 'scopedMetadata', [alice, item])).count, 3, 'Committed replay did not survive reopening');
  const pending = await result(recovered.transaction('syncOutbox').objectStore('syncOutbox').getAll());
  equal(pending.map(row => [row.connectionId, row.workspaceId, row.opId, row.count]),
    [['origin', 'workspace-a', 'local-1', 1], ['origin', 'workspace-a', 'local-2', 2]], 'Outbox echoed replay or moved original writes');
  equal((await get(recovered, 'syncJournal', ['workspace-b', alice, 'remote'])).count, 3, 'Scoped replay journal was lost');
  recovered.close();
  reloadFrame.remove();
  checks.push('atomic rollback, cross-context serialization, reopen recovery, no replay echo and disconnected-origin retention');
  return checks;
}

const temp = await mkdtemp(path.join(os.tmpdir(), 'gisthub-storage-fixture-'));
const database = 'T008-fixture-' + crypto.randomUUID();
let finish;
let fail;
const completion = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
const server = http.createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/result') {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const report = JSON.parse(body);
      response.end('Recorded');
      if (report.error) fail(new Error(report.error));
      else finish(report.checks);
    } catch (error) { fail(error); }
    return;
  }
  if (request.url === '/indexedDb.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    return response.end(appModule);
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/peer') return response.end("<title>Fixture peer</title><script>window.loadFixtureStorage = () => import('/indexedDb.js');</script>");
  response.end(`<!doctype html><body><script type="module">
    try {
      const checks = await (${checkStorage})(${JSON.stringify(fixture).replaceAll('<', '\\u003c')}, ${JSON.stringify(database)});
      await fetch('/result', { method: 'POST', body: JSON.stringify({ checks }) });
    } catch (error) {
      await fetch('/result', { method: 'POST', body: JSON.stringify({ error: error.stack }) });
    }
  </script></body>`);
});
let child;
let timeout;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  child = spawn(browser, ['--headless=new', '--no-first-run', '--disable-background-networking',
    '--user-data-dir='+temp, 'http://127.0.0.1:'+server.address().port], { stdio: 'ignore', windowsHide: true });
  child.once('error', fail);
  child.once('exit', code => fail(new Error('Chromium exited before the fixture completed: '+code)));
  timeout = setTimeout(() => fail(new Error('Timed out waiting for storage fixture results')), 30000);
  for (const check of await completion) console.log('PASS: '+check);
  console.log('App upgrade and transaction entry points verified using a disposable browser profile.');
} finally {
  clearTimeout(timeout);
  if (child && child.exitCode === null && child.pid) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  server.closeAllConnections();
  server.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
