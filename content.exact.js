import { version } from "./manifest.json";

const composerSelectors = [
  ':is(textarea, [contenteditable="true"]):is(#prompt-textarea, [data-testid="prompt-textarea"], [data-testid="prompt-text-input"])',
  ':is(textarea, [contenteditable="true"]):is([aria-label="Ask ChatGPT"], [aria-label="Message ChatGPT"])',
  ':is([data-testid="composer"], [data-testid="composer-root"], form:has(button[data-testid="send-button"])) :is(textarea, [contenteditable="true"])',
];
const excludedComposer = '[hidden], [inert], [aria-hidden="true"], [data-message-author-role], [data-rail-chat-transcript]';
const modes = ["compact", "expanded", "collapsed"];
const countFormat = new Intl.NumberFormat();
const bottleCapacity = 256_000;
const bottleShape = "M15 5h14v12l7 9v49a8 8 0 0 1-8 8H16a8 8 0 0 1-8-8V26l7-9V5Z";
const emptyHistory = { turns: [], complete: false, scanning: false };

function findComposer() {
  for (const selector of composerSelectors) {
    const input = [...document.querySelectorAll(selector)].find((node) =>
      node.getClientRects().length && !node.closest(excludedComposer));
    if (input) return input;
  }
  return null;
}

async function countTokens(texts) {
  const response = await chrome.runtime.sendMessage({ type: "cwb-count-tokens", texts });
  if (!Array.isArray(response?.counts) || response.counts.length !== texts.length) {
    throw new Error("The token counter worker did not return the expected counts.");
  }
  return response.counts;
}

export function startTokenCounter(signal, history) {
  const widget = document.createElement("button");
  widget.type = "button";
  widget.id = "tc_widget";
  widget.className = "tc-compact tc-show";
  widget.setAttribute("aria-expanded", "false");
  widget.innerHTML = `
    <span id="tc_inner">
      <span id="tc_bottle" aria-hidden="true">
        <svg viewBox="0 0 44 88" fill="none">
          <defs><clipPath id="tc_clip"><path d="${bottleShape}"/></clipPath></defs>
          <g clip-path="url(#tc_clip)">
            <rect id="tc_liquid" x="8" y="5" width="28" height="78" fill="var(--liq)"/>
          </g>
          <path d="${bottleShape}" stroke="currentColor" stroke-width="2" opacity=".55"/>
          <path d="M15 13h14M15 30v37" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".28"/>
        </svg>
      </span>
      <span id="tc_value">0</span>
      <span id="tc_scope"></span>
      <span id="tc_ver">v${version}</span>
    </span>`;
  document.documentElement.append(widget);

  const valueElement = widget.querySelector("#tc_value");
  const scopeElement = widget.querySelector("#tc_scope");
  let cache = new Map();
  let composer;
  let composerDirty = true;
  let draftDirty = true;
  let pendingDraft = "";
  let draftText = "";
  let draftCount = 0;
  let conversationCount = 0;
  let loadedCount = 0;
  let countedTurns;
  let savedChat;
  let coverage = "estimating";
  let mode = 0;
  let idle;
  let updating = false;
  let queued = false;
  let failed = false;

  function savedChatForRoute(route) {
    if (route !== location.pathname) return undefined;
    const id = route.match(/\/c\/([\w-]+)\/?$/)?.[1];
    const key = id && `cwbTokenEstimate:${id}`;
    if (key === savedChat?.key) return savedChat;
    savedChat = key ? { key, estimate: undefined, scanRevision: 0 } : undefined;
    if (!savedChat) return undefined;
    const chat = savedChat;
    chrome.storage.local.get(key).then((result) => {
      if (signal.aborted || chat !== savedChat || location.pathname !== route) return;
      chat.estimate ??= result[key];
      scheduleUpdate();
    }).catch(() => console.warn("Chat Workbench could not read the last indexed token estimate."));
    return chat;
  }

  function applyConversationEstimate({ turns, route, complete, scanRevision, scanning }) {
    const chat = savedChatForRoute(route);
    const tailId = turns.at(-1)?.id;
    const tailCount = cache.get(tailId)?.count;
    conversationCount = loadedCount;
    coverage = scanning ? "scanning" : complete ? "complete" : turns.length ? "partial" : "draft";
    if (!chat || !tailId || tailId.startsWith("node:") || scanning) return;
    if (complete && scanRevision && chat.scanRevision !== scanRevision) {
      // Store counts and the last turn's ID. The message text stays in memory.
      chat.estimate = { total: loadedCount, tailId, tailCount };
      chat.scanRevision = scanRevision;
      chrome.storage.local.set({ [chat.key]: chat.estimate }).catch(() => {
        console.warn("Chat Workbench could not save the indexed token estimate.");
      });
    } else if (!complete && chat.estimate?.tailId === tailId && chat.estimate.tailCount === tailCount &&
        Number.isSafeInteger(chat.estimate.total) && chat.estimate.total >= loadedCount) {
      conversationCount = chat.estimate.total;
      coverage = "saved";
    }
  }

  function render() {
    const total = conversationCount + draftCount;
    const exactDisplay = countFormat.format(total);
    const compactDisplay = total >= 10000 ? `${(total / 1000).toFixed(1)}k` : exactDisplay;
    const scope = {
      complete: "Indexed chat + draft",
      saved: "Last indexed chat + draft",
      partial: "Partial chat + draft",
      scanning: "Indexing chat",
      estimating: "Estimating text tokens",
      draft: "Draft only",
    }[coverage];
    const pending = coverage === "scanning" || coverage === "estimating";
    const description = failed ? "Token estimate unavailable" : pending ? scope
      : `${exactDisplay} estimated text tokens · ${scope}`;
    const display = failed ? "—" : pending ? "…" : mode === 0 ? compactDisplay : exactDisplay;
    if (valueElement.textContent !== display) valueElement.textContent = display;
    const fill = String(failed || pending ? 0 : Math.min(1, total / bottleCapacity));
    if (widget.style.getPropertyValue("--tc-fill") !== fill) widget.style.setProperty("--tc-fill", fill);
    if (scopeElement.textContent !== (failed ? "Estimate unavailable" : scope)) {
      scopeElement.textContent = failed ? "Estimate unavailable" : scope;
    }
    const nextCoverage = failed ? "unavailable" : coverage;
    if (widget.dataset.coverage !== nextCoverage) widget.dataset.coverage = nextCoverage;
    const state = !failed && (total || coverage !== "draft") ? "counting" : "ready";
    if (widget.dataset.state !== state) widget.dataset.state = state;
    if (widget.title !== description) {
      widget.title = description;
      widget.setAttribute("aria-label", `Token counter. ${description}`);
    }
  }

  function readDraft() {
    if (composerDirty || !composer?.isConnected) {
      const next = findComposer();
      composerDirty = false;
      if (next !== composer) {
        composerObserver.disconnect();
        composer = next;
        if (composer) composerObserver.observe(composer, { subtree: true, childList: true, characterData: true });
        draftDirty = true;
      }
    }
    if (composer?.value !== undefined) return composer.value;
    if (draftDirty) {
      pendingDraft = composer?.textContent ? composer.innerText : "";
      draftDirty = false;
    }
    return pendingDraft;
  }

  async function update() {
    const snapshot = history?.getSnapshot() || emptyHistory;
    if (snapshot.scanning) {
      applyConversationEstimate(snapshot);
      failed = false;
      render();
      return;
    }
    const draft = readDraft();
    const texts = [];
    const nextCache = snapshot.turns === countedTurns ? cache : new Map();
    if (nextCache !== cache) {
      for (const { id, promptText, replyText } of snapshot.turns) {
        if (nextCache.has(id)) continue;
        const saved = cache.get(id);
        if (saved && saved.promptText === promptText && saved.replyText === replyText) {
          nextCache.set(id, saved);
        } else {
          nextCache.set(id, { promptText, replyText, offset: texts.length });
          texts.push(promptText, replyText);
        }
      }
    }
    const draftOffset = draft && draft !== draftText ? texts.push(draft) - 1 : -1;
    const counts = texts.length ? await countTokens(texts) : [];
    const latest = history?.getSnapshot() || emptyHistory;
    if (signal.aborted || snapshot.route !== latest.route || (snapshot.route && snapshot.route !== location.pathname)) return;

    if (nextCache !== cache) {
      let total = 0;
      for (const [id, entry] of nextCache) {
        const { promptText, replyText, count, offset } = entry;
        const tokens = count ?? counts[offset] + counts[offset + 1];
        if (count === undefined) nextCache.set(id, { promptText, replyText, count: tokens });
        total += tokens;
      }
      cache = nextCache;
      countedTurns = snapshot.turns;
      loadedCount = total;
    }
    if (draft !== draftText) {
      draftCount = draftOffset === -1 ? 0 : counts[draftOffset];
      draftText = draft;
    }
    applyConversationEstimate(latest.scanning ? latest : snapshot);
    failed = false;
    render();
  }

  function scheduleUpdate() {
    if (signal.aborted) return;
    queued = true;
    if (updating || idle !== undefined) return;
    idle = requestIdleCallback(() => {
      idle = undefined;
      queued = false;
      updating = true;
      update().catch(() => {
        if (signal.aborted) return;
        if (!failed) console.warn("Chat Workbench could not estimate the token count.");
        failed = true;
        render();
      }).finally(() => {
        updating = false;
        if (queued) scheduleUpdate();
      });
    }, { timeout: 300 });
  }

  function scheduleDraft() {
    draftDirty = true;
    scheduleUpdate();
  }
  const composerObserver = new MutationObserver(scheduleDraft);
  function onComposerEvent({ target }) {
    if (composer?.contains(target)) scheduleDraft();
    else if (target instanceof Element && composerSelectors.some((selector) => target.closest(selector))) {
      composerDirty = true;
      scheduleDraft();
    }
  }
  document.addEventListener("input", onComposerEvent, { passive: true, signal });
  document.addEventListener("focusin", onComposerEvent, { passive: true, signal });
  window.navigation?.addEventListener("currententrychange", () => {
    composerDirty = true;
    scheduleDraft();
  }, { signal });
  const unsubscribe = history?.subscribe(scheduleUpdate);

  widget.addEventListener("click", () => {
    widget.classList.remove(`tc-${modes[mode]}`);
    mode = (mode + 1) % modes.length;
    widget.classList.add(`tc-${modes[mode]}`);
    widget.setAttribute("aria-expanded", String(mode === 1));
    render();
  });

  signal.addEventListener("abort", () => {
    composerObserver.disconnect();
    unsubscribe?.();
    if (idle !== undefined) cancelIdleCallback(idle);
    widget.remove();
  }, { once: true });
  render();
  scheduleUpdate();
}
