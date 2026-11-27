import { init, Tiktoken } from "@dqbd/tiktoken/lite/init";
import wasm from "@dqbd/tiktoken/lite/tiktoken_bg.wasm";
import o200k from "@dqbd/tiktoken/encoders/o200k_base.json";

let encoderReady;

function getEncoder() {
  encoderReady ??= init((imports) => WebAssembly.instantiate(wasm, imports))
    .then(() => new Tiktoken(o200k.bpe_ranks, o200k.special_tokens, o200k.pat_str))
    .catch((error) => {
      encoderReady = undefined;
      throw error;
    });
  return encoderReady;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "cwb-count-tokens") return;

  const { texts } = message;
  if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) {
    sendResponse({ error: "Invalid token count request." });
    return;
  }
  if (!texts.some(Boolean)) {
    sendResponse({ counts: texts.map(() => 0) });
    return;
  }

  getEncoder().then((encoder) => {
    // Treat reserved token markers in prompts and replies as ordinary text.
    return { counts: texts.map((text) => text ? encoder.encode(text, [], []).length : 0) };
  }).then(sendResponse, () => sendResponse({ error: "Token count unavailable." }));
  return true;
});
