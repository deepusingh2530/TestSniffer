import { test, expect } from '@testsniffer/runner-playwright';
import { appUrl } from './helpers';

/**
 * Self-healing: the test uses a stale `data-testid` left behind by a UI
 * refactor. The heal path must re-find the control with a resilient semantic
 * locator, verify it (unique match + click + no new page/HTTP errors), stay
 * within budget, and record a hash-chained audit entry - while every
 * assertion in this file remains byte-for-byte untouched.
 */
test('heals a drifted test-id locator within budget', async ({ page, sniffer }) => {
  await page.goto(appUrl('index.html'));

  await sniffer.wrap(page.getByLabel('Username')).fill('alice');
  await sniffer.wrap(page.getByLabel('Password')).fill('hunter2');

  // Stale selector: the button's testid was renamed during a refactor.
  await sniffer.wrap(page.locator('[data-testid="submit-btn"]')).click();

  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

  expect(sniffer.healsUsed).toBe(1);
  const healed = sniffer.records.filter((r) => r.kind === 'locator_heal' && r.outcome === 'healed');
  expect(healed).toHaveLength(1);
  expect((healed[0].payload as { confidence: number }).confidence).toBeGreaterThanOrEqual(0.85);
});

/**
 * Invariant #3 - Fail-Closed Healing & Anti-False-Green:
 * When nothing verifies with sufficient confidence, the step must FAIL LOUDLY
 * with full evidence. `test.fail()` marks this as an expected failure so the
 * suite stays green while proving we never guess to turn red into green.
 */
test('fails loudly when no candidate verifies', async ({ page, sniffer }) => {
  test.fail();

  await page.goto(appUrl('index.html'));
  await sniffer.wrap(page.locator('[data-testid="control-that-never-existed"]')).click();
});
