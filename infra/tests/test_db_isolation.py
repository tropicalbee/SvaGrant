"""Trust-domain isolation tests for the local PostgreSQL stack (ADR-012).

The stack must already be running. Every domain-role connection goes over TCP
from inside the db container, so pg_hba host rules apply. Passwords are read
from the env file and passed only through subprocess environments.
"""

import os
import subprocess
import uuid
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
COMPOSE_FILE = Path(
    os.environ.get("SVAGRANT_COMPOSE_FILE", ROOT / "infra" / "docker-compose.yml")
)
ENV_FILE = Path(os.environ.get("SVAGRANT_ENV_FILE", ROOT / ".env"))
PROJECT = os.environ.get("SVAGRANT_COMPOSE_PROJECT", "svagrant")
HBA_PATH = "/etc/svagrant/pg_hba.conf"

DOMAINS = {
    "gateway": "DB_PASSWORD_GATEWAY",
    "issuer": "DB_PASSWORD_ISSUER",
    "wallet_auth": "DB_PASSWORD_WALLET_AUTH",
    "hospital": "DB_PASSWORD_HOSPITAL",
    "attendant": "DB_PASSWORD_ATTENDANT",
}
CROSS_PAIRS = [(a, b) for a in DOMAINS for b in DOMAINS if a != b]


def role(domain: str) -> str:
    return f"{domain}_app"


def database(domain: str) -> str:
    return f"svagrant_{domain}"


def read_env_file() -> dict[str, str]:
    values: dict[str, str] = {}
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values[key.strip()] = value
    return values


SECRETS = read_env_file()


def compose(*args: str, env: dict[str, str] | None = None):
    command = [
        "docker",
        "compose",
        "-p",
        PROJECT,
        "-f",
        str(COMPOSE_FILE),
        "--env-file",
        str(ENV_FILE),
        *args,
    ]
    return subprocess.run(
        command,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def domain_psql(user: str, db: str, password: str, *statements: str, host: str = "db"):
    # "-e PGPASSWORD" with no value copies it from this process's environment,
    # so the password is never a command-line argument.
    return compose(
        "exec",
        "-T",
        "-e",
        "PGPASSWORD",
        "db",
        "psql",
        "--no-psqlrc",
        "-h",
        host,
        "-U",
        user,
        "-d",
        db,
        "-v",
        "ON_ERROR_STOP=1",
        "-qtAX",
        *(arg for statement in statements for arg in ("-c", statement)),
        env={"PGPASSWORD": password},
    )


def superuser_psql(db: str, sql: str):
    return compose(
        "exec",
        "-T",
        "-u",
        "postgres",
        "db",
        "psql",
        "--no-psqlrc",
        "-d",
        db,
        "-v",
        "ON_ERROR_STOP=1",
        "-qtAX",
        "-c",
        sql,
    )


def rows(result) -> list[str]:
    assert result.returncode == 0, f"psql failed (exit {result.returncode})"
    return [line for line in result.stdout.splitlines() if line]


def password(domain: str) -> str:
    return SECRETS[DOMAINS[domain]]


def test_db09_stack_is_running():
    result = compose("ps", "--status", "running", "--services")
    assert result.returncode == 0, "docker compose ps failed; is Docker running?"
    assert "db" in result.stdout.split(), "the db service is not running"


@pytest.mark.parametrize("domain", DOMAINS)
def test_db01_role_reads_back_from_own_database(domain):
    marker = f"probe-{uuid.uuid4()}"
    result = domain_psql(
        role(domain),
        database(domain),
        password(domain),
        "CREATE TEMP TABLE isolation_probe (value text)",
        f"INSERT INTO isolation_probe VALUES ('{marker}')",
        "SELECT value FROM isolation_probe",
        "SELECT has_schema_privilege('public', 'CREATE')",
    )
    assert rows(result) == [marker, "t"]


@pytest.mark.parametrize(("domain", "target"), CROSS_PAIRS)
def test_db02_cross_domain_connection_refused_by_hba(domain, target):
    result = domain_psql(role(domain), database(target), password(domain), "SELECT 1")
    assert result.returncode != 0
    assert "no pg_hba.conf entry" in result.stderr


@pytest.mark.parametrize("domain", DOMAINS)
def test_db02_loopback_has_no_trust_rule(domain):
    result = domain_psql(
        role(domain),
        database(domain),
        f"wrong-{uuid.uuid4()}",
        "SELECT 1",
        host="127.0.0.1",
    )
    assert result.returncode != 0
    assert "password authentication failed" in result.stderr


@pytest.mark.parametrize(("domain", "target"), CROSS_PAIRS)
def test_db02_loopback_cross_domain_refused_by_hba(domain, target):
    result = domain_psql(
        role(domain), database(target), password(domain), "SELECT 1", host="127.0.0.1"
    )
    assert result.returncode != 0
    assert "no pg_hba.conf entry" in result.stderr


@pytest.mark.parametrize("domain", DOMAINS)
def test_db03_connect_grant_only_on_own_database(domain):
    result = domain_psql(
        role(domain),
        database(domain),
        password(domain),
        "SELECT datname FROM pg_database "
        "WHERE has_database_privilege(datname, 'CONNECT') ORDER BY datname",
    )
    assert rows(result) == [database(domain)]


@pytest.mark.parametrize("domain", DOMAINS)
def test_db03_temporary_grant_only_on_own_database(domain):
    result = domain_psql(
        role(domain),
        database(domain),
        password(domain),
        "SELECT datname FROM pg_database "
        "WHERE has_database_privilege(datname, 'TEMPORARY') ORDER BY datname",
    )
    assert rows(result) == [database(domain)]


@pytest.mark.parametrize("domain", DOMAINS)
@pytest.mark.parametrize("target", ["postgres", "template1"])
def test_db04_system_databases_refused(domain, target):
    result = domain_psql(role(domain), target, password(domain), "SELECT 1")
    assert result.returncode != 0
    assert "no pg_hba.conf entry" in result.stderr


@pytest.mark.parametrize("target", ["postgres", *(database(d) for d in DOMAINS)])
def test_db05_superuser_refused_over_tcp(target):
    result = domain_psql("postgres", target, SECRETS["POSTGRES_PASSWORD"], "SELECT 1")
    assert result.returncode != 0
    assert "no pg_hba.conf entry" in result.stderr


@pytest.mark.parametrize("domain", DOMAINS)
def test_db05_wrong_password_refused(domain):
    result = domain_psql(
        role(domain), database(domain), f"wrong-{uuid.uuid4()}", "SELECT 1"
    )
    assert result.returncode != 0
    assert "password authentication failed" in result.stderr


def test_db06_domain_roles_are_restricted():
    result = superuser_psql(
        "postgres",
        "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, "
        "rolbypassrls, rolconnlimit FROM pg_roles "
        "WHERE rolname LIKE '%\\_app' ORDER BY rolname",
    )
    found = [line.split("|") for line in rows(result)]
    assert sorted(name for name, *_ in found) == sorted(role(d) for d in DOMAINS)
    for name, *attributes in found:
        assert attributes == ["f", "f", "f", "f", "f", "20"], name


def test_db06_each_database_is_owned_by_its_role():
    result = superuser_psql(
        "postgres",
        "SELECT d.datname, r.rolname FROM pg_database d "
        "JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname LIKE 'svagrant\\_%'",
    )
    owners = dict(line.split("|") for line in rows(result))
    assert owners == {database(d): role(d) for d in DOMAINS}


def test_db07_mounted_hba_file_is_in_use():
    assert rows(superuser_psql("postgres", "SHOW hba_file")) == [HBA_PATH]


def test_db07_hba_rules_match_exact_trust_domain_rules():
    result = superuser_psql(
        "postgres",
        "SELECT type, array_to_string(database, ','), "
        "array_to_string(user_name, ','), coalesce(address, ''), "
        "auth_method, coalesce(error, '') "
        "FROM pg_hba_file_rules ORDER BY rule_number",
    )
    rules = [line.split("|") for line in rows(result)]
    assert rules == [
        ["local", "all", "postgres", "", "peer", ""],
        *(["host", database(d), role(d), "all", "scram-sha-256", ""] for d in DOMAINS),
    ]


def test_db08_domain_roles_hold_no_predefined_roles():
    result = superuser_psql(
        "postgres",
        "SELECT member.rolname, granted.rolname FROM pg_auth_members m "
        "JOIN pg_roles member ON member.oid = m.member "
        "JOIN pg_roles granted ON granted.oid = m.roleid "
        "WHERE member.rolname LIKE '%\\_app'",
    )
    assert rows(result) == []


@pytest.mark.parametrize("domain", DOMAINS)
def test_db08_no_cross_database_extensions(domain):
    result = superuser_psql(
        database(domain),
        "SELECT extname FROM pg_extension WHERE extname IN ('dblink', 'postgres_fdw')",
    )
    assert rows(result) == []
