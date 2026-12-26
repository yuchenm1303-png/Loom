"""The gateway hands the phone its updates: which release it picks, what it refuses, what it caches."""

from __future__ import annotations

import hashlib
import json

import pytest

pytest.importorskip("fastapi")

import httpx
from fastapi.testclient import TestClient

from services.loom_web_gateway import app as gateway
from services.loom_web_gateway.mobile_release import DOWNLOADS, MobileReleases

APK = b"PK\x03\x04" + b"loom-phone" * 100


class GitHub:
    """The two things the gateway reads from GitHub: the release list and the assets."""

    def __init__(self) -> None:
        self.releases: list[dict] = []
        self.files: dict[str, bytes] = {}
        self.requests: list[str] = []
        self.down = False

    def publish(self, code: int, *, data: bytes = APK, draft: bool = False, **manifest) -> None:
        tag, name = f"android-v{code}", f"Loom-Android-0.1.9-{code}.apk"
        written = {"versionCode": code, "versionName": "0.1.9", "sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "apk": name, "notes": "改了一处", **manifest}
        self.files[f"{DOWNLOADS}{tag}/{name}"] = data
        self.files[f"{DOWNLOADS}{tag}/android-update.json"] = json.dumps(written).encode()
        self.releases.insert(0, {
            "tag_name": tag, "draft": draft, "published_at": "2026-12-26T00:00:00Z",
            "assets": [{"name": asset, "browser_download_url": f"{DOWNLOADS}{tag}/{asset}"} for asset in (name, "android-update.json")],
        })

    def __call__(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.requests.append(url)
        if self.down:
            return httpx.Response(503)
        if url.startswith("https://api.github.com/"):
            return httpx.Response(200, json=self.releases)
        return httpx.Response(200, content=self.files[url]) if url in self.files else httpx.Response(404)


@pytest.fixture
def github(tmp_path, monkeypatch) -> GitHub:
    fake = GitHub()
    monkeypatch.setattr(gateway, "mobile_releases", MobileReleases(tmp_path, httpx.MockTransport(fake)))
    return fake


@pytest.fixture
def client() -> TestClient:
    return TestClient(gateway.app, follow_redirects=False)


def test_the_newest_phone_release_is_offered_whatever_else_is_published(github, client) -> None:
    github.releases.append({"tag_name": "v0.1.233", "assets": []})
    github.publish(20)
    github.publish(7)
    github.publish(99, draft=True)

    update = client.get("/api/mobile/update").json()
    assert update["versionCode"] == 20 and update["versionName"] == "0.1.9" and update["notes"] == "改了一处"
    assert update["url"].endswith("/api/mobile/apk/20")
    assert update["fallbackUrl"] == f"{DOWNLOADS}android-v20/Loom-Android-0.1.9-20.apk"
    assert update["size"] == len(APK) and update["sha256"] == hashlib.sha256(APK).hexdigest()


def test_the_apk_is_fetched_once_and_served_as_an_apk(github, client) -> None:
    github.publish(20)
    first = client.get("/api/mobile/apk/20")
    assert first.status_code == 200 and first.content == APK
    assert first.headers["content-type"] == "application/vnd.android.package-archive"
    assert first.headers["content-length"] == str(len(APK))
    assert "content-encoding" not in first.headers
    asked = len(github.requests)

    assert client.get("/api/mobile/apk/20").content == APK
    assert len(github.requests) == asked


def test_the_install_address_leads_to_the_newest_apk(github, client) -> None:
    github.publish(20)
    answer = client.get("/api/mobile/apk")
    assert answer.status_code == 302 and answer.headers["location"] == "/api/mobile/apk/20"


def test_nothing_published_is_said_plainly(github, client) -> None:
    for path in ("/api/mobile/update", "/api/mobile/apk", "/api/mobile/apk/1"):
        assert client.get(path).status_code == 404


def test_an_old_version_is_not_served(github, client) -> None:
    github.publish(20)
    assert client.get("/api/mobile/apk/7").status_code == 404


def test_an_apk_that_is_not_what_the_release_says_is_never_served(github, client, tmp_path) -> None:
    github.publish(20, sha256="0" * 64)
    assert client.get("/api/mobile/apk/20").status_code == 502
    assert list(tmp_path.glob("*.apk")) == [] and list(tmp_path.glob("*.part")) == []


@pytest.mark.parametrize("broken", [{"size": 0}, {"sha256": "nope"}, {"versionCode": 21}, {"apk": "elsewhere.apk"}])
def test_a_manifest_that_does_not_match_its_release_is_refused(github, client, broken) -> None:
    github.publish(20, **broken)
    assert client.get("/api/mobile/update").status_code == 502


def test_the_list_is_cached_and_the_last_good_answer_outlives_an_outage(github, client) -> None:
    github.publish(20)
    assert client.get("/api/mobile/update").json()["versionCode"] == 20
    asked = len(github.requests)
    assert client.get("/api/mobile/update").json()["versionCode"] == 20
    assert len(github.requests) == asked

    github.down = True
    gateway.mobile_releases._fresh_until = 0
    assert client.get("/api/mobile/update").json()["versionCode"] == 20


def test_a_release_with_a_page_bundle_offers_it_and_serves_it(github, client) -> None:
    page = b"PK\x03\x04page" * 50
    name, shell = "Loom-web-7.zip", "a" * 40
    github.publish(7, web={"name": name, "sha256": hashlib.sha256(page).hexdigest(), "size": len(page), "shell": shell, "signature": "c2ln"})
    github.files[f"{DOWNLOADS}android-v7/{name}"] = page
    github.releases[0]["assets"].append({"name": name, "browser_download_url": f"{DOWNLOADS}android-v7/{name}"})
    web = client.get("/api/mobile/update").json()["web"]
    assert web["shell"] == shell and web["url"].endswith("/api/mobile/web/7") and "sourceUrl" not in web
    assert client.get("/api/mobile/web/7").content == page
    assert client.get("/api/mobile/web/6").status_code == 404


def test_a_page_bundle_the_release_does_not_carry_is_not_offered(github, client) -> None:
    github.publish(8, web={"name": "missing.zip", "sha256": "0" * 64, "size": 1, "shell": "a" * 40, "signature": "c2ln"})
    answer = client.get("/api/mobile/update").json()
    assert answer["versionCode"] == 8 and "web" not in answer
    assert client.get("/api/mobile/web/8").status_code == 404
