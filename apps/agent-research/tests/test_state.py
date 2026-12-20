import asyncio
from dataclasses import replace
from types import SimpleNamespace

from langgraph.store.memory import InMemoryStore
from ownbot_agent_kit.langgraph.inputs import CONVERSATION_KEY, conversation_namespace, request_input
import pytest

from research_agent.budget import RunBudget
from research_agent.calculator import calculate, summarize_numbers
from research_agent.config import ResearchError, ResearchSettings
from research_agent.graph import LeadToolPolicy
from research_agent.sources import SourceRegistry


def runtime(call_id="approval"):
    return SimpleNamespace(config={"configurable": {CONVERSATION_KEY: "scope"}},
                           store=InMemoryStore(), tool_call_id=call_id)


def user_turn(id):
    return SimpleNamespace(messages=[SimpleNamespace(id=id, role="user", subagent_run_id=None)])


async def test_atomic_spending_turn_reset_and_one_extra_allowance():
    tool_runtime = runtime()
    budget = RunBudget(replace(ResearchSettings(), searches=2))
    token = request_input.set(user_turn("turn-one"))
    try:
        ready = asyncio.Event()
        entered = 0

        async def spend():
            nonlocal entered
            entered += 1
            if entered == 3:
                ready.set()
            await ready.wait()
            await budget.spend(tool_runtime, "searches")

        outcomes = await asyncio.gather(spend(), spend(), spend(), return_exceptions=True)
        assert outcomes.count(None) == 2
        assert sum(isinstance(value, ResearchError) for value in outcomes) == 1
        assert (await budget.apply_approval(tool_runtime))["remaining"]["searches"] == 2
        await budget.spend(tool_runtime, "searches")
        assert (await budget.apply_approval(tool_runtime))["remaining"]["searches"] == 1
        assert (await budget.previous_grant(tool_runtime))["approved"]
    finally:
        request_input.reset(token)

    token = request_input.set(user_turn("turn-two"))
    try:
        assert await budget.previous_grant(tool_runtime) is None
        await budget.spend(tool_runtime, "searches")
        await budget.spend(tool_runtime, "searches")
        with pytest.raises(ResearchError, match="exhausted"):
            await budget.spend(tool_runtime, "searches")
    finally:
        request_input.reset(token)


async def test_sources_deduplicate_parallel_notes_and_allocate_ids():
    registry = SourceRegistry()
    tool_runtime = runtime()
    gate = asyncio.Event()
    waiting = 0

    async def add(url):
        nonlocal waiting
        waiting += 1
        if waiting == 3:
            gate.set()
        await gate.wait()
        return await registry.note(tool_runtime, url, "Study", "Measured outcomes.")

    first, duplicate, other = await asyncio.gather(
        add("https://EXAMPLE.com:443/a#part"), add("https://example.com/a"), add("https://example.com/b"),
    )
    assert first == duplicate
    assert {first["id"], other["id"]} == {"s1", "s2"}
    assert first["url"] == "https://example.com/a"
    assert len((await registry.entries(tool_runtime))["sources"]) == 2


async def test_task_gate_limits_parallelism_per_conversation():
    budget = RunBudget(replace(ResearchSettings(), parallel_tasks=1))
    tool_runtime = runtime()
    waiting = asyncio.Event()
    entered = asyncio.Event()

    async def sibling():
        waiting.set()
        async with budget.task_slot(tool_runtime):
            entered.set()

    async with budget.task_slot(tool_runtime):
        pending = asyncio.create_task(sibling())
        await waiting.wait()
        assert not entered.is_set()
        other = runtime()
        other.config["configurable"][CONVERSATION_KEY] = "other"
        async with budget.task_slot(other):
            assert not entered.is_set()
    await pending
    assert entered.is_set()


async def test_save_report_validates_citations():
    registry = SourceRegistry()
    tool_runtime = runtime()
    await registry.note(tool_runtime, "https://example.com/a", "Study", "Measured outcomes.")
    await registry.note(tool_runtime, "https://example.com/b", "Review", "Compared outcomes.")
    with pytest.raises(ResearchError, match="does not exist"):
        await registry.save_report(tool_runtime, "Report", "A claim [s9].", ["s9"])
    with pytest.raises(ResearchError, match="listed"):
        await registry.save_report(tool_runtime, "Report", "A claim [s1, s2].", ["s1"])
    result = await registry.save_report(tool_runtime, "Report", "A claim [s1] and a check [s2].", ["s1", "s2", "s1"])
    assert result["cited_ids"] == ["s1", "s2"]
    assert (await registry.read_report(tool_runtime))["markdown"] == "A claim [s1] and a check [s2]."


async def test_legacy_report_defaults_to_unchecked():
    tool_runtime = runtime()
    namespace = conversation_namespace(tool_runtime, "research_report")
    await tool_runtime.store.aput(namespace, "latest", {"title": "Old", "markdown": "An old report.", "cited_ids": []})
    assert (await SourceRegistry().read_report(tool_runtime))["fact_checked"] is False


async def test_cancelled_fact_check_does_not_mark_the_turn_checked():
    tool_runtime = runtime()
    budget = RunBudget(ResearchSettings())
    request = SimpleNamespace(runtime=tool_runtime, tool_call={
        "name": "task", "args": {"subagent_type": "fact_checker", "description": "Verify the date"},
    })
    entered = asyncio.Event()

    async def handler(_request):
        entered.set()
        await asyncio.Future()

    pending = asyncio.create_task(LeadToolPolicy(budget, frozenset({"fact_checker"})).awrap_tool_call(request, handler))
    await entered.wait()
    pending.cancel()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert not await budget.fact_checked(tool_runtime)


def test_calculation_and_population_statistics():
    assert calculate("-(4 + 2) * 2 ** 3 / 4") == {"value": -12}
    assert summarize_numbers([1, 2, 3, 4]) == {
        "count": 4, "sum": 10, "mean": 2.5, "median": 2.5, "minimum": 1, "maximum": 4,
        "population_standard_deviation": pytest.approx(1.118033989),
    }


@pytest.mark.parametrize("expression", [
    "1+" * 130 + "1", "1+" * 20 + "1", "2 ** 101", "1e90 * 1e90",
    "1e10000", "(-1)**0.5", "__import__('os').getcwd()", "object.attr", "[1][0]",
    "[x for x in [1]]", "True + 1", "'abc'", "1 / 0", "",
])
def test_calculator_rejects_hostile_input(expression):
    with pytest.raises(ResearchError):
        calculate(expression)


@pytest.mark.parametrize("values", [[], [float("inf")], [float("nan")], [0] * 1001])
def test_statistics_rejects_out_of_range_inputs(values):
    with pytest.raises(ResearchError):
        summarize_numbers(values)


def test_settings_mapping_defaults_and_validation():
    settings = ResearchSettings.from_environment({
        "AGENT_SUBAGENT_LLM_MODEL": " specialist ", "AGENT_RESEARCH_PARALLEL_TASKS": "2",
        "AGENT_RESEARCH_SEARCHES": "4", "AGENT_RESEARCH_FETCH_TIMEOUT_SECONDS": "2.5",
    })
    assert (settings.subagent_model, settings.parallel_tasks, settings.searches, settings.fetch_timeout) == (
        "specialist", 2, 4, 2.5,
    )
    assert settings.tasks == 8 and settings.reads == 30
    for key, value in (("SEARCHES", "0"), ("FETCH_TIMEOUT_SECONDS", "NaN"), ("TASKS", "60")):
        with pytest.raises(ValueError, match=key):
            ResearchSettings.from_environment({f"AGENT_RESEARCH_{key}": value})
