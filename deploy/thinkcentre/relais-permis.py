#!/usr/bin/python3
"""relais-permis: the HTTP relay the permit sweeps read some hosts through.

Installed on the house machine as /usr/local/sbin/relais-permis, run by
relais-permis.service under the system user `relais` (no shell, no sudo), and
reached from the server's container through relais-permis-tunnel.service
(`ssh -N -R 172.22.0.1:3128:127.0.0.1:3128`). docs/DEPLOY.md, "Hosts read
through a relay", describes the whole set-up.

WHY. Some hosts of public legal postings drop or refuse every connection from
the server's address and serve the house normally:
  - 2026-11-15: ten small towns' WordPress sites (the server's previous
    address);
  - 2026-12-03, after the move to a new server and a new IPv4 address: the
    Cart@DS boards on geosphere.fr and the custom domains in front of them,
    every Sirap PU, every DematDOC register, the e-permis API (clicmap.fr) and
    a few towns' own sites, about 300 hosts in all. The first night on the new
    address read 279 of 1 854 Cart@DS municipalities and 1 of 1 986 Sirap ones.
The pacing, the user agent and the robots.txt check stay on the server side,
keyed on the site's own address; this relay only carries the request.

WHAT IT DOES:
  - listens on 127.0.0.1:3128 only;
  - GET or POST /fetch?url=<encoded url>: performs the same request (POST with
    its body, 1 MB at most), follows redirects (each one checked against the
    allowlist; a POST redirected by 301/302/303 becomes a GET, as in a
    browser), and returns the status, the body and the headers in RENDERED,
    every Set-Cookie included;
  - forwards the request headers in FORWARDED (cookies, the form's
    Content-Type, Referer/Origin, the e-permis Authorization and Env...);
  - refuses any host missing from /etc/relais-permis/hotes, any non-standard
    port, any other method. In that file a line is a host; a line starting
    with "." is a domain and every host under it. Restart after an edit:
    `sudo systemctl restart relais-permis`;
  - caps a body at 64 MB (the server's largest reader ceiling) and a request
    at 55 s (under the 60 s of the server's PDF reader);
  - marks its OWN failures (host refused, site unreachable, body too large)
    with X-Relay-Error: the server reads them as a site that did not answer,
    tried again the next night, never as the site's answer;
  - GET /sante answers 200 "ok" (to check the tunnel).

Local test:
  curl 'http://127.0.0.1:3128/fetch?url=https%3A%2F%2Fherny.fr%2Frobots.txt'
"""
import http.client
import http.server
import os
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

# The two overrides exist for a test run on another machine; the unit sets neither.
LISTEN = ("127.0.0.1", int(os.environ.get("RELAIS_PERMIS_PORT", "3128")))
HOSTS_FILE = os.environ.get("RELAIS_PERMIS_HOTES", "/etc/relais-permis/hotes")
BODY_MAX = 64 * 1024 * 1024
REQUEST_BODY_MAX = 1024 * 1024
TOTAL_TIMEOUT_S = 55
SOCKET_TIMEOUT_S = 30
MAX_REDIRECTS = 5
FORWARDED = (
    "Accept", "Accept-Language", "User-Agent", "If-None-Match", "If-Modified-Since",
    "Content-Type", "Cookie", "Referer", "Origin", "X-Requested-With",
    "Authorization", "Env", "X-Tenant-Id",
)
RENDERED = (
    "Content-Type", "Content-Encoding", "Content-Disposition", "ETag", "Last-Modified", "Retry-After",
)
DEFAULT_AGENT = "Surplomb/1.0 (ads scan; +https://github.com/mml-studio/surplomb)"
# Four sweeps read at once, one request each, plus the odd visitor's board:
# six in flight bounds the memory at 6 x 64 MB, under the unit's MemoryMax.
IN_FLIGHT = threading.BoundedSemaphore(6)


def read_allowlist(path):
    """(hosts, domains): a line is a host; a line starting with "." a domain."""
    hosts, domains = set(), set()
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.split("#", 1)[0].strip().lower().rstrip(".")
            if line.startswith("*."):
                line = line[1:]
            if line.startswith(".") and len(line) > 1:
                domains.add(line[1:])
            elif line:
                hosts.add(line)
    return frozenset(hosts), frozenset(domains)


HOSTS, DOMAINS = read_allowlist(HOSTS_FILE)


def allowed_host(hostname):
    host = hostname.lower().rstrip(".")
    if host in HOSTS:
        return True
    return any(host == domain or host.endswith("." + domain) for domain in DOMAINS)


class Refusal(Exception):
    """A failure of the relay, not an answer of the site: sent with X-Relay-Error."""

    def __init__(self, status, reason):
        super().__init__(reason)
        self.status = status
        self.reason = reason


def check(url):
    """The URL if it names an allowed host on its standard port; Refusal otherwise."""
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        raise Refusal(400, "bad-url") from None
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        raise Refusal(400, "bad-url")
    if port is not None and port != {"http": 80, "https": 443}[parts.scheme]:
        raise Refusal(403, "port-not-allowed")
    if not allowed_host(parts.hostname):
        raise Refusal(403, "host-not-allowed")
    return url


class CheckedRedirects(urllib.request.HTTPRedirectHandler):
    max_redirections = MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        check(newurl)  # a redirect to a host outside the allowlist is refused
        return super().redirect_request(req, fp, code, msg, headers, newurl)


OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    CheckedRedirects(),
    urllib.request.HTTPSHandler(context=ssl.create_default_context()),
)


def read_capped(response, deadline):
    chunks, size = [], 0
    while True:
        if time.monotonic() > deadline:
            raise Refusal(504, "timeout")
        chunk = response.read(256 * 1024)
        if not chunk:
            return b"".join(chunks)
        size += len(chunk)
        if size > BODY_MAX:
            raise Refusal(502, "too-large")
        chunks.append(chunk)


class Relay(http.server.BaseHTTPRequestHandler):
    server_version = "relais-permis/2"
    sys_version = ""

    def log_request(self, code="-", size="-"):  # one line of our own per request, below
        pass

    def log_message(self, fmt, *args):  # http.server's errors go to journald
        sys.stdout.write("%s\n" % (fmt % args))
        sys.stdout.flush()

    def answer(self, status, body, headers=(), error=None):
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        if error:
            self.send_header("X-Relay-Error", error)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.handle_fetch("GET")

    def do_POST(self):
        self.handle_fetch("POST")

    def refuse_method(self):
        self.answer(405, b"GET and POST only\n", error="method-not-allowed")

    do_PUT = do_DELETE = do_PATCH = do_HEAD = refuse_method

    def handle_fetch(self, method):
        start = time.monotonic()
        asked = urllib.parse.urlsplit(self.path)
        if method == "GET" and asked.path == "/sante":
            return self.answer(200, b"ok\n", [("Content-Type", "text/plain")])
        if asked.path != "/fetch":
            return self.answer(404, b"not found\n", error="not-found")
        url = (urllib.parse.parse_qs(asked.query).get("url") or [""])[0]
        host = urllib.parse.urlsplit(url).hostname or "?"
        body = None
        if method == "POST":
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length < 0 or length > REQUEST_BODY_MAX:
                return self.answer(413, b"request body too large\n", error="request-too-large")
            body = self.rfile.read(length)
        if not IN_FLIGHT.acquire(timeout=TOTAL_TIMEOUT_S):
            return self.answer(503, b"busy\n", error="busy")
        try:
            status, content, headers = self.relay(url, method, body, start)
            self.answer(status, content, headers)
            print(f"{method} {host} {status} {len(content)} B {int((time.monotonic() - start) * 1000)} ms", flush=True)
        except Refusal as refusal:
            self.answer(refusal.status, (refusal.reason + "\n").encode(), error=refusal.reason)
            print(f"{method} {host} REFUSED {refusal.status} {refusal.reason}", flush=True)
        finally:
            IN_FLIGHT.release()

    def relay(self, url, method, body, start):
        check(url)
        headers = {name: self.headers[name] for name in FORWARDED if self.headers.get(name)}
        headers.setdefault("User-Agent", DEFAULT_AGENT)
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        deadline = start + TOTAL_TIMEOUT_S
        try:
            response = OPENER.open(request, timeout=SOCKET_TIMEOUT_S)
        except urllib.error.HTTPError as e:
            response = e  # the site's 4xx/5xx/304, returned as they are
        except Refusal:
            raise
        except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError,
                ssl.SSLError, http.client.HTTPException, OSError) as e:
            reason = getattr(e, "reason", e)
            if isinstance(reason, Refusal):
                raise reason from None
            print(f"{urllib.parse.urlsplit(url).hostname} unreachable: {reason}", flush=True)
            raise Refusal(502, "upstream-unreachable") from None
        try:
            content = read_capped(response, deadline)
        except Refusal:
            raise
        except (socket.timeout, TimeoutError, ConnectionError, http.client.HTTPException, OSError):
            raise Refusal(502, "upstream-unreachable") from None
        finally:
            response.close()
        rendered = [(name, response.headers[name]) for name in RENDERED if response.headers.get(name)]
        rendered += [("Set-Cookie", value) for value in response.headers.get_all("Set-Cookie") or []]
        return getattr(response, "status", None) or response.code, content, rendered


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 16


if __name__ == "__main__":
    print(f"relais-permis: {len(HOSTS)} hosts and {len(DOMAINS)} domains allowed, "
          f"listening on {LISTEN[0]}:{LISTEN[1]}", flush=True)
    Server(LISTEN, Relay).serve_forever()
