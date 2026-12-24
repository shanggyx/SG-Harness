"""
Loopback networking & collision-free port allocator for Harness v2.

Guarantees:
  1. All local web services (both the fixed Harness Interactive Workbench UI and
     any generated interactive web app) bind exclusively to loopback `127.0.0.1`.
  2. The fixed Harness UI port (`config.HARNESS_UI_PORT`, default 8787) is
     permanently reserved and can NEVER be allocated to or killed by generated apps.
  3. Any dynamically allocated app port is probed for real availability on
     `127.0.0.1` (and `::1`) so it skips BOTH the reserved UI port AND any
     port currently occupied by OS processes or other workspaces.
"""
from __future__ import annotations

import os
import re
import socket
import threading
from urllib.parse import urlparse, urlunparse

import config

LOOPBACK_HOST = "127.0.0.1"


def is_port_in_use(port: int, host: str = LOOPBACK_HOST) -> bool:
    """
    Windows- & POSIX-safe check whether `port` is already occupied on loopback.

    Checks active TCP listeners on 127.0.0.1 and ::1 AND attempts an exclusive
    bind on 127.0.0.1 (using SO_EXCLUSIVEADDRUSE on Windows so SO_REUSEADDR
    does not mask occupied ports).
    """
    if port <= 0 or port > 65535:
        return True

    # 1. Active listener check on IPv4 loopback
    try:
        with socket.create_connection((host, port), timeout=0.15):
            return True
    except OSError:
        pass

    # 2. Active listener check on IPv6 loopback (catches Vite/Node binding ::1)
    try:
        with socket.create_connection(("::1", port), timeout=0.10):
            return True
    except OSError:
        pass

    # 3. Exclusive bind probe on 127.0.0.1
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((host, port))
        return False
    except OSError:
        return True
    finally:
        sock.close()


class PortRegistry:
    """Thread-safe registry tracking reserved ports (Harness UI) and active app ports."""

    def __init__(
        self,
        reserved_ports: set[int] | None = None,
        range_start: int | None = None,
        range_end: int | None = None,
    ):
        self._lock = threading.RLock()
        self._reserved: set[int] = set(reserved_ports or ())
        self._reserved.add(int(config.HARNESS_UI_PORT))
        self._allocated: dict[int, str] = {}
        self.range_start = range_start if range_start is not None else config.APP_PORT_RANGE_START
        self.range_end = range_end if range_end is not None else config.APP_PORT_RANGE_END

    def reserve_port(self, port: int) -> None:
        with self._lock:
            self._reserved.add(int(port))
            self._allocated.pop(int(port), None)

    def is_reserved(self, port: int) -> bool:
        with self._lock:
            return int(port) == int(config.HARNESS_UI_PORT) or int(port) in self._reserved

    def allocate_port(
        self,
        owner: str = "app",
        preferred: int | None = None,
        exclude: set[int] | None = None,
    ) -> int:
        """
        Allocate an available TCP port on `127.0.0.1`, strictly skipping:
          - `config.HARNESS_UI_PORT` and all reserved ports
          - ports currently allocated in this registry
          - ports in `exclude`
          - ports currently occupied on loopback (`127.0.0.1` / `::1`)
        """
        blocked = set(exclude or ())
        with self._lock:
            blocked.update(self._reserved)
            blocked.add(int(config.HARNESS_UI_PORT))
            blocked.update(self._allocated.keys())

            candidates: list[int] = []
            if preferred is not None and 1024 <= int(preferred) <= 65535:
                candidates.append(int(preferred))
            candidates.extend(range(self.range_start, self.range_end + 1))

            for port in candidates:
                if port in blocked:
                    continue
                if not is_port_in_use(port, LOOPBACK_HOST):
                    self._allocated[port] = owner
                    return port

            # Fallback: ask OS for an ephemeral free port on 127.0.0.1
            for _ in range(32):
                sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                try:
                    sock.bind((LOOPBACK_HOST, 0))
                    port = sock.getsockname()[1]
                finally:
                    sock.close()
                if port not in blocked and not is_port_in_use(port, LOOPBACK_HOST):
                    self._allocated[port] = owner
                    return port

        raise RuntimeError("Failed to allocate an available loopback port on 127.0.0.1")

    def release_port(self, port: int | None) -> None:
        if port is None:
            return
        with self._lock:
            self._allocated.pop(int(port), None)

    def snapshot(self) -> dict:
        with self._lock:
            reserved = sorted(self._reserved | {int(config.HARNESS_UI_PORT)})
            return {
                "host": LOOPBACK_HOST,
                "ui_port": int(config.HARNESS_UI_PORT),
                "ui_url": f"http://{LOOPBACK_HOST}:{int(config.HARNESS_UI_PORT)}",
                "reserved_ports": reserved,
                "allocated_ports": {str(k): v for k, v in sorted(self._allocated.items())},
            }


# Process-wide default registry
port_registry = PortRegistry()


def normalize_loopback_url(url: str, port: int | None = None) -> str:
    """
    Ensure local URLs use `127.0.0.1` (never `localhost` or `0.0.0.0`) and
    optionally replace the port with the allocated non-conflicting port.
    """
    if not url:
        return f"http://{LOOPBACK_HOST}:{port}" if port else f"http://{LOOPBACK_HOST}"

    parsed = urlparse(url if "://" in url else f"http://{url}")
    hostname = (parsed.hostname or "").lower()
    is_local = hostname in ("", "localhost", "127.0.0.1", "0.0.0.0", "::1")
    target_host = LOOPBACK_HOST if is_local else hostname
    target_port = port if (port is not None and is_local) else parsed.port
    netloc = f"{target_host}:{target_port}" if target_port else target_host
    scheme = parsed.scheme or "http"
    return urlunparse((scheme, netloc, parsed.path or "/", parsed.params, parsed.query, parsed.fragment))


def inject_loopback_env(port: int, base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Return subprocess environment forcing loopback bind (`127.0.0.1`) on `port`."""
    env = dict(os.environ if base_env is None else base_env)
    env["HOST"] = LOOPBACK_HOST
    env["BIND_HOST"] = LOOPBACK_HOST
    env["HOSTNAME"] = LOOPBACK_HOST
    env["PORT"] = str(port)
    env["VITE_HOST"] = LOOPBACK_HOST
    env["VITE_PORT"] = str(port)
    env["HARNESS_APP_HOST"] = LOOPBACK_HOST
    env["HARNESS_APP_PORT"] = str(port)
    return env


def rewrite_dev_command(command: str, requested_port: int | None, allocated_port: int) -> str:
    """
    Normalize a dev-server launch command so that:
      - Any `0.0.0.0` or `localhost` host binding is forced to `127.0.0.1`
      - Any hardcoded `--port <N>` / `-p <N>` / `--port=<N>` / `http.server <N>`
        matching `requested_port` (or colliding with `HARNESS_UI_PORT`) is updated
        to `allocated_port`.
    """
    cmd = re.sub(r"\b0\.0\.0\.0\b", LOOPBACK_HOST, command)
    cmd = re.sub(r"(--host(?:=|\s+))localhost\b", rf"\g<1>{LOOPBACK_HOST}", cmd, flags=re.IGNORECASE)
    cmd = re.sub(r"(--bind(?:=|\s+))localhost\b", rf"\g<1>{LOOPBACK_HOST}", cmd, flags=re.IGNORECASE)

    ports_to_replace = {int(config.HARNESS_UI_PORT)}
    if requested_port is not None and int(requested_port) != int(allocated_port):
        ports_to_replace.add(int(requested_port))

    for old_p in ports_to_replace:
        if old_p == int(allocated_port):
            continue
        cmd = re.sub(rf"(--port(?:=|\s+)){old_p}\b", rf"\g<1>{allocated_port}", cmd)
        cmd = re.sub(rf"(-p\s+){old_p}\b", rf"\g<1>{allocated_port}", cmd)
        cmd = re.sub(rf"(http\.server\s+){old_p}\b", rf"\g<1>{allocated_port}", cmd)

    # If python -m http.server is used without --bind, enforce --bind 127.0.0.1
    if re.search(r"\bhttp\.server\b", cmd) and "--bind" not in cmd and " -b " not in cmd:
        cmd = f"{cmd} --bind {LOOPBACK_HOST}"

    return cmd
