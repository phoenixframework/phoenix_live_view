import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// Rendered remembers the magic IDs of the content that is on the page, to skip it in the
// next render. It must forget them when the content leaves the page.
describe("magic IDs of content that left the page", () => {
  let socket: LiveSocket;
  let root: HTMLElement;
  let view: any;

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(root, socket);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  const name = (text: string, attrs: string) => ({
    0: text,
    s: [`<span ${attrs}>`, "</span>"],
    r: 1,
  });
  const item = (id: string, text: string, updateOnly = false) => ({
    k: { 0: { 0: id, 1: name(text, `id="${id}-name"`) }, kc: 1 },
    stream: ["items", [[id, -1, null, updateOnly]], []],
  });
  const list = (diff: object) => ({
    0: { ...diff, s: ['<li id="', '">', "</li>"] },
    s: ['<ul id="items" phx-update="stream">', "</ul>"],
  });

  test.each<[string, object, (i: number) => object]>([
    [
      "an element with an ID gets new statics",
      { 0: "", s: ["", ""] },
      (i) => ({ 0: name(String(i), `id="name" class="v${i % 2}"`) }),
    ],
    [
      "a stream item is updated",
      list(item("a", "0")),
      (i) => ({ 0: item("a", String(i)) }),
    ],
    [
      "an entry of a comprehension gets new statics",
      {
        0: {
          k: { 0: { 0: name("0", 'id="name"') }, kc: 1 },
          s: ["<p>", "</p>"],
        },
        s: ["<div>", "</div>"],
      },
      (i) => ({ 0: { k: { 0: { 0: name(String(i), 'id="name"') }, kc: 1 } } }),
    ],
    [
      "a stream item with update_only is not on the page",
      list(item("a", "0")),
      (i) => ({ 0: item("b", String(i), true) }),
    ],
  ])("are forgotten if %s", (_name, initial, update) => {
    view.update(initial, []);
    for (let i = 1; i <= 10; i++) view.update(update(i), []);
    const onPage = Array.from(root.querySelectorAll("[data-phx-id]")).map(
      (el) => el.getAttribute("data-phx-id"),
    );
    expect([...view.rendered.applied].sort()).toEqual(onPage.sort());
  });
});
