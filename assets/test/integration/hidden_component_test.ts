import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// The server can update a component between its removal and cids_destroyed.
describe("components that are updated while they are not on the page", () => {
  let socket: LiveSocket;
  let view: any;

  const child = (text: string) => ({
    0: text,
    1: { 0: text, s: ["<i>", "</i>"], r: 1 },
    s: ['<b id="child">', "", "</b>"],
    r: 1,
  });
  const update = (diff: object) =>
    view.update(JSON.parse(JSON.stringify(diff)), []);
  const childHTML = () =>
    document
      .getElementById("child")!
      .innerHTML.replace(/ data-phx-id="[^"]*"/g, "");

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    view.pushWithReply = () => new Promise(() => {});
    const parent = { 0: 2, 1: "0", s: ["<div>", "", "</div>"], r: 1 };
    update({ 0: 1, 1: "", s: ["", "", ""], c: { 1: parent, 2: child("0") } });
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("have their content when they are added again", () => {
    update({ 0: "" });
    // the server renders the child from scratch, as the client reported it
    update({ c: { 1: { 0: 2, 1: "1" }, 2: child("1") } });
    update({ 1: 2 });
    expect(childHTML()).toBe("1<i>1</i>");
  });

  test("keep the change tracking of components that the diff adds", () => {
    update({ c: { 1: { 0: "" } } });
    update({ c: { 1: { 0: 3 }, 3: child("2") } });
    expect(childHTML()).toBe("2<i>2</i>");
    expect(document.querySelector("#child i[data-phx-id]")).not.toBeNull();
  });
});
