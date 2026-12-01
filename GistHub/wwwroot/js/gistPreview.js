window.addMarkdownCodeCopyButton = (code) => {
    const pre = code.parentElement;
    if (pre.tagName !== 'PRE' || pre.parentElement.classList.contains('markdown-code-copy')) return;

    const source = code.textContent;
    const wrapper = document.createElement('div');
    wrapper.className = 'markdown-code-copy';
    const button = document.createElement('button');
    button.type = 'button';
    button.title = 'Copy code';
    button.setAttribute('aria-label', 'Copy code');
    button.innerHTML = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/></svg>';
    button.addEventListener('click', () => window.copyToClipboard(source));
    pre.replaceWith(wrapper);
    wrapper.append(pre, button);
};

window.highlightGistPreview = (element, source, language, filename) => {
    if (!element) return;
    // Reset from source, never from highlighted HTML, when a cached file changes.
    element.textContent = source;
    const highlighter = window.hljs;
    if (!highlighter) return;
    const aliases = { 'c#': 'csharp', 'c++': 'cpp', 'html': 'xml', 'jsx': 'javascript', 'tsx': 'typescript', 'shell': 'bash', 'shell script': 'bash', 'text': 'plaintext', 'plain text': 'plaintext' };
    const extensions = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', cs: 'csharp', py: 'python', html: 'xml', htm: 'xml', razor: 'xml', sh: 'bash', yml: 'yaml', md: 'markdown', txt: 'plaintext' };
    const declared = (language ?? '').trim().toLowerCase();
    const extension = (filename ?? '').split('.').pop().toLowerCase();
    const requested = Object.hasOwn(aliases, declared) ? aliases[declared] : declared;
    const fallback = Object.hasOwn(extensions, extension) ? extensions[extension] : extension;
    const resolved = highlighter.getLanguage(requested) ? requested :
        highlighter.getLanguage(fallback) ? fallback : 'plaintext';
    element.innerHTML = highlighter.highlight(source, { language: resolved, ignoreIllegals: true }).value;
    element.classList.add('hljs');
    element.dataset.previewLanguage = resolved;
};

window.renderGistMarkdownPreview = (element, source) => {
    if (!element) return;
    // Fail closed to readable source if either bundled dependency is unavailable.
    element.textContent = source;
    if (!window.marked || !window.DOMPurify) {
        element.style.whiteSpace = 'pre-wrap';
        return;
    }
    element.style.removeProperty('white-space');
    element.innerHTML = window.DOMPurify.sanitize(window.marked.parse(source, { breaks: true }), {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'style'],
        FORBID_ATTR: ['style', 'id', 'name']
    });
    element.querySelectorAll('a').forEach(link => {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.draggable = false;
    });
    element.querySelectorAll('pre code').forEach(block => {
        const language = Array.from(block.classList)
            .find(name => name.startsWith('language-'))?.slice(9) ?? '';
        window.highlightGistPreview(block, block.textContent, language, '');
    });
};
