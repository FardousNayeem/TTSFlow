#!/usr/bin/env node
/* =========================================================================
   Vendors the Piper neural TTS runtime into piper/vendor/.

   Manifest V3 forbids remote code, and @mintplex-labs/piper-tts-web loads
   both onnxruntime-web and the espeak-ng phonemizer from CDNs at runtime.
   Left alone that fails twice over: the extension CSP blocks it, and AMO
   rejects it. So everything executable is bundled ahead of time and the
   library is pointed at local extension URLs.

     npm install && npm run vendor
   ========================================================================= */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = path.join(root, 'piper', 'vendor');
const nodeModules = path.join(root, 'node_modules');

const PHONEMIZER_BASE =
  'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize';

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

fs.mkdirSync(vendorDir, { recursive: true });

/* ---------------------------------------------------------------------
   1. espeak-ng phonemizer (JS glue, wasm, and its voice data)
   --------------------------------------------------------------------- */

for (const ext of ['js', 'wasm', 'data']) {
  const dest = path.join(vendorDir, `piper_phonemize.${ext}`);
  if (fs.existsSync(dest)) {
    console.log(`kept     piper_phonemize.${ext.padEnd(5)} ${mb(fs.statSync(dest).size)}`);
    continue;
  }
  process.stdout.write(`fetch    piper_phonemize.${ext} ... `);
  const res = await fetch(`${PHONEMIZER_BASE}.${ext}`);
  if (!res.ok) throw new Error(`${res.status} fetching piper_phonemize.${ext}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  console.log(mb(fs.statSync(dest).size));
}

/* ---------------------------------------------------------------------
   2. ONNX Runtime wasm binary

   Only the single-threaded SIMD build is shipped. Threaded ORT needs
   SharedArrayBuffer, which needs cross-origin isolation, which extension
   pages do not have — so the threaded binaries would only ever fail.
   --------------------------------------------------------------------- */

const ortWasm = path.join(nodeModules, 'onnxruntime-web', 'dist', 'ort-wasm-simd.wasm');
if (!fs.existsSync(ortWasm)) {
  throw new Error('onnxruntime-web not installed — run `npm install` first.');
}
fs.copyFileSync(ortWasm, path.join(vendorDir, 'ort-wasm-simd.wasm'));
console.log(`copied   ort-wasm-simd.wasm  ${mb(fs.statSync(ortWasm).size)}`);

/* ---------------------------------------------------------------------
   3. Bundle the worker

   Two patches are applied to the library on the way through:

   a) It sets ort.env.wasm.numThreads = navigator.hardwareConcurrency.
      Without cross-origin isolation that pulls in the threaded runtime and
      fails, so it is pinned to 1.

   b) Its dynamic import of "onnxruntime-web/wasm" is a bare specifier that
      no browser can resolve; esbuild rewrites it to the real package.

   c) It always runs speaker 0, so multi-speaker models (libritts_r has 904
      speakers, vctk 109) only ever offered one voice. The speaker now comes
      from a global the worker sets before each synthesis; synthesis is
      serialised there, so one job's speaker cannot leak into another's.

   d) The phonemizer numbers phonemes with its own built-in table, not the
      voice's. Older and smaller voices know fewer symbols (130 rather than
      the table's 156), so some text produced an id the model does not
      have and ORT failed with "indices element out of data bounds". Ids
      outside the voice's own range are dropped before inference: one rare
      phoneme goes missing instead of the whole sentence.

   e) The library only loads voices from its own catalogue. A hook lets the
      worker hand it a custom voice's model and config from TTSFlow's own
      storage instead (see "Custom voices" in piper/worker.src.js).

   f) download() does not await the write of each file to OPFS, so it
      reports a voice as downloaded while 60 MB is still being written.
      Reading with it straight away (the first voice after install
      switches over the moment its download resolves) opened an empty or
      partial file and model loading failed, until the write caught up.

   g) A voice file left empty by an interrupted write was read back as a
      cached model and failed to load forever. An empty file now counts
      as missing, so it is fetched again.
   --------------------------------------------------------------------- */

const applied = {
  threads: 0, onnxBase: 0, wasmBase: 0, speaker: 0, phonemeLet: 0, phonemeRange: 0,
  customConfig: 0, customModel: 0, awaitWrite: 0, emptyFile: 0
};

const localizeLibrary = {
  name: 'localize-piper-library',
  setup(build) {
    build.onLoad({ filter: /piper-tts-web[\\/]dist[\\/].*\.js$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, 'utf8');
      let out = source;

      // (a) Pin ORT to one thread — see above.
      const threaded = out;
      out = out.replaceAll('navigator.hardwareConcurrency', '1');
      if (out !== threaded) applied.threads++;

      // (b) Repoint the library's default CDN constants at the vendored
      // copies. These are only fallbacks (every session is handed explicit
      // wasmPaths), but rewriting them means no CDN URL survives in the
      // bundle at all — nothing can quietly fetch remote code, and an AMO
      // reviewer sees none. Root-relative paths resolve against the
      // extension's own origin.
      const onnx = out;
      out = out.replaceAll(
        'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.18.0/',
        '/piper/vendor/'
      );
      if (out !== onnx) applied.onnxBase++;

      const wasm = out;
      out = out.replaceAll(
        'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize',
        '/piper/vendor/piper_phonemize'
      );
      if (out !== wasm) applied.wasmBase++;

      // (c) Let the worker choose the speaker — see above.
      const speaker = out;
      out = out.replaceAll(
        'const speakerId = 0;',
        'const speakerId = globalThis.__ttsflowSpeakerId || 0;'
      );
      if (out !== speaker) applied.speaker++;

      // (d) Keep phoneme ids inside the voice's symbol table — see above.
      const phonemeLet = out;
      out = out.replaceAll(
        'const phonemeIds = await new Promise(',
        'let phonemeIds = await new Promise('
      );
      if (out !== phonemeLet) applied.phonemeLet++;

      const phonemeRange = out;
      out = out.replaceAll(
        'const noiseScale = __privateGet(this, _modelConfig).inference.noise_scale;',
        [
          '{',
          '    const config = __privateGet(this, _modelConfig);',
          '    const known = Object.values(config.phoneme_id_map || {}).flat();',
          '    const limit = config.num_symbols || (known.length ? Math.max(...known) + 1 : Infinity);',
          '    phonemeIds = phonemeIds.filter((id) => id >= 0 && id < limit);',
          '  }',
          '  const noiseScale = __privateGet(this, _modelConfig).inference.noise_scale;'
        ].join('\n')
      );
      if (out !== phonemeRange) applied.phonemeRange++;

      // (e) Custom voices come from the worker's hook — see above.
      const customConfig = out;
      out = out.replaceAll(
        'const modelConfigBlob = await getBlob(`${HF_BASE}/${path}.json`);',
        'const custom = globalThis.__ttsflowCustomVoice ? await globalThis.__ttsflowCustomVoice(this.voiceId) : null;\n' +
          '    const modelConfigBlob = custom ? custom.config : await getBlob(`${HF_BASE}/${path}.json`);'
      );
      if (out !== customConfig) applied.customConfig++;

      const customModel = out;
      out = out.replaceAll(
        'const modelBlob = await getBlob(',
        'const modelBlob = custom ? custom.model : await getBlob('
      );
      if (out !== customModel) applied.customModel++;

      // (f) Finish writing before reporting the download done.
      const awaitWrite = out;
      out = out.replaceAll(
        'writeBlob(url, await fetchBlob(url, url.endsWith(".onnx") ? callback : void 0));',
        'await writeBlob(url, await fetchBlob(url, url.endsWith(".onnx") ? callback : void 0));'
      );
      if (out !== awaitWrite) applied.awaitWrite++;

      // (g) An empty cached file is no file.
      const emptyFile = out;
      out = out.replaceAll(
        'const file = await dir.getFileHandle(path);\n    return await file.getFile();',
        'const file = await dir.getFileHandle(path);\n    const found = await file.getFile();\n    return found.size ? found : void 0;'
      );
      if (out !== emptyFile) applied.emptyFile++;

      return { contents: out, loader: 'js' };
    });
  }
};

// The Emscripten glue carries require("fs"/"path"/"crypto") calls inside
// ENVIRONMENT_IS_NODE branches. Those branches never run in a worker, but
// esbuild still has to resolve them, so they are stubbed to empty modules.
const stubNodeBuiltins = {
  name: 'stub-node-builtins',
  setup(build) {
    build.onResolve({ filter: /^(fs|path|crypto)$/ }, (args) => ({
      path: args.path,
      namespace: 'node-stub'
    }));
    build.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({
      contents: 'export default {};',
      loader: 'js'
    }));
  }
};

const result = await esbuild.build({
  entryPoints: [path.join(root, 'piper', 'worker.src.js')],
  outfile: path.join(root, 'piper', 'worker.js'),
  bundle: true,
  format: 'esm',
  target: 'firefox115',
  platform: 'browser',
  legalComments: 'inline',
  plugins: [localizeLibrary, stubNodeBuiltins],
  metafile: true
});

const bytes = Object.values(result.metafile.outputs)[0].bytes;
console.log(`bundled  piper/worker.js     ${mb(bytes)}`);

for (const [name, count] of Object.entries(applied)) {
  if (count === 0) {
    throw new Error(
      `patch "${name}" matched nothing — the library changed shape; ` +
        'review build/vendor.mjs against the installed version before shipping.'
    );
  }
}

// Fail the build rather than ship something that reaches for remote code.
// Every host left in the bundle must be justified here:
const ALLOWED_HOSTS = {
  // Voice model weights. Data, not code — fetched into OPFS on request.
  'huggingface.co': 'model downloads',
  // A documentation link inside an onnxruntime console.warn string.
  'web.dev': 'diagnostic message only'
};

const bundle = fs.readFileSync(path.join(root, 'piper', 'worker.js'), 'utf8');
const hosts = new Set(
  [...bundle.matchAll(/https:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase())
);
const unexpected = [...hosts].filter((h) => !(h in ALLOWED_HOSTS));
if (unexpected.length) {
  throw new Error(
    `unexpected hosts in bundle: ${unexpected.join(', ')} — ` +
      'if one of these can load code, vendor it instead of shipping the reference.'
  );
}
console.log(
  `checked  hosts in bundle: ${[...hosts].map((h) => `${h} (${ALLOWED_HOSTS[h]})`).join(', ')}`
);

const total = fs
  .readdirSync(vendorDir)
  .reduce((sum, f) => sum + fs.statSync(path.join(vendorDir, f)).size, bytes);
console.log(`\nvendored total: ${mb(total)}`);
