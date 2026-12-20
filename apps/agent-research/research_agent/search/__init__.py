from typing import Protocol

from pydantic import BaseModel, Field


class SearchResult(BaseModel):
    title: str
    url: str
    snippet: str
    age: str | None


class SearchResponse(BaseModel):
    results: list[SearchResult]
    notes: list[str] = Field(default_factory=list)


class SearchProvider(Protocol):
    async def web(self, query: str, **options) -> SearchResponse: ...
    async def news(self, query: str, **options) -> SearchResponse: ...
