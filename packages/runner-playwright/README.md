# @testsniffer/runner-playwright

Playwright Test fixtures for guarded, fail-closed locator healing. Keep your existing
Playwright tests and assertions; import TestSniffer's `test` fixture, then wrap only the
locator actions you want protected.

## Install

```bash
npm install --save-dev @playwright/test @testsniffer/runner-playwright
```

Requires Node.js 20 or newer and `@playwright/test` 1.60 or newer.

## Use in a test

Change the Playwright import to `@testsniffer/runner-playwright`, then wrap an action's
locator with `sniffer.wrap()`. The test below runs standalone and demonstrates the regular
fast path:

```ts
import { test, expect } from '@testsniffer/runner-playwright';

test('checkout confirms payment', async ({ page, sniffer }) => {
  await page.setContent(`
    <button data-testid="pay-now">Pay now</button>
    <p role="status">Not paid</p>
  `);
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="pay-now"]')
      ?.addEventListener('click', () => {
        const status = document.querySelector('[role="status"]');
        if (status) status.textContent = 'Payment confirmed';
      });
  });

  await sniffer.wrap(page.getByTestId('pay-now')).click();

  // Assertions remain normal Playwright assertions and are never healed.
  await expect(page.getByRole('status')).toHaveText('Payment confirmed');
});
```

Run it with your existing Playwright command:

```bash
npx playwright install chromium # once per machine, if Chromium is not installed
npx playwright test
```

On the fast path, TestSniffer performs the original Playwright action. If a wrapped locator
fails, it can attempt a bounded repair using the page snapshot and available candidates. A
candidate is accepted only after verification; ambiguous, low-confidence, or unverified
repairs fail the test with evidence instead of hiding the failure.

## Add run summaries and agent tools (optional)

To persist sanitized Playwright pass/fail results and expose local evidence to coding agents,
install the MCP package too:

```bash
npm install --save-dev @testsniffer/mcp
```

Keep your current reporters and add the TestSniffer reporter in `playwright.config.ts`:

```ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    ['list'],
    ['@testsniffer/mcp/reporter'],
  ],
});
```

Run `npx playwright test` as usual. The reporter writes summaries under
`.testsniffer/results/`; healing audit records are written under `.testsniffer/audit/`.
Install/configure the read-only MCP server separately for Claude Code, Cursor, or another
compatible client. See the
[MCP package guide](https://github.com/deepusingh2530/TestSniffer/blob/main/packages/mcp/README.md)
for client setup and dashboard instructions.

## Configuration and safety

No extra configuration is required for heuristic-only use. To enable optional
OpenAI-compatible candidate proposals, set `TESTSNIFFER_LLM_API_KEY` in the test process
environment. To HMAC-sign audit records, set `TESTSNIFFER_AUDIT_HMAC_KEY`. Never put keys in
test source code or commit them.

Assertions are imported from Playwright and remain untouched. Only wrap actions you intend
to guard; do not wrap assertions. See the
[TestSniffer repository README](https://github.com/deepusingh2530/TestSniffer#readme) for
configuration, safety limits, audit verification, and the full API reference.
