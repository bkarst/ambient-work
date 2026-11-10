"""The auth hook reads its keys when it is imported, and does not load without a system key unless the
development keys are on (dev_auth.py). The tests run as development does; test_auth.py checks the rest."""

import os

os.environ.setdefault("AMBIENT_DEV_KEYS", "1")
