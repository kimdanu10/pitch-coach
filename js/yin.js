/* PitchCoach — YIN fundamental-frequency estimator (self-contained, no deps) */
(function (root) {
  'use strict';

  /**
   * yinDetect(frame, sampleRate, opts)
   * frame: Float32Array of mono samples at `sampleRate` (length >= window + tauMax)
   * opts: { minFreq=65, maxFreq=1100, threshold=0.15, rmsMin=0, hardMinConfidence=0.65 }
   * returns { voiced, freq, midi, confidence (0..1), cmnd, rms } — never null.
   */
  function yinDetect(frame, sampleRate, opts) {
    opts = opts || {};
    const minFreq = opts.minFreq || 65;
    const maxFreq = opts.maxFreq || 1100;
    const threshold = opts.threshold != null ? opts.threshold : 0.15;
    const rmsMin = opts.rmsMin != null ? opts.rmsMin : 0;
    const n = frame.length;

    // RMS (fast silence gate)
    let sumSq = 0;
    for (let i = 0; i < n; i++) sumSq += frame[i] * frame[i];
    const rms = Math.sqrt(sumSq / n);

    const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
    const tauMax = Math.min(Math.floor(sampleRate / minFreq), Math.floor(n / 2) - 2);
    const W = n - tauMax;
    if (W < 32 || tauMax <= tauMin) {
      return { voiced: false, freq: 0, midi: 0, confidence: 0, rms, reason: 'short' };
    }
    if (rms < rmsMin || rms < 1e-6) {
      return { voiced: false, freq: 0, midi: 0, confidence: 0, rms, reason: 'silence' };
    }

    // 1) squared-difference function d(tau)
    const d = new Float32Array(tauMax + 1);
    for (let tau = 1; tau <= tauMax; tau++) {
      let sum = 0;
      const limit = W;
      for (let j = 0; j < limit; j++) {
        const delta = frame[j] - frame[j + tau];
        sum += delta * delta;
      }
      d[tau] = sum;
    }

    // 2) cumulative mean normalized difference (CMNDF)
    const cmnd = new Float32Array(tauMax + 1);
    cmnd[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      running += d[tau];
      cmnd[tau] = running > 1e-12 ? (d[tau] * tau) / running : 1;
    }

    // 3) absolute threshold — first dip below threshold, then walk to local min
    let tauEst = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 < tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
        tauEst = tau;
        break;
      }
    }
    if (tauEst < 0) {
      // No dip under threshold: use global minimum if it is reasonably periodic
      let best = tauMin;
      for (let tau = tauMin + 1; tau < tauMax; tau++) {
        if (cmnd[tau] < cmnd[best]) best = tau;
      }
      const hardMin = opts.hardMinConfidence != null ? opts.hardMinConfidence : 0.65;
      if (1 - cmnd[best] < hardMin) {
        let conf = 1 - cmnd[best];
        return { voiced: false, freq: 0, midi: 0, confidence: conf > 0 ? conf : 0, rms, reason: 'aperiodic' };
      }
      tauEst = best;
    }

    // 4) parabolic interpolation around the chosen tau
    let betterTau = tauEst;
    const x0 = tauEst - 1;
    const x2 = tauEst + 1;
    if (x0 >= 1 && x2 <= tauMax) {
      const s0 = cmnd[x0], s1 = cmnd[tauEst], s2 = cmnd[x2];
      const denom = s0 - 2 * s1 + s2;
      if (Math.abs(denom) > 1e-12) {
        betterTau = tauEst + (s0 - s2) / (2 * denom);
      }
    }
    const freq = sampleRate / betterTau;
    const confidence = Math.max(0, Math.min(1, 1 - cmnd[tauEst]));
    return {
      voiced: freq >= minFreq && freq <= maxFreq,
      freq,
      midi: 69 + 12 * Math.log2(freq / 440),
      confidence,
      rms,
      taut: betterTau
    };
  }

  /**
   * Reusable detector with preallocated buffers for realtime use.
   * Feed it the latest `fftSize` samples (mono Float32Array); it downsamples
   * internally by `decimation` to keep CPU low on phones.
   */
  class YinDetector {
    constructor(sampleRate, opts) {
      opts = opts || {};
      this.inputRate = sampleRate;
      this.decimation = opts.decimation || 1;
      this.sr = sampleRate / this.decimation;
      this.minFreq = opts.minFreq || 65;
      this.maxFreq = opts.maxFreq || 1100;
      this.threshold = opts.threshold != null ? opts.threshold : 0.15;
      this.rmsMin = opts.rmsMin != null ? opts.rmsMin : 0;
      this.maxFrame = opts.maxFrame || 2048; // downsampled samples
      this._work = new Float32Array(this.maxFrame);
      this.last = null;
    }

    /** raw: Float32Array at inputRate. Returns yinDetect result. */
    detect(raw) {
      const dec = this.decimation;
      let work;
      if (dec === 1) {
        work = raw;
      } else {
        const len = Math.floor(raw.length / dec);
        if (this._work.length < len) this._work = new Float32Array(len);
        work = this._work.subarray(0, len);
        // box-filter decimation (light anti-aliasing)
        for (let i = 0; i < len; i++) {
          let s = 0;
          const base = i * dec;
          for (let k = 0; k < dec; k++) s += raw[base + k];
          work[i] = s / dec;
        }
      }
      const res = yinDetect(work, this.sr, {
        minFreq: this.minFreq,
        maxFreq: this.maxFreq,
        threshold: this.threshold,
        rmsMin: this.rmsMin
      });
      res.rms = 0;
      for (let i = 0; i < raw.length; i++) res.rms += raw[i] * raw[i];
      res.rms = Math.sqrt(res.rms / raw.length);
      this.last = res;
      return res;
    }
  }

  /** Downmix AudioBuffer to mono Float32Array */
  function downmix(audioBuffer) {
    const ch = audioBuffer.numberOfChannels;
    const len = audioBuffer.length;
    const out = new Float32Array(len);
    if (ch === 1) {
      out.set(audioBuffer.getChannelData(0));
      return out;
    }
    for (let c = 0; c < ch; c++) {
      const data = audioBuffer.getChannelData(c);
      for (let i = 0; i < len; i++) out[i] += data[i];
    }
    for (let i = 0; i < len; i++) out[i] /= ch;
    return out;
  }

  /** Linear-interpolation resampler: returns Float32Array at targetRate */
  function resample(input, inRate, outRate) {
    if (inRate === outRate) return input;
    const ratio = inRate / outRate;
    const outLen = Math.floor(input.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const a = input[i0] || 0;
      const b = input[i0 + 1] != null ? input[i0 + 1] : a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  root.PitchYin = { yinDetect, YinDetector, downmix, resample };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.PitchYin;
})(typeof globalThis !== 'undefined' ? globalThis : this);
