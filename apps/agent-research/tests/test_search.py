from datetime import date

import httpx
import pytest

from research_agent.config import ResearchError, ResearchSettings
from research_agent.search.searxng import SearxngSearchProvider

TOKEN = "synthetic-test-token-" + "a" * 32
BASE = "https://search.example.com/proxy"


def service(handler, **options):
    return SearxngSearchProvider(BASE, TOKEN, transport=httpx.MockTransport(handler), **options)


def hit(url="https://example.com/", **fields):
    return {"url": url, "title": "Title", "content": "Snippet", "engine": "engine", **fields}


@pytest.mark.parametrize(("method", "category"), [("web", "general"), ("news", "news")])
async def test_request_and_partial_response(method, category):
    def respond(request):
        assert request.method == "GET"
        assert request.url.host == "search.example.com"
        assert request.url.path == "/proxy/search"
        assert dict(request.url.params) == {
            "q": "rain", "format": "json", "categories": category, "language": "en-US",
            "pageno": "1", "safesearch": "1", "time_range": "day",
        }
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        return httpx.Response(200, json={
            "query": "rain", "answers": [], "corrections": [], "infoboxes": [], "suggestions": [],
            "results": [
                hit("http:///go/v1/AYDb"), hit("ftp://example.com"), {"url": None}, {},
                hit(engine="working", publishedDate=None),
                hit("https://EXAMPLE.com:443/#fragment"),
                hit("https://example.org/", publishedDate="2026-12-19T00:00:00Z"),
                hit("https://example.net/"),
            ],
            "unresponsive_engines": [["duckduckgo", "CAPTCHA"]],
        })

    response = await getattr(service(respond), method)("rain", count=2, freshness="pd", language="en-US")
    assert [row.url for row in response.results] == ["https://example.com/", "https://example.org/"]
    assert [row.age for row in response.results] == [None, "2026-12-19T00:00:00Z"]
    assert response.notes == ["Some search engines did not answer."]


@pytest.mark.parametrize(("freshness", "applied", "approximate"), [
    ("pw", "month", True), ("pm", "month", False), ("py", "year", False),
    ("2026-12-20to2026-12-20", "day", True),
    ("2026-12-01to2026-12-19", "month", True),
    ("2026-02-01to2026-02-02", "year", True),
    ("2025-02-01to2025-02-02", None, True),
])
async def test_freshness(freshness, applied, approximate):
    def respond(request):
        assert request.url.params.get("time_range") == applied
        return httpx.Response(200, json={"results": []})

    reply = await service(respond, today=lambda: date(2026, 12, 20)).web("query", freshness=freshness)
    assert bool(reply.notes) is approximate


async def test_empty_search_with_failed_engines_is_temporary_failure():
    def respond(request):
        return httpx.Response(200, json={"results": [], "unresponsive_engines": [["engine", "CAPTCHA"]]})

    with pytest.raises(ResearchError, match="temporarily"):
        await service(respond).web("query")


@pytest.mark.parametrize(("status", "headers", "body", "error"), [
    (401, {}, b"", "authentication"),
    (403, {"WWW-Authenticate": "Bearer"}, b"", "authentication"),
    (403, {"Server": "Caddy"}, b"Forbidden", "proxy"),
    (403, {}, b"You don\x27t have the permission to access the requested resource. "
     b"It is either read-protected or not readable by the server.", "JSON format"),
    (403, {}, b"Forbidden", "JSON format"),
    (200, {}, b"<html>broken</html>", "invalid JSON"),
    (200, {}, b"{}", "invalid JSON"),
    (200, {}, b"x" * 1_000_001, "oversized"),
    (503, {}, b"", "unavailable"),
])
async def test_error_responses(status, headers, body, error):
    def respond(request):
        return httpx.Response(status, headers=headers, content=body)

    with pytest.raises(ResearchError, match=error):
        await service(respond).news("query")


async def test_bounded_rate_limit_and_redirect_behavior():
    delays = []
    calls = []
    statuses = iter([429, 429, 429, 302])

    async def sleep(delay):
        delays.append(delay)

    def respond(request):
        assert request.url.host == "search.example.com"
        calls.append(request)
        return httpx.Response(next(statuses), headers={
            "Location": "https://other.example.com/", "Set-Cookie": "session=fake",
        })

    search = service(respond, sleeper=sleep)
    with pytest.raises(ResearchError, match="rate limited"):
        await search.web("query")
    assert delays == [0.2, 0.4]
    with pytest.raises(ResearchError, match="redirect"):
        await search.web("query")
    assert len(calls) == 4 and all("cookie" not in request.headers for request in calls)


async def test_rate_limit_can_recover():
    responses = iter([httpx.Response(429), httpx.Response(200, json={"results": [hit()]})])

    async def sleep(delay):
        assert delay == 0.2

    reply = await service(lambda request: next(responses), sleeper=sleep).web("query")
    assert len(reply.results) == 1


async def test_token_redacted_in_settings_results_and_errors(caplog):
    def respond(request):
        return httpx.Response(200, json={"results": [
            hit(f"https://example.com/{TOKEN}"),
            hit(title=TOKEN, content=TOKEN, publishedDate=TOKEN),
        ]})

    settings = ResearchSettings.from_environment({"SEARXNG_URL": BASE, "SEARXNG_TOKEN": TOKEN})
    search = service(respond)
    reply = await search.web("query")
    assert len(reply.results) == 1
    assert TOKEN not in repr(settings) + repr(search) + reply.model_dump_json() + caplog.text

    def disconnected(request):
        raise httpx.ConnectError(TOKEN)

    with pytest.raises(ResearchError, match="unavailable") as failure:
        await service(disconnected).web("query")
    assert TOKEN not in str(failure.value)


async def test_unconfigured_search():
    with pytest.raises(ResearchError, match="not configured"):
        await SearxngSearchProvider("").news("query")


@pytest.mark.parametrize("url", [
    "http://localhost:8890", "http://searxng:8080", "http://10.0.0.4", "http://127.0.0.1",
    "http://172.20.0.2", "http://192.168.0.4", "http://[::1]", "http://[fd00::1]", BASE,
])
def test_allowed_operator_urls(url):
    assert ResearchSettings.from_environment({"SEARXNG_URL": url}).searxng_url == url


@pytest.mark.parametrize("url", [
    "http://search.example.com", "http://searxng.", "http://8.8.8.8", "http://169.254.169.254",
    "http://127.1", "http://2130706433", "http://0x7f000001", "ftp://example.com",
    "https://user:pass@example.com", "https://example.com/?q=x", "https://example.com/#x",
    "https://example.com:99999", "https://example.com/%0a",
])
def test_invalid_operator_urls(url):
    with pytest.raises(ValueError, match="SEARXNG_URL"):
        ResearchSettings.from_environment({"SEARXNG_URL": url})


@pytest.mark.parametrize("token", ["short", "a" * 32 + "\n", "a" * 32 + " space"])
def test_invalid_token_is_rejected_without_echo(token):
    with pytest.raises(ValueError, match="SEARXNG_TOKEN") as failure:
        ResearchSettings.from_environment({"SEARXNG_TOKEN": token})
    assert token not in str(failure.value)
