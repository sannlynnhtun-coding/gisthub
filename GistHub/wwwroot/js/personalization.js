(() => {
    const watchers = new Map();
    window.watchGistHubPersonalization = reference => { const id = crypto.randomUUID(); const listener = () => reference.invokeMethodAsync('RefreshAppearance').catch(() => {}); watchers.set(id, listener); window.addEventListener('gisthub:appearance-changed', listener); return id; };
    window.unwatchGistHubPersonalization = id => { window.removeEventListener('gisthub:appearance-changed', watchers.get(id)); watchers.delete(id); };
    window.notifyGistHubAppearance = () => {
        for (const root of document.querySelectorAll('.neo-theme-picker')) {
            if(root.querySelector('[popover]')?.matches(':popover-open')) continue;
            root.dataset.savedTheme = window.getGistHubTheme(); root.dataset.savedFont = window.getGistHubFont(); root.dataset.savedStyle = window.getGistHubStyle();
            const name = window.getGistHubThemes().find(theme => theme.id === root.dataset.savedTheme)?.name || 'Themes';
            root.querySelector('.neo-theme-trigger__name').textContent = name;
            root.querySelector('.neo-theme-trigger').setAttribute('aria-label', `${name} page theme`);
        }
        window.dispatchEvent(new Event('gisthub:appearance-changed'));
    };
    const key = 'gisthub:background';
    const presets = { none: '', aurora: 'radial-gradient(ellipse at top left, #155e75, transparent 65%), linear-gradient(140deg, #172554, #581c87)', meadow: 'linear-gradient(130deg, #14532d, #65a30d, #fef3c7)', dusk: 'linear-gradient(135deg, #312e81, #be185d, #fdba74)' };
    window.validateGistHubBackground = value => {
        if (!value || typeof value !== 'object' || !Object.hasOwn(presets, value.preset) ||
            !Number.isFinite(value.blur) || value.blur < 0 || value.blur > 30 ||
            !Number.isFinite(value.dim) || value.dim < 0 || value.dim > 80 || typeof value.glass !== 'boolean' ||
            typeof value.image !== 'string' || value.image.length > 2800000 ||
            (value.image && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value.image))) throw Error('Invalid background settings.');
        return { preset: value.preset, image: value.image, blur: value.blur, dim: value.dim, glass: value.glass };
    };
    window.getGistHubBackground = () => {
        try { return window.validateGistHubBackground(JSON.parse(localStorage.getItem(key))); } catch { return {preset:'none', image:'', blur:0, dim:25, glass:false}; }
    };
    window.applyGistHubBackground = (value, persist = true) => {
        value = window.validateGistHubBackground(value);
        if (persist) window.gistHubBackup.setPreference(key, JSON.stringify(value));
        const root = document.documentElement;
        root.dataset.wallpaper = String(!!value.image || value.preset !== 'none');
        root.dataset.glass = String(value.glass);
        root.style.setProperty('--workspace-image', value.image ? `url("${value.image}")` : presets[value.preset] || 'none');
        root.style.setProperty('--workspace-blur', `${value.blur}px`);
        root.style.setProperty('--workspace-dim', String(value.dim / 100));
    };
    window.uploadGistHubBackground = async input => {
        const file = input.files?.[0];
        if (!file) return null;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) throw Error('Choose a PNG, JPEG or WebP image up to 2 MB.');
        const image = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file); });
        return image;
    };
    window.getGistHubRecentThemes = () => {
        try { const ids = JSON.parse(localStorage.getItem('gisthub:recent-themes') || '[]'); return window.getGistHubThemes().filter(theme => ids.includes(theme.id)).sort((a,b) => ids.indexOf(a.id)-ids.indexOf(b.id)); } catch { return []; }
    };
    window.applyGistHubBackground(window.getGistHubBackground(), false);
})();
