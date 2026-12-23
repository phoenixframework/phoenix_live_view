import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { isCopy } from "phoenix_live_view/lock_copies";
import { rootContainer, simulateJoinedView } from "../test_helpers";
import Server, {
  CHILD,
  COMPONENTS,
  STREAMS,
  ZONES,
  type Replacement,
} from "./server";

/**
 * A step is one thing that happens in a session. Steps only contain random numbers
 * that are resolved when they run, so any subset of a session is valid, too.
 */
export type Change =
  | { change: "text" }
  | { change: "portal"; replacement: Replacement }
  | { change: "nest" }
  | { change: "target" }
  | { change: "root"; name: string; key: "tag" | "id" }
  | { change: "wrap"; zone: string }
  | { change: "move"; name: string; place: string | undefined; index: number }
  | { change: "assign"; name: string; key: "text" | "inner" | "extra" }
  | {
      change: "insert";
      stream: string;
      at: number;
      existing: number | null;
      limit?: number;
    }
  | { change: "delete"; stream: string; index: number }
  | { change: "reset"; stream: string }
  | { change: "transfer"; from: string; to: string; index: number }
  | {
      change: "row";
      action: "add" | "remove" | "move" | "text";
      index: number;
    };
export type Step =
  // the server renders the LiveView or a single component
  | { step: "view"; all: boolean; changes: Change[] }
  | { step: "component"; name: string; changes: Change[] }
  // an event locks an element until the server replies; replies arrive in order
  | { step: "lock"; id: string; by: number }
  | { step: "ack"; by: number }
  | { step: "reply"; changes: Change[] }
  // the user types into an input that the server doesn't know
  | { step: "type" }
  // the server handles the next message about removed components
  | { step: "cids" };

export const generate = (seed: number, length: number): Step[] => {
  let state = seed;
  // mulberry32
  const random = (n: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = <T>(items: readonly T[]): T => items[random(items.length)];
  const times = <T>(n: number, fun: () => T): T[] =>
    Array.from({ length: n }, fun);

  const streamChange = (stream: string): Change =>
    pick<() => Change>([
      () => ({
        change: "insert",
        stream,
        at: pick([0, 1, -1]),
        existing: random(3) === 0 ? random(10) : null,
        limit: random(4) === 0 ? 2 : undefined,
      }),
      () => ({ change: "delete", stream, index: random(10) }),
      () =>
        random(3) === 0
          ? { change: "reset", stream }
          : { change: "delete", stream, index: 0 },
    ])();
  const assign = (name: string): Change => ({
    change: "assign",
    name,
    key: pick(["text", "inner", "extra"] as const),
  });
  const move = (): Change => {
    const name = pick([...COMPONENTS, CHILD]);
    // The client drops stream items of a removed component, so the list moves
    // between zones, but it is never removed.
    const places =
      name === "list"
        ? ZONES
        : name === "parent"
          ? [...ZONES, undefined]
          : [...ZONES, "parent", undefined];
    return { change: "move", name, place: pick(places), index: random(3) };
  };
  const row = (): Change => ({
    change: "row",
    action: pick(["add", "remove", "move", "text"] as const),
    index: random(10),
  });
  // Most changes above move components, so the diff has to wait for a lock.
  const simpleChange = (): Change =>
    pick<() => Change>([() => ({ change: "text" }), row, row, row])();
  const transfer = (): Change => ({
    change: "transfer",
    ...pick([
      { from: "open", to: "locked" },
      { from: "locked", to: "open" },
      { from: "locked", to: "list" },
      { from: "list", to: "locked" },
    ]),
    index: random(10),
  });
  const portalChange = (): Change =>
    pick<Change>([
      {
        change: "portal",
        replacement: pick(["", "div", "section", "source"] as const),
      },
      {
        change: "portal",
        replacement: pick(["", "div", "section", "source"] as const),
      },
      { change: "nest" },
      { change: "target" },
    ]);
  const viewChange = (): Change =>
    pick<() => Change>([
      transfer,
      // the client drops the stream items of a new root
      () => ({
        change: "root",
        name: pick(COMPONENTS.filter((name) => name !== "list")),
        key: pick(["tag", "id"] as const),
      }),
      () => ({ change: "text" }),
      () => ({ change: "wrap", zone: pick(ZONES) }),
      portalChange,
      portalChange,
      move,
      move,
      () => assign(pick(COMPONENTS)),
      () => streamChange(pick(STREAMS)),
      row,
      row,
    ])();

  return times(length, () =>
    pick<() => Step>([
      () => ({
        step: "view",
        all: random(4) === 0,
        changes: times(1 + random(3), viewChange),
      }),
      () => ({
        step: "view",
        all: false,
        changes: times(1 + random(3), viewChange),
      }),
      () => ({
        step: "view",
        all: false,
        changes: times(1 + random(3), simpleChange),
      }),
      () => {
        const name = pick(COMPONENTS);
        const change = () =>
          name === "list" && random(2) ? streamChange("list") : assign(name);
        return {
          step: "component",
          name,
          changes: times(1 + random(2), change),
        };
      },
      () => ({
        step: "lock",
        id: pick([
          "outer",
          "inner",
          "other",
          "simple",
          "simple",
          "simple",
          "simple",
          "button-0",
          "button-1",
          "row-0",
          "open-a",
          "locked-a",
          "list-a",
          "portal",
          ...COMPONENTS,
        ]),
        by: random(4) === 0 ? 1 : 0,
      }),
      () => ({ step: "ack", by: random(3) === 0 ? 1 : 0 }),
      () => ({
        step: "reply",
        changes: times(1 + random(3), pick([viewChange, simpleChange])),
      }),
      () => ({ step: random(2) ? "type" : "cids" }),
    ])(),
  );
};

const applyChange = (server: Server, change: Change, version: string) => {
  switch (change.change) {
    case "text":
      server.text = version;
      break;
    case "target":
      server.target =
        server.target === "#target-a" ? "#target-around" : "#target-a";
      break;
    case "root": {
      const root = server.roots[change.name];
      // a locked element loses its lock if it is replaced
      const el = document.getElementById(root.id);
      if (!el || el.hasAttribute("data-phx-ref-lock")) break;
      if (change.key === "tag")
        root.tag = root.tag === "div" ? "section" : "div";
      else
        root.id = root.id === change.name ? `${change.name}-new` : change.name;
      break;
    }
    case "nest":
      server.isPortalNested = !server.isPortalNested;
      break;
    case "portal":
      server.hasPortal = !server.hasPortal;
      server.portalReplacement = change.replacement;
      // The client drops stream items of a removed component, see generate
      if (server.placeOf("list") === "portal") server.hasPortal = true;
      break;
    case "wrap":
      server.wrapped[change.zone] = !server.wrapped[change.zone];
      break;
    case "move":
      if (change.name === "list" && change.place === "portal") {
        server.hasPortal = true;
      }
      server.move(change.name, change.place, change.index);
      break;
    case "assign": {
      const assigns = server.assigns[change.name];
      assigns[change.key] =
        change.key === "extra" && assigns.extra ? "" : version;
      break;
    }
    case "insert": {
      const { items, inserts } = server.streams[change.stream];
      const existing =
        change.existing !== null && items.length > 0
          ? items[change.existing % items.length][0]
          : null;
      const id = existing || `${change.stream}-${version}`;
      // keep the new item, and don't remove items that were inserted by the same diff
      const limit =
        change.limit && inserts.length === 0 && change.at !== 1
          ? change.at === 0
            ? change.limit
            : -change.limit
          : null;
      server.insert(change.stream, id, version, change.at, limit);
      break;
    }
    case "delete": {
      const { items, inserts } = server.streams[change.stream];
      const item = items[change.index % items.length];
      // The client applies the deletes of a diff first. This doesn't work for an item that
      // was inserted by the same diff, and changes inserts with an index or a limit.
      if (
        item &&
        !inserts.some(
          ([id, at, limit]) => id === item[0] || at > 0 || limit !== null,
        )
      ) {
        server.delete(change.stream, item[0]);
      }
      break;
    }
    case "row": {
      const { rows } = server;
      const index = change.index % Math.max(rows.length, 1);
      if (change.action === "add") {
        rows.splice(index, 0, [`new-${version}`, version]);
      } else if (rows.length > 0) {
        const [removed] = rows.splice(index, 1);
        if (change.action === "move") rows.push(removed);
        if (change.action === "text") {
          rows.splice(index, 0, [removed[0], version]);
        }
      }
      break;
    }
    case "transfer": {
      const [from, to] = [
        server.streams[change.from],
        server.streams[change.to],
      ];
      const item = from.items[change.index % from.items.length];
      // each item changes only once in a diff, see "delete"
      const isChanged = [from, to].some(
        ({ inserts, deletes, reset }) =>
          reset || inserts.length > 0 || deletes.length > 0,
      );
      if (item && !isChanged) {
        server.delete(change.from, item[0]);
        server.insert(change.to, item[0], version, -1);
      }
      break;
    }
    case "reset":
      // a reset applies to the items from before the diff
      if (server.streams[change.stream].inserts.length === 0) {
        server.reset(change.stream);
      }
  }
};

// Only keeps the tags, ids and text.
const normalize = (container: Element): string => {
  const copy = container.cloneNode(true) as Element;
  copy.querySelectorAll("*").forEach((el) => {
    Array.from(el.attributes)
      .filter(({ name }) => name !== "id")
      .forEach(({ name }) => el.removeAttribute(name));
  });
  return copy.innerHTML;
};

const TARGETS = ["target", "target-a", "target-outer", "target-around"];
const appendTargets = (container: Element) => {
  TARGETS.forEach((id) => {
    const target = document.createElement("div");
    target.id = id;
    container.append(target);
  });
  // it contains another target
  container
    .querySelector("#target-around")!
    .append(container.querySelector("#target-a")!);
};

// The page with the content of the portals in their targets, instead of in the templates.
const pageOf = (content: Element, isServer: boolean): Element => {
  const page = document.createElement("div");
  page.innerHTML = "<main></main>";
  appendTargets(page);
  page.firstElementChild!.append(...content.cloneNode(true).childNodes);
  if (!isServer) {
    TARGETS.forEach((id) =>
      page
        .querySelector(`#${id}`)!
        .append(
          ...[...document.getElementById(id)!.childNodes]
            .filter((node) => !TARGETS.includes((node as Element).id))
            .map((node) => node.cloneNode(true)),
        ),
    );
  }
  for (;;) {
    const template = [...page.querySelectorAll("template")].find(
      ({ content }) => content.childNodes.length > 0,
    );
    if (!template) return page;
    if (isServer) {
      const target = template.getAttribute("data-phx-portal")!;
      page.querySelector(target)!.append(...template.content.childNodes);
    }
    template.innerHTML = "";
  }
};

/** What a session checks after each step. */
export const CHECKS = [
  // an ID is never on the page twice
  "unique ids",
  // everything outside of locked elements is up to date
  "page around locks",
  // hooks are mounted exactly while their element is on the page
  "hooks",
  // each item knows its stream, which the next reset needs
  "stream refs",
  // user code never sees a copy
  "callbacks",
  // content of a portal is up to date, also if its source is locked
  "portals",
  // the nested LiveView is connected exactly while it is on the page
  "nested LiveView",
  // locked elements and nested LiveViews are not replaced while they are on the page
  "kept elements",
  // without a lock, the page shows what the server rendered
  "page without locks",
  // locked elements don't change
  "page with locks",
  // a patch preserves the user's text while the field has focus
  "typed text",
  // components are reported when the server removed them, and not before
  "components",
] as const;
export type Check = (typeof CHECKS)[number];

export class Mismatch extends Error {
  constructor(
    readonly check: Check,
    details: string,
  ) {
    super(`${check}\n${details}`);
  }
}

const fail = (mismatch: Mismatch) => {
  throw mismatch;
};

const connect = () => {
  document.body.innerHTML = "";
  const hooks = new Set<Element>();
  let seenCopies = false;
  const Component: any = {
    mounted() {
      if (hooks.has(this.el) || !this.el.isConnected) hooks.add(document.body);
      hooks.add(this.el);
    },
    destroyed() {
      if (!hooks.delete(this.el)) hooks.add(document.body);
    },
  };
  const socket = new LiveSocket("/live", Socket, {
    hooks: { Component },
    dom: {
      onBeforeElUpdated: (el) => (seenCopies ||= isCopy(el)),
      onNodeAdded: (el) => (seenCopies ||= isCopy(el)),
    } as any,
  });
  const el: HTMLElement = rootContainer("");
  el.setAttribute("data-phx-session", "session");
  const view: any = simulateJoinedView(el, socket);
  return { socket, el, view, hooks, hasSeenCopies: () => seenCopies };
};

const typeInto = (el: Element, text: string) => {
  const input = el.querySelector<HTMLInputElement>("#input")!;
  input.focus();
  input.value = text;
};

/**
 * Runs the steps and throws if one of the checks fails after any of them.
 */
export const run = async (
  steps: Step[],
  checks: readonly Check[] = CHECKS,
  onMismatch: (mismatch: Mismatch) => void = fail,
): Promise<void> => {
  const { socket, el, view, hooks, hasSeenCopies } = connect();
  appendTargets(document.body);
  const target = document.getElementById("target")!;
  // replies to another view can arrive in any order
  const otherEl = document.createElement("div");
  otherEl.id = "other-view";
  document.body.append(otherEl);
  const other: any = simulateJoinedView(otherEl, socket);
  const views = [view, other];
  const server = new Server();
  const messages: (() => void)[] = [];
  const wronglyDeleted: number[] = [];
  const refs: number[][] = [[], []];
  const isAnyLocked = () => refs.some((refs) => refs.length > 0);
  const frozen = new Map<Element, Element>();
  const kept = new Map<string, Element>();
  const newLocks = new Set<Element>();
  let version = 0;
  let hadPortal = true;
  let isPortalWaiting = false;
  let isPortalCurrent = true;
  let typed = "";

  view.pushWithReply = (_refGenerator, event, { cids }) =>
    new Promise((resolve) => {
      messages.push(() => {
        if (event === "cids_will_destroy") server.willDestroy(cids);
        const placed = cids.filter(
          (cid: number) => server.placedComponents([cid]).length > 0,
        );
        const resp =
          event === "cids_destroyed" ? { cids: server.destroyed(cids) } : {};
        wronglyDeleted.push(
          ...placed.filter((cid: number) => resp.cids?.includes(cid)),
        );
        resolve({ type: "ok", resp });
      });
    });

  const update = (diff: object) => {
    // the server doesn't send empty diffs
    if (Object.keys(diff).length === 0) return;
    // merging changes the diff
    view.update(JSON.parse(JSON.stringify(diff)), []);
  };
  const compare = (check: Check, got: string, want: string) => {
    if (checks.includes(check) && got !== want)
      onMismatch(new Mismatch(check, `  got:  ${got}\n  want: ${want}`));
  };
  // Elements can only leave a locked element if they are shown somewhere else.
  const updateSnapshots = () =>
    frozen.forEach((snapshot, target) => {
      snapshot.querySelectorAll("[id]").forEach((child) => {
        const cid = child.getAttribute("data-phx-component");
        const shown =
          document.getElementById(child.id) ||
          (cid && document.querySelector(`[data-phx-component="${cid}"]`));
        if (shown && !target.contains(shown)) child.remove();
      });
    });
  const check = () => {
    updateSnapshots();
    const page = pageOf(el, false);
    const allIds = Array.from(page.querySelectorAll("[id]")).map(
      ({ id }) => id,
    );
    const duplicates = allIds.filter((id, i) => allIds.indexOf(id) !== i);
    compare("unique ids", `${duplicates}`, "");
    const rendered = document.createElement("div");
    rendered.innerHTML = server.toHTML();
    const want = pageOf(rendered, true);
    if (!isAnyLocked()) {
      frozen.clear();
      compare("page without locks", normalize(page), normalize(want));
    } else {
      frozen.forEach((snapshot, target) => {
        if (!target.hasAttribute("data-phx-ref-lock")) {
          frozen.delete(target);
          return;
        }
        if (!target.isConnected) return;
        compare("page with locks", normalize(target), normalize(snapshot));
      });
      page.querySelectorAll("[data-phx-ref-lock]").forEach((locked) => {
        const wanted = want.querySelector(`[id="${locked.id}"]`);
        // the tag can also be an old one
        [locked, wanted].forEach((el) => {
          const placeholder = document.createElement("i");
          placeholder.id = locked.id;
          placeholder.setAttribute("data-phx-ref-lock", "");
          el?.replaceWith(placeholder);
        });
      });
      // content of a portal appears and disappears together with its source
      const isLocked = !!page.querySelector("#simple[data-phx-ref-lock]");
      if (hadPortal !== server.hasPortal) isPortalWaiting = isLocked;
      isPortalWaiting &&= isLocked;
      if (isLocked) {
        page.querySelector("#target-outer")!.replaceChildren();
        want.querySelector("#target-outer")!.replaceChildren();
      }
      if (isPortalWaiting) {
        page.querySelector("#target")!.replaceChildren();
        want.querySelector("#target")!.replaceChildren();
      }
      // see "portals"
      [page, want].forEach((page) =>
        page.querySelector("#a-content")?.remove(),
      );
      compare("page around locks", normalize(page), normalize(want));
    }
    const ids = (els: Iterable<Element>) =>
      Array.from(els, ({ id }) => id || "wrong call").sort();
    compare(
      "hooks",
      `${ids(hooks)}`,
      `${ids(document.querySelectorAll("[phx-hook]"))}`,
    );
    hadPortal = server.hasPortal;
    compare("callbacks", `${hasSeenCopies()}`, "false");
    if (!isAnyLocked()) {
      const refs = { items: "list", locked: "locked", open: "open" };
      const items = document.querySelectorAll("[phx-update=stream] > li");
      const got = [...items].map(
        (el) => `${el.id} ${el.getAttribute("data-phx-stream")}`,
      );
      const wanted = [...items].map(
        (el) => `${el.id} ${refs[el.parentElement!.id]}`,
      );
      compare("stream refs", `${got}`, `${wanted}`);
    }
    // If the source was away, its new content appears when the lock is released.
    const content = server.isPlaced("a") ? server.assigns.a.text : "";
    const shown = document.getElementById("a-content");
    const got = `${shown?.textContent} in #${shown?.parentElement?.id}`;
    const wanted = `${content} in ${server.target}`;
    if (content && isPortalCurrent) compare("portals", got, wanted);
    isPortalCurrent = !!content && got === wanted;
    const child = view.getChildById(CHILD);
    const childEl = document.getElementById(CHILD);
    compare(
      "nested LiveView",
      child ? `${child.el === childEl && !child.isDestroyed()}` : "none",
      childEl ? "true" : "none",
    );
    // The server can remove them, and nested LiveViews restart in another locked element.
    const current = [...server.toHTML().matchAll(/ id="([^"]+)"/g)].map(
      ([_match, id]) => id,
    );
    kept.forEach((el, id) => {
      const shown = document.getElementById(id);
      const isUnlocked = id !== CHILD && !el.hasAttribute("data-phx-ref-lock");
      // The element that contained it left the page, but it did not move along.
      const isGone = !shown && el.ownerDocument === document;
      // an element with another tag must be replaced, so the lock ends
      const isReplaced = shown && shown.nodeName !== el.nodeName;
      if (!current.includes(id) || isUnlocked || isGone || isReplaced) {
        kept.delete(id);
      } else if (shown) {
        compare("kept elements", `${id} ${shown === el}`, `${id} true`);
      }
    });
    [...newLocks, ...(childEl ? [childEl] : [])].forEach((el) => {
      // the server can have replaced the content of the portal
      const isReplaced = isPortalWaiting && target.contains(el);
      if (current.includes(el.id) && !isReplaced) kept.set(el.id, el);
    });
    newLocks.clear();
    compare(
      "components",
      `removed too early: ${wronglyDeleted}`,
      "removed too early: ",
    );
    compare(
      "typed text",
      el.querySelector<HTMLInputElement>("#input")?.value ?? "no input",
      typed,
    );
  };
  const ack = (by = 0, sendDiff = () => {}) => {
    const ref = refs[by].shift();
    const dispatch = ref !== undefined && views[by].releaseRefs(ref, "event");
    // the diff can remove what was shown by the release
    updateSnapshots();
    sendDiff();
    if (dispatch) dispatch();
  };

  const runStep = (step: Step) => {
    switch (step.step) {
      case "view":
      case "component": {
        step.changes.forEach((change) =>
          applyChange(server, change, String(++version)),
        );
        update(
          step.step === "view"
            ? server.renderView(step.all)
            : server.renderComponent(step.name),
        );
        break;
      }
      case "lock": {
        const target = document.getElementById(step.id);
        if (target) {
          refs[step.by].push(views[step.by].ref);
          views[step.by].putRef(
            [{ el: target, lock: true, loading: true }],
            "event",
            "click",
          );
          newLocks.add(target);
          if (!frozen.has(target))
            frozen.set(target, target.cloneNode(true) as Element);
        }
        break;
      }
      case "ack":
        ack(step.by);
        break;
      case "reply":
        ack(0, () => {
          step.changes.forEach((change) =>
            applyChange(server, change, String(++version)),
          );
          update(server.renderView());
        });
        break;
      case "type": {
        typed = `typed ${++version}`;
        typeInto(el, typed);
        break;
      }
      case "cids":
        messages.shift()?.();
    }
  };

  const handleReplies = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  const errors = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    update(server.renderView());
    check();
    for (const step of steps) {
      runStep(step);
      await handleReplies();
      check();
    }
    for (let i = 0; isAnyLocked(); i++) {
      ack(i % 2);
      check();
    }
    while (messages.length > 0) {
      messages.shift()!();
      await handleReplies();
    }
    check();
    compare(
      "components",
      `not reported: ${server.leakedComponents()}`,
      "not reported: ",
    );
  } finally {
    errors.mockRestore();
    socket.destroyAllViews();
    document.body.innerHTML = "";
  }
};

/** Returns all checks that fail, also if another one failed before. */
export const failedChecks = async (steps: Step[]): Promise<Set<Check>> => {
  const failed = new Set<Check>();
  await run(steps, CHECKS, ({ check }) => failed.add(check));
  return failed;
};

const failure = async (
  steps: Step[],
  checks: readonly Check[],
): Promise<Error | null> => {
  try {
    await run(steps, checks);
    return null;
  } catch (error) {
    return error as Error;
  }
};

const kind = (error: Error) =>
  error instanceof Mismatch ? error.check : error.message;

/** Returns the error of a failing session and a minimal session that also fails. */
export const findFailure = async (
  steps: Step[],
  checks: readonly Check[] = CHECKS,
): Promise<{ steps: Step[]; error: Error } | null> => {
  let error = await failure(steps, checks);
  if (!error) return null;

  // Remove steps, then single changes, until every remaining one is necessary.
  let isSmaller = true;
  const attempt = async (candidate: Step[]): Promise<boolean> => {
    const candidateError = await failure(candidate, checks);
    // a smaller session must fail for the same reason
    if (!candidateError || kind(candidateError) !== kind(error!)) return false;
    steps = candidate;
    error = candidateError;
    return (isSmaller = true);
  };
  while (isSmaller) {
    isSmaller = false;
    for (let size = steps.length >> 1; size > 0; size >>= 1) {
      for (let i = 0; i + size <= steps.length;) {
        const isRemoved = await attempt([
          ...steps.slice(0, i),
          ...steps.slice(i + size),
        ]);
        if (!isRemoved) i += size;
      }
    }
    for (let i = 0; i < steps.length; i++) {
      for (let j = 0; ;) {
        const step = steps[i];
        if (
          !("changes" in step) ||
          step.changes.length < 2 ||
          j >= step.changes.length
        )
          break;
        const changes = step.changes.filter((_change, index) => index !== j);
        if (
          !(await attempt(
            steps.map((other, index) =>
              index === i ? { ...step, changes } : other,
            ),
          ))
        )
          j++;
      }
    }
  }
  return { steps, error };
};
