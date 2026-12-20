# -*- coding: utf-8 -*-
"""Quick smoke: load the app locally, capture console errors, screenshot each tab."""
import functools, http.server, os, socketserver, sys, threading, time
os.environ.setdefault("LD_LIBRARY_PATH", "/workspace/.cache/chromelibs/root/usr/lib/x86_64-linux-gnu")
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "checks", "shots")
os.makedirs(OUT, exist_ok=True)
PORT = 8793


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def serve():
    handler = functools.partial(Quiet, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main():
    httpd = serve()
    errs = []
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--autoplay-policy=no-user-gesture-required",
                                    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
        ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
        ctx.grant_permissions(["microphone"])
        pg = ctx.new_page()
        pg.on("console", lambda m: errs.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
        pg.on("pageerror", lambda e: errs.append("pageerror: " + str(e)))
        pg.goto(f"http://127.0.0.1:{PORT}/", wait_until="load")
        pg.wait_for_timeout(1200)
        pg.screenshot(path=os.path.join(OUT, "smoke_1_practice.png"), full_page=True)
        print("title:", pg.title())
        print("song:", pg.evaluate("() => window.PitchCoach.state.song && window.PitchCoach.state.song.title"))
        print("notes:", pg.evaluate("() => window.PitchCoach.state.song.notes.length"))
        pg.click('.tab[data-tab="doremi"]'); pg.wait_for_timeout(400)
        pg.screenshot(path=os.path.join(OUT, "smoke_2_doremi.png"), full_page=True)
        pg.click('.tab[data-tab="finder"]'); pg.wait_for_timeout(400)
        pg.screenshot(path=os.path.join(OUT, "smoke_3_finder.png"), full_page=True)
        pg.click('.tab[data-tab="records"]'); pg.wait_for_timeout(400)
        pg.screenshot(path=os.path.join(OUT, "smoke_4_records.png"), full_page=True)
        b.close()
    httpd.shutdown()
    print("ERRORS:", errs)


if __name__ == "__main__":
    main()
