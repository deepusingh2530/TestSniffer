import { test, expect } from '@testsniffer/runner-playwright';
import { appUrl } from './helpers';

/**
 * Invariant #1 - Deterministic Fast Path First:
 * Healthy steps run as standard Playwright Locator calls with ZERO LLM calls
 * and ZERO healing. This test asserts the heal counter stays at 0.
 */
test('fast path: healthy locators never touch healing', async ({ page, sniffer }) => {
  await page.goto(appUrl('index.html'));

  await sniffer.wrap(page.getByLabel('Username')).fill('alice');
  await sniffer.wrap(page.getByLabel('Password')).fill('hunter2');
  await sniffer.wrap(page.getByRole('button', { name: 'Sign in' })).click();

  // Assertions use Playwright's own expect - untouched by healing (invariant #2).
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await expect(page).toHaveURL(/dashboard\.html$/);

  expect(sniffer.healsUsed).toBe(0);
});
