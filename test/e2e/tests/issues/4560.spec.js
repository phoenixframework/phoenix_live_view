import { test, expect } from "../../test-fixtures";
import { evalLV, syncLV } from "../../utils";

// While a patch link is pending, updates are buffered. A push_patch from the
// server ends that, so the buffered updates must be applied before later ones.
test("push_patch while a patch link is pending keeps updates in order", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  let sendLink;
  await page.routeWebSocket(/\/live\/websocket(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (JSON.parse(message.toString())[3] === "live_patch") {
        sendLink = () => server.send(message);
      } else {
        server.send(message);
      }
    });
  });

  await page.goto("/issues/4560");
  await syncLV(page);
  await expect(page.locator("#text")).toHaveText("one");

  // the server doesn't know about the link yet
  await page.locator("#link").click();
  await expect.poll(() => typeof sendLink).toBe("function");
  await evalLV(
    page,
    `
    send(self(), {:text, "two"})
    send(self(), :patch)
    send(self(), {:text, "three"})
    {:noreply, socket}
    `,
  );
  await expect(page.locator("#text")).toHaveText("three");
  await expect(page).toHaveURL("/issues/4560?from=server");

  sendLink();
  await syncLV(page);
  await expect(page.locator("#link[data-phx-ref-src]")).toHaveCount(0);
  await expect(page.locator("#text")).toHaveText("three");
  expect(errors).toEqual([]);
});
