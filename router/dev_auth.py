"""Development-only auth for the local proxy: fixed keys that resolve to the seeded users and teams.

Stands in for the token exchange described in spec § Sign-in and onboarding, which mints short-lived
LiteLLM keys per user and team. Never load this outside local development.
"""

from fastapi import Request
from litellm.proxy._types import ProxyException, UserAPIKeyAuth

DEV_KEYS = {
    "sk-dev-dana": ("user-dana", "team-payments"),
    "sk-dev-lee": ("user-lee", "team-payments"),
    "sk-dev-sam": ("user-sam", "team-web"),
    # A key with no user behind it, to exercise the Unattributed queue.
    "sk-dev-unknown": (None, None),
    # The product's own key (the summarizer). The worker counts a call as overhead only under this user.
    "sk-dev-system": ("ambient-work-system", None),
}


async def user_api_key_auth(request: Request, api_key: str) -> UserAPIKeyAuth:
    key = (api_key or "").removeprefix("Bearer ").strip()
    if key not in DEV_KEYS:
        raise ProxyException(message="unknown dev key", type="auth_error", param="api_key", code=401)
    user_id, team_id = DEV_KEYS[key]
    return UserAPIKeyAuth(api_key=key, user_id=user_id, team_id=team_id)
