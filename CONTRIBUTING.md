# Contributing to TestSniffer

Thanks for contributing. This project enforces **safety invariants** in code —
changes that weaken them will be rejected regardless of how useful they seem.

## Ground rules

1. **Never weaken the five invariants** (see `README.md` → *Safety invariants*):
   fast path first, assertion-lock, fail-closed healing, redact-before-egress,
   hash-chained audit. If a feature seems to require relaxing one, open an issue
   to discuss it first.
2. **Assertions are off-limits.** No change may make `expect(...)` mutable,
   skippable, or healable.
3. **Fail loud, never green.** New rejection paths must produce evidence
   (candidates, reasons, snapshot hash) in both the thrown error and the audit
   record.

## Development setup

```bash
corepack enable pnpm
pnpm install
pnpm build
pnpm exec playwright install chromium
pnpm test:unit     # core safety tests (redaction, audit chain, assertion-lock, intent gate)
pnpm security:scan # reject common credentials and private keys
pnpm demo          # end-to-end: fast path, self-healing, fail-closed
pnpm audit:verify  # recompute audit hash chains
pnpm dashboard     # local read-only evidence UI
```

## Making changes

- TypeScript strict; all five packages must pass `pnpm typecheck` and `pnpm build`.
- The in-page snapshot extractor (`snapshot.ts → extractInPage`) must stay
  **fully self-contained** — Playwright stringifies it into the browser, so
  module-scope references break it silently.
- Keep `page.evaluate` payloads bounded; respect the configured node/byte budgets.
- Add unit tests in `tests/unit.test.mjs` for anything touching redaction,
  audit integrity, thresholds, or candidate confidence.
- Run the full gate before pushing:

```bash
pnpm typecheck && pnpm test:unit && pnpm demo && pnpm audit:verify
```

## Commit / PR checklist

- [ ] `pnpm typecheck`, `pnpm test:unit`, `pnpm demo`, `pnpm audit:verify` all pass
- [ ] New config fields have safe defaults and go through `validateConfig`
- [ ] New external egress passes through `createRedactor` first
- [ ] README / ARCHITECTURE updated for user-visible behavior changes
