"""Verify GHCR push access without committing an image, tag or blob."""
from base64 import b64encode
from http.client import HTTPException, HTTPSConnection
import json
import os
import re
from urllib.parse import unquote, urlsplit

BLOBS = "/v2/vamdawn/noticeflow/blobs/"


def cancellation_target(location):
    """Accept one opaque session ID on the fixed GHCR upload endpoint only."""
    if not location:
        return None, "missing Location"
    if any(ord(c) <= 32 or ord(c) >= 127 for c in location) or "#" in location:
        return None, "invalid Location syntax"
    try:
        url = urlsplit(location)
    except ValueError:
        return None, "invalid URL"
    if not location.startswith("/") or location.startswith("//"):
        if url.scheme != "https" or url.netloc.lower() not in ("ghcr.io", "ghcr.io:443"):
            return None, "unexpected origin"
    # GHCR may use singular /upload/ and an opaque signed ID rather than a UUID.
    match = re.fullmatch(BLOBS + r"uploads?/(.*)", url.path)
    if not match:
        return None, "unexpected upload endpoint"
    identifier = unquote(match[1])
    if identifier in (".", "..") or not re.fullmatch(r"[a-zA-Z0-9._~!$&'()*+,;=:@-]+", identifier):
        return None, "unexpected session ID format"
    return url.path + ("?" + url.query if url.query else ""), None


def verify(actor, credential):
    # Use a fixed TLS origin and never follow redirects with either credential.
    client = HTTPSConnection("ghcr.io", timeout=20)

    def request(method, path, authorization, expected):
        headers = {"Authorization": authorization}
        if method != "GET":
            headers["Content-Length"] = "0"
        client.request(method, path, headers=headers)
        reply = client.getresponse()
        body = reply.read()
        if reply.status != expected:
            raise RuntimeError(f"GHCR {method} returned HTTP {reply.status}")
        return body, reply.getheader("Location")

    try:
        basic = b64encode(f"{actor}:{credential}".encode()).decode()
        body, _ = request("GET", "/token?service=ghcr.io&scope=repository:vamdawn/noticeflow:pull,push",
                          f"Basic {basic}", 200)
        bearer = "Bearer " + json.loads(body)["token"]
        _, location = request("POST", BLOBS + "uploads/", bearer, 202)
        # HTTP 202 proves push access. OCI cancellation is best effort, never log its URL.
        path, reason = cancellation_target(location)
        if not path:
            return "skipped cancellation: " + reason
        try:
            request("DELETE", path, bearer, 204)
        except RuntimeError as error:
            return str(error)
        except (HTTPException, OSError):
            return "cancellation request failed"
        return "cancelled"
    finally:
        client.close()


if __name__ == "__main__":
    result = verify(os.environ["GITHUB_ACTOR"], os.environ["GITHUB_TOKEN"])
    print("GHCR accepted an empty Noticeflow upload (HTTP 202). No image, tag or blob was written.")
    if result == "cancelled":
        print("GHCR cancelled the empty upload (HTTP 204).")
    else:
        print(f"::warning::Empty upload cleanup was not confirmed ({result}). The session may expire.")
