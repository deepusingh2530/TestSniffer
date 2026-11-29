import type { DomSnapshot, SnapshotElement, SnapshotBudget } from '@testsniffer/core';

/**
 * Bounded, sanitized structural snapshot extractor (section 2.B).
 *
 * Runs entirely in-page, captures only what locator synthesis needs
 * (role / name / testid / label / anchors), strips scripts, hidden content and
 * sensitive input values, and enforces strict node + byte budgets so payloads
 * stay small, predictable and fast. Raw HTML dumps are never taken.
 */

export interface SnapshotOptions {
  nodeBudget: number;
  byteBudget: number;
  /** Include offscreen/invisible elements (default false). */
  includeHidden?: boolean;
}

interface RawElement {
  path: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  testId?: string;
  label?: string;
  placeholder?: string;
  title?: string;
  inputType?: string;
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  landmarks: string[];
  attributes: Record<string, string>;
}

/**
 * Serialized extractor - injected via `page.evaluate`. MUST be fully
 * self-contained (no module-scope references): Playwright stringifies this
 * function into the browser context where outer bindings do not exist.
 */
function extractInPage(opts: { nodeBudget: number; includeHidden: boolean }): {
  url: string;
  title: string;
  elements: RawElement[];
  truncated: boolean;
} {
  const CANDIDATE_SELECTOR = [
    'button',
    'a[href]',
    'input',
    'select',
    'textarea',
    'summary',
    'label',
    '[role]',
    '[data-testid]',
    '[data-test-id]',
    '[data-cy]',
    '[aria-label]',
    '[placeholder]',
    '[title]',
    '[contenteditable]:not([contenteditable="false"])',
    'h1',
    'h2',
    'h3',
    'h4',
    'main',
    'nav',
    'header',
    'footer',
    'form',
    'dialog',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const ATTR_ALLOWLIST = [
    'id',
    'role',
    'type',
    'name',
    'href',
    'for',
    'placeholder',
    'title',
    'aria-label',
    'aria-labelledby',
    'aria-describedby',
    'aria-hidden',
    'aria-expanded',
    'aria-selected',
    'aria-checked',
    'aria-current',
    'data-testid',
    'data-test-id',
    'data-cy',
    'alt',
    'autocomplete',
    'disabled',
    'checked',
    'selected',
    'contenteditable',
    'tabindex',
  ];

  const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden']);
  const MAX_TEXT = 120;
  const MAX_ATTR_VALUE = 160;
  const MAX_PATH_DEPTH = 6;
  const MAX_LANDMARKS = 6;

  const implicitRole = (el: Element): string | undefined => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    switch (tag) {
      case 'button':
        return 'button';
      case 'a':
        return el.hasAttribute('href') ? 'link' : undefined;
      case 'input':
        if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'search') return 'searchbox';
        if (['text', 'email', 'url', 'tel', 'number', 'date', 'time', ''].includes(type)) return 'textbox';
        return undefined;
      case 'select':
        return el.hasAttribute('multiple') ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'header':
        return el.closest('article, section, aside, nav') ? 'region' : 'banner';
      case 'footer':
        return el.closest('article, section, aside, nav') ? 'contentinfo' : 'region';
      case 'form':
        return 'form';
      case 'dialog':
        return 'dialog';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
      case 'th':
        return 'cell';
      case 'summary':
        return 'button';
      case 'ul':
      case 'ol':
        return 'list';
      case 'li':
        return 'listitem';
      case 'img':
        return 'img';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'option':
        return 'option';
      default:
        return undefined;
    }
  };

  const labelledByText = (el: Element): string | undefined => {
    const byId = el.getAttribute('aria-labelledby');
    if (byId) {
      const parts = byId
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ')
        .trim();
      if (parts) return parts.slice(0, MAX_TEXT);
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim().slice(0, MAX_TEXT);
    if (el.id) {
      const wrap = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (wrap) {
        const t = (wrap.textContent || '').trim();
        if (t) return t.slice(0, MAX_TEXT);
      }
    }
    const wrapping = el.closest('label');
    if (wrapping) {
      const t = (wrapping.textContent || '').trim();
      if (t) return t.slice(0, MAX_TEXT);
    }
    const alt = el.getAttribute('alt');
    if (alt) return alt.trim().slice(0, MAX_TEXT);
    const title = el.getAttribute('title');
    if (title) return title.trim().slice(0, MAX_TEXT);
    return undefined;
  };

  const accessibleName = (el: Element, role: string | undefined): string | undefined => {
    const labelled = labelledByText(el);
    if (labelled) return labelled;
    const tag = el.tagName.toLowerCase();
    if (['button', 'a', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'option', 'label'].includes(tag) || role === 'button' || role === 'link' || role === 'heading') {
      const t = (el as HTMLElement).innerText || (el.textContent || '');
      const trimmed = t.replace(/\s+/g, ' ').trim();
      if (trimmed) return trimmed.slice(0, MAX_TEXT);
    }
    const value = (el as HTMLInputElement).value;
    if (tag === 'input' && value && (el as HTMLInputElement).type === 'submit') {
      return value.slice(0, MAX_TEXT);
    }
    return undefined;
  };

  const cssPath = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== document.documentElement && parts.length < MAX_PATH_DEPTH) {
      const parent: Element | null = node.parentElement;
      if (!parent) break;
      const siblings = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
      const idx = siblings.indexOf(node);
      parts.unshift(`${node.tagName.toLowerCase()}${siblings.length > 1 ? `:nth-of-type(${idx + 1})` : ''}`);
      node = parent;
    }
    return parts.join(' > ');
  };

  const landmarkRoles = new Set(['banner', 'navigation', 'main', 'contentinfo', 'form', 'search', 'dialog', 'region', 'complementary']);

  const landmarksOf = (el: Element): string[] => {
    const out: string[] = [];
    let node = el.parentElement;
    while (node && out.length < MAX_LANDMARKS) {
      const explicit = node.getAttribute('role');
      const implicit = implicitRole(node);
      const role = explicit || implicit;
      if (role && landmarkRoles.has(role)) out.unshift(role);
      node = node.parentElement;
    }
    return out;
  };

  const isVisible = (el: Element): boolean => {
    const html = el as HTMLElement;
    if (el.hasAttribute('aria-hidden') && el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(html);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const rect = html.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return true;
  };

  const elements: RawElement[] = [];
  const seen = new Set<Element>();
  let truncated = false;

  for (const el of Array.from(document.querySelectorAll(CANDIDATE_SELECTOR))) {
    if (elements.length >= opts.nodeBudget) {
      truncated = true;
      break;
    }
    if (seen.has(el)) continue;
    seen.add(el);

    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
    if (tag === 'input') {
      const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (SENSITIVE_INPUT_TYPES.has(type)) {
        // Record the field's existence, never its value.
        elements.push({
          path: cssPath(el),
          tag,
          role: implicitRole(el),
          name: labelledByText(el),
          inputType: type,
          visible: isVisible(el),
          enabled: !(el as HTMLInputElement).disabled,
          editable: type !== 'hidden' && !(el as HTMLInputElement).readOnly,
          landmarks: landmarksOf(el),
          attributes: { 'data-sensitive': 'true' },
        });
        continue;
      }
    }

    const visible = isVisible(el);
    if (!visible && !opts.includeHidden) continue;

    const explicitRole = el.getAttribute('role') || undefined;
    const role = explicitRole || implicitRole(el);
    const attrs: Record<string, string> = {};
    for (const key of ATTR_ALLOWLIST) {
      const v = el.getAttribute(key);
      if (v !== null) attrs[key] = v.slice(0, MAX_ATTR_VALUE);
    }
    if (attrs['aria-hidden'] === 'true') continue;

    const text = ((el as HTMLElement).innerText || (el as HTMLElement).textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TEXT);

    elements.push({
      path: cssPath(el),
      tag,
      role,
      name: accessibleName(el, role),
      text: text || undefined,
      testId: el.getAttribute('data-testid') || el.getAttribute('data-test-id') || el.getAttribute('data-cy') || undefined,
      label: labelledByText(el),
      placeholder: el.getAttribute('placeholder') || undefined,
      title: el.getAttribute('title') || undefined,
      inputType: tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : undefined,
      visible,
      enabled: !((el as HTMLInputElement).disabled ?? false),
      editable:
        tag === 'textarea' ||
        (tag === 'input' && !SENSITIVE_INPUT_TYPES.has(((el as HTMLInputElement).type || '').toLowerCase()) && !(el as HTMLInputElement).readOnly) ||
        el.getAttribute('contenteditable') === 'true',
      landmarks: landmarksOf(el),
      attributes: attrs,
    });
  }

  return {
    url: window.location.href,
    title: document.title,
    elements,
    truncated,
  };
}

export async function captureSnapshot(
  page: { evaluate: <T, A>(fn: (arg: A) => T | Promise<T>, arg: A) => Promise<T> },
  options: SnapshotOptions
): Promise<DomSnapshot> {
  const raw = await page.evaluate(extractInPage, {
    nodeBudget: options.nodeBudget,
    includeHidden: options.includeHidden ?? false,
  });

  // Byte budget: trim from the tail until the serialized payload fits.
  let elements = raw.elements;
  let truncated = raw.truncated;
  const serialize = (els: SnapshotElement[]): number => Buffer.byteLength(JSON.stringify(els), 'utf8');
  let bytes = serialize(elements);
  while (bytes > options.byteBudget && elements.length > 1) {
    elements = elements.slice(0, Math.max(1, Math.floor(elements.length * 0.8)));
    truncated = true;
    bytes = serialize(elements);
  }

  const budget: SnapshotBudget = {
    nodeLimit: options.nodeBudget,
    byteLimit: options.byteBudget,
    nodes: elements.length,
    bytes,
    truncated,
  };

  return {
    capturedAt: new Date().toISOString(),
    url: raw.url,
    title: raw.title,
    budget,
    elements: elements as SnapshotElement[],
  };
}
