"""Read OwnBot's public release manifests and verify their registry references."""

from dataclasses import dataclass
from hashlib import sha256
from http.client import HTTPException
import json
import re
from urllib.error import URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from deployment import ProofError, command


REPO = "Hieuej147/OwnBot"
ORIGIN = f"https://github.com/{REPO}"
PREFIX = f"ghcr.io/{REPO.lower()}"
ASSET = "release-manifest.txt"
TAG = re.compile(r"v[A-Za-z0-9_][A-Za-z0-9_.-]{0,126}")
STABLE = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
COMMIT = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SERVICES = ("app", "edge", "supervisor", "agent-computer", "egress-proxy")
KEYS = {service: f"OWNBOT_{service.replace('-', '_').upper()}_DIGEST" for service in SERVICES}
ACCEPT = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
))


def stable_version(tag):
    match = STABLE.fullmatch(tag)
    if not match:
        raise ProofError("Choose a stable vMAJOR.MINOR.PATCH version for updates.")
    return tuple(map(int, match.groups()))


@dataclass(frozen=True)
class Manifest:
    version: str
    commit: str
    pins: dict
    text: str

    @classmethod
    def parse(cls, text, expected=None):
        lines = text.splitlines()
        version = lines[0].removeprefix("# Release ") if lines and lines[0].startswith("# Release ") else ""
        commit = lines[1].removeprefix("# Commit ") if len(lines) > 1 and lines[1].startswith("# Commit ") else ""
        if not TAG.fullmatch(version) or (expected is not None and version != expected) or not COMMIT.fullmatch(commit):
            raise ProofError("Release manifest version or commit is invalid.")
        pins = {}
        validators = {"OWNBOT_IMAGE_PREFIX": lambda value: value == PREFIX,
                      **dict.fromkeys(KEYS.values(), DIGEST.fullmatch)}
        for line in lines[2:]:
            key, _, value = line.partition("=")
            if key not in validators or key in pins or not validators[key](value):
                raise ProofError("Release manifest contains an invalid or repeated image pin.")
            pins[key] = value
        if pins.keys() != validators.keys():
            raise ProofError("Release manifest does not contain the complete image set.")
        return cls(version, commit, pins, text.rstrip("\n") + "\n")

    def image(self, service):
        return f"{PREFIX}-{service}@{self.pins[KEYS[service]]}"


def download(url, limit, failure):
    return command(("curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
                    "--max-time", "30", "--max-filesize", str(limit), url), failure, timeout=35)


def fetch(version):
    if not TAG.fullmatch(version):
        raise ProofError("Invalid release tag.")
    text = download(f"{ORIGIN}/releases/download/{version}/{ASSET}", 4096,
                    "Could not download the public release manifest.")
    return Manifest.parse(text, version)


def latest():
    versions = []
    page = 1
    while True:
        try:
            releases = json.loads(download(
                f"https://api.github.com/repos/{REPO}/releases?per_page=100&page={page}", 8_000_000,
                "Could not list OwnBot releases."))
            if not isinstance(releases, list):
                raise ValueError("Expected a release list.")
            for release in releases:
                tag = release["tag_name"]
                if (not release["draft"] and not release["prerelease"] and STABLE.fullmatch(tag)
                        and any(asset["name"] == ASSET and asset["state"] == "uploaded" for asset in release["assets"])):
                    versions.append(tag)
        except (ValueError, KeyError, TypeError):
            raise ProofError("Invalid response while listing OwnBot releases.") from None
        if len(releases) < 100:
            break
        page += 1
    if not versions:
        raise ProofError("No stable OwnBot release with a public manifest was found.")
    return max(versions, key=stable_version)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        # GHCR serves manifests directly. Never pass a pull token to another origin.
        return None


def registry_get(path, headers, limit):
    with build_opener(NoRedirect()).open(Request("https://ghcr.io" + path, headers=headers), timeout=15) as response:
        data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError("Registry response too large.")
        return data


def verify_images(manifest):
    for service in SERVICES:
        package = f"{REPO.lower()}-{service}"
        scope = urlencode({"service": "ghcr.io", "scope": f"repository:{package}:pull"})
        try:
            token = json.loads(registry_get(f"/token?{scope}", {}, 32_768))["token"]
            if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token):
                raise ValueError("Invalid registry token.")
            headers = {"Accept": ACCEPT, "Authorization": f"Bearer {token}"}
            digest = manifest.pins[KEYS[service]]
            # A later version can publish from the same commit and move its shared sha tag.
            for reference in (manifest.version, digest):
                data = registry_get(f"/v2/{package}/manifests/{reference}", headers, 4_000_000)
                if f"sha256:{sha256(data).hexdigest()}" != digest:
                    raise ValueError("Image digest mismatch.")
        except (OSError, HTTPException, URLError, KeyError, TypeError, ValueError):
            raise ProofError(f"Could not verify the {service} image against the release tag and manifest digest.") from None
