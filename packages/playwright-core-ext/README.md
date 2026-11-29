# @testsniffer/playwright-core-ext

Bounded Playwright snapshots, locator synthesis, intent gating, and fail-closed candidate verification.

```bash
pnpm add @testsniffer/playwright-core-ext
```

```ts
import { captureSnapshot, synthesize, verifyCandidates } from '@testsniffer/playwright-core-ext';
```

Snapshots are bounded and should be redacted before persistence or model egress.
