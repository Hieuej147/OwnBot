import asyncio
from io import BytesIO

from pypdf import PdfReader
from trafilatura import extract

from ..config import ResearchError, ResearchSettings

DOCUMENT_CHAR_LIMIT = 500_000


class DocumentExtractor:
    def __init__(self, settings: ResearchSettings):
        self._settings = settings
        # An expired parser still occupies a slot until its thread actually exits.
        self._slots = asyncio.Semaphore(settings.parallel_tasks)

    async def read(
        self, body: bytes, *, pdf: bool, offset: int = 0, plain: bool = False,
    ) -> tuple[str, bool, int | None]:
        if not 0 <= offset < DOCUMENT_CHAR_LIMIT:
            raise ResearchError(f"Document offset must be between 0 and {DOCUMENT_CHAR_LIMIT - 1}.")
        end = min(offset + self._settings.text_chars, DOCUMENT_CHAR_LIMIT)

        async def parse():
            try:
                return await asyncio.to_thread(self._extract, body, pdf=pdf, plain=plain, ceiling=end + 1)
            finally:
                self._slots.release()

        try:
            async with asyncio.timeout(self._settings.extraction_timeout):
                await self._slots.acquire()
                extraction = asyncio.create_task(parse())
                extraction.add_done_callback(self._consume_failure)
                text, page_limit = await asyncio.shield(extraction)
        except TimeoutError:
            raise ResearchError("Document extraction timed out.") from None
        except ResearchError:
            raise
        except Exception:
            raise ResearchError("The document could not be extracted.") from None

        more_text = len(text) > end
        next_offset = end if more_text and end < DOCUMENT_CHAR_LIMIT else None
        return text[offset:end], more_text or page_limit, next_offset

    @staticmethod
    def _consume_failure(task):
        if not task.cancelled():
            task.exception()

    def _extract(self, body, *, pdf, plain, ceiling):
        if pdf:
            return self._pdf(body, ceiling)
        if plain:
            return body.decode("utf-8-sig", errors="replace")[:ceiling], False
        text = extract(body, include_comments=False, output_format="txt") or ""
        return text[:ceiling], False

    def _pdf(self, body, ceiling):
        reader = PdfReader(BytesIO(body))
        if reader.is_encrypted:
            raise ResearchError("Encrypted PDFs cannot be read.")
        chunks = []
        remaining = ceiling
        page_count = len(reader.pages)
        for index in range(min(page_count, self._settings.pdf_pages)):
            text = (reader.pages[index].extract_text() or "").strip()
            if not text:
                continue
            if chunks:
                text = "\n" + text
            chunks.append(text[:remaining])
            remaining -= len(chunks[-1])
            if not remaining:
                break
        return "".join(chunks), page_count > self._settings.pdf_pages
