import asyncio
from collections.abc import Awaitable, Callable, Sequence
import ipaddress
import socket
from urllib.parse import urlsplit
import zlib

import httpx

from ..config import ResearchError, ResearchSettings

Resolver = Callable[[str, int], Awaitable[Sequence[str]]]
Address = ipaddress.IPv4Address | ipaddress.IPv6Address
# Some sites, such as Wikipedia, refuse the default agent name of an HTTP library.
USER_AGENT = "Mozilla/5.0 (compatible; ResearchLead/0.1)"


def public_url(value: str) -> httpx.URL:
    """Normalize a web URL and reject unsafe syntax before it reaches DNS."""
    try:
        if not value or len(value) > 2048 or any(ord(char) <= 32 or ord(char) == 127 for char in value):
            raise ValueError
        parts = urlsplit(value)
        url = httpx.URL(value)
        host = url.raw_host.decode("ascii").rstrip(".")
        if (url.scheme not in {"http", "https"} or not host or "@" in parts.netloc
                or "\\" in value or "%" in url.host or url.port not in (None, 80, 443)):
            raise ValueError
        canonical = url.copy_with(host=host, raw_path=url.raw_path, fragment=None)
    except (httpx.InvalidURL, UnicodeError, ValueError):
        raise ResearchError("Use a valid HTTP or HTTPS URL on port 80 or 443 without credentials.") from None
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if host == "localhost" or host.endswith(".localhost") or (literal is not None and not _public_address(literal)):
        raise ResearchError("The page address is blocked.")
    return canonical


def _public_address(address: Address) -> bool:
    if isinstance(address, ipaddress.IPv6Address):
        if address.scope_id is not None:
            return False
        if address.ipv4_mapped is not None:
            return _public_address(address.ipv4_mapped)
        if address in ipaddress.IPv6Network("64:ff9b::/96"):
            return _public_address(ipaddress.IPv4Address(int(address) & 0xFFFFFFFF))
        if address.sixtofour is not None:
            return _public_address(address.sixtofour)
        if (address not in ipaddress.IPv6Network("2000::/3") or address.teredo is not None
                or address in ipaddress.IPv6Network("2001::/23")
                or address in ipaddress.IPv6Network("3fff::/20")):
            return False
    elif address in ipaddress.IPv4Network("192.0.0.0/24") or str(address) == "168.63.129.16":
        return False
    return address.is_global and not (address.is_multicast or address.is_reserved)


async def resolve(host: str, port: int) -> list[str]:
    records = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [record[4][0] for record in records]


class PageFetcher:
    def __init__(self, settings: ResearchSettings, *, resolver: Resolver = resolve, transport=None):
        self._settings = settings
        self._resolve = resolver
        self._transport = transport

    async def read(self, value: str, *, pdf: bool = False) -> tuple[str, bytes, str]:
        url = public_url(value)
        search_host = httpx.URL(self._settings.searxng_url).host.rstrip(".").lower()
        try:
            async with asyncio.timeout(self._settings.fetch_timeout):
                for hop in range(6):
                    host = url.raw_host.decode("ascii")
                    if url.host.rstrip(".").lower() == search_host:
                        raise ResearchError("The page address is blocked.")
                    port = url.port or (443 if url.scheme == "https" else 80)
                    try:
                        literal = ipaddress.ip_address(host)
                    except ValueError:
                        literal = None
                    addresses = [literal] if literal is not None else list(dict.fromkeys(
                        ipaddress.ip_address(address) for address in await self._resolve(host, port)
                    ))
                    if not addresses or not all(map(_public_address, addresses)):
                        raise ResearchError("The page address is blocked.")
                    # A new pool per hop prevents reuse of a connection certified for another host.
                    async with httpx.AsyncClient(
                        transport=self._transport, trust_env=False, follow_redirects=False,
                    ) as client:
                        response = await self._connect(client, url, addresses, host)
                        try:
                            if response.status_code in (301, 302, 303, 307, 308):
                                location = response.headers.get("location")
                                if not location or hop == 5:
                                    raise ResearchError("The page exceeded its redirect limit or returned an invalid redirect.")
                                if any(ord(char) <= 32 or ord(char) == 127 for char in location):
                                    raise ResearchError("The page returned an invalid redirect.")
                                url = public_url(str(url.join(location)))
                                continue
                            if not 200 <= response.status_code < 300:
                                raise ResearchError(f"The page returned HTTP status {response.status_code}.")
                            mime = response.headers.get("content-type", "").partition(";")[0].strip().lower()
                            page_types = {"text/html", "application/xhtml+xml", "text/plain"}
                            if pdf and mime in page_types:
                                raise ResearchError("This URL contains a page. Please use read_page.")
                            if not pdf and mime == "application/pdf":
                                raise ResearchError("This URL contains a PDF. Please use read_pdf.")
                            if mime not in ({"application/pdf"} if pdf else page_types):
                                raise ResearchError("The page returned an unsupported content type.")
                            limit = self._settings.pdf_bytes if pdf else self._settings.html_bytes
                            return str(url), await self._body(response, limit), mime
                        finally:
                            await response.aclose()
        except (httpx.TimeoutException, TimeoutError):
            raise ResearchError("The page request timed out.") from None
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, OSError, zlib.error):
            raise ResearchError("The page could not be retrieved.") from None

    @staticmethod
    async def _connect(client, url, addresses, host):
        for index, address in enumerate(addresses):
            request = client.build_request(
                "GET", url.copy_with(host=str(address)),
                headers={"Host": url.netloc.decode("ascii"), "Accept-Encoding": "gzip",
                         "User-Agent": USER_AGENT},
                extensions={"sni_hostname": host},
            )
            try:
                return await client.send(request, stream=True)
            except (httpx.ConnectError, httpx.ConnectTimeout):
                if index == len(addresses) - 1:
                    raise

    @staticmethod
    async def _body(response: httpx.Response, limit: int) -> bytes:
        encoding = response.headers.get("content-encoding", "identity").strip().lower()
        if encoding not in {"identity", "gzip"}:
            raise ResearchError("The page returned an unsupported content encoding.")
        inflater = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == "gzip" else None
        body = bytearray()
        wire_bytes = 0
        async for chunk in response.aiter_raw(chunk_size=32_768):
            wire_bytes += len(chunk)
            if wire_bytes > limit:
                raise ResearchError("The page exceeded its size limit.")
            remaining = limit - len(body)
            data = inflater.decompress(chunk, remaining + 1) if inflater else chunk
            if len(data) > remaining:
                raise ResearchError("The page exceeded its decoded size limit.")
            body.extend(data)
        if inflater and (not inflater.eof or inflater.unused_data):
            raise ResearchError("The page returned invalid compressed data.")
        return bytes(body)
