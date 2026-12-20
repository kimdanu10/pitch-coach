/* PitchCoach — melody (target pitch) extraction from uploaded audio */
(function (root) {
  'use strict';

  const NC = root.PitchNotes;
  const YIN = root.PitchYin;

  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
    return sorted[idx];
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = Array.from(arr).sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /**
   * Estimate tempo (BPM) and a beat grid from an energy-onset novelty curve.
   * x: mono Float32Array at sampleRate `sr`. Returns { bpm, beats, confidence }.
   */
  function analyzeTempo(x, sr) {
    const hop = Math.max(1, Math.round(0.0125 * sr)); // 12.5 ms frame hop (80 Hz @16k)
    const win = hop * 2;
    const nFrames = Math.floor((x.length - win) / hop) + 1;
    if (nFrames < 120) return { bpm: null, beats: [], confidence: 0, beatPeriod: 0 };
    const dur = x.length / sr;

    // 1) RMS energy envelope
    const env = new Float32Array(nFrames);
    let envSum = 0;
    for (let f = 0; f < nFrames; f++) {
      const off = f * hop;
      let s = 0;
      for (let i = 0; i < win; i++) { const v = x[off + i]; s += v * v; }
      env[f] = Math.sqrt(s / win);
      envSum += env[f];
    }
    if (envSum / nFrames < 1e-4) return { bpm: null, beats: [], confidence: 0, beatPeriod: 0 };

    // 2) log-energy onset novelty (positive half-wave rectified difference), lightly smoothed
    const raw = new Float32Array(nFrames);
    for (let f = 1; f < nFrames; f++) {
      const a = Math.log1p(30 * env[f]), b = Math.log1p(30 * env[f - 1]);
      raw[f] = a > b ? a - b : 0;
    }
    const o = new Float32Array(nFrames);
    for (let f = 1; f < nFrames - 1; f++) o[f] = (raw[f - 1] + raw[f] + raw[f + 1]) / 3;
    let oEnergy = 0;
    for (let f = 0; f < nFrames; f++) oEnergy += o[f] * o[f];
    if (oEnergy < 1e-7) return { bpm: null, beats: [], confidence: 0, beatPeriod: 0 };

    const rate = sr / hop; // envelope frames per second (80)
    const lagMin = Math.max(2, Math.floor((60 * rate) / 200)); // 200 BPM
    const lagMax = Math.ceil((60 * rate) / 50);              // 50 BPM

    // 3) normalized autocorrelation of the onset curve
    const acLen = lagMax * 4 + 4;
    const ac = new Float32Array(acLen);
    for (let L = 1; L < acLen; L++) {
      if (L >= nFrames - 2) break;
      let num = 0, ea = 0, eb = 0;
      const lim = nFrames - L;
      for (let i = 0; i < lim; i++) {
        const a = o[i], b = o[i + L];
        num += a * b; ea += a * a; eb += b * b;
      }
      ac[L] = num / Math.sqrt(ea * eb + 1e-12);
    }

    // 4) pick the beat lag, reinforcing harmonics (2x, 4x) to avoid octave errors
    let bestL = 0, bestScore = -1;
    for (let L = lagMin; L <= lagMax; L++) {
      const sc = ac[L] + 0.6 * ac[L * 2] + 0.3 * ac[L * 4];
      if (sc > bestScore) { bestScore = sc; bestL = L; }
    }
    const confidence = Math.max(0, Math.min(1, bestScore));
    if (bestL === 0 || confidence < 0.08) return { bpm: null, beats: [], confidence, beatPeriod: 0 };

    // parabolic refinement around the chosen lag
    let Lf = bestL;
    const s0 = ac[bestL - 1], s1 = ac[bestL], s2 = ac[bestL + 1];
    const den = s0 - 2 * s1 + s2;
    if (Math.abs(den) > 1e-9) Lf = bestL + 0.5 * (s0 - s2) / den;
    let bpm = (60 * rate) / Lf;
    while (bpm < 75) bpm *= 2;
    while (bpm >= 180) bpm /= 2;
    const bpmRounded = Math.round(bpm * 10) / 10;
    const period = (60 * rate) / bpm; // beat period in envelope frames

    // 5) beat phase: align the grid to the strongest onset pattern
    let bestPhase = 0, bestPS = -1;
    for (let ph = 0; ph < period; ph += 0.5) {
      let s = 0;
      for (let t = ph; t < nFrames - 1; t += period) {
        const i = Math.round(t);
        s += o[i] + 0.5 * (o[i - 1] || 0) + 0.5 * (o[i + 1] || 0);
      }
      if (s > bestPS) { bestPS = s; bestPhase = ph; }
    }
    const firstBeat = bestPhase / rate;
    const beats = [];
    for (let t = firstBeat; t < dur; t += 60 / bpm) beats.push(+t.toFixed(3));
    return { bpm: bpmRounded, beats, confidence, beatPeriod: 60 / bpm };
  }

  /**
   * Analyze mono PCM (Float32Array at `sr`) into melody notes.
   * Async & chunked so the UI can paint progress; supports {cancelled} token.
   */
  async function analyzeMono(x, sr, opts) {
    opts = opts || {};
    const onProgress = opts.onProgress || function () {};
    const token = opts.token || { cancelled: false };

    // tempo & beat grid (fast, synchronous)
    const tempo = analyzeTempo(x, sr);

    const frameLen = 768;              // 48 ms @ 16 kHz
    const hop = 400;                   // 25 ms
    const minFreq = 70;
    const maxFreq = 1050;
    const numFrames = Math.max(0, Math.floor((x.length - frameLen) / hop) + 1);
    const frameInfo = new Array(numFrames);

    // pass 1 — RMS per frame (cheap) to find the noise floor / silence gate
    const rmsArr = new Float32Array(numFrames);
    for (let f = 0; f < numFrames; f++) {
      const off = f * hop;
      let s = 0;
      for (let i = 0; i < frameLen; i++) { const v = x[off + i]; s += v * v; }
      rmsArr[f] = Math.sqrt(s / frameLen);
    }
    const sortedRms = Array.from(rmsArr).sort((a, b) => a - b);
    const p20 = percentile(sortedRms, 0.20);
    const p90 = percentile(sortedRms, 0.90);
    const gate = Math.max(0.004, Math.min(p20 * 1.6, p90 * 0.22, 0.05));

    // pass 2 — YIN on non-silent frames
    let lastYield = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    for (let f = 0; f < numFrames; f++) {
      if (token.cancelled) throw new Error('cancelled');
      const off = f * hop;
      let midi = NaN;
      let conf = 0;
      if (rmsArr[f] >= gate) {
        const seg = x.subarray(off, off + frameLen);
        const r = YIN.yinDetect(seg, sr, {
          minFreq, maxFreq, threshold: 0.12, rmsMin: gate, hardMinConfidence: 0.74
        });
        if (r.voiced && r.confidence >= 0.74) {
          midi = r.midi;
          conf = r.confidence;
        }
      }
      frameInfo[f] = { midi, conf, rms: rmsArr[f] };

      if ((f & 15) === 15) {
        onProgress(f / numFrames);
        if (now() - lastYield > 28) {
          await new Promise((res) => setTimeout(res, 0));
          lastYield = now();
        }
      }
    }
    onProgress(1);

    // pass 3 — median smoothing of voiced frames (window ±2 frames)
    const voicedIdx = [];
    for (let f = 0; f < numFrames; f++) if (isFinite(frameInfo[f].midi)) voicedIdx.push(f);
    const smoothed = new Float32Array(numFrames).fill(NaN);
    for (let vi = 0; vi < voicedIdx.length; vi++) {
      const f = voicedIdx[vi];
      const vals = [];
      for (let k = vi - 2; k <= vi + 2; k++) {
        if (k >= 0 && k < voicedIdx.length && voicedIdx[k] - f <= 4) vals.push(frameInfo[voicedIdx[k]].midi);
      }
      smoothed[f] = median(vals);
    }

    // pass 4 — octave-jump correction against a running median
    const hist = [];
    const fixed = new Float32Array(numFrames).fill(NaN);
    for (let f = 0; f < numFrames; f++) {
      if (!isFinite(smoothed[f])) continue;
      let m = smoothed[f];
      if (hist.length >= 3) {
        const ref = median(hist.slice(-15));
        let guard = 0;
        while (m - ref > 8.5 && m - 12 >= 36 && guard++ < 3) m -= 12;
        while (ref - m > 8.5 && m + 12 <= 90 && guard++ < 3) m += 12;
      }
      if (m < 36 || m > 90) continue; // outside sane vocal/melody range
      fixed[f] = m;
      hist.push(m);
    }

    // pass 5 — segment frames into discrete notes
    const rawNotes = [];
    let cur = null;
    const gapMax = 3;      // 75 ms unvoiced gap tolerated inside a note
    const frameDur = hop / sr;

    function startNote(f, midi) {
      cur = { startFrame: f, lastFrame: f, sum: midi, w: 1, n: 1, mean: midi };
    }
    function closeNote() {
      if (!cur) return;
      const dur = (cur.lastFrame - cur.startFrame + 1) * frameDur;
      const meanMidi = cur.sum / cur.w;
      rawNotes.push({
        start: cur.startFrame * frameDur,
        end: (cur.lastFrame + 1) * frameDur,
        midi: meanMidi,
        dur
      });
      cur = null;
    }
    for (let f = 0; f < numFrames; f++) {
      const m = fixed[f];
      if (!isFinite(m)) {
        if (cur && f - cur.lastFrame > gapMax) closeNote();
        continue;
      }
      if (!cur) { startNote(f, m); continue; }
      if (f - cur.lastFrame > gapMax + 1 || Math.abs(m - cur.mean) > 0.85) {
        closeNote();
        startNote(f, m);
        continue;
      }
      cur.lastFrame = f;
      cur.sum += m;
      cur.w += 1;
      cur.mean = cur.sum / cur.w;
    }
    closeNote();

    // pass 6 — merge split same-pitch notes & drop blips
    const merged = [];
    for (let i = 0; i < rawNotes.length; i++) {
      const n = rawNotes[i];
      const prev = merged[merged.length - 1];
      if (prev && Math.round(prev.midi) === Math.round(n.midi) && n.start - prev.end <= 0.11) {
        const totalW = prev.dur + n.dur;
        prev.midi = (prev.midi * prev.dur + n.midi * n.dur) / totalW;
        prev.end = n.end;
        prev.dur = prev.end - prev.start;
      } else {
        merged.push(Object.assign({}, n));
      }
    }
    const notes = [];
    for (let i = 0; i < merged.length; i++) {
      const n = merged[i];
      if (n.dur < 0.11) continue;
      let midi = Math.round(n.midi);
      midi = NC.Util.clamp(midi, 36, 90);
      // snap end to next note start to avoid micro gaps
      notes.push({ start: +n.start.toFixed(3), end: +n.end.toFixed(3), midi });
    }
    for (let i = 0; i < notes.length - 1; i++) {
      if (notes[i].end > notes[i + 1].start - 0.01) notes[i].end = Math.max(notes[i].start + 0.08, notes[i + 1].start - 0.01);
    }

    let minMidi = 127, maxMidi = 0;
    for (const n of notes) { if (n.midi < minMidi) minMidi = n.midi; if (n.midi > maxMidi) maxMidi = n.midi; }
    return {
      notes,
      bpm: tempo.bpm,
      beats: tempo.beats,
      beatConfidence: tempo.confidence,
      stats: {
        noteCount: notes.length,
        voicedRatio: numFrames ? voicedIdx.length / numFrames : 0,
        noiseGate: gate,
        minMidi: notes.length ? minMidi : null,
        maxMidi: notes.length ? maxMidi : null,
        bpm: tempo.bpm,
        beatCount: tempo.beats.length
      }
    };
  }

  /** Analyze an AudioBuffer: downmix → 16 kHz → YIN melody timeline */
  async function analyzeAudioBuffer(audioBuffer, opts) {
    const targetSr = 16000;
    const mono = YIN.downmix(audioBuffer);
    const resampled = YIN.resample(mono, audioBuffer.sampleRate, targetSr);
    const out = await analyzeMono(resampled, targetSr, opts);
    out.duration = audioBuffer.duration;
    return out;
  }

  root.PitchAnalyzer = { analyzeAudioBuffer, analyzeMono, analyzeTempo };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.PitchAnalyzer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
