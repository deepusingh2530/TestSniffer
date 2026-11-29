# TestSniffer

**Make Playwright suites resilient without making them less trustworthy.**

TestSniffer is a safety-first self-healing and QA evidence layer for
[Playwright Test](https://playwright.dev/docs/test-intro). It helps teams spend less time
repairing brittle locators while preserving the signal that makes a test suite useful:
ordinary Playwright actions run first, repairs are accepted only after verification, and
assertions are never changed. Redacted, tamper-evident evidence makes every accepted or
rejected repair reviewable by developers, QA, CI, and coding agents.

> **Status:** v0.1.0 — five packages, end-to-end demo, unit-tested safety invariants, CI-ready.
> **Design deep-dive:** [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · **Contribution rules:** [`CONTRIBUTING.md`](CONTRIBUTING.md)

![TestSniffer dashboard showing Playwright run outcomes, audit integrity, and a verified locator repair](docs/images/testsniffer-dashboard.png)

*The local dashboard brings test results and verified healing evidence together; raw DOM snapshots are intentionally excluded.*

---

## 1. What TestSniffer is

When an application changes, locator drift can turn a small UI refactor into hours of test
maintenance. The risky shortcut is to loosen assertions or increase timeouts until CI is green,
even when the suite no longer checks the right behavior.

TestSniffer takes the opposite approach: it can repair **how a wrapped action finds an
element**, but never what the test expects. The normal Playwright action is always tried first;
only a failed locator can enter the bounded verification flow. If a replacement is ambiguous
or cannot be proven, the test stays failed and the evidence explains why.

| | |
|---|---|
| 🟢 **Self-healing locators** | When a locator misses (renamed testid, drifted DOM, strict-mode ambiguity), TestSniffer re-finds the control using resilient semantic locators (`getByRole`, `getByLabel`, `getByTestId`…), **proves** it is the right target, and continues — all within your existing Playwright tests. |
| 🚫 **Assertion-lock** | `expect(...)` is structurally untouchable. Healing may never mutate, relax, or delete assertions, expected values, roles, authorization outcomes, or HTTP-status handling. |
| 🔒 **Fail-closed, anti-false-green** | If a repair cannot be *verified* (unique match + real interaction + clean post-action invariants + confidence ≥ threshold), the test fails **loudly with full evidence**. It never guesses to turn red into green. |
| 🕵️ **Evidence, not vibes** | Every heal attempt — accepted *or* rejected — is written to a hash-chained, tamper-evident audit log with the DOM snapshot, all candidates evaluated, reasons, and confidence. |
| 🔐 **Zero-trust egress** | Sensitive data is redacted **before** any disk write and **before** any model/LLM call, with a fail-closed leak check. |

### Who uses it

| Role | How they use TestSniffer |
|---|---|
| **Developer / QA engineer** | Writes normal Playwright tests; wraps locators that should heal; sees better failures. |
| **QA lead** | Keeps the suite green *legitimately* through refactors; reviews audit records of every repair. |
| **Release manager** | Trusts red tests as real reds — healing can't manufacture confidence it didn't earn. |
| **Security / compliance** | Verifies the audit chain (`pnpm audit:verify`), enforces redaction and HMAC signing. |
| **New Playwright user** | Runs the 5-minute demo, then copies one import + one wrapper into their own suite. |

---

## 2. Safety invariants (enforced in code, not by convention)

These are the project's non-negotiables. Every one has a unit test or an end-to-end proof.

1. **Deterministic fast path first.** A wrapped action executes the *original* Playwright call,
   untouched. Healing is reachable only from the `catch` of a locator-resolution failure.
   Healthy tests perform **zero** LLM calls and zero healing work.
2. **Strict assertion-lock.** Healing resolves *location* and verifies *post-action invariants*
   only. Payloads carrying assertion/status-swallowing/timeout-inflation fields throw
   `AssertionLockViolationError` (`packages/core/src/guardrail.ts`).
3. **Fail-closed healing with hard budgets.** Max **2 heals/test**, **1 heal/step**,
   acceptance floor **confidence ≥ 0.85**, verification deadline **8 s**, strict uniqueness,
   and an **intent gate** that penalizes candidates unrelated to the original selector.
   Ambiguous or unverified ⇒ loud failure with evidence.
4. **Redact before egress and persistence.** Snapshots pass through the enterprise rule engine
   before reaching any provider and before audit persistence; `redactor.verify()` throws
   (`RedactionError`) if a known secret survives.
5. **Immutable audit trail.** Every attempt is `sha256(prevHash + canonicalJSON)` chained per
   worker, optionally HMAC-signed, and re-verifiable at any time.

---

## 3. How it works

### 3.1 The fast path (every healthy step)

```
sniffer.wrap(page.getByRole('button', { name: 'Pay' })).click()
        │
        ▼
  ┌──────────────────────────────┐
  │ original Playwright call      │──success──► done (0 LLM calls, 0 audit writes)
  └──────────────────────────────┘
        │ locator failure (timeout / strict-mode / actionability)
        ▼
  exception path (below)
```

The only change to the happy path is a **bound**: if the author passed no explicit timeout,
the fast path uses `heal.fastPathTimeoutMs` (default 5 s) instead of waiting until the whole
test times out — bounding, never inflating.

### 3.2 The heal path (exception only)

```
1. captureSnapshot        bounded in-page extractor: roles, accessible names, testids,
                          labels, landmarks, visibility/enabled state
                          — 400 nodes / 64 KB max, scripts & password values never read
2. redact                 enterprise rules (JWT, bearer, AWS/GitHub keys, private keys,
                          cards, auth/cookie headers, JSON secrets, PII)  ◄── BEFORE egress
3. propose candidates     heuristic provider (deterministic, offline)
                          ⊕ LLM provider (optional, OpenAI-compatible, output clamped ≤ 0.8)
                          + intent gate: penalize anything unrelated to the failing selector
4. pre-filter             candidates that could never clear minConfidence are never
                          executed on the page (no side effects from doomed attempts)
5. verify each candidate  a) strict uniqueness in the frame (0 ⇒ no-match, >1 ⇒ ambiguous)
                          b) execute the REAL action with Playwright actionability checks
                          c) post-action invariants: no new page errors, console errors,
                             or HTTP 5xx — all against a fresh telemetry baseline
                          (per-action 2.5 s, whole verification ≤ 8 s)
6. confidence gate        base score + 0.3 verification evidence ≥ 0.85  → accept
                          otherwise → reject with per-candidate reasons
7. audit                  hash-chained record written for BOTH outcomes
8. act or fail            accepted ⇒ the verified action already executed (void actions
                          are never run twice) → caller continues
                          rejected ⇒ enriched error thrown with full evidence → red test
```

### 3.3 Repository structure

```
TestSniffer/
├── packages/
│   ├── core/                    @testsniffer/core               config · redaction · audit chain · guardrails
│   ├── playwright-core-ext/     @testsniffer/playwright-core-ext  snapshots · synthesis + intent gate · verification
│   ├── providers/               @testsniffer/providers          healing providers: heuristic + LLM (pluggable)
│   ├── runner-playwright/       @testsniffer/runner-playwright  test/expect fixtures · SnifferSession · guarded locator
│   └── mcp/                     @testsniffer/mcp                read-only agent tools · local evidence dashboard
├── examples/demo/               5-minute demo app + 3 proving tests
├── tests/unit.test.mjs          safety-invariant unit tests
├── scripts/verify-audit.mjs     tamper-detection CLI (CI gate)
├── docs/ARCHITECTURE.md         design, threat model, invariant→code map
├── .github/workflows/ci.yml     full verification pipeline
├── CONTRIBUTING.md
└── README.md                    ← you are here
```

Dependency direction: `runner-playwright → providers → playwright-core-ext → core`.

### Agentic workflow (Claude Code / Cursor)

TestSniffer remains a Playwright runtime first. Its optional, read-only MCP lets coding agents
inspect verified healing evidence and ordinary Playwright run summaries while diagnosing test
failures; the agent proposes a source fix, and a developer reviews it. The MCP cannot run
browser actions or modify files. The local dashboard makes the same evidence easier for
developers to scan. Neither surface sends data to a hosted TestSniffer service.

For a project with the MCP installed, add `testsniffer-mcp` to the client's MCP configuration.
Example configs for Claude Code and Cursor are included in this repository. Add
`@testsniffer/mcp/reporter` to the Playwright reporter list to persist ordinary pass/fail
outcomes alongside the existing healing audit. See [`packages/mcp/README.md`](packages/mcp/README.md)
for setup and tool details. The repository MCP launcher builds the MCP and its dependencies
on first use when compiled output is missing.

---

## 4. Quick start (5 minutes)

**Prerequisites:** Node ≥ 20, `pnpm` (via corepack), Chromium for Playwright.

```bash
git clone <your-repo-url> TestSniffer
cd TestSniffer
corepack enable pnpm
pnpm install
pnpm build
pnpm exec playwright install chromium   # one-time browser download
pnpm demo                               # run the end-to-end proof
```

Expected output:

```
Running 3 tests using 1 worker

  ✓  1 › tests/fast-path.spec.ts:9 › fast path: healthy locators never touch healing (621ms)
  ✓  2 › tests/healing.spec.ts:11 › heals a drifted test-id locator within budget (5.3s)
  ✘  3 › tests/healing.spec.ts:34 › fails loudly when no candidate verifies (5.2s)

  3 passed (11.5s)
```

*(test 3 is marked `test.fail()` — its ✘ is the **proof** that an unverifiable heal stays red)*

Then verify the evidence trail:

```bash
pnpm test:unit      # safety tests: redaction, audit tamper-detection, assertion-lock, MCP boundaries
pnpm audit:verify   # recomputes every audit hash chain → "OK"
```

---

## 5. Using TestSniffer in your own Playwright project

### Step 1 — Install

Install the published runner package and Playwright Test:

```bash
npm install --save-dev @playwright/test @testsniffer/runner-playwright
# or: pnpm add -D @playwright/test @testsniffer/runner-playwright
```

Requires Node.js 20 or newer and Playwright Test 1.60 or newer. To try the included demo
before integrating, follow §4.

### Step 2 — Swap one import

```ts
// before                                          // after
import { test, expect } from '@playwright/test'    import { test, expect } from '@testsniffer/runner-playwright'
```

`test` is Playwright's `test` extended with one fixture (`sniffer`); `expect` is Playwright's
own `expect`, **re-exported unchanged** — assertions are never routed through healing.

### Step 3 — Wrap only what should heal

```ts
test('checkout', async ({ page, sniffer }) => {
  await page.goto('/cart');

  // ✅ wrap: heals if this selector drifts
  await sniffer.wrap(page.locator('[data-testid="pay-now"]')).click();

  // ✅ wrap: chaining works — wrap the OUTERMOST locator
  await sniffer.wrap(page.getByRole('dialog').getByRole('button', { name: 'Confirm' })).click();

  // ⚠️ unguarded (stock Playwright behavior — also fine):
  await page.getByLabel('Email').fill('a@b.com');

  // ✅ assertions: always stock expect(), never wrapped
  await expect(page.getByRole('heading', { name: 'Order confirmed' })).toBeVisible();
  await expect(page).toHaveURL(/\/confirm/);
});
```

**Wrapping rules**
- Wrap the **outermost** locator of an action: `sniffer.wrap(page.locator('x')).first()`
  is guarded; `sniffer.wrap(page.locator('x').first())` is also fine — but
  `sniffer.wrap(x).first()` returns an *unguarded* chain (`.first()`/`.nth()`/`.locator()`
  pass through to the raw locator).
- Wrap the actions you want protected: `click`, `dblclick`, `tap`, `fill`, `type`, `press`,
  `check`, `uncheck`, `selectOption`, `hover`, `focus`, `clear`, `setInputFiles`, `dispatchEvent`.
- Don't wrap assertions. Ever. (They can't be — `expect` isn't a locator.)

### Step 4 — Configure (optional)

Defaults are safe out of the box. Three ways to override, in precedence order:

```bash
# 1) environment: inline JSON or a path to a JSON file (invalid content fails closed)
export TESTSNIFFER_CONFIG='{"heal":{"maxPerTest":3,"minConfidence":0.90}}'
# export TESTSNIFFER_CONFIG=/etc/testsniffer/config.json

# 2) per-project metadata in playwright.config.ts
export TESTSNIFFER_AUDIT_HMAC_KEY='...'   # sign audit records
export TESTSNIFFER_LLM_API_KEY='sk-...'   # optional: enable LLM proposals
```

```ts
// playwright.config.ts
projects: [
  {
    name: 'chromium',
    use: { browserName: 'chromium' },
    metadata: { testSniffer: { heal: { minConfidence: 0.9 } } },  // read by the sniffer fixture
  },
]
```

```ts
// 3) programmatically (custom runners/fixtures)
import { loadConfig } from '@testsniffer/core';
const config = loadConfig({ heal: { maxPerTest: 1 } });
```

### Step 5 — Run

Run your existing suite as before:

```bash
npx playwright test
```

The happy path remains the original Playwright action. Healing is only attempted after a
wrapped locator fails; verified outcomes are written to `.testsniffer/audit/`. A rejected
repair keeps the test red and includes the reason in the failure output.

### Optional — add run summaries and agent-facing evidence

Install the MCP package to save sanitized Playwright run summaries and expose read-only
evidence tools to coding agents:

```bash
npm install --save-dev @testsniffer/mcp
# or: pnpm add -D @testsniffer/mcp
```

Keep your existing reporters and add the reporter entry to `playwright.config.ts`:

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    ['list'],
    ['@testsniffer/mcp/reporter'],
  ],
});
```

Summaries are written to `.testsniffer/results/`; MCP server setup for Claude Code and Cursor,
available evidence tools, and the local dashboard are documented in
[`packages/mcp/README.md`](packages/mcp/README.md).

Run `npx testsniffer-doctor` from your project for a first-run preflight of dependencies,
configuration, reporter setup, and local evidence. Use `--json` for CI integrations or
`--github-actions` for GitHub Actions annotations. Agents can request a human-reviewed
permanent locator suggestion from a verified heal; TestSniffer never applies it automatically.

---

## 6. API reference

### `@testsniffer/runner-playwright`

| Export | Description |
|---|---|
| `test` | Playwright `test` + `sniffer` fixture (per-test session: budgets, audit chain, telemetry). |
| `expect` | Playwright's `expect`, re-exported **unmodified** (assertion-lock). |
| `SnifferSession` | The fixture object (see below). |
| `guardLocator(locator, session)` | Low-level proxy if you manage sessions yourself. |
| `isHealableLocatorError(err)` | Whether an error would enter the heal path. |

**`sniffer` (SnifferSession)**

| Member | Description |
|---|---|
| `sniffer.wrap(locator)` | Returns the guarded locator. |
| `sniffer.healsUsed` | Heals consumed this test (budget: 2). |
| `sniffer.records` | In-memory audit records for this test. |
| `sniffer.config` | Fully validated, merged configuration. |
| `sniffer.redactor` | The redaction engine (`redactText`, `redactValue`, `verify`). |
| `sniffer.audit` | The `AuditLog` for this worker chain. |
| `sniffer.heal(locator, action, args, error)` | The heal pipeline itself (advanced). |

### `@testsniffer/core`

`loadConfig`, `validateConfig`, `DEFAULT_CONFIG`, `createRedactor`, `AuditLog`,
`canonicalJson`, `guardHealPayload`, `guardTimeoutOptions`, `sealAssertionLock`,
error classes (`SnifferError`, `RedactionError`, `AuditIntegrityError`,
`AssertionLockViolationError`) and all shared types.

### `@testsniffer/playwright-core-ext`

`captureSnapshot(page, opts)`, `synthesize(snapshot, ctx)`, `gateByIntent(candidates, original)`,
`verifyCandidates(page, candidates, opts)`, `compileCandidate(page, candidate)`, `describeFailures(failures)`.

### `@testsniffer/providers`

`HealingProvider` interface (`name` / `isAvailable()` / `proposeCandidates(request)`),
`HeuristicProvider`, `LlmProvider`, `CompositeProvider`.

**Custom provider example:**

```ts
import type { HealingProvider, HealRequest, LocatorCandidate } from '@testsniffer/providers';

export class MyProvider implements HealingProvider {
  name = 'in-house';
  isAvailable() { return true; }
  async proposeCandidates(req: HealRequest): Promise<LocatorCandidate[]> {
    // must return serializable candidates; they are still fully verified
    return [{ engine: 'getByTestId', args: ['checkout-pay'], confidence: 0.7,
              source: 'rule', rationale: 'team convention' }];
  }
}
```

---

## 7. Configuration reference

### `heal`

| Key | Default | Meaning |
|---|---|---|
| `maxPerTest` | `2` | Hard per-test heal budget. Exceeding it rejects further heals (`heal-budget-exhausted`). |
| `maxPerStep` | `1` | Must be `0` (disabled) or `1` — enforced, one heal attempt per action. |
| `minConfidence` | `0.85` | Acceptance floor. Below it ⇒ reject with evidence. |
| `autoApplyConfidence` | `0.85` | Floor for unattended/PR-patch eligibility (must be ≥ `minConfidence`). |
| `fastPathTimeoutMs` | `5000` | Bounds the fast path when the author passed no timeout (bounding ≠ inflating). |
| `verificationTimeoutMs` | `2500` | Per-candidate action timeout during verification. |
| `verificationDeadlineMs` | `8000` | Wall-clock budget for verifying all candidates of one heal. |

### `snapshot`

| Key | Default | Meaning |
|---|---|---|
| `nodeBudget` | `400` | Max elements captured in-page. |
| `byteBudget` | `65536` | Max serialized bytes; tail-trimmed with a `truncated` flag. |

### `redaction`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch (leave on in production). |
| `failClosed` | `true` | `verify()` throws if a known secret survives. |
| `redactPii` | `true` | Also redact emails, PAN, Aadhaar-format IDs. |
| `extraPatterns` | `[]` | Additional regex sources (e.g. internal token formats). |
| `disabledPatterns` | `[]` | Opt out of a default rule **by name** (audited decision). |

### `audit`

| Key | Default | Meaning |
|---|---|---|
| `dir` | `.testsniffer/audit` | Chain files (relative to the test process cwd). One chain per worker — no races. |
| `requiredSignature` | `false` | `true` ⇒ refuse to start without an HMAC key (fail-closed for compliance). |
| `hmacKeyEnv` | `TESTSNIFFER_AUDIT_HMAC_KEY` | Env var holding the HMAC key. |

### `llm`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch (still requires an API key to activate). |
| `baseUrl` | `https://api.openai.com/v1` | OpenAI-compatible endpoint. Static config — never from page content (SSRF boundary). |
| `model` | `gpt-4o-mini` | Chat model. |
| `apiKeyEnv` | `TESTSNIFFER_LLM_API_KEY` | Env var for the key. **Absent ⇒ heuristic-only, zero behavior change.** |
| `timeoutMs` | `8000` | Request deadline; timeout ⇒ warn + heuristic fallback. |
| `maxCandidates` | `5` | Cap on proposals parsed from model output. |

### Environment variables

| Variable | Purpose |
|---|---|
| `TESTSNIFFER_CONFIG` | Inline JSON **or** file path with overrides (invalid ⇒ throws). |
| `TESTSNIFFER_LLM_API_KEY` | Enables the LLM provider. |
| `TESTSNIFFER_AUDIT_HMAC_KEY` | Signs audit records (HMAC-SHA256 over the record hash). |
| `TESTSNIFFER_RESULTS_DIR` | Optional reporter/MCP path for Playwright run summaries, inside the project root. |
| `TESTSNIFFER_AUDIT_DIR` | Optional MCP path for audit logs, inside the server's project root. |
| `TESTSNIFFER_UI_PORT` | Local dashboard port (default `4179`). |

---

## 8. Interpreting results

### Heal outcomes (audit `outcome` field)

| Outcome | Meaning | Test result |
|---|---|---|
| `healed` | Candidate verified (unique + action + invariants + confidence). | Continues green. |
| `heal-rejected-low-confidence` | Verified but below floor — or intent-gated down. | 🔴 Red + evidence. |
| `heal-rejected-ambiguous` | Multiple elements matched; can't disambiguate. | 🔴 Red + evidence. |
| `heal-rejected-verification` | Action or post-action invariants failed (e.g. new 5xx). | 🔴 Red + evidence. |
| `heal-rejected-no-candidates` | Nothing survived synthesis + intent gate + pre-filter. | 🔴 Red + evidence. |
| `heal-budget-exhausted` | `maxPerTest` reached. | 🔴 Red + evidence. |

### Reading a failure

A rejected heal rethrows the original Playwright error **plus** an evidence block:

```
locator.click: Timeout 5000ms exceeded.

[testsniffer] heal rejected: heal-rejected-no-candidates (fail-closed, never guess to turn red into green)
Original failure: locator.click: Timeout 5000ms exceeded.
Candidates evaluated:
  - getByRole("button", {"name":"Sign in"}): intent-gate: no token from "control,never,existed" matched
  - getByLabel("Username"): intent-gate: no token from "control,never,existed" matched
```

Pair it with the audit record (below) and the Playwright trace (`trace: 'retain-on-failure'`)
for full root-cause context in Trace Viewer.

### Audit records

`.testsniffer/audit/w{worker}-{pid}.jsonl`, one JSON object per line:

```json
{
  "seq": 1,
  "timestamp": "2026-11-29T14:20:11.402Z",
  "kind": "locator_heal",
  "tenantId": "default",
  "actor": "worker:0",
  "outcome": "healed",
  "payload": {
    "test": "checkout › pays with card",
    "action": "click",
    "originalSelector": "[data-testid=\"pay-now\"]",
    "error": "locator.click: Timeout 5000ms exceeded…",
    "snapshotHash": "9388bef6…",
    "snapshotBudget": { "nodeLimit": 400, "byteLimit": 65536, "nodes": 61, "bytes": 8124, "truncated": false },
    "snapshot": { "…redacted DOM snapshot…": "…" },
    "candidatesConsidered": 3,
    "failures": [ { "engine": "locator", "args": ["…"], "reason": "no-match" } ],
    "healedTo": { "engine": "getByRole", "args": ["button", { "name": "Pay" }] },
    "confidence": 0.92,
    "checks": [ { "name": "unique:getByRole(…)", "passed": true },
                { "name": "no-new-page-errors", "passed": true },
                { "name": "no-new-http-5xx", "passed": true } ]
  },
  "prevHash": "0000…",
  "hash": "9388bef6…",
  "signature": "…only when TESTSNIFFER_AUDIT_HMAC_KEY is set…"
}
```

**Verification (CI gate):**

```bash
pnpm audit:verify                 # → "[audit] OK   w0-12345.jsonl: 2 records, last=9388bef6…"
# exit code 1 if any record was edited, deleted, or reordered
```

Because each record commits to `prevHash`, tampering with history breaks every subsequent
hash. With `audit.requiredSignature: true`, records also must carry a valid HMAC.

---

## 9. Security & compliance model

| Concern | Control |
|---|---|
| **False greens** | Confidence floor + strict uniqueness + post-action invariants + intent gate + budgets; rejection always yields a red test. |
| **Assertion tampering** | Structural: `expect` never enters the pipeline; `guardHealPayload` throws on forbidden fields; `guardTimeoutOptions` throws on timeout inflation. |
| **Secret/PII leakage** | Redaction before disk **and** before model egress; password/hidden inputs never read; `verify()` fail-closed leak gate; audit files `0600`. |
| **Model abuse** | LLM output is untrusted input: schema validation, engine whitelist, plain-JSON args only, length caps, confidence clamp ≤ 0.8, then full Playwright verification. Outage ⇒ heuristic fallback, never a wider gate. |
| **SSRF** | Endpoints come from static config only — never from page or model content. |
| **Tamper evidence** | Hash-chained audit + optional HMAC; `verify-audit.mjs` recomputes everything (SOC 2 / ISO 27001 evidence, GDPR Art. 30-style processing records for snapshots). |
| **Data minimization** | Bounded snapshots (400 nodes / 64 KB), allow-listed attributes, no cookies/tokens/localStorage captured. |
| **Supply chain** | Pinned `packageManager`, pinned `@playwright/test`, workspace-only internal deps, `pnpm install --frozen-lockfile` in CI. |

---

## 10. Development, CI & release

```bash
pnpm typecheck     # strict TS across 5 packages
pnpm build         # emit dist/ (JS + .d.ts + sourcemaps)
pnpm test:unit     # node:test safety invariants
pnpm demo          # end-to-end proof (Chromium)
pnpm audit:verify  # tamper detection
pnpm --silent mcp  # stdio MCP server for Claude Code / compatible clients
pnpm dashboard     # local evidence UI at 127.0.0.1:4179
pnpm clean         # remove demo artifacts & audit files
```

**CI** (`.github/workflows/ci.yml`) runs the verification chain on every push/PR and uploads the
Playwright report, audit evidence, and TestSniffer run summaries on failure.

**Publishing** is automated from GitHub Releases by
[`.github/workflows/publish.yml`](.github/workflows/publish.yml). Before creating a release:

1. Ensure the `@testsniffer` npm scope is owned by your npm account or organization.
2. The packages are licensed under Apache License 2.0.
3. Set the GitHub repository secret `NPM_TOKEN` to an npm automation token authorized to publish
   the scope. Do not commit the token.
4. Set all package versions to the release version, push the changes, and publish a GitHub
   Release with a matching `vX.Y.Z` tag. The workflow builds, checks, scans, and publishes the
   workspace packages in dependency order; internal `workspace:*` dependencies are rewritten
   to their published versions.

---

## 11. Limitations (v0.1) & roadmap

**Known limitations**
- Snapshot + healing operate on the **main frame** (iframe healing via `FrameLocator` is next).
- Guarded chains must be wrapped at the **outermost** locator (see §5 Step 3).
- The `role`/accessible-name computation is a best-effort approximation of the ARIA spec.
- `dispatchEvent` healing has no timeout control (Playwright API has none).
- Requires Node ≥ 20 and Playwright ≥ 1.60.

**Roadmap** (see `docs/ARCHITECTURE.md` §7): root-cause triage & replay clustering, Trace Viewer
deep-links, quarantine/waiver workflow with human approval, release-confidence gates, PR
auto-patch for candidates ≥ `autoApplyConfidence`, tenant/RBAC isolation, artifact encryption,
and SOC 2 / ISO 27001 / GDPR evidence packs.

---

## 12. FAQ

**Does it slow down my tests?** No on the happy path: the fast path is the original call.
The heal path only runs after a failure, and costs ~150–300 ms for a typical heal.

**Can it make a failing test pass wrongly?** Only if a candidate passes *all* of: intent gate,
strict uniqueness, the real interaction, three post-action invariants, and confidence ≥ 0.85 —
and even then the action is recorded in the audit log for review. Anything less stays red.

**Do I need an LLM?** No. Heuristics are the default and are fully deterministic. The LLM
provider only adds proposals when `TESTSNIFFER_LLM_API_KEY` is set, and its output is
untrusted until verified like any other candidate.

**What happens when healing is rejected?** The original error is rethrown with an evidence
block listing every candidate and reason; a `heal_rejected` audit record is written; the test
stays red.

**Can healing touch my assertions or timeouts?** No — structurally (see §2, invariant 2), with
runtime guards that throw `AssertionLockViolationError`.

**How do I audit what happened last night?** `pnpm audit:verify` for integrity, then read
`.testsniffer/audit/*.jsonl` (or feed them to your SIEM — plain JSONL).

---

## License

Apache License 2.0 — see the [`LICENSE`](LICENSE) file.
