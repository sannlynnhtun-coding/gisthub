// Store only authored prompts and per-account preferences. GitHub file contents stay in IndexedDB.
const snapshots = new Map();
let activeRoot;

export function load(key) {
    const raw = localStorage.getItem(key);
    const value = raw === null ? null : JSON.parse(raw);
    if (raw !== null && (!Array.isArray(value?.prompts) || !Array.isArray(value.pins) ||
        !Array.isArray(value.favorites) || !value.copies)) throw new Error("Invalid prompt library");
    snapshots.set(key, raw);
    return value;
}

export function save(key, value) {
    if (localStorage.getItem(key) !== snapshots.get(key)) return false;
    const raw = JSON.stringify(value);
    localStorage.setItem(key, raw);
    snapshots.set(key, raw);
    return true;
}

export function bind(root) {
    activeRoot = root;
    const search = root.querySelector('input[type=search]');
    if (matchMedia('(min-width: 768px) and (pointer: fine)').matches &&
        (document.activeElement === document.body || document.activeElement.matches('h1')) &&
        root.getClientRects().length && !root.closest('[inert]')) {
        search.focus({ preventScroll: true });
    }
    search.addEventListener('keydown', event => {
        if (event.isComposing) event.stopPropagation();
        else if (!event.ctrlKey && !event.altKey && !event.metaKey && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) event.preventDefault();
    });
}

export function unbind(root, key) {
    if (activeRoot === root || !activeRoot?.isConnected) {
        activeRoot = null;
        snapshots.delete(key);
    }
}

document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !activeRoot?.isConnected || !activeRoot.getClientRects().length ||
        event.isComposing || event.ctrlKey || event.metaKey ||
        event.target.closest('input,textarea,select,[contenteditable=true]') ||
        activeRoot.closest('[inert]') || document.querySelector('dialog[open], [role=dialog]:not([hidden]), :popover-open, .is-navigation-open')) return;
    if (event.key === '/' && !event.altKey) {
        event.preventDefault();
        const search = activeRoot.querySelector('input[type=search]');
        search.focus();
        search.select();
    }
    if (event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        activeRoot.querySelector('[data-new-prompt]').click();
    }
});

export function resetResults(root) {
    const list = root.querySelector('.dual .home-prompt-grid');
    if (list) list.scrollTop = 0;
}

export function reveal(root, index) {
    root.querySelectorAll('[data-prompt]')[index]?.scrollIntoView({block:'nearest', inline:'nearest'});
}

export function openPanel(dialog) {
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector('input')?.focus());
}

export function closePanel(dialog) {
    dialog.close();
}
