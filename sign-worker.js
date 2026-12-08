// Pembaca papan tanda (PP-OCRv4) — berjalan di latar supaya skrin tidak tersekat.
importScripts("vendor/ort/ort.wasm.min.js", "pocr.js");
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL("vendor/ort/", self.location.href).href;
let eng = null;
async function engine() {
  if (eng) return eng;
  post({ type: "status", msg: "load" });
  const get = async (u, t) => { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return t ? r.text() : new Uint8Array(await r.arrayBuffer()); };
  const [det, rec, keys] = await Promise.all([get("vendor/paddle/det.onnx"), get("vendor/paddle/rec.onnx"), get("vendor/paddle/keys.txt", true)]);
  eng = await POCR.create(ort, { det, rec, keys, opts: { maxSide: 1600 } });
  return eng;
}
function post(m) { self.postMessage(m); }
self.onmessage = async e => {
  const { id, img } = e.data;
  try {
    const o = await engine();
    post({ type: "status", msg: "read" });
    const lines = await o.read(img);
    post({ type: "done", id, lines });
  } catch (err) { post({ type: "error", id, error: String(err && err.message || err) }); }
};
