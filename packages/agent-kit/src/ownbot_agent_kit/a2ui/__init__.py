from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
import json
import re
from typing import Any, Literal

from ag_ui.core.events import ActivitySnapshotEvent
from ag_ui_a2ui_toolkit import create_surface, update_components, update_data_model
from ag_ui_a2ui_toolkit.validate import validate_a2ui_components

from ..core.wire import IDENTIFIER

CATALOG_ID = "urn:ownbot:a2ui:chat"
ACTIVITY_TYPE = "a2ui-surface"
MAX_BYTES = 256 * 1024
_REQUIRED_PROPS = {
    "Column": ("children",), "Row": ("children",), "Card": ("child",), "List": ("children",),
    "Grid": ("columns", "children"),
    "Text": ("text",), "Divider": (), "Image": ("alt",), "Icon": ("name",), "Tabs": ("tabs",),
    "Link": ("label", "url"), "Table": ("data",), "Chart": ("data",), "Stats": ("data",),
    "Progress": ("label", "value"), "Badge": ("label",), "Itinerary": ("data",),
    "Alert": ("tone", "text"), "Steps": ("items",), "Collapsible": ("title", "child"),
    "Code": ("text",), "Custom": ("title", "html"),
    "TextField": ("label", "value"), "ChoicePicker": ("value", "options"),
    "CheckBox": ("label", "value"), "Slider": ("value", "max"), "DateTimeInput": ("value",),
    "Button": ("child", "action"),
    "Flow": ("data",), "ImageGallery": ("data",), "FollowUpChips": ("items",),
    "Toggle": ("value", "variant", "size"), "SegmentedControl": ("options", "value", "variant"),
    "Rating": ("value", "shape"), "RadioCards": ("options", "value", "columns"), "ColorPicker": ("value",),
    "Modal": ("trigger", "content"), "Accordion": ("items",), "Carousel": ("children", "itemsPerView"),
    "Tooltip": ("child", "text"), "Popover": ("trigger", "content"),
    "Avatar": ("name", "size", "shape"), "AvatarGroup": ("items", "max"), "Timeline": ("items", "orientation"),
    "ProgressRing": ("label", "value", "size"), "Countdown": ("target", "format"), "Quote": ("text",),
    "Callout": ("text",), "TagGroup": ("tags",), "Breadcrumb": ("items",), "Menu": ("items",),
    "Model3D": ("alt",),
}
_CATALOG = {"components": {name: {"required": props} for name, props in _REQUIRED_PROPS.items()}}
_COMPONENT_REF = {"format": "componentRef"}
for name, prop in (("Tabs", "tabs"), ("Accordion", "items")):
    _CATALOG["components"][name]["properties"] = {
        prop: {"type": "array", "items": {"properties": {"child": _COMPONENT_REF}}}
    }
for name in ("Modal", "Popover"):
    _CATALOG["components"][name]["properties"] = {"trigger": _COMPONENT_REF, "content": _COMPONENT_REF}


class A2uiValidationError(ValueError):
    def __init__(self, codes: tuple[str, ...]):
        self.codes = codes
        super().__init__("Invalid A2UI surface: " + ", ".join(codes))


def _check_size(value: Any) -> None:
    try:
        size = len(json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode())
    except (ValueError, TypeError, RecursionError):
        raise A2uiValidationError(("invalid_json",)) from None
    if size > MAX_BYTES:
        raise A2uiValidationError(("too_large",))


@dataclass(frozen=True)
class A2uiSurface:
    components: list[dict[str, Any]]
    summary: str
    data: dict[str, Any] = field(default_factory=dict)
    width: Literal["normal", "wide", "full"] | None = None
    theme: dict[str, str] | None = None

    def as_tool_arguments(self) -> dict[str, Any]:
        arguments = {"components": self.components, "data": self.data, "summary": self.summary}
        if self.width is not None:
            if self.width not in ("normal", "wide", "full"):
                raise A2uiValidationError(("invalid_width",))
            arguments["width"] = self.width
        if self.theme is not None:
            if (not isinstance(self.theme, dict) or self.theme.keys() != {"primaryColor"}
                    or not isinstance(self.theme["primaryColor"], str)
                    or not re.fullmatch(r"#[0-9a-fA-F]{6}", self.theme["primaryColor"])):
                raise A2uiValidationError(("invalid_theme",))
            arguments["theme"] = self.theme
        _check_size(arguments)
        if not isinstance(self.data, dict) or not isinstance(self.summary, str):
            raise A2uiValidationError(("invalid_shape",))
        if not 1 <= len(self.summary.strip().encode("utf-16-le")) // 2 <= 1000 or "\0" in self.summary:
            raise A2uiValidationError(("invalid_summary",))
        if not isinstance(self.components, list) or len(self.components) > 300:
            raise A2uiValidationError(("invalid_component_count",))
        result = validate_a2ui_components(components=self.components, data=self.data, catalog=_CATALOG)
        if not result["valid"]:
            raise A2uiValidationError(tuple(dict.fromkeys(error["code"] for error in result["errors"])))
        return arguments

    def as_envelope(self, *, surface_id: str) -> dict[str, Any]:
        if not IDENTIFIER.fullmatch(surface_id):
            raise A2uiValidationError(("invalid_surface_id",))
        arguments = self.as_tool_arguments()
        create = create_surface(surface_id, CATALOG_ID)
        if "theme" in arguments:
            create["createSurface"]["theme"] = arguments["theme"]
        envelope = {
            "a2ui_operations": [
                create,
                update_components(surface_id, arguments["components"]),
                update_data_model(surface_id, arguments["data"]),
            ],
            "summary": arguments["summary"],
        }
        if "width" in arguments:
            envelope["width"] = arguments["width"]
        _check_size(envelope)
        return envelope

    def as_activity_snapshot(self, *, surface_id: str, message_id: str | None = None) -> ActivitySnapshotEvent:
        if message_id is not None and not IDENTIFIER.fullmatch(message_id):
            raise A2uiValidationError(("invalid_message_id",))
        return ActivitySnapshotEvent(
            message_id=surface_id if message_id is None else message_id,
            activity_type=ACTIVITY_TYPE,
            replace=True,
            content=self.as_envelope(surface_id=surface_id),
        )


async def recover_surface(
    generate: Callable[[tuple[str, ...]], Awaitable[A2uiSurface]], *, attempts: int = 3
) -> A2uiSurface:
    if not 1 <= attempts <= 3:
        raise ValueError("A2UI recovery supports one to three attempts")
    errors: tuple[str, ...] = ()
    for _ in range(attempts):
        surface = await generate(errors)
        try:
            surface.as_tool_arguments()
        except A2uiValidationError as error:
            errors = error.codes
        else:
            return surface
    raise A2uiValidationError(errors)


def parse_ui_action(value: Any) -> dict[str, Any] | None:
    if isinstance(value, str):
        if len(value) > 32 * 1024:
            return None
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            return None
    if not isinstance(value, dict):
        return None
    forwarded = value.get("a2uiAction")
    if isinstance(forwarded, dict):
        value = forwarded.get("userAction")
        if not isinstance(value, dict) or not isinstance(value.get("name"), str):
            return None
    elif value.get("type") != "a2ui_action" or not isinstance(value.get("action"), str):
        return None
    context = value.get("context", {})
    if not isinstance(value.get("surfaceId"), str) or not isinstance(context, dict):
        return None
    return value
