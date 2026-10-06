"""The scripts a Compose deployment runs before its services start."""

import base64
import json
import subprocess

from tools import init_secrets


def test_secrets_are_generated_once_and_kept(tmp_path):
    made = init_secrets.ensure(tmp_path, env={})
    assert set(made) == set(init_secrets.GENERATED)
    first = init_secrets.read(tmp_path / "secrets.env")
    assert len(base64.b64decode(first["AMBIENT_PAYLOAD_MASTER_KEY"])) == 32
    assert first["AMBIENT_DATABASE_URL"] == f"postgres://ambient:{first['POSTGRES_PASSWORD']}@postgres:5432/ambient_work"
    assert (tmp_path / "postgres-password").read_text() == first["POSTGRES_PASSWORD"]
    identity = json.loads((tmp_path / "s3.json").read_text())["identities"][0]
    assert identity["credentials"] == [{"accessKey": "ambient", "secretKey": first["AMBIENT_S3_SECRET_ACCESS_KEY"]}]
    # A second start changes nothing, whatever the environment says by then.
    assert init_secrets.ensure(tmp_path, env={"LITELLM_MASTER_KEY": "sk-other"}) == []
    assert init_secrets.read(tmp_path / "secrets.env") == first


def test_a_secret_the_operator_chose_is_used_as_given(tmp_path):
    chosen = "p@ss word'with$odd\"chars"
    made = init_secrets.ensure(tmp_path, env={"AMBIENT_ENROLLMENT_TOKEN": chosen})
    assert "AMBIENT_ENROLLMENT_TOKEN" not in made
    assert init_secrets.read(tmp_path / "secrets.env")["AMBIENT_ENROLLMENT_TOKEN"] == chosen
    # And the shell that sources the file sees exactly that value.
    out = subprocess.run(["sh", "-c", f'set -a; . "{tmp_path}/secrets.env"; set +a; printf %s "$AMBIENT_ENROLLMENT_TOKEN"'], capture_output=True, text=True, check=True)
    assert out.stdout == chosen
