"""
Harness v2 configuration.
Uses OpenAI-compatible API so it works with any provider.
"""
from __future__ import annotations

import os
from pathlib import Path


def _load_dotenv() -> None:
    """Load .env file if it exists (fallback to ../Harness_Engineering/.env for convenience)."""
    candidates = [
        Path(__file__).parent / ".env",
        Path(__file__).parent.parent / "Harness_Engineering" / ".env",
    ]
    if os.getenv("HARNESS_CONFIG_DIR"):
        base = Path(os.environ["HARNESS_CONFIG_DIR"])
        candidates = [base / ".env"]
        # The installed app must never load a neighbouring project's .env
        # by coincidence. Retain the development layout for source checkouts.
        if os.getenv("SG_HARNESS_PACKAGED") != "1":
            candidates.append(base.parent / "Harness_Engineering" / ".env")
    for env_path in candidates:
        if not env_path.exists():
            continue
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key, value = key.strip(), value.strip()
            if key and key not in os.environ:
                os.environ[key] = value
        break


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


_load_dotenv()

# --- API ---
API_KEY = os.environ.get("OPENAI_API_KEY", "")
BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1")
MODEL = os.environ.get("HARNESS_MODEL", "gpt-4o")

# --- Execution mode & Bitter-Lesson ablation switches ---
HARNESS_MODE = os.environ.get("HARNESS_MODE", "auto")  # auto | fast | balanced | thorough
ENABLE_PLANNER = _env_bool("ENABLE_PLANNER", True)
ENABLE_CONTRACT = _env_bool("ENABLE_CONTRACT", True)
ENABLE_EVALUATOR = _env_bool("ENABLE_EVALUATOR", True)
ENABLE_ANXIETY_DETECTION = _env_bool("ENABLE_ANXIETY_DETECTION", True)
ENABLE_OBSERVATION_MASKING = _env_bool("ENABLE_OBSERVATION_MASKING", True)

# --- Token budgets & Cache-Aware Context Engineering ---
OBSERVATION_WINDOW = int(os.environ.get("OBSERVATION_WINDOW", "6"))
OBSERVATION_MASK_CHARS = int(os.environ.get("OBSERVATION_MASK_CHARS", "1200"))
MASK_HIGH_WATERMARK = int(os.environ.get("MASK_HIGH_WATERMARK", "48000"))
MASK_LOW_WATERMARK = int(os.environ.get("MASK_LOW_WATERMARK", "32000"))
COMPRESS_THRESHOLD = int(os.environ.get("COMPRESS_THRESHOLD", "80000"))
RESET_THRESHOLD = int(os.environ.get("RESET_THRESHOLD", "150000"))

# --- Mid-run Budget Circuit Breaker (0 = unlimited) ---
MAX_COST_USD = float(os.environ.get("MAX_COST_USD", "0"))
MAX_TOTAL_TOKENS = int(os.environ.get("MAX_TOTAL_TOKENS", "0"))
INPUT_PRICE_PER_M = float(os.environ.get("INPUT_PRICE_PER_M", "0.50"))
OUTPUT_PRICE_PER_M = float(os.environ.get("OUTPUT_PRICE_PER_M", "2.00"))

# --- Harness loop ---
MAX_HARNESS_ROUNDS = int(os.environ.get("MAX_HARNESS_ROUNDS", "5"))
PASS_THRESHOLD = float(os.environ.get("PASS_THRESHOLD", "7.0"))
VERIFY_COMMAND = os.environ.get("HARNESS_VERIFY_COMMAND", "")

# --- Agent limits & parallel read-only tools ---
MAX_AGENT_ITERATIONS = int(os.environ.get("MAX_AGENT_ITERATIONS", "60"))
MAX_TOOL_ERRORS = 5
MAX_PARALLEL_TOOLS = int(os.environ.get("MAX_PARALLEL_TOOLS", "4"))

# --- Anti-hang guards ---
LLM_TIMEOUT = float(os.environ.get("LLM_TIMEOUT", "180"))
STREAM_LLM = _env_bool("HARNESS_STREAM_LLM", True)
LLM_ATTEMPTS = max(1, int(os.environ.get("HARNESS_LLM_ATTEMPTS", "3")))
LLM_RPM = float(os.environ.get("HARNESS_LLM_RPM", "0"))
LLM_TPM = float(os.environ.get("HARNESS_LLM_TPM", "0"))
LLM_MAX_OUTPUT = int(os.environ.get("HARNESS_LLM_MAX_OUTPUT", "8192"))
SUMMARIZER_OUTPUT = int(os.environ.get("HARNESS_SUMMARIZER_OUTPUT", "1024"))
MIN_COMPLETION_TOKENS = int(os.environ.get("HARNESS_MIN_COMPLETION_TOKENS", "512"))
SUMMARY_RESERVE_TOKENS = int(os.environ.get("HARNESS_SUMMARY_RESERVE_TOKENS", "512"))
MAX_AGENT_MINUTES = float(os.environ.get("MAX_AGENT_MINUTES", "40"))

# --- Safety / Human-in-the-loop ---
INTERACTIVE_APPROVAL = _env_bool("INTERACTIVE_APPROVAL", False)

# --- Interactive Web UI & Loopback Port Isolation ---
LOOPBACK_HOST = "127.0.0.1"
HARNESS_UI_HOST = LOOPBACK_HOST
HARNESS_UI_PORT = int(os.environ.get("HARNESS_UI_PORT", "8787"))
APP_PORT_RANGE_START = int(os.environ.get("HARNESS_APP_PORT_START", "5173"))
APP_PORT_RANGE_END = int(os.environ.get("HARNESS_APP_PORT_END", "5999"))

# --- Paths ---
WORKSPACE = os.path.abspath(os.environ.get("HARNESS_WORKSPACE", "./workspace"))
USER_MEMORY_PATH = os.environ.get(
    "HARNESS_USER_MEMORY",
    str(Path.home() / ".harness_v3" / "user_preferences.json"),
)
SPEC_FILE = "spec.md"
FEEDBACK_FILE = "feedback.md"
CONTRACT_FILE = "contract.md"
PROGRESS_FILE = "progress.md"
