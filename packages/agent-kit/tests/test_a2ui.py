import pytest

from ownbot_agent_kit.a2ui import A2uiSurface, A2uiValidationError, parse_ui_action, recover_surface


def test_snapshot_and_host_tool_arguments_share_a_component_tree():
    surface = A2uiSurface(
        components=[{"id": "root", "component": "Text", "text": {"path": "/title"}}],
        data={"title": "Plan A", "optional": None},
        summary="Plan A",
    )
    event = surface.as_activity_snapshot(surface_id="plan-card").model_dump(mode="json", by_alias=True)
    assert event["activityType"] == "a2ui-surface"
    assert event["messageId"] == "plan-card"
    assert event["replace"] is True
    create, components, data = event["content"]["a2ui_operations"]
    assert create["createSurface"] == {"catalogId": "urn:ownbot:a2ui:chat", "surfaceId": "plan-card"}
    assert components["updateComponents"]["components"] == surface.as_tool_arguments()["components"]
    assert data["updateDataModel"]["value"] == surface.data


def test_grid_custom_placement_and_width_are_available_in_both_encodings():
    surface = A2uiSurface(
        components=[
            {"id": "root", "component": "Grid", "columns": 2,
             "children": [{"componentId": "widget", "colSpan": 2}]},
            {"id": "widget", "component": "Custom", "title": "Widget", "html": "<canvas></canvas>"},
        ],
        summary="Example widget",
        width="full",
    )
    assert surface.as_tool_arguments()["width"] == "full"
    envelope = surface.as_envelope(surface_id="widget-preview")
    assert envelope["width"] == "full"
    assert envelope["a2ui_operations"][1]["updateComponents"]["components"] == surface.components


async def test_recovery_is_bounded_and_does_not_echo_invalid_content():
    attempts = []

    async def generate(errors):
        attempts.append(errors)
        return A2uiSurface([{"id": "root", "component": "sentinel-secret"}], summary="Plan")

    with pytest.raises(A2uiValidationError, match="unknown_component") as failure:
        await recover_surface(generate)
    assert attempts == [(), ("unknown_component",), ("unknown_component",)]
    assert "sentinel-secret" not in str(failure.value)


def test_parses_both_action_encodings():
    assert parse_ui_action('{"type":"a2ui_action","surfaceId":"id","action":"send"}')["action"] == "send"
    action = {"name": "send", "surfaceId": "id", "context": {"choice": True}}
    assert parse_ui_action({"a2uiAction": {"userAction": action}}) == action
    assert parse_ui_action({"a2uiAction": {"userAction": {**action, "context": []}}}) is None
