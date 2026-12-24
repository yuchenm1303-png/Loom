"""Device models use a separate directory and account-authenticated transport."""
import json

import pytest

from services.loom_model_gateway import server
from services.loom_model_policy.catalog import DEVICE_GROUP, DEVICE_MODEL, DEVICE_SELECTION, LEGACY_DEVICE_SELECTION
from services.loom_model_policy.policy import PolicyStore


def test_device_policy_and_dispatch(tmp_path, monkeypatch):
    store = PolicyStore(tmp_path / "p.db")
    store.register_device_model()
    gateway = server.LoomModelGateway(server.GatewayConfig("account", "", "", "policy"))
    monkeypatch.setattr(gateway, "_account_access", lambda token: store.effective_access(7, {}))
    sent = []
    monkeypatch.setattr(gateway.device, "submit", sent.append)
    payload = {"model": DEVICE_MODEL, "messages": [{"role": "user", "content": "hi"}]}
    body = json.dumps(payload).encode()
    group = DEVICE_GROUP

    def infer():
        gateway.upstream_request(body, "Bearer private", group)

    with pytest.raises(server.GatewayError) as error:
        infer()
    assert error.value.status == 403 and not sent
    store.set_global_rule(1, DEVICE_SELECTION, True)
    store.register_device_model()
    store.replace_provider_catalog("managed-relay", [
        {"model_id": "managed:other", "model": "other", "name": "Other"},
        {"model_id": LEGACY_DEVICE_SELECTION, "model": DEVICE_MODEL, "name": "Collision"},
    ], source="manifest")
    store.replace_provider_catalog("managed-relay", [
        {"model_id": "managed:other", "model": "other", "name": "Other"},
    ], source="manifest")
    assert next(m for m in store.catalog()["models"] if m["model_id"] == DEVICE_SELECTION)["source"] == "device"
    assert DEVICE_MODEL in [m["id"] for m in gateway.catalog("Bearer private", group)["data"]]
    assert DEVICE_MODEL not in [m["id"] for m in gateway.catalog("Bearer private", "managed-relay")["data"]]
    store.set_global_model_group(1, "managed-relay", False)
    infer()
    assert sent == [payload]
    store.set_global_model_group(1, "managed-relay", True)
    store.set_global_model_group(1, DEVICE_GROUP, False)
    for route in ("managed-relay", DEVICE_GROUP):
        with pytest.raises(server.GatewayError) as denied:
            gateway.upstream_request(body, "Bearer private", route)
        assert denied.value.status == 403
    assert "managed:other" in store.effective_access(7, {})["models"]
    store.set_global_model_group(1, DEVICE_GROUP, True)
    store.set_user_rule(1, 7, DEVICE_SELECTION, False)
    with pytest.raises(server.GatewayError) as error:
        infer()
    assert error.value.status == 403 and len(sent) == 1


def test_device_auth_offline_stream_and_expiry():
    import base64
    import hashlib
    from concurrent.futures import ThreadPoolExecutor

    from services.loom_model_gateway.device import DeviceBroker, DeviceError

    broker = DeviceBroker(hashlib.sha256(b"device").hexdigest())
    for token in ("", "device", "Bearer account"):
        with pytest.raises(DeviceError) as exc:
            broker.authenticate(token)
        assert exc.value.status == 401
    with pytest.raises(DeviceError) as exc:
        broker.submit({})
    assert exc.value.status == 503
    broker.authenticate("Bearer device")
    assert broker.pull(0) == {}
    with ThreadPoolExecutor() as pool:
        future = pool.submit(broker.submit, {"stream": True})
        work = broker.pull(2)
        assert work["payload"] == {"stream": True}
        with pytest.raises(DeviceError) as exc:
            broker.submit({})
        assert exc.value.status == 429
        data = dict(id=work["id"], status=200, chunk=base64.b64encode(b"ok").decode(), done=False)
        broker.deliver(data)
        result = future.result(2)
        assert result.headers["Content-Type"] == "text/event-stream"
        assert result.read(100) == b"ok"
        broker.deliver(dict(data, done=True, chunk=""))
        assert result.read(100) == b""
        result.close()
        with pytest.raises(DeviceError) as exc:
            broker.deliver(data)
        assert exc.value.status == 409


def test_desktop_device_profile_uses_loom_gateway(tmp_path):
    from loom_model_bridge import resolve_model_spec

    spec = resolve_model_spec(DEVICE_SELECTION, model=DEVICE_MODEL, home=tmp_path)
    assert spec["authMode"] == "loom-account" and spec["apiKey"] == ""
    assert spec["baseUrl"].endswith("/model/v1/local-device")
    assert spec["groupId"] == DEVICE_GROUP and spec["groupName"] == "本地模型"
    assert resolve_model_spec(LEGACY_DEVICE_SELECTION, home=tmp_path)["selection"] == DEVICE_SELECTION
    assert spec["contextLimits"]["contextWindowTokens"] == 65536
    assert spec["vision"] is False and "personalConnection" not in spec


def test_migration_preserves_device_grants_and_previous_group_denial(tmp_path):
    from services.loom_model_gateway.routes import request_route

    assert request_route("/v1/local-device/chat/completions") == (DEVICE_GROUP, "chat/completions")
    path = tmp_path / "policy.db"
    store = PolicyStore(path)
    store.register_catalog([LEGACY_DEVICE_SELECTION])
    store.set_global_model_group(1, "managed-relay", False)
    store.set_user_rule(1, 7, LEGACY_DEVICE_SELECTION, False)
    with store._connect() as db:
        db.execute("UPDATE provider_catalog SET source='device' WHERE model_id=?", (LEGACY_DEVICE_SELECTION,))
        db.execute("DELETE FROM global_model_group_rules WHERE group_id=?", (DEVICE_GROUP,))
    for _ in range(2):
        store = PolicyStore(path)
        assert DEVICE_SELECTION not in store.effective_access(8, {})["models"]
        rows = {r["model_id"]: r for r in store.global_rules()}
        assert LEGACY_DEVICE_SELECTION not in rows and rows[DEVICE_SELECTION]["group_name"] == "本地模型"
    store.set_global_model_group(1, DEVICE_GROUP, True)
    assert DEVICE_SELECTION in store.effective_access(8, {})["models"]
    assert DEVICE_SELECTION not in store.effective_access(7, {})["models"]
