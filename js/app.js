/* PitchCoach — main application logic
 * 4 tabs: 🎤 노래 연습 · 🎹 도레미 확인 · 🎯 내 키 찾기 · 📊 기록
 */
(function () {
  'use strict';

  const NC = window.PitchNotes;
  const YIN = window.PitchYin;
  const AN = window.PitchAnalyzer;
  const SG = window.PitchSongs;
  const clamp = NC.Util.clamp;
  const $ = (id) => document.getElementById(id);

  const LS_RECORDS = 'pitchcoach.records.v1';
  const LS_RANGE = 'pitchcoach.range.v1';
  const SECTIONS = 5;
  const MAX_SHIFT = 6;

  // ───────────────────────────── state ─────────────────────────────
  const state = {
    tab: 'practice',
    builtins: SG.getBuiltinSongs(),
    song: null,
    keyShift: 0,
    guideOn: true,
    gateDb: -45,
    // playback
    playing: false,
    playOffset: 0,
    playStartCtx: 0,
    latency: 0,
    duration: 0,
    source: null,
    synthNodes: [],
    session: null,
    trail: [],
    seeking: false,
    uiPtr: 0,
    lastLyricIdx: -2,
    lyricPanelOpen: false,
    // audio graph
    audio: null,
    // mic
    mic: { state: 'off', stream: null, source: null, analyser: null, buf: null, detector: null, override: undefined, overrideActive: false, lastPitch: null },
    // doremi
    doremi: {
      octave: 4, targetMidi: null,
      needlePct: 50,
      challenge: { active: false, finished: false, idx: 0, hold: 0, done: [], results: [], stepCents: [], startTs: 0 }
    },
    // finder
    finder: {
      low: null, high: null, measuring: null, hold: 0, samples: [], lastVoicedTs: 0,
      startedAt: 0, rec: null
    },
    // search
    search: { results: [], selectedItem: null, loading: false, selectedIndex: -1 },
    // records
    records: [],
    // upload
    uploadToken: null,
    // canvas
    canvasDpr: 1, canvasCss: { w: 0, h: 0 },
    rollRange: { lo: 55, hi: 79 },
    // misc
    lastTs: 0,
    confirmClearUntil: 0,
    toastTimer: null
  };

  // ───────────────────────────── tiny helpers ─────────────────────────────
  function showToast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.add('hidden'), ms || 2600);
  }
  function setText(id, txt) { const el = $(id); if (el && el.textContent !== txt) el.textContent = txt; }
  function setClass(el, cls) { if (el && el.className !== cls) el.className = cls; }
  function nowMs() { return performance.now(); }
  function dtMs() { const t = nowMs(); const d = state.lastTs ? Math.min(0.1, (t - state.lastTs) / 1000) : 0; state.lastTs = t; return d; }

  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function saveJSON(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* storage full/blocked */ } }

  // ════════════════════════════════ AUDIO GRAPH ════════════════════════════════
  function computeLatency(sr) {
    let G = 1; while (G < 0.042 * sr) G <<= 1;
    const Hs = G >> 1;
    const delta = Math.round(0.006 * sr);
    return { G, Hs, delta, L: delta + G + Hs };
  }

  async function ensureCtx() {
    if (state.audio) {
      if (state.audio.ctx.state === 'suspended') { try { await state.audio.ctx.resume(); } catch (e) {} }
      return state.audio;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC({ latencyHint: 'interactive' });
    const master = ctx.createGain(); master.gain.value = 0.9;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -8; comp.knee.value = 12; comp.ratio.value = 5; comp.attack.value = 0.004; comp.release.value = 0.18;
    master.connect(comp); comp.connect(ctx.destination);
    const uploadGain = ctx.createGain(); uploadGain.gain.value = 0.88; uploadGain.connect(master);
    const guideBus = ctx.createGain(); guideBus.gain.value = 0.62; guideBus.connect(master);
    const backingBus = ctx.createGain(); backingBus.gain.value = 0.42; backingBus.connect(master);
    const sfxBus = ctx.createGain(); sfxBus.gain.value = 0.55; sfxBus.connect(master);
    const audio = { ctx, master, uploadGain, guideBus, backingBus, sfxBus, shifter: null, shifterLatency: null, workletPromise: null };
    state.audio = audio;
    const lat = computeLatency(ctx.sampleRate);
    audio.shifterLatency = lat.L / ctx.sampleRate; // formula fallback (same as worklet)
    if (ctx.audioWorklet) {
      audio.workletPromise = ctx.audioWorklet.addModule('js/shift-worklet.js').catch((e) => {
        console.warn('AudioWorklet load failed', e); audio.workletPromise = null;
      });
    }
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (e) {} }
    return audio;
  }

  async function getShifter() {
    const a = await ensureCtx();
    if (a.shifter) return a.shifter;
    if (!a.workletPromise) throw new Error('이 브라우저는 실시간 키 조절(AudioWorklet)을 지원하지 않아요');
    await a.workletPromise;
    const node = new AudioWorkletNode(a.ctx, 'pitch-shifter', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { initialRatio: 1, channels: 2 }
    });
    node.port.onmessage = (ev) => {
      const d = ev.data || {};
      if (d.type === 'ready' && d.latency && d.sampleRate) a.shifterLatency = d.latency / d.sampleRate;
    };
    node.connect(a.uploadGain);
    a.shifter = node;
    return node;
  }

  function scheduleTone(bus, freq, when, dur, type, peak, attack, release) {
    const a = state.audio; if (!a) return;
    const ctx = a.ctx;
    const rel = release != null ? release : 0.04;
    const atk = Math.min(attack != null ? attack : 0.018, Math.max(0.005, dur * 0.5));
    const t0 = Math.max(when, ctx.currentTime + 0.004);
    if (dur <= 0.01) return;
    const osc = ctx.createOscillator();
    osc.type = type || 'triangle';
    osc.frequency.setValueAtTime(freq, t0);
    const g = ctx.createGain();
    const p = Math.max(0.0003, peak);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(p, t0 + atk);
    g.gain.setValueAtTime(p, t0 + Math.max(atk, dur - rel * 0.6));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur + rel);
    osc.connect(g); g.connect(bus);
    osc.start(t0); osc.stop(t0 + dur + rel + 0.03);
    const entry = { osc, g };
    state.synthNodes.push(entry);
    osc.onended = () => {
      try { g.disconnect(); } catch (e) {}
      const i = state.synthNodes.indexOf(entry);
      if (i >= 0) state.synthNodes.splice(i, 1);
    };
  }

  function stopSynth() {
    const nodes = state.synthNodes; state.synthNodes = [];
    for (const n of nodes) {
      try { n.osc.onended = null; n.osc.stop(); } catch (e) {}
      try { n.osc.disconnect(); } catch (e) {}
      try { n.g.disconnect(); } catch (e) {}
    }
  }

  function stopSourceAndSynth() {
    stopSynth();
    if (state.source) {
      try { state.source.onended = null; state.source.stop(); } catch (e) {}
      try { state.source.disconnect(); } catch (e) {}
      state.source = null;
    }
  }

  function playRefTone(midi, dur, type, peak) {
    const a = state.audio; if (!a) return;
    const f = NC.midiToFreq(midi);
    const t = a.ctx.currentTime + 0.01;
    const d = dur || 1.0;
    scheduleTone(a.sfxBus, f, t, d, type || 'triangle', peak || 0.42, 0.012, 0.12);
    scheduleTone(a.sfxBus, f, t, d, 'sine', (peak || 0.42) * 0.7, 0.012, 0.12);
    scheduleTone(a.sfxBus, f * 2, t, d * 0.8, 'sine', (peak || 0.42) * 0.16, 0.02, 0.1);
  }
  function playChime(kind) {
    const a = state.audio; if (!a) return;
    const t = a.ctx.currentTime + 0.02;
    if (kind === 'ok') {
      scheduleTone(a.sfxBus, NC.midiToFreq(76), t, 0.09, 'sine', 0.34, 0.008, 0.08);
      scheduleTone(a.sfxBus, NC.midiToFreq(83), t + 0.09, 0.14, 'sine', 0.34, 0.008, 0.14);
    } else if (kind === 'done') {
      const seq = [72, 76, 79, 84];
      seq.forEach((m, i) => scheduleTone(a.sfxBus, NC.midiToFreq(m), t + i * 0.11, 0.2, 'triangle', 0.34, 0.008, 0.18));
    } else {
      scheduleTone(a.sfxBus, 440, t, 0.12, 'sine', 0.3, 0.01, 0.1);
    }
  }

  // ════════════════════════════════ PLAYBACK ════════════════════════════════
  function canPlay(song) {
    if (!song) return false;
    if (song.audioBuffer) return true;
    return !!(song.builtinId && song.notes && song.notes.length);
  }

  function currentTime() {
    const song = state.song;
    if (!state.playing || !state.audio) return state.playOffset;
    const lat = song && song.audioBuffer ? (state.latency || 0) : 0;
    return state.playOffset + (state.audio.ctx.currentTime - state.playStartCtx - lat);
  }

  function scheduleGuideOnly(startCtx, fromOffset) {
    const song = state.song, a = state.audio;
    if (!song || !state.guideOn) return;
    const ctx = a.ctx;
    const shift = state.keyShift;
    const whenOf = (evT) => startCtx + (evT - fromOffset);
    for (const note of song.notes) {
      if (note.end <= fromOffset + 0.02) continue;
      const s = Math.max(note.start, fromOffset);
      const dur = note.end - s;
      if (dur < 0.04) continue;
      const w = Math.max(whenOf(s), ctx.currentTime + 0.008);
      const f = NC.midiToFreq(note.midi + shift);
      scheduleTone(a.guideBus, f, w, dur, 'triangle', 0.24, 0.018, 0.05);
      scheduleTone(a.guideBus, f * 2, w, dur * 0.85, 'sine', 0.05, 0.02, 0.05);
    }
  }

  function scheduleBuiltinAndGuide(startCtx, fromOffset) {
    const song = state.song, a = state.audio;
    if (!song) return;
    const ctx = a.ctx;
    const shift = state.keyShift;
    const whenOf = (evT) => startCtx + (evT - fromOffset);
    // backing: bass + soft chord pad per bar
    for (const bar of (song.bars || [])) {
      if (bar.time + bar.dur <= fromOffset + 0.05) continue;
      const s = Math.max(bar.time, fromOffset);
      const remain = bar.time + bar.dur - s;
      if (remain < 0.15) continue;
      const w = Math.max(whenOf(s), ctx.currentTime + 0.008);
      scheduleTone(a.backingBus, NC.midiToFreq(bar.bass + shift), w, Math.min(remain * 0.9, 2.4), 'sine', 0.34, 0.015, 0.12);
      scheduleTone(a.backingBus, NC.midiToFreq(bar.bass + 12 + shift), w, Math.min(remain * 0.8, 1.6), 'triangle', 0.11, 0.02, 0.15);
      for (const tn of bar.tones) {
        scheduleTone(a.backingBus, NC.midiToFreq(tn + shift), w, remain * 0.93, 'triangle', 0.06, 0.05, 0.2);
        scheduleTone(a.backingBus, NC.midiToFreq(tn + shift), w, remain * 0.9, 'sine', 0.05, 0.05, 0.2);
      }
    }
    if (state.guideOn) {
      for (const note of song.notes) {
        if (note.end <= fromOffset + 0.02) continue;
        const s = Math.max(note.start, fromOffset);
        const dur = note.end - s;
        if (dur < 0.04) continue;
        const w = Math.max(whenOf(s), ctx.currentTime + 0.008);
        const f = NC.midiToFreq(note.midi + shift);
        scheduleTone(a.guideBus, f, w, dur, 'triangle', 0.25, 0.018, 0.05);
        scheduleTone(a.guideBus, f * 2, w, dur * 0.85, 'sine', 0.055, 0.02, 0.05);
      }
    }
  }

  function scheduleSynthForPosition(startCtx, fromOffset) {
    stopSynth();
    const song = state.song;
    if (!song || !state.audio) return;
    if (song.audioBuffer) {
      if (state.guideOn) scheduleGuideOnly(startCtx + (state.latency || 0), fromOffset);
    } else if (song.builtinId) {
      scheduleBuiltinAndGuide(startCtx, fromOffset);
    }
  }

  async function startPlaybackFrom(offset) {
    const song = state.song;
    if (!song || !canPlay(song)) return;
    const a = await ensureCtx();
    stopSourceAndSynth();
    const ctx = a.ctx;

    if (song.audioBuffer) {
      let node = null;
      try { node = await getShifter(); } catch (e) { console.warn(e); }
      if (!node) { showToast('실시간 키 조절을 초기화하지 못했어요. 새로고침 후 다시 시도해 주세요'); return; }
      if (state.song !== song) return;
      const startAt = ctx.currentTime + 0.09;
      state.playOffset = offset;
      state.playStartCtx = startAt;
      state.latency = a.shifterLatency || 0;
      node.port.postMessage({ type: 'snap', value: Math.pow(2, state.keyShift / 12) });
      const src = ctx.createBufferSource();
      src.buffer = song.audioBuffer;
      src.connect(node);
      const off = clamp(offset, 0, Math.max(0, song.audioBuffer.duration - 0.01));
      src.start(startAt, off);
      state.source = src;
      scheduleSynthForPosition(startAt, offset);
    } else {
      const startAt = ctx.currentTime + 0.08;
      state.playOffset = offset;
      state.playStartCtx = startAt;
      state.latency = 0;
      scheduleBuiltinAndGuide(startAt, offset);
    }
    state.playing = true;
    state.uiPtr = 0;
    updatePlayButton();
  }

  async function play() {
    const song = state.song;
    if (!song) { showToast('먼저 노래를 선택해 주세요'); return; }
    if (!canPlay(song)) { showToast('이 곡은 멜로디 정보가 없어요. 음원 파일을 올려주세요'); return; }
    if (state.playing) return;
    await ensureCtx();
    if (state.playing) return;
    const dur = state.duration || song.duration || 0;
    if (state.playOffset >= dur - 0.08) state.playOffset = 0;
    if (!state.session) state.session = newSession(song, state.keyShift);
    await startPlaybackFrom(state.playOffset);
  }

  function pause() {
    if (!state.playing) return;
    const t = clamp(currentTime(), 0, state.duration);
    state.playOffset = t;
    state.playing = false;
    stopSourceAndSynth();
    updatePlayButton();
  }

  function togglePlay() { if (state.playing) pause(); else play(); }

  function resetPlayback(silent) {
    stopSourceAndSynth();
    state.playing = false;
    state.playOffset = 0;
    state.session = null;
    state.trail = [];
    state.uiPtr = 0;
    updatePlayButton();
    if (!silent) updatePracticeUI(0, state.mic.lastPitch || { voiced: false });
  }

  function seekTo(t) {
    const song = state.song; if (!song) return;
    const wasPlaying = state.playing;
    const dur = state.duration || 0;
    const target = clamp(t, 0, Math.max(0, dur - 0.05));
    stopSourceAndSynth();
    state.playing = false;
    state.playOffset = target;
    state.session = newSession(song, state.keyShift);
    state.trail = [];
    state.uiPtr = 0;
    if (wasPlaying) startPlaybackFrom(target);
    else { updatePlayButton(); updatePracticeUI(target, state.mic.lastPitch || { voiced: false }); }
  }

  function updatePlayButton() {
    const pb = $('playBtn');
    const txt = state.playing ? '⏸' : '▶';
    if (pb.textContent !== txt) pb.textContent = txt;
    pb.setAttribute('aria-label', state.playing ? '일시정지' : '재생');
  }

  // ════════════════════════════════ SCORING SESSION ════════════════════════════════
  function newSession(song, keyShift) {
    const sec = [];
    for (let i = 0; i < SECTIONS; i++) sec.push({ frames: 0, good: 0, voiced: 0, centsSum: 0, centsCount: 0 });
    return {
      songId: song.id, keyShift,
      notes: song.notes || [],
      duration: song.duration || 1,
      ptr: 0, buf: null, activeNoteIdx: -1,
      activeFrames: 0, goodFrames: 0, voicedFrames: 0,
      centsSum: 0, centsCount: 0, lastCents: null,
      combo: 0, maxCombo: 0,
      noteEval: new Map(),
      sec,
      maxT: 0,
      startTs: Date.now()
    };
  }

  function closeNoteBuf(s, idx) {
    const b = s.buf; if (!b) return; s.buf = null;
    if (b.frames < 1) return;
    const ratio = b.good / b.frames;
    const hit = ratio >= 0.5 && b.frames >= 3;
    if (hit) { s.combo++; if (s.combo > s.maxCombo) s.maxCombo = s.combo; }
    else s.combo = 0;
    s.noteEval.set(idx, {
      frames: b.frames, good: b.good, voiced: b.voiced, ratio, hit,
      centsAvg: b.centsCount ? b.centsSum / b.centsCount : 0
    });
  }

  function sessionTick(t, pitch) {
    const s = state.session; if (!s) return;
    const notes = s.notes;
    while (s.ptr < notes.length && notes[s.ptr].end < t) {
      if (s.buf && s.buf.idx === s.ptr) closeNoteBuf(s, s.ptr);
      else s.combo = 0;
      s.ptr++;
    }
    if (s.ptr >= notes.length) return;
    const note = notes[s.ptr];
    if (t < note.start || t > note.end) return;
    if (!s.buf || s.buf.idx !== s.ptr) {
      s.buf = { idx: s.ptr, frames: 0, good: 0, voiced: 0, centsSum: 0, centsCount: 0 };
    }
    const b = s.buf;
    const secIdx = clamp(Math.floor((t / s.duration) * SECTIONS), 0, SECTIONS - 1);
    const sec = s.sec[secIdx];
    b.frames++; s.activeFrames++; sec.frames++;
    if (t > s.maxT) s.maxT = t;
    if (pitch && pitch.voiced) {
      const target = note.midi + s.keyShift;
      const cents = (pitch.midi - target) * 100;
      const cc = clamp(cents, -100, 100);
      s.voicedFrames++; b.voiced++; sec.voiced++;
      s.centsSum += cc; s.centsCount++;
      b.centsSum += cc; b.centsCount++;
      sec.centsSum += cc; sec.centsCount++;
      if (Math.abs(cents) <= 50) { s.goodFrames++; b.good++; sec.good++; }
      s.lastCents = cents;
    }
    s.activeNoteIdx = s.ptr;
  }

  function gradeOf(score) {
    if (score >= 90) return 'S';
    if (score >= 78) return 'A';
    if (score >= 65) return 'B';
    if (score >= 50) return 'C';
    return 'D';
  }
  function gradeMessage(grade) {
    switch (grade) {
      case 'S': return '완벽에 가까워요! 프로급 음정이에요 🏆';
      case 'A': return '훌륭해요! 음정이 촘촘하게 맞아요 🎉';
      case 'B': return '좋아요! 조금만 더 다듬으면 A도 노려볼 수 있어요 💪';
      case 'C': return '기본은 잡혔어요. 목표 음정 바를 보고 천천히 따라 불러보세요 🎧';
      default: return '괜찮아요, 누구나 처음엔 그래요! 키를 낮추거나 내장곡부터 천천히 연습해 봐요 🌱';
    }
  }
  function centsTendency(avg) {
    if (avg > 12) return '살짝 높게 부르는 경향';
    if (avg < -12) return '살짝 낮게 부르는 경향';
    return '안정적인 음정';
  }
  function signed(n) { const r = Math.round(n); return (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r); }

  function computeReport(s, song) {
    const total = s.activeFrames;
    const accuracy = total ? s.goodFrames / total : 0;
    const score = clamp(Math.round(accuracy * 100), 0, 100);
    const grade = gradeOf(score);
    const avgCents = s.centsCount ? s.centsSum / s.centsCount : 0;
    const sections = [];
    for (let i = 0; i < SECTIONS; i++) {
      const x = s.sec[i];
      if (!x.frames) continue;
      sections.push({
        index: i,
        start: s.duration * i / SECTIONS,
        end: s.duration * (i + 1) / SECTIONS,
        accuracy: x.good / x.frames,
        avgCents: x.centsCount ? x.centsSum / x.centsCount : null,
        frames: x.frames
      });
    }
    const elapsed = Math.min(s.duration, s.maxT + 0.05);
    const partial = elapsed < s.duration * 0.85;
    return { score, grade, accuracy, maxCombo: s.maxCombo, avgCents, sections, partial, elapsed, duration: s.duration, activeFrames: total, voicedFrames: s.voicedFrames };
  }

  function finishAndScore(auto) {
    const song = state.song;
    const s = state.session;
    const wasActive = state.playing || (s && s.activeFrames > 0);
    const tNow = clamp(currentTime(), 0, state.duration || 0);
    if (s) {
      // finalize the note currently being sung (partial)
      while (s.ptr < s.notes.length && s.notes[s.ptr].end < tNow) {
        if (s.buf && s.buf.idx === s.ptr) closeNoteBuf(s, s.ptr); else s.combo = 0;
        s.ptr++;
      }
      if (s.buf) closeNoteBuf(s, s.ptr);
    }
    stopSourceAndSynth();
    state.playing = false;
    state.playOffset = 0;
    state.session = null;
    state.trail = [];
    state.uiPtr = 0;

    if (!s || !song || s.activeFrames < 8) {
      if (wasActive) showToast('🎤 마이크를 켜고 불러야 채점이 돼요. 다시 도전해 보세요!');
      updatePlayButton();
      updatePracticeUI(0, state.mic.lastPitch || { voiced: false });
      return null;
    }
    const report = computeReport(s, song);
    const rec = {
      id: NC.Util.uid(), ts: Date.now(), type: 'song',
      songTitle: song.title || '노래', artist: song.artist || '',
      source: song.builtinId ? 'builtin' : (song.source === 'search' ? 'search' : 'upload'),
      keyShift: s.keyShift,
      score: report.score, grade: report.grade,
      accuracy: Math.round(report.accuracy * 100),
      maxCombo: report.maxCombo,
      avgCents: Math.round(report.avgCents),
      elapsed: Math.round(report.elapsed * 10) / 10,
      duration: Math.round(report.duration * 10) / 10,
      partial: report.partial,
      sections: report.sections.map((x) => ({ acc: Math.round(x.accuracy * 100), cents: x.avgCents == null ? null : Math.round(x.avgCents) }))
    };
    addRecord(rec);
    showResultModal(rec);
    updatePlayButton();
    updatePracticeUI(0, state.mic.lastPitch || { voiced: false });
    return rec;
  }

  function statBox(label, val, sub) {
    return `<div class="stat-box"><div class="s-label">${label}</div><div class="s-val">${val}</div>${sub ? `<div class="s-sub">${sub}</div>` : ''}</div>`;
  }

  function showResultModal(rec) {
    const g = $('resultGrade');
    g.textContent = rec.grade; g.className = 'result-grade ' + rec.grade;
    $('resultSong').textContent = rec.songTitle;
    const keyTxt = rec.type === 'doremi' ? '' : (rec.keyShift ? `${NC.shiftLabel(rec.keyShift)} · ` : '원래 키 · ');
    const timeTxt = rec.type === 'doremi' ? '' : (rec.partial ? `${NC.formatTime(rec.elapsed)} / ${NC.formatTime(rec.duration)} 구간 채점 · ` : '');
    $('resultSub').textContent = keyTxt + timeTxt + (rec.artist || '');
    $('resultScore').textContent = rec.score;
    $('resultComment').textContent = gradeMessage(rec.grade) + ' ' + centsTendency(rec.avgCents) + '.';
    if (rec.type === 'doremi') {
      $('resultStats').innerHTML =
        statBox('평균 음정 정확도', rec.score + '%', '±50¢ 이내 비율 기준') +
        statBox('평균 센트 편차', signed(rec.avgCents) + '¢', centsTendency(rec.avgCents)) +
        statBox('완료한 음', '8 / 8', '도 → 높은 도') +
        statBox('도전 시간', NC.formatTime((rec.elapsed || 0)), '총 소요 시간');
      $('resultSections').innerHTML = '';
    } else {
      $('resultStats').innerHTML =
        statBox('음정 정확도', rec.accuracy + '%', '±50¢ 이내로 부른 비율') +
        statBox('최대 연속 콤보', rec.maxCombo + '회', '±50¢ 안에 든 연속 노트') +
        statBox('평균 센트 편차', signed(rec.avgCents) + '¢', centsTendency(rec.avgCents)) +
        statBox('연습 구간', `${NC.formatTime(rec.elapsed)} / ${NC.formatTime(rec.duration)}`, rec.partial ? '부분 채점' : '전체 구간');
      const secs = rec.sections || [];
      $('resultSections').innerHTML = secs.map((sc, i) => {
        const acc = sc.acc;
        const color = acc >= 70 ? 'var(--green)' : acc >= 45 ? 'var(--amber)' : 'var(--red)';
        const st = rec.duration * i / Math.max(1, secs.length) * 0 + ((rec.sections && rec.sections.length) ? 0 : 0);
        return `<div class="sec-row"><span class="sec-time">구간 ${i + 1}</span><div class="sec-bar"><div class="sec-fill" style="width:${acc}%;background:${color}"></div></div><span class="sec-pct" style="color:${color}">${acc}%</span></div>`;
      }).join('');
    }
    $('resultModal').classList.remove('hidden');
  }
  function closeResultModal() { $('resultModal').classList.add('hidden'); }

  // ════════════════════════════════ MIC / PITCH ════════════════════════════════
  async function enableMic() {
    if (state.mic.state === 'on') return true;
    const btn = $('micToggle');
    btn.classList.add('busy'); setText('micToggleText', '마이크 준비 중…');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('no getUserMedia');
      const a = await ensureCtx();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        video: false
      });
      const src = a.ctx.createMediaStreamSource(stream);
      const analyser = a.ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      src.connect(analyser);
      const dec = a.ctx.sampleRate >= 36000 ? 2 : 1;
      state.mic.stream = stream;
      state.mic.source = src;
      state.mic.analyser = analyser;
      state.mic.buf = new Float32Array(analyser.fftSize);
      state.mic.detector = new YIN.YinDetector(a.ctx.sampleRate, { decimation: dec, minFreq: 65, maxFreq: 1150, threshold: 0.15 });
      state.mic.state = 'on';
      updateMicUI();
      return true;
    } catch (err) {
      state.mic.state = 'off';
      updateMicUI();
      const name = err && err.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') showToast('🎤 마이크 권한이 필요해요. 주소창의 마이크 아이콘에서 허용해 주세요.', 3600);
      else if (name === 'NotFoundError') showToast('마이크를 찾을 수 없어요. 기기에 마이크가 연결되어 있는지 확인해 주세요.', 3600);
      else showToast('마이크를 켜지 못했어요: ' + (err && err.message ? err.message : name), 3600);
      return false;
    }
  }

  function disableMic() {
    if (state.mic.stream) { try { state.mic.stream.getTracks().forEach((t) => t.stop()); } catch (e) {} }
    if (state.mic.source) { try { state.mic.source.disconnect(); } catch (e) {} }
    state.mic.stream = null; state.mic.source = null; state.mic.analyser = null; state.mic.detector = null;
    state.mic.state = 'off';
    state.mic.lastPitch = { voiced: false, freq: 0, midi: 0, rms: 0, rmsDb: -120 };
    updateMicUI();
  }

  async function toggleMic() {
    if (state.mic.state === 'on') { disableMic(); return false; }
    return await enableMic();
  }

  function updateMicUI() {
    const btn = $('micToggle');
    btn.classList.remove('busy');
    const on = state.mic.state === 'on';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    setText('micToggleText', on ? '마이크 켜짐' : '마이크 켜기');
  }

  function computePitch() {
    const m = state.mic;
    if (m.overrideActive) {
      const v = m.override;
      if (v === null || v === undefined || !isFinite(v)) return { voiced: false, freq: 0, midi: 0, rms: 0, rmsDb: -120, confidence: 0 };
      const f = NC.midiToFreq(v);
      return { voiced: true, freq: f, midi: v, rms: 0.06, rmsDb: -24, confidence: 0.99 };
    }
    if (m.state !== 'on' || !m.analyser) return { voiced: false, freq: 0, midi: 0, rms: 0, rmsDb: -120, confidence: 0 };
    m.analyser.getFloatTimeDomainData(m.buf);
    let ss = 0;
    const buf = m.buf;
    for (let i = 0; i < buf.length; i++) ss += buf[i] * buf[i];
    const rms = Math.sqrt(ss / buf.length);
    const rmsDb = 20 * Math.log10(rms + 1e-9);
    if (rmsDb < state.gateDb) return { voiced: false, freq: 0, midi: 0, rms, rmsDb, confidence: 0 };
    const r = m.detector.detect(buf);
    if (!r.voiced || r.confidence < 0.7) return { voiced: false, freq: r.freq || 0, midi: r.midi || 0, rms, rmsDb, confidence: r.confidence || 0 };
    return { voiced: true, freq: r.freq, midi: r.midi, rms, rmsDb, confidence: r.confidence };
  }

  function micLive() { return state.mic.state === 'on' || !!state.mic.overrideActive; }

  // ════════════════════════════════ SONG SELECTION ════════════════════════════════
  function songSourceLabel(song) {
    if (!song) return '대기';
    if (song.previewMode) return '30초 미리듣기';
    if (song.audioBuffer) return song.source === 'search' ? '검색+내 음원' : '내 음원';
    if (song.builtinId) return '내장곡';
    if (song.source === 'search') return '검색';
    if (song.source === 'youtube') return 'YouTube';
    return '곡';
  }

  function updateBpmBadge() {
    const song = state.song;
    const el = $('songBpmInfo');
    if (!el) return;
    if (song && song.bpm) {
      el.classList.remove('hidden');
      el.textContent = `♩ ${Math.abs(song.bpm - Math.round(song.bpm)) < 0.5 ? Math.round(song.bpm) : song.bpm.toFixed(1)} BPM`;
      el.title = song.builtinId ? '곡에 지정된 빠르기' : '음원의 에너지 온셋으로 자동 추정한 빠르기(BPM)';
    } else el.classList.add('hidden');
  }

  /** beat grid for the piano roll: built-ins use exact bpm, analyzed audio uses detected beats */
  function getBeatGrid(song) {
    if (!song) return null;
    if (song._beatGrid !== undefined) return song._beatGrid;
    let grid = null;
    if (song.builtinId && song.bpm) {
      const spb = 60 / song.bpm;
      const beats = [];
      const nb = Math.ceil((song.duration || 0) / spb - 1e-6);
      for (let i = 0; i <= nb; i++) beats.push(i * spb);
      grid = { beats, beatsPerBar: song.beatsPerBar || 4 };
    } else if (song.beats && song.beats.length) {
      grid = { beats: song.beats, beatsPerBar: 4 };
    }
    song._beatGrid = grid;
    return grid;
  }

  function setCurrentSong(song) {
    stopSourceAndSynth();
    state.playing = false;
    state.playOffset = 0;
    state.session = null;
    state.trail = [];
    state.uiPtr = 0;
    state.lastLyricIdx = -2;
    state.song = song;
    state.keyShift = 0;
    state.duration = song ? (song.duration || 0) : 0;
    state.rollRange = computeRollRange(song, 0);
    // header UI
    $('songEmoji').textContent = song.emoji || (song.audioBuffer ? '🎧' : song.source === 'search' ? '🔎' : '🎤');
    $('songTitle').textContent = song.title || '노래';
    $('songArtist').textContent = song.artist || '—';
    $('songSourceBadge').textContent = songSourceLabel(song);
    $('songDuration').textContent = NC.formatTime(song.duration || 0);
    $('timeTotal').textContent = NC.formatTime(song.duration || 0);
    $('timeNow').textContent = '0:00';
    $('seekBar').value = 0;
    updateBpmBadge();
    const pn = $('previewNote');
    if (pn) {
      if (song && song.previewMode) {
        pn.classList.remove('hidden');
        pn.textContent = '🎧 iTunes 30초 미리듣기(하이라이트) 구간을 자동 분석했어요 · 키 조절·가이드·채점 모두 이 30초 구간 기준 (원곡 풀곡은 "내 파일 올리기"로)';
      } else if (song && song.source === 'search' && song.previewLoading) {
        pn.classList.remove('hidden');
        pn.textContent = '🎧 30초 미리듣기 음원을 받아 박자(BPM)와 음정을 자동 분석하고 있어요…';
      } else pn.classList.add('hidden');
    }
    updateKeyUI();
    updateBuiltinActive();
    renderLyricsPanel();
    updateYoutube();
    const hasNotes = !!(song.notes && song.notes.length);
    $('rollEmpty').classList.toggle('hidden', hasNotes);
    if (!hasNotes) {
      $('rollEmpty').textContent = (song.previewLoading ? '음원을 받아 박자·음정을 분석 중이에요…' : (song.audioBuffer ? '이 곡에서는 멜로디를 찾지 못했어요' : '이 곡은 멜로디 정보가 없어요 — 음원 파일을 올려서 분석해 보세요'));
    } else $('rollEmpty').textContent = '';
    renderAllFinder();
    updatePlayButton();
    updatePracticeUI(0, state.mic.lastPitch || { voiced: false });
    if (state.tab === 'practice') resizeCanvas();
  }

  function computeRollRange(song, shift) {
    if (!song || !song.notes || !song.notes.length) return { lo: 55, hi: 79 };
    let mn = 127, mx = 0;
    for (const n of song.notes) { const m = n.midi + shift; if (m < mn) mn = m; if (m > mx) mx = m; }
    let lo = mn - 4, hi = mx + 4;
    if (hi - lo < 15) { const c = (lo + hi) / 2; lo = Math.round(c - 7.5); hi = lo + 15; }
    return { lo: Math.max(24, lo), hi: Math.min(100, hi) };
  }

  function updateBuiltinActive() {
    document.querySelectorAll('.builtin-btn').forEach((b) => {
      b.classList.toggle('active', !!state.song && state.song.builtinId === b.dataset.builtin);
    });
  }

  function updateKeyUI() {
    const sh = state.keyShift;
    const song = state.song;
    const keyName = song ? NC.keyNameForShift(song.baseRootPc, sh) : null;
    let txt = NC.shiftLabel(sh);
    if (keyName) txt += ` · ${keyName}`;
    setText('keyValue', txt);
    const pct = ((sh + MAX_SHIFT) / (2 * MAX_SHIFT)) * 100;
    const fill = $('keyTrackFill'), knob = $('keyTrackKnob');
    const left = Math.min(50, pct), width = Math.abs(pct - 50);
    fill.style.left = left + '%';
    fill.style.width = width + '%';
    knob.style.left = pct + '%';
    const ki = $('songKeyInfo');
    if (song && (sh !== 0 || keyName)) {
      ki.classList.remove('hidden');
      ki.textContent = keyName ? `키 ${NC.shiftLabel(sh)} (${keyName})` : `키 ${NC.shiftLabel(sh)}`;
    } else ki.classList.add('hidden');
  }

  function setKeyShift(v) {
    const nv = clamp(Math.round(v), -MAX_SHIFT, MAX_SHIFT);
    if (nv === state.keyShift) return;
    state.keyShift = nv;
    state.rollRange = computeRollRange(state.song, nv);
    updateKeyUI();
    const song = state.song;
    if (state.playing && song) {
      if (song.audioBuffer) {
        if (state.audio && state.audio.shifter) state.audio.shifter.port.postMessage({ type: 'ratio', value: Math.pow(2, nv / 12) });
        scheduleSynthForPosition(state.playStartCtx, currentTime());
        if (state.session) { state.session.keyShift = nv; }
      } else {
        // built-in synth: changing key mid-run restarts scoring cleanly from the top
        resetPlayback(true);
        showToast(`키를 ${NC.shiftLabel(nv)}로 바꿨어요. 처음부터 다시 시작해요!`);
      }
    } else if (state.session && state.playOffset > 0.05) {
      // paused with progress → restart cleanly with new key
      state.session = newSession(song, nv);
      state.playOffset = Math.max(0, state.playOffset);
    } else if (state.session) {
      state.session = newSession(song, nv);
    }
    updatePracticeUI(currentTime(), state.mic.lastPitch || { voiced: false });
  }

  // ════════════════════════════════ LYRICS ════════════════════════════════
  function renderLyricsPanel() {
    const song = state.song;
    const wrap = $('lyricsFull');
    if (!song) { wrap.innerHTML = ''; return; }
    const lines = song.lines || [];
    if (lines.length) {
      if (song.timed !== false && lines[0].time != null) {
        wrap.innerHTML = lines.map((l, i) => `<div class="ly-line" data-i="${i}"><span class="ly-time">${NC.formatTime(l.time)}</span><span>${escapeHtml(l.text)}</span></div>`).join('');
      } else {
        wrap.innerHTML = lines.map((l) => `<div class="ly-line"><span>${escapeHtml(l.text)}</span></div>`).join('');
      }
    } else if (song.plainLyrics) {
      wrap.innerHTML = song.plainLyrics.split(/\r?\n/).filter((s) => s.trim()).map((s) => `<div class="ly-line"><span>${escapeHtml(s.trim())}</span></div>`).join('');
    } else {
      wrap.innerHTML = '<div class="small dim">가사가 없어요. 검색으로 곡을 찾으면 가사가 함께 표시돼요.</div>';
    }
    $('lyricsPanel').classList.toggle('hidden', !state.lyricPanelOpen);
    $('lyricsToggle').textContent = state.lyricPanelOpen ? '가사 닫기' : '가사';
  }
  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function lyricIndexAt(song, t) {
    const lines = song.lines || [];
    if (!lines.length || song.timed === false || lines[0].time == null) return -2;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) { if (lines[i].time <= t + 0.12) idx = i; else break; }
    return idx;
  }

  function updateLyricsLive(t) {
    const song = state.song;
    const nowEl = $('lyricNow'), nextEl = $('lyricNext');
    if (!song) { setText('lyricNow', '—'); setText('lyricNext', ''); return; }
    if (song.previewMode) {
      setText('lyricNow', song.title || '30초 미리듣기');
      const nLines = (song.lines || []).length;
      setText('lyricNext', `🎧 30초 미리듣기 하이라이트 구간에서 추출한 멜로디로 연습 중${nLines ? ` · 가사 ${nLines}줄은 '가사' 버튼에서` : ''}`);
      return;
    }
    if (song.source === 'search' && song.previewLoading) {
      setText('lyricNow', song.title || '—');
      setText('lyricNext', '🎧 30초 미리듣기 음원을 받아 박자·음정을 분석 중이에요…');
      return;
    }
    const lines = song.lines || [];
    if (!lines.length) {
      setText('lyricNow', song.title || '—');
      setText('lyricNext', song.notes && song.notes.length ? '가사 없이 멜로디로 연습해요 🎵' : '가사는 위 검색에서 가져올 수 있어요');
      return;
    }
    if (song.timed === false || lines[0].time == null) {
      setText('lyricNow', lines[0].text);
      setText('lyricNext', lines.length > 1 ? `외 ${lines.length - 1}줄 · '가사' 버튼에서 전체 보기` : '');
      return;
    }
    const idx = lyricIndexAt(song, t);
    if (idx < 0) {
      setText('lyricNow', lines[0].text);
      setText('lyricNext', lines.length > 1 ? '다음 · ' + lines[1].text : '');
    } else {
      setText('lyricNow', lines[idx].text);
      setText('lyricNext', idx + 1 < lines.length ? '다음 · ' + lines[idx + 1].text : '— 마지막 소절 —');
    }
    if (idx !== state.lastLyricIdx) {
      state.lastLyricIdx = idx;
      const rows = $('lyricsFull').querySelectorAll('.ly-line[data-i]');
      rows.forEach((row) => row.classList.toggle('cur', parseInt(row.dataset.i, 10) === idx));
      const cur = $('lyricsFull').querySelector('.ly-line.cur');
      if (cur && state.lyricPanelOpen && state.playing) { try { cur.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    }
  }

  // ════════════════════════════════ YOUTUBE ════════════════════════════════
  function ytQuery() {
    const song = state.song;
    if (!song) return '';
    if (song.ytVideoId) return song.ytTitle || 'YouTube 영상';
    return `${song.title || ''} ${song.artist || ''}`.trim();
  }
  function parseYouTubeId(text) {
    const s = String(text || '').trim();
    const m = /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(s);
    return m ? m[1] : null;
  }
  function updateYoutube() {
    $('ytEmbedWrap').classList.add('hidden');
    $('ytEmbedWrap').innerHTML = '';
    const song = state.song;
    const q = ytQuery();
    $('ytOpenBtn').disabled = !q;
    $('ytEmbedToggle').disabled = !q;
    if (song && song.ytVideoId) {
      $('ytOpenBtn').textContent = '▶ YouTube 영상 열기';
      $('ytEmbedToggle').textContent = 'YouTube 영상 보기';
    } else {
      $('ytOpenBtn').textContent = q ? `▶ YouTube에서 '${q.length > 18 ? q.slice(0, 18) + '…' : q}' 보기` : '▶ YouTube에서 보기';
      $('ytEmbedToggle').textContent = 'YouTube 임베드';
    }
  }
  function openYoutube() {
    const song = state.song;
    if (song && song.ytVideoId) {
      window.open('https://www.youtube.com/watch?v=' + encodeURIComponent(song.ytVideoId), '_blank', 'noopener');
      return;
    }
    const q = ytQuery();
    if (!q) { showToast('먼저 노래를 선택해 주세요'); return; }
    window.open('https://www.youtube.com/results?search_query=' + encodeURIComponent(q), '_blank', 'noopener');
  }
  function toggleYoutubeEmbed() {
    const song = state.song;
    const q = ytQuery();
    if (!q && !(song && song.ytVideoId)) { showToast('먼저 노래를 선택해 주세요'); return; }
    const wrap = $('ytEmbedWrap');
    if (!wrap.classList.contains('hidden')) { wrap.classList.add('hidden'); wrap.innerHTML = ''; return; }
    const src = (song && song.ytVideoId)
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(song.ytVideoId)}`
      : `https://www.youtube-nocookie.com/embed?listType=search&list=${encodeURIComponent(q)}`;
    wrap.innerHTML = `<iframe src="${src}" title="YouTube: ${escapeHtml(q)}" allow="encrypted-media; picture-in-picture" allowfullscreen loading="lazy"></iframe>`;
    wrap.classList.remove('hidden');
  }

  // ════════════════════════════════ SEARCH (LRCLIB + iTunes) ════════════════════════════════
  function normKey(s) {
    return String(s || '').toLowerCase()
      .replace(/\(.*?\)|\[.*?\]/g, '')
      .replace(/[^a-z0-9가-힣]/g, '');
  }
  async function fetchJSONTimeout(url, ms) {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), ms || 8000);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(tm); }
  }
  async function searchLrclib(q) {
    const data = await fetchJSONTimeout('https://lrclib.net/api/search?q=' + encodeURIComponent(q), 8000);
    if (!Array.isArray(data)) return [];
    const out = []; const seen = new Set();
    for (const it of data) {
      if (!it || it.instrumental) continue;
      if (!it.syncedLyrics && !it.plainLyrics) continue;
      const title = it.trackName || it.name || '';
      if (!title) continue;
      const key = normKey(title) + '|' + normKey(it.artistName);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        title, artist: it.artistName || '아티스트 미상', album: it.albumName || '',
        duration: it.duration || 0, syncedLyrics: it.syncedLyrics || null, plainLyrics: it.plainLyrics || null,
        origin: 'lrclib'
      });
      if (out.length >= 7) break;
    }
    return out;
  }
  function mapItunes(r) {
    return {
      title: r.trackName || '?', artist: r.artistName || '?', album: r.collectionName || '',
      duration: r.trackTimeMillis ? r.trackTimeMillis / 1000 : 0,
      artwork: r.artworkUrl100 ? r.artworkUrl100.replace('100x100bb', '300x300bb').replace('100x100', '300x300') : '',
      previewUrl: r.previewUrl || '', origin: 'itunes', trackId: r.trackId
    };
  }
  function jsonpItunes(url) {
    return new Promise((resolve) => {
      const cb = '__itunesCb_' + Math.random().toString(36).slice(2);
      const s = document.createElement('script');
      let done = false;
      const finish = (arr) => { if (done) return; done = true; try { delete window[cb]; } catch (e) {} try { s.remove(); } catch (e) {} clearTimeout(tm); resolve(arr || []); };
      window[cb] = (data) => finish(data && data.results ? data.results.map(mapItunes) : []);
      const tm = setTimeout(() => finish([]), 7000);
      s.onerror = () => finish([]);
      s.src = url + '&callback=' + cb;
      document.head.appendChild(s);
    });
  }
  async function searchItunesCountry(q, country) {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&media=music&limit=10` + (country ? `&country=${country}` : '');
    try {
      const data = await fetchJSONTimeout(url, 7000);
      return (data.results || []).map(mapItunes);
    } catch (e) {
      return await jsonpItunes(url);
    }
  }
  // NOTE: the KR storefront returns 0 results for Korean queries (observed live),
  // while US / no-country returns them with playable previewUrl — so prefer US.
  async function searchItunesSmart(q) {
    for (const c of ['US', '']) {
      try { const items = await searchItunesCountry(q, c); if (items.length) return items; } catch (e) { /* try next */ }
    }
    return [];
  }

  function nameNorm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9가-힣]/g, ''); }
  /** pick the iTunes preview most likely to correspond to a lyrics item */
  function pickItunesPreview(list, item) {
    const withP = (list || []).filter((t) => t.previewUrl);
    if (!withP.length) return null;
    const ta = nameNorm(item.artist), tt = nameNorm(item.title);
    let best = withP[0], bs = -999;
    for (const t of withP) {
      let sc = 0;
      const a = nameNorm(t.artist), ti = nameNorm(t.title);
      if (ta && a && (a.includes(ta) || ta.includes(a))) sc += 3;
      if (tt && ti && (ti.includes(tt) || tt.includes(ti))) sc += 3;
      if (/instrumental|karaoke|inst\.|piano|피아노|반주|엠알|mr\b/i.test(t.title) && !/inst/i.test(item.title)) sc -= 4;
      if (t.duration && item.duration && Math.abs(t.duration - item.duration) > 45) sc -= 1;
      if (sc > bs) { bs = sc; best = t; }
    }
    return best;
  }

  function mergeSearch(lrc, itc) {
    const used = new Set(); const out = [];
    for (const l of lrc) {
      let mi = -1;
      const nk = normKey(l.title);
      for (let i = 0; i < itc.length; i++) {
        if (used.has(i)) continue;
        if (normKey(itc[i].title) === nk) { mi = i; break; }
      }
      if (mi < 0) {
        for (let i = 0; i < itc.length; i++) {
          if (used.has(i)) continue;
          const tk = normKey(itc[i].title);
          if (tk.length > 1 && nk.length > 1 && (tk.includes(nk) || nk.includes(tk))) { mi = i; break; }
        }
      }
      let m = null;
      if (mi >= 0) { used.add(mi); m = itc[mi]; }
      out.push({
        title: l.title, artist: l.artist, album: l.album || (m ? m.album : ''),
        duration: l.duration || (m ? m.duration : 0),
        syncedLyrics: l.syncedLyrics, plainLyrics: l.plainLyrics,
        artwork: m ? m.artwork : '', previewUrl: m ? m.previewUrl : '', origin: 'lrclib'
      });
    }
    itc.forEach((t, i) => {
      if (used.has(i)) return;
      out.push({
        title: t.title, artist: t.artist, album: t.album, duration: t.duration,
        syncedLyrics: null, plainLyrics: null, artwork: t.artwork, previewUrl: t.previewUrl, origin: 'itunes'
      });
    });
    return out;
  }

  function parseLrc(text) {
    const out = [];
    if (!text) return out;
    const lines = String(text).split(/\r?\n/);
    const re = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    for (const raw of lines) {
      const stamps = [];
      let m; re.lastIndex = 0;
      while ((m = re.exec(raw)) !== null) {
        const mm = parseInt(m[1], 10), ss = parseInt(m[2], 10);
        let frac = 0;
        if (m[3] != null) frac = parseInt(m[3], 10) / Math.pow(10, m[3].length);
        stamps.push(mm * 60 + ss + frac);
      }
      if (!stamps.length) continue;
      const txt = raw.replace(re, '').replace(/<[^>]+>/g, '').trim();
      if (!txt) continue;
      for (const t of stamps) out.push({ time: t, text: txt });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  function renderSearchResults() {
    const wrap = $('searchResults');    const results = state.search.results || [];
    if (!results.length) { wrap.innerHTML = ''; return; }
    wrap.innerHTML = results.map((r, i) => {
      const thumb = r.artwork ? `<img class="search-thumb" src="${escapeHtml(r.artwork)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<div class="search-thumb">🎵</div>`;
      const badges = [];
      if (r.syncedLyrics) badges.push('<span class="badge cyan">싱크 가사</span>');
      else if (r.plainLyrics) badges.push('<span class="badge">가사</span>');
      if (r.previewUrl) badges.push('<span class="badge green">미리듣기</span>');
      const dur = r.duration ? NC.formatTime(r.duration) : '';
      const selected = state.search.selectedIndex === i ? ' selected' : '';
      return `<button class="search-item${selected}" data-idx="${i}">
        ${thumb}
        <div class="search-info">
          <div class="search-title">${escapeHtml(r.title)}</div>
          <div class="search-artist">${escapeHtml(r.artist)}${r.album ? ' · ' + escapeHtml(r.album) : ''}${dur ? ' · ' + dur : ''}</div>
          <div class="search-badges">${badges.join('')}</div>
        </div>
      </button>`;
    }).join('');
  }

  async function doSearch() {
    const q = $('searchInput').value.trim();
    if (!q) { showToast('검색어를 입력해 주세요'); return; }
    const ytId = parseYouTubeId(q);
    if (ytId) { loadYouTubeSong(ytId, q); return; }
    if (state.search.loading) return;
    state.search.loading = true;
    $('searchBtn').disabled = true;
    setText('searchStatus', `🔎 '${q}' 검색 중…`);
    const [r1, r2] = await Promise.allSettled([searchLrclib(q), searchItunesSmart(q)]);
    const lrc = r1.status === 'fulfilled' ? r1.value : [];
    const itc = r2.status === 'fulfilled' ? r2.value : [];
    const errs = (r1.status === 'rejected' ? 1 : 0) + (r2.status === 'rejected' ? 1 : 0);
    let merged = mergeSearch(lrc, itc);
    // cross-search: LRCLIB rows that still lack an iTunes preview → search by "artist + title"
    const need = merged.filter((x) => !x.previewUrl && (x.syncedLyrics || x.plainLyrics)).slice(0, 4);
    if (need.length) {
      await Promise.all(need.map(async (item) => {
        try {
          let best = pickItunesPreview(await searchItunesSmart(`${item.artist} ${item.title}`.trim()), item);
          if (!best) best = pickItunesPreview(await searchItunesSmart(`${item.title} ${item.artist}`.trim()), item);
          if (best && best.previewUrl) {
            item.previewUrl = best.previewUrl;
            if (!item.artwork) item.artwork = best.artwork || '';
            item.itunesTitle = best.title; item.itunesArtist = best.artist;
          }
        } catch (e) { /* ignore one item */ }
      }));
      // drop iTunes-only duplicate rows whose preview is now attached to a lyrics row
      const lyricPreviews = new Set(merged.filter((x) => (x.syncedLyrics || x.plainLyrics) && x.previewUrl).map((x) => x.previewUrl));
      const seenPreview = new Set();
      merged = merged.filter((x) => {
        const isLyric = !!(x.syncedLyrics || x.plainLyrics);
        if (!isLyric && x.previewUrl && lyricPreviews.has(x.previewUrl)) return false;
        if (x.previewUrl) { if (seenPreview.has(x.previewUrl)) return false; seenPreview.add(x.previewUrl); }
        return true;
      });
    }
    state.search.results = merged;
    state.search.selectedIndex = -1;
    state.search.loading = false;
    $('searchBtn').disabled = false;
    if (!state.search.results.length) {
      setText('searchStatus', errs === 2 ? '검색 서버에 연결할 수 없어요. 네트워크를 확인하거나 내 음원 파일을 올려주세요.' : `'${q}' 검색 결과가 없어요. 다른 검색어로 시도해 보세요.`);
    } else {
      setText('searchStatus', `검색 결과 ${state.search.results.length}개 · 곡을 누르면 가사·미리듣기가 표시돼요`);
    }
    renderSearchResults();
  }

  function selectSearchResult(item, idx) {
    state.search.selectedItem = item;
    state.search.selectedIndex = idx;
    renderSearchResults();
    // invalidate any in-flight preview analysis of a previously selected result
    if (state.previewToken) state.previewToken.cancelled = true;
    let lrcLines = [];
    if (item.syncedLyrics) lrcLines = parseLrc(item.syncedLyrics);
    let lines = lrcLines.slice();
    if (!lines.length && item.plainLyrics) {
      lines = item.plainLyrics.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((text) => ({ text }));
    }
    let fullDuration = item.duration || 0;
    if (!fullDuration && lrcLines.length) fullDuration = lrcLines[lrcLines.length - 1].time + 6;
    if (!fullDuration) fullDuration = 180;
    const hasPreview = !!item.previewUrl;
    const song = {
      id: 'search:' + NC.Util.uid(),
      source: 'search',
      title: item.title, artist: item.artist,
      emoji: '🔎', duration: fullDuration,
      notes: [], lines, timed: lrcLines.length > 0 && !hasPreview,
      lrcLines, fullDuration,
      plainLyrics: item.plainLyrics || null,
      previewUrl: item.previewUrl || '', artwork: item.artwork || '', album: item.album || '',
      baseRootPc: null, audioBuffer: null, builtinId: null,
      previewMode: false, previewLoading: hasPreview, previewLoaded: false, previewError: null
    };
    setCurrentSong(song);
    renderSearchSongActions(item);
    if (hasPreview) {
      showToast(`'${item.title}' 30초 미리듣기 음원을 받아 박자·음정을 분석 중이에요…`);
      autoAnalyzePreview(song, item);
    } else {
      showToast(`'${item.title}' 불러옴 — 미리듣기 음원이 없어 '내 파일 올리기'로 음원을 올려주세요`);
    }
  }

  function updatePreviewStatus(song, text) {
    if (state.song !== song) return;
    const el = $('previewStatus');
    if (el) el.textContent = text;
    const pn = $('previewNote');
    if (pn && song.previewLoading) pn.textContent = text.indexOf('🎧') === 0 ? text : '🎧 ' + text;
  }

  /** Auto-download the iTunes 30-second preview, decode it, then analyze BPM + melody. */
  async function autoAnalyzePreview(song, item) {
    const token = { cancelled: false };
    state.previewToken = token;
    try {
      updatePreviewStatus(song, '🎧 30초 미리듣기 음원 다운로드 중…');
      const a = await ensureCtx();
      const resp = await fetch(item.previewUrl, { mode: 'cors' });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const arr = await resp.arrayBuffer();
      if (token.cancelled || state.song !== song) return;
      let audioBuffer;
      try { audioBuffer = await a.ctx.decodeAudioData(arr); } catch (e) { throw new Error('decode'); }
      if (token.cancelled || state.song !== song) return;
      updatePreviewStatus(song, '🎧 30초 미리듣기 분석 중… 0%');
      const res = await AN.analyzeAudioBuffer(audioBuffer, {
        token,
        onProgress: (p) => { if (!token.cancelled) updatePreviewStatus(song, `🎧 30초 미리듣기 분석 중… ${Math.round(p * 100)}%`); }
      });
      if (token.cancelled || state.song !== song) return;
      song.audioBuffer = audioBuffer;
      song.duration = audioBuffer.duration;
      song.notes = res.notes;
      song.bpm = res.bpm; song.beats = res.beats || []; song.beatConfidence = res.beatConfidence;
      song.analysis = res.stats;
      song.previewMode = true; song.previewLoading = false; song.previewLoaded = true; song.previewError = null;
      song.timed = false; // LRC timings belong to the full song, not the 30s highlight
      song.lines = (song.lrcLines && song.lrcLines.length) ? song.lrcLines : (song.lines || []);
      song._beatGrid = undefined;
      // refresh the stage UI for the now-playable song
      state.duration = song.duration;
      state.rollRange = computeRollRange(song, state.keyShift);
      $('songSourceBadge').textContent = songSourceLabel(song);
      $('songDuration').textContent = NC.formatTime(song.duration);
      $('timeTotal').textContent = NC.formatTime(song.duration);
      updateBpmBadge();
      $('rollEmpty').classList.toggle('hidden', !!(song.notes && song.notes.length));
      if (!song.notes.length) $('rollEmpty').textContent = '이 30초 구간에서는 멜로디를 충분히 찾지 못했어요 — 내 파일 올리기로 풀곡을 올려보세요';
      const pn = $('previewNote');
      if (pn) {
        pn.classList.remove('hidden');
        pn.textContent = `🎧 iTunes 30초 미리듣기(하이라이트) 구간 자동 분석 완료 · ${song.bpm ? '♩ ' + (Math.round(song.bpm * 10) / 10) + ' BPM' : 'BPM 미검출'} · 음표 ${song.notes.length}개 · 키 조절·가이드·채점 모두 이 30초 기준 (풀곡은 "내 파일 올리기")`;
      }
      renderAllFinder();
      renderSearchSongActions(item);
      updatePracticeUI(state.playOffset, state.mic.lastPitch || { voiced: false });
      if (state.tab === 'practice') resizeCanvas();
      if (song.notes.length < 3) showToast('30초 미리듣기에서 멜로디를 거의 찾지 못했어요. 내 파일 올리기로 풀곡을 올려보세요');
      else showToast(`🎵 '${song.title}' 분석 완료! ${song.bpm ? 'BPM ' + Math.round(song.bpm) + ' · ' : ''}음표 ${song.notes.length}개 — 바로 부르고 채점받으세요`);
    } catch (err) {
      if (token.cancelled || state.song !== song) return;
      song.previewLoading = false; song.previewLoaded = false; song.previewError = (err && err.message) || 'error';
      renderSearchSongActions(item);
      updatePreviewStatus(song, '⚠️ 미리듣기 음원을 받아 분석하지 못했어요. 아래 미리듣기 또는 "내 파일 올리기"를 이용해 주세요.');
      showToast('미리듣기 음원을 불러오지 못했어요. 내 파일 올리기로 풀곡을 올려주세요');
    }
  }

  /** YouTube URL pasted in the search box → lightweight reference-only song with embed */
  function loadYouTubeSong(videoId, rawUrl) {
    const song = {
      id: 'yt:' + videoId, source: 'youtube', builtinId: null,
      title: 'YouTube 영상', artist: 'YouTube URL', emoji: '▶️',
      duration: 0, notes: [], lines: [], timed: false, plainLyrics: null,
      baseRootPc: null, audioBuffer: null, ytVideoId: videoId, ytTitle: rawUrl
    };
    state.search.results = []; state.search.selectedIndex = -1;
    renderSearchResults();
    setText('searchStatus', 'YouTube URL을 불러왔어요 — 영상은 보기·듣기 참고용이며, 음정 분석·키 조절·채점은 불가능해요.');
    setCurrentSong(song);
    renderSearchSongActions(null);
    toggleYoutubeEmbed();
    showToast('YouTube 영상 불러옴 · 듣기 참고용 (음정 분석 불가)');
  }

  function renderSearchSongActions(item) {
    const wrap = $('searchSongActions');
    if (!item) { wrap.classList.add('hidden'); wrap.innerHTML = ''; return; }
    const song = state.song;
    wrap.classList.remove('hidden');
    let statusHtml = '';
    let extra = '';
    if (song && song.previewMode) {
      const bpmTxt = song.bpm ? ` · ♩ ${Math.round(song.bpm * 10) / 10} BPM` : '';
      statusHtml = `<div id="previewStatus" class="preview-status ok">✅ 30초 미리듣기 자동 분석 완료 · 음표 ${song.notes.length}개${bpmTxt} — 아래 노래 연습에서 바로 부르고 채점하세요!</div>`;
    } else if (song && song.source === 'search' && song.audioBuffer && !song.previewMode) {
      statusHtml = `<div id="previewStatus" class="preview-status ok">✅ 내 풀곡 음원 분석 완료 · 음표 ${song.notes.length}개${song.bpm ? ' · ♩ ' + (Math.round(song.bpm * 10) / 10) + ' BPM' : ''} — 아래에서 바로 부르고 채점하세요!</div>`;
    } else if (song && song.previewLoading) {
      statusHtml = `<div id="previewStatus" class="preview-status">🎧 30초 미리듣기 음원을 받아 박자·음정을 분석 중…</div>`;
    } else if (song && song.previewError) {
      statusHtml = `<div id="previewStatus" class="preview-status err">⚠️ 미리듣기 음원을 불러오지 못했어요. 아래 미리듣기나 '내 파일 올리기'를 이용해 주세요.</div>`;
      extra = `<div><div class="small dim" style="margin-bottom:4px">🎧 iTunes 30초 미리듣기 (듣기 전용)</div><audio controls preload="none" src="${escapeHtml(item.previewUrl)}"></audio></div>`;
    } else if (!item.previewUrl) {
      statusHtml = `<div id="previewStatus" class="preview-status dim">이 곡은 미리듣기 음원이 없어요 — '내 파일 올리기'로 음원을 올려주세요.</div>`;
    }
    wrap.innerHTML = `
      ${statusHtml}
      <div class="row">
        <button id="attachAudioBtn" class="btn ghost small" style="flex:1">📁 내 파일 올리기 (풀곡용)</button>
        <button id="ytFromSearchBtn" class="btn ghost small">▶ YouTube에서 듣기</button>
      </div>
      ${extra}
      <div class="small dim">🎧 검색한 곡은 iTunes 30초 미리듣기(하이라이트) 음원을 자동으로 받아 박자(BPM)·음정을 분석해요. 가사 타이밍은 원곡 기준이라 30초 구간과는 맞지 않을 수 있고, 풀곡으로 부르려면 '내 파일 올리기'로 같은 곡 파일을 올려주세요.</div>`;
    $('attachAudioBtn').addEventListener('click', () => $('attachFileInput').click());
    $('ytFromSearchBtn').addEventListener('click', openYoutube);
    if (song && song.previewLoading) {
      updatePreviewStatus(song, '🎧 30초 미리듣기 음원을 받아 박자·음정을 분석 중…');
    }
  }

  // ════════════════════════════════ FILE UPLOAD / ANALYSIS ════════════════════════════════
  async function handleFile(file, attach) {
    if (!file) return;
    const st = $('uploadStatus');
    try {
      st.textContent = `⏳ '${file.name}' 디코딩 중…`;
      const a = await ensureCtx();
      const arr = await file.arrayBuffer();
      let audioBuffer;
      try {
        audioBuffer = await a.ctx.decodeAudioData(arr);
      } catch (e) {
        st.textContent = `❌ '${file.name}' 파일을 디코딩할 수 없어요. MP3·M4A·WAV·OGG 파일인지 확인해 주세요.`;
        return;
      }
      if (state.uploadToken) state.uploadToken.cancelled = true;
      const token = { cancelled: false };
      state.uploadToken = token;
      st.textContent = `🔍 '${file.name}' 멜로디 분석 중… 0%`;
      const res = await AN.analyzeAudioBuffer(audioBuffer, {
        token,
        onProgress: (p) => { if (token === state.uploadToken) st.textContent = `🔍 '${file.name}' 멜로디 분석 중… ${Math.round(p * 100)}%`; }
      });
      if (token.cancelled) return;

      const baseSong = (attach && state.song && state.song.source === 'search') ? state.song : null;
      let song;
      if (baseSong) {
        const lrcLines = baseSong.lrcLines || [];
        song = Object.assign({}, baseSong, {
          audioBuffer, duration: audioBuffer.duration, notes: res.notes,
          bpm: res.bpm, beats: res.beats || [], beatConfidence: res.beatConfidence,
          analysis: res.stats,
          previewMode: false, previewLoading: false, previewLoaded: false, previewError: null,
          timed: lrcLines.length > 0,
          lines: lrcLines.length ? lrcLines : baseSong.lines
        });
        song._beatGrid = undefined;
      } else {
        const baseName = file.name.replace(/\.[^.]+$/, '');
        song = {
          id: 'upload:' + NC.Util.uid(), source: 'upload', builtinId: null,
          title: baseName, artist: '내 음원', emoji: '🎧',
          duration: audioBuffer.duration, audioBuffer, notes: res.notes,
          bpm: res.bpm, beats: res.beats || [], beatConfidence: res.beatConfidence,
          lines: [], timed: false, plainLyrics: null, baseRootPc: null,
          previewUrl: '', fileInfo: { name: file.name, size: file.size }, analysis: res.stats
        };
      }
      // attaching a full file to a searched song stops any preview analysis in flight
      if (state.previewToken) state.previewToken.cancelled = true;
      setCurrentSong(song);
      if (baseSong) renderSearchSongActions(state.search.selectedItem);
      if (res.notes.length < 3) {
        st.textContent = `⚠️ '${file.name}'에서 멜로디를 충분히 찾지 못했어요 (${res.notes.length}개). 다른 곡이나 내장곡을 이용해 주세요.`;
        showToast('멜로디를 거의 찾지 못했어요. 다른 음원을 시도해 주세요');
      } else {
        const mn = res.stats.minMidi != null ? NC.midiToName(res.stats.minMidi) : '—';
        const mx = res.stats.maxMidi != null ? NC.midiToName(res.stats.maxMidi) : '—';
        const bpmTxt = res.bpm ? ` · ♩ ${Math.round(res.bpm * 10) / 10} BPM` : '';
        st.textContent = `✅ '${file.name}' 분석 완료 · 음표 ${res.notes.length}개 · 음역 ${mn}~${mx}${bpmTxt} · ${NC.formatTime(audioBuffer.duration)}`;
        showToast(`🎵 '${song.title}' 분석 완료! 이제 부르면서 연습해 보세요`);
      }
    } catch (err) {
      console.error(err);
      st.textContent = `❌ 분석 중 문제가 생겼어요: ${err && err.message ? err.message : err}`;
    } finally {
      $('fileInput').value = '';
      $('attachFileInput').value = '';
    }
  }

  // ════════════════════════════════ CANVAS PIANO ROLL ════════════════════════════════
  function resizeCanvas() {
    const c = $('rollCanvas');
    if (!c) return;
    const rect = c.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width), h = Math.round(rect.height);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
    state.canvasDpr = dpr; state.canvasCss = { w, h };
  }

  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function drawRoll(t, pitch) {
    const c = $('rollCanvas');
    const ctx = c.getContext('2d');
    const dpr = state.canvasDpr;
    const W = state.canvasCss.w, H = state.canvasCss.h;
    if (W < 10) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // background
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, '#0b1124'); bg.addColorStop(1, '#080d1b');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

    const song = state.song;
    const notes = (song && song.notes) || [];
    const shift = state.keyShift;
    const range = state.rollRange;
    const lo = range.lo, hi = range.hi;
    const padL = 34, padR = 8, padT = 10, padB = 8;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const yOf = (m) => padT + plotH - ((m - lo) / (hi - lo)) * plotH;

    // horizontal pitch grid
    for (let m = lo; m <= hi; m++) {
      const y = Math.round(yOf(m)) + 0.5;
      const pc = NC.mod(m, 12);
      if (pc === 0) {
        ctx.strokeStyle = 'rgba(124, 92, 255, 0.32)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
        ctx.fillStyle = '#7c8ab5';
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillText(NC.midiToName(m), padL - 5, y);
      } else if (pc === 7) {
        ctx.strokeStyle = 'rgba(255,255,255,0.07)';
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      }
    }

    if (!notes.length) return;

    // time window
    const winSec = W < 420 ? 6.5 : 8.5;
    const lead = 0.3 * winSec;
    const t0 = t - lead;
    const xOf = (tt) => padL + ((tt - t0) / winSec) * plotW;

    // vertical beat grid (bar lines stronger every beatsPerBar beats)
    const grid = getBeatGrid(song);
    if (grid && grid.beats && grid.beats.length) {
      const bpb = grid.beatsPerBar || 4;
      const beats = grid.beats;
      for (let k = 0; k < beats.length; k++) {
        const bt = beats[k];
        if (bt < t0 - 0.05) continue;
        if (bt > t0 + winSec + 0.05) break;
        const bx = Math.round(xOf(bt)) + 0.5;
        if (bx < padL || bx > W - padR) continue;
        const isBar = (k % bpb) === 0;
        ctx.strokeStyle = isBar ? 'rgba(148, 163, 184, 0.30)' : 'rgba(148, 163, 184, 0.10)';
        ctx.lineWidth = isBar ? 1.3 : 1;
        ctx.beginPath(); ctx.moveTo(bx, padT); ctx.lineTo(bx, H - padB); ctx.stroke();
        if (isBar) {
          ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
          ctx.font = '700 9px system-ui, sans-serif';
          ctx.textAlign = 'left'; ctx.textBaseline = 'top';
          const barNo = Math.floor(k / bpb) + 1;
          if (bx < W - padR - 16) ctx.fillText(String(barNo), bx + 2, padT + 1);
        }
      }
    }
    const semis = hi - lo;
    const rowH = plotH / semis;
    const barH = Math.max(8, Math.min(18, rowH * 0.95));
    const s = state.session;

    // index hint for visible notes
    for (let i = 0; i < notes.length; i++) {
      const nt = notes[i];
      if (nt.end < t0 - 0.1) continue;
      if (nt.start > t0 + winSec + 0.1) break;
      const m = nt.midi + shift;
      const x1 = xOf(nt.start), x2 = xOf(nt.end);
      const y = yOf(m);
      const w = Math.max(4, x2 - x1);
      const active = state.playing && t >= nt.start && t <= nt.end;
      const past = nt.end < t;
      // color by evaluation or upcoming
      let fill, stroke;
      const ev = s ? s.noteEval.get(i) : null;
      if (ev) {
        if (ev.ratio >= 0.7) fill = 'rgba(52, 211, 153, 0.92)';
        else if (ev.ratio >= 0.4) fill = 'rgba(251, 191, 36, 0.92)';
        else if (ev.voiced === 0) fill = 'rgba(100, 116, 145, 0.45)';
        else fill = 'rgba(248, 113, 113, 0.85)';
        stroke = 'rgba(255,255,255,0.18)';
      } else if (past) {
        fill = 'rgba(100, 116, 145, 0.42)';
        stroke = 'rgba(255,255,255,0.10)';
      } else if (active) {
        const g = ctx.createLinearGradient(x1, 0, x2, 0);
        g.addColorStop(0, '#9b83ff'); g.addColorStop(1, '#3ee0f5');
        fill = g; stroke = 'rgba(255,255,255,0.85)';
      } else {
        const g = ctx.createLinearGradient(x1, 0, x2, 0);
        g.addColorStop(0, 'rgba(124, 92, 255, 0.78)'); g.addColorStop(1, 'rgba(34, 211, 238, 0.72)');
        fill = g; stroke = 'rgba(255,255,255,0.16)';
      }
      if (active) { ctx.save(); ctx.shadowColor = 'rgba(34,211,238,0.8)'; ctx.shadowBlur = 12; }
      rr(ctx, x1, y - barH / 2, w, barH, barH / 2.6);
      ctx.fillStyle = fill; ctx.fill();
      ctx.lineWidth = active ? 1.7 : 1;
      ctx.strokeStyle = stroke; ctx.stroke();
      if (active) ctx.restore();
      // note label
      if (w >= 26 && barH >= 10) {
        ctx.fillStyle = active ? '#0c1224' : 'rgba(10,14,28,0.72)';
        ctx.font = '800 ' + Math.min(11, Math.floor(barH * 0.72)) + 'px system-ui, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(NC.midiToKoNoOct(m), x1 + w / 2, y + 0.5);
      }
    }

    // mic pitch trail
    const trail = state.trail;
    if (trail.length && state.playing) {
      ctx.lineWidth = 2.6; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      let prev = null;
      for (let i = 0; i < trail.length; i++) {
        const pt = trail[i];
        if (!pt.voiced) { prev = null; continue; }
        const x = xOf(pt.t), y = yOf(clamp(pt.midi, lo, hi));
        if (x < padL - 12 || x > W + 12) { prev = { x, y }; continue; }
        if (prev) {
          ctx.strokeStyle = pt.color;
          ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(x, y); ctx.stroke();
        }
        prev = { x, y };
      }
    }

    // playhead (x = t)
    const px = xOf(t);
    if (px >= padL - 2 && px <= W) {
      ctx.save();
      ctx.shadowColor = 'rgba(255,255,255,0.75)'; ctx.shadowBlur = 8;
      ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, padT - 4); ctx.lineTo(px, H - padB); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(px, padT - 4, 3.4, 0, Math.PI * 2); ctx.fill();
    }

    // current pitch dot
    if (state.playing && micLive() && pitch && pitch.voiced) {
      const y = yOf(clamp(pitch.midi, lo, hi));
      let dotColor = '#22d3ee';
      for (let i = 0; i < notes.length; i++) {
        const nt = notes[i];
        if (nt.start <= t && t <= nt.end) {
          const c = (pitch.midi - (nt.midi + shift)) * 100;
          dotColor = Math.abs(c) <= 50 ? '#34d399' : (c > 0 ? '#fbbf24' : '#60a5fa');
          break;
        }
      }
      ctx.save();
      ctx.shadowColor = dotColor; ctx.shadowBlur = 14;
      ctx.fillStyle = dotColor;
      ctx.beginPath(); ctx.arc(px, y, 6.5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.arc(px, y, 6.5, 0, Math.PI * 2); ctx.stroke();
    }
  }

  // ════════════════════════════════ PRACTICE UI ════════════════════════════════
  function findActiveNote(notes, t) {
    if (!notes || !notes.length) return null;
    let p = state.uiPtr | 0;
    if (p >= notes.length || (p > 0 && notes[p - 1].start > t)) p = 0;
    while (p < notes.length && notes[p].end < t) p++;
    state.uiPtr = p;
    if (p < notes.length && notes[p].start <= t && t <= notes[p].end) return { note: notes[p], idx: p };
    return null;
  }

  function updatePracticeUI(t, pitch) {
    const song = state.song;
    const dur = state.duration || 0;
    const micOn = micLive();
    setText('timeNow', NC.formatTime(clamp(t, 0, dur)));
    if (!state.seeking) {
      const v = dur > 0 ? Math.round(clamp(t, 0, dur) / dur * 1000) : 0;
      const sb = $('seekBar');
      if (Math.abs(parseInt(sb.value, 10) - v) > 1) sb.value = v;
    }
    const notes = (song && song.notes) || [];
    const active = song && canPlay(song) ? findActiveNote(notes, t) : null;
    const shift = state.keyShift;

    // feedback badge
    let fbCls = 'dim', fbText = '대기';
    let centsVal = null;
    if (!song || !canPlay(song)) {
      fbText = song ? '멜로디 없음' : '노래를 골라주세요';
    } else if (!state.playing) {
      fbText = state.playOffset > 0.05 ? '일시정지 ⏸' : '▶ 을 눌러 시작';
    } else if (!micOn) {
      fbText = '🎤 마이크를 켜면 채점돼요';
    } else if (!active) {
      fbText = '쉬는 구간 ☕';
    } else if (!pitch || !pitch.voiced) {
      fbText = '🎙️ 소리를 내주세요';
    } else {
      const c = (pitch.midi - (active.note.midi + shift)) * 100;
      centsVal = c;
      if (Math.abs(c) <= 20) { fbText = '정확! 🎯'; fbCls = 'good'; }
      else if (Math.abs(c) <= 50) { fbText = `좋아요 ${signed(c)}¢`; fbCls = 'good'; }
      else if (c > 0) { fbText = `높아요 +${Math.round(c)}¢`; fbCls = 'warn'; }
      else { fbText = `낮아요 −${Math.abs(Math.round(c))}¢`; fbCls = 'low'; }
    }
    const fbEl = $('feedbackBadge');
    setClass(fbEl, 'feedback-badge ' + fbCls);
    setText('feedbackBadge', fbText);

    // HUD
    const noteEl = $('hudNote'), tgtEl = $('hudTarget'), centsEl = $('hudCents'), accEl = $('hudAcc'), comboEl = $('hudCombo');
    if (micOn && pitch && pitch.voiced) {
      setText('hudNote', `${NC.midiToKo(pitch.midi)} ${NC.midiToName(pitch.midi)}`);
    } else setText('hudNote', '—');
    if (active) {
      const tm = active.note.midi + shift;
      setText('hudTarget', `${NC.midiToKo(tm)} ${NC.midiToName(tm)}`);
    } else setText('hudTarget', '—');
    if (centsVal != null) {
      setText('hudCents', signed(centsVal) + '¢');
      setClass(centsEl, 'hud-val' + (Math.abs(centsVal) <= 50 ? ' good' : centsVal > 0 ? ' warn' : ' low'));
    } else { setText('hudCents', '—'); setClass(centsEl, 'hud-val'); }
    const s = state.session;
    if (s && s.activeFrames > 0) setText('hudAcc', Math.round((s.goodFrames / s.activeFrames) * 100) + '%');
    else setText('hudAcc', '—');
    setText('hudCombo', String(s ? s.combo : 0));
    setClass(comboEl, 'hud-val' + (s && s.combo >= 3 ? ' good' : ''));

    // lyrics
    updateLyricsLive(t);

    // play hint
    let hint = '';
    if (!song) hint = '내장곡을 고르거나, 검색·업로드로 노래를 불러오세요';
    else if (!canPlay(song)) hint = song.source === 'search' ? "가사·미리듣기로 확인하거나 '이 곡 음원 파일 올려서 분석'을 눌러 채점하세요" : '이 곡은 멜로디 정보가 없어요';
    else if (!micOn) hint = '🎤 마이크를 켜고 ▶ 를 누르면 실시간으로 채점돼요';
    else if (state.playing) hint = '내 목소리 음정이 목표 바 위에 궤적으로 그려져요 — 🏁 를 누르면 종료하고 채점';
    else hint = '준비됐어요! ▶ 를 누르고 노래를 불러보세요';
    setText('playHint', hint);
  }

  // ════════════════════════════════ DOREMI TAB ════════════════════════════════
  function doremiBase() { return (state.doremi.octave + 1) * 12; }
  function doremiKeyMidi(idx) { return doremiBase() + NC.DO_RE_MI_OFFSETS[idx]; }

  function renderKeyboard() {
    const kb = $('keyboard');
    const ch = state.doremi.challenge;
    const base = doremiBase();
    let html = '';
    for (let i = 0; i < 8; i++) {
      const midi = base + NC.DO_RE_MI_OFFSETS[i];
      const cls = ['piano-key'];
      if (ch.active && !ch.finished) {
        if (i < ch.idx) cls.push('done');
        else if (i === ch.idx) cls.push('cur');
      } else if (state.doremi.targetMidi === midi) cls.push('target');
      const check = (ch.active && i < ch.idx) ? '<span class="k-check">✓</span>' : '';
      html += `<button class="${cls.join(' ')}" data-key="${i}" data-midi="${midi}">
        ${check}<span class="k-name">${NC.DO_RE_MI_KO[i]}</span>
        <span class="k-sub">${NC.midiToName(midi)}</span>
        <span class="k-freq">${NC.midiToFreq(midi).toFixed(1)}Hz</span>
      </button>`;
    }
    kb.innerHTML = html;
    document.querySelectorAll('#octaveSeg .seg-btn').forEach((b) => {
      b.classList.toggle('active', parseInt(b.dataset.oct, 10) === state.doremi.octave);
    });
    renderChallengeSteps();
    // keep the active/target key visible when the keyboard scrolls horizontally on narrow phones
    const focusIdx = (ch.active && !ch.finished) ? ch.idx : (state.doremi.targetMidi != null ? NC.DO_RE_MI_OFFSETS.indexOf(state.doremi.targetMidi - base) : -1);
    if (focusIdx >= 0) {
      const keyEl = kb.querySelector(`.piano-key[data-key="${focusIdx}"]`);
      if (keyEl && kb.scrollWidth > kb.clientWidth + 4) {
        const targetLeft = keyEl.offsetLeft - (kb.clientWidth - keyEl.offsetWidth) / 2;
        try { kb.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' }); } catch (e) { kb.scrollLeft = Math.max(0, targetLeft); }
      }
    }
  }

  function renderChallengeSteps() {
    const ch = state.doremi.challenge;
    const base = doremiBase();
    let html = '';
    for (let i = 0; i < 8; i++) {
      let cls = 'ch-step';
      if (ch.active) { if (i < ch.idx) cls += ' done'; else if (i === ch.idx && !ch.finished) cls += ' cur'; }
      const midi = base + NC.DO_RE_MI_OFFSETS[i];
      html += `<div class="${cls}">${NC.DO_RE_MI_KO[i]}<span class="ch-sub">${NC.midiToName(midi)}</span></div>`;
    }
    $('challengeSteps').innerHTML = html;
    setText('challengeProgress', `${ch.active ? ch.idx : 0} / 8`);
  }

  async function tunerKeyClick(idx) {
    await ensureCtx();
    const midi = doremiKeyMidi(idx);
    playRefTone(midi, 1.0, 'triangle', 0.4);
    // brief press animation
    const el = document.querySelector(`#keyboard .piano-key[data-key="${idx}"]`);
    if (el) { el.classList.add('pressed'); setTimeout(() => el.classList.remove('pressed'), 170); }
    const ch = state.doremi.challenge;
    if (ch.active && !ch.finished) return; // challenge drives the target
    state.doremi.targetMidi = midi;
    state.doremi.needlePct = 50;
    renderKeyboard();
    $('tunerTargetName').textContent = `${NC.midiToKo(midi)} (${NC.midiToName(midi)})`;
    $('tunerTargetSub').textContent = `${NC.midiToFreq(midi).toFixed(1)} Hz · 기준음을 재생했어요`;
  }

  function currentTunerTarget() {
    const ch = state.doremi.challenge;
    if (ch.active && !ch.finished) return doremiKeyMidi(ch.idx);
    return state.doremi.targetMidi;
  }

  function updateTuner(dt, pitch) {
    const micOn = micLive();
    const target = currentTunerTarget();
    const ch = state.doremi.challenge;
    const needle = $('tunerNeedle'), centsEl = $('tunerCents'), statusEl = $('tunerStatus'), detectedEl = $('tunerDetected');
    const vuFill = $('vuFill'), vuText = $('vuText');

    // VU meter (always)
    const rmsDb = pitch && pitch.rmsDb != null ? pitch.rmsDb : -120;
    const vuPct = clamp(((rmsDb + 60) / 60) * 100, 0, 100);
    vuFill.style.width = vuPct.toFixed(0) + '%';
    setText('vuText', micOn ? (pitch && pitch.voiced ? `${rmsDb.toFixed(0)} dB · 소리 감지됨` : `${Math.round(Math.max(-99, rmsDb))} dB`) : '입력 없음');

    if (target == null) {
      $('tunerTargetName').textContent = ch.active && ch.finished ? '챌린지 완료! 🎉' : '건반을 눌러주세요';
      $('tunerTargetSub').textContent = ch.active && !ch.finished ? '챌린지 음을 따라 불러보세요' : '';
      needle.style.left = '50%'; setClass(needle, 'gauge-needle');
      setText('tunerCents', '—'); setClass(centsEl, 'tuner-cents');
      setText('tunerStatus', micOn ? '건반(도~도)을 눌러 기준음을 들어보세요' : '마이크를 켜고 건반을 눌러보세요');
      setClass(statusEl, 'tuner-status');
      setText('tunerDetected', micOn && pitch && pitch.voiced ? `감지된 음: ${NC.midiToKo(pitch.midi)} (${NC.midiToName(pitch.midi)}) · ${pitch.freq.toFixed(1)}Hz` : '감지된 음: —');
      return;
    }
    const tm = target;
    $('tunerTargetName').textContent = `${NC.midiToKo(tm)} (${NC.midiToName(tm)})`;
    $('tunerTargetSub').textContent = `${NC.midiToFreq(tm).toFixed(1)} Hz · ${ch.active && !ch.finished ? `챌린지 ${ch.idx + 1}/8` : '건반 클릭으로 다시 듣기'}`;

    if (!micOn) {
      needle.style.left = '50%'; setClass(needle, 'gauge-needle');
      setText('tunerCents', '—'); setClass(centsEl, 'tuner-cents');
      setText('tunerStatus', '🎤 위쪽 마이크 버튼을 눌러 켜주세요'); setClass(statusEl, 'tuner-status');
      setText('tunerDetected', '감지된 음: —');
      return;
    }
    if (!pitch || !pitch.voiced) {
      const decay = state.doremi.needlePct + (50 - state.doremi.needlePct) * 0.12;
      state.doremi.needlePct = decay;
      needle.style.left = decay.toFixed(1) + '%'; setClass(needle, 'gauge-needle');
      setText('tunerCents', '—'); setClass(centsEl, 'tuner-cents');
      setText('tunerStatus', '🎙️ 소리를 내주세요 (기준 음을 들어보세요)'); setClass(statusEl, 'tuner-status');
      setText('tunerDetected', '감지된 음: —');
      if (ch.active && !ch.finished) { ch.hold = Math.max(0, ch.hold - dt * 1.5); updateChallengeHoldUI(); }
      return;
    }

    const cents = (pitch.midi - tm) * 100;
    const pct = 50 + clamp(cents, -50, 50) / 50 * 46;
    state.doremi.needlePct += (pct - state.doremi.needlePct) * 0.3;
    needle.style.left = state.doremi.needlePct.toFixed(1) + '%';
    const ac = Math.abs(cents);
    let cls, stCls, status;
    if (ac <= 20) { cls = 'good'; stCls = 'good'; status = '정확해요! 🎯'; }
    else if (ac <= 50) { cls = 'warn'; stCls = 'warn'; status = cents > 0 ? `조금 높아요 ${signed(cents)}¢` : `조금 낮아요 ${signed(cents)}¢`; }
    else if (ac <= 100) { cls = 'bad'; stCls = 'bad'; status = cents > 0 ? `높아요 ${signed(cents)}¢` : `낮아요 ${signed(cents)}¢`; }
    else {
      cls = 'bad'; stCls = 'bad';
      const diff = pitch.midi - tm;
      status = `${diff > 0 ? '높아요' : '낮아요'} — 다른 음이에요 (${NC.midiToKo(pitch.midi)} 감지)`;
    }
    setClass(needle, 'gauge-needle ' + cls);
    setText('tunerCents', signed(cents) + '¢'); setClass(centsEl, 'tuner-cents ' + cls);
    setText('tunerStatus', status); setClass(statusEl, 'tuner-status ' + stCls);
    setText('tunerDetected', `감지된 음: ${NC.midiToKo(pitch.midi)} (${NC.midiToName(pitch.midi)}) · ${pitch.freq.toFixed(1)}Hz`);

    // ── challenge hold logic ──
    if (ch.active && !ch.finished) {
      if (ac <= 50) {
        ch.hold += dt;
        ch.stepCents.push(cents);
        if (ch.hold >= 0.7) {
          const avg = ch.stepCents.length ? ch.stepCents.reduce((a, b) => a + b, 0) / ch.stepCents.length : 0;
          ch.done.push({ midi: tm, avgCents: avg });
          ch.results.push(avg);
          ch.idx++;
          ch.hold = 0; ch.stepCents = [];
          if (ch.idx >= 8) finishChallenge();
          else { playChime('ok'); renderKeyboard(); }
        }
      } else {
        ch.hold = Math.max(0, ch.hold - dt * 1.5);
      }
      updateChallengeHoldUI();
    }
  }

  function updateChallengeHoldUI() {
    const ch = state.doremi.challenge;
    $('challengeHoldFill').style.width = ch.active && !ch.finished ? clamp((ch.hold / 0.7) * 100, 0, 100).toFixed(0) + '%' : '0%';
  }

  function startChallenge() {
    const ch = state.doremi.challenge;
    ch.active = true; ch.finished = false; ch.idx = 0; ch.hold = 0; ch.done = []; ch.results = []; ch.stepCents = [];
    ch.startTs = Date.now();
    state.doremi.targetMidi = null;
    $('challengeResult').classList.add('hidden');
    $('challengeResult').innerHTML = '';
    $('challengeStart').textContent = '↻ 다시 시작';
    playChime('done');
    renderKeyboard();
    updateChallengeHoldUI();
    showToast(`챌린지 시작! ${NC.DO_RE_MI_KO[0]}(${NC.midiToName(doremiKeyMidi(0))})부터 차례로 불러보세요`);
  }
  function resetChallenge() {
    const ch = state.doremi.challenge;
    ch.active = false; ch.finished = false; ch.idx = 0; ch.hold = 0; ch.done = []; ch.results = []; ch.stepCents = [];
    $('challengeStart').textContent = '▶ 챌린지 시작';
    $('challengeResult').classList.add('hidden');
    renderKeyboard();
    updateChallengeHoldUI();
  }

  function finishChallenge() {
    const ch = state.doremi.challenge;
    ch.finished = true;
    const abs = ch.results.map((c) => Math.abs(c));
    const avgAbs = abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : 100;
    const avgSigned = ch.results.length ? ch.results.reduce((a, b) => a + b, 0) / ch.results.length : 0;
    const stepScores = ch.results.map((c) => clamp(100 - Math.abs(c) * 2.2, 0, 100));
    const score = Math.round(stepScores.reduce((a, b) => a + b, 0) / Math.max(1, stepScores.length));
    const grade = gradeOf(score);
    const elapsed = (Date.now() - ch.startTs) / 1000;
    playChime('done');
    $('challengeStart').textContent = '↻ 다시 시작';
    $('challengeResult').classList.remove('hidden');
    $('challengeResult').innerHTML = `<div style="font-size:30px;font-weight:900">🎉 도→도 완성!</div>
      <div style="margin-top:4px;font-size:14px">평균 오차 <b>${avgAbs.toFixed(1)}¢</b> · 점수 <b>${score}점 (${grade})</b> · ${NC.formatTime(elapsed)}</div>
      <div class="small dim" style="margin-top:4px">${centsTendency(avgSigned)}</div>`;
    renderKeyboard();
    updateChallengeHoldUI();
    const rec = {
      id: NC.Util.uid(), ts: Date.now(), type: 'doremi',
      songTitle: `도레미 챌린지 (도${state.doremi.octave}~도${state.doremi.octave + 1})`, artist: '8음 순서 맞추기',
      source: 'doremi', keyShift: 0,
      score, grade, accuracy: score, maxCombo: 8, avgCents: Math.round(avgSigned),
      elapsed: Math.round(elapsed * 10) / 10, duration: Math.round(elapsed * 10) / 10, partial: false, sections: []
    };
    addRecord(rec);
  }

  // ════════════════════════════════ FINDER TAB (내 키 찾기) ════════════════════════════════
  function loadRange() {
    const r = loadJSON(LS_RANGE, null);
    if (r && isFinite(r.low) && isFinite(r.high)) { state.finder.low = r.low; state.finder.high = r.high; }
  }
  function saveRange() { saveJSON(LS_RANGE, { low: state.finder.low, high: state.finder.high }); }

  async function startMeasure(kind) {
    const f = state.finder;
    if (!micLive()) {
      const ok = await enableMic();
      if (!ok && !micLive()) return;
    }
    f.measuring = kind;
    f.hold = 0;
    f.samples = [];
    f.lastVoicedTs = 0;
    f.startedAt = nowMs();
    $(kind === 'low' ? 'measureLowBtn' : 'measureHighBtn').disabled = true;
    $(kind === 'low' ? 'measureLowBtn' : 'measureHighBtn').textContent = '측정 중…';
    $(kind === 'low' ? 'findLowStep' : 'findHighStep').classList.add('active');
    $(kind === 'low' ? 'lowHint' : 'highHint').textContent = kind === 'low' ? '낮은 음을 2초간 유지해 주세요…' : '높은 음을 2초간 유지해 주세요…';
    updateFinderUI();
  }

  function stopMeasure(msg) {
    const f = state.finder;
    const kind = f.measuring;
    if (!kind) return;
    f.measuring = null; f.hold = 0; f.samples = [];
    const btn = $(kind === 'low' ? 'measureLowBtn' : 'measureHighBtn');
    btn.disabled = false; btn.textContent = '측정';
    $(kind === 'low' ? 'findLowStep' : 'findHighStep').classList.remove('active');
    if (msg) $(kind === 'low' ? 'lowHint' : 'highHint').textContent = msg;
    else $(kind === 'low' ? 'lowHint' : 'highHint').textContent = kind === 'low' ? '가장 낮게 편안히 낼 수 있는 소리를 길게 내주세요' : '가장 높게 편안히 낼 수 있는 소리를 길게 내주세요';
    updateFinderUI();
  }

  function updateFinder(dt, pitch) {
    const f = state.finder;
    const micOn = micLive();
    if (!f.measuring) {
      // show saved results only
      return;
    }
    const kind = f.measuring;
    const liveEl = $(kind === 'low' ? 'lowLive' : 'highLive');
    const now = nowMs();
    if (now - f.startedAt > 20000 && f.hold < 0.1) {
      setText(kind === 'low' ? 'lowLive' : 'highLive', '⏱️ 시간 초과 — 다시 시도해 주세요');
      stopMeasure('소리가 잘 감지되지 않아요. 마이크 권한·감도를 확인하고 다시 시도해 주세요.');
      return;
    }
    if (micOn && pitch && pitch.voiced) {
      const m = pitch.midi;
      if (f.samples.length === 0) { f.samples.push(m); f.lastVoicedTs = now; f.hold = Math.min(2, f.hold + dt); }
      else if (Math.abs(m - f.mean()) <= 0.9) {
        f.samples.push(m);
        if (f.samples.length > 240) f.samples.shift();
        f.lastVoicedTs = now;
        f.hold = Math.min(2, f.hold + dt);
      } else {
        // pitch changed a lot → restart the hold with the new note
        f.samples = [m];
        f.hold = Math.min(f.hold, dt);
        f.lastVoicedTs = now;
      }
      setText(kind === 'low' ? 'lowLive' : 'highLive', `🎙️ ${NC.midiToKo(m)} (${NC.midiToName(m)}) · ${pitch.freq.toFixed(1)}Hz — 유지 ${f.hold.toFixed(1)} / 2.0초`);
      if (f.hold >= 2.0) {
        const sorted = f.samples.slice().sort((a, b) => a - b);
        const med = sorted[Math.floor(sorted.length / 2)];
        const val = Math.round(med * 10) / 10;
        // sanity: low <= high — if user records low above high, swap
        if (kind === 'low') f.low = val; else f.high = val;
        saveRange();
        playChime('ok');
        stopMeasure('✅ 측정 완료!');
        renderFinder();
        return;
      }
    } else {
      if (now - f.lastVoicedTs > 280 && f.lastVoicedTs !== 0) { f.samples = []; f.hold = Math.max(0, f.hold - dt * 2.5); }
      else if (f.lastVoicedTs === 0) f.hold = Math.max(0, f.hold - dt * 2);
      setText(kind === 'low' ? 'lowLive' : 'highLive', micOn ? '🎙️ 소리를 내주세요…' : '🎤 마이크를 켜주세요');
    }
    // ring + pct
    const ring = $(kind === 'low' ? 'lowRing' : 'highRing');
    const pct = clamp(f.hold / 2.0, 0, 1);
    const C = 2 * Math.PI * 18;
    ring.style.strokeDasharray = C.toFixed(1);
    ring.style.strokeDashoffset = (C * (1 - pct)).toFixed(1);
    setText(kind === 'low' ? 'lowRingPct' : 'highRingPct', Math.round(pct * 100) + '%');
  }

  // mean helper on finder
  state.finder.mean = function () {
    const s = this.samples; if (!s.length) return 0;
    let t = 0; for (const v of s) t += v; return t / s.length;
  };

  function updateFinderUI() {
    const f = state.finder;
    const setRes = (id, v) => {
      const el = $(id);
      if (v == null) { el.textContent = '—'; el.className = 'finder-result'; }
      else { el.textContent = `${NC.midiToKo(v)} (${NC.midiToName(v)})`; el.className = 'finder-result set'; }
    };
    setRes('lowResult', f.low);
    setRes('highResult', f.high);
    if (!f.measuring) {
      const C = 2 * Math.PI * 18;
      for (const k of ['low', 'high']) {
        $(k + 'Ring').style.strokeDashoffset = C.toFixed(1);
        setText(k + 'RingPct', '0%');
        if (k === 'low' && f.low == null) setText('lowLive', '—');
        if (k === 'high' && f.high == null) setText('highLive', '—');
      }
      if (f.low != null && f.low !== undefined) setText('lowLive', `최저음: ${NC.midiToKo(f.low)} (${NC.midiToName(f.low)})`);
      if (f.high != null && f.high !== undefined) setText('highLive', `최고음: ${NC.midiToKo(f.high)} (${NC.midiToName(f.high)})`);
    }
    renderRangeResult();
    renderRecommendation();
  }

  function userRange() {
    const f = state.finder;
    if (f.low == null || f.high == null) return null;
    let lo = f.low, hi = f.high;
    if (lo > hi) { const t = lo; lo = hi; hi = t; }
    return { lo, hi };
  }

  function renderRangeResult() {
    const ur = userRange();
    const card = $('rangeResultCard');
    if (!ur) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    const lo = Math.round(ur.lo), hi = Math.round(ur.hi);
    const span = hi - lo;
    setText('rangeText', `${NC.midiToKo(lo)} (${NC.midiToName(lo)}) ~ ${NC.midiToKo(hi)} (${NC.midiToName(hi)})`);
    let comfort = `${Math.floor(span / 12)}옥타브 ${span % 12}음 (${span}반음)`;
    if (span >= 7) comfort += ` · 편하게 부를 수 있는 범위: ${NC.midiToKo(lo + 2)} ~ ${NC.midiToKo(hi - 2)}`;
    setText('rangeComfort', comfort);
    const MIN = 33, MAX = 84; // A1..C6
    const left = clamp((ur.lo - MIN) / (MAX - MIN), 0, 1) * 100;
    const right = clamp((ur.hi - MIN) / (MAX - MIN), 0, 1) * 100;
    const fill = $('rangeBarFill');
    fill.style.left = left + '%';
    fill.style.width = Math.max(3, right - left) + '%';
  }

  function renderFinder() {
    updateFinderUI();
  }

  // ── recommendation ──
  function renderAllFinder() {
    // select options
    const sel = $('recSongSelect');
    const prev = sel.value;
    let opts = '';
    const hasCurrent = state.song && state.song.notes && state.song.notes.length;
    if (hasCurrent) opts += `<option value="current">🎤 현재 곡 · ${escapeHtml(state.song.title)}</option>`;
    for (const b of state.builtins) {
      const id = b.id.replace('builtin:', '');
      opts += `<option value="builtin:${id}">${b.emoji} ${escapeHtml(b.title)} (${escapeHtml(b.artist)})</option>`;
    }
    sel.innerHTML = opts;
    if (prev && sel.querySelector(`option[value="${prev}"]`)) sel.value = prev;
    else sel.value = hasCurrent ? 'current' : 'builtin:school';
    updateFinderUI();
  }

  function songForRec() {
    const sel = $('recSongSelect');
    const v = sel.value;
    if (v === 'current') return state.song;
    const id = 'builtin:' + v.replace('builtin:', '');
    return state.builtins.find((b) => b.id === id) || null;
  }

  function computeRecommendation(songLo, songHi, uLo, uHi) {
    let best = null;
    for (let sh = -MAX_SHIFT; sh <= MAX_SHIFT; sh++) {
      const lo = songLo + sh, hi = songHi + sh;
      const below = Math.max(0, uLo - lo);
      const above = Math.max(0, hi - uHi);
      const overflow = below + above;
      const comfort = Math.min(1, lo - uLo) + Math.min(1, uHi - hi);
      const penalty = overflow * 10 + Math.abs(sh) * 0.08 - comfort * 0.01;
      if (!best || penalty < best.penalty) best = { shift: sh, lo, hi, overflow, below, above, penalty, feasible: overflow === 0 };
    }
    return best;
  }

  function renderRecommendation() {
    const f = state.finder;
    const ur = userRange();
    const empty = $('recEmpty'), card = $('recCard');
    const song = songForRec();
    f.rec = null;
    if (!song || !song.notes || !song.notes.length) {
      setText('recInfo', '비교할 곡을 선택해 주세요.');
      empty.textContent = ur ? '이 곡은 멜로디 음역을 알 수 없어요. 내장곡을 선택해 보세요.' : '최저음·최고음을 먼저 측정하면 이 곡에 맞는 추천 키를 계산해 드려요.';
      empty.classList.remove('hidden'); card.classList.add('hidden');
      return;
    }
    let mn = 127, mx = 0;
    for (const n of song.notes) { if (n.midi < mn) mn = n.midi; if (n.midi > mx) mx = n.midi; }
    const infoTxt = `🎼 ${song.title} 원래 음역: ${NC.midiToKo(mn)}~${NC.midiToKo(mx)} (${NC.midiToName(mn)}~${NC.midiToName(mx)}, ${mx - mn}반음)`;
    setText('recInfo', infoTxt.replace('🎼 ', ''));
    if (!ur) {
      empty.textContent = '최저음·최고음을 먼저 측정하면 이 곡에 맞는 추천 키를 계산해 드려요.';
      empty.classList.remove('hidden'); card.classList.add('hidden');
      return;
    }
    const uLo = Math.round(ur.lo), uHi = Math.round(ur.hi);
    const rec = computeRecommendation(mn, mx, uLo, uHi);
    f.rec = { song, shift: rec.shift };
    empty.classList.add('hidden'); card.classList.remove('hidden');
    setText('recKey', rec.feasible ? (rec.shift === 0 ? '원래 키가 딱 좋아요!' : `${NC.shiftLabel(rec.shift)} 추천`) : `가장 가까운 키: ${NC.shiftLabel(rec.shift)}`);
    const shiftedRange = `${NC.midiToKo(rec.lo)} (${NC.midiToName(rec.lo)}) ~ ${NC.midiToKo(rec.hi)} (${NC.midiToName(rec.hi)})`;
    let detail;
    if (rec.feasible) {
      detail = `<b>${escapeHtml(song.title)}</b> 원래 음역 ${NC.midiToName(mn)}~${NC.midiToName(mx)} → <b>${NC.shiftLabel(rec.shift)} 적용 시 ${shiftedRange}</b><br>`
        + `내 음역(${NC.midiToName(uLo)}~${NC.midiToName(uHi)}) 안에 들어와요 · 아래 ${rec.lo - uLo}반음, 위 ${uHi - rec.hi}반음 여유`;
    } else {
      detail = `<b>${escapeHtml(song.title)}</b> 원래 음역 ${NC.midiToName(mn)}~${NC.midiToName(mx)} → <b>${NC.shiftLabel(rec.shift)} 적용 시 ${shiftedRange}</b><br>`
        + `곡이 내 음역보다 ${rec.overflow}반음 넓어요. 넘치는 부분이 가장 적은 키로 골랐어요.`;
    }
    $('recDetail').innerHTML = detail;
    $('applyRecBtn').textContent = rec.shift === 0 ? '✅ 원래 키(0) 적용' : `✅ ${NC.shiftLabel(rec.shift)} 적용`;
  }

  function applyRecommendation() {
    const rec = state.finder.rec;
    if (!rec) { showToast('먼저 음역대를 측정해 주세요'); return; }
    if (rec.song !== state.song) setCurrentSong(rec.song);
    setKeyShift(rec.shift);
    switchTab('practice');
    showToast(`'${rec.song.title}'에 ${NC.shiftLabel(rec.shift)}를 적용했어요! 🎤`);
  }

  // ════════════════════════════════ RECORDS ════════════════════════════════
  function loadRecords() {
    const r = loadJSON(LS_RECORDS, []);
    return Array.isArray(r) ? r : [];
  }
  function saveRecords() { saveJSON(LS_RECORDS, state.records.slice(0, 100)); }
  function addRecord(rec) {
    state.records.unshift(rec);
    if (state.records.length > 100) state.records.length = 100;
    saveRecords();
    renderRecords();
  }
  function fmtDate(ts) {
    const d = new Date(ts);
    const mm = d.getMonth() + 1, dd = d.getDate();
    const hh = String(d.getHours()).padStart(2, '0'), mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}월 ${dd}일 ${hh}:${mi}`;
  }
  function recordSub(rec) {
    const parts = [fmtDate(rec.ts)];
    if (rec.type === 'doremi') parts.push('8음 챌린지');
    else {
      parts.push(rec.keyShift ? NC.shiftLabel(rec.keyShift) : '원래 키');
      if (rec.partial) parts.push('부분 채점');
    }
    return parts.join(' · ');
  }
  function renderRecords() {
    const list = $('recordList');
    const sum = $('recordSummary');
    const recs = state.records;
    if (!recs.length) {
      sum.innerHTML = '';
      list.innerHTML = `<div class="empty-state"><div class="big">🎤</div>아직 연습 기록이 없어요.<br>첫 노래를 불러보고 점수를 받아보세요!</div>`;
      return;
    }
    const total = recs.length;
    const avg = Math.round(recs.reduce((a, r) => a + r.score, 0) / total);
    const best = Math.max.apply(null, recs.map((r) => r.score));
    let totalSec = 0;
    for (const r of recs) totalSec += r.elapsed || 0;
    sum.innerHTML =
      `<div class="sum-item"><span class="sum-val">${total}회</span><span class="sum-label">총 연습</span></div>` +
      `<div class="sum-item"><span class="sum-val">${avg}점</span><span class="sum-label">평균 점수</span></div>` +
      `<div class="sum-item"><span class="sum-val">${best}점</span><span class="sum-label">최고 점수</span></div>` +
      `<div class="sum-item"><span class="sum-val">${NC.formatTime(totalSec)}</span><span class="sum-label">총 연습 시간</span></div>`;
    list.innerHTML = recs.map((r) => {
      const stats = r.type === 'doremi'
        ? `평균 오차 <b>${signed(r.avgCents)}¢</b> · <b>${r.score}점</b>`
        : `정확도 <b>${r.accuracy}%</b> · 콤보 <b>${r.maxCombo}</b> · 평균 <b>${signed(r.avgCents)}¢</b>`;
      return `<div class="record-item" data-id="${r.id}">
        <div class="rec-grade ${r.grade}">${r.grade}</div>
        <div class="rec-body">
          <div class="rec-title">${escapeHtml(r.songTitle)} <span style="color:var(--dim);font-weight:600;font-size:12px">${r.score}점</span></div>
          <div class="rec-sub">${recordSub(r)}</div>
          <div class="rec-stats">${stats}</div>
        </div>
        <button class="rec-del" data-del="${r.id}" aria-label="기록 삭제">✕</button>
      </div>`;
    }).join('');
  }

  function deleteRecord(id) {
    const i = state.records.findIndex((r) => r.id === id);
    if (i >= 0) { state.records.splice(i, 1); saveRecords(); renderRecords(); }
  }
  function clearRecords() {
    const btn = $('clearRecordsBtn');
    const now = Date.now();
    if (now > state.confirmClearUntil) {
      state.confirmClearUntil = now + 3500;
      btn.textContent = '정말? 한 번 더 누르기';
      setTimeout(() => { if (Date.now() > state.confirmClearUntil) btn.textContent = '전체 삭제'; }, 3600);
      return;
    }
    state.confirmClearUntil = 0;
    btn.textContent = '전체 삭제';
    state.records = [];
    saveRecords();
    renderRecords();
    showToast('연습 기록을 모두 지웠어요');
  }

  // ════════════════════════════════ TABS ════════════════════════════════
  function switchTab(name) {
    state.tab = name;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
    if (name === 'practice') {
      resizeCanvas();
      state.uiPtr = 0;
      updatePracticeUI(currentTime(), state.mic.lastPitch || { voiced: false });
    } else if (name === 'doremi') {
      renderKeyboard();
    } else if (name === 'finder') {
      renderAllFinder();
    } else if (name === 'records') {
      renderRecords();
    }
    try { window.scrollTo({ top: 0, behavior: 'instant' in window ? 'auto' : 'auto' }); } catch (e) {}
  }

  // ════════════════════════════════ MAIN LOOP ════════════════════════════════
  function frame() {
    requestAnimationFrame(frame);
    const dt = dtMs();
    const pitch = computePitch();
    if (state.mic.lastPitch == null || pitch.voiced || (state.mic.lastPitch && state.mic.lastPitch.voiced)) {
      state.mic.lastPitch = pitch;
    }

    // playback progression
    if (state.playing) {
      const t = currentTime();
      const dur = state.duration || 0;
      if (t >= dur - 0.02) { finishAndScore(true); }
      else {
        if (state.session && micLive()) {
          sessionTick(t, pitch);
          // trail
          const notes = state.session.notes; const s = state.session;
          let color = '#22d3ee';
          const idx = s.activeNoteIdx;
          if (idx >= 0 && notes[idx] && notes[idx].start <= t && t <= notes[idx].end && pitch.voiced) {
            const c = (pitch.midi - (notes[idx].midi + s.keyShift)) * 100;
            color = Math.abs(c) <= 50 ? '#34d399' : (c > 0 ? '#fbbf24' : '#60a5fa');
          } else if (pitch.voiced) color = '#22d3ee';
          state.trail.push({ t, midi: pitch.midi, voiced: !!pitch.voiced, color });
          while (state.trail.length && state.trail[0].t < t - 12) state.trail.shift();
        }
      }
    }

    // tab-specific live updates
    if (state.tab === 'practice') {
      updatePracticeUI(state.playing ? currentTime() : state.playOffset, pitch);
      drawRoll(state.playing ? clamp(currentTime(), 0, state.duration) : state.playOffset, pitch);
    } else if (state.tab === 'doremi') {
      updateTuner(dt, pitch);
    } else if (state.tab === 'finder') {
      updateFinder(dt, pitch);
    }

    // mic pill voiced pulse
    const pill = $('micToggle');
    if (state.mic.state === 'on') pill.classList.toggle('on', true);
  }

  // ════════════════════════════════ INIT / EVENTS ════════════════════════════════
  function buildBuiltinRow() {
    const row = $('builtinRow');
    row.innerHTML = state.builtins.map((b) => {
      const id = b.id.replace('builtin:', '');
      return `<button class="builtin-btn" data-builtin="${id}">
        <span class="b-emoji">${b.emoji}</span>
        <span class="b-title">${escapeHtml(b.title)}</span>
        <span class="b-sub">${escapeHtml(b.artist)} · ${NC.formatTime(b.duration)}</span>
      </button>`;
    }).join('');
    row.querySelectorAll('.builtin-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await ensureCtx();
        const id = 'builtin:' + btn.dataset.builtin;
        const song = state.builtins.find((b) => b.id === id);
        if (song) { setCurrentSong(song); showToast(`'${song.title}' 선택! ▶ 를 눌러 불러보세요`); }
      });
    });
  }

  function bindEvents() {
    // tabs
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    // mic
    $('micToggle').addEventListener('click', toggleMic);

    // search
    $('searchBtn').addEventListener('click', doSearch);
    $('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });
    $('searchResults').addEventListener('click', (e) => {
      const btn = e.target.closest('.search-item');
      if (!btn) return;
      const idx = parseInt(btn.dataset.idx, 10);
      const item = state.search.results[idx];
      if (item) selectSearchResult(item, idx);
    });

    // uploads
    $('fileInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) handleFile(f, false); });
    $('attachFileInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) handleFile(f, true); });

    // lyrics toggle
    $('lyricsToggle').addEventListener('click', () => { state.lyricPanelOpen = !state.lyricPanelOpen; $('lyricsPanel').classList.toggle('hidden', !state.lyricPanelOpen); $('lyricsToggle').textContent = state.lyricPanelOpen ? '가사 닫기' : '가사'; });

    // youtube
    $('ytOpenBtn').addEventListener('click', openYoutube);
    $('ytEmbedToggle').addEventListener('click', toggleYoutubeEmbed);

    // key
    $('keyDown').addEventListener('click', () => setKeyShift(state.keyShift - 1));
    $('keyUp').addEventListener('click', () => setKeyShift(state.keyShift + 1));
    $('keyReset').addEventListener('click', () => setKeyShift(0));

    // guide & gate
    $('guideToggle').addEventListener('click', () => {
      state.guideOn = !state.guideOn;
      const t = $('guideToggle');
      t.classList.toggle('on', state.guideOn);
      t.setAttribute('aria-checked', state.guideOn ? 'true' : 'false');
      if (state.playing) {
        const tNow = currentTime();
        scheduleSynthForPosition(state.playStartCtx, tNow);
      }
    });
    $('gateSlider').addEventListener('input', () => {
      state.gateDb = parseInt($('gateSlider').value, 10);
      setText('gateValue', `−${Math.abs(state.gateDb)} dB`.replace('−−', '−'));
    });

    // transport
    $('playBtn').addEventListener('click', async () => { await ensureCtx(); togglePlay(); });
    $('restartBtn').addEventListener('click', () => { resetPlayback(); showToast('처음으로 되돌렸어요'); });
    $('finishBtn').addEventListener('click', () => {
      const rec = finishAndScore(false);
      if (!rec && !state.session) { /* toast handled inside */ }
    });
    const sb = $('seekBar');
    const setSeekingFalse = () => { state.seeking = false; };
    sb.addEventListener('pointerdown', () => { state.seeking = true; });
    sb.addEventListener('input', () => { state.seeking = true; const dur = state.duration || 0; setText('timeNow', NC.formatTime(parseInt(sb.value, 10) / 1000 * dur)); });
    sb.addEventListener('change', () => { const dur = state.duration || 0; seekTo(parseInt(sb.value, 10) / 1000 * dur); setSeekingFalse(); });
    sb.addEventListener('pointerup', setSeekingFalse);

    // modal
    $('modalClose').addEventListener('click', closeResultModal);
    $('resultCloseBtn').addEventListener('click', closeResultModal);
    $('resultRetry').addEventListener('click', async () => { closeResultModal(); await ensureCtx(); resetPlayback(true); await play(); });
    $('resultModal').addEventListener('click', (e) => { if (e.target === $('resultModal')) closeResultModal(); });

    // doremi
    $('octaveSeg').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      state.doremi.octave = parseInt(b.dataset.oct, 10);
      state.doremi.targetMidi = null;
      resetChallenge();
      renderKeyboard();
      $('tunerTargetName').textContent = '건반을 눌러주세요';
      $('tunerTargetSub').textContent = '';
      setText('tunerCents', '—'); setClass($('tunerCents'), 'tuner-cents');
      setText('tunerStatus', micLive() ? '건반(도~도)을 눌러 기준음을 들어보세요' : '마이크를 켜고 건반을 눌러보세요');
    });
    $('keyboard').addEventListener('click', (e) => {
      const b = e.target.closest('.piano-key'); if (!b) return;
      tunerKeyClick(parseInt(b.dataset.key, 10));
    });
    $('challengeStart').addEventListener('click', async () => {
      await ensureCtx();
      if (!micLive()) { const ok = await enableMic(); if (!ok) { showToast('챌린지를 하려면 마이크를 켜야 해요'); } }
      startChallenge();
    });
    $('challengeReset').addEventListener('click', resetChallenge);

    // finder
    $('measureLowBtn').addEventListener('click', () => startMeasure('low'));
    $('measureHighBtn').addEventListener('click', () => startMeasure('high'));
    $('recSongSelect').addEventListener('change', renderRecommendation);
    $('applyRecBtn').addEventListener('click', applyRecommendation);

    // records
    $('recordList').addEventListener('click', (e) => {
      const b = e.target.closest('[data-del]');
      if (b) deleteRecord(b.dataset.del);
    });
    $('clearRecordsBtn').addEventListener('click', clearRecords);

    window.addEventListener('resize', () => { if (state.tab === 'practice') resizeCanvas(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && state.tab === 'practice') resizeCanvas(); });
  }

  function init() {
    state.records = loadRecords();
    loadRange();
    bindEvents();
    buildBuiltinRow();
    renderKeyboard();
    renderRecords();
    // default song: first built-in so the app is instantly usable
    setCurrentSong(state.builtins[0]);
    setText('gateValue', '−45 dB');
    resizeCanvas();
    // warm audio graph on first pointer down (safari/ios unlock)
    document.addEventListener('pointerdown', function once() { ensureCtx(); document.removeEventListener('pointerdown', once); }, { passive: true });
    requestAnimationFrame(frame);
  }

  // ════════════════════════════════ TEST / DEBUG API ════════════════════════════════
  window.PitchCoach = {
    state,
    switchTab, setCurrentSong, setKeyShift, play, pause, togglePlay, resetPlayback, seekTo,
    finishAndScore, currentTime, canPlay, computeReport, newSession, sessionTick,
    enableMic, disableMic, toggleMic, computePitch,
    doSearch, selectSearchResult, parseLrc, handleFile,
    startMeasure, stopMeasure, computeRecommendation, applyRecommendation, renderRecommendation,
    deleteRecord, clearRecords, showResultModal, closeResultModal,
    ytQuery, parseYouTubeId, loadYouTubeSong,
    _test: {
      setPitch(v) { state.mic.overrideActive = true; state.mic.override = v; },
      clearPitch() { state.mic.overrideActive = false; state.mic.override = undefined; },
      doremiKeyMidi,
      getSession() { return state.session; },
      forceMeasureResult(kind, midi) { if (kind === 'low') state.finder.low = midi; else state.finder.high = midi; saveRange(); renderFinder(); },
      getFinderRec() { return state.finder.rec; }
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
