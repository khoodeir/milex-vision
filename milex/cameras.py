"""Finds cameras on the restaurant's own network and checks a connection before it is saved."""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import re
import secrets
import socket
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import unquote, urlsplit

from .sources import BRANDS, brand_url

PROBE = """<?xml version="1.0" encoding="UTF-8"?><e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"
xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
xmlns:n="http://www.onvif.org/ver10/network/wsdl"><e:Header><w:MessageID>uuid:{id}</w:MessageID>
<w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
<w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header>
<e:Body><d:Probe><d:Types>n:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>"""
MAKERS = {"hikvision": "hikvision", "hilook": "hikvision", "dahua": "dahua", "imou": "dahua", "amcrest": "dahua",
          "tapo": "tapo", "tp-link": "tapo", "reolink": "reolink", "uniview": "uniview", "unv": "uniview"}


# ---------------------------------------------------------------- discovery
def my_addresses() -> list[str]:
    try:
        found = {a[4][0] for a in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
    except OSError:
        found = set()
    return sorted(a for a in found if ipaddress.ip_address(a).is_private and not a.startswith(("127.", "169.254.")))


def parse_onvif(text: str) -> dict:
    """What a camera says about itself in its answer to the probe."""
    words = unquote(" ".join(re.findall(r"onvif://www\.onvif\.org/(?:name|hardware)/(\S+?)(?=[\s<])", text)))
    brand = next((b for k, b in MAKERS.items() if k in text.lower()), "")
    return {"name": words.replace("_", " ")[:60], "brand": brand}


def ask_onvif(address: str, wait: float = 3.0) -> dict[str, dict]:
    found: dict[str, dict] = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(0.5)
        try:
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(address))
            s.bind((address, 0))
            s.sendto(PROBE.format(id=uuid.uuid4()).encode(), ("239.255.255.250", 3702))
        except OSError:
            return found
        end = time.monotonic() + wait
        while time.monotonic() < end:
            try:
                data, (host, _) = s.recvfrom(65535)
                found[host] = parse_onvif(data.decode("utf8", "replace"))
            except socket.timeout:
                continue
            except OSError:
                break
    return found


def port_open(host: str, port: int = 554, timeout: float = 0.7) -> bool:
    try:
        with socket.create_connection((host, port), timeout):
            return True
    except OSError:
        return False


def discover(addresses: list[str] | None = None) -> list[dict]:
    """Everything that looks like a camera or a recorder on the networks this computer is connected to."""
    mine = my_addresses() if addresses is None else addresses
    hosts = sorted({str(h) for a in mine for h in ipaddress.ip_network(f"{a}/24", strict=False).hosts()} - set(mine))
    with ThreadPoolExecutor(96) as pool:
        onvif = [pool.submit(ask_onvif, a) for a in mine]
        streams = {h for h, ok in zip(hosts, pool.map(port_open, hosts)) if ok}
        named = {h: v for f in onvif for h, v in f.result().items()}
    order = lambda h: tuple(map(int, h.split(".")))
    return [{"host": h, "rtsp": h in streams, **named.get(h, {"name": "", "brand": ""})}
            for h in sorted(streams | {h for h in named if h.count(".") == 3}, key=order)]


# ---------------------------------------------------------------- one RTSP question
def _answer(challenge: str, user: str, password: str, uri: str) -> str:
    if challenge.lower().startswith("basic"):
        return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    part = dict(re.findall(r'(\w+)="?([^",]+)"?', challenge))
    algorithm = part.get("algorithm", "MD5")
    md = lambda t: hashlib.new("sha256" if algorithm.upper() == "SHA-256" else "md5", t.encode()).hexdigest()
    realm, nonce = part.get("realm", ""), part.get("nonce", "")
    a, b = md(f"{user}:{realm}:{password}"), md(f"DESCRIBE:{uri}")
    out = f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}"'
    if "auth" in part.get("qop", ""):
        cn = secrets.token_hex(8)
        proof = md(f"{a}:{nonce}:00000001:{cn}:auth:{b}")
        out += f', qop=auth, nc=00000001, cnonce="{cn}", response="{proof}"'
    else:
        out += ', response="' + md(f"{a}:{nonce}:{b}") + '"'
    if "algorithm" in part:
        out += f", algorithm={algorithm}"
    return out + (', opaque="' + part["opaque"] + '"' if "opaque" in part else "")


def describe(url: str, timeout: float = 5.0) -> int:
    """RTSP status of a stream address: 200 works, 401 wrong login, 404 no such channel, 0 not an RTSP device."""
    p = urlsplit(url)
    host, port = p.hostname or "", p.port or 554
    uri = f"rtsp://{host}:{port}{p.path}" + (f"?{p.query}" if p.query else "")
    code, auth = 0, ""
    with socket.create_connection((host, port), timeout) as s:
        s.settimeout(timeout)
        for seq in (1, 2):
            s.sendall((f"DESCRIBE {uri} RTSP/1.0\r\nCSeq: {seq}\r\nAccept: application/sdp\r\n"
                       + (f"Authorization: {auth}\r\n" if auth else "") + "\r\n").encode())
            data = b""
            while b"\r\n\r\n" not in data and len(data) < 65536:
                chunk = s.recv(4096)
                if not chunk:
                    break
                data += chunk
            head, _, body = data.partition(b"\r\n\r\n")
            head = head.decode("utf8", "replace")
            found = re.match(r"RTSP/1\.\d (\d+)", head)
            code = int(found.group(1)) if found else 0
            if code != 401 or auth or not p.username:
                break
            size = int((re.search(r"(?im)^content-length:\s*(\d+)", head) or [0, 0])[1])
            while len(body) < size:            # finish this answer before asking again
                chunk = s.recv(4096)
                if not chunk:
                    break
                body += chunk
            offers = re.findall(r"(?im)^www-authenticate:\s*(.+?)\s*$", head)
            if not offers:
                break
            offer = next((o for o in offers if o.lower().startswith("digest")), offers[0])
            auth = _answer(offer, unquote(p.username), unquote(p.password or ""), uri)
    return code


SAY = {
    "host": "مفيش جهاز بيرد على العنوان ده. راجع الـ IP، واتأكد إن الكمبيوتر على نفس شبكة الكاميرات",
    "port": "الجهاز موجود بس بورت الكاميرا مقفول. فعّل RTSP من إعدادات الكاميرا أو الـ DVR، أو راجع رقم البورت",
    "login": "اسم المستخدم أو الباسورد غلط",
    "path": "الجهاز بيرد بس القناة دي مش موجودة. راجع الماركة أو رقم القناة",
    "rtsp": "الجهاز ده مش كاميرا، أو مش بيدعم RTSP",
}


def why(url: str) -> str:
    """Empty when the stream answers, otherwise what to fix, in the owner's words."""
    p = urlsplit(url)
    try:
        code = describe(url)
    except ConnectionRefusedError:
        return SAY["port"]
    except (socket.timeout, OSError):
        reachable = any(port_open(p.hostname or "", n, 1.0) for n in (80, 443, 8000))
        return SAY["port"] if reachable else SAY["host"]
    return "" if code == 200 else SAY.get({401: "login", 403: "login", 0: "rtsp"}.get(code, "path"), "")


def find_channels(host, user="", password="", port=554, brand="", sub=True, most=32) -> dict:
    """Work out the make if it is not given, then list every channel that has a picture."""
    tries = [brand] if brand else list(BRANDS)
    error = ""
    for b in tries:
        error = why(brand_url(b, host, user, password, 1, sub, port))
        if not error:
            break
        if error != SAY["path"]:       # a wrong login or a dead host is the same for every make
            return {"brand": brand, "channels": [], "error": error}
    if error:
        return {"brand": brand, "channels": [], "error": SAY["path"]}

    def works(channel):
        try:
            return describe(brand_url(b, host, user, password, channel, sub, port)) == 200
        except OSError:
            return False

    channels = [1]
    if "{ch}" in BRANDS[b]:
        with ThreadPoolExecutor(4) as pool:          # recorders refuse too many callers at once
            for first in range(2, most + 1, 4):
                batch = [c for c, ok in zip(range(first, first + 4), pool.map(works, range(first, first + 4))) if ok]
                channels += batch
                if not batch:
                    break
    return {"brand": b, "channels": channels, "error": ""}
