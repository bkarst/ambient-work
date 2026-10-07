"""The proxy's auth hook: fixed keys, and personal router keys the dashboard vouches for."""

import hashlib
import json

import httpx
import pytest
from litellm.proxy._types import ProxyException

import dev_auth

GOOD = "awk_" + "g" * 43
REVOKED = "awk_" + "r" * 43


def dashboard(seen: list, down: bool = False):
    """A stand-in for the dashboard's verify endpoint."""

    def handle(request: httpx.Request) -> httpx.Response:
        if down:
            raise httpx.ConnectError("refused")
        key = json.loads(request.content)["key"]
        seen.append((request.headers["authorization"], key))
        return httpx.Response(200, json={"userId": "u-1", "orgId": "o-1"}) if key == GOOD else httpx.Response(404, json={"error": "no"})

    return httpx.MockTransport(handle)


@pytest.fixture
def asked(monkeypatch):
    seen: list = []
    monkeypatch.setattr(dev_auth, "personal", dev_auth.PersonalKeys("http://dash", "sk-system-test", dashboard(seen)))
    return seen


async def test_a_personal_key_the_dashboard_vouches_for_names_no_litellm_user(asked):
    auth = await dev_auth.user_api_key_auth(None, f"Bearer {GOOD}")
    # LiteLLM records what it is handed as the key's hash, and hashes only keys starting "sk-": it is
    # handed the hash, which is what the worker finds the person by.
    assert (auth.api_key, auth.user_id, auth.team_id) == (hashlib.sha256(GOOD.encode()).hexdigest(), None, None)
    assert GOOD not in auth.model_dump_json()
    # The router asks with the system key, and remembers the answer.
    await dev_auth.user_api_key_auth(None, GOOD)
    assert asked == [("Bearer sk-system-test", GOOD)]


async def test_a_key_the_dashboard_does_not_know_is_refused_and_the_refusal_remembered(asked):
    for _ in range(2):
        with pytest.raises(ProxyException) as err:
            await dev_auth.user_api_key_auth(None, REVOKED)
        assert err.value.code == "401"
    assert len(asked) == 1


async def test_refuses_when_the_dashboard_cannot_be_asked_and_asks_again_next_time(monkeypatch):
    keys = dev_auth.PersonalKeys("http://dash", "sk-system-test", dashboard([], down=True))
    monkeypatch.setattr(dev_auth, "personal", keys)
    with pytest.raises(ProxyException):
        await dev_auth.user_api_key_auth(None, GOOD)
    assert keys.answers == {}


async def test_fixed_keys_still_resolve_and_anything_else_is_refused(asked):
    auth = await dev_auth.user_api_key_auth(None, "sk-dev-enroll")
    assert auth.user_id == "ambient-work-enrollment"
    with pytest.raises(ProxyException):
        await dev_auth.user_api_key_auth(None, "sk-made-up")
    assert asked == []
