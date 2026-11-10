"""The proxy's auth hook: which caller a key belongs to.

Two kinds of key. Fixed keys: a deployment's own enrollment token and system key, and in development
the keys below. Personal router keys (`awk_…`), which a person creates on the dashboard's Setup page
for a harness the org's provider keys pay for, such as OpenCode: the dashboard is asked whether such a
key is good. Both stand in for the token exchange described in spec § Sign-in and onboarding.

The development keys are written in this file for anyone to read, so the proxy accepts them only with
AMBIENT_DEV_KEYS=1 (router/dev-proxy.sh and the stub Compose stack set it). Without that setting the
proxy needs AMBIENT_SYSTEM_KEY, and does not start without it.

Tracking fails open, but this does not: a personal key spends the org's provider keys, so one the
dashboard cannot vouch for is refused.
"""

import hashlib
import os
import time
from collections.abc import Mapping

import httpx
from fastapi import Request
from litellm.proxy._types import ProxyException, UserAPIKeyAuth

# Accepted only with AMBIENT_DEV_KEYS=1.
DEV_KEYS = {
    "sk-dev-dana": ("user-dana", "team-payments"),
    "sk-dev-lee": ("user-lee", "team-payments"),
    "sk-dev-sam": ("user-sam", "team-web"),
    # A key with no user behind it, to exercise the Unattributed queue.
    "sk-dev-unknown": (None, None),
    # The product's own key (the summarizer). The worker counts a call as overhead only under this user.
    "sk-dev-system": ("ambient-work-system", None),
    # The org's enrollment token: the one key every plan user's harness sends. It names no person;
    # the worker identifies the caller by the provider account the harness reports.
    "sk-dev-enroll": ("ambient-work-enrollment", None),
}
DEV_SYSTEM_KEY = "sk-dev-system"

Env = Mapping[str, str]


def dev_keys_on(env: Env) -> bool:
    return (env.get("AMBIENT_DEV_KEYS") or "").strip().lower() in ("1", "true", "yes", "on")


def fixed_keys(env: Env) -> dict[str, tuple[str | None, str | None]]:
    """The keys accepted as they are: the deployment's own enrollment token and system key, where it
    has them (Compose generates both), and the development keys where they are turned on."""
    keys = dict(DEV_KEYS) if dev_keys_on(env) else {}
    for name, user in (("AMBIENT_ENROLLMENT_TOKEN", "ambient-work-enrollment"), ("AMBIENT_SYSTEM_KEY", "ambient-work-system")):
        if env.get(name):
            keys[env[name]] = (user, None)
    return keys


def system_key(env: Env) -> str:
    """The key the proxy proves itself to the dashboard with. Outside development there is no default:
    the summarizer could not call and no personal key could be checked, so the proxy does not start."""
    key = env.get("AMBIENT_SYSTEM_KEY") or (DEV_SYSTEM_KEY if dev_keys_on(env) else "")
    if not key:
        raise RuntimeError(
            "AMBIENT_SYSTEM_KEY is not set, so the proxy will not start. Set it to the key the worker "
            "uses (Compose generates one), or set AMBIENT_DEV_KEYS=1 to accept the fixed development "
            "keys in router/dev_auth.py, on a proxy only this machine can reach."
        )
    return key


FIXED_KEYS = fixed_keys(os.environ)

PERSONAL_PREFIX = "awk_"
# How long the dashboard's answer about a key holds: revoking a key takes effect within a minute.
GOOD_FOR = 60.0
REFUSED_FOR = 10.0


class PersonalKeys:
    """Asks the dashboard about personal keys, and remembers its answers for a while."""

    def __init__(self, dashboard: str, system_key: str, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.url = f"{dashboard.rstrip('/')}/api/v1/router/verify-key"
        self.system_key = system_key
        self.transport = transport
        self.answers: dict[str, tuple[bool, float]] = {}

    async def good(self, key: str) -> bool:
        # Kept by hash, so the process holds no more keys in memory than it must.
        digest = hashlib.sha256(key.encode()).hexdigest()
        known = self.answers.get(digest)
        if known and known[1] > time.monotonic():
            return known[0]
        try:
            async with httpx.AsyncClient(transport=self.transport, timeout=3.0) as client:
                response = await client.post(self.url, json={"key": key}, headers={"authorization": f"Bearer {self.system_key}"})
        except httpx.HTTPError:
            # Not remembered: the next request asks again.
            return False
        if response.status_code not in (200, 404):
            return False
        ok = response.status_code == 200
        if len(self.answers) > 10_000:
            self.answers.clear()
        self.answers[digest] = (ok, time.monotonic() + (GOOD_FOR if ok else REFUSED_FOR))
        return ok


personal = PersonalKeys(os.environ.get("AMBIENT_DASHBOARD_URL") or "http://localhost:4100", system_key(os.environ))


async def user_api_key_auth(request: Request, api_key: str) -> UserAPIKeyAuth:
    key = (api_key or "").removeprefix("Bearer ").strip()
    if key.startswith(PERSONAL_PREFIX):
        if not await personal.good(key):
            raise ProxyException(message="unknown, revoked or unverifiable router key", type="auth_error", param="api_key", code=401)
        # No LiteLLM user: the worker finds the person by the key's hash. LiteLLM hashes only keys that
        # start with "sk-" and records any other as it is, so it is handed the hash, never the key.
        return UserAPIKeyAuth(api_key=hashlib.sha256(key.encode()).hexdigest())
    if key not in FIXED_KEYS:
        raise ProxyException(message="unknown key", type="auth_error", param="api_key", code=401)
    user_id, team_id = FIXED_KEYS[key]
    return UserAPIKeyAuth(api_key=key, user_id=user_id, team_id=team_id)
