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


def test_new_catalog_components_and_theme_are_available_in_both_encodings():
    avatar = {"name": "Ada Lovelace", "size": "sm", "shape": "circle"}
    components = [
        {"id": "root", "component": "Column", "children": [
            "toggle", "segmented", "rating", "radio", "picker", "modal", "popover", "accordion",
            "carousel", "tooltip", "avatar", "group", "timeline", "ring", "timer", "quote", "callout", "tags", "trail", "menu", "model",
        ]},
        {"id": "toggle", "component": "Toggle", "value": {"path": "/enabled"}, "variant": "switch", "size": "md"},
        {"id": "segmented", "component": "SegmentedControl", "value": {"path": "/section"}, "variant": "boxed",
         "options": [{"label": "A", "value": "a"}, {"label": "B", "value": "b"}]},
        {"id": "rating", "component": "Rating", "value": 3, "readOnly": True, "shape": "star"},
        {"id": "radio", "component": "RadioCards", "value": {"path": "/card"}, "columns": 1,
         "options": [{"value": "a", "label": "Plan A"}]},
        {"id": "picker", "component": "ColorPicker", "value": {"path": "/color"}},
        {"id": "modal", "component": "Modal", "trigger": "label", "content": "details"},
        {"id": "popover", "component": "Popover", "trigger": "label", "content": "details"},
        {"id": "accordion", "component": "Accordion", "items": [{"title": "More", "child": "details"}]},
        {"id": "carousel", "component": "Carousel", "children": ["details"], "itemsPerView": 1},
        {"id": "tooltip", "component": "Tooltip", "child": "details", "text": "A hint"},
        {"id": "label", "component": "Text", "text": "Open"},
        {"id": "details", "component": "Text", "text": "Details"},
        {"id": "avatar", "component": "Avatar", **avatar},
        {"id": "group", "component": "AvatarGroup", "items": [avatar], "max": 1},
        {"id": "timeline", "component": "Timeline", "items": [{"title": "Started"}], "orientation": "horizontal"},
        {"id": "ring", "component": "ProgressRing", "label": "Delivery", "value": 40, "size": 96},
        {"id": "timer", "component": "Countdown", "target": "2030-01-01T00:00:00Z", "format": "hms"},
        {"id": "quote", "component": "Quote", "text": "Example"},
        {"id": "callout", "component": "Callout", "text": "Refill"},
        {"id": "tags", "component": "TagGroup", "tags": [{"label": "Featured"}]},
        {"id": "trail", "component": "Breadcrumb", "items": [{"label": "Home"}]},
        {"id": "menu", "component": "Menu", "items": [{"label": "More"}]},
        {"id": "model", "component": "Model3D", "alt": "Sample chair", "url": "https://example.com/chair.glb", "autoRotate": True},
    ]
    theme = {"primaryColor": "#336699"}
    surface = A2uiSurface(components, "Catalog preview", {"enabled": False, "section": "a", "card": "a", "color": "#112233"}, theme=theme)
    assert surface.as_tool_arguments()["theme"] == theme
    assert surface.as_envelope(surface_id="catalog")["a2ui_operations"][0]["createSurface"]["theme"] == theme
    with pytest.raises(A2uiValidationError, match="invalid_theme"):
        A2uiSurface(components, "Catalog preview", theme={"primaryColor": "green"}).as_tool_arguments()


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
