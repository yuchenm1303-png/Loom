"""The phone app's updates, served from where the phone already is.

The APK is published as a GitHub release (tag ``android-v<versionCode>``, never "latest": the
desktop updater reads that one). A phone on a mainland network reaches github.com badly and this
server well, so the server fetches each APK once, checks it against the release's own manifest and
hands it on. Nothing here is trusted by the phone: Android refuses an APK that is not signed like
the one installed, and the phone checks the SHA-256 and the signature before it asks to install.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any

import httpx

REPOSITORY = "yuchenm1303-png/Loom"
RELEASES_API = f"https://api.github.com/repos/{REPOSITORY}/releases?per_page=100"
DOWNLOADS = f"https://github.com/{REPOSITORY}/releases/download/"
TAG = re.compile(r"android-v(\d{1,10})")
MANIFEST_ASSET = "android-update.json"
CACHE_SECONDS = 90  # two reads a refresh, one of them counted: 40 an hour of the 60 allowed
RETRY_SECONDS = 60
MAX_APK_BYTES = 200 * 1024 * 1024
MAX_WEB_BYTES = 60 * 1024 * 1024
KEPT_APKS = 2

logger = logging.getLogger("uvicorn.error")


class MobileReleaseError(Exception):
    """GitHub could not be read, or what it served is not what the release says."""


def _newest(releases: Any) -> dict[str, Any] | None:
    found: list[tuple[int, dict[str, Any]]] = []
    for release in releases if isinstance(releases, list) else []:
        match = TAG.fullmatch(str(release.get("tag_name") or "")) if isinstance(release, dict) else None
        if match and not release.get("draft"):
            found.append((int(match.group(1)), release))
    return max(found, key=lambda entry: entry[0])[1] if found else None


def _asset_url(release: dict[str, Any], name: str) -> str:
    for asset in release.get("assets") or []:
        url = str(asset.get("browser_download_url") or "")
        if asset.get("name") == name and url.startswith(DOWNLOADS):
            return url
    return ""


def _checked_manifest(raw: Any, release: dict[str, Any]) -> dict[str, Any]:
    """Only what the phone reads, each of the kind it expects."""
    try:
        code, size = int(raw["versionCode"]), int(raw["size"])
        name, digest, apk = str(raw["versionName"]), str(raw["sha256"]).lower(), str(raw["apk"])
    except (KeyError, TypeError, ValueError) as exc:
        raise MobileReleaseError("The release manifest is incomplete.") from exc
    url = _asset_url(release, apk)
    if release.get("tag_name") != f"android-v{code}" or not re.fullmatch(r"[0-9a-f]{64}", digest) or not 0 < size <= MAX_APK_BYTES or not url:
        raise MobileReleaseError("The release manifest does not match its release.")
    return {
        **_checked_web(raw.get("web"), release),
        "versionCode": code,
        "versionName": name[:40],
        "sha256": digest,
        "size": size,
        "minSdk": int(raw.get("minSdk") or 29),
        "notes": str(raw.get("notes") or "")[:4000],
        "publishedAt": str(release.get("published_at") or ""),
        "sourceUrl": url,
    }


def _checked_web(raw: Any, release: dict[str, Any]) -> dict[str, Any]:
    """The page to swap in without installing, when the release has one. A bad entry only costs the shortcut."""
    try:
        name, digest, shell, signature = str(raw["name"]), str(raw["sha256"]).lower(), str(raw["shell"]), str(raw["signature"])
        size = int(raw["size"])
    except (KeyError, TypeError, ValueError):
        return {}
    url = _asset_url(release, name)
    if not url or not re.fullmatch(r"[0-9a-f]{64}", digest) or not re.fullmatch(r"[0-9a-f]{40}", shell) or not 0 < size <= MAX_WEB_BYTES or len(signature) > 1024:
        return {}
    return {"web": {"sha256": digest, "size": size, "shell": shell, "signature": signature, "sourceUrl": url}}


class MobileReleases:
    def __init__(self, directory: Path | None = None, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.directory = directory or Path(os.environ.get("LOOM_MOBILE_CACHE_DIR") or Path(tempfile.gettempdir()) / "loom-mobile")
        self.transport = transport
        self._latest: dict[str, Any] | None = None
        self._fresh_until = 0.0
        self._reading = asyncio.Lock()
        self._fetching = asyncio.Lock()

    def _client(self, seconds: float) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            transport=self.transport,
            follow_redirects=True,
            timeout=httpx.Timeout(seconds, connect=15.0),
            headers={"User-Agent": "loom-web-gateway", "Accept": "application/vnd.github+json"},
        )

    async def latest(self) -> dict[str, Any] | None:
        """The newest published phone app, or None when there is none yet. Cached: GitHub allows 60 reads an hour."""
        if time.monotonic() < self._fresh_until:
            return self._latest
        async with self._reading:
            if time.monotonic() < self._fresh_until:
                return self._latest
            try:
                async with self._client(20.0) as client:
                    listing = await client.get(RELEASES_API)
                    listing.raise_for_status()
                    release = _newest(listing.json())
                    manifest = None
                    if release is not None:
                        url = _asset_url(release, MANIFEST_ASSET)
                        if not url:
                            raise MobileReleaseError("The release has no manifest.")
                        answer = await client.get(url)
                        answer.raise_for_status()
                        manifest = _checked_manifest(answer.json(), release)
            except (httpx.HTTPError, ValueError, MobileReleaseError) as error:
                logger.warning("mobile release unreadable: %s", error)
                self._fresh_until = time.monotonic() + RETRY_SECONDS
                if self._latest is None:
                    raise MobileReleaseError("The phone app's releases cannot be read right now.") from error
                return self._latest
            self._latest, self._fresh_until = manifest, time.monotonic() + CACHE_SECONDS
            return manifest

    async def apk(self, release: dict[str, Any]) -> Path:
        """The release's APK on this server's disk, verified."""
        return await self._file(release, f"Loom-Android-{release['versionCode']}-{release['sha256'][:12]}.apk")

    async def web(self, release: dict[str, Any]) -> Path:
        """The release's page bundle, the same way."""
        return await self._file(release["web"], f"Loom-web-{release['versionCode']}-{release['web']['sha256'][:12]}.zip")

    async def _file(self, asset: dict[str, Any], name: str) -> Path:
        target = self.directory / name
        if target.is_file():
            return target
        async with self._fetching:
            if target.is_file():
                return target
            self.directory.mkdir(parents=True, exist_ok=True)
            partial = target.with_suffix(".part")
            digest, received = hashlib.sha256(), 0
            try:
                async with self._client(120.0) as client, client.stream("GET", asset["sourceUrl"]) as response:
                    response.raise_for_status()
                    with partial.open("wb") as handle:
                        async for chunk in response.aiter_bytes():
                            received += len(chunk)
                            if received > asset["size"]:
                                raise MobileReleaseError("The download is larger than the release says.")
                            digest.update(chunk)
                            handle.write(chunk)
                if received != asset["size"] or digest.hexdigest() != asset["sha256"]:
                    raise MobileReleaseError("The download does not match the release.")
                partial.replace(target)
            except (httpx.HTTPError, OSError) as error:
                raise MobileReleaseError("The phone app could not be fetched right now.") from error
            finally:
                partial.unlink(missing_ok=True)
            for old in sorted(self.directory.glob(f"*{target.suffix}"), key=lambda path: path.stat().st_mtime, reverse=True)[KEPT_APKS:]:
                old.unlink(missing_ok=True)
            return target
