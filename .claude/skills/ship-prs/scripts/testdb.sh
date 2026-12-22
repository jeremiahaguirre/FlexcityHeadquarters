#!/usr/bin/env bash
# Runs API integration test files against a fresh local database, and prints only failures and totals.
#   testdb.sh <checkout> <test file or filter>...      e.g. testdb.sh . sso.test.ts ssoLinks.test.ts
# The database is built from the checkout's migrations and db/*.sql into a template (rebuilt when they
# change), then copied, so each run starts clean. It never uses `prisma migrate reset`: the copy of the
# test config it runs with leaves out globalSetup, which does.
set -euo pipefail
api="$(cd "$1" && pwd)/apps/api"; shift
export PGPASSWORD=postgres JWT_SECRET=dev-only-secret-dev-only-secret-0000 LOCAL_KEK_BASE64=
admin="postgresql://postgres:postgres@localhost:5432"
if ! pg_isready -q -h localhost; then   # two runs may both start it: whichever is second fails, and waits too
  started=$(service postgresql start 2>&1) || true
  for _ in $(seq 1 60); do pg_isready -q -h localhost && break; sleep 0.5; done
  pg_isready -q -h localhost || { echo "FAILED: PostgreSQL didn't start in 30 s. $started"; exit 1; }
fi
psql -qAt "$admin/postgres" -c 'select 1' >/dev/null 2>&1 || su postgres -c "psql -qc \"alter user postgres password 'postgres'\""
sum=$(cd "$api" && cat prisma/schema.prisma db/*.sql $(find prisma/migrations -name '*.sql' | sort) | sha256sum | cut -c1-12)
tpl="fh_tpl_$sum"; build="${tpl}_b$$"; db="fh_run_$$"
files=("$@"); cfg="$api/vitest.testdb.$$.config.ts"; out=$(mktemp -d)
drop() { psql -q "$admin/postgres" -c "drop database if exists $1 with (force)" >/dev/null 2>&1 || true; }
clean() { rm -f "$cfg"; drop "$build"; for n in $(seq 1 ${#files[@]}); do drop "${db}_$n"; done; }
trap clean EXIT
quiet() { "$@" >"$out/setup.log" 2>&1 || { echo "FAILED: $*"; tail -20 "$out/setup.log"; exit 1; }; }
has_tpl() { [ "$(psql -qAt "$admin/postgres" -c "select 1 from pg_database where datname='$tpl'")" = 1 ]; }
cd "$api"
[ -d src/generated/prisma ] && [ ! prisma/schema.prisma -nt src/generated/prisma ] || quiet npx prisma generate
if ! has_tpl; then   # built under this run's own name, so an interrupted or parallel run is never in the way
  quiet psql -q "$admin/postgres" -c "create database $build"
  quiet env DATABASE_URL="$admin/$build" npx prisma migrate deploy
  for f in roles rls union_hub; do quiet env PGOPTIONS='-c client_min_messages=error' psql -q -v ON_ERROR_STOP=1 "$admin/$build" -f "db/$f.sql"; done
  # If another run finished the same template first, use that one.
  psql -q "$admin/postgres" -c "alter database $build rename to $tpl" >"$out/setup.log" 2>&1 || has_tpl || { tail -20 "$out/setup.log"; exit 1; }
fi
grep -v globalSetup vitest.integration.config.ts > "$cfg"
max=$(( $(nproc) / 2 )); [ "$max" -ge 1 ] || max=1
one() { # one <n> <file>: its own database copy, so files can run side by side
  export DATABASE_URL="$admin/${db}_$1" APP_DATABASE_URL="postgresql://flexcity_app:change-me@localhost:5432/${db}_$1"
  npx vitest run --config "$cfg" "$2" > "$out/$1.log" 2>&1; echo $? > "$out/$1.rc"
}
n=0
for f in "${files[@]}"; do   # copies are made one at a time: a template can only be copied by one session
  n=$((n + 1)); psql -q "$admin/postgres" -c "create database ${db}_$n template $tpl" >/dev/null
done
n=0
for f in "${files[@]}"; do
  n=$((n + 1)); while [ "$(jobs -rp | wc -l)" -ge "$max" ]; do wait -n || true; done
  one "$n" "$f" &
done
wait || true
bad=0; n=0
for f in "${files[@]}"; do
  n=$((n + 1)); rc=$(cat "$out/$n.rc" 2>/dev/null || echo 1)
  echo "$([ "$rc" = 0 ] && echo ok || echo FAILED)  $f $(grep -E '^ *Tests ' "$out/$n.log" | sed 's/ \+/ /g')"
  [ "$rc" = 0 ] || { bad=1; grep -E '^ *×|Error:|❯ .*test\.ts:' "$out/$n.log" | sort -u | head -20; echo "  full output: $out/$n.log"; }
done
exit $bad
