from collections.abc import Iterable


def tool_result_positions(
    rounds: Iterable[tuple[Iterable[str], str | None]],
) -> dict[int, dict[str, int]]:
    """Match each result to the last preceding assistant call with that ID."""
    calls: dict[str, int] = {}
    results: dict[int, dict[str, int]] = {}
    for position, (call_ids, result_id) in enumerate(rounds):
        for call_id in call_ids:
            calls[call_id] = position
        if result_id in calls:
            parent = calls[result_id]
            results.setdefault(parent, {}).setdefault(result_id, position)
    return results
