#!/usr/bin/env bash
# Rebuild ONLY the shared target DBs and the 16 unprefixed golden templates.
# Usage: rebuild-shared-dbs.sh <checkout-or-worktree> <outdir>
# DESTROYS all data in mwf_target_dev, _test, _e2e and _shadow.
# Never drops prefixed agent databases (mwf_tfx_<prefix>_*, ts7_*, mwf_trun_*).
set -u
A=$(cd "$1" && pwd); mkdir -p "$2"; O=$(cd "$2" && pwd)
PSQL="podman exec -i mwf-postgres psql -X -q -At -v ON_ERROR_STOP=1 -U mwf_user -d postgres"
STAGES=$(ls $A/backend/src/testing/golden/__fixtures__/target/*.json | xargs -n1 basename | sed 's/\.json$//' | grep -v manifest)
NAMES="'mwf_target_dev','mwf_target_test','mwf_target_e2e','mwf_target_shadow'"
for st in $STAGES; do NAMES="$NAMES,'mwf_tfx_$(echo $st | tr A-Z a-z)'"; done
for d in $($PSQL -c "select datname from pg_database where datname in ($NAMES)" </dev/null); do
  $PSQL -c "DROP DATABASE \"$d\" WITH (FORCE)" </dev/null && echo "dropped $d"
done
cd $A && bash backend/scripts/target-shape/run-baseline.sh --dev --out $O/dev > $O/dev.log 2>&1; echo "dev rc=$?"
cd $A/backend
for st in $STAGES; do
  GOLDEN_DATABASE_URL=postgresql://mwf_user:mwf_password@localhost:5432/postgres npx tsx src/testing/golden/cli.ts build $st > $O/tfx-$st.log 2>&1; echo "tfx $st rc=$?"
done
$PSQL -c "select datname, pg_get_userbyid(datdba) from pg_database where datname like 'mwf_t%' order by 1" </dev/null
git -C $A status --short
