# -*- coding: utf-8 -*-
"""Final verification against the LIVE GitHub Pages deployment.

https://kimdanu10.github.io/pitch-coach/
- loads with 0 console/page errors
- 4 tabs work; built-in song selects & plays with real Web Audio
- real fake-mic (440Hz) → doremi tuner detects 라4 & shows 정확해요
- live search '밤양갱' → one-click preview fetch → decode → BPM + melody → +2키 playback
Screenshots: checks/shots/23_live_*.png
"""
import json, os, sys, time
os.environ.setdefault("LD_LIBRARY_PATH", "/workspace/.cache/chromelibs/root/usr/lib/x86_64-linux-gnu")
from playwright.sync_api import sync_playwright  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.path.join(HERE, "shots")
FIX = os.path.join(HERE, "fixtures")
LIVE = "https://kimdanu10.github.io/pitch-coach/"
RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond)))
    print(("  OK   " if cond else "  FAIL ") + name + (("   -> " + str(detail)[:280]) if detail else ""), flush=True)


def main():
    errors = []
    with sync_playwright() as p:
        b = p.chromium.launch(args=[
            "--autoplay-policy=no-user-gesture-required",
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
            "--use-file-for-fake-audio-capture=" + os.path.join(FIX, "a4_440.wav"),
        ])
        ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
        ctx.grant_permissions(["microphone"])
        pg = ctx.new_page()
        pg.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
        pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        pg.goto(LIVE, wait_until="load")
        pg.wait_for_function("() => window.PitchCoach && PitchCoach.state && PitchCoach.state.song", timeout=15000)
        pg.wait_for_timeout(700)

        # L1: load / 4 tabs / default song
        t = pg.title()
        tabs = pg.evaluate("() => Array.from(document.querySelectorAll('.tab')).map(b => b.innerText.replace(/\\s+/g, ' ').trim())")
        song0 = pg.evaluate("() => ({title: PitchCoach.state.song.title, notes: PitchCoach.state.song.notes.length, bpm: PitchCoach.state.song.bpm, bpmBadge: document.getElementById('songBpmInfo').textContent})")
        check("L1 live page loads: title + 4 tabs + built-in school song with BPM badge",
              "PitchCoach" in t and len(tabs) == 4 and song0["title"] == "학교종이 땡땡땡" and song0["notes"] == 52 and "BPM" in song0["bpmBadge"], {"title": t, "tabs": tabs, "song": song0})
        pg.screenshot(path=os.path.join(SHOTS, "23_live_home.png"), full_page=True)

        # L2: built-in playback (Web Audio runs on HTTPS)
        pg.click("#playBtn"); pg.wait_for_timeout(1400)
        pl = pg.evaluate("() => ({playing: PitchCoach.state.playing, t: +PitchCoach.currentTime().toFixed(2), ctx: PitchCoach.state.audio.ctx.state, synth: PitchCoach.state.synthNodes.length})")
        pg.evaluate("() => window.scrollTo(0, 0)"); pg.wait_for_timeout(80)
        pg.screenshot(path=os.path.join(SHOTS, "24_live_school_playing.png"), full_page=True)
        pg.click("#playBtn"); pg.wait_for_timeout(150)
        pg.click("#restartBtn"); pg.wait_for_timeout(120)
        check("L2 built-in song plays on live HTTPS (AudioContext running, timeline & synth active, pause/restart ok)",
              pl["playing"] and pl["t"] > 0.6 and pl["ctx"] == "running" and pl["synth"] > 5, pl)

        # L3: all 4 tabs render content
        pg.click('.tab[data-tab="doremi"]'); pg.wait_for_timeout(250)
        k = pg.evaluate("() => ({keys: document.querySelectorAll('#keyboard .piano-key').length, names: Array.from(document.querySelectorAll('#keyboard .k-name')).map(e => e.textContent)})")
        pg.click('.tab[data-tab="finder"]'); pg.wait_for_timeout(250)
        f = pg.evaluate("() => ({step: document.querySelectorAll('.step-num').length, sel: document.querySelectorAll('#recSongSelect option').length})")
        pg.click('.tab[data-tab="records"]'); pg.wait_for_timeout(250)
        rec = pg.evaluate("() => ({empty: !!document.querySelector('#recordList .empty-state'), sum: document.getElementById('recordSummary').innerHTML.length})")
        check("L3 tabs: doremi 8-key keyboard / finder 2 steps + song select / records empty state",
              k["keys"] == 8 and k["names"][0] == "도" and k["names"][7] == "도" and f["step"] == 2 and f["sel"] >= 3 and rec["empty"], (k, f, rec))

        # L4: real mic path on live (fake device 440Hz) → tuner
        pg.click('.tab[data-tab="doremi"]'); pg.wait_for_timeout(200)
        pg.click("#micToggle")
        pg.wait_for_function("() => PitchCoach.state.mic.state === 'on' && PitchCoach.state.mic.lastPitch && PitchCoach.state.mic.lastPitch.voiced", timeout=9000)
        mic = pg.evaluate("() => { const p = PitchCoach.state.mic.lastPitch; return {freq: +p.freq.toFixed(1), midi: +p.midi.toFixed(2)}; }")
        pg.click('#keyboard .piano-key[data-key="5"]'); pg.wait_for_timeout(900)
        tun = pg.evaluate("() => ({target: document.getElementById('tunerTargetName').textContent, status: document.getElementById('tunerStatus').textContent, cents: document.getElementById('tunerCents').textContent})")
        pg.screenshot(path=os.path.join(SHOTS, "25_live_doremi_tuner.png"), full_page=True)
        pg.click("#micToggle"); pg.wait_for_timeout(120)
        check("L4 live mic (getUserMedia HTTPS) → YIN detects A4 & tuner shows 정확해요",
              abs(mic["freq"] - 440) < 10 and "라4 (A4)" in tun["target"] and "정확" in tun["status"], (mic, tun))

        # L5: live search '밤양갱' → auto preview analysis → play +2키
        pg.click('.tab[data-tab="practice"]'); pg.wait_for_timeout(200)
        pg.evaluate("() => window.scrollTo(0, 0)")
        pg.fill("#searchInput", "밤양갱")
        pg.click("#searchBtn")
        pg.wait_for_function("() => PitchCoach.state.search.loading === false && document.getElementById('searchStatus').textContent.indexOf('검색 중') < 0", timeout=30000)
        pg.wait_for_timeout(300)
        res = pg.evaluate("() => Array.from(document.querySelectorAll('#searchResults .search-item')).slice(0, 3).map(el => el.innerText.replace(/\\n/g, ' | '))")
        check("L5a live search '밤양갱' → results with 미리듣기 badge", len(res) >= 1 and ("밤양갱" in res[0] or "Bam Yang Gang" in res[0]) and "미리듣기" in res[0], res[:2])
        pg.screenshot(path=os.path.join(SHOTS, "26_live_search_bamyanggaeng.png"), full_page=True)
        pg.click("#searchResults .search-item[data-idx='0']")
        pg.wait_for_function("() => { const s = PitchCoach.state.song; return s && s.source === 'search' && (s.previewLoaded === true || s.previewError); }", timeout=60000)
        pg.wait_for_timeout(300)
        ana = pg.evaluate("""() => { const s = PitchCoach.state.song; return { title: s.title, artist: s.artist, loaded: s.previewLoaded, err: s.previewError, notes: s.notes ? s.notes.length : 0,
          dur: +(s.duration || 0).toFixed(2), bpm: s.bpm, beats: s.beats ? s.beats.length : 0, bpmBadge: document.getElementById('songBpmInfo').textContent,
          previewNote: document.getElementById('previewNote').textContent, badge: document.getElementById('songSourceBadge').textContent,
          previewStatus: document.getElementById('previewStatus') ? document.getElementById('previewStatus').textContent : '', playable: PitchCoach.canPlay(s) }; }""")
        check("L5b preview auto-fetched & decoded → melody + BPM + beat grid, playable without upload",
              ana["loaded"] and (not ana["err"]) and 25 <= ana["dur"] <= 31 and ana["notes"] >= 10 and isinstance(ana["bpm"], (int, float)) and 50 <= ana["bpm"] <= 200
              and ana["beats"] >= 8 and "BPM" in ana["bpmBadge"] and ana["playable"] and "30초" in ana["previewNote"] and "미리듣기" in ana["badge"], ana)
        print("     live 밤양갱:", json.dumps({k: ana[k] for k in ("title", "artist", "dur", "notes", "bpm", "beats", "bpmBadge")}, ensure_ascii=False), flush=True)
        for _ in range(2):
            pg.click("#keyUp")
        pg.wait_for_timeout(100)
        pg.click("#playBtn"); pg.wait_for_timeout(2600)
        pg.evaluate("""() => { const a = PitchCoach.state.audio; if (!window.__liveAn) { window.__liveAn = a.ctx.createAnalyser(); window.__liveAn.fftSize = 2048; a.master.connect(window.__liveAn); } }""")
        pg.wait_for_timeout(400)
        plv = pg.evaluate("""() => { const st = PitchCoach.state, a = st.audio; const buf = new Float32Array(2048); let mx = 0; for (let k = 0; k < 6; k++) { window.__liveAn.getFloatTimeDomainData(buf); let ss = 0; for (let i = 0; i < buf.length; i++) ss += buf[i] * buf[i]; mx = Math.max(mx, Math.sqrt(ss / buf.length)); }
          return { playing: st.playing, t: +PitchCoach.currentTime().toFixed(2), shift: st.keyShift, keyVal: document.getElementById('keyValue').textContent, rms: +mx.toFixed(4), ctx: a.ctx.state, fx: !!a.shifter }; }""")
        pg.evaluate("() => window.scrollTo(0, 0)"); pg.wait_for_timeout(80)
        pg.screenshot(path=os.path.join(SHOTS, "27_live_bamyanggaeng_preview_playing.png"), full_page=True)
        pg.evaluate("() => PitchCoach.resetPlayback()")
        check("L5c live preview plays at +2키 through WSOLA shifter (timeline advances, audio output audible)",
              plv["playing"] and plv["t"] > 1.2 and plv["shift"] == 2 and "+2키" in plv["keyVal"] and plv["rms"] > 0.004 and plv["ctx"] == "running" and plv["fx"], plv)

        check("L6 zero console errors / page errors on live site", len(errors) == 0, errors[:5])
        b.close()
    passed = sum(1 for _, ok in RESULTS if ok)
    print(f"\n===== LIVE: {passed}/{len(RESULTS)} checks passed =====")
    sys.exit(0 if passed == len(RESULTS) else 1)


if __name__ == "__main__":
    main()
