"""The expense ledger of one conversation: pure functions over JSON-safe entries.

Amounts are Decimal in memory and strings at rest, so totals never drift through floats.
"""

from datetime import date as Date
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

CATEGORIES = ("food", "transport", "lodging", "office", "software", "travel", "other")
Category = Literal["food", "transport", "lodging", "office", "software", "travel", "other"]
MAX_ENTRIES = 500


class ExpenseItem(BaseModel):
    """One expense as the person described it."""

    model_config = ConfigDict(extra="forbid")

    description: str = Field(min_length=1, max_length=200, description="What was paid for, as the person said it.")
    amount: Decimal = Field(gt=0, le=Decimal("1000000000000"), decimal_places=2, description="Amount paid, positive.")
    currency: str = Field(default="VND", pattern="^[A-Z]{3}$", description="ISO 4217 code, for example VND or USD.")
    category: Category | None = Field(default=None, description="Leave empty when the person did not make it clear.")
    date: Date | None = Field(default=None, description="Day of the expense (YYYY-MM-DD) when the person gave one.")


class LedgerError(ValueError):
    """A request the ledger refuses; the message is safe to show to the model."""


def _next_id(entries: list[dict]) -> str:
    return f"e{max((int(entry['id'][1:]) for entry in entries), default=0) + 1}"


def add(entries: list[dict], items: list[ExpenseItem]) -> tuple[list[dict], list[dict]]:
    if not items:
        raise LedgerError("No expenses were given.")
    if len(entries) + len(items) > MAX_ENTRIES:
        raise LedgerError(f"The ledger holds at most {MAX_ENTRIES} expenses.")
    result = list(entries)
    added = []
    for item in items:
        entry = {
            "id": _next_id(result), "description": item.description.strip(), "amount": str(item.amount),
            "currency": item.currency, "category": item.category,
            "date": item.date.isoformat() if item.date else None,
        }
        result.append(entry)
        added.append(entry)
    return result, added


def _find(entries: list[dict], expense_id: str) -> dict:
    for entry in entries:
        if entry["id"] == expense_id:
            return entry
    raise LedgerError(f"No expense has the id {expense_id}.")


def set_category(entries: list[dict], expense_id: str, category: Category) -> list[dict]:
    if category not in CATEGORIES:
        raise LedgerError(f"Unknown category {category}.")
    _find(entries, expense_id)
    return [{**entry, "category": category} if entry["id"] == expense_id else entry for entry in entries]


def remove(entries: list[dict], expense_id: str) -> tuple[list[dict], dict]:
    removed = _find(entries, expense_id)
    return [entry for entry in entries if entry["id"] != expense_id], removed


def summarize(entries: list[dict]) -> dict:
    """Totals per currency and category; currencies are never added together."""
    currencies: dict[str, dict] = {}
    for entry in entries:
        bucket = currencies.setdefault(entry["currency"], {"total": Decimal(0), "categories": {}})
        amount = Decimal(entry["amount"])
        bucket["total"] += amount
        category = entry["category"] or "uncategorized"
        bucket["categories"][category] = bucket["categories"].get(category, Decimal(0)) + amount
    return {
        "count": len(entries),
        "currencies": {
            code: {"total": str(bucket["total"]),
                   "categories": {name: str(value) for name, value in sorted(bucket["categories"].items())}}
            for code, bucket in sorted(currencies.items())
        },
        "uncategorized": [entry["id"] for entry in entries if entry["category"] is None],
    }
