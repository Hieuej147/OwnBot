import asyncio
from datetime import UTC, date, datetime
import re
from urllib.parse import unquote, urlsplit

import httpx
from pydantic import BaseModel, Field, ValidationError

from ..config import ResearchError
from . import SearchResponse, SearchResult


class _Hit(BaseModel):
    url: str
    title: str | None = None
    content: str | None = None
    publishedDate: str | None = None


class _Response(BaseModel):
    results: list[object]
    answers: list[object] = Field(default_factory=list)
    infoboxes: list[object] = Field(default_factory=list)
    unresponsive_engines: list[tuple[str, str]] = Field(default_factory=list)


def _utc_today() -> date:
    return datetime.now(UTC).date()


def _time_range(freshness: str | None, today: date) -> tuple[str | None, str | None]:
    if freshness is None:
        return None, None
    presets = {"pd": "day", "pw": "month", "pm": "month", "py": "year"}
    if freshness in presets:
        return presets[freshness], "The past-month filter was used for the requested week." if freshness == "pw" else None
    try:
        if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}to[0-9]{4}-[0-9]{2}-[0-9]{2}", freshness):
            raise ValueError
        start, end = map(date.fromisoformat, freshness.split("to"))
        if start > end:
            raise ValueError
    except ValueError:
        raise ResearchError("Use a valid freshness preset or date range.") from None

    age = (today - start).days
    for days, window in ((0, "day"), (29, "month"), (364, "year")):
        if age <= days:
            return window, f"The past-{window} filter was used for the requested dates. Verify publication dates."
    return None, "The requested dates exceed the past-year filter. All dates were searched. Verify publication dates."


def _result_url(value: str) -> str | None:
    if len(value) > 2048 or "\\" in value or any(ord(char) <= 32 or ord(char) == 127 for char in value):
        return None
    try:
        url = httpx.URL(value)
        if url.scheme not in {"http", "https"} or not url.host or "@" in urlsplit(value).netloc:
            return None
        port = url.port if url.port != {"http": 80, "https": 443}[url.scheme] else None
        return str(url.copy_with(port=port, fragment=None))
    except (ValueError, httpx.InvalidURL):
        return None


class SearxngSearchProvider:
    def __init__(self, base_url: str, token: str = "", *, transport=None, sleeper=asyncio.sleep, today=_utc_today):
        self._base_url = base_url.rstrip("/")
        self._token = token
        self._transport = transport
        self._sleep = sleeper
        self._today = today

    async def web(self, query: str, **options) -> SearchResponse:
        return await self._search("general", query, **options)

    async def news(self, query: str, **options) -> SearchResponse:
        return await self._search("news", query, **options)

    async def _search(self, category, query, *, count=10, freshness=None, language=None):
        if not self._base_url:
            raise ResearchError("Search is not configured.")
        query = query.strip()
        if not query or len(query) > 1000 or not 1 <= count <= 20:
            raise ResearchError("Search requires a query of up to 1,000 characters and a count of 1–20.")
        if language is not None and not re.fullmatch(r"all|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}", language):
            raise ResearchError("Use a valid search language code.")
        time_range, note = _time_range(freshness, self._today())
        params = {
            "q": query, "format": "json", "categories": category, "language": language or "all",
            "pageno": "1", "safesearch": "1",
        }
        if time_range:
            params["time_range"] = time_range

        try:
            async with asyncio.timeout(12):
                for attempt in range(3):
                    status, headers, body = await self._request(params)
                    if status != 429:
                        return self._parse(status, headers, body, count, note)
                    if attempt == 2:
                        raise ResearchError("Search is rate limited. Try again later.")
                    await self._sleep(0.2 * (attempt + 1))
        except (httpx.HTTPError, TimeoutError, UnicodeError):
            raise ResearchError("Search service is unavailable.") from None

    async def _request(self, params):
        headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        async with httpx.AsyncClient(
            transport=self._transport, trust_env=False, follow_redirects=False,
        ) as client:
            async with client.stream("GET", f"{self._base_url}/search", params=params, headers=headers) as response:
                status = response.status_code
                if status not in (200, 403):
                    return status, response.headers, b""
                if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
                    if status == 403:
                        return status, response.headers, b""
                    raise ResearchError("Search returned an unsupported response encoding.")
                limit = 1_000_000 if status == 200 else 4096
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    remaining = limit - len(body)
                    if status == 200 and len(chunk) > remaining:
                        raise ResearchError("Search returned an oversized response.")
                    body.extend(chunk[:remaining])
                    if status == 403 and len(body) == limit:
                        break
                return status, response.headers, bytes(body)

    def _parse(self, status, headers, body, count, note):
        if status == 401 or (status == 403 and "www-authenticate" in headers):
            raise ResearchError("Search proxy authentication failed. Check the configured credentials.")
        if status == 403:
            if b"read-protected or not readable by the server" in body:
                raise ResearchError("Enable the JSON format in the SearXNG settings.")
            proxy = headers.get("server", "").lower()
            if proxy.startswith(("caddy", "nginx", "cloudflare", "envoy")) or b"access denied" in body.lower():
                raise ResearchError("The search proxy refused access. Check the token and that the JSON format is enabled.")
            raise ResearchError("Search returned 403. Check that the SearXNG JSON format is enabled and the proxy permits access.")
        if 300 <= status < 400:
            raise ResearchError("Search returned a redirect. Configure the final SearXNG URL.")
        if status != 200:
            raise ResearchError("Search service is unavailable.")
        try:
            payload = _Response.model_validate_json(body)
        except ValidationError:
            raise ResearchError("Search returned invalid JSON or an unexpected JSON response.") from None

        def redact(text):
            return text.replace(self._token, "[redacted]") if self._token else text

        results = []
        seen = set()
        for item in payload.results:
            try:
                hit = _Hit.model_validate(item)
            except ValidationError:
                continue
            url = _result_url(hit.url)
            if not url or url in seen or (self._token and self._token in unquote(url)):
                continue
            seen.add(url)
            results.append(SearchResult(
                title=redact(hit.title or "")[:300], url=url, snippet=redact(hit.content or "")[:500],
                age=redact(hit.publishedDate)[:80] if hit.publishedDate else None,
            ))
            if len(results) == count:
                break

        notes = [note] if note else []
        if payload.unresponsive_engines:
            if not (payload.results or payload.answers or payload.infoboxes):
                raise ResearchError("Search is temporarily unavailable because search engines did not answer.")
            notes.append("Some search engines did not answer.")
        return SearchResponse(results=results, notes=notes)
