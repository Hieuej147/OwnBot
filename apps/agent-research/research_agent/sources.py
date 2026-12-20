import asyncio
import re

from ownbot_agent_kit.langgraph.inputs import conversation_namespace

from .config import ResearchError
from .fetch import public_url

UNCHECKED_REPORT = "Tell the person that the claims were not independently checked."


class SourceRegistry:
    def __init__(self):
        self._lock = asyncio.Lock()

    async def note(self, runtime, url: str, title: str, note: str) -> dict:
        url = str(public_url(url))
        title, note = title.strip(), note.strip()
        if not title or len(title) > 300 or not note or len(note) > 600:
            raise ResearchError("Use a source title of up to 300 characters and an original note of up to 600 characters.")
        namespace = conversation_namespace(runtime, "research_sources")
        async with self._lock:
            item = await runtime.store.aget(namespace, "registry")
            sources = list(item.value["sources"]) if item else []
            for source in sources:
                if source["url"] == url:
                    return source
            if len(sources) >= 200:
                raise ResearchError("This conversation already has 200 saved sources.")
            source = {"id": f"s{len(sources) + 1}", "url": url, "title": title, "note": note}
            sources.append(source)
            await runtime.store.aput(namespace, "registry", {"sources": sources})
            return source

    async def entries(self, runtime, *, after: int = 0) -> dict:
        if not 0 <= after <= 200:
            raise ResearchError("Use a source offset from 0 to 200.")
        namespace = conversation_namespace(runtime, "research_sources")
        item = await runtime.store.aget(namespace, "registry")
        sources = item.value["sources"] if item else []
        end = after + 20
        return {"sources": sources[after:end], "next_after": end if end < len(sources) else None}

    async def save_report(self, runtime, title: str, markdown: str, cited_ids: list[str],
                          *, fact_checked: bool = False) -> dict:
        title, markdown = title.strip(), markdown.strip()
        if not title or len(title) > 300 or not markdown or len(markdown) > 40_000 or len(cited_ids) > 200:
            raise ResearchError("Use a title of up to 300 characters, Markdown of up to 40,000 characters, and at most 200 cited IDs.")
        source_ns = conversation_namespace(runtime, "research_sources")
        item = await runtime.store.aget(source_ns, "registry")
        known = {source["id"] for source in item.value["sources"]} if item else set()
        used = {
            marker for group in re.findall(r"\[(s[0-9]+(?:\s*,\s*s[0-9]+)*)\]", markdown)
            for marker in re.findall(r"s[0-9]+", group)
        }
        if not set(cited_ids) <= known:
            raise ResearchError("The report cites a source ID that does not exist.")
        if not used <= set(cited_ids):
            raise ResearchError("Every source citation in the Markdown must be listed in cited_ids.")
        report = {"title": title, "markdown": markdown, "cited_ids": list(dict.fromkeys(cited_ids)),
                  "fact_checked": fact_checked}
        namespace = conversation_namespace(runtime, "research_report")
        await runtime.store.aput(namespace, "latest", report)
        saved = {"saved": True, "title": title, "cited_ids": report["cited_ids"], "fact_checked": fact_checked}
        if not fact_checked:
            saved["instruction"] = UNCHECKED_REPORT
        return saved

    async def read_report(self, runtime) -> dict:
        namespace = conversation_namespace(runtime, "research_report")
        item = await runtime.store.aget(namespace, "latest")
        if item is None:
            raise ResearchError("No report has been saved for this conversation.")
        return {**item.value, "fact_checked": item.value.get("fact_checked") is True}
