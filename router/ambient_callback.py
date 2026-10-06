"""Entry point named in the LiteLLM config: `callbacks: ambient_callback.ambient_work`.

LiteLLM loads this file by path, relative to the config file, so the package next to it has to be
put on sys.path by hand.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ambient_work_callback import AmbientWorkLogger  # noqa: E402
from ambient_work_callback.passthrough_params import allow_forwarded_params  # noqa: E402

# Claude Code continues conversations server-side (`thread`); LiteLLM would drop the field.
allow_forwarded_params()
ambient_work = AmbientWorkLogger.from_env()
