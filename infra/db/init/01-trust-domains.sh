#!/bin/sh
# Creates one database and one restricted login role per trust domain (ADR-012).
# Runs once, on an empty data volume, as the postgres OS user over the socket.
set -eu

require_password() {
  if [ "${#2}" -lt 16 ]; then
    echo "$1 must be at least 16 characters" >&2
    exit 1
  fi
}

require_password POSTGRES_PASSWORD "${POSTGRES_PASSWORD:?}"
require_password DB_PASSWORD_GATEWAY "${DB_PASSWORD_GATEWAY:?}"
require_password DB_PASSWORD_ISSUER "${DB_PASSWORD_ISSUER:?}"
require_password DB_PASSWORD_WALLET_AUTH "${DB_PASSWORD_WALLET_AUTH:?}"
require_password DB_PASSWORD_HOSPITAL "${DB_PASSWORD_HOSPITAL:?}"
require_password DB_PASSWORD_ATTENDANT "${DB_PASSWORD_ATTENDANT:?}"

# Passwords reach psql through \getenv, never through process arguments, and
# statement logging is off so a failed CREATE ROLE cannot log one.
psql -v ON_ERROR_STOP=1 --no-psqlrc --username postgres --dbname postgres <<'SQL'
SET log_statement = 'none';
SET log_min_error_statement = panic;

\getenv pw_gateway DB_PASSWORD_GATEWAY
\getenv pw_issuer DB_PASSWORD_ISSUER
\getenv pw_wallet_auth DB_PASSWORD_WALLET_AUTH
\getenv pw_hospital DB_PASSWORD_HOSPITAL
\getenv pw_attendant DB_PASSWORD_ATTENDANT

CREATE ROLE gateway_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD :'pw_gateway';
CREATE ROLE issuer_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD :'pw_issuer';
CREATE ROLE wallet_auth_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD :'pw_wallet_auth';
CREATE ROLE hospital_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD :'pw_hospital';
CREATE ROLE attendant_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD :'pw_attendant';

\unset pw_gateway
\unset pw_issuer
\unset pw_wallet_auth
\unset pw_hospital
\unset pw_attendant

CREATE DATABASE svagrant_gateway OWNER gateway_app;
CREATE DATABASE svagrant_issuer OWNER issuer_app;
CREATE DATABASE svagrant_wallet_auth OWNER wallet_auth_app;
CREATE DATABASE svagrant_hospital OWNER hospital_app;
CREATE DATABASE svagrant_attendant OWNER attendant_app;

REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template0 FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE svagrant_gateway FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE svagrant_issuer FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE svagrant_wallet_auth FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE svagrant_hospital FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE svagrant_attendant FROM PUBLIC;

GRANT CONNECT, TEMPORARY ON DATABASE svagrant_gateway TO gateway_app;
GRANT CONNECT, TEMPORARY ON DATABASE svagrant_issuer TO issuer_app;
GRANT CONNECT, TEMPORARY ON DATABASE svagrant_wallet_auth TO wallet_auth_app;
GRANT CONNECT, TEMPORARY ON DATABASE svagrant_hospital TO hospital_app;
GRANT CONNECT, TEMPORARY ON DATABASE svagrant_attendant TO attendant_app;
SQL
