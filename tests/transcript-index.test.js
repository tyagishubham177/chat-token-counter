import assert from "node:assert/strict";
import test from "node:test";
import { createTranscriptIndex, mergeTurns } from "../transcript-index.js";

const turns = (...ids) => ids.map((id) => ({ id, promptText: id, replyText: "" }));

function assertOrder(index, expected) {
  assert.deepEqual(index.order, expected);
  assert.deepEqual(expected.map((id) => index.ranks.get(id)), expected.map((_, rank) => rank));
}

test("uses disjoint window placement to insert earlier and middle turns", () => {
  const index = createTranscriptIndex();
  mergeTurns(index, turns("e", "f"));
  mergeTurns(index, turns("a", "b"), () => 0);

  assert.equal(mergeTurns(index, turns("c", "d"), (previous, incoming) => {
    assert.deepEqual(previous.order, ["a", "b", "e", "f"]);
    assert.deepEqual(incoming.map(({ id }) => id), ["c", "d"]);
    return previous.ranks.get("e");
  }), true);
  assertOrder(index, ["a", "b", "c", "d", "e", "f"]);
});

test("uses shared DOM turns when a window omits known intermediate turns", () => {
  const index = createTranscriptIndex();
  mergeTurns(index, turns("a", "c", "e", "g"));
  const disjoint = () => assert.fail("a shared window does not need a position hint");

  assert.equal(mergeTurns(index, turns("start", "a", "b", "e", "f", "g", "end"), disjoint), true);
  assertOrder(index, ["start", "a", "b", "c", "e", "f", "g", "end"]);
});

test("repairs shared IDs that a mounted window shows in reversed order", () => {
  const index = createTranscriptIndex();
  mergeTurns(index, turns("start", "c", "unrelated", "a", "end"));

  assert.equal(mergeTurns(index, turns("a", "b", "c")), true);
  assertOrder(index, ["start", "a", "b", "unrelated", "c", "end"]);
});

test("keeps the first ID occurrence and a nonempty reply across partial windows", () => {
  const index = createTranscriptIndex();
  const prompt = { id: "a", promptText: "Prompt", replyText: "" };
  const answered = { ...prompt, replyText: "Reply" };
  assert.equal(mergeTurns(index, [prompt, answered, ...turns("b"), answered]), true);
  assertOrder(index, ["a", "b"]);
  assert.deepEqual(index.records.get("a"), answered);

  assert.equal(mergeTurns(index, [prompt, prompt]), false);
  assert.equal(mergeTurns(index, []), false);
  assert.deepEqual(index.records.get("a"), answered);
  const updated = { ...answered, replyText: "Expanded reply" };
  assert.equal(mergeTurns(index, [updated]), true);
  assert.deepEqual(index.records.get("a"), updated);
});
