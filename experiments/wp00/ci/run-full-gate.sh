#!/bin/bash
set -Eeuo pipefail
trap 'rc=$?; printf "%s\n" "WP01_GATE_FAILURE rc=$rc line=$LINENO command=$BASH_COMMAND" >&2; exit "$rc"' ERR

fail() { printf '%s\n' "wp01 full gate: $*" >&2; exit 1; }
assert_tap_counts() {
  expected=$1
  log=$2
  grep -qx "# tests $expected" "$log" || fail "expected $expected tests in $log"
  grep -qx "# pass $expected" "$log" || fail "expected $expected passing tests in $log"
  grep -qx "# fail 0" "$log" || fail "expected zero failing tests in $log"
}
repo=/repo
source=/source
tarballs=/tarballs
packages=/packages/node_modules
plugin_install=/plugin-installed
plugin_manifest=/plugin-artifact/package-manifest.json
artifact_filename=$(node -p 'require(process.argv[1]).filename' "$plugin_manifest")
plugin_artifact=/plugin-artifact/$artifact_filename
scratch=/scratch

for mount in "$repo" "$source" "$tarballs" "$packages" "$plugin_install" /plugin-artifact; do
  options=$(findmnt -T "$mount" -n -o OPTIONS) || fail "cannot inspect mount: $mount"
  case ",$options," in *,ro,*) ;; *) fail "mount is not read-only: $mount ($options)" ;; esac
  if touch "$mount/.wp01-write-probe" 2>/dev/null; then fail "write unexpectedly succeeded: $mount"; fi
done
touch "$scratch/write-probe"
rm "$scratch/write-probe"
for forbidden in /tmp /var/lib/postgresql/data; do
  if touch "$forbidden/.wp01-write-probe" 2>/dev/null; then fail "write unexpectedly succeeded outside scratch: $forbidden"; fi
done
[ "$(find /sys/class/net -mindepth 1 -maxdepth 1 -printf '%f\n' | sort)" = lo ] || fail "container has a non-loopback network interface"
# The actual pinned host gateway has a broad concurrent ESM/tsx dependency import.
# 1024 fails with EMFILE during that import; retain a finite, explicit 4096 limit.
[ "$(ulimit -Sn)" -eq 4096 ] && [ "$(ulimit -Hn)" -eq 4096 ] || fail "expected 4096 soft/hard open-file limits"
[ "$(ulimit -u)" -le 128 ] || fail "process limit is not enforced"

node "$repo/experiments/wp00/verify-linux-contract.mjs"
node "$repo/experiments/wp00/verify-source.mjs" "$source"

export WP01_GATE_SOURCE=$source
export WP01_GATE_TARBALLS=$tarballs
export WP01_GATE_PACKAGES=$packages
export WP01_GATE_SCRATCH=$scratch/negative
mkdir -p "$WP01_GATE_SCRATCH"
node --test --test-reporter=tap "$repo/experiments/wp00/gate-self-test.mjs" | tee "$scratch/negative.tap"
node "$repo/experiments/wp00/gate-self-test.mjs" --list-cases > "$scratch/negative-cases.json"
node "$repo/experiments/wp00/verify-negative-matrix.mjs" "$scratch/negative-cases.json" "$scratch/negative.tap"
export WP01_GATE_SCRATCH=$scratch/positive
export WP01_GATE_ENFORCED_READ_ONLY=1
mkdir -p "$WP01_GATE_SCRATCH"
node "$repo/experiments/wp00/gate-run.mjs"

pgdata=$scratch/pgdata
pgsocket=$scratch/pgsocket
mkdir -p "$pgsocket"
initdb -D "$pgdata" --auth=trust --username=postgres >/dev/null
pg_ctl -D "$pgdata" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories=$pgsocket" -w start >/dev/null
trap 'pg_ctl -D "$pgdata" -m fast -w stop >/dev/null 2>&1 || true' EXIT HUP INT TERM

export PAPERCLIP_SOURCE=$source
export WP00_SDK_PACKAGE_ROOT=$packages/@paperclipai/plugin-sdk
export WP00_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres
runner=$(node -p "require('$repo/experiments/wp00/expected-host-fingerprint.json').runner.relativeCliPath")
node "$source/$runner" --test --test-reporter=tap --test-timeout=120000 "$repo/experiments/wp00/operation-contract.test.ts" | tee "$scratch/postgresql.tap"
assert_tap_counts 20 "$scratch/postgresql.tap"
node "$source/$runner" --test --test-reporter=tap --test-timeout=120000 "$repo/tests/sql-connection-store.postgres.integration.ts" | tee "$scratch/wp02-postgresql.tap"
assert_tap_counts 6 "$scratch/wp02-postgresql.tap"
node "$source/$runner" --test --test-reporter=tap --test-timeout=120000 "$repo/tests/governance.postgres.integration.ts" | tee "$scratch/wp03-postgresql.tap"
assert_tap_counts 12 "$scratch/wp03-postgresql.tap"
node "$source/$runner" --test --test-reporter=tap --test-timeout=120000 "$repo/tests/telemetry.postgres.integration.ts" | tee "$scratch/wp04-postgresql.tap"
assert_tap_counts 6 "$scratch/wp04-postgresql.tap"
export WP01_PACKAGE_PATH=$plugin_artifact
export WP01_PACKAGE_MANIFEST=$plugin_manifest
export WP11_PG_DUMP=/usr/lib/postgresql/17/bin/pg_dump
export WP11_PG_RESTORE=/usr/lib/postgresql/17/bin/pg_restore
export WP11_BACKUP_PATH=$scratch/wp11-schema.backup
node "$source/$runner" --test --test-reporter=tap --test-timeout=120000 "$repo/tests/recovery.postgres.integration.ts" | tee "$scratch/wp11-postgresql.tap"
assert_tap_counts 5 "$scratch/wp11-postgresql.tap"
node "$source/node_modules/typescript/bin/tsc" --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext \
  --types node --typeRoots "$source/packages/plugins/sdk/node_modules/@types" --skipLibCheck \
  "$repo/experiments/wp00/operation-contract.ts" "$repo/experiments/wp00/operation-contract.test.ts"
(cd "$source" && pnpm exec vitest run --root packages/plugins/sdk --config vitest.config.ts \
  --configLoader runner tests/testing-actions.test.ts tests/worker-rpc-host.test.ts \
  --testTimeout=30000 --maxWorkers=1 --reporter=json --outputFile="$scratch/sdk-vitest.json")
node -e 'const r=require(process.argv[1]); if(r.numTotalTests!==28||r.numPassedTests!==28||r.numFailedTests!==0) throw new Error(`SDK counts mismatch: ${JSON.stringify({total:r.numTotalTests,passed:r.numPassedTests,failed:r.numFailedTests})}`)' "$scratch/sdk-vitest.json"
node "$repo/experiments/wp00/gateway-probe.mjs"
node --test --test-reporter=tap "$repo/experiments/wp00/install-log-policy.test.mjs" | tee "$scratch/install-policy.tap"
assert_tap_counts 18 "$scratch/install-policy.tap"

export PAPERCLIP_PACKAGE_ROOT=$plugin_install/node_modules/paperclip-plugin-m365
export PAPERCLIP_PACKAGE_ARCHIVE=$plugin_artifact
export PAPERCLIP_PACKAGE_MANIFEST=$plugin_manifest
export PAPERCLIP_SOURCE_REVISION=${WP01_SOURCE_REVISION:?WP01_SOURCE_REVISION is required}
export PAPERCLIP_REGISTRY_ROOT=/packages
export PAPERCLIP_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/paperclip_m365_wp01
createdb -h 127.0.0.1 -U postgres paperclip_m365_wp01
tsx_loader=$(dirname "$source/$runner")/loader.mjs
node --import "$tsx_loader" --import "$repo/scripts/register-registry-sdk-pin.mjs" \
  "$repo/tests/host-lifecycle.integration.mjs" | tee "$scratch/plugin-lifecycle.log"
grep -q '"check":"isolated-host-lifecycle"' "$scratch/plugin-lifecycle.log" || fail "plugin lifecycle evidence is missing"
dropdb -h 127.0.0.1 -U postgres paperclip_m365_wp01

export PAPERCLIP_AGENT_GATEWAY_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/paperclip_m365_agent_gateway
createdb -h 127.0.0.1 -U postgres paperclip_m365_agent_gateway
node --import "$tsx_loader" --import "$repo/scripts/register-registry-sdk-pin.mjs" \
  "$repo/tests/host-agent-gateway.integration.mjs" | tee "$scratch/agent-gateway.log"
grep -q '"check":"isolated-authenticated-agent-gateway"' "$scratch/agent-gateway.log" || fail "authenticated agent gateway evidence is missing"
dropdb -h 127.0.0.1 -U postgres paperclip_m365_agent_gateway

pg_ctl -D "$pgdata" -m fast -w stop >/dev/null
trap - EXIT HUP INT TERM
printf '%s\n' '{"probe":"wp01-full-isolated-matrix","status":"pass","postgresAssertions":"20/20","wp02PostgresAssertions":"6/6","wp03PostgresAssertions":"12/12","wp04PostgresAssertions":"6/6","wp11PostgresAssertions":"5/5","sdkAssertions":"28/28","pluginLifecycle":"install-ready-disable-reenable-ready-disable-soft-uninstall-restore-ready","packageDigestVerifiedAt":["install","restore"],"gateway":{"networkCalls":0,"dispatches":0},"targetExecutedReadOnly":true}'
