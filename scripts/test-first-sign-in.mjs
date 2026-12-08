import assert from 'node:assert/strict';

export async function checkFirstSignIn({ evaluate, waitFor }) {
  await waitFor("!!document.querySelector('#login-token')", 'login form', 60000);
  await evaluate(`(() => {
    const originalFetch = window.fetch;
    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status, headers: {'Content-Type': 'application/json'}
    });
    window.fixture = { failPull: true, failPublish: true, requests: [] };
    window.fetch = async (input, options) => {
      const url = new URL(input.url ?? input, location.href);
      if (url.hostname !== 'api.github.com') return originalFetch(input, options);
      const method = options?.method ?? input.method ?? 'GET';
      const token = new Headers(options?.headers ?? input.headers).get('Authorization');
      fixture.requests.push({ path: url.pathname, method, token });
      const login = token === 'Bearer alice-token' ? 'alice' : 'bob';
      if (url.pathname === '/user') return json({ login });
      if (url.pathname === '/gists' && method === 'GET') {
        if (login === 'bob') {
          await new Promise(resolve => setTimeout(resolve, 500));
          if (fixture.failPull) return json({ message: 'Unavailable' }, 503);
        }
        return json([]);
      }
      if (url.pathname === '/gists' && method === 'POST') {
        if (fixture.failPublish) return json({ message: 'Not Found' }, 404);
        const data = JSON.parse(await new Response(options?.body ?? input.body).text());
        const files = Object.fromEntries(Object.entries(data.files).map(([filename, file]) => [filename, { ...file, filename }]));
        return json({ ...data, id: 'first-gist', owner: { login }, files,
          created_at: '2026-11-23T00:00:00Z', updated_at: '2026-11-23T00:00:00Z' }, 201);
      }
      return json([]);
    };
  })()`);

  const input = (selector, value, event) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
  })()`);
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const clickButton = label => evaluate(`Array.from(document.querySelectorAll('button')).find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`);
  const login = async (name, token) => {
    await waitFor("!!document.querySelector('#login-token')", `${name}'s sign-in form`);
    await input('#login-profile-name', name, 'change');
    await input('#login-token', token, 'change');
    await evaluate("document.querySelector('.neo-login-screen form').requestSubmit()");
    await waitFor(`document.querySelector('#profile-dropdown strong')?.textContent === ${JSON.stringify(name)}`, `${name}'s signed-in profile`);
  };
  const openAccounts = async () => {
    await click('[aria-label="Open profile menu"]');
    await click('[aria-controls="profile-account-list"]');
  };

  await login('Alice', 'alice-token');
  await openAccounts();
  await clickButton('Add another account');
  await login('Bob', ' bob-token ');
  await openAccounts();
  await waitFor(`!!document.querySelector('[aria-label="Switch to alice"]') &&
    document.querySelector('[aria-label="Switch to bob"]')?.getAttribute('aria-current') === 'true'`, 'both accounts on the first open');
  await click('[aria-label="Open profile menu"]');

  await click('a[href="/my-gists"], a[href="my-gists"]');
  await waitFor("document.querySelector('main')?.textContent.includes('Pulling your gists')", 'active pull');
  await waitFor("document.querySelector('main [role=alert]')?.textContent.includes('Sync could not finish')", 'sync failure');
  assert.equal(await evaluate("document.querySelector('main').textContent.includes('No gist files yet')"), false);
  await evaluate('fixture.failPull = false');
  await clickButton('Retry sync');
  await waitFor("document.querySelector('main')?.textContent.includes('No gist files yet')", 'successful empty collection');
  assert.equal(await evaluate("document.querySelector('main').textContent.includes('Pulling your gists')"), false);

  await click('[aria-label="New snippet"]');
  await waitFor("!!document.querySelector('#gist-description')", 'new snippet editor');
  await input('#gist-description', 'First snippet', 'input');
  await input('#gist-filename', 'first.txt', 'input');
  await input('[aria-label="Gist content"]', 'First content', 'input');
  await clickButton('Publish to GitHub');
  await waitFor("document.querySelector('main [role=alert]')?.textContent.includes('Gists read and write')", 'publish permission guidance');
  await evaluate('fixture.failPublish = false');
  await clickButton('Publish to GitHub');
  await waitFor("location.pathname === '/my-gists' && document.querySelector('main')?.textContent.includes('First snippet')", 'published gist in the new account');
  assert.deepEqual(await evaluate("fixture.requests.filter(request => request.method === 'POST')"), [
    { path: '/gists', method: 'POST', token: 'Bearer bob-token' },
    { path: '/gists', method: 'POST', token: 'Bearer bob-token' }
  ]);
  console.log('PASS: first-time account switching, collection loading and retry, and first-gist publishing.');
}
