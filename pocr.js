/* Rekod Pemeriksaan Premis — pembaca teks papan tanda (PP-OCRv4, ONNX).
   Tiada OpenCV: kotak teks dicari dengan komponen bersambung + PCA.
   Guna: const o = await POCR.create(ort, { det, rec, keys }); const lines = await o.read({data,width,height}); */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.POCR = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  async function create(ort, { det, rec, keys, opts = {} }) {
    const so = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
    const detS = await ort.InferenceSession.create(det, so);
    const recS = await ort.InferenceSession.create(rec, so);
    const dict = [""].concat(keys.split(/\r?\n/).filter((k, i, a) => !(i === a.length - 1 && k === "")), [" "]);
    const cfg = Object.assign({ maxSide: 1920, thresh: 0.2, minConf: 0.5, unclip: 1.6 }, opts);
    return {
      async read(img, o = {}) {
        const c = Object.assign({}, cfg, o);
        const boxes = await detect(ort, detS, img, c);
        const out = [];
        for (const b of boxes) {
          const line = crop(img, b, 48);
          if (!line) continue;
          const r = await recog(ort, recS, line, dict);
          if (r.text.trim() && r.conf >= c.minConf) out.push({ text: r.text, conf: r.conf, h: b.h, cx: b.cx, cy: b.cy, w: b.w });
        }
        out.sort((a, b) => (Math.abs(a.cy - b.cy) < Math.min(a.h, b.h) / 2 ? a.cx - b.cx : a.cy - b.cy));
        return out;
      },
    };
  }

  // ---------- Pengesanan ----------
  async function detect(ort, sess, img, c) {
    const { width: W0, height: H0, data } = img;
    const r = Math.min(1, c.maxSide / Math.max(W0, H0));
    const W = Math.max(32, Math.ceil((W0 * r) / 32) * 32), H = Math.max(32, Math.ceil((H0 * r) / 32) * 32);
    const sx = W0 / W, sy = H0 / H, n = W * H;
    const t = new Float32Array(3 * n);
    for (let y = 0; y < H; y++) {
      const yy = Math.min(H0 - 1, Math.floor(y * sy));
      for (let x = 0; x < W; x++) {
        const xx = Math.min(W0 - 1, Math.floor(x * sx)), p = (yy * W0 + xx) * 4, i = y * W + x;
        t[i] = data[p + 2] / 255; t[n + i] = data[p + 1] / 255; t[2 * n + i] = data[p] / 255; // BGR
      }
    }
    const res = await sess.run({ [sess.inputNames[0]]: new ort.Tensor("float32", t, [1, 3, H, W]) });
    const prob = res[sess.outputNames[0]].data;
    // Komponen bersambung (8-arah) atas peta kebarangkalian
    const lab = new Int32Array(n), boxes = [], stack = [];
    let id = 0;
    for (let s = 0; s < n; s++) {
      if (lab[s] || prob[s] <= c.thresh) continue;
      id++; lab[s] = id; stack.push(s);
      let cnt = 0, mx = 0, my = 0, sxx = 0, syy = 0, sxy = 0, ps = 0;
      const pts = [];
      while (stack.length) {
        const q = stack.pop(), qx = q % W, qy = (q / W) | 0;
        cnt++; mx += qx; my += qy; sxx += qx * qx; syy += qy * qy; sxy += qx * qy; ps += prob[q]; pts.push(q);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = qx + dx, ny = qy + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const m = ny * W + nx;
          if (!lab[m] && prob[m] > c.thresh) { lab[m] = id; stack.push(m); }
        }
      }
      if (cnt < 12 || ps / cnt < (c.boxScore || 0.5)) continue;
      mx /= cnt; my /= cnt;
      const cxx = sxx / cnt - mx * mx, cyy = syy / cnt - my * my, cxy = sxy / cnt - mx * my;
      const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy), ux = Math.cos(ang), uy = Math.sin(ang);
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const q of pts) {
        const dx = (q % W) - mx, dy = ((q / W) | 0) - my, a = dx * ux + dy * uy, b = -dx * uy + dy * ux;
        if (a < a0) a0 = a; if (a > a1) a1 = a; if (b < b0) b0 = b; if (b > b1) b1 = b;
      }
      let w = a1 - a0 + 1, h = b1 - b0 + 1;
      if (Math.min(w, h) < 3) continue;
      const d = (w * h * c.unclip) / (2 * (w + h));
      w += 2 * d; h += 2 * d;
      const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2;
      const cx = mx + ca * ux - cb * uy, cy = my + ca * uy + cb * ux;
      // ke koordinat imej asal
      let bw = w * Math.hypot(ux * sx, uy * sy), bh = h * Math.hypot(uy * sx, ux * sy);
      let bux = ux * sx, buy = uy * sy; const L = Math.hypot(bux, buy); bux /= L; buy /= L;
      if (bh > bw * 1.5) continue; // teks menegak — abaikan
      boxes.push({ cx: cx * sx, cy: cy * sy, w: bw, h: bh, ux: bux, uy: buy });
    }
    return boxes;
  }

  // Potong kotak berputar ke ketinggian tetap (bilinear)
  function crop(img, b, H) {
    const { width: W0, height: H0, data } = img;
    const Wd = Math.max(8, Math.min(3200, Math.round((b.w * H) / b.h)));
    const out = new Float32Array(3 * H * Wd), n = H * Wd;
    const kx = b.w / Wd, ky = b.h / H;
    for (let y = 0; y < H; y++) for (let x = 0; x < Wd; x++) {
      const a = (x + 0.5) * kx - b.w / 2, c = (y + 0.5) * ky - b.h / 2;
      let fx = b.cx + a * b.ux - c * b.uy, fy = b.cy + a * b.uy + c * b.ux;
      fx = Math.max(0, Math.min(W0 - 1.001, fx - 0.5)); fy = Math.max(0, Math.min(H0 - 1.001, fy - 0.5));
      const x0 = fx | 0, y0 = fy | 0, tx = fx - x0, ty = fy - y0, i = y * Wd + x;
      for (let ch = 0; ch < 3; ch++) {
        const p = (y0 * W0 + x0) * 4 + (2 - ch); // BGR
        const v = data[p] * (1 - tx) * (1 - ty) + data[p + 4] * tx * (1 - ty) + data[p + W0 * 4] * (1 - tx) * ty + data[p + W0 * 4 + 4] * tx * ty;
        out[ch * n + i] = v / 255;
      }
    }
    return { t: out, w: Wd, h: H };
  }

  async function recog(ort, sess, line, dict) {
    const res = await sess.run({ [sess.inputNames[0]]: new ort.Tensor("float32", line.t, [1, 3, line.h, line.w]) });
    const o = res[sess.outputNames[0]], T = o.dims[1], C = o.dims[2], d = o.data;
    let text = "", prev = -1, sum = 0, k = 0;
    for (let t = 0; t < T; t++) {
      let bi = 0, bv = -Infinity;
      for (let j = 0, off = t * C; j < C; j++) if (d[off + j] > bv) { bv = d[off + j]; bi = j; }
      if (bi !== 0 && bi !== prev) { text += dict[bi] || ""; sum += bv; k++; }
      prev = bi;
    }
    return { text, conf: k ? sum / k : 0 };
  }

  return { create };
});
