"""One outbound HTTPS worker. Inference data stays in memory until the caller disconnects."""
import base64
import hashlib
import hmac
import secrets
import threading
import time
from collections import deque


class DeviceError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status = status
        self.code = code


class DeviceResponse:
    def __init__(self, broker, payload):
        self.broker = broker
        self.id = secrets.token_hex(16)
        self.payload = payload
        self.stream = payload.get("stream") is True
        self.status = None
        self.headers = {}
        self.chunks = deque()
        self.total = 0
        self.done = False

    def read(self, size):
        with self.broker.cv:
            self.broker.cv.wait_for(lambda: self.chunks or self.done, timeout=180)
            if not self.chunks:
                return b""
            return self.chunks.popleft()

    def close(self):
        with self.broker.cv:
            if self.broker.job is self:
                self.broker.job = None
            self.done = True
            self.broker.cv.notify_all()


class DeviceBroker:
    def __init__(self, digest):
        self.digest = digest.strip()
        self.cv = threading.Condition()
        self.job = None
        self.seen = float("-inf")

    def authenticate(self, authorization):
        token = authorization.removeprefix("Bearer ")
        if not token or token == authorization or not hmac.compare_digest(
            hashlib.sha256(token.encode()).hexdigest(), self.digest
        ):
            raise DeviceError(401, "DEVICE_AUTH_REQUIRED")

    def submit(self, payload):
        with self.cv:
            if self.job:
                raise DeviceError(429, "DEVICE_BUSY")
            if time.monotonic() - self.seen > 45:
                raise DeviceError(503, "DEVICE_OFFLINE")
            self.job = job = DeviceResponse(self, payload)
            self.cv.notify_all()
            if not self.cv.wait_for(lambda: job.payload is None, timeout=10):
                job.close()
                raise DeviceError(503, "DEVICE_OFFLINE")
            if not self.cv.wait_for(lambda: job.status is not None, timeout=180):
                job.close()
                raise DeviceError(504, "DEVICE_TIMEOUT")
            return job

    def pull(self, timeout=18):
        with self.cv:
            self.seen = time.monotonic()
            if not self.cv.wait_for(lambda: self.job and self.job.payload is not None, timeout):
                return {}
            job = self.job
            payload, job.payload = job.payload, None
            self.cv.notify_all()
            return {"id": job.id, "payload": payload}

    def deliver(self, data):
        chunk = base64.b64decode(data["chunk"], validate=True)
        status = int(data["status"])
        if status not in (200, 400, 429, 503) or not isinstance(data["done"], bool):
            raise ValueError
        with self.cv:
            job = self.job
            if not job or job.id != data["id"] or job.done or job.payload is not None:
                raise DeviceError(409, "DEVICE_JOB_EXPIRED")
            if job.status is not None and status != job.status:
                raise ValueError
            self.seen = time.monotonic()
            job.status = status
            job.headers["Content-Type"] = "text/event-stream" if job.stream and status == 200 else "application/json"
            job.total += len(chunk)
            if job.total > 16 * 1024 * 1024:
                job.done = True
                self.cv.notify_all()
                raise DeviceError(413, "DEVICE_RESPONSE_LIMIT")
            if chunk:
                job.chunks.append(chunk)
            job.done = data["done"]
            self.cv.notify_all()
            return {"ok": True}
