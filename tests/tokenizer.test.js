import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { build } from "esbuild";

let receive;
let instantiations = 0;

before(async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.ok(manifest.background?.service_worker, "The installed extension needs a background tokenizer");
  const entryPoint = new URL(`../${basename(manifest.background.service_worker)}`, import.meta.url);
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(entryPoint)],
    bundle: true,
    format: "iife",
    loader: { ".wasm": "binary" },
    write: false,
  });
  const webAssembly = Object.create(WebAssembly);
  webAssembly.instantiate = (...args) => {
    instantiations++;
    return WebAssembly.instantiate(...args);
  };
  vm.runInNewContext(outputFiles[0].text, {
    chrome: {
      runtime: {
        onMessage: {
          addListener(listener) {
            receive = listener;
          },
        },
      },
    },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    WebAssembly: webAssembly,
    atob,
  });
});

function request(texts) {
  return new Promise((resolve, reject) => {
    let responded = false;
    const keepOpen = receive({ type: "cwb-count-tokens", texts }, {}, (response) => {
      responded = true;
      resolve(structuredClone(response));
    });
    if (!responded && keepOpen !== true) reject(new Error("Token count response channel closed"));
  });
}

test("starts the tokenizer only when requested and reuses it across overlapping counts", async () => {
  assert.equal(instantiations, 0);
  assert.deepEqual(await request([""]), { counts: [0] });
  assert.equal(instantiations, 0);

  const counts = await Promise.all([
    request(["Hello, world!", "你好"]),
    request(["", "<|endoftext|>"]),
  ]);
  assert.deepEqual(counts, [{ counts: [4, 1] }, { counts: [0, 7] }]);
  assert.equal(instantiations, 1);
});

test("rejects malformed token requests and ignores unrelated messages", async () => {
  assert.equal(typeof (await request(["example", 2])).error, "string");
  let responded = false;
  assert.equal(receive({ type: "other-extension-message" }, {}, () => { responded = true; }), undefined);
  assert.equal(responded, false);
});
