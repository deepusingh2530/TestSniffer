import type { DomSnapshot, LocatorCandidate, SnapshotElement } from '@testsniffer/core';

/**
 * Locator candidate synthesis & drift classification (section 2.C).
 *
 * Deterministic and offline-first: resilient semantic locators are ranked
 * strictly above positional CSS/XPath. Confidence is a *pre-verification*
 * score; the verifier in `verify.ts` is what actually earns acceptance.
 */

export interface SynthesizeContext {
  /** The locator/expression that failed (best-effort text). */
  original?: string;
  /** The action being attempted: click | fill | check | selectOption | ... */
  action: string;
  /** The failure message (used for drift-token matching). */
  errorText: string;
  maxCandidates?: number;
}

const SEMANTIC_BASE: Record<string, number> = {
  'data-testid': 0.72,
  role: 0.62,
  label: 0.6,
  placeholder: 0.55,
  text: 0.5,
  title: 0.45,
  cssId: 0.4,
  cssPath: 0.15,
};

/** Selector plumbing words that carry no intent. */
const META_TOKENS = new Set([
  'data',
  'testid',
  'test',
  'cy',
  'css',
  'xpath',
  'selector',
  'locator',
  'nth',
  'type',
  'role',
  'name',
  'class',
  'attr',
  'attribute',
  'getby',
  'getbyrole',
  'getbylabel',
  'getbyplaceholder',
  'getbytext',
  'getbytitle',
  'getbytestid',
  'exact',
  'true',
  'false',
]);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'not', 'but', 'you', 'all', 'can', 'her', 'was', 'one', 'our', 'out',
  'has', 'had', 'who', 'its', 'now', 'this', 'that', 'with', 'from', 'into', 'over', 'only',
  'also', 'very', 'just', 'like', 'some', 'more', 'most', 'other', 'each', 'both', 'than',
  'then', 'here', 'there', 'when', 'what', 'which', 'will', 'your', 'been', 'were', 'have',
]);

const SYNONYMS: Record<string, string> = {
  btn: 'button',
  txt: 'text',
  lbl: 'label',
  inp: 'input',
  chk: 'check',
  sel: 'select',
  drp: 'dropdown',
  nav: 'navigation',
  frm: 'form',
  img: 'image',
};

/** Distinctive intent tokens extracted from the failing selector. */
export function intentTokens(original?: string): Set<string> {
  if (!original || original === '<unknown>') return new Set();
  return new Set(
    original
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !META_TOKENS.has(t) && !STOPWORDS.has(t))
  );
}

function tokenMatches(tok: string, descriptorTokens: Set<string>): boolean {
  const want = SYNONYMS[tok] ?? tok;
  for (const raw of descriptorTokens) {
    const have = SYNONYMS[raw] ?? raw;
    if (have === want) return true;
    // Loose stem match: "submitting" ~ "submit", "sign-in" ~ "signin".
    if (want.length >= 4 && have.length >= 4 && (have.startsWith(want) || want.startsWith(have))) {
      return true;
    }
  }
  return false;
}

/**
 * Anti-false-green intent gate for externally proposed candidates (e.g. LLM):
 * if NONE of the failing selector's distinctive tokens appear in the candidate
 * itself, the proposal is penalized hard - we never click a random control
 * just because it is the only thing that responds.
 */
export function gateByIntent<
  T extends { engine: string; args: Array<string | Record<string, unknown>>; confidence: number; rationale: string }
>(
  candidates: T[],
  original?: string,
  penalty = 0.35
): T[] {
  const tokens = intentTokens(original);
  if (tokens.size === 0) return candidates;
  return candidates.map((c) => {
    const descriptor = new Set(
      `${c.engine} ${JSON.stringify(c.args)}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
    );
    const matched = [...tokens].some((t) => tokenMatches(t, descriptor));
    if (matched) return c;
    return {
      ...c,
      confidence: Math.max(0.05, Number((c.confidence - penalty).toFixed(3))),
      rationale: `${c.rationale} [intent-gate: no token from "${[...tokens].join(',')}" matched]`,
    };
  });
}

function tokenSet(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1)
  );
}

function similarity(a: string, b: string): number {
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

/** Elements eligible for the attempted interaction (actionability pre-filter). */
function actionCompatible(el: SnapshotElement, action: string): boolean {
  const { tag, inputType, editable, enabled, role } = el;
  switch (action) {
    case 'click':
    case 'tap':
    case 'hover':
      if (!enabled) return false;
      if (tag === 'button' || tag === 'a' || tag === 'summary') return true;
      if (inputType && ['submit', 'button', 'reset', 'checkbox', 'radio'].includes(inputType)) return true;
      if (role && ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].includes(role)) return true;
      if (tag === 'select' || tag === 'textarea') return false;
      return false;
    case 'fill':
    case 'type':
    case 'clear':
      return editable && enabled && (tag === 'input' || tag === 'textarea' || role === 'textbox');
    case 'check':
    case 'uncheck':
      return enabled && (inputType === 'checkbox' || inputType === 'radio' || role === 'checkbox' || role === 'radio');
    case 'selectOption':
      return enabled && tag === 'select';
    case 'press':
    case 'focus':
      return enabled;
    default:
      return true;
  }
}

function enginesFor(el: SnapshotElement): LocatorCandidate[] {
  const out: LocatorCandidate[] = [];
  const push = (
    engine: LocatorCandidate['engine'],
    args: Array<string | Record<string, unknown>>,
    base: number,
    rationale: string
  ) => {
    out.push({ engine, args, confidence: base, source: 'heuristic', rationale });
  };

  if (el.testId) {
    push('getByTestId', [el.testId], SEMANTIC_BASE['data-testid'], `data-testid="${el.testId}" survived drift`);
  }
  if (el.role && el.name) {
    push(
      'getByRole',
      [el.role, { name: el.name, exact: false }],
      SEMANTIC_BASE.role,
      `semantic role "${el.role}" with accessible name "${el.name}"`
    );
  }
  if (el.label && (el.tag === 'input' || el.tag === 'textarea' || el.tag === 'select')) {
    push('getByLabel', [el.label, { exact: false }], SEMANTIC_BASE.label, `label "${el.label}"`);
  }
  if (el.placeholder) {
    push('getByPlaceholder', [el.placeholder, { exact: false }], SEMANTIC_BASE.placeholder, `placeholder "${el.placeholder}"`);
  }
  if (el.name && (el.tag === 'button' || el.tag === 'a')) {
    push('getByText', [el.name, { exact: false }], SEMANTIC_BASE.text, `visible text "${el.name}"`);
  } else if (el.text && el.text.length <= 60 && (el.tag === 'button' || el.tag === 'a' || el.role === 'button' || el.role === 'link')) {
    push('getByText', [el.text, { exact: false }], SEMANTIC_BASE.text, `visible text "${el.text}"`);
  }
  if (el.title) {
    push('getByTitle', [el.title, { exact: false }], SEMANTIC_BASE.title, `title "${el.title}"`);
  }
  const id = el.attributes?.id;
  if (id && /^[A-Za-z][\w-]*$/.test(id)) {
    // Deterministic unique-id selector - still CSS, hence ranked below semantics.
    push('locator', [`#${id}`], SEMANTIC_BASE.cssId, `unique id #${id}`);
  }
  if (out.length === 0) {
    push('locator', [el.path], SEMANTIC_BASE.cssPath, `structural path ${el.path}`);
  }
  return out;
}

export function synthesize(snapshot: DomSnapshot, ctx: SynthesizeContext): LocatorCandidate[] {
  const max = ctx.maxCandidates ?? 8;
  const driftTokens = `${ctx.original ?? ''} ${ctx.errorText}`;
  const originalTokens = tokenSet(ctx.original ?? '');
  const intent = intentTokens(ctx.original);
  const seen = new Set<string>();
  const candidates: LocatorCandidate[] = [];

  for (const el of snapshot.elements) {
    if (!el.visible || !actionCompatible(el, ctx.action)) continue;
    // Element-aware intent check: does this element carry any distinctive
    // token from the selector that failed (tag/role/name/testid/id/type/attrs)?
    let intentMatched = intent.size === 0;
    if (!intentMatched) {
      const descriptor = new Set(
        `${el.tag} ${el.role ?? ''} ${el.name ?? ''} ${el.testId ?? ''} ${el.label ?? ''} ${el.placeholder ?? ''} ${el.title ?? ''} ${el.inputType ?? ''} ${JSON.stringify(el.attributes ?? {})}`
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(Boolean)
      );
      intentMatched = [...intent].some((t) => tokenMatches(t, descriptor));
    }
    for (const cand of enginesFor(el)) {
      const key = `${cand.engine}:${JSON.stringify(cand.args)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // Boost candidates whose name/testid resembles what the test asked for.
      const target = `${el.name ?? ''} ${el.testId ?? ''} ${el.label ?? ''} ${el.placeholder ?? ''}`;
      const drift = Math.max(similarity(target, ctx.original ?? ''), similarity(target, driftTokens));
      let confidence = cand.confidence + drift * 0.3;
      if (originalTokens.size > 0 && el.testId && originalTokens.has(el.testId)) {
        confidence += 0.15; // test-id rename but exact id appears elsewhere
      }
      // Structural-only locators can never look confident.
      if (cand.engine === 'locator' && String(cand.args[0]).includes(':nth-of-type')) {
        confidence = Math.min(confidence, 0.3);
      }
      // Intent gate: unrelated elements are penalized below the acceptance floor.
      if (!intentMatched) {
        confidence = Math.max(0.05, confidence - 0.35);
      }
      // Never present a pre-verification score as auto-apply worthy.
      cand.confidence = Math.min(Number(confidence.toFixed(3)), 0.8);
      candidates.push(cand);
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence);
  return candidates.slice(0, max);
}
