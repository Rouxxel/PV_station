import { expect, test, type Page } from '@playwright/test';

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(message.text());
    }
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('index.html renders the app root', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await expect(page).toHaveTitle('PV Station');
  await expect(page.getByTestId('app-root')).toBeVisible();
  expect(errors).toEqual([]);
});

for (const [path, testId] of [
  ['/gallery.html', 'gallery-root'],
  ['/harness.html', 'harness-root'],
] as const) {
  test(`${path} loads without console errors`, async ({ page }) => {
    const errors = collectErrors(page);
    const response = await page.goto(path);
    expect(response?.ok()).toBe(true);
    await expect(page.getByTestId(testId)).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(errors).toEqual([]);
  });
}
