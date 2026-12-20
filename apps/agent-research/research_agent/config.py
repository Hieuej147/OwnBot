from collections.abc import Mapping
from dataclasses import dataclass, field
from ipaddress import ip_address, ip_network, IPv6Address
from math import isfinite
import re
from urllib.parse import unquote, urlsplit

import httpx


def _search_base(value: str) -> str:
    if not value:
        return ""
    try:
        parts = urlsplit(value)
        url = httpx.URL(value)
        host = url.host.rstrip(".")
        if (url.scheme not in {"http", "https"} or not host or "@" in parts.netloc
                or "?" in value or "#" in value or "\\" in value or "%" in parts.netloc
                or any(ord(char) <= 32 or ord(char) == 127 for char in unquote(value))
                or (url.port is not None and not 1 <= url.port <= 65535)):
            raise ValueError
        if url.scheme == "http":
            try:
                address = ip_address(host)
            except ValueError:
                if (not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", url.host)
                        or re.fullmatch(r"[0-9]+|0x[0-9a-f]+", host)):
                    raise ValueError
            else:
                if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
                    address = address.ipv4_mapped
                local_ranges = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")
                if not address.is_loopback and not any(address in ip_network(net) for net in local_ranges):
                    raise ValueError
    except (ValueError, httpx.InvalidURL):
        raise ValueError("SEARXNG_URL requires an HTTPS base URL or a local HTTP base URL without credentials, query or fragment") from None
    return str(url).rstrip("/")


@dataclass(frozen=True, slots=True)
class ResearchSettings:
    searxng_url: str = field(default="", repr=False)
    searxng_token: str = field(default="", repr=False)
    subagent_model: str | None = None
    searches: int = 20
    reads: int = 30
    tasks: int = 8
    parallel_tasks: int = 4
    fetch_timeout: float = 20
    extraction_timeout: float = 10
    html_bytes: int = 5_000_000
    pdf_bytes: int = 20_000_000
    pdf_pages: int = 40
    text_chars: int = 24_000

    @classmethod
    def from_environment(cls, env: Mapping[str, str]) -> "ResearchSettings":
        def number(name, default, maximum, parse=int):
            raw = env.get(f"AGENT_RESEARCH_{name}") or str(default)
            try:
                value = parse(raw)
                if isfinite(value) and 0 < value <= maximum:
                    return value
            except (ValueError, OverflowError):
                pass
            raise ValueError(f"AGENT_RESEARCH_{name} must be positive and at most {maximum}")

        token = env.get("SEARXNG_TOKEN", "")
        if token and (len(token) < 32 or not all(33 <= ord(char) <= 126 for char in token)):
            raise ValueError("SEARXNG_TOKEN must contain at least 32 printable non-space ASCII characters")
        return cls(
            searxng_url=_search_base(env.get("SEARXNG_URL", "").strip()),
            searxng_token=token,
            subagent_model=env.get("AGENT_SUBAGENT_LLM_MODEL", "").strip() or None,
            searches=number("SEARCHES", 20, 200),
            reads=number("READS", 30, 200),
            tasks=number("TASKS", 8, 50),
            parallel_tasks=number("PARALLEL_TASKS", 4, 16),
            fetch_timeout=number("FETCH_TIMEOUT_SECONDS", 20, 120, float),
            extraction_timeout=number("EXTRACTION_TIMEOUT_SECONDS", 10, 60, float),
            html_bytes=number("HTML_BYTES", 5_000_000, 20_000_000),
            pdf_bytes=number("PDF_BYTES", 20_000_000, 50_000_000),
            pdf_pages=number("PDF_PAGES", 40, 200),
            text_chars=number("TEXT_CHARS", 24_000, 100_000),
        )


class ResearchError(Exception):
    """A fixed, public error message suitable for a tool result."""
