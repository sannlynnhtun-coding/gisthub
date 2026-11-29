import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../GistHub/wwwroot/js/googleSheetsSync.js', import.meta.url), 'utf8');
const { authorize, clearAuthorization, pickSpreadsheet, validateSpreadsheet } = await import(
  'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

const options = { clientId: 'fixture.apps.googleusercontent.com', projectNumber: '123', pickerApiKey: 'fixture-key' };
const originalFetch = globalThis.fetch;
let oauthOutcome;
let identity = { user: { permissionId: 'fixture-owner' } };
const fetches = [];
globalThis.fetch = async (url, request) => {
  fetches.push([String(url), request.method ?? 'GET']);
  assert.equal(request.headers.Authorization, 'Bearer fixture-token');
  return Response.json(identity);
};
globalThis.google = { accounts: { oauth2: { initTokenClient(config) {
  assert.equal(config.scope, 'https://www.googleapis.com/auth/drive.file');
  return { requestAccessToken: () => oauthOutcome(config) };
} } } };
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true, get() { throw new Error('Fixture must not persist tokens to localStorage'); }
});
Object.defineProperty(globalThis, 'sessionStorage', {
  configurable: true, get() { throw new Error('Fixture must not persist tokens to sessionStorage'); }
});

try {
  await assert.rejects(authorize({}), /configuration/);
  oauthOutcome = config => config.callback({ error: 'access_denied' });
  await assert.rejects(authorize(options), /denied/i);
  oauthOutcome = config => config.error_callback({ type: 'popup_closed' });
  await assert.rejects(authorize(options), /closed/i);
  oauthOutcome = config => config.callback({ access_token: 'fixture-token', expires_in: 3600 });
  identity = { user: {} };
  await assert.rejects(authorize(options), /stable Google identity/);
  identity = { user: { permissionId: 'fixture-owner' } };
  assert.deepEqual(await authorize(options), { permissionId: 'fixture-owner' });

  let pickerOutcome;
  class DocsView {
    setMimeTypes(mime) { assert.equal(mime, 'application/vnd.google-apps.spreadsheet'); return this; }
  }
  class PickerBuilder {
    addView(view) { assert(view instanceof DocsView); return this; }
    setAppId(id) { assert.equal(id, options.projectNumber); return this; }
    setDeveloperKey(key) { assert.equal(key, options.pickerApiKey); return this; }
    setOAuthToken(token) { assert.equal(token, 'fixture-token'); return this; }
    setOrigin(origin) { assert.equal(origin, 'http://localhost:5187'); return this; }
    setCallback(callback) { this.callback = callback; return this; }
    build() { return { setVisible: () => this.callback(pickerOutcome) }; }
  }
  globalThis.location = { origin: 'http://localhost:5187' };
  globalThis.google.picker = { DocsView, PickerBuilder, ViewId: { SPREADSHEETS: 'spreadsheets' },
    Action: { PICKED: 'picked', CANCEL: 'cancel' }, Response: { ACTION: 'action', DOCUMENTS: 'docs' }, Document: { ID: 'id' } };
  pickerOutcome = { action: 'cancel' };
  assert.equal(await pickSpreadsheet(options), null);
  for (const id of ['file-a', 'file-b']) {
    pickerOutcome = { action: 'picked', docs: [{ id, name: 'Same spreadsheet name' }] };
    assert.equal(await pickSpreadsheet(options), id);
  }

  const file = { id: 'file-a', mimeType: 'application/vnd.google-apps.spreadsheet', ownedByMe: true,
    owners: [{ permissionId: 'fixture-owner' }] };
  const manifest = [['format', 'gisthub-sync'], ['schemaVersion', '1'], ['workspaceId', '10000000-0000-4000-8000-000000000001'],
    ['githubUserId', '9007199254740993'], ['creatorGooglePermissionId', 'fixture-owner']];
  const header = ['opId', 'payloadHash', 'payloadJson'];
  assert.equal(validateSpreadsheet(file, manifest, header, 'fixture-owner', '9007199254740993').spreadsheetId, file.id);
  assert.throws(() => validateSpreadsheet({ ...file, ownedByMe: false }, manifest, header, 'fixture-owner', '9007199254740993'), /owned/i);
  assert.throws(() => validateSpreadsheet(file, manifest, header, 'fixture-owner', '123'), /scope/i);
  assert.throws(() => validateSpreadsheet(file, manifest.map(row => row[0] === 'schemaVersion' ? [row[0], '2'] : row), header, 'fixture-owner', '9007199254740993'), /schema/i);
  assert.throws(() => validateSpreadsheet(file, manifest.slice(0, -1), [], 'fixture-owner', '9007199254740993'), /initialization/i);
  clearAuthorization();
  await assert.rejects(pickSpreadsheet(options), /reconnect/i);
  oauthOutcome = config => config.callback({ access_token: 'fixture-token', expires_in: 0 });
  await assert.rejects(authorize(options), /expiry/i);
  assert(fetches.every(([, method]) => method === 'GET'), 'Authorization or selection wrote remote merge data');
  console.log('PASS: fixture OAuth and Picker outcomes, stable identity, spreadsheet scope and read-only selection.');
} finally {
  globalThis.fetch = originalFetch;
  delete globalThis.localStorage;
  delete globalThis.sessionStorage;
}
