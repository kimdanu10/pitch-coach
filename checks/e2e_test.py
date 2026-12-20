# -*- coding: utf-8 -*-
"""PitchCoach end-to-end verification (headless Chromium / Playwright).

Run: python3 checks/e2e_test.py
Two browser sessions:
  A) fake microphone = steady A4 440Hz tone  -> mic path, tuner, challenge, range finder,
     key shift, deterministic scored run (pitch-override driver), upload + WSOLA shift probe,
     search (stubbed LRCLIB/iTunes) + attach audio, records persistence, touch targets.
  B) fake microphone = 학교종이 땡땡땡 melody  -> real microphone singing along built-in song,
     auto score modal, record saved, records survive reload.
Screenshots go to checks/shots/.
"""
import functools, http.server, json, math, os, socketserver, sys, threading, time

os.environ.setdefault("LD_LIBRARY_PATH", "/workspace/.cache/chromelibs/root/usr/lib/x86_64-linux-gnu")
from playwright.sync_api import sync_playwright  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FIX = os.path.join(HERE, "fixtures")
SHOTS = os.path.join(HERE, "shots")
os.makedirs(SHOTS, exist_ok=True)
PORT = 8795
BASE = f"http://127.0.0.1:{PORT}/"

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), detail))
    print(("  OK   " if cond else "  FAIL ") + name + (("   -> " + str(detail)[:300]) if detail else ""), flush=True)
    return bool(cond)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve():
    handler = functools.partial(Quiet, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def new_page(browser, mic_file, mobile=True):
    args = ["--autoplay-policy=no-user-gesture-required",
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
    if mic_file:
        args.append("--use-file-for-fake-audio-capture=" + os.path.join(FIX, mic_file))
    # launch args must be passed at browser launch; we launch per-session instead (see below)
    raise RuntimeError("unused")


def launch(p, mic_file):
    args = ["--autoplay-policy=no-user-gesture-required",
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
    if mic_file:
        args.append("--use-file-for-fake-audio-capture=" + os.path.join(FIX, mic_file))
    return p.chromium.launch(args=args)


def open_page(browser, errors, width=390, height=844, dpr=2):
    ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=dpr)
    ctx.grant_permissions(["microphone"])
    pg = ctx.new_page()
    pg.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
    pg.goto(BASE, wait_until="load")
    pg.wait_for_function("() => window.PitchCoach && window.PitchCoach.state && window.PitchCoach.state.song", timeout=10000)
    pg.wait_for_timeout(500)
    return ctx, pg


def shot(pg, name, full=True):
    path = os.path.join(SHOTS, name)
    try:
        pg.evaluate("() => window.scrollTo(0, 0)")
        pg.wait_for_timeout(60)
    except Exception:
        pass
    pg.screenshot(path=path, full_page=full)
    return path


def stub_search_routes(pg):
    import urllib.parse
    lrc = open(os.path.join(FIX, "lrclib_night.json"), encoding="utf-8").read()
    itc = open(os.path.join(FIX, "itunes_night.json"), encoding="utf-8").read()
    wav = open(os.path.join(FIX, "test_melody.wav"), "rb").read()
    headers = {"Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8"}
    empty = '{"resultCount":0,"results":[]}'

    def handle_lrc(route):
        route.fulfill(status=200, headers=headers, body=lrc)

    def handle_itc(route):
        url = route.request.url
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        term = (qs.get("term") or [""])[0]
        if "country=KR" in url:
            route.fulfill(status=200, headers=headers, body=empty)
        elif ("밤편지" in term) or ("night" in term.lower()):
            route.fulfill(status=200, headers=headers, body=itc)
        else:
            route.fulfill(status=200, headers=headers, body=empty)

    def handle_preview(route):
        route.fulfill(status=200, headers={"Access-Control-Allow-Origin": "*", "Content-Type": "audio/wav"}, body=wav)

    pg.route("https://lrclib.net/**", handle_lrc)
    pg.route("https://itunes.apple.com/**", handle_itc)
    pg.route("https://example.invalid/preview/**", handle_preview)
    return handle_lrc, handle_itc


# ───────────────────────────── Session A ─────────────────────────────
def run_session_a(p):
    print("\n=== SESSION A: mic tone, tuner, challenge, finder, scoring, upload, search ===", flush=True)
    errors = []
    browser = launch(p, "a4_440.wav")
    ctx, pg = open_page(browser, errors)

    # ---- A0: 0 console errors, 4 tabs, default song ----
    check("A0 page loads with 4 tabs & default song",
          pg.locator(".tab").count() == 4 and pg.evaluate("() => PitchCoach.state.song.title") == "학교종이 땡땡땡")
    shot(pg, "01_practice_idle_mobile.png")

    # ---- A1: pure scoring unit check (sessionTick + computeReport) ----
    unit = pg.evaluate("""() => {
      const song = { id:'t', duration: 10, notes: [{start:1,end:2,midi:60},{start:2,end:3,midi:62}] };
      const s = PitchCoach.newSession(song, 0);
      PitchCoach.state.session = s;
      for (let i = 0; i < 60; i++) PitchCoach.sessionTick(1 + i/60, { voiced: true, midi: 60.10 }); // +10¢ → good
      for (let i = 0; i < 60; i++) PitchCoach.sessionTick(2.02 + i/60, { voiced: true, midi: 62.60 }); // +60¢ → miss
      const rep = PitchCoach.computeReport(s, song);
      PitchCoach.state.session = null;
      return { active: rep.activeFrames, acc: rep.accuracy, score: rep.score, grade: rep.grade, combo: rep.maxCombo, avg: rep.avgCents, secs: rep.sections.length };
    }""")
    check("A1 scoring math: 60 good + 60 sharp frames → accuracy 50% / score 50 / grade C / combo 1 / avg +35¢",
          abs(unit["acc"] - 0.5) < 0.03 and unit["score"] == 50 and unit["grade"] == "C" and unit["combo"] == 1
          and abs(unit["avg"] - 35) < 1.5 and unit["secs"] >= 1, unit)

    # ---- A2: touch targets ≥ 44px ----
    small = pg.evaluate("""() => {
      const sel = ['#micToggle', '.tab', '.builtin-btn', '#searchBtn', '#searchInput', '#uploadLabel', '#lyricsToggle',
        '#ytOpenBtn', '#ytEmbedToggle', '#keyDown', '#keyUp', '#keyReset', '#guideToggle', '#gateSlider',
        '#playBtn', '#restartBtn', '#finishBtn', '#seekBar'];
      const bad = [];
      for (const s of sel) { const el = document.querySelector(s); if (!el) { bad.push(s + ':missing'); continue; }
        const r = el.getBoundingClientRect(); if (r.width < 44 || r.height < 44) bad.push(s + ':' + Math.round(r.width) + 'x' + Math.round(r.height)); }
      return bad;
    }""")
    check("A2 practice tab touch targets ≥ 44px", len(small) == 0, small)

    # ---- A3: builtin songs & key shift UI ----
    pg.click('.builtin-btn[data-builtin="twinkle"]')
    pg.wait_for_timeout(250)
    info = pg.evaluate("() => ({title: PitchCoach.state.song.title, notes: PitchCoach.state.song.notes.length, dur: PitchCoach.state.song.duration, range: PitchCoach.state.rollRange})")
    check("A3a builtin '작은 별' loads (42 notes, 33.6s)", info["title"] == "작은 별" and info["notes"] == 42 and abs(info["dur"] - 33.6) < 0.01, info)
    base_lo = info["range"]["lo"]
    for _ in range(2):
        pg.click("#keyUp")
    pg.wait_for_timeout(120)
    kv = pg.inner_text("#keyValue")
    rng = pg.evaluate("() => PitchCoach.state.rollRange")
    check("A3b key +2: label shows +2키 · D, roll range shifts +2 semitones",
          ("+2키" in kv and "D" in kv and rng["lo"] == base_lo + 2 and pg.evaluate("() => PitchCoach.state.keyShift") == 2), (kv, rng, base_lo))
    for _ in range(5):
        pg.click("#keyDown")
    pg.wait_for_timeout(100)
    kv2 = pg.inner_text("#keyValue")
    check("A3c key −3: label shows −3키 · A", "−3키" in kv2 and pg.evaluate("() => PitchCoach.state.keyShift") == -3, kv2)
    for _ in range(20):
        pg.click("#keyUp")
    clamp_hi = pg.evaluate("() => PitchCoach.state.keyShift")
    for _ in range(20):
        pg.click("#keyDown")
    clamp_lo = pg.evaluate("() => PitchCoach.state.keyShift")
    pg.click("#keyReset"); pg.wait_for_timeout(80)
    kv3 = pg.inner_text("#keyValue")
    check("A3d key clamp −6..+6 and reset → 원래 키", clamp_hi == 6 and clamp_lo == -6 and kv3.startswith("원래 키"), (clamp_hi, clamp_lo, kv3))

    # ---- A4: play / pause / resume / restart (builtin synth, no mic needed) ----
    pg.click("#playBtn")
    pg.wait_for_timeout(1200)
    t1 = pg.evaluate("() => ({playing: PitchCoach.state.playing, t: PitchCoach.currentTime(), ctx: PitchCoach.state.audio.ctx.state, synth: PitchCoach.state.synthNodes.length})")
    check("A4a play starts audio ctx & timeline advances", t1["playing"] and t1["t"] > 0.6 and t1["ctx"] == "running" and t1["synth"] > 5, t1)
    pg.click("#playBtn"); pg.wait_for_timeout(200)
    p1 = pg.evaluate("() => ({playing: PitchCoach.state.playing, off: PitchCoach.state.playOffset, synth: PitchCoach.state.synthNodes.length})")
    check("A4b pause stops playback & keeps position", (not p1["playing"]) and p1["off"] > 0.6 and p1["synth"] == 0, p1)
    pg.click("#playBtn"); pg.wait_for_timeout(700)
    t2 = pg.evaluate("() => ({playing: PitchCoach.state.playing, t: PitchCoach.currentTime()})")
    check("A4c resume continues from paused offset", t2["playing"] and t2["t"] > p1["off"] + 0.3, (p1["off"], t2))
    pg.click("#restartBtn"); pg.wait_for_timeout(150)
    p2 = pg.evaluate("() => ({playing: PitchCoach.state.playing, off: PitchCoach.state.playOffset})")
    check("A4d restart resets to 0 and pauses", (not p2["playing"]) and p2["off"] == 0, p2)

    # ---- A5: deterministic scored run on 학교종이 땡땡땡 (override pitch driver) ----
    pg.click('.builtin-btn[data-builtin="school"]'); pg.wait_for_timeout(200)
    pg.evaluate("""() => {
      window.__driveTimer = setInterval(() => {
        const pc = window.PitchCoach, st = pc.state;
        if (!st.playing || !st.song || !st.song.notes) return;
        const t = pc.currentTime(), notes = st.song.notes, shift = st.keyShift;
        let idx = -1;
        for (let i = 0; i < notes.length; i++) { if (notes[i].start <= t && t <= notes[i].end) { idx = i; break; } }
        if (idx < 0) { pc._test.setPitch(null); return; }
        const sec = Math.floor(t / st.duration * 5);
        let cents = 8 * Math.sin(idx * 1.7);
        if (sec === 2 && idx % 3 === 0) cents = 80;         // intentionally sharp in middle section
        if (sec === 4 && idx % 4 === 0) { pc._test.setPitch(null); return; } // silence misses near the end
        pc._test.setPitch(notes[idx].midi + shift + cents / 100);
      }, 16);
    }""")
    pg.click("#playBtn")
    pg.wait_for_timeout(9000)
    shot(pg, "02_practice_playing_roll.png")
    # wait for a frame where a target note is active & sung in tune (notes have short rests between them)
    pg.wait_for_function("() => { const h = document.getElementById('hudTarget').textContent; const fb = document.getElementById('feedbackBadge').textContent; return h !== '—' && fb.indexOf('정확') >= 0; }", timeout=4000)
    mid = pg.evaluate("""() => { const s = PitchCoach.state.session; return { playing: PitchCoach.state.playing, t: +PitchCoach.currentTime().toFixed(1),
      frames: s ? s.activeFrames : 0, good: s ? s.goodFrames : 0, combo: s ? s.combo : 0, trail: PitchCoach.state.trail.length,
      hud: document.getElementById('hudTarget').textContent, hudNote: document.getElementById('hudNote').textContent, hudCents: document.getElementById('hudCents').textContent, hudAcc: document.getElementById('hudAcc').textContent, hudCombo: document.getElementById('hudCombo').textContent,
      fb: document.getElementById('feedbackBadge').textContent, fbCls: document.getElementById('feedbackBadge').className,
      lyric: document.getElementById('lyricNow').textContent, next: document.getElementById('lyricNext').textContent }; }""")
    check("A5a live run: frames accumulating, trail drawn, HUD target/cents/accuracy/combo & lyrics synced",
          mid["playing"] and mid["frames"] > 300 and mid["good"] > 150 and mid["trail"] > 100 and mid["hud"] != "—" and mid["hudNote"] != "—"
          and "good" in mid["fbCls"] and len(mid["lyric"]) > 3 and mid["next"].startswith("다음"), mid)
    pg.wait_for_selector("#resultModal:not(.hidden)", timeout=25000)
    pg.wait_for_timeout(300)
    res = pg.evaluate("""() => { const st = PitchCoach.state; const r = st.records[0];
      return { score: document.getElementById('resultScore').textContent, grade: document.getElementById('resultGrade').textContent,
        comment: document.getElementById('resultComment').textContent, secRows: document.querySelectorAll('#resultSections .sec-row').length,
        stats: document.querySelectorAll('#resultStats .stat-box').length, modal: !document.getElementById('resultModal').classList.contains('hidden'),
        rec: r, recCount: st.records.length, ls: JSON.parse(localStorage.getItem('pitchcoach.records.v1') || '[]').length, playing: st.playing }; }""")
    check("A5b song end → result modal with score/grade/comment/4 stats/sections, record saved to localStorage",
          res["modal"] and res["stats"] == 4 and res["secRows"] >= 3 and res["recCount"] == 1 and res["ls"] == 1 and (not res["playing"])
          and 0 < int(res["score"]) <= 100 and res["grade"] in "SABCD", {k: res[k] for k in ("score", "grade", "secRows", "stats", "recCount", "ls")})
    check("A5c record content: song/keyShift/accuracy/combo/avgCents/sections",
          res["rec"]["songTitle"] == "학교종이 땡땡땡" and res["rec"]["type"] == "song" and res["rec"]["keyShift"] == 0
          and 0 < res["rec"]["accuracy"] <= 100 and res["rec"]["maxCombo"] >= 1 and len(res["rec"]["sections"]) >= 3, res["rec"])
    print("     scored run:", json.dumps({k: res["rec"][k] for k in ("score", "grade", "accuracy", "maxCombo", "avgCents", "sections")}, ensure_ascii=False), flush=True)
    shot(pg, "03_result_modal_mobile.png", full=False)
    pg.evaluate("() => { clearInterval(window.__driveTimer); PitchCoach._test.clearPitch(); }")
    pg.click("#resultCloseBtn"); pg.wait_for_timeout(150)

    # ---- A6: modal retry restarts cleanly ----
    pg.evaluate("""() => {
      window.__driveTimer = setInterval(() => {
        const pc = window.PitchCoach, st = pc.state;
        if (!st.playing || !st.session) return;
        const t = pc.currentTime(), notes = st.song.notes; let idx = -1;
        for (let i = 0; i < notes.length; i++) if (notes[i].start <= t && t <= notes[i].end) { idx = i; break; }
        if (idx >= 0) pc._test.setPitch(notes[idx].midi + st.keyShift); else pc._test.setPitch(null);
      }, 16);
    }""")
    pg.evaluate("() => { PitchCoach.state.records.length && PitchCoach.showResultModal(PitchCoach.state.records[0]); }")
    pg.wait_for_timeout(120)
    pg.click("#resultRetry"); pg.wait_for_timeout(3300)
    rt = pg.evaluate("() => ({modal: !document.getElementById('resultModal').classList.contains('hidden'), playing: PitchCoach.state.playing, off: PitchCoach.state.playOffset, t: PitchCoach.currentTime(), frames: PitchCoach.state.session ? PitchCoach.state.session.activeFrames : 0})")
    check("A6 '다시 도전' closes modal and restarts from the beginning", (not rt["modal"]) and rt["playing"] and rt["off"] == 0 and rt["frames"] > 30, rt)
    pg.evaluate("() => { clearInterval(window.__driveTimer); PitchCoach._test.clearPitch(); PitchCoach.resetPlayback(); }")
    pg.wait_for_timeout(120)

    # ---- A7: upload audio → decode + melody analysis → WSOLA shifted playback probe ----
    pg.click("#guideToggle")  # guide off so only shifted audio is audible
    pg.wait_for_timeout(80)
    pg.set_input_files("#fileInput", os.path.join(FIX, "test_melody.wav"))
    pg.wait_for_function("() => { const s = PitchCoach.state.song; return s && s.audioBuffer && s.notes && s.notes.length >= 5; }", timeout=60000)
    pg.wait_for_timeout(200)
    up = pg.evaluate("""() => { const s = PitchCoach.state.song; return { title: s.title, src: s.source, dur: +s.duration.toFixed(2), notes: s.notes.map(n => n.midi),
      status: document.getElementById('uploadStatus').textContent, artist: s.artist, badge: document.getElementById('songSourceBadge').textContent }; }""")
    mids = up["notes"]
    check("A7a upload decoded & melody analyzed → MIDI notes match [60,62,64,65,67,69,71,72]",
          up["src"] == "upload" and len([m for m in mids if m in (60, 62, 64, 65, 67, 69, 71, 72)]) >= 7 and "분석 완료" in up["status"], up)
    shot(pg, "04_practice_uploaded.png")
    # shift +3 and probe the real audio output (master analyser → YIN)
    for _ in range(3):
        pg.click("#keyUp")
    pg.wait_for_timeout(80)
    pg.evaluate("""() => {
      window.__probe = async function(ms) {
        const pc = window.PitchCoach, a = pc.state.audio, ctx = a.ctx;
        if (!window.__probeAn) { window.__probeAn = ctx.createAnalyser(); window.__probeAn.fftSize = 4096; a.master.connect(window.__probeAn); }
        const an = window.__probeAn, buf = new Float32Array(4096), out = [];
        const t0 = performance.now();
        while (performance.now() - t0 < ms) {
          await new Promise(r => setTimeout(r, 40));
          if (!pc.state.playing) continue;
          an.getFloatTimeDomainData(buf);
          const r = window.PitchYin.yinDetect(buf, ctx.sampleRate, { minFreq: 70, maxFreq: 1400, threshold: 0.15 });
          const t = pc.currentTime(), notes = pc.state.song.notes || []; let exp = null;
          for (const nt of notes) if (nt.start <= t && t <= nt.end) { exp = nt.midi + pc.state.keyShift; break; }
          out.push({ t: +t.toFixed(2), voiced: r.voiced, midi: r.voiced ? +r.midi.toFixed(2) : null, exp, cents: (r.voiced && exp != null) ? +((r.midi - exp) * 100).toFixed(1) : null, freq: r.voiced ? +r.freq.toFixed(1) : 0 });
        }
        return out;
      };
    }""")
    pg.click("#playBtn")
    pg.wait_for_timeout(250)
    probe3 = pg.evaluate("() => window.__probe(3400)")
    good3 = [x for x in probe3 if x["voiced"] and x["cents"] is not None and abs(x["cents"]) <= 70]
    exp3 = [x for x in probe3 if x["exp"] is not None]
    check("A7b uploaded audio at +3키: realtime WSOLA output matches transposed target pitches (±70¢)",
          len(good3) >= max(3, len(exp3) // 2), {"probed": len(probe3), "withTarget": len(exp3), "inTune": len(good3), "sample": probe3[:6]})
    check("A7c timeline runs through shifter latency (currentTime advances with key +3)", pg.evaluate("() => PitchCoach.state.playing && PitchCoach.currentTime() > 1.2"))
    pg.evaluate("() => PitchCoach.resetPlayback()")
    pg.click("#keyReset"); pg.wait_for_timeout(120)
    # baseline key 0 probe
    pg.click("#playBtn"); pg.wait_for_timeout(250)
    probe0 = pg.evaluate("() => window.__probe(2600)")
    good0 = [x for x in probe0 if x["voiced"] and x["cents"] is not None and abs(x["cents"]) <= 60]
    exp0 = [x for x in probe0 if x["exp"] is not None]
    check("A7d uploaded audio at 원래 키: playback pitch matches original melody (±60¢)",
          len(good0) >= max(3, len(exp0) // 2), {"probed": len(probe0), "withTarget": len(exp0), "inTune": len(good0), "sample": probe0[:5]})
    pg.evaluate("() => PitchCoach.resetPlayback()")
    pg.wait_for_timeout(120)
    pg.click("#guideToggle")  # guide back on

    # ---- A8: search (stubbed LRCLIB + iTunes KR→US fallback) → result → attach audio ----
    stub_search_routes(pg)
    pg.fill("#searchInput", "밤편지")
    pg.click("#searchBtn")
    pg.wait_for_function("() => document.querySelectorAll('#searchResults .search-item').length >= 2", timeout=8000)
    sr = pg.evaluate("""() => {
      const items = Array.from(document.querySelectorAll('#searchResults .search-item'));
      return { n: items.length, first: items[0].innerText.replace(/\\n/g, ' | '), status: document.getElementById('searchStatus').textContent,
        badges: Array.from(items[0].querySelectorAll('.badge')).map(b => b.textContent) };
    }""")
    check("A8a search merges LRCLIB (synced lyrics) + iTunes (preview, US storefront) & cross-search keeps preview on lyrics row",
          sr["n"] == 3 and "밤편지" in sr["first"] and "싱크 가사" in sr["first"] and "미리듣기" in sr["first"]
          and not any("KR" in x for x in [sr["status"]]), {"n": sr["n"], "first": sr["first"], "badges": sr["badges"]})
    shot(pg, "05_search_results.png")
    pg.click("#searchResults .search-item[data-idx='0']")
    # one click → auto fetch previewUrl → decode → BPM + melody analysis
    pg.wait_for_function("() => { const s = PitchCoach.state.song; return s && s.source === 'search' && (s.previewLoaded === true || s.previewError); }", timeout=40000)
    pg.wait_for_timeout(250)
    sel = pg.evaluate("""() => { const s = PitchCoach.state.song; return { title: s.title, artist: s.artist, lines: s.lines.length, lrcLines: s.lrcLines ? s.lrcLines.length : 0, timed: s.timed,
      previewMode: s.previewMode, previewLoaded: s.previewLoaded, notes: s.notes.length, dur: +s.duration.toFixed(2), bpm: s.bpm, beats: s.beats ? s.beats.length : 0,
      firstLine: s.lines[0], now: document.getElementById('lyricNow').textContent, actions: !document.getElementById('searchSongActions').classList.contains('hidden'),
      previewStatus: document.getElementById('previewStatus') ? document.getElementById('previewStatus').textContent : '',
      previewNote: document.getElementById('previewNote').textContent, previewNoteShown: !document.getElementById('previewNote').classList.contains('hidden'),
      bpmBadge: document.getElementById('songBpmInfo').textContent, bpmBadgeShown: !document.getElementById('songBpmInfo').classList.contains('hidden'),
      badge: document.getElementById('songSourceBadge').textContent, attachTxt: document.getElementById('attachAudioBtn') ? document.getElementById('attachAudioBtn').textContent : '',
      notice: document.querySelector('.yt-row .notice').textContent, hint: document.getElementById('playHint').textContent }; }""")
    check("A8b one click on search result → preview auto-fetched, decoded & analyzed (notes + BPM + beats) → playable",
          sel["title"] == "밤편지" and sel["previewMode"] and sel["previewLoaded"] and sel["notes"] >= 7 and sel["dur"] > 5
          and isinstance(sel["bpm"], (int, float)) and 50 <= sel["bpm"] <= 200 and sel["beats"] >= 4
          and sel["lines"] == 5 and sel["lrcLines"] == 5 and (sel["timed"] is False)
          and sel["actions"] and "30초 미리듣기 자동 분석 완료" in sel["previewStatus"] and "30초" in sel["previewStatus"]
          and sel["previewNoteShown"] and "30초" in sel["previewNote"] and "BPM" in sel["previewNote"]
          and sel["bpmBadgeShown"] and "BPM" in sel["bpmBadge"] and "30초 미리듣기" in sel["badge"]
          and "내 파일 올리기" in sel["attachTxt"] and "YouTube" in sel["notice"], sel)
    shot(pg, "06_search_song_auto_preview.png")
    # key shift (+2) works on the auto-fetched preview audio → probe real shifted output
    pg.click("#guideToggle"); pg.wait_for_timeout(60)  # guide off so only shifted audio is probed
    for _ in range(2):
        pg.click("#keyUp")
    pg.wait_for_timeout(80)
    pg.click("#playBtn"); pg.wait_for_timeout(300)
    probe_prev = pg.evaluate("() => window.__probe(2200)")
    pg.wait_for_timeout(100)
    prev_state = pg.evaluate("() => ({playing: PitchCoach.state.playing, t: +PitchCoach.currentTime().toFixed(2), shift: PitchCoach.state.keyShift, keyVal: document.getElementById('keyValue').textContent})")
    good_prev = [x for x in probe_prev if x["voiced"] and x["cents"] is not None and abs(x["cents"]) <= 70]
    exp_prev = [x for x in probe_prev if x["exp"] is not None]
    check("A8b2 preview song +2키: plays through WSOLA shifter, output pitch matches transposed targets (±70¢)",
          prev_state["playing"] and prev_state["shift"] == 2 and "+2키" in prev_state["keyVal"] and prev_state["t"] > 0.8
          and len(good_prev) >= max(2, len(exp_prev) // 2), {"state": prev_state, "probe": len(probe_prev), "withTarget": len(exp_prev), "inTune": len(good_prev)})
    pg.evaluate("() => PitchCoach.resetPlayback()")
    shot(pg, "06b_search_preview_key_plus2.png")
    pg.click("#keyReset"); pg.wait_for_timeout(100)
    pg.click("#guideToggle"); pg.wait_for_timeout(60)
    # attach my own full audio file to the searched song (keeps synced lyrics & restores LRC timing)
    pg.set_input_files("#attachFileInput", os.path.join(FIX, "test_melody.wav"))
    pg.wait_for_function("() => { const s = PitchCoach.state.song; return s && s.source === 'search' && s.audioBuffer && s.notes && s.notes.length >= 5 && !s.previewMode && s.previewLoaded !== true; }", timeout=60000)
    pg.wait_for_timeout(200)
    att = pg.evaluate("""() => { const s = PitchCoach.state.song; return { title: s.title, lines: s.lines.length, timed: s.timed, notes: s.notes.length, badge: document.getElementById('songSourceBadge').textContent,
      status: document.getElementById('uploadStatus').textContent, previewStatus: document.getElementById('previewStatus') ? document.getElementById('previewStatus').textContent : '', bpm: s.bpm }; }""")
    check("A8c secondary '내 파일 올리기' full-song attach keeps title+synced lyrics, restores LRC timing, adds melody+BPM",
          att["title"] == "밤편지" and att["lines"] == 5 and att["timed"] and att["notes"] >= 5 and "검색+내 음원" in att["badge"]
          and "내 풀곡 음원 분석 완료" in att["previewStatus"] and "분석 완료" in att["status"], att)
    shot(pg, "07_search_attached_audio.png")
    pg.unroute("https://lrclib.net/**")
    pg.unroute("https://itunes.apple.com/**")
    pg.unroute("https://example.invalid/preview/**")

    # ---- A9: live LRCLIB (real network) ----
    pg.fill("#searchInput", "아리랑")
    pg.click("#searchBtn")
    try:
        pg.wait_for_function("() => PitchCoach.state.search.loading === false && document.getElementById('searchStatus').textContent.indexOf('검색 중') < 0", timeout=15000)
        pg.wait_for_timeout(200)
        live = pg.evaluate("() => ({ n: document.querySelectorAll('#searchResults .search-item').length, first: document.querySelector('#searchResults .search-item') ? document.querySelector('#searchResults .search-item').innerText.replace(/\\n/g, ' | ').slice(0, 90) : '', status: document.getElementById('searchStatus').textContent })")
        check("A9 live LRCLIB search '아리랑' returns results (network OK)", live["n"] >= 1 and "아리랑" in live["first"], live)
    except Exception as e:
        check("A9 live LRCLIB search '아리랑' returns results (network OK)", False, str(e)[:120])
    shot(pg, "08_search_live.png")

    # ---- A9b: YouTube URL in search box → embed-only reference song with limitation notice ----
    pg.route("https://www.youtube-nocookie.com/**", lambda route: route.fulfill(status=200, content_type="text/html", body="<html><body>yt-stub</body></html>"))
    pg.fill("#searchInput", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
    pg.click("#searchBtn")
    pg.wait_for_timeout(350)
    yt = pg.evaluate("""() => { const s = PitchCoach.state.song; const w = document.getElementById('ytEmbedWrap'); return { src: s.source, vid: s.ytVideoId, embedShown: !w.classList.contains('hidden'), iframe: w.querySelector('iframe') ? w.querySelector('iframe').src : '', status: document.getElementById('searchStatus').textContent,
      openTxt: document.getElementById('ytOpenBtn').textContent, embedTxt: document.getElementById('ytEmbedToggle').textContent, playable: PitchCoach.canPlay(s) }; }""")
    check("A9b YouTube URL → embed-only reference song, not scoreable, with clear notice",
          yt["src"] == "youtube" and yt["vid"] == "dQw4w9WgXcQ" and yt["embedShown"] and "embed/dQw4w9WgXcQ" in yt["iframe"]
          and (not yt["playable"]) and "불가능" in yt["status"] and "영상" in yt["openTxt"], yt)
    pg.route("https://www.youtube.com/**", lambda route: route.fulfill(status=200, content_type="text/html", body="ok"))
    shot(pg, "08b_youtube_url_embed.png")
    pg.unroute("https://www.youtube-nocookie.com/**")
    pg.unroute("https://www.youtube.com/**")

    # ---- A9c: LIVE real network — search '밤양갱' → iTunes US preview auto-fetch/decode → BPM·melody → +2키 playback ----
    pg.fill("#searchInput", "밤양갱")
    pg.click("#searchBtn")
    try:
        pg.wait_for_function("() => PitchCoach.state.search.loading === false && document.getElementById('searchStatus').textContent.indexOf('검색 중') < 0", timeout=30000)
        pg.wait_for_timeout(300)
        res_live = pg.evaluate("""() => Array.from(document.querySelectorAll('#searchResults .search-item')).slice(0, 4).map(el => el.innerText.replace(/\\n/g, ' | '))""")
        print("     live 밤양갱 results:", res_live, flush=True)
        first_ok = len(res_live) >= 1 and ("밤양갱" in res_live[0] or "Bam Yang Gang" in res_live[0]) and "미리듣기" in res_live[0]
        check("A9c live search '밤양갱' returns results with preview badge (LRCLIB + iTunes US/cross-search)", first_ok, res_live[:2])
        shot(pg, "21_search_live_bamyanggaeng.png")
        pg.click("#searchResults .search-item[data-idx='0']")
        pg.wait_for_function("() => { const s = PitchCoach.state.song; return s && s.source === 'search' && (s.previewLoaded === true || s.previewError); }", timeout=60000)
        pg.wait_for_timeout(300)
        livep = pg.evaluate("""() => { const s = PitchCoach.state.song; return { title: s.title, artist: s.artist, loaded: s.previewLoaded, err: s.previewError, notes: s.notes ? s.notes.length : 0,
          dur: +(s.duration||0).toFixed(2), bpm: s.bpm, beats: s.beats ? s.beats.length : 0, bpmBadge: document.getElementById('songBpmInfo').textContent, bpmShown: !document.getElementById('songBpmInfo').classList.contains('hidden'),
          previewNote: document.getElementById('previewNote').textContent, badge: document.getElementById('songSourceBadge').textContent,
          previewStatus: document.getElementById('previewStatus') ? document.getElementById('previewStatus').textContent : '', playable: PitchCoach.canPlay(s),
          vrange: (() => { if (!s.notes || !s.notes.length) return null; let lo=127, hi=0; for (const n of s.notes){ if(n.midi<lo) lo=n.midi; if(n.midi>hi) hi=n.midi; } return [lo,hi]; })() }; }""")
        check("A9c' live '밤양갱' preview fetch→decode→analysis: ~30s audio, melody notes, BPM + beat grid, playable",
              livep["loaded"] and (not livep["err"]) and 25 <= livep["dur"] <= 31 and livep["notes"] >= 10
              and isinstance(livep["bpm"], (int, float)) and 50 <= livep["bpm"] <= 200 and livep["beats"] >= 8
              and livep["bpmShown"] and "BPM" in livep["bpmBadge"] and livep["playable"] and "30초" in livep["previewNote"]
              and "30초 미리듣기 자동 분석 완료" in livep["previewStatus"] and "미리듣기" in livep["badge"], livep)
        print("     live 밤양갱 analysis:", json.dumps({k: livep[k] for k in ("title", "artist", "dur", "notes", "bpm", "beats", "vrange")}, ensure_ascii=False), flush=True)
        for _ in range(2):
            pg.click("#keyUp")
        pg.wait_for_timeout(100)
        pg.click("#playBtn"); pg.wait_for_timeout(2500)
        pg.evaluate("""() => { const a = PitchCoach.state.audio; if (!window.__liveAn) { window.__liveAn = a.ctx.createAnalyser(); window.__liveAn.fftSize = 2048; a.master.connect(window.__liveAn); } }""")
        pg.wait_for_timeout(450)
        live_play = pg.evaluate("""() => { const st = PitchCoach.state, a = st.audio; const buf = new Float32Array(2048); let maxRms = 0; for (let k = 0; k < 6; k++) { window.__liveAn.getFloatTimeDomainData(buf); let ss=0; for (let i=0;i<buf.length;i++) ss+=buf[i]*buf[i]; maxRms = Math.max(maxRms, Math.sqrt(ss/buf.length)); } return { playing: st.playing, t: +PitchCoach.currentTime().toFixed(2), shift: st.keyShift, ctx: a.ctx.state, rms: +maxRms.toFixed(4), keyVal: document.getElementById('keyValue').textContent, notes: st.song.notes.length, fx: !!st.audio.shifter }; }""")
        check("A9c'' live preview plays at +2키 (timeline advances, shifted audio audible through WSOLA worklet)",
              live_play["playing"] and live_play["t"] > 1.2 and live_play["shift"] == 2 and "+2키" in live_play["keyVal"] and live_play["ctx"] == "running" and live_play["rms"] > 0.005 and live_play["fx"], live_play)
        shot(pg, "22_live_bamyanggaeng_preview_playing.png")
        pg.evaluate("() => PitchCoach.resetPlayback()")
        pg.click("#keyReset"); pg.wait_for_timeout(120)
    except Exception as e:
        check("A9c live '밤양갱' preview auto-analysis flow", False, str(e)[:200])

    # ---- A10: 도레미 tab with REAL fake mic (440Hz = A4) ----
    pg.click('.tab[data-tab="doremi"]'); pg.wait_for_timeout(250)
    d0 = pg.evaluate("() => ({keys: document.querySelectorAll('#keyboard .piano-key').length, names: Array.from(document.querySelectorAll('#keyboard .k-name')).map(e => e.textContent)})")
    check("A10a doremi keyboard shows 8 keys 도~도 (C4~C5)", d0["keys"] == 8 and d0["names"] == ["도", "레", "미", "파", "솔", "라", "시", "도"], d0["names"])
    small_d = pg.evaluate("""() => { const bad = []; for (const s of ['.seg-btn', '.piano-key', '#challengeStart', '#challengeReset']) { const el = document.querySelector(s); const r = el.getBoundingClientRect(); if (r.width < 44 || r.height < 44) bad.push(s + ':' + Math.round(r.width) + 'x' + Math.round(r.height)); } return bad; }""")
    check("A10b doremi tab touch targets ≥ 44px", len(small_d) == 0, small_d)
    pg.click("#micToggle")
    pg.wait_for_function("() => PitchCoach.state.mic.state === 'on' && PitchCoach.state.mic.lastPitch && PitchCoach.state.mic.lastPitch.voiced", timeout=8000)
    mic_pitch = pg.evaluate("() => { const p = PitchCoach.state.mic.lastPitch; return {freq: +p.freq.toFixed(1), midi: +p.midi.toFixed(2), conf: +p.confidence.toFixed(2), rmsDb: +p.rmsDb.toFixed(1)}; }")
    check("A10c real getUserMedia fake mic → YIN detects A4 440Hz (라4)", abs(mic_pitch["freq"] - 440) < 8 and abs(mic_pitch["midi"] - 69) < 0.3, mic_pitch)
    pg.click('#keyboard .piano-key[data-key="5"]')   # 라 (A4) — matches the 440Hz mic tone
    pg.wait_for_timeout(900)
    tuner = pg.evaluate("""() => ({ target: document.getElementById('tunerTargetName').textContent, cents: document.getElementById('tunerCents').textContent,
      status: document.getElementById('tunerStatus').textContent, detected: document.getElementById('tunerDetected').textContent,
      needleLeft: document.getElementById('tunerNeedle').style.left, needleCls: document.getElementById('tunerNeedle').className,
      centsCls: document.getElementById('tunerCents').className })""")
    cval = float(tuner["cents"].replace("¢", "").replace("−", "-").replace("+", "")) if any(ch.isdigit() for ch in tuner["cents"]) else 999
    check("A10d tuner: clicking 라(A4) with mic singing 440Hz → needle near 0¢, status 정확해요",
          "라4 (A4)" in tuner["target"] and abs(cval) <= 25 and ("정확" in tuner["status"])
          and "good" in tuner["needleCls"] and "good" in tuner["centsCls"] and "라4" in tuner["detected"] and "Hz" in tuner["detected"], tuner)
    shot(pg, "09_doremi_tuner_mic_a4.png")
    # wrong key → shows other-note feedback
    pg.click('#keyboard .piano-key[data-key="0"]')  # 도 (C4)
    pg.wait_for_timeout(800)
    tuner2 = pg.evaluate("() => ({ status: document.getElementById('tunerStatus').textContent, cents: document.getElementById('tunerCents').textContent, cls: document.getElementById('tunerNeedle').className })")
    check("A10e tuner: mic A4 vs target 도(C4) → '높아요 — 다른 음' feedback", "높아요" in tuner2["status"] and "bad" in tuner2["cls"], tuner2)
    # octave switch
    pg.click('#octaveSeg .seg-btn[data-oct="5"]'); pg.wait_for_timeout(150)
    oct5 = pg.evaluate("() => Array.from(document.querySelectorAll('#keyboard .k-sub')).map(e => e.textContent)")
    pg.click('#octaveSeg .seg-btn[data-oct="4"]'); pg.wait_for_timeout(150)
    check("A10f octave selector switches C5~C6 and back to C4~C5", oct5[0] == "C5" and oct5[7] == "C6", oct5)

    # ---- A11: challenge 도→도 (override driver follows target, 0.7s hold each) ----
    pg.click("#micToggle"); pg.wait_for_timeout(150)   # turn physical mic off; override drives pitch
    rec_before = pg.evaluate("() => PitchCoach.state.records.length")
    pg.evaluate("""() => {
      window.__chTimer = setInterval(() => {
        const pc = window.PitchCoach, ch = pc.state.doremi.challenge;
        if (!ch.active || ch.finished) return;
        pc._test.setPitch(pc._test.doremiKeyMidi(ch.idx) + 0.10); // +10¢
      }, 16);
    }""")
    pg.click("#challengeStart")
    pg.wait_for_timeout(1200)
    mid_ch = pg.evaluate("() => ({idx: PitchCoach.state.doremi.challenge.idx, hold: PitchCoach.state.doremi.challenge.hold, prog: document.getElementById('challengeProgress').textContent})")
    shot(pg, "10_doremi_challenge_progress.png")
    pg.wait_for_function("() => PitchCoach.state.doremi.challenge.finished === true", timeout=16000)
    pg.wait_for_timeout(250)
    ch = pg.evaluate("""() => { const c = PitchCoach.state.doremi.challenge; return { idx: c.idx, results: c.results.map(x => +x.toFixed(1)), finished: c.finished,
      resultHtml: document.getElementById('challengeResult').innerText.replace(/\\n/g, ' | '), prog: document.getElementById('challengeProgress').textContent,
      recCount: PitchCoach.state.records.length, lastRec: PitchCoach.state.records[0] }; }""")
    check("A11a challenge starts advancing within 1.2s (hold ≥ 0.7s per note)", mid_ch["idx"] >= 1 and " / 8" in mid_ch["prog"], mid_ch)
    check("A11b challenge completes 8/8 notes → result 🎉 + doremi record saved",
          ch["idx"] == 8 and "도→도 완성" in ch["resultHtml"] and ch["recCount"] == rec_before + 1 and ch["lastRec"]["type"] == "doremi" and ch["lastRec"]["maxCombo"] == 8,
          {k: ch[k] for k in ("idx", "results", "prog", "recCount")})
    shot(pg, "11_doremi_challenge_done.png")
    pg.evaluate("() => { clearInterval(window.__chTimer); PitchCoach._test.clearPitch(); }")
    pg.click("#challengeReset"); pg.wait_for_timeout(120)

    # ---- A12: 내 키 찾기 (range finder + recommendation + apply) ----
    pg.click('.tab[data-tab="finder"]'); pg.wait_for_timeout(250)
    pg.evaluate("() => PitchCoach._test.setPitch(52)")   # E3
    pg.click("#measureLowBtn")
    pg.wait_for_function("() => PitchCoach.state.finder.low != null", timeout=9000)
    pg.wait_for_timeout(200)
    low = pg.evaluate("() => ({low: PitchCoach.state.finder.low, res: document.getElementById('lowResult').textContent, live: document.getElementById('lowLive').textContent})")
    check("A12a low note held 2s → measured E3 (midi 52)", abs(low["low"] - 52) < 0.8 and "미" in low["res"] and "E3" in low["res"], low)
    pg.evaluate("() => PitchCoach._test.setPitch(67)")   # G4
    pg.click("#measureHighBtn")
    pg.wait_for_timeout(900)
    shot(pg, "12_finder_measuring.png")
    pg.wait_for_function("() => PitchCoach.state.finder.high != null", timeout=9000)
    pg.wait_for_timeout(250)
    rr = pg.evaluate("""() => ({high: PitchCoach.state.finder.high, rangeText: document.getElementById('rangeText').textContent, comfort: document.getElementById('rangeComfort').textContent,
      cardHidden: document.getElementById('rangeResultCard').classList.contains('hidden'), recKey: document.getElementById('recKey').textContent,
      recDetail: document.getElementById('recDetail').innerText.replace(/\\n/g, ' | '), recHidden: document.getElementById('recCard').classList.contains('hidden'),
      sel: document.getElementById('recSongSelect').value, ls: localStorage.getItem('pitchcoach.range.v1') })""")
    check("A12b high note held 2s → E3~G4 range card + localStorage saved",
          abs(rr["high"] - 67) < 0.8 and "미3" in rr["rangeText"] and "솔4" in rr["rangeText"] and (not rr["cardHidden"]) and rr["ls"] is not None, rr)
    check("A12c recommendation for 학교종(E4~A4) with range E3~G4 → −2키 추천 + detail",
          "−2키" in rr["recKey"] and "−2키 적용 시" in rr["recDetail"] and (not rr["recHidden"]) and rr["sel"] in ("current", "builtin:school"), rr)
    shot(pg, "13_finder_result_recommendation.png")
    pg.click("#applyRecBtn"); pg.wait_for_timeout(350)
    ap = pg.evaluate("() => ({tab: PitchCoach.state.tab, shift: PitchCoach.state.keyShift, title: PitchCoach.state.song.title, keyVal: document.getElementById('keyValue').textContent, activePanel: document.querySelector('.tab-panel.active').id})")
    check("A12d '추천 키 적용' → switches to 노래 연습 with −2키 applied", ap["tab"] == "practice" and ap["shift"] == -2 and ap["title"] == "학교종이 땡땡땡" and "−2키" in ap["keyVal"], ap)
    shot(pg, "14_practice_recommended_key.png")
    pg.evaluate("() => PitchCoach._test.clearPitch()")

    # ---- A13: records tab (list, delete one, clear all w/ confirm, persists after reload) ----
    pg.click('.tab[data-tab="records"]'); pg.wait_for_timeout(300)
    recs = pg.evaluate("() => ({n: document.querySelectorAll('#recordList .record-item').length, sum: document.getElementById('recordSummary').innerText.replace(/\\n/g, ' '), store: PitchCoach.state.records.length})")
    check("A13a records tab lists all run records with summary (2 records: school run + doremi challenge)",
          recs["n"] == 2 and recs["store"] == 2 and "총 연습" in recs["sum"], recs)
    shot(pg, "15_records_mobile.png")
    pg.click("#recordList .rec-del"); pg.wait_for_timeout(150)
    n_after_del = pg.evaluate("() => ({dom: document.querySelectorAll('#recordList .record-item').length, store: JSON.parse(localStorage.getItem('pitchcoach.records.v1')).length})")
    check("A13b delete single record updates list & localStorage", n_after_del["dom"] == 1 and n_after_del["store"] == 1, n_after_del)
    pg.click("#clearRecordsBtn"); pg.wait_for_timeout(120)
    first_click = pg.evaluate("() => ({btn: document.getElementById('clearRecordsBtn').textContent, n: PitchCoach.state.records.length})")
    pg.click("#clearRecordsBtn"); pg.wait_for_timeout(150)
    cleared = pg.evaluate("() => ({n: PitchCoach.state.records.length, ls: JSON.parse(localStorage.getItem('pitchcoach.records.v1')).length, empty: document.querySelector('#recordList .empty-state') != null})")
    check("A13c '전체 삭제' needs 2 clicks (confirm) then clears records", "한 번 더" in first_click["btn"] and first_click["n"] >= 1 and cleared["n"] == 0 and cleared["ls"] == 0 and cleared["empty"], (first_click, cleared))
    pg.reload(wait_until="load"); pg.wait_for_timeout(500)
    persisted = pg.evaluate("() => ({recs: PitchCoach.state.records.length, range: JSON.parse(localStorage.getItem('pitchcoach.range.v1') || 'null'), recsLS: JSON.parse(localStorage.getItem('pitchcoach.records.v1') || '[]').length})")
    check("A13d reload keeps cleared records & saved vocal range (E3~G4)", persisted["recs"] == 0 and persisted["recsLS"] == 0 and persisted["range"] is not None and abs(persisted["range"]["low"] - 52) < 1, persisted)

    # ---- A14: desktop (PC) responsive screenshots ----
    ctx2, pg2 = open_page(browser, errors, width=1280, height=900, dpr=1)
    shot(pg2, "16_desktop_practice.png")
    pg2.click('.tab[data-tab="doremi"]'); pg2.wait_for_timeout(300)
    shot(pg2, "17_desktop_doremi.png")
    ctx2.close()

    check("A15 no console errors / page errors in session A", len(errors) == 0, errors[:5])
    ctx.close()
    browser.close()


# ───────────────────────────── Session B ─────────────────────────────
def run_session_b(p):
    print("\n=== SESSION B: real fake-microphone singing along 학교종이 땡땡땡 ===", flush=True)
    errors = []
    browser = launch(p, "sing_school.wav")
    ctx, pg = open_page(browser, errors)

    boot = pg.evaluate("""async () => { const ok = await PitchCoach.enableMic(); await PitchCoach.play(); return { ok, mic: PitchCoach.state.mic.state, playing: PitchCoach.state.playing, t: PitchCoach.currentTime() }; }""")
    check("B1 mic enabled (getUserMedia) + playback started", boot["ok"] and boot["mic"] == "on" and boot["playing"], boot)
    pg.wait_for_timeout(6500)
    shot(pg, "18_sing_real_mic_mid_song.png")
    mid = pg.evaluate("""() => { const st = PitchCoach.state, s = st.session, p = st.mic.lastPitch;
      return { t: +PitchCoach.currentTime().toFixed(1), playing: st.playing, voiced: p ? !!p.voiced : false, freq: p && p.freq ? +p.freq.toFixed(1) : 0,
        frames: s ? s.activeFrames : 0, good: s ? s.goodFrames : 0, voicedFrames: s ? s.voicedFrames : 0, trail: st.trail.length, hudNote: document.getElementById('hudNote').textContent }; }""")
    check("B2 real mic audio detected by YIN during song (voiced frames, trail drawn, HUD note)",
          mid["playing"] and mid["frames"] > 200 and mid["voicedFrames"] > 50 and mid["trail"] > 60 and mid["hudNote"] != "—", mid)
    pg.wait_for_selector("#resultModal:not(.hidden)", timeout=26000)
    pg.wait_for_timeout(300)
    res = pg.evaluate("""() => { const st = PitchCoach.state, r = st.records[0];
      return { score: document.getElementById('resultScore').textContent, grade: document.getElementById('resultGrade').textContent,
        song: document.getElementById('resultSong').textContent, sub: document.getElementById('resultSub').textContent,
        comment: document.getElementById('resultComment').textContent, secRows: document.querySelectorAll('#resultSections .sec-row').length,
        rec: r, records: st.records.length, ls: JSON.parse(localStorage.getItem('pitchcoach.records.v1') || '[]').length }; }""")
    score = int(res["score"])
    check("B3 song ended → auto score modal from real microphone input (score > 0, record saved)",
          res["song"] == "학교종이 땡땡땡" and score > 0 and res["grade"] in "SABCD" and res["records"] == 1 and res["ls"] == 1 and res["secRows"] >= 1, {k: res[k] for k in ("score", "grade", "song", "sub", "records", "ls", "secRows")})
    print("     real-mic run record:", json.dumps(res["rec"], ensure_ascii=False), flush=True)
    shot(pg, "19_result_modal_real_mic.png", full=False)
    pg.click("#resultCloseBtn"); pg.wait_for_timeout(200)
    pg.click('.tab[data-tab="records"]'); pg.wait_for_timeout(300)
    shot(pg, "20_records_after_real_run.png")
    pg.reload(wait_until="load"); pg.wait_for_timeout(500)
    pg.click('.tab[data-tab="records"]'); pg.wait_for_timeout(300)
    pers = pg.evaluate("() => ({n: document.querySelectorAll('#recordList .record-item').length, store: PitchCoach.state.records.length, first: document.querySelector('#recordList .rec-title') ? document.querySelector('#recordList .rec-title').textContent : ''})")
    check("B4 record persists after reload & renders in 기록 tab", pers["n"] == 1 and pers["store"] == 1 and "학교종" in pers["first"], pers)
    check("B5 no console errors / page errors in session B", len(errors) == 0, errors[:5])
    ctx.close()
    browser.close()


def main():
    httpd = serve()
    try:
        with sync_playwright() as p:
            only = sys.argv[1] if len(sys.argv) > 1 else "all"
            if only in ("all", "a"):
                run_session_a(p)
            if only in ("all", "b"):
                run_session_b(p)
    finally:
        httpd.shutdown()
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    failed = [(n, d) for n, ok, d in RESULTS if not ok]
    print(f"\n===== {passed}/{len(RESULTS)} checks passed =====")
    for n, d in failed:
        print("FAILED:", n, "->", str(d)[:300])
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
