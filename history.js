import { findScrollContainer, getTranscript, readExchanges } from "./chatgpt.js";
import { createTranscriptIndex, mergeTurns } from "./transcript-index.js";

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
const scopeAttributes = ["data-chatgpt-conversation-selection-target", "hidden", "aria-hidden", "inert"];
const messageAttributes = [...scopeAttributes, "data-message-id", "data-message-author-role",
  "data-chatgpt-search-unit-key", "data-chatgpt-search-message-ids", "data-turn-key"];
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

function virtualFrame(visible) {
  const first = visible[0]?.node.closest(VIRTUAL_TURN);
  const mounted = first?.parentElement;
  const spacer = mounted?.parentElement;
  const offset = parseFloat(mounted?.style.marginTop);
  if (!Number.isFinite(offset) || !(parseFloat(spacer?.style.height) > 0)) return null;
  const extent = spacer.getBoundingClientRect();
  return {
    atStart: Math.abs(offset) <= 2,
    atEnd: offset + mounted.getBoundingClientRect().height >= extent.height - 2,
    end: extent.bottom,
  };
}

export function createConversationHistory() {
  const listeners = new Set();
  let index = createTranscriptIndex();
  const positions = new Map();
  let transcript = null;
  let observedParent;
  let scroller = null;
  let route = location.pathname;
  let identity;
  let visible = [];
  let complete = false;
  let snapshot = { turns: [], visible, transcript, scroller, route, complete, scanRevision: 0,
    scanning: false, navigating: false };
  let operation;
  let scanPromise;
  let scanRevision = 0;
  let idle;
  let disposed = false;
  let indexChanged = false;

  function publish() {
    const scanning = operation?.type === "scan";
    const navigating = operation?.type === "seek";
    const unchangedNodes = visible.length === snapshot.visible.length &&
      visible.every(({ id, node, prompt }, i) => {
        const previous = snapshot.visible[i];
        return id === previous.id && node === previous.node && prompt === previous.prompt;
      });
    if (!indexChanged && unchangedNodes && route === snapshot.route && transcript === snapshot.transcript &&
        scroller === snapshot.scroller && complete === snapshot.complete && index.scanRevision === snapshot.scanRevision &&
        scanning === snapshot.scanning && navigating === snapshot.navigating) return;
    const turns = indexChanged ? index.order.map((id) => index.records.get(id)) : snapshot.turns;
    snapshot = { turns, visible, transcript, scroller, route, complete, scanRevision: index.scanRevision, scanning, navigating };
    indexChanged = false;
    for (const listener of listeners) listener();
  }

  function refresh() {
    if (idle !== undefined) cancelIdleCallback(idle);
    idle = undefined;
    if (disposed && !operation) return;
    const nextTranscript = getTranscript();
    const previousTranscript = transcript;
    const nextIdentity = nextTranscript?.getAttribute("data-chatgpt-conversation-selection-target") || location.pathname;
    const changedRoute = route !== location.pathname;
    if ((changedRoute && (nextTranscript !== transcript || nextIdentity !== identity)) ||
        (nextTranscript && identity && nextIdentity !== identity)) {
      if (operation) operation.cancelled = true;
      index = createTranscriptIndex();
      positions.clear();
      indexChanged = true;
      complete = false;
    }
    route = location.pathname;
    transcript = nextTranscript;
    if (nextTranscript || changedRoute) identity = nextIdentity;
    if (!disposed && (transcript !== previousTranscript || transcript?.parentElement !== observedParent)) {
      watchTranscript();
    }
    visible = readExchanges(transcript);
    if (transcript !== previousTranscript || (visible.length && !scroller?.contains(visible[0].node))) {
      scroller = visible.length ? findScrollContainer(visible[0].node) : null;
    }
    const frame = recordWindow();
    if (!complete && !operation && scroller && visible.length && !hasOlderMessages(transcript) &&
        ((frame?.atStart && frame.atEnd) || scroller.scrollHeight <= scroller.clientHeight + 2)) {
      complete = true;
    }
    if (!operation || changedRoute || transcript !== previousTranscript) publish();
  }

  function schedule() {
    if (disposed || (operation && operation.route === location.pathname)) return;
    idle ??= requestIdleCallback(refresh, { timeout: 320 });
  }

  const observer = new MutationObserver((records) => {
    if (!transcript?.isConnected || transcript.parentElement !== observedParent || route !== location.pathname ||
        records.some(({ type, target }) => transcript.contains(target) ||
          (type === "attributes" && target.contains(transcript)))) schedule();
  });

  function watchTranscript() {
    observer.disconnect();
    observedParent = transcript?.parentElement;
    if (!transcript) {
      observer.observe(document.body, { childList: true, subtree: true, attributeFilter: scopeAttributes });
      return;
    }
    observer.observe(transcript, { childList: true, subtree: true, characterData: true, attributeFilter: messageAttributes });
    // Observe the direct ancestor chain so React can replace or hide the transcript.
    for (let parent = transcript.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, { childList: true, attributeFilter: scopeAttributes });
    }
  }

  watchTranscript();
  window.navigation?.addEventListener("currententrychange", schedule);
  schedule();

  function sameChat(task) {
    return location.pathname === task.route && task.transcript.isConnected &&
      transcript === task.transcript && scroller === task.pane;
  }

  function bounds(pane) {
    return pane === document.scrollingElement ? { top: 0, bottom: innerHeight } : pane.getBoundingClientRect();
  }

  function rememberPositions(pane, frame) {
    const paneTop = bounds(pane).top;
    const origin = pane.scrollTop - paneTop;
    const end = frame?.end ?? pane.scrollHeight - origin;
    for (const { id, node } of visible) {
      const nodeTop = node.getBoundingClientRect().top;
      positions.set(id, { top: origin + nodeTop, fromEnd: end - nodeTop });
    }
  }

  function recordWindow() {
    if (!scroller || !visible.length) return null;
    const frame = virtualFrame(visible);
    rememberPositions(scroller, frame);
    const previousTail = index.order.at(-1);
    const beforeCount = index.order.length;
    if (mergeTurns(index, visible, ({ order }, mounted) => {
      if (frame?.atStart && !frame.atEnd) return 0;
      if (frame?.atEnd && !frame.atStart) return order.length;
      // Older pages can shift scrollTop forward. Distance from the end survives a prepend.
      const first = positions.get(mounted[0].id).fromEnd;
      const last = positions.get(mounted.at(-1).id).fromEnd;
      const midpoint = (first + last) / 2;
      const after = order.findIndex((id) => positions.get(id)?.fromEnd < midpoint);
      return after === -1 ? order.length : after;
    })) indexChanged = true;
    if (complete && index.order.length !== beforeCount && index.order[beforeCount - 1] !== previousTail) {
      complete = false;
    }
    return frame;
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
    if (sameChat(task) && getTranscript() === task.transcript) {
      visible = readExchanges(task.transcript, false);
      if (task.type === "seek") rememberPositions(task.pane, virtualFrame(visible));
      return;
    }
    refresh();
  }

  function nextPosition(pane) {
    const stride = pane.clientHeight * 0.76;
    const row = visible.at(-1)?.node.closest(VIRTUAL_TURN)?.getBoundingClientRect();
    const fallback = pane.scrollTop + stride;
    if (!row) return fallback;
    // Land near the end of an already indexed range, even if a reply spans many screens.
    return Math.max(pane.scrollTop + row.bottom - bounds(pane).top - pane.clientHeight * 0.75, fallback);
  }

  async function advance(task, active, deadline) {
    const { pane } = task;
    const previous = visible;
    const start = pane.scrollTop;
    await move(task, nextPosition(pane));
    if (!await waitForWindow(task, undefined, active, deadline)) return false;
    const stride = pane.clientHeight * 0.76;
    if (active() && pane.scrollTop - start > stride + 2 &&
        !visible.some(({ id }) => previous.some((turn) => turn.id === id))) {
      // Retry with a viewport-sized step if the virtualizer jumped past the previous window.
      await move(task, start + stride);
    }
    return true;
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
    const frame = virtualFrame(visible);
    if (atTop && frame && !frame.atStart) return "";
    return `${pane.scrollHeight}/${visible[0].id}/${visible.at(-1).id}`;
  }

  async function waitForWindow(task, id, active, deadline) {
    const until = Math.min(deadline, performance.now() + WINDOW_TIMEOUT_MS);
    while (active()) {
      const turn = id && visible.find((entry) => entry.id === id && entry.node.isConnected);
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
    const targetOrder = index.ranks.get(id);
    if (targetOrder === undefined) return null;
    const active = () => sameChat(task) && (restoring || !task.cancelled);
    const deadline = performance.now() + (restoring ? WINDOW_TIMEOUT_MS : SEEK_TIMEOUT_MS);
    let height = pane.scrollHeight;
    let lower = 0;
    let upper = clampPosition(pane, height);
    const indexedTop = positions.get(id)?.top;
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
        earlier = targetOrder < index.ranks.get(reference.id);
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
    const scanned = createTranscriptIndex();
    const deadline = performance.now() + SCAN_TIMEOUT_MS;
    const active = () => sameChat(task) && !task.cancelled && performance.now() < deadline;
    try {
      // Older pages can be prepended asynchronously and shift the scroll position.
      let pageDeadline = performance.now() + PAGE_TIMEOUT_MS;
      let pageHeight = pane.scrollHeight;
      while (active()) {
        await move(task, 0);
        if (!active()) return false;
        const mounted = await waitForWindow(task, undefined, active, pageDeadline);
        if (mounted && edgeKey(pane, true) && !hasOlderMessages(task.transcript)) break;
        if (pane.scrollHeight !== pageHeight) {
          pageHeight = pane.scrollHeight;
          pageDeadline = performance.now() + PAGE_TIMEOUT_MS;
        }
        if (performance.now() >= pageDeadline) return false;
        await wait(SETTLE_MS);
      }

      let previousBottom = "";
      for (let step = 0; step < MAX_STEPS && active(); step++) {
        if (!await waitForWindow(task, undefined, active, deadline)) break;
        visible = readExchanges(task.transcript);
        const frame = recordWindow();
        mergeTurns(scanned, visible);
        const bottom = edgeKey(pane, false);
        if ((frame?.atStart && frame.atEnd) || (bottom && bottom === previousBottom)) {
          scanned.scanRevision = ++scanRevision;
          index = scanned;
          indexChanged = true;
          complete = true;
          return true;
        }
        previousBottom = bottom;
        if (!await advance(task, active, deadline)) break;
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
    dispose() {
      disposed = true;
      if (idle !== undefined) cancelIdleCallback(idle);
      idle = undefined;
      observer.disconnect();
      window.navigation?.removeEventListener("currententrychange", schedule);
      if (operation) operation.cancelled = true;
      listeners.clear();
    },
  };
}
