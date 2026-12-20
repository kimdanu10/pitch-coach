/* PitchCoach — realtime pitch shifter (AudioWorkletProcessor)
 *
 * Tempo-preserving pitch shift = WSOLA time-stretch by `ratio` followed by
 * a resampling read at `ratio` (classic two-stage pitch shifter).
 *
 *   x[n] ──► WSOLA stretcher (analysis hop Ha = Hs/ratio, synthesis hop Hs=G/2)
 *        ──► stretched stream S[m]  (time × ratio)
 *        ──► y[n] = S[(n − L) × ratio]  (linear interp)  → pitch × ratio, same length
 *
 * WSOLA finds the best phase-aligned input grain for every synthesis frame by
 * normalized cross-correlation, which avoids the comb-filter/phasiness of
 * naive granular overlap-add.  At ratio = 1 the output is an exact delayed copy.
 */

const MAX_SEMITONES = 6;
const MAX_RATIO = Math.pow(2, MAX_SEMITONES / 12); // 1.4142

function nextPow2(v) { let p = 1; while (p < v) p <<= 1; return p; }

class WsolaPitchShifter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const sr = sampleRate;

    this.G = nextPow2(0.042 * sr);          // grain / frame length (≈42 ms)
    this.Hs = this.G >> 1;                  // synthesis hop, 50% overlap with Hann
    this.delta = Math.round(0.006 * sr);    // WSOLA search radius (≈6 ms)
    this.corrDec = 2;                       // correlation decimation
    // latency (samples): time between an input sample entering and its shifted copy leaving
    this.L = this.delta + this.G + this.Hs;
    this.guard = Math.round(0.03 * sr);     // end-of-input zero padding margin

    this.window = new Float32Array(this.G);
    for (let m = 0; m < this.G; m++) this.window[m] = 0.5 * (1 - Math.cos((2 * Math.PI * m) / this.G));

    this.inSize = nextPow2(this.G * 4 + this.Hs * 3 + this.delta * 2 + 64);
    this.inMask = this.inSize - 1;
    this.sSize = nextPow2(this.Hs * 8 + 256);
    this.sMask = this.sSize - 1;

    this.nCh = opts.channels || 2;
    this.inRings = [];
    this.sRings = [];
    for (let c = 0; c < this.nCh; c++) {
      this.inRings.push(new Float32Array(this.inSize));
      this.sRings.push(new Float32Array(this.sSize));
    }

    // position counters (absolute sample indices)
    this.writeCount = 0;    // input samples received
    this.readPos = 0;       // resampler position in stretched-stream units (float)
    this.producedEnd = 0;   // complete stretched samples [0, producedEnd)
    this.nextK = 0;         // next WSOLA frame index
    this.nom = 0;           // nominal input start of next frame (float)
    this.prevA = 0;         // actual input start of previous frame
    this.outCount = 0;      // output samples emitted

    const initRatio = Number(opts.initialRatio);
    this.ratio = (isFinite(initRatio) && initRatio > 0.4 && initRatio < 2.5) ? initRatio : 1;
    this.targetRatio = this.ratio;

    this.port.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'ratio') {
        const v = Number(msg.value);
        if (isFinite(v) && v > 0.4 && v < 2.5) this.targetRatio = v;
      } else if (msg.type === 'snap') {
        const v = Number(msg.value);
        if (isFinite(v) && v > 0.4 && v < 2.5) { this.targetRatio = v; this.ratio = v; }
      } else if (msg.type === 'reset') {
        for (let c = 0; c < this.nCh; c++) { this.inRings[c].fill(0); this.sRings[c].fill(0); }
        this.writeCount = 0;
        this.readPos = -this.L * this.ratio;
        this.producedEnd = 0;
        this.nextK = 0;
        this.nom = 0;
        this.prevA = 0;
        this.outCount = 0;
      }
    };

    // the resampler starts reading at stretched-index (n − L) × ratio
    this.readPos = -this.L * this.ratio;
    this.port.postMessage({
      type: 'ready', grain: this.G, hop: this.Hs, latency: this.L, delta: this.delta,
      sampleRate: sr
    });
  }

  inAt(ch, pos) {
    if (pos < 0 || pos >= this.writeCount) return 0;
    return this.inRings[ch][pos & this.inMask];
  }

  /** Produce WSOLA frames until stretched stream covers `targetEnd` or input runs out. */
  ensureProduced(targetEnd) {
    const G = this.G, Hs = this.Hs, delta = this.delta, dec = this.corrDec, win = this.window;
    const inRing0 = this.inRings[0];
    while (this.producedEnd < targetEnd) {
      const nom = this.nom;
      const nomInt = Math.round(nom);
      // frame k reads input up to a_k + G − 1, with a_k ≤ nomInt + delta
      if (this.writeCount < nomInt + delta + G) break;
      let a;
      const k = this.nextK;
      if (k === 0) {
        a = 0;
      } else {
        const tpl = this.prevA + Hs;          // natural continuation of previous frame
        const Lcorr = Hs;
        let bestScore = -Infinity;
        let bestD = 0;
        const base0 = nomInt - delta;
        for (let d = -delta; d <= delta; d++) {
          const base = nomInt + d;
          if (base < 0) continue;
          let num = 0, den = 0;
          for (let i = 0; i < Lcorr; i += dec) {
            const cp = base + i;
            const c = (cp >= 0 && cp < this.writeCount) ? inRing0[cp & this.inMask] : 0;
            const tp = tpl + i;
            const t = (tp >= 0 && tp < this.writeCount) ? inRing0[tp & this.inMask] : 0;
            num += c * t;
            den += c * c;
          }
          const score = num / Math.sqrt(den + 1e-9);
          if (score > bestScore) { bestScore = score; bestD = d; }
        }
        a = Math.max(0, nomInt + bestD);
      }

      // overlap-add frame k at stretched index k*Hs
      const outBase = k * Hs;
      const sMask = this.sMask;
      for (let c = 0; c < this.nCh; c++) {
        const rIn = this.inRings[c];
        const rS = this.sRings[c];
        for (let m = 0; m < G; m++) {
          const p = a + m;
          const v = win[m] * ((p >= 0 && p < this.writeCount) ? rIn[p & this.inMask] : 0);
          const idx = (outBase + m) & sMask;
          if (m < Hs) rS[idx] += v; else rS[idx] = v;
        }
      }
      this.prevA = a;
      this.nom = nom + Hs / this.ratio;   // analysis hop Ha = Hs / ratio
      this.nextK = k + 1;
      this.producedEnd = outBase + Hs;    // second half completes with next frame
    }
  }

  process(inputs, outputs) {
    const outBlock = outputs[0];
    if (!outBlock || outBlock.length === 0) return true;
    const nCh = outBlock.length;
    const blockLen = outBlock[0].length;
    const inBlock = inputs[0];

    if (this.inRings.length < nCh) {
      while (this.inRings.length < nCh) {
        this.inRings.push(new Float32Array(this.inSize));
        this.sRings.push(new Float32Array(this.sSize));
      }
      this.nCh = nCh;
    }

    // 1) append incoming audio
    const inMask = this.inMask;
    for (let c = 0; c < nCh; c++) {
      const src = (inBlock && inBlock.length) ? inBlock[Math.min(c, inBlock.length - 1)] : null;
      const ring = this.inRings[c];
      if (src) {
        for (let i = 0; i < blockLen; i++) ring[(this.writeCount + i) & inMask] = src[i];
      } else {
        for (let i = 0; i < blockLen; i++) ring[(this.writeCount + i) & inMask] = 0;
      }
    }
    this.writeCount += blockLen;

    // 2) resample stretched stream: y[n] = S[(n − L) × ratio]
    const tr = this.targetRatio;
    const smooth = 0.0015;
    let ratio = this.ratio;
    let sp = this.readPos;
    const sMask = this.sMask;
    const sRings = this.sRings;

    for (let i = 0; i < blockLen; i++) {
      ratio += (tr - ratio) * smooth;
      sp += ratio;
      const n = this.outCount + i;
      if (n < this.L) {
        for (let c = 0; c < nCh; c++) outBlock[c][i] = 0;
        continue;
      }
      const need = Math.ceil(sp) + 2;
      if (this.producedEnd < need) this.ensureProduced(need);
      const i0 = Math.floor(sp);
      const frac = sp - i0;
      if (i0 < 0 || i0 + 1 >= this.producedEnd) {
        for (let c = 0; c < nCh; c++) outBlock[c][i] = 0;
      } else {
        const idx0 = i0 & sMask;
        const idx1 = (i0 + 1) & sMask;
        for (let c = 0; c < nCh; c++) {
          const rS = sRings[c];
          outBlock[c][i] = rS[idx0] * (1 - frac) + rS[idx1] * frac;
        }
      }
    }

    this.ratio = ratio;
    this.readPos = sp;
    this.outCount += blockLen;
    return true;
  }
}

registerProcessor('pitch-shifter', WsolaPitchShifter);
