from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote, unquote


DEVICE_MODEL = "qwen3.5-9b-local"
DEVICE_GROUP = "local-device"
DEVICE_SELECTION = "builtin:local-device:" + DEVICE_MODEL
LEGACY_DEVICE_SELECTION = "managed:" + DEVICE_MODEL


def is_device_model(group: str, model: str) -> bool:
    return group in {DEVICE_GROUP, "managed-relay"} and model.strip().casefold() == DEVICE_MODEL


@dataclass(frozen=True)
class CatalogModel:
    id: str
    name: str
    group_id: str
    group_name: str
    legacy_account_id: str = ""

    def payload(self) -> dict[str, str]:
        return {
            "id": self.id,
            "name": self.name,
            "group_id": self.group_id,
            "group_name": self.group_name,
        }


@dataclass(frozen=True)
class CatalogGroup:
    id: str
    name: str
    selection_prefixes: tuple[str, ...]

    def payload(self) -> dict[str, object]:
        return {"id": self.id, "name": self.name, "selection_prefixes": list(self.selection_prefixes)}


def _selection(prefix: str, model: str, default_model: str) -> str:
    value = str(model).strip()
    if value.casefold() == default_model.casefold():
        return prefix.rstrip(":")
    return prefix + quote(value, safe="")


_MINIMAX = (
    "MiniMax-M3", "MiniMax-M2", "MiniMax-M2.1", "MiniMax-M2.1-highspeed",
    "MiniMax-M2.5", "MiniMax-M2.5-highspeed", "MiniMax-M2.7", "MiniMax-M2.7-highspeed",
)
_DEEPSEEK = ("deepseek-flash", "deepseek-v4-pro")
_ANT_LING = (
    "Ling-3.0-flash",
    "Ling-3.0-flash-VL",
    "Ling-3.0-tiny",
    "Ling-2.6-1T",
    "Ring-2.6-1T",
    "Ling-2.6-flash",
)
_OPENCODE_GO = (
    "minimax-m3", "minimax-m2.7", "minimax-m2.5",
    "kimi-k3", "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5",
    "longcat-2.0",
    "glm-5.3-flash", "glm-5.3", "glm-5.2", "glm-5.1", "glm-5",
    "deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-v4-flash",
    "deepseek-flash", "deepseek-v4-flash-vision-exp",
    "qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus",
    "qwen3.6-plus", "qwen3.5-plus",
    "mimo-v2.5-pro", "mimo-v2.5", "mimo-v2-pro", "mimo-v2-omni",
    "hy4-preview", "hy3", "hy3-preview",
    "gpt-5.6-luna", "grok-4.6", "grok-4.5",
    "muse-spark-1.3-contributor", "muse-spark-1.2-contributor",
    "omen-alpha",
)


# Console's documented zero-priced OpenAI-compatible chat models (limited-time).
# An explicit allowlist is essential: the paid sibling lacks "-free" and must
# never be mistaken for the free model. Update after verifying official pricing.
OPENCODE_CONSOLE_FREE_MODELS = (
    "big-pickle",
    "glm-5.3-flash-free",
    "deepseek-v4.1-flash-free",
    "space-bunny-free",
    "cat-jam-free",
    "ll-alpha-free",
    "longcat-2.5-preview-free",
    "exo-free",
    "mimo-v2.6-flash-free",
    "mimo-v2.5-free",
    "nemotron-3-ultra-free",
    "nemotron-3.5-lightning-free",
    "nemotron-3.5-super-vl-free",
)


def is_opencode_console_free(model: str) -> bool:
    return str(model or "").strip().casefold() in OPENCODE_CONSOLE_FREE_MODELS


def _title_model(value: str) -> str:
    return str(value).replace("-", " ").replace("_", " ").title()


GROUPS = (
    CatalogGroup("intern", "Intern Discovery", ("builtin:intern:",)),
    CatalogGroup("minimax", "MiniMax", ("builtin:minimax",)),
    CatalogGroup("deepseek", "DeepSeek", ("builtin:deepseek",)),
    CatalogGroup("ant-ling", "Ant Ling", ("builtin:ant-ling",)),
    CatalogGroup("opencode-go", "OpenCode Go", ("builtin:opencode-go:",)),
    CatalogGroup("opencode-console", "OpenCode Console", ("builtin:opencode-console:",)),
    CatalogGroup(DEVICE_GROUP, "本地模型", ("builtin:local-device:",)),
    CatalogGroup("managed-relay", "Muxway Relay", ("managed:", "builtin:cqu")),
)

MODELS = tuple(
    [
        CatalogModel(
            _selection("builtin:minimax:", model, "MiniMax-M3"),
            "MiniMax" if model == "MiniMax-M3" else model.replace("MiniMax-", "MiniMax "),
            "minimax",
            "MiniMax",
        )
        for model in _MINIMAX
    ]
    + [
        CatalogModel(
            _selection("builtin:deepseek:", model, "deepseek-flash"),
            "DeepSeek Flash" if model == "deepseek-flash" else "DeepSeek V4 Pro",
            "deepseek",
            "DeepSeek",
        )
        for model in _DEEPSEEK
    ]
    + [
        CatalogModel(
            _selection("builtin:ant-ling:", model, "Ling-3.0-flash"),
            model.replace("Ling-", "Ling ").replace("Ring-", "Ring ").replace("-", " "),
            "ant-ling",
            "Ant Ling",
            legacy_account_id=model,
        )
        for model in _ANT_LING
    ]
    + [
        CatalogModel(
            "builtin:opencode-go:" + quote(model, safe=""),
            _title_model(model),
            "opencode-go",
            "OpenCode Go",
        )
        for model in _OPENCODE_GO
    ]
    + [
        CatalogModel(
            "builtin:opencode-console:" + quote(model, safe=""),
            _title_model(model),
            "opencode-console",
            "OpenCode Console",
        )
        for model in OPENCODE_CONSOLE_FREE_MODELS
    ]
    + [CatalogModel("builtin:cqu", "CQU 弘深", "managed-relay", "Muxway Relay")]
)

MODEL_BY_ID = {item.id: item for item in MODELS}
GROUP_BY_ID = {item.id: item for item in GROUPS}
LEGACY_ACCOUNT_MODEL_TO_POLICY = {
    item.legacy_account_id.casefold(): item.id for item in MODELS if item.legacy_account_id
}


def group_for_selection(selection: str) -> str | None:
    value = str(selection or "").strip()
    model = MODEL_BY_ID.get(value)
    if model is not None:
        return model.group_id
    for group in GROUPS:
        if any(value == prefix or value.startswith(prefix if prefix.endswith(":") else prefix + ":") for prefix in group.selection_prefixes):
            return group.id
    return None


def ant_ling_policy_id(model: str) -> str:
    value = str(model or "").strip()
    if not value:
        raise ValueError("model is required")
    return _selection("builtin:ant-ling:", value, "Ling-3.0-flash")


def is_managed_builtin_selection(selection: str) -> bool:
    value = str(selection or "").strip()
    return value.startswith("builtin:") or value.startswith("managed:")


DEFAULT_MODELS = {
    "minimax": "MiniMax-M3", "deepseek": "deepseek-flash",
    "ant-ling": "Ling-3.0-flash", "managed-relay": "cqu-default",
}


def selection_for_model(group_id: str, model: str) -> str:
    if group_id not in GROUP_BY_ID:
        raise ValueError("unknown provider group")
    if not isinstance(model, str) or not model.strip() or len(model) > 160:
        raise ValueError("invalid provider model ID")
    model = model.strip()
    if any(ord(ch) < 32 for ch in model):
        raise ValueError("invalid provider model ID")
    if group_id == "managed-relay":
        return "builtin:cqu" if model == "cqu-default" else "managed:" + quote(model, safe="")
    return _selection("builtin:" + group_id + ":", model, DEFAULT_MODELS.get(group_id, ""))


def model_for_selection(selection: str) -> str:
    group_id = group_for_selection(selection)
    if group_id is None:
        return selection
    if selection == "builtin:cqu":
        return "cqu-default"
    if selection == "builtin:" + group_id:
        return DEFAULT_MODELS[group_id]
    prefix = "managed:" if group_id == "managed-relay" else "builtin:" + group_id + ":"
    return unquote(selection[len(prefix):])
