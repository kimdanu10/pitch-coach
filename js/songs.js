/* PitchCoach — built-in practice songs (Korean lyrics + exact melody + backing chords) */
(function (root) {
  'use strict';

  const NC = root.PitchNotes;
  const NAME_PC = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };

  function nameToMidi(name) {
    const m = /^([A-G][#b]?)(-?\d)$/.exec(name);
    if (!m) throw new Error('bad note name: ' + name);
    return 12 * (parseInt(m[2], 10) + 1) + NAME_PC[m[1]];
  }
  /** n('G4', beat, dur) → note object */
  function n(name, beat, dur) {
    return { midi: nameToMidi(name), beat, dur };
  }

  // ─────────────────────────── 1. 학교종이 땡땡땡 ───────────────────────────
  // 4/4, C major, bpm 108, 1-bar intro
  const SCHOOL_NOTES = [];
  (function () {
    const line1 = [
      n('G4', 0, 0.5), n('G4', 0.5, 0.5), n('A4', 1, 0.5), n('A4', 1.5, 0.5),
      n('G4', 2, 0.5), n('G4', 2.5, 0.5), n('E4', 3, 1.0),
      n('G4', 4, 0.5), n('G4', 4.5, 0.5), n('E4', 5, 0.5), n('G4', 5.5, 0.5),
      n('G4', 6, 0.5), n('E4', 6.5, 1.5)
    ];
    // all four lyric lines share the same 8-beat melody
    for (let rep = 0; rep < 4; rep++) {
      for (const x of line1) SCHOOL_NOTES.push({ midi: x.midi, beat: x.beat + rep * 8, dur: x.dur });
    }
  })();

  const SCHOOL = {
    id: 'school',
    emoji: '🔔',
    title: '학교종이 땡땡땡',
    artist: '전래동요',
    bpm: 108,
    beatsPerBar: 4,
    introBeats: 4,
    outroBeats: 4,
    baseRootPc: 0,
    notes: SCHOOL_NOTES,
    lines: [
      { beat: 0, text: '학교종이 땡땡땡 어서 모이자' },
      { beat: 8, text: '선생님이 우리를 기다리신다' },
      { beat: 16, text: '학교종이 땡땡땡 어서 모이자' },
      { beat: 24, text: '사이좋게 오늘도 공부 잘하자' }
    ],
    // 10 bars (incl. 1 intro + 1 outro)
    chords: ['C', 'C', 'G', 'C', 'G', 'C', 'G', 'C', 'C', 'C']
  };

  // ────────────────────────────── 2. 작은 별 ──────────────────────────────
  // 4/4, C major, bpm 100, 1-bar intro
  const TWINKLE = {
    id: 'twinkle',
    emoji: '⭐',
    title: '작은 별',
    artist: '프랑스 동요',
    bpm: 100,
    beatsPerBar: 4,
    introBeats: 4,
    outroBeats: 4,
    baseRootPc: 0,
    notes: [
      // L1 작은 별이 반짝반짝
      n('C4', 0, 1), n('C4', 1, 1), n('G4', 2, 1), n('G4', 3, 1), n('A4', 4, 1), n('A4', 5, 1), n('G4', 6, 2),
      // L2 하늘에서 빛나네
      n('F4', 8, 1), n('F4', 9, 1), n('E4', 10, 1), n('E4', 11, 1), n('D4', 12, 1), n('D4', 13, 1), n('C4', 14, 2),
      // L3 동쪽 하늘 저 별빛이
      n('G4', 16, 1), n('G4', 17, 1), n('F4', 18, 1), n('F4', 19, 1), n('E4', 20, 1), n('E4', 21, 1), n('D4', 22, 2),
      // L4 우리들을 비추네
      n('G4', 24, 1), n('G4', 25, 1), n('F4', 26, 1), n('F4', 27, 1), n('E4', 28, 1), n('E4', 29, 1), n('D4', 30, 2),
      // L5 반짝반짝 작은 별
      n('C4', 32, 1), n('C4', 33, 1), n('G4', 34, 1), n('G4', 35, 1), n('A4', 36, 1), n('A4', 37, 1), n('G4', 38, 2),
      // L6 아름답게 비치네
      n('F4', 40, 1), n('F4', 41, 1), n('E4', 42, 1), n('E4', 43, 1), n('D4', 44, 1), n('D4', 45, 1), n('C4', 46, 2)
    ],
    lines: [
      { beat: 0, text: '작은 별이 반짝반짝' },
      { beat: 8, text: '하늘에서 빛나네' },
      { beat: 16, text: '동쪽 하늘 저 별빛이' },
      { beat: 24, text: '우리들을 비추네' },
      { beat: 32, text: '반짝반짝 작은 별' },
      { beat: 40, text: '아름답게 비치네' }
    ],
    // 14 bars
    chords: ['C', 'C', 'F', 'C', 'G', 'F', 'C', 'F', 'G', 'C', 'F', 'F', 'C', 'C']
  };

  // ─────────────────────────────── 3. 아리랑 ───────────────────────────────
  // 3/4 (세마치), C major pentatonic, bpm 96, 1-bar intro
  const ARIRANG = {
    id: 'arirang',
    emoji: '🇰🇷',
    title: '아리랑',
    artist: '경기민요',
    bpm: 96,
    beatsPerBar: 3,
    introBeats: 3,
    outroBeats: 3,
    baseRootPc: 0,
    notes: [
      // L1 아리랑 아리랑 아라리요
      n('G4', 0, 1), n('A4', 1, 1), n('G4', 2, 0.5), n('A4', 2.5, 0.5),
      n('C5', 3, 1), n('D5', 4, 1), n('C5', 5, 0.5), n('D5', 5.5, 0.5),
      n('E5', 6, 1), n('D5', 7, 0.5), n('E5', 7.5, 0.5), n('D5', 8, 0.5), n('C5', 8.5, 0.5),
      n('A4', 9, 0.5), n('G4', 9.5, 0.5), n('A4', 10, 0.5), n('G4', 10.5, 1.5),
      // L2 아리랑 고개로 넘어간다
      n('C5', 12, 1), n('D5', 13, 1), n('C5', 14, 0.5), n('D5', 14.5, 0.5),
      n('E5', 15, 0.5), n('D5', 15.5, 0.5), n('C5', 16, 0.5), n('A4', 16.5, 0.5), n('G4', 17, 0.5), n('A4', 17.5, 0.5),
      n('C5', 18, 1), n('D5', 19, 0.5), n('C5', 19.5, 1.5),
      // L3 나를 버리고 가시는 님은
      n('G4', 24, 1), n('G4', 25, 1), n('G4', 26, 0.5), n('E5', 26.5, 0.5),
      n('D5', 27, 1), n('E5', 28, 0.5), n('D5', 28.5, 0.5), n('E5', 29, 0.5), n('C5', 29.5, 0.5),
      n('A4', 30, 0.5), n('G4', 30.5, 0.5), n('A4', 31, 0.5), n('G4', 31.5, 1.5),
      // L4 십리도 못 가서 발병 난다
      n('C5', 36, 1), n('D5', 37, 1), n('C5', 38, 0.5), n('D5', 38.5, 0.5),
      n('E5', 39, 0.5), n('D5', 39.5, 0.5), n('C5', 40, 0.5), n('A4', 40.5, 0.5), n('G4', 41, 0.5), n('A4', 41.5, 0.5),
      n('C5', 42, 1), n('D5', 43, 0.5), n('C5', 43.5, 1.5)
    ],
    lines: [
      { beat: 0, text: '아리랑 아리랑 아라리요' },
      { beat: 12, text: '아리랑 고개로 넘어간다' },
      { beat: 24, text: '나를 버리고 가시는 님은' },
      { beat: 36, text: '십리도 못 가서 발병 난다' }
    ],
    // 18 bars (1 intro + 16 + 1 outro), 3 beats per bar
    chords: [
      'C',
      'C', 'C', 'Am', 'C',
      'C', 'C', 'F', 'G',
      'Em', 'Am', 'F', 'G',
      'C', 'C', 'F', 'G',
      'C'
    ]
  };

  const DEFS = [SCHOOL, TWINKLE, ARIRANG];

  /** Parse chord name → { bass, tones } around octave 3–4 */
  function chordToMidi(chord) {
    const m = /^([A-G][#b]?)(m?)$/.exec(chord);
    const pc = NAME_PC[m[1]];
    const minor = m[2] === 'm';
    let root = 48 + ((pc - 0 + 12) % 12); // C3..B3
    if (root > 56) root -= 12;            // keep within 45..56 (A2..G#3)
    const third = minor ? 3 : 4;
    return {
      bass: root - 12,                     // A1..G2 region (33..44) — soft sub bass
      root,
      tones: [root, root + third, root + 7]
    };
  }

  /** Build runtime song object (seconds-based timeline) from a built-in definition */
  function buildBuiltinSong(def) {
    const spb = 60 / def.bpm;
    const intro = def.introBeats || 0;
    const offset = intro; // beats added before melody starts
    const totalBeats = Math.max(def.outroBeats ? def.chords.length * def.beatsPerBar : 0,
      Math.max.apply(null, def.notes.map((x) => x.beat + x.dur)) + offset + (def.outroBeats || 0));
    // use chords array as the authoritative bar count when present
    const bars = def.chords ? def.chords.length : Math.ceil(totalBeats / def.beatsPerBar);
    const totalSec = bars * def.beatsPerBar * spb;

    const notes = def.notes.map((x) => ({
      start: +(offset * spb + x.beat * spb).toFixed(4),
      end: +(offset * spb + (x.beat + x.dur) * spb - 0.02).toFixed(4),
      midi: x.midi
    })).sort((a, b) => a.start - b.start);

    const lines = def.lines.map((l) => ({ time: +(offset * spb + l.beat * spb).toFixed(3), text: l.text }));
    // add empty next markers for end-of-song display
    const barsList = [];
    if (def.chords) {
      for (let b = 0; b < def.chords.length; b++) {
        const c = chordToMidi(def.chords[b]);
        barsList.push({
          beat: b * def.beatsPerBar,
          time: +(b * def.beatsPerBar * spb).toFixed(3),
          dur: +(def.beatsPerBar * spb).toFixed(3),
          chord: def.chords[b],
          bass: c.bass,
          tones: c.tones
        });
      }
    }
    return {
      id: 'builtin:' + def.id,
      builtinId: def.id,
      title: def.title,
      artist: def.artist,
      emoji: def.emoji,
      source: 'builtin',
      bpm: def.bpm,
      beatsPerBar: def.beatsPerBar,
      baseRootPc: def.baseRootPc,
      duration: +totalSec.toFixed(3),
      notes,
      lines,
      bars: barsList,
      hasSyncedLyrics: true,
      plainLyrics: null
    };
  }

  function getBuiltinSongs() {
    return DEFS.map(buildBuiltinSong);
  }

  root.PitchSongs = { getBuiltinSongs, buildBuiltinSong, chordToMidi, DEFS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
