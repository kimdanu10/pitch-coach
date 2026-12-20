# -*- coding: utf-8 -*-
"""DSP unit checks for PitchCoach (YIN, analyzer, pitch-shift worklet, built-in songs)."""
import functools, http.server, json, math, os, socketserver, sys, threading
os.environ.setdefault("LD_LIBRARY_PATH", "/workspace/.cache/chromelibs/root/usr/lib/x86_64-linux-gnu")

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8791


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def serve():
    handler = functools.partial(Quiet, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main():
    httpd = serve()
    errors = []
    with sync_playwright() as p:
        b = p.chromium.launch(args=[
            "--autoplay-policy=no-user-gesture-required",
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
        ])
        pg = b.new_page()
        pg.on("console", lambda m: errors.append("console." + m.type + ": " + m.text) if m.type in ("error",) else None)
        pg.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        pg.goto(f"http://127.0.0.1:{PORT}/checks/dsp_test.html", wait_until="load")
        pg.wait_for_function("document.getElementById('out').textContent === 'ready'", timeout=10000)
        res = pg.evaluate("() => window.__runTests()")
        b.close()
    httpd.shutdown()
    print(json.dumps(res, ensure_ascii=False, indent=1))
    print("ERRORS:", errors)

    ok = True
    def chk(name, cond):
        nonlocal ok
        print(("PASS " if cond else "FAIL ") + name)
        if not cond:
            ok = False

    chk("midiToFreq(69)==440", abs(res["notes"]["midiToFreq69"] - 440) < 1e-6)
    chk("midiToKo(60)==도4", res["notes"]["ko60"] == "도4")
    for k, v in res["yin"].items():
        if k in ("noise", "silence"):
            chk(f"yin {k} unvoiced", v["voiced"] is False)
        else:
            chk(f"yin {k} freq accurate (cents {v.get('cents')})", v["voiced"] and abs(v.get("cents", 99)) < 12)
    chk("detector 440Hz voiced", res["detector"]["voiced"] and abs(res["detector"]["freq"] - 440) < 4)
    mids = [n["m"] for n in res["analyzer"]["notes"]]
    chk("analyzer detected 5 notes with right pitches " + str(mids), mids == [57, 61, 64, 69, 72])
    for k, v in res["tempo"].items():
        cents = 0
        chk(f"tempo {k} -> {v['bpm']} BPM (expected {v['expected']}, {v['beats']} beats, conf {v['conf']})",
            v["bpm"] is not None and abs(v["bpm"] - v["expected"]) <= 3.0 and v["beats"] >= 8)
    sh = res["shift"]
    for key in ("up4", "down3", "same", "up6"):
        v = sh[key]
        good = v["voiced"] and v["freq"] is not None and abs(1200 * (v["freq"] / v["expected"]).__class__(0)) >= 0  # placeholder
        import math
        cents = 1200 * math.log2(v["freq"] / v["expected"]) if v["freq"] else 9999
        chk(f"shift {key}: {v['freq']} vs {v['expected']} ({cents:+.1f} cents), rms={v['rms']}", v["voiced"] and abs(cents) < 15 and v["rms"] > 0.05 and abs(v["dur"] - 2.0) < 0.05)
    chk("3 built-in songs", len(res["songs"]) == 3)
    for s in res["songs"]:
        chk(f"song {s['id']} duration={s['duration']} notes={s['notes']} lines={s['lines']} bars={s['bars']}", s["notes"] > 20 and s["lines"] >= 4 and s["linesOk"])
    print("OVERALL:", "PASS" if ok and not errors else "FAIL")
    sys.exit(0 if ok and not errors else 1)


if __name__ == "__main__":
    main()
