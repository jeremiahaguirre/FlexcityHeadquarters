import { expect, test } from '@playwright/test';
import { type DemoRole, open, signInAs } from './helpers';

// Announcement notifications open /announcements for every role, including those without Today.
for (const [role, title] of [['HR_ADMIN', 'Annual shutdown starts Monday'], ['UNION_STEWARD', 'Benefits enrolment closes Friday']] as Array<[DemoRole, string]>) {
  test(`${role} reads announcements on the Announcements page`, async ({ page }) => {
    await signInAs(page, role);
    await open(page, '/announcements');
    await expect(page.getByText(title).first()).toBeVisible();
  });
}

test('a notification in the bell opens the Announcements page', async ({ page }) => {
  await signInAs(page, 'UNION_STEWARD');
  await page.getByRole('button', { name: /^Notifications/ }).first().click();
  await page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: /New announcement: Benefits enrolment closes Friday/ }).first().click();
  await expect(page).toHaveURL(/\/announcements\/?$/);
  await expect(page.getByText('Benefits enrolment closes Friday').first()).toBeVisible();
});
