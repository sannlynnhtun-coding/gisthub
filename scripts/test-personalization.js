// Run checkPersonalization() in a loaded /settings page on a test origin.
async function checkPersonalization() {
    const check = (value, message) => { if (!value) throw Error(message); };
    const settle = () => new Promise(resolve => setTimeout(resolve, 150));
    const choose = async (index, value) => {
        const select = document.querySelectorAll('#personalization .personalization-controls > label > select')[index];
        select.value = value; select.dispatchEvent(new Event('change', { bubbles:true })); await settle();
    };
    await choose(1, 'roboto'); await choose(2, 'developer-fira-code');
    await choose(1, 'lora');
    check(window.getGistHubCodeFont() === 'developer-fira-code', 'UI font must preserve the explicit code font');
    const input = document.querySelector('#personalization input[type=search]');
    input.value = 'nord'; input.dispatchEvent(new Event('input', {bubbles:true})); await settle();
    const result = document.querySelector('.personalization-theme-results button');
    check(result?.textContent.toLowerCase().includes('nord'), 'Quick find must expose matching themes');
    result.click(); await settle();
    check(window.getGistHubThemes().find(t => t.id === window.getGistHubTheme()).name === 'Nord', 'Search result must commit its theme');
    check(window.getGistHubFont() === 'lora' && window.getGistHubCodeFont() === 'developer-fira-code', 'Theme changes must preserve both fonts');
    const root = document.querySelector('.workspace-appearance .neo-theme-picker');
    const panel = root.querySelector('[popover]');
    panel.showPopover(); await settle();
    const preview = panel.querySelector('[data-appearance-kind=themes][data-theme-option=dark]');
    preview.dispatchEvent(new PointerEvent('pointerover', {bubbles:true}));
    check(window.getGistHubTheme() === 'dark', 'Hover must preview');
    panel.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true})); await settle();
    check(window.getGistHubThemes().find(t => t.id === window.getGistHubTheme()).name === 'Nord', 'Escape must restore the externally selected theme');
    await choose(3, 'aurora');
    const sliders = document.querySelectorAll('#personalization input[type=range]');
    sliders[0].value = '12'; sliders[0].dispatchEvent(new Event('input', {bubbles:true})); await settle();
    check(window.getGistHubBackground().blur === 12, 'Blur slider must persist');
    check(document.documentElement.dataset.wallpaper === 'true', 'Background must render');
    const settings = await import('/js/localSettings.js');
    const json = await settings.createBackup();
    const backup = JSON.parse(json);
    check(backup.preferences['gisthub:code-font'] === 'developer-fira-code', 'Full backup must include code font');
    check(JSON.parse(backup.preferences['gisthub:background']).blur === 12, 'Full backup must include background');
    const sharing = await import('/js/appearanceSharing.js');
    const appearance = JSON.parse(await sharing.exportAppearance(root));
    check(appearance.codeFont === 'developer-fira-code' && appearance.background.blur === 12, 'Copy appearance must include new preferences');
    await settings.inspectBackup(json);
    const bytes = settings.zipBackup(json);
    check(new DataView(bytes.buffer).getUint32(0,true) === 0x04034b50, 'Download must produce ZIP');
    check(new TextDecoder().decode(bytes.slice(41, 41 + new TextEncoder().encode(json).length)) === json, 'ZIP must contain the exact backup JSON');
    const onlySettings = JSON.parse(await settings.createBackup('settings'));
    const onlyBookmarks = JSON.parse(await settings.createBackup('bookmarks'));
    check(!onlySettings.gists.length && !Object.keys(onlyBookmarks.preferences).length, 'Partial exports must respect scope');
    window.applyGistHubCodeFont('jetbrains-mono');
    await settings.restoreBackup(json, 'settings');
    check(localStorage.getItem('gisthub:code-font') === 'developer-fira-code', 'Restore must recover the code font');
    let rejected = false;
    try { const bad = JSON.parse(json); bad.preferences['github-token'] = 'secret'; await settings.inspectBackup(JSON.stringify(bad)); } catch { rejected = true; }
    check(rejected, 'Credentials must not be accepted as settings');
    check(document.documentElement.scrollWidth <= innerWidth, 'Settings must fit the viewport');
    return 'PASS: independent fonts, theme search/save, preview cancellation, background blur, appearance sharing, ZIP payload, scoped backups, restore, credential rejection and viewport width.';
}
