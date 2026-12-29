import { expect, type Page } from "@playwright/test";

export function rejectNativeDialogs(page: Page) {
  page.on("dialog", async dialog => {
    expect.soft(dialog.type(), "Unexpected browser dialog").not.toMatch(/^(alert|confirm|prompt|beforeunload)$/);
    await dialog.dismiss();
  });
}

export async function respondToModal(page: Page, response: "accept" | "cancel" | "notice", message?: string | RegExp) {
  const modal = page.locator("#confirm-dialog");
  await expect(modal).toBeVisible();
  await expect(modal.locator("button")).toHaveCount(response === "notice" ? 1 : 2);
  if (message) await expect(modal.locator("#confirm-message")).toContainText(message);
  await modal.locator(response === "cancel" ? '[data-response="cancel"]' : '[data-response="accept"]').click();
  await expect(modal).toBeHidden();
}
