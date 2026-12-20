# -*- coding: utf-8 -*-
"""Generate WAV + JSON fixtures for PitchCoach E2E checks."""
import json, math, os, struct, wave
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures")
os.makedirs(FIX, exist_ok=True)


def write_wav(path, samples, sr):
    samples = np.clip(samples, -1.0, 1.0)
    pcm = (samples * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def voice_tone(sr, dur, freq, amp=0.42, vibrato=5.5, vibrato_cents=12.0):
    """Vocal-ish harmonic tone with gentle vibrato & attack/release envelope."""
    n = int(sr * dur)
    t = np.arange(n) / sr
    vib = np.sin(2 * math.pi * vibrato * t) * (vibrato_cents / 1200.0) * math.log(2) * 2
    phase = 2 * math.pi * freq * (t + np.cumsum(vib) / sr)
    sig = np.zeros(n)
    for h, a in ((1, 1.0), (2, 0.45), (3, 0.22), (4, 0.1)):
        sig += a * np.sin(h * phase)
    env = np.minimum(1, t / 0.03) * np.minimum(1, np.maximum(0, (dur - t) / 0.06))
    return sig * env * amp


def midi_to_freq(m): return 440.0 * 2 ** ((m - 69) / 12.0)


def make_a4():
    sr = 48000
    x = voice_tone(sr, 3.0, 440.0, 0.42, vibrato=4.0, vibrato_cents=6.0)
    # add tiny crossfade at loop boundary to avoid clicks
    write_wav(os.path.join(FIX, "a4_440.wav"), x, sr)


def make_test_melody():
    sr = 44100
    notes = [(60, 0.7), (62, 0.7), (64, 0.7), (65, 0.7), (67, 0.7), (69, 0.7), (71, 0.7), (72, 0.9), (72, 0.0)]
    lead = 0.4
    total = lead + sum(d for _, d in notes) + 0.6
    x = np.zeros(int(sr * total))
    t = lead
    for m, d in notes:
        if d <= 0: continue
        seg = voice_tone(sr, d - 0.03, midi_to_freq(m), 0.5, vibrato=0, vibrato_cents=0)
        s = int(t * sr); e = min(len(x), s + len(seg))
        x[s:e] += seg[: e - s]
        t += d
    # light accompaniment chord pad underneath (so decode/analysis sees realistic mix)
    pad = 0.05 * np.sin(2 * math.pi * 130.81 * np.arange(len(x)) / sr)
    x += pad
    write_wav(os.path.join(FIX, "test_melody.wav"), x, sr)
    return total


def make_school_sing():
    """Fake-microphone WAV: 1 bar intro silence then 학교종 melody (108bpm, 4/4)."""
    sr = 48000
    bpm = 108.0
    spb = 60.0 / bpm
    # (midi, beat, dur) — same as js/songs.js SCHOOL (melody beats, intro 4 beats)
    n = lambda name, beat, dur: (name, beat, dur)
    names = {"C4": 60, "D4": 62, "E4": 64, "F4": 65, "G4": 67, "A4": 69, "B4": 71, "C5": 72}
    line = [("G4", 0, 0.5), ("G4", 0.5, 0.5), ("A4", 1, 0.5), ("A4", 1.5, 0.5),
            ("G4", 2, 0.5), ("G4", 2.5, 0.5), ("E4", 3, 1.0),
            ("G4", 4, 0.5), ("G4", 4.5, 0.5), ("E4", 5, 0.5), ("G4", 5.5, 0.5),
            ("G4", 6, 0.5), ("E4", 6.5, 1.5)]
    notes = []
    for rep in range(4):
        for (nm, beat, dur) in line:
            notes.append((names[nm], 4 + rep * 8 + beat, dur))
    total = 40 * spb + 0.5
    x = np.zeros(int(sr * total))
    for m, beat, dur in notes:
        st = beat * spb
        seg = voice_tone(sr, dur * spb * 0.95, midi_to_freq(m), 0.42, vibrato=4.5, vibrato_cents=8.0)
        s = int(st * sr); e = min(len(x), s + len(seg))
        if s < len(x): x[s:e] += seg[: e - s]
    write_wav(os.path.join(FIX, "sing_school.wav"), x, sr)


def make_json():
    lrc = [
        {"id": 1001, "trackName": "밤편지", "artistName": "아이유", "albumName": "밤편지", "duration": 253,
         "instrumental": False,
         "plainLyrics": "이 밤 그날의 반딧불을\n당신의 창 가까이 보낼게요\n사랑한다는 말이에요",
         "syncedLyrics": "[00:12.50] 이 밤 그날의 반딧불을\n[00:18.20] 당신의 창 가까이 보낼게요\n[00:24.00] 사랑한다는 말이에요\n[00:30.00] 우리 만난 날\n[00:36.50] 반짝반짝 빛나던 밤"},
        {"id": 1002, "trackName": "밤편지 (Inst.)", "artistName": "아이유", "albumName": "밤편지", "duration": 253,
         "instrumental": True, "plainLyrics": None, "syncedLyrics": None},
        {"id": 1003, "trackName": "아리랑", "artistName": "경기민요", "albumName": "민요 모음", "duration": 210,
         "instrumental": False, "plainLyrics": "아리랑 아리랑 아라리요\n아리랑 고개로 넘어간다",
         "syncedLyrics": None}
    ]
    it = {"resultCount": 2, "results": [
        {"trackName": "밤편지", "artistName": "아이유", "collectionName": "밤편지", "trackTimeMillis": 253000,
         "artworkUrl100": "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300'%3E%3Crect width='300' height='300' fill='%2325325e'/%3E%3Ctext x='150' y='170' font-size='96' text-anchor='middle' fill='%2322d3ee'%3E%EB%B0%A4%3C/text%3E%3C/svg%3E",
         "previewUrl": "https://example.invalid/preview/night_letter.m4a"},
        {"trackName": "Through the Night", "artistName": "IU", "collectionName": "Palette", "trackTimeMillis": 253000,
         "artworkUrl100": "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300'%3E%3Crect width='300' height='300' fill='%2325325e'/%3E%3C/svg%3E",
         "previewUrl": "https://example.invalid/preview/ttn.m4a"}
    ]}
    with open(os.path.join(FIX, "lrclib_night.json"), "w", encoding="utf-8") as f:
        json.dump(lrc, f, ensure_ascii=False)
    with open(os.path.join(FIX, "itunes_night.json"), "w", encoding="utf-8") as f:
        json.dump(it, f, ensure_ascii=False)


if __name__ == "__main__":
    make_a4(); make_test_melody(); make_school_sing(); make_json()
    print("fixtures written:", sorted(os.listdir(FIX)))
