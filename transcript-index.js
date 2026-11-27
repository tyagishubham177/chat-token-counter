export function createTranscriptIndex() {
  return { order: [], records: new Map(), ranks: new Map(), scanRevision: 0 };
}

function insertByOverlap(index, order, mountedIds, firstSharedId) {
  const leading = [];
  const after = new Map();
  let previous;

  for (const id of mountedIds) {
    if (index.ranks.has(id)) {
      previous = id;
    } else if (previous === undefined) {
      leading.push(id);
    } else {
      if (!after.has(previous)) after.set(previous, []);
      after.get(previous).push(id);
    }
  }

  const result = [];
  for (const id of order) {
    if (id === firstSharedId) result.push(...leading);
    result.push(id);
    const following = after.get(id);
    if (following) result.push(...following);
  }
  return result;
}

export function mergeTurns(index, turns, locateDisjoint = ({ order }) => order.length) {
  const mounted = new Map();
  for (const turn of turns) {
    const first = mounted.get(turn.id);
    if (!first) {
      mounted.set(turn.id, turn);
    } else if ((!first.promptText && turn.promptText) || (!first.replyText && turn.replyText)) {
      mounted.set(turn.id, {
        ...first,
        promptText: first.promptText || turn.promptText,
        replyText: first.replyText || turn.replyText,
      });
    }
  }
  if (!mounted.size) return false;

  const shared = [];
  const slots = [];
  let inverted = false;
  for (const id of mounted.keys()) {
    const rank = index.ranks.get(id);
    if (rank === undefined) continue;
    if (slots.length && rank < slots.at(-1)) inverted = true;
    shared.push(id);
    slots.push(rank);
  }

  const hasNewTurns = shared.length < mounted.size;
  let changed = hasNewTurns || inverted;
  if (changed) {
    let order = index.order;
    if (!shared.length) {
      const position = locateDisjoint(index, [...mounted.values()]);
      const at = Number.isFinite(position) ? Math.min(order.length, Math.max(0, Math.trunc(position))) : order.length;
      order = order.slice(0, at).concat([...mounted.keys()], order.slice(at));
    } else {
      if (inverted) {
        // Keep the slots of unmounted turns while repairing the order shown by the DOM.
        order = [...order];
        slots.sort((a, b) => a - b);
        shared.forEach((id, position) => { order[slots[position]] = id; });
      }
      if (hasNewTurns) order = insertByOverlap(index, order, mounted.keys(), shared[0]);
    }
    index.order = order;
    order.forEach((id, rank) => index.ranks.set(id, rank));
  }

  for (const { id, promptText, replyText } of mounted.values()) {
    const prior = index.records.get(id);
    const reply = replyText || prior?.replyText || "";
    if (!prior || prior.promptText !== promptText || prior.replyText !== reply) {
      index.records.set(id, { id, promptText, replyText: reply });
      changed = true;
    }
  }
  return changed;
}
