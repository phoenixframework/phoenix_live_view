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

  test("only complete when they are unlocked themselves", async () => {
    view.update({ s: ['<form id="form"><input id="input"></form>'] }, []);
    const form = byId("form");
    let detail: any;
    form.addEventListener("phx:push", (e: any) => {
      if (e.target === form) detail = e.detail;
    });
    const elements = ["input", "form"].map((id) => ({
      el: byId(id),
      lock: true,
      loading: true,
    }));
    const [ref] = view.putRef(elements, "event", "change");
    const done: string[] = [];
    detail.lockComplete.then(() => done.push("lock"));
    detail.loadingComplete.then(() => done.push("loading"));
    detail.lock(form).then(() => done.push("custom"));
    detail.unlock(byId("input"));
    await Promise.resolve();
    expect(done).toEqual([]);
    view.undoRefs(ref, "event");
    await Promise.resolve();
    expect(done.sort()).toEqual(["custom", "loading", "lock"]);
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

  test("don't get undo events from before a reconnect", () => {
    const page = { s: ['<form id="form"></form>'] };
    view.update(page, []);
    const form = byId("form");
    const events: number[] = [];
    [0, 1, 2].forEach((ref) =>
      form.addEventListener(`phx:undo-lock:${ref}`, () => events.push(ref)),
    );
    const push = () =>
      view.putRef([{ el: form, lock: true, loading: true }], "event", "click");
    push();
    push();
    view.onJoin({ rendered: page, liveview_version: version });
    expect(byId("form")).toBe(form);
    const [ref] = push();
    view.undoRefs(ref, "event");
    expect(events).toEqual([ref]);
  });

  describe("complete the promises of phx:push", () => {
    let done: string[];
    const wait = () => new Promise((resolve) => setTimeout(resolve));
    const change = (by = view) => {
      const elements = ["input", "form"].map((id) => ({
        el: byId(id),
        lock: true,
        loading: true,
      }));
      return by.putRef(elements, "validate", "change")[0];
    };

    beforeEach(() => {
      done = [];
      view.update({ s: ['<form id="form"><input id="input"></form>'] }, []);
      const form = byId("form");
      form.addEventListener("phx:push", ({ target, detail }: any) => {
        if (target !== form) return;
        const log = (name: string) => () => done.push(`${name} ${detail.ref}`);
        detail.lockComplete.then(log("lock"));
        detail.loadingComplete.then(log("loading"));
      });
    });

    test("without leaving listeners after a submit", async () => {
      const form = byId("form");
      const listeners = new Set<string>();
      const { addEventListener, removeEventListener } = form;
      form.addEventListener = function (name: string, ...args: any[]) {
        listeners.add(name);
        return addEventListener.call(this, name, ...args);
      };
      form.removeEventListener = function (name: string, ...args: any[]) {
        listeners.delete(name);
        return removeEventListener.call(this, name, ...args);
      };
      const [ref] = view.disableForm(form, "save", { form });
      expect(listeners.size).toBeGreaterThan(0);
      view.undoRefs(ref, "save");
      await wait();
      expect(done.sort()).toEqual(["loading 0", "lock 0"]);
      expect([...listeners]).toEqual([]);
    });

    test("if a submit follows before the reply", async () => {
      const form = byId("form");
      const first = change();
      const [second] = view.disableForm(form, "save", { form });
      view.undoRefs(first, "validate");
      await wait();
      expect(done).toEqual(["lock 0"]);
      view.undoRefs(second, "save");
      await wait();
      expect(done.sort()).toEqual([
        "loading 0",
        "loading 1",
        "lock 0",
        "lock 1",
      ]);
    });

    test.each([[true], [false]])(
      "if another view takes over (replies in order: %s)",
      async (isInOrder) => {
        const el = document.createElement("div");
        el.id = "other";
        document.body.append(el);
        const other: any = simulateJoinedView(el, socket);
        other.ref = 5;
        const replies = [view, other].map((by) => {
          const ref = change(by);
          return () => by.undoRefs(ref, "validate");
        });
        if (!isInOrder) replies.reverse();
        replies.forEach((reply) => reply());
        await wait();
        expect(done.sort()).toEqual([
          "loading 0",
          "loading 5",
          "lock 0",
          "lock 5",
        ]);
      },
    );

    test("if two events lock the same other element", async () => {
      const locked: number[] = [];
      byId("form").addEventListener("phx:push", ({ target, detail }: any) => {
        if (target !== byId("input")) return;
        detail.lock(byId("target")).then(() => locked.push(detail.ref));
      });
      byId("form").insertAdjacentHTML("beforeend", '<p id="target"></p>');
      const first = change();
      const second = change();
      view.undoRefs(first, "validate");
      await wait();
      expect(locked).toEqual([]);
      view.undoRefs(second, "validate");
      await wait();
      expect(locked.sort()).toEqual([0, 1]);
    });
  });
});
