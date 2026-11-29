# @testsniffer/runner-playwright

Drop-in Playwright Test fixtures for guarded, fail-closed locator healing.

```bash
pnpm add @testsniffer/runner-playwright @playwright/test
```

```ts
import { test, expect } from '@testsniffer/runner-playwright';

test('sign in', async ({ page, sniffer }) => {
  await sniffer.wrap(page.getByRole('button', { name: 'Sign in' })).click();
  await expect(page).toHaveURL(/dashboard/);
});
```

Set `TESTSNIFFER_AUDIT_HMAC_KEY` and `TESTSNIFFER_LLM_API_KEY` only through the environment when those features are needed. Assertions remain on Playwright's `expect` and are never healed.
