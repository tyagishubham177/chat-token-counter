import { findScrollContainer, getTranscript, readExchanges } from "./chatgpt.js";

const SETTLE_MS = 80;
const MAX_STEPS = 280;
const PAGE_TIMEOUT_MS = 3_000;
const SCAN_TIMEOUT_MS = 18_000;
const JUMP_SETTLE_MS = 250;
const JUMP_TIMEOUT_MS = 4_000;
const WINDOW_TIMEOUT_MS = 2_800;
const SEEK_TIMEOUT_MS = 12_000;
const MAX_SEEK_PROBES = 18;
const VIRTUAL_TURN = "[data-virtualized-turn]";

function mergeTurns(index, turns, preferEarlier) {
  let changed = false;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const prior = index.records.get(turn.id);
    if (!prior) {
      const previous = turns[i - 1]?.id;
      if (index.order.length === 0 || previous === index.order.at(-1)) {
        index.order.push(turn.id);
      } else {
        const next = !previous && turns.find(({ id }) => index.records.has(id))?.id;
        const at = previous ? index.order.indexOf(previous) + 1
          : next ? index.order.indexOf(next) : preferEarlier ? 0 : index.order.length;
        index.order.splice(at, 0, turn.id);
      }
    }
    const replyText = turn.replyText || prior?.replyText || "";
    if (!prior || prior.promptText !== turn.promptText || prior.replyText !== replyText) {
      index.records.set(turn.id, { id: turn.id, promptText: turn.promptText, replyText });
      changed = true;
    }
  }
  return changed;
}

const emptyIndex = () => ({ order: [], records: new Map(), scanRevision: 0 });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function paint() {
  return new Promise((resolve) => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(finish);
    });
    const timeout = setTimeout(finish, SETTLE_MS);
    function finish() {
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      resolve();
    }
  });
}

function hasOlderMessages(transcript) {
  // ChatGPT places its pagination status above the virtualized transcript.
  const status = transcript?.querySelector(':scope > :first-child > [role="status"] .sr-only');
  return status?.getClientRects().length > 0;
}

function allTurnsMounted(visible) {
  const first = visible[0]?.node.closest(VIRTUAL_TURN);
  const mounted = first?.parentElement;
  const spacer = mounted?.parentElement;
  return parseFloat(spacer?.style.height) > 0 &&
    Math.abs(parseFloat(mounted.style.marginTop)) <= 2 &&
    mounted.getBoundingClientRect().height >= spacer.getBoundingClientRect().height - 2;
}

export function createConversationHistory() {
  const listeners = new Set();
  let index = emptyIndex();
  const positions = new Map();
  let snapshot;
  let transcript;
  let scroller;
  let scrollTarget;
  let route = location.pathname;
  let identity;
  let visible = [];
  let complete = false;
  let operation;
  let scanPromise;
  let scanRevision = 0;
  let timer;
  let lastPosition = 0;
  let indexChanged = true;

  function publish() {
    const turns = indexChanged ? index.order.map((id) => index.records.get(id)) : snapshot.turns;
    indexChanged = false;
    snapshot = { turns, visible, transcript, scroller, route, complete, scanRevision: index.scanRevision,
      scanning: operation?.type === "scan", navigating: operation?.type === "seek" };
    for (const listener of listeners) listener();
  }

  function refresh() {
    clearTimeout(timer);
    timer = undefined;
    const nextTranscript = getTranscript();
    const previousTranscript = transcript;
    const nextIdentity = nextTranscript?.getAttribute("data-chatgpt-conversation-selection-target") || location.pathname;
    const changedRoute = route !== location.pathname;
    if ((changedRoute && (nextTranscript !== transcript || nextIdentity !== identity)) ||
        (nextTranscript && identity && nextIdentity !== identity)) {
      if (operation) operation.cancelled = true;
      index = emptyIndex();
      positions.clear();
      indexChanged = true;
      complete = false;
      lastPosition = 0;
    }
    route = location.pathname;
    transcript = nextTranscript;
    if (nextTranscript || changedRoute) identity = nextIdentity;
    visible = readExchanges(transcript);
    const nextScroller = visible.length ? findScrollContainer(visible[0].node)
      : nextTranscript && nextTranscript === previousTranscript ? scroller : null;
    if (scroller !== nextScroller) {
      scrollTarget?.removeEventListener("scroll", schedule);
      scroller = nextScroller;
      scrollTarget = scroller === document.scrollingElement ? document : scroller;
      scrollTarget?.addEventListener("scroll", schedule, { passive: true });
    }
    const position = scroller?.scrollTop ?? 0;
    if (scroller) rememberPositions(scroller);
    const beforeCount = index.order.length;
    const previousTail = index.order.at(-1);
    if (mergeTurns(index, visible, position < lastPosition)) indexChanged = true;
    if (complete && index.order.length !== beforeCount && index.order[beforeCount - 1] !== previousTail) {
      complete = false;
    }
    if (!complete && !operation && scroller && visible.length && !hasOlderMessages(transcript) &&
        (allTurnsMounted(visible) || scroller.scrollHeight <= scroller.clientHeight + 2)) {
      complete = true;
    }
    lastPosition = position;
    if (!operation || changedRoute || transcript !== previousTranscript) publish();
  }

  function schedule() {
    if (operation && operation.route === location.pathname) return;
    timer ??= setTimeout(refresh, SETTLE_MS);
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true,
    attributeFilter: ["data-chatgpt-conversation-selection-target", "hidden", "aria-hidden"] });
  window.navigation?.addEventListener("currententrychange", schedule);
  refresh();

  function sameChat(task) {
    return location.pathname === task.route && task.transcript.isConnected &&
      transcript === task.transcript && scroller === task.pane;
  }

  function bounds(pane) {
    return pane === document.scrollingElement ? { top: 0, bottom: innerHeight } : pane.getBoundingClientRect();
  }

  function rememberPositions(pane) {
    const origin = pane.scrollTop - bounds(pane).top;
    for (const { id, node } of visible) positions.set(id, origin + node.getBoundingClientRect().top);
  }

  function begin(type) {
    if (!scroller?.clientHeight || !visible.length || operation) return null;
    const pane = scroller;
    const { top } = bounds(pane);
    const reading = visible.findLast(({ node }) => node.getBoundingClientRect().top <= top + 24) || visible[0];
    const task = { type, pane, transcript, route, id: reading.id, position: pane.scrollTop,
      virtual: !!transcript.querySelector(VIRTUAL_TURN),
      fromBottom: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
      offset: reading.node.getBoundingClientRect().top - top, cancelled: false };
    operation = task;
    if (type === "scan") transcript.classList.add("cwb-indexing");
    publish();
    return task;
  }

  function end(task) {
    task.transcript.classList.remove("cwb-indexing");
    operation = undefined;
    refresh();
  }

  async function move(task, top) {
    task.pane.scrollTo({ top, behavior: "instant" });
    await paint();
    updateWindow(task);
  }

  function updateWindow(task) {
    if (task.type === "seek" && sameChat(task) && getTranscript() === task.transcript) {
      visible = readExchanges(task.transcript, false);
      rememberPositions(task.pane);
      return;
    }
    refresh();
  }

  function nextPosition(pane, earlier) {
    const stride = pane.clientHeight * 0.76;
    const turn = earlier ? visible[0] : visible.at(-1);
    const row = turn?.node.closest(VIRTUAL_TURN)?.getBoundingClientRect();
    const fallback = pane.scrollTop + (earlier ? -stride : stride);
    if (!row) return fallback;
    const edge = earlier ? row.top : row.bottom;
    const position = pane.scrollTop + edge - bounds(pane).top -
      pane.clientHeight * (earlier ? 0.25 : 0.75);
    // Land near the end of an already indexed range, even if a reply spans many screens.
    return earlier ? Math.min(position, fallback) : Math.max(position, fallback);
  }

  async function advance(task, earlier) {
    const { pane } = task;
    const previous = visible;
    const start = pane.scrollTop;
    const direction = earlier ? -1 : 1;
    await move(task, nextPosition(pane, earlier));
    const stride = pane.clientHeight * 0.76;
    if (sameChat(task) && !task.cancelled && (pane.scrollTop - start) * direction > stride + 2 &&
        !visible.some(({ id }) => previous.some((turn) => turn.id === id))) {
      // Retry with a viewport-sized step if the virtualizer jumped past the previous window.
      await move(task, start + stride * direction);
    }
  }

  function alignment(pane, node, offset) {
    const desired = pane.scrollTop + node.getBoundingClientRect().top - bounds(pane).top - offset;
    return clampPosition(pane, desired);
  }

  function clampPosition(pane, top) {
    return Math.min(Math.max(0, pane.scrollHeight - pane.clientHeight), Math.max(0, top));
  }

  async function settleJump(task, id, offset) {
    const deadline = performance.now() + JUMP_TIMEOUT_MS;
    let stableSince;
    let lastTarget;
    while (sameChat(task) && !task.cancelled) {
      const turn = visible.find((entry) => entry.id === id && entry.node.isConnected && entry.node.getClientRects().length);
      const top = turn && alignment(task.pane, turn.node, offset);
      if (turn && Math.abs(task.pane.scrollTop - top) <= 2) {
        stableSince ??= performance.now();
        if (performance.now() - stableSince >= JUMP_SETTLE_MS) return turn;
      } else {
        if (performance.now() >= deadline) return null;
        stableSince = undefined;
        if (turn) task.pane.scrollTo({ top, behavior: "instant" });
        // The target can unmount if ChatGPT restores the previous virtual window.
        else if (lastTarget !== undefined) task.pane.scrollTo({ top: lastTarget, behavior: "instant" });
      }
      if (turn) lastTarget = top;
      await wait(40);
      updateWindow(task);
    }
    return null;
  }

  function edgeKey(pane, atTop) {
    const maximum = Math.max(0, pane.scrollHeight - pane.clientHeight);
    if (!visible.length || Math.abs((atTop ? 0 : maximum) - pane.scrollTop) > 2) return "";
    return `${pane.scrollHeight}/${visible[0].id}/${visible.at(-1).id}`;
  }

  async function waitForWindow(task, id, active, deadline) {
    const until = Math.min(deadline, performance.now() + WINDOW_TIMEOUT_MS);
    while (active()) {
      const turn = visible.find((entry) => entry.id === id && entry.node.isConnected);
      if (turn) return { turn };
      const viewport = bounds(task.pane);
      const middle = (viewport.top + viewport.bottom) / 2;
      if (!task.virtual && visible.length) return { viewport, middle };
      const rows = [...task.transcript.querySelectorAll(VIRTUAL_TURN)]
        .map((node) => node.getBoundingClientRect())
        .filter((rect) => rect.bottom > viewport.top && rect.top < viewport.bottom);
      const row = rows.find((rect) => rect.top <= middle && rect.bottom > middle) || rows[0];
      if (row) return { viewport, middle, row };
      if (performance.now() >= until) break;
      await wait(SETTLE_MS);
      updateWindow(task);
    }
    return null;
  }

  async function findTurn(task, id, offset, restoring = false) {
    const { pane } = task;
    const targetOrder = index.order.indexOf(id);
    if (targetOrder < 0) return null;
    const active = () => sameChat(task) && (restoring || !task.cancelled);
    const deadline = performance.now() + (restoring ? WINDOW_TIMEOUT_MS : SEEK_TIMEOUT_MS);
    let height = pane.scrollHeight;
    let lower = 0;
    let upper = clampPosition(pane, height);
    const indexedTop = positions.get(id);
    let earlier = indexedTop !== undefined && indexedTop < pane.scrollTop;
    if (!visible.some((turn) => turn.id === id) && indexedTop !== undefined) {
      const target = clampPosition(pane, indexedTop - offset);
      if (Math.abs(target - pane.scrollTop) > 2) await move(task, target);
    }
    for (let probe = 0; probe < MAX_SEEK_PROBES && active(); probe++) {
      const window = await waitForWindow(task, id, active, deadline);
      if (window?.turn) return window.turn;
      if (!window || performance.now() >= deadline) break;
      // ChatGPT can revise estimated row heights as it mounts older replies.
      if (Math.abs(pane.scrollHeight - height) > pane.clientHeight / 2) {
        height = pane.scrollHeight;
        lower = 0;
        upper = clampPosition(pane, height);
      }
      const known = visible.filter(({ id }) => index.records.has(id));
      const reference = known.findLast(({ node }) => node.getBoundingClientRect().top <= window.middle) || known[0];
      let next;
      if (reference) {
        earlier = targetOrder < index.order.indexOf(reference.id);
        if (earlier) upper = Math.min(upper, pane.scrollTop);
        else lower = Math.max(lower, pane.scrollTop);
        next = (lower + upper) / 2;
      } else if (window.row) {
        // A rendered assistant-only window still provides an edge to advance past.
        const stride = pane.clientHeight * 0.75;
        next = pane.scrollTop + (earlier
          ? Math.min(-stride, window.row.top - window.viewport.bottom)
          : Math.max(stride, window.row.bottom - window.viewport.top));
      } else break;
      next = clampPosition(pane, next);
      if (upper < lower || Math.abs(next - pane.scrollTop) <= 2) break;
      await move(task, next);
    }
    return null;
  }

  async function restore(task) {
    if (!sameChat(task)) return;
    const position = task.type === "seek" && task.position <= 2 ? 0
      : task.pane.scrollHeight - task.pane.clientHeight - task.fromBottom;
    await move(task, position);
    if (!sameChat(task)) return;
    if (task.type === "seek" && (task.position <= 2 || task.fromBottom <= 2)) return;
    const turn = await findTurn(task, task.id, task.offset, true);
    if (turn && sameChat(task)) task.pane.scrollTo({ top: alignment(task.pane, turn.node, task.offset), behavior: "instant" });
    else if (sameChat(task)) task.pane.scrollTo({ top: position, behavior: "instant" });
  }

  async function runScan(task) {
    const pane = task.pane;
    const scanned = emptyIndex();
    const deadline = performance.now() + SCAN_TIMEOUT_MS;
    const active = () => sameChat(task) && !task.cancelled && performance.now() < deadline;
    try {
      // Older pages can be prepended asynchronously and shift the scroll position.
      let pageDeadline = performance.now() + PAGE_TIMEOUT_MS;
      let pageHeight = pane.scrollHeight;
      while (active()) {
        await move(task, 0);
        if (!active()) return false;
        if (edgeKey(pane, true) && !hasOlderMessages(task.transcript)) break;
        if (pane.scrollHeight !== pageHeight) {
          pageHeight = pane.scrollHeight;
          pageDeadline = performance.now() + PAGE_TIMEOUT_MS;
        }
        if (performance.now() >= pageDeadline) return false;
        await wait(SETTLE_MS);
      }

      let previousBottom = "";
      for (let step = 0; step < MAX_STEPS && active(); step++) {
        mergeTurns(scanned, visible, false);
        const bottom = edgeKey(pane, false);
        if (allTurnsMounted(visible) || (bottom && bottom === previousBottom)) {
          scanned.scanRevision = ++scanRevision;
          index = scanned;
          indexChanged = true;
          complete = true;
          return true;
        }
        previousBottom = bottom;
        await advance(task, false);
      }
      return false;
    } finally {
      try {
        await restore(task);
      } finally {
        end(task);
      }
    }
  }

  function scan() {
    if (scanPromise) return scanPromise;
    if (complete) return Promise.resolve(true);
    const task = begin("scan");
    if (!task) return Promise.resolve(false);
    scanPromise = runScan(task).finally(() => { scanPromise = undefined; });
    return scanPromise;
  }

  async function seek(id, offset) {
    if (operation) return null;
    if (route !== location.pathname || getTranscript() !== transcript) refresh();
    else visible = readExchanges(transcript, false);
    if (!index.records.has(id)) return null;
    const task = begin("seek");
    if (!task) return null;
    try {
      const turn = await findTurn(task, id, offset);
      const landed = turn && await settleJump(task, id, offset);
      if (landed) return landed;
      await restore(task);
      return null;
    } finally {
      end(task);
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scan,
    seek,
    cancelScan() {
      if (operation?.type === "scan") operation.cancelled = true;
    },
  };
}
