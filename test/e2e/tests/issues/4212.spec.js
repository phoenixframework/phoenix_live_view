import { test, expect } from "../../test-fixtures";
import { syncLV } from "../../utils";

// https://github.com/phoenixframework/phoenix_live_view/issues/4212
//
// stream_insert(..., at: idx) used to append the new element and then move it with
// insertBefore(), which detaches and re-attaches the DOM node and fires extra
// disconnectedCallback / connectedCallback cycles on custom elements. Now, the
// patch adds the element at its final position.
test("stream_insert with :at connects the new element once", async ({
  page,
}) => {
  await page.goto("/issues/4212");
  await syncLV(page);

  // wait for the SSR'd custom elements to be observable; we don't make a
  // strict assertion on the initial-mount log because morphdom's join-time
  // reconciliation can produce extra disconnect/connect cycles.
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () =>
            window.__lvCustomElLog.filter((e) => e.type === "connected").length,
        ),
    )
    .toBeGreaterThanOrEqual(3);

  await page.evaluate(() => (window.__lvCustomElLog = []));

  await page.locator("#insert-at-1").click();
  await syncLV(page);

  const log = await page.evaluate(() => window.__lvCustomElLog);
  const newEvents = log.filter((e) => e.id === "el-new1");

  expect(newEvents).toEqual([{ type: "connected", id: "el-new1" }]);
  await expect(page.locator("#items lv-custom-el").nth(1)).toHaveId("el-new1");
});
