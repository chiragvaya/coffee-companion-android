"""Test harness: serves the app's assets and emulates the Android bridge
(window.Native) over HTTP, talking to a (mock) GaggiMate with the same rules
the Java code uses. Run: python3 native_proxy.py <gaggimate_port> <serve_port>"""
import base64, json, os, socket, struct, sys, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ASSETS = os.path.join(os.path.dirname(__file__), "..", "app", "src", "main", "assets")
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "coffee-companion"))
from gaggimate import _WS  # reuse the stdlib websocket client


def ws_call(a):
    ws = _WS(a["host"], int(a["port"]), a["timeoutMs"] / 1000)
    try:
        if a["message"]:
            ws.sock.sendall(b"")  # no-op
            ws.send(json.loads(a["message"]))
        end = time.time() + a["timeoutMs"] / 1000
        while time.time() < end:
            d = json.loads(ws.recv())
            if d.get("tp") == a["responseTp"] and (not a["rid"] or d.get("rid") in (None, "", a["rid"])):
                return json.dumps(d)
        raise RuntimeError("No reply")
    finally:
        ws.close()


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path.split("?")[0].lstrip("/") or "index.html"
        f = os.path.join(ASSETS, p)
        if not os.path.isfile(f):
            f = os.path.join(ASSETS, "index.html")
        data = open(f, "rb").read()
        self.send_response(200)
        self.send_header("Content-Type", "application/javascript" if f.endswith(".js") else "text/html")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        m, a = req["method"], req["args"]
        try:
            if m == "ws":
                out = ws_call(a)
            elif m == "get":
                with urllib.request.urlopen(a["url"], timeout=8) as r:
                    out = base64.b64encode(r.read()).decode()
            else:
                raise RuntimeError("not available in tests")
            res = {"ok": True, "payload": out}
        except Exception as e:
            res = {"ok": False, "payload": str(e)}
        body = json.dumps(res).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)


SHIM = """
window.Native = {
  call(id, method, args) {
    fetch('/native', {method: 'POST', body: JSON.stringify({method, args: JSON.parse(args)})})
      .then(r => r.json()).then(r => window.__nativeCb(id, r.ok, r.payload));
  },
  readStore() { return localStorage.getItem('cc'); },
  writeStore(s) { localStorage.setItem('cc', s); },
};
"""

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
