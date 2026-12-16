async function testWorkspaceLayouts() {
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const settle = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const choose = async value => {
        const button = document.querySelector(`[data-workspace-layout="${value}"]`);
        button.click();
        const selector = { excel: '.excel-workspace', admin: '.admin-portal:not(.modern-workspace)', modern: '.modern-workspace' }[value];
        for (let i = 0; i < 60 && (localStorage.getItem('gisthub:workspace-layout') !== value || !document.querySelector(selector)); i++) await settle();
        check(document.querySelector(selector), 'Selected workspace is rendered');
        check(localStorage.getItem('gisthub:workspace-layout') === value, 'Layout choice persists');
        check(button.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('.workspace-layout-toggle [aria-pressed=true]').length === 1, 'Only the chosen layout is pressed');
    };
    await choose('excel');
    check(document.querySelector('.excel-workspace') && document.querySelectorAll('.workspace-tabs [role="tab"]').length === 9, 'Original Excel ribbon restored');
    const setItem = Storage.prototype.setItem;
    try {
        Storage.prototype.setItem = function(key, value) { if (key === 'gisthub:workspace-layout') throw Error('Storage denied'); return setItem.call(this, key, value); };
        document.querySelector('[data-workspace-layout=admin]').click();
        for (let i = 0; i < 60 && !document.querySelector('.workspace-layout-error'); i++) await settle();
        check(document.querySelector('.excel-workspace') && document.querySelector('[data-workspace-layout=excel]').getAttribute('aria-pressed') === 'true', 'Failed save keeps layout and chooser consistent');
        check(localStorage.getItem('gisthub:workspace-layout') === 'excel', 'Failed save preserves previous preference');
    } finally { Storage.prototype.setItem = setItem; }
    await choose('admin');
    const settings = await import('/js/localSettings.js');
    const backup = JSON.parse(await settings.createBackup());
    check(backup.preferences['gisthub:workspace-layout'] === 'admin', 'Backup includes layout');
    await settings.inspectBackup(JSON.stringify(backup));
    backup.preferences['gisthub:workspace-layout'] = 'invalid-layout';
    let rejected = false;
    try { await settings.inspectBackup(JSON.stringify(backup)); } catch (error) { rejected = error.message.includes('Invalid workspace layout'); }
    check(rejected, 'Restore rejects unsupported layouts');
    const data = document.querySelector('#workspace-tab-Data');
    data.click();
    const group = document.getElementById(data.getAttribute('aria-controls'));
    for (let i = 0; i < 60 && group.hidden; i++) await settle();
    check(!group.hidden && group.querySelector('[data-testid="json-parser-menu-item"]'), 'Data children belong below Data parent');
    check(data.nextElementSibling === group, 'Dropdown is directly after its parent');
    data.click();
    for (let i = 0; i < 60 && !group.hidden; i++) await settle();
    check(group.hidden && data.getAttribute('aria-expanded') === 'false', 'Parent toggles its dropdown closed');
    const markdown = document.querySelector('#workspace-tab-Markdown');
    markdown.click();
    for (let i = 0; i < 60 && markdown.getAttribute('aria-expanded') !== 'true'; i++) await settle();
    check(document.querySelector('#workspace-submenu-Markdown [data-testid="markdown-live-preview-menu-item"]'), 'Markdown shows only related child commands');
    check(group.hidden, 'Previous parent stays closed');
    await choose('excel');
    check(document.querySelector('#workspace-commands [data-testid="markdown-live-preview-menu-item"]'), 'Switching layout preserves selected category');
    await choose('admin');
    check(document.querySelector('#workspace-submenu-Markdown [data-testid="markdown-live-preview-menu-item"]'), 'Switching back preserves dropdown contents');
    await choose('modern');
    check(document.querySelector('.modern-item a[href="./?prompts=recent"]'), 'Modern sidebar exposes prompt filters');
    check(document.querySelector('.modern-item a[href="./my-gists?tags=true"]'), 'Modern sidebar exposes the tag filter');
    check(document.querySelector('#workspace-submenu-Markdown [data-testid="markdown-live-preview-menu-item"]'), 'Modern keeps the active tool category');
    const modernBackup = JSON.parse(await settings.createBackup());
    check(modernBackup.preferences['gisthub:workspace-layout'] === 'modern', 'Backup includes Modern');
    await settings.inspectBackup(JSON.stringify(modernBackup));
    await choose('admin');
    return 'PASS: Modern, Excel and Admin selection, backups, parent dropdowns and preserved command selection.';
}
