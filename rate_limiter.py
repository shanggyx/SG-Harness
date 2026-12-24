"""One atomic reservation across the request and token buckets."""
from __future__ import annotations

import threading
import time


class DualTokenBucket:
    def __init__(self, rpm: float, tpm: float, *, clock=time.monotonic, sleep=time.sleep):
        if rpm < 0 or tpm < 0:
            raise ValueError("RPM and TPM must be nonnegative")
        self.capacity = (float(rpm), float(tpm))
        self.available = list(self.capacity)
        self._clock, self._sleep = clock, sleep
        self._updated = clock()
        self._blocked_until = self._updated
        self._factor = 1.0
        self._lock = threading.Lock()

    def _refill(self, now):
        for i, cap in enumerate(self.capacity):
            self.available[i] = min(cap, self.available[i] + (now - self._updated) * cap * self._factor / 60)
        self._updated = now

    def acquire(self, tokens: int, *, timeout=180.0, safe_point=None) -> int:
        wanted = (1, max(0, tokens))
        for cap, units in zip(self.capacity, wanted):
            if cap and units > cap:
                raise ValueError("Request reservation exceeds bucket capacity")
        deadline = self._clock() + timeout
        while True:
            if safe_point:
                safe_point()
            with self._lock:
                now = self._clock()
                self._refill(now)
                delay = max([0.0, self._blocked_until - now, *(
                    (units - self.available[i]) * 60 / (cap * self._factor)
                    for i, (cap, units) in enumerate(zip(self.capacity, wanted)) if cap
                )])
                if delay <= 1e-9:
                    for i, cap in enumerate(self.capacity):
                        if cap:
                            self.available[i] -= wanted[i]
                    return wanted[1]
            if now + delay > deadline:
                raise TimeoutError("Timed out waiting for an RPM/TPM reservation")
            self._sleep(min(delay, 0.25) if safe_point else delay)

    def reconcile(self, leased_tokens: int, actual_tokens: int) -> None:
        with self._lock:
            self._refill(self._clock())
            if self.capacity[1]:
                self.available[1] = min(self.capacity[1], self.available[1] + leased_tokens - actual_tokens)

    def penalize(self, delay: float) -> None:
        with self._lock:
            now = self._clock()
            self._refill(now)
            self._blocked_until = max(self._blocked_until, now + delay)
            self._factor = max(0.25, self._factor * 0.75)

    def recover(self):
        with self._lock:
            self._refill(self._clock())
            self._factor = min(1.0, self._factor + 0.02)
