import { test, expect } from "../test-fixtures";
import { syncLV } from "../utils";

for (const first of ["new", "old"]) {
  test(`moves a card between components if the ${first} column updates first`, async ({
    page,
  }) => {
    await page.goto("/kanban");
    await syncLV(page);

    for (const [from, to] of [
      ["left", "right"],
      ["right", "left"],
    ]) {
      await expect(page.locator(`#${from}-cards`)).toHaveText("Card badge");
      await expect(page.locator(`#${from}-items > li`)).toHaveText(["Card"]);

      await page
        .getByRole("button", {
          name: `${from} to ${to}, ${first} column first`,
        })
        .click();

      await expect(page.locator(`#${from}-cards > *`)).toHaveCount(0);
      await expect(page.locator(`#${from}-items > *`)).toHaveCount(0);
      await expect(page.locator(`#${to}-cards`)).toHaveText("Card badge");
      await expect(page.locator(`#${to}-items > li`)).toHaveText(["Card"]);
    }
  });
}
