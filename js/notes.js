/* PitchCoach — note utilities (no external dependencies) */
(function (root) {
  'use strict';

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NOTE_KO = ['도', '도#', '레', '레#', '미', '파', '파#', '솔', '솔#', '라', '라#', '시'];
  const NOTE_KO_ASCII = ['도', '도♯', '레', '레♯', '미', '파', '파♯', '솔', '솔♯', '라', '라♯', '시'];
  const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const MAJOR_KEYS_KO = [
    'C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'
  ];

  // A4 = 440Hz = MIDI 69
  function freqToMidi(freq) {
    return 69 + 12 * Math.log2(freq / 440);
  }
  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }
  function midiToCents(freq, targetMidi) {
    return 1200 * Math.log2(freq / midiToFreq(targetMidi));
  }
  function mod(n, m) {
    return ((n % m) + m) % m;
  }
  function midiToName(midi, flats) {
    const r = Math.round(midi);
    const names = flats ? FLAT_NAMES : NOTE_NAMES;
    return names[mod(r, 12)] + (Math.floor(r / 12) - 1);
  }
  function midiToKo(midi, ascii) {
    const r = Math.round(midi);
    const names = ascii ? NOTE_KO_ASCII : NOTE_KO;
    return names[mod(r, 12)] + (Math.floor(r / 12) - 1);
  }
  function midiToKoNoOct(midi) {
    return NOTE_KO[mod(Math.round(midi), 12)];
  }
  function isBlackKey(midi) {
    return [1, 3, 6, 8, 10].includes(mod(Math.round(midi), 12));
  }
  function keyNameForShift(baseRootPc, shift) {
    // baseRootPc: 0=C .. 11=B (major key) or null
    if (baseRootPc === null || baseRootPc === undefined) return null;
    return MAJOR_KEYS_KO[mod(baseRootPc + shift, 12)];
  }
  function shiftLabel(shift) {
    if (!shift) return '원래 키';
    return (shift > 0 ? '+' : '−') + Math.abs(shift) + '키';
  }
  function formatTime(sec, withTenths) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = sec - m * 60;
    if (withTenths) {
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    }
    const si = Math.floor(s);
    return m + ':' + (si < 10 ? '0' : '') + si;
  }

  const Util = {
    clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; },
    lerp(a, b, t) { return a + (b - a) * t; },
    uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  };

  const NC = {
    NOTE_NAMES, NOTE_KO, NOTE_KO_ASCII, FLAT_NAMES, MAJOR_KEYS_KO,
    freqToMidi, midiToFreq, midiToCents,
    midiToName, midiToKo, midiToKoNoOct, isBlackKey, keyNameForShift, shiftLabel,
    formatTime, mod, Util,
    // diatonic (major scale) offset in semitones for solfege index 0..7
    DO_RE_MI_OFFSETS: [0, 2, 4, 5, 7, 9, 11, 12],
    DO_RE_MI_KO: ['도', '레', '미', '파', '솔', '라', '시', '도']
  };
  root.PitchNotes = NC;
  if (typeof module !== 'undefined' && module.exports) module.exports = NC;
})(typeof globalThis !== 'undefined' ? globalThis : this);
