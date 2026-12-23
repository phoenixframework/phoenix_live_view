import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { version } from "../../../package.json";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("forms", () => {
  let socket: LiveSocket;
  let view: any;
  const byId = (id: string) => document.getElementById(id) as any;

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    el.setAttribute("data-phx-main", "");
    el.classList.add("root-class");
    view = simulateJoinedView(el, socket);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test.each([
    ["#root", 1],
    [".target", 2],
    [".missing", 0],
    [".root-class", 1],
    ["[data-phx-main]", 1],
  ])("are recovered with the target %s", async (target, events) => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const page = (text: string) => ({
      0: text,
      s: [
        `<p class="target"></p><p class="target"></p><form id="form" phx-change="validate" phx-target="${target}"><input name="a" value="b"></form><p id="text">`,
        "</p>",
      ],
    });
    view.update(page("old"), []);
    let count = 0;
    view.wrapPush = (_push: any, { ok }: any) => {
      count++;
      ok({});
    };
    view.onJoin({ rendered: page("new"), liveview_version: version });
    await new Promise((resolve) => setTimeout(resolve));
    expect(count).toBe(events);
    expect(view.joinPending).toBe(false);
    expect(byId("text").textContent).toBe("new");
    errors.mockRestore();
  });

  test("are recovered if the root has attributes like @click", async () => {
    const page = {
      s: ['<form id="form" phx-change="validate"><input name="a"></form>'],
    };
    view.update(page, []);
    const template = document.createElement("template");
    template.innerHTML = '<div @click="toggle()"></div>';
    const [attr] = template.content.firstElementChild!.attributes;
    view.el.setAttributeNode(attr.cloneNode());
    let count = 0;
    view.wrapPush = (_push: any, { ok }: any) => {
      count++;
      ok({});
    };
    view.onJoin({ rendered: page, liveview_version: version });
    await new Promise((resolve) => setTimeout(resolve));
    expect(count).toBe(1);
    expect(view.joinPending).toBe(false);
  });
});
