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
pg_isready -q -h localhost || { service postgresql start >/dev/null; sleep 3; }
psql -qAt "$admin/postgres" -c 'select 1' >/dev/null 2>&1 || su postgres -c "psql -qc \"alter user postgres password 'postgres'\""
sum=$(cd "$api" && cat prisma/schema.prisma db/*.sql $(find prisma/migrations -name '*.sql' | sort) | sha256sum | cut -c1-12)
tpl="fh_tpl_$sum"; db="fh_run_$$"
cd "$api"
[ -d src/generated/prisma ] && [ ! prisma/schema.prisma -nt src/generated/prisma ] || npx prisma generate >/dev/null 2>&1
if [ "$(psql -qAt "$admin/postgres" -c "select 1 from pg_database where datname='$tpl'")" != 1 ]; then
  psql -q "$admin/postgres" -c "create database ${tpl}_b" >/dev/null
  DATABASE_URL="$admin/${tpl}_b" npx prisma migrate deploy >/tmp/testdb.log 2>&1 || { tail -20 /tmp/testdb.log; exit 1; }
  for f in roles rls union_hub; do PGOPTIONS='-c client_min_messages=error' psql -q -v ON_ERROR_STOP=1 "$admin/${tpl}_b" -f "db/$f.sql" >/dev/null; done
  psql -q "$admin/postgres" -c "alter database ${tpl}_b rename to $tpl" >/dev/null
fi
cfg="$api/vitest.testdb.$$.config.ts"; out=$(mktemp -d)
grep -v globalSetup vitest.integration.config.ts > "$cfg"
clean() { rm -f "$cfg"; for n in $(seq 1 $#); do psql -q "$admin/postgres" -c "drop database if exists ${db}_$n with (force)" >/dev/null 2>&1; done; }
trap 'clean "${files[@]}"' EXIT
files=("$@"); max=$(( $(nproc) / 2 )); [ "$max" -ge 1 ] || max=1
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
