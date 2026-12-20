import asyncio
from dataclasses import replace
import gzip

import httpx
import pytest

from research_agent.config import ResearchError, ResearchSettings
from research_agent.fetch import PageFetcher
from research_agent.fetch.extract import DocumentExtractor


class Body(httpx.AsyncByteStream):
    def __init__(self, *chunks):
        self.chunks = chunks

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk


async def public_resolver(host, port):
    return ["93.184.216.34"]


def unexpected(request):
    pytest.fail("Blocked page reached the transport")


@pytest.mark.parametrize("addresses", [
    ["10.0.0.2"], ["127.0.0.1"], ["169.254.1.2"], ["169.254.169.254"], ["100.100.100.200"],
    ["::1"], ["fe80::1"], ["::ffff:192.168.1.1"], ["64:ff9b::a9fe:a9fe"], ["2002:7f00:1::"],
    ["93.184.216.34", "192.168.0.1"], ["224.0.0.1"], [],
])
async def test_block_non_public_or_mixed_dns_answers(addresses):
    async def resolver(host, port):
        return addresses

    fetcher = PageFetcher(ResearchSettings(), resolver=resolver, transport=httpx.MockTransport(unexpected))
    with pytest.raises(ResearchError, match="blocked"):
        await fetcher.read("https://example.com")


@pytest.mark.parametrize("url", [
    "https://user:password@example.com/", "https://@example.com/", "https://example.com:8080/",
    "file:///tmp/file", "https://127.0.0.1/", "http://[::ffff:127.0.0.1]/", "http://[fe80::1%25eth0]/",
])
async def test_rejects_unsafe_url_before_transport(url):
    async def resolver(host, port):
        pytest.fail("An invalid URL or an IP literal must not reach DNS")

    fetcher = PageFetcher(ResearchSettings(), resolver=resolver, transport=httpx.MockTransport(unexpected))
    with pytest.raises(ResearchError):
        await fetcher.read(url)


async def test_redirect_rechecks_dns_and_avoids_rebinding():
    resolutions = []
    requests = []

    async def resolver(host, port):
        resolutions.append((host, port))
        return ["93.184.216.34" if len(resolutions) == 1 else "127.0.0.1"]

    def respond(request):
        requests.append(request)
        assert request.url.host == "93.184.216.34"
        assert request.headers["host"] == "example.com"
        assert request.extensions["sni_hostname"] == "example.com"
        return httpx.Response(302, headers={"Location": "/again"})

    fetcher = PageFetcher(ResearchSettings(), resolver=resolver, transport=httpx.MockTransport(respond))
    with pytest.raises(ResearchError, match="blocked"):
        await fetcher.read("https://example.com/start")
    assert resolutions == [("example.com", 443)] * 2
    assert len(requests) == 1


async def test_redirect_to_private_literal_and_redirect_limit():
    locations = [("http://169.254.169.254/latest/", 1, "blocked"), ("/loop", 6, "redirect limit")]
    for location, count, error in locations:
        calls = []

        def respond(request):
            calls.append(request)
            assert "cookie" not in request.headers
            return httpx.Response(302, headers={"Location": location, "Set-Cookie": "token=fake"})

        fetcher = PageFetcher(ResearchSettings(), resolver=public_resolver, transport=httpx.MockTransport(respond))
        with pytest.raises(ResearchError, match=error):
            await fetcher.read("https://example.com/start")
        assert len(calls) == count


@pytest.mark.parametrize(("mime", "encoding", "data", "error"), [
    ("text/html", "identity", b"x" * 130, "size limit"),
    ("text/html", "gzip", gzip.compress(b"x" * 1000), "decoded size limit"),
    ("text/html", "gzip", gzip.compress(b"article")[:-2], "invalid compressed"),
    ("text/html", "br", b"x", "content encoding"),
    ("application/json", "identity", b"{}", "content type"),
    ("application/pdf", "identity", b"%PDF", "use read_pdf"),
])
async def test_body_limits(mime, encoding, data, error):
    def respond(request):
        return httpx.Response(200, headers={"Content-Type": mime, "Content-Encoding": encoding},
                              stream=Body(data[:7], data[7:]))

    fetcher = PageFetcher(replace(ResearchSettings(), html_bytes=128), resolver=public_resolver,
                          transport=httpx.MockTransport(respond))
    with pytest.raises(ResearchError, match=error):
        await fetcher.read("http://example.com")


async def test_reads_gzip_and_enforces_distinct_pdf_limit():
    def respond(request):
        return httpx.Response(200, headers={"Content-Type": "application/pdf", "Content-Encoding": "gzip"},
                              stream=Body(gzip.compress(b"%PDF" + b"x" * 64)))

    settings = replace(ResearchSettings(), html_bytes=1, pdf_bytes=128)
    fetcher = PageFetcher(settings, resolver=public_resolver, transport=httpx.MockTransport(respond))
    assert await fetcher.read("https://example.com/paper", pdf=True) == (
        "https://example.com/paper", b"%PDF" + b"x" * 64, "application/pdf",
    )


async def test_timeout_covers_resolution_without_sleep():
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def resolver(host, port):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    fetcher = PageFetcher(replace(ResearchSettings(), fetch_timeout=0), resolver=resolver,
                          transport=httpx.MockTransport(unexpected))
    with pytest.raises(ResearchError, match="timed out"):
        await fetcher.read("https://example.com")
    assert entered.is_set() and cancelled.is_set()


async def test_extracts_html_with_text_cap():
    paragraph = "A small fixture describes a study and reports a measurement. " * 12
    html = f"<html><body><article><p>{paragraph}</p></article></body></html>".encode()
    extractor = DocumentExtractor(replace(ResearchSettings(), text_chars=100))
    text, truncated, next_offset = await extractor.read(html, pdf=False)
    assert "small fixture" in text
    assert len(text) == 100 and truncated and next_offset == 100
    following, truncated, next_offset = await extractor.read(html, pdf=False, offset=next_offset)
    assert following == paragraph[100:200]
    assert truncated and next_offset == 200


def make_pdf():
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for index in (1, 2):
        stream = f"BT /F1 12 Tf 15 150 Td (Fixture page {index}) Tj ET".encode()
        objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
    body = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(body))
        body.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(body)
    body.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        body.extend(f"{offset:010d} 00000 n \n".encode())
    body.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(body)


async def test_extracts_pdf_and_reports_page_truncation():
    extractor = DocumentExtractor(replace(ResearchSettings(), pdf_pages=1))
    text, truncated, next_offset = await extractor.read(make_pdf(), pdf=True)
    assert "Fixture page 1" in text
    assert "Fixture page 2" not in text
    assert truncated and next_offset is None


async def test_pdf_can_continue_across_page_boundaries():
    extractor = DocumentExtractor(replace(ResearchSettings(), text_chars=20))
    first, truncated, next_offset = await extractor.read(make_pdf(), pdf=True)
    assert truncated and next_offset == 20

    following, truncated, final_offset = await extractor.read(make_pdf(), pdf=True, offset=next_offset)
    assert first + following == "Fixture page 1\nFixture page 2"
    assert not truncated and final_offset is None


async def test_plain_text_and_wrong_reader_hint():
    def respond(request):
        return httpx.Response(200, headers={"Content-Type": "text/plain; charset=utf-8"}, stream=Body(b"Hello!"))

    fetcher = PageFetcher(ResearchSettings(), resolver=public_resolver, transport=httpx.MockTransport(respond))
    _, body, mime = await fetcher.read("https://example.com/notes")
    extractor = DocumentExtractor(replace(ResearchSettings(), text_chars=3))
    assert await extractor.read(body, pdf=False, plain=mime.startswith("text/plain")) == ("Hel", True, 3)
    assert await extractor.read(body, pdf=False, offset=3, plain=True) == ("lo!", False, None)
    with pytest.raises(ResearchError, match="use read_page"):
        await fetcher.read("https://example.com/notes", pdf=True)


async def test_connection_failure_tries_next_checked_address_without_resolving_again():
    resolutions = []
    targets = []

    async def resolver(host, port):
        resolutions.append((host, port))
        return ["2001:4860:4860::8888", "93.184.216.34"]

    def respond(request):
        targets.append(request.url.host)
        assert request.headers["Host"] == request.extensions["sni_hostname"] == "example.com"
        if len(targets) == 1:
            raise httpx.ConnectTimeout("First address did not connect", request=request)
        return httpx.Response(200, headers={"Content-Type": "text/html"}, stream=Body(b"article"))

    fetcher = PageFetcher(ResearchSettings(), resolver=resolver, transport=httpx.MockTransport(respond))
    assert await fetcher.read("https://example.com/") == ("https://example.com/", b"article", "text/html")
    assert resolutions == [("example.com", 443)]
    assert targets == ["2001:4860:4860::8888", "93.184.216.34"]


async def test_read_failure_does_not_retry_other_address():
    async def resolver(host, port):
        return ["93.184.216.34", "8.8.8.8"]

    def respond(request):
        assert request.url.host == "93.184.216.34"
        raise httpx.ReadError("Connection succeeded, then the read failed", request=request)

    fetcher = PageFetcher(ResearchSettings(), resolver=resolver, transport=httpx.MockTransport(respond))
    with pytest.raises(ResearchError, match="could not be retrieved"):
        await fetcher.read("https://example.com/")


async def test_configured_search_host_is_blocked_for_pages():
    fetcher = PageFetcher(
        replace(ResearchSettings(), searxng_url="https://search.example.com/proxy"),
        resolver=public_resolver, transport=httpx.MockTransport(unexpected),
    )
    with pytest.raises(ResearchError, match="blocked"):
        await fetcher.read("https://SEARCH.example.com./page")


async def test_continuation_stops_at_hard_character_limit():
    from research_agent.fetch.extract import DOCUMENT_CHAR_LIMIT

    extractor = DocumentExtractor(ResearchSettings())
    data = b"x" * (DOCUMENT_CHAR_LIMIT + 1)
    assert await extractor.read(data, pdf=False, plain=True, offset=DOCUMENT_CHAR_LIMIT - 1) == ("x", True, None)
    with pytest.raises(ResearchError, match="offset"):
        await extractor.read(data, pdf=False, plain=True, offset=DOCUMENT_CHAR_LIMIT)


async def test_names_itself_and_reports_the_status_of_a_refused_page():
    def refuse(request):
        assert request.headers["user-agent"] == "Mozilla/5.0 (compatible; ResearchLead/0.1)"
        return httpx.Response(403)

    fetcher = PageFetcher(ResearchSettings(), resolver=public_resolver, transport=httpx.MockTransport(refuse))
    with pytest.raises(ResearchError, match="HTTP status 403"):
        await fetcher.read("https://example.com")
