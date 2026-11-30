#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must point to the disposable CI PostgreSQL service}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${BACKEND_DIR}"

psql "${DATABASE_URL}" -X -v ON_ERROR_STOP=1 -f test/sql/bootstrap.sql

migrations=(
  "202610290001_business_intelligence_core.sql"
  "202610290002_businessflow_owner_membership_trigger.sql"
  "202610290003_businessflow_imports.sql"
  "202610310001_businessflow_conversations.sql"
  "202610310002_businessflow_workspace_limit.sql"
  "20261103041524_businessflow_grey_conversation.sql"
  "20261105171555_businessflow_grey_authenticated_state.sql"
  "20261105190000_businessflow_experiment_results.sql"
  "20261127230000_businessflow_grey_state_permissions.sql"
  "20261128120000_businessflow_conversation_processing_lease.sql"
  "20261130130000_businessflow_conversation_fifo_fencing.sql"
)

for migration in "${migrations[@]}"; do
  echo "::group::Apply ${migration}"
  psql "${DATABASE_URL}" -X -v ON_ERROR_STOP=1 -f "supabase/migrations/${migration}"
  echo "::endgroup::"
done

psql "${DATABASE_URL}" -X -v ON_ERROR_STOP=1 -f test/sql/businessflow-conversation-migrations.sql
