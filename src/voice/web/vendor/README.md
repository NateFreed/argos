# Vendored speech detector

Served by the hub at `/review/vendor/` (long cache: each version has its own folder) and loaded
by `voice-bridge.js` the first time the box answers. Nothing here is fetched from the internet
at run time. To change a version, add a new folder and update `VENDOR` in voice-bridge.js.

| File | From | sha256 |
|---|---|---|
| `ort-1.22.0/ort.wasm.min.js` | npm `onnxruntime-web@1.22.0`, `dist/` | `65e09376df69107e881b5c34d2d37aed333a366b6d941073ec518168e269b87d` |
| `ort-1.22.0/ort-wasm-simd-threaded.mjs` | same | `30dd851d9c00622940500f71ddd2ff8820c5cb65270816080175b958705385a8` |
| `ort-1.22.0/ort-wasm-simd-threaded.wasm` | same | `71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4` |
| `silero-vad-v6/silero_vad_v6.onnx` | npm `@ricky0123/vad-web@0.0.31`, `dist/` (Silero VAD v6) | `1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3` |

The bridge runs the model itself (`Silero` in voice-bridge.js, the same 512-sample frames with
64 samples of context as silero-vad's own wrapper), so vad-web's JavaScript isn't needed.

Licenses: ONNX Runtime is MIT (Copyright (c) Microsoft Corporation). Silero VAD is MIT
(Copyright (c) 2020-present Silero Team). @ricky0123/vad-web, which packages the model, is ISC.
