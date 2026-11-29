# TestSniffer — Architecture

> Status: **Scaffold milestone** (foundation + working end-to-end demo).
> This document encodes the non-negotiable invariants and where each one is
> enforced in code. Sections marked ⏳ depend on the remainder of the master
> prompt (triage, quarantine, release gates, RBAC, evidence packs).

## 1. Package map & dependency direction

```
runner-playwright ──► providers ──► playwright-core-ext ──► core
        │                               │
        └───────────────────────────────┴──► core
```

- **`@testsniffer/core`** — no Playwright dependency.
  `config` (fail-closed defaults + validation), `redaction` (rule engine +
  fail-closed verification gate), `audit` (hash-chained append-only JSONL),
  `guardrail` (assertion-lock, timeout-inflation guard), `errors`, `types`.
- **`@testsniffer/playwright-core-ext`** — Playwright-facing mechanics:
  `snapshot` (bounded a11y/DOM extractor, node+byte budgets, in-page),
  `synthesize` (candidate ranking + **intent gate**), `verify`
  (uniqueness → action → post-action invariants, deadline budget).
- **`@testsniffer/providers`** — pluggable `HealingProvider`:
  `HeuristicProvider` (deterministic, offline) and `LlmProvider`
  (OpenAI-compatible, strictly schema-validated, confidence capped at 0.8),
  merged by `CompositeProvider`.
- **`@testsniffer/runner-playwright`** — `test`/`expect` fixtures,
  `SnifferSession` (budgets, telemetry invariants, audit), `guardLocator`
  proxy (fast path first).
- **`@testsniffer/mcp`** — a read-only stdio MCP server, a compact Playwright
  run reporter, and a loopback-only local dashboard. It consumes verified,
  sanitized evidence and never runs actions or edits tests.

The MCP is an evidence interface, not an agent-controlled test runner. It
returns compact, re-redacted results and omits raw snapshots. The reporter adds
run/test identifiers so healing events can be connected to ordinary Playwright
outcomes. Agents should use these tools for test triage, not routine coding.

## 2. The heal pipeline (exception path only)

```
wrapped action
  └─ FAST PATH: original Playwright call (bounded by fastPathTimeoutMs only
     when the author passed no timeout — bounding, never inflating)
       ├─ success ──────────────────► zero LLM/heal work (invariant #1)
       └─ locator error (timeout / strict-mode / actionability)
            1. bounded + sanitized snapshot (node 400 / 64 KB budgets)
            2. redact  ◄── BEFORE provider egress & audit persistence (#4)
            3. candidates: heuristic ⊕ LLM (gated, clamped ≤ 0.8)
            4. pre-filter below acceptance floor → never execute doomed candidates
            5. verify each: strict uniqueness → real action (actionability
               intact) → post-action invariants (no new page errors,
               console errors, HTTP 5xx) under an 8 s deadline
            6. confidence gate: base + 0.3 verification evidence ≥ 0.85 (#3)
            7. audit record (hash-chained, optional HMAC) for accept OR reject (#5)
       ├─ accepted ─► the verified action already executed (void actions —
       │              never double-click); return success
       └─ rejected ─► rethrow enriched error with full evidence — loud red,
                      never a guess (#3)
```

## 3. Invariant → enforcement map

| # | Invariant | Enforcement |
|---|-----------|-------------|
| 1 | Deterministic fast path first | `guard.ts` proxy: original call first; heal only in `catch` of locator errors; LLM only reachable from `heal()` |
| 2 | Assertion-lock | `expect` never routed through healing; `guardrail.guardHealPayload` throws on `expect/assert/ignoreStatusCodes/...` keys; `guardTimeoutOptions` forbids raising timeouts |
| 3 | Fail-closed / anti-false-green | budgets (`maxPerTest=2`, `maxPerStep=1`), `minConfidence=0.85` floor + pre-filter, strict uniqueness, post-action invariants, verification deadline, intent gate (penalize unrelated elements), rejection evidence in error + audit |
| 4 | Redact before egress & persistence | `createRedactor` applied to snapshot before providers/audit; `redactor.verify()` fail-closed leak gate; password/hidden inputs never captured |
| 5 | Full auditability | `AuditLog` hash chain `sha256(prevHash + canonicalJSON)` per worker file, optional HMAC (`TESTSNIFFER_AUDIT_HMAC_KEY`), `pnpm audit:verify` recomputes every chain |

## 4. Snapshot extractor design (section 2.B)

- Runs in-page (`page.evaluate`), must be **fully self-contained** — Playwright
  stringifies the function; module-scope references break in the browser.
- Captures visible interactive/semantic elements only: role (explicit +
  implicit), best-effort accessible name (aria-labelledby → aria-label →
  label[for] → wrapping label → alt → title → innerText), testids, labels,
  placeholders, landmarks (ancestor roles), bounded CSS path, visibility /
  enabled / editable.
- Strips: scripts/styles, `aria-hidden`, offscreen nodes, and **all values of
  password/hidden inputs** (existence recorded, value never read).
- Budgets: `nodeBudget` (400) enforced in-page; `byteBudget` (64 KB) enforced
  by tail-trimming; `truncated` flag recorded in every snapshot.

## 5. Threat model (zero-trust notes)

- **Model egress**: only the redacted snapshot + failing selector leave the
  machine; LLM output is untrusted input — schema-validated, engine whitelist,
  plain-JSON-only args, length caps, confidence clamp, then full verification.
  An LLM outage returns `[]` (heuristics continue); it can never weaken a gate.
- **SSRF/redirects**: LLM endpoint comes from static config (`llm.baseUrl`);
  no URL is ever taken from page content or model output.
- **Artifact safety**: audit files written `0600`; snapshots redacted before
  disk; no cookies/tokens/localStorage are read by the extractor.
- **Supply chain**: workspace-only deps; Playwright pinned to the same version
  as the runner (`1.65.1`); `packageManager` pinned via corepack.
- ⏳ Remaining per master prompt: tenant/RBAC isolation, artifact encryption
  at rest, residency/retention policies, signed PR patches.

## 6. Concurrency & determinism

- One audit chain file per worker process (`w{index}-{pid}.jsonl`) — no
  cross-process `prevHash` races; each chain independently verifiable.
- Providers are deterministic at temperature 0 with stable sorting/dedupe;
  heuristic path is a pure function of the snapshot.
- Per-test `SnifferSession` (budgets and telemetry reset per test).

## 7. Roadmap (pending remainder of master prompt)

1. **Root-cause triage & replay** — cluster failures across runs, attach
   Trace Viewer deep links, diff DOM/accessibility snapshots across revisions.
2. **Quarantine & waiver workflow** — flaky quarantine with expiry, waiver
   records as signed audit entries requiring human approval.
3. **Release confidence gates** — risk-based impact scoping, UI+API contract
   co-verification, gate decisions as `release_gate` audit records.
4. **Auto PR patch** — candidate locators with confidence ≥ `autoApplyConfidence`
   (0.85) proposed as diffs; assertions never touched (structural diff guard).
5. **RBAC/tenant isolation, artifact encryption, SOC 2 / ISO 27001 / GDPR
   evidence exports** (audit chain + redaction verification are the seed).

## 8. Configuration reference

Defaults: `packages/core/src/config.ts` (`DEFAULT_CONFIG`), override via
`loadConfig(overrides)` or fixture metadata (`metadata.testSniffer`).
Key env vars: `TESTSNIFFER_AUDIT_HMAC_KEY`, `TESTSNIFFER_LLM_API_KEY`.
