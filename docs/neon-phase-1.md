# FinGenie Phase 1 checkpoint

The development branch runs the FinGenie persistence layer on PostgreSQL 18.7. The application still needs the Phase 2 identity and private object adapters for an end-to-end upload. All live verification used synthetic records. The historical team database, managed identity tables and production services received no writes.

## Scope and provenance

The clean local checkout at 3601ff2 was 55 commits behind its configured remote-tracking main. The migration worktree uses b18c46a from origin/main on Git branch `migration/neon-phase-1`. This includes the final UI and Assistant V2. The independent remote is screwedinger/fin-genie. The worktree has its own local environment files.

| Resource | Verified target |
|---|---|
| Neon project | fingenie / delicate-shadow-87734016 |
| Development branch | dev-phase-1 / br-frosty-shadow-biyqgf4d |
| Parent | production / br-mute-mud-bixxmu9p |
| Database and revision | neondb / 0001_financial |
| Namespaces | Financial objects in fingenie, Alembic version in public, managed identity in neon_auth |

Neon CLI 9.15.3 was installed. Its initializer also installed user-level Neon integrations for Codex, Claude Code and VS Code. Its init command produced a project link and a proposed sample Hello World Function. The configuration keeps the provisioned private uploads bucket, Auth and Realtime and omits the sample. The init browser login expired. The authenticated Neon connector created the development branch and supplied access for the direct Alembic run. The read-only CLI plan exited 1 because profile DEFAULT has no stored credential. Run `neon login` before using CLI service reconciliation. No service reconciliation or production deployment was needed.

## Files and behavior

| Files | Change |
|---|---|
| backend/alembic.ini, backend/alembic/env.py, backend/alembic/script.py.mako, backend/alembic/versions/0001_financial.{py,sql} | Hand-reviewed canonical schema in one transaction. The namespace filter excludes managed Auth from Alembic inspection. Revisions are hand-authored. |
| backend/app/db/postgres.py, backend/app/main.py | SQLAlchemy async engine with psycopg 3, three connections per process, zero overflow, five-second pool wait, transaction-local identity, disposal at shutdown. Read transactions use a repeatable snapshot. |
| backend/app/db/repositories/neon.py, backend/app/db/dependencies.py | Six native repositories use bounded SQL reads, typed bound parameters and invoker functions. Reads preserve pagination and money values. |
| backend/app/db/repositories/{parsed_documents,source_uploads,workspaces}.py | Share receipt, ownership and model validation with the transitional HTTP repositories. |
| backend/app/services/source_dependencies.py | Select native journal/recovery in database mode. Return 503 before a new file upload while its object adapter is unavailable. An operation needing physical removal stays pending. |
| backend/app/core/config.py, backend/.env.example, backend/requirements{,-production}.txt | Server-side settings, backend-relative dotenv resolution, dependency intent and tested runtime pins. requirements-dev already includes production requirements. |
| backend/tests/db/test_neon_security.py, backend/verification/test_neon_persistence.py | Session rejection, outage behavior and opt-in live database verification. |
| .gitignore, neon.ts, package.json, package-lock.json | Ignore the local CLI branch pointer and retain the CLI configuration dependencies separately from Vite. |

## Database and identity

A verified UUID is stored in the application-owned principals table on the first owner-scoped write. The foreign keys preserve ownership through the temporary provider transition. Principals carry no passwords or session material. No FK crosses into managed Auth. The Phase 2 verified identity must match the intended application principal before access is granted. For this single-user deployment, capture the verified Better Auth UUID during initial enrollment, configure it as the backend allowlist, reject other verified subjects before repository construction and close public registration.

The database role fingenie_runtime has no login. Its member fingenie_app has a separate password, no schema creation in fingenie, no superuser privileges, no role/database creation and no RLS bypass. Runtime SQL sets the verified UUID locally inside each transaction. RLS enforces ownership through parent relationships and protects child reads during pagination. Browser inputs and connection pool reuse cannot select the owner. Physical credentials belong exclusively on the backend. Use the direct administrative URL only for migrations. The underlying model assumes trusted backend code, since a holder of its database password can set transaction-local context.

Applications use native NUMERIC columns and exact decimal JSON decoding. Objects have canonical owner/workspace/document/source paths. The owned source_objects ledger records confirmed object keys. The document reservation, durable attempt journal, deletion manifest, advisory locks, generation and revision checks remain in place. Phase 2 must reconcile uncertain writes against private object storage and acknowledge confirmed removal before clearing a ledger row. The live test inserted and removed synthetic ledger metadata to exercise those boundaries; it made no bucket request.

## Run and recover

From the migration worktree, install Python 3.11 dependencies and run the canonical migration against the selected **development** database. The ignored files prepared for this worktree keep the direct owner URL and pooled runtime URL separate.

```sh
cd backend
python3.11 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
( set -a; . ./.env.neon-admin; set +a; alembic upgrade head && alembic current )
```

On a new target, provision the login once through an administrative psql session after applying the revision. Use the interactive password prompt and a secret store. The migration creates the group role itself.

```sql
CREATE ROLE fingenie_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE fingenie_runtime;
\password fingenie_app
```

For local database-mode startup, supply the temporary Auth settings in backend/.env and run the following from backend. Tests exercising the actual database require an explicit disposable development URL. The default backend suite uses local synthetic dependencies.

```sh
python -m uvicorn app.main:app --env-file .env.neon-development
# In another shell, from backend with the venv active:
( set -a; . ./.env.neon-development; set +a; FINGENIE_TEST_DATABASE_URL="$DATABASE_URL" python -m pytest -q verification/test_neon_persistence.py )
```

Server-only variable names are DATABASE_URL, DATABASE_URL_UNPOOLED, FINGENIE_SUPABASE_URL and FINGENIE_SUPABASE_PUBLISHABLE_KEY. Existing optional Gemini/Groq settings remain available. With DATABASE_URL absent the pre-migration configuration selects the historical repository path. Keep development configuration explicit. Connection selection follows the [official Neon pooling guidance](https://neon.com/docs/connect/connection-pooling). The backend resolves its own .env from the backend directory. Browser builds must never receive either database URL.

The initial downgrade deliberately stops before dropping financial data. For an interrupted migration PostgreSQL rolls back the transaction. Check `alembic current` before retry. For a committed revision, recover on a separate branch at the pre-migration point, verify the catalog and switch the development connection settings. Coordinate object reconciliation separately if future versions have written real objects. Preserve the newer branch while investigating. The eight historical SQL files are documentation and local legacy-test inputs.

## Supabase dependency inventory

| Existing dependency | Replacement or disposition |
|---|---|
| Frontend Supabase SDK, client singleton, AuthContext, auth adapter, callback coordinator, protected routes, login, OAuth, password recovery, bearer acquisition and refresh | Phase 2 Managed Better Auth, with SDK adapter evaluation. API transport continues to send a bearer token to FastAPI. |
| Backend core configuration, security, /auth/v1/user, public auth routes and authenticated dependencies | Temporary Supabase verification. Phase 2 verifies Neon sessions before deriving the UUID. |
| Workspace reads, embedded document name, content-range counts and PostgREST error handling | Native paginated queries, parent ownership, repeatable snapshots and typed domain errors. |
| Parsed saves and source reservations | Parameterized calls to atomic PostgreSQL functions. |
| Settings/preferences, deletion jobs, manifest confirmation, durable attempt and recovery repositories | Native SQL and owner-scoped invoker functions. Physical deletion stays pending until storage confirms it. |
| Upload orchestration, source models, source storage, /storage/v1/object and legacy financial-documents bucket | Phase 2 private uploads adapter. Provider-independent ledger, journal and immutable paths in Phase 1. |
| auth.uid(), auth.users, JWT-derived PostgREST context, anon/authenticated/service_role grants, storage.objects/buckets and object policies | Transaction-local verified owner, principals FK, separate group/login, retained adapted RLS, source_objects ledger. Bucket visibility stays under the storage service. |
| Routes, dashboards, projections, deterministic summary and Assistant V2 | Consume existing repository contracts. Implementations and API-facing IDs preserved. |
| Environment examples, Render blueprint and startup validation, dev setup and deployment runbooks | Backend database example updated. Auth/storage or production-specific configuration belongs to later phases. |
| CI SQL verifier, PGlite bridge, SQL catalog audit, HTTP mocks, ownership, parser, Auth and callback fixtures | Historical local tests remain available. New synthetic verification directly exercises PostgreSQL with the runtime login. |

## SQL functions

All 29 final historical functions are represented in the new schema. Obsolete intermediate versions from the eight migrations are absent. Owner lookup and object metadata were adapted wherever used. All application functions run with invoker rights.

- Reservations and locks — lock_financial_data, lock_source_upload, get_upload_generation, reserve_source_upload_at_generation, reserve_source_upload and can_insert_source_object.
- Atomic save and recovery — finalize_bank_statement, finalize_balance_sheet, begin_upload_recovery, begin_balance_sheet_recovery and release_failed_upload.
- Preferences and deletion — patch_user_preferences, begin_financial_data_deletion, initialize_financial_data_deletion, get_financial_data_deletion_sources, confirm_financial_data_sources_removed, finish_financial_data_deletion and guard_deletion_evidence.
- Journal and deletion coordination — upload_attempt_summary, upload_attempt_context, reconcile_journal_attempt, guard_upload_attempt, create_upload_attempt, begin_journal_recovery, list_upload_attempts, settle_upload_attempt, cancel_journal_on_data_deletion, purge_journal_on_data_deletion and guard_journal_deletion_replay.
- The added owner_id function resolves verified transaction context.

## Verification

A second `alembic upgrade head` from the delivered worktree succeeded and `alembic current` returned `0001_financial (head)`. The catalog returned PostgreSQL 18.7, revision 0001_financial, 11 application tables, 20 indexes, 30 functions, 35 policies and 115 catalog constraints including PostgreSQL 18 not-null constraints. All 11 tables had RLS enabled. The catalog showed nine application triggers. The runtime role lacked CREATE on fingenie, SELECT on managed users and sessions, and UPDATE on the Alembic revision.

| Run | Observed result |
|---|---|
| Backend baseline on b18c46a, before the local PGlite harness was installed | 1,961 passed, 241 skipped, one Starlette TestClient deprecation warning |
| Final backend pytest with the synthetic historical harness | 2,205 passed, one warning |
| Explicit historical balance parser and owned analysis acceptance | 6 passed, one warning |
| New security/outage tests and opt-in live Neon bank and balance-sheet cases | 5 passed, one warning. The three security/outage tests also run in the default backend suite. |
| Unchanged frontend unit and component suites | 216 unit tests and 159 component tests passed |
| Historical migrations and SQL security audit in PGlite | Eight SQL suites and catalog audit passed |
| Ruff | All checks passed; 215 Python files already formatted |

The lifecycle used two synthetic principals and a restricted pooled login. It tested duplicate reservations, missing and foreign ownership, source ledger visibility and deletion denial, a failed save after the first valid row, exact numeric and JSON-backed document reads, pagination, journal completion and stale-revision rejection, deletion manifests and upload generation advancement. A separate test used a closed local port to verify safe database failure handling. The balance-sheet case verified a zero-transaction snapshot, an owner-only mounted API read, 401 for missing/expired sessions, 404 for a foreign workspace, and preference retention after financial deletion. The identity provider was mocked. Neither a real Neon Auth session nor physical object access was tested. The earlier failing lifecycle run left synthetic fixtures on the isolated branch. Production rollout, ICICI parsing and actual object reconciliation belong to later phases.

## Catalog details

The following definitions were read back from dev-phase-1. A question mark marks a nullable column.

#### `data_deletion_jobs`

`user_id uuid`, `id uuid`, `status text`, `created_at timestamp with time zone`, `completed_at timestamp with time zone?`.

- `data_deletion_jobs_check` — `CHECK (((status = 'completed'::text) = (completed_at IS NOT NULL)))`
- `data_deletion_jobs_pkey` — `PRIMARY KEY (user_id, id)`
- `data_deletion_jobs_status_check` — `CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text])))`
- `data_deletion_jobs_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- Index `data_deletion_jobs_pkey` — `btree (user_id, id)`
- Index `one_pending_data_deletion` — `btree (user_id) WHERE (status = 'pending'::text)`

#### `data_deletion_sources`

`user_id uuid`, `job_id uuid`, `path text`, `removed boolean`.

- `data_deletion_sources_check` — `CHECK ((split_part(path, '/'::text, 1) = (user_id)::text))`
- `data_deletion_sources_pkey` — `PRIMARY KEY (user_id, job_id, path)`
- `data_deletion_sources_user_id_job_id_fkey` — `FOREIGN KEY (user_id, job_id) REFERENCES fingenie.data_deletion_jobs(user_id, id)`
- Index `data_deletion_sources_pkey` — `btree (user_id, job_id, path)`

#### `documents`

`id uuid`, `workspace_id uuid`, `file_path text`, `original_filename text`, `currency text?`, `period_start date?`, `period_end date?`, `status text`, `parsed_json jsonb?`, `created_at timestamp with time zone`.

- `canonical_document_path` — `CHECK (((array_length(string_to_array(file_path, '/'::text), 1) = 4) AND (split_part(file_path, '/'::text, 2) = (workspace_id)::text) AND (split_part(file_path, '/'::text, 3) = (id)::text) AND (split_part(file_path, '/'::text, 4) = ANY (ARRAY['source.csv'::text, 'source.xlsx'::text]))))`
- `documents_currency_check` — `CHECK ((currency ~ '^[A-Z]{3}$'::text))`
- `documents_file_path_key` — `UNIQUE (file_path)`
- `documents_original_filename_check` — `CHECK ((length(btrim(original_filename)) > 0))`
- `documents_pkey` — `PRIMARY KEY (id)`
- `documents_status_check` — `CHECK ((status = ANY (ARRAY['uploaded'::text, 'parsed'::text, 'failed'::text])))`
- `documents_workspace_id_fkey` — `FOREIGN KEY (workspace_id) REFERENCES fingenie.workspaces(id)`
- `documents_workspace_id_key` — `UNIQUE (workspace_id)`
- `parsed_document_has_content` — `CHECK (((status <> 'parsed'::text) OR ((parsed_json IS NOT NULL) AND (jsonb_typeof(parsed_json) = 'object'::text))))`
- `valid_document_period` — `CHECK (((period_start IS NULL) OR (period_end IS NULL) OR (period_start <= period_end)))`
- Index `documents_file_path_key` — `btree (file_path)`
- Index `documents_pkey` — `btree (id)`
- Index `documents_workspace_id_key` — `btree (workspace_id)`

#### `financial_data_state`

`user_id uuid`, `generation bigint`.

- `financial_data_state_generation_check` — `CHECK ((generation >= 0))`
- `financial_data_state_pkey` — `PRIMARY KEY (user_id)`
- `financial_data_state_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- Index `financial_data_state_pkey` — `btree (user_id)`

#### `principals`

`id uuid`.

- `principals_pkey` — `PRIMARY KEY (id)`
- Index `principals_pkey` — `btree (id)`

#### `source_objects`

`name text`, `user_id uuid`.

- `source_objects_check` — `CHECK ((split_part(name, '/'::text, 1) = (user_id)::text))`
- `source_objects_pkey` — `PRIMARY KEY (name)`
- `source_objects_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- Index `source_objects_pkey` — `btree (name)`

#### `transactions`

`id uuid`, `document_id uuid`, `date date`, `description text`, `debit numeric`, `credit numeric`, `balance numeric`, `source_row integer`.

- `transactions_balance_check` — `CHECK (((balance > '-Infinity'::numeric) AND (balance < 'Infinity'::numeric)))`
- `transactions_credit_check` — `CHECK (((credit >= (0)::numeric) AND (credit < 'Infinity'::numeric)))`
- `transactions_debit_check` — `CHECK (((debit >= (0)::numeric) AND (debit < 'Infinity'::numeric)))`
- `transactions_document_id_fkey` — `FOREIGN KEY (document_id) REFERENCES fingenie.documents(id)`
- `transactions_pkey` — `PRIMARY KEY (id)`
- `transactions_source_row_check` — `CHECK ((source_row > 0))`
- Index `transactions_document_date_idx` — `btree (document_id, date)`
- Index `transactions_document_row_idx` — `btree (document_id, source_row, id)`
- Index `transactions_pkey` — `btree (id)`

#### `upload_attempts`

`id uuid`, `user_id uuid`, `workspace_id uuid`, `document_id uuid`, `upload_generation bigint`, `user_type text`, `document_type text`, `kind text`, `name text`, `original_filename text`, `expected_json jsonb`, `status text`, `last_error_code text?`, `receipt jsonb?`, `revision bigint`, `created_at timestamp with time zone`, `updated_at timestamp with time zone`.

- `upload_attempts_check` — `CHECK (((user_type = 'business'::text) OR (document_type = 'bank_statement'::text)))`
- `upload_attempts_check1` — `CHECK (((status = 'completed'::text) = (receipt IS NOT NULL)))`
- `upload_attempts_check2` — `CHECK (((status = 'needs_review'::text) = (NOT (last_error_code IS DISTINCT FROM 'state_conflict'::text))))`
- `upload_attempts_check3` — `CHECK (((status <> ALL (ARRAY['completed'::text, 'cleaned'::text])) OR (last_error_code IS NULL)))`
- `upload_attempts_document_type_check` — `CHECK ((document_type = ANY (ARRAY['bank_statement'::text, 'balance_sheet'::text])))`
- `upload_attempts_expected_json_check` — `CHECK ((jsonb_typeof(expected_json) = 'object'::text))`
- `upload_attempts_kind_check` — `CHECK ((kind = ANY (ARRAY['csv'::text, 'xlsx'::text])))`
- `upload_attempts_last_error_code_check` — `CHECK (((last_error_code IS NULL) OR (last_error_code = ANY (ARRAY['auth_required'::text, 'reconciliation_required'::text, 'cleanup_required'::text, 'state_conflict'::text]))))`
- `upload_attempts_name_check` — `CHECK (((length(name) >= 1) AND (length(name) <= 255)))`
- `upload_attempts_original_filename_check` — `CHECK (((length(original_filename) >= 1) AND (length(original_filename) <= 255)))`
- `upload_attempts_pkey` — `PRIMARY KEY (id)`
- `upload_attempts_revision_check` — `CHECK ((revision >= 0))`
- `upload_attempts_status_check` — `CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'cleaned'::text, 'needs_review'::text])))`
- `upload_attempts_upload_generation_check` — `CHECK ((upload_generation >= 0))`
- `upload_attempts_user_id_document_id_key` — `UNIQUE (user_id, document_id)`
- `upload_attempts_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- `upload_attempts_user_id_workspace_id_key` — `UNIQUE (user_id, workspace_id)`
- `upload_attempts_user_type_check` — `CHECK ((user_type = ANY (ARRAY['personal'::text, 'business'::text])))`
- Index `upload_attempts_owner_page` — `btree (user_id, created_at DESC, id DESC)`
- Index `upload_attempts_pkey` — `btree (id)`
- Index `upload_attempts_user_id_document_id_key` — `btree (user_id, document_id)`
- Index `upload_attempts_user_id_workspace_id_key` — `btree (user_id, workspace_id)`

#### `upload_cancellations`

`user_id uuid`, `workspace_id uuid`, `document_id uuid`, `created_at timestamp with time zone`.

- `upload_cancellations_pkey` — `PRIMARY KEY (user_id, workspace_id)`
- `upload_cancellations_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- Index `upload_cancellations_pkey` — `btree (user_id, workspace_id)`

#### `user_preferences`

`user_id uuid`, `default_currency text`, `theme text`.

- `user_preferences_default_currency_check` — `CHECK ((default_currency = ANY (ARRAY['INR'::text, 'USD'::text, 'EUR'::text, 'GBP'::text, 'AED'::text, 'AUD'::text, 'CAD'::text, 'JPY'::text])))`
- `user_preferences_pkey` — `PRIMARY KEY (user_id)`
- `user_preferences_theme_check` — `CHECK ((theme = ANY (ARRAY['light'::text, 'dark'::text])))`
- `user_preferences_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- Index `user_preferences_pkey` — `btree (user_id)`

#### `workspaces`

`id uuid`, `user_id uuid`, `user_type text`, `document_type text`, `name text`, `created_at timestamp with time zone`.

- `eligible_document_type` — `CHECK (((user_type = 'business'::text) OR (document_type = 'bank_statement'::text)))`
- `workspaces_document_type_check` — `CHECK ((document_type = ANY (ARRAY['bank_statement'::text, 'balance_sheet'::text])))`
- `workspaces_name_check` — `CHECK ((length(btrim(name)) > 0))`
- `workspaces_pkey` — `PRIMARY KEY (id)`
- `workspaces_user_id_fkey` — `FOREIGN KEY (user_id) REFERENCES fingenie.principals(id)`
- `workspaces_user_type_check` — `CHECK ((user_type = ANY (ARRAY['personal'::text, 'business'::text])))`
- Index `workspaces_owner_created_idx` — `btree (user_id, created_at DESC, id DESC)`
- Index `workspaces_pkey` — `btree (id)`

## File-level dependency index

Tracked files with provider, role, JWT-context or endpoint references in the baseline, including tests and documentation. The disposition table above also covers indirect consumers.

### .github

`.github/workflows/backend.yml`.

### README.md

`README.md`.

### backend/.env.example

`backend/.env.example`.

### backend/app

`backend/app/analysis/README.md`, `backend/app/analysis/bank_kpis.py`, `backend/app/analysis/duplicate_detector.py`, `backend/app/analysis/projections.py`, `backend/app/analysis/recurring_detector.py`, `backend/app/analysis/spending_category_analyzer.py`, `backend/app/analysis/unusual_detector.py`, `backend/app/core/README.md`, `backend/app/core/config.py`, `backend/app/core/security.py`, `backend/app/db/README.md`, `backend/app/db/models.py`, `backend/app/db/parsed-documents.md`, `backend/app/db/repositories/parsed_documents.py`, `backend/app/db/repositories/settings.py`, `backend/app/db/repositories/source_uploads.py`, `backend/app/db/repositories/upload_attempts.py`, `backend/app/db/repositories/upload_recovery.py`, `backend/app/db/repositories/workspaces.py`, `backend/app/parsers/HANDOFF.md`, `backend/app/services/source-uploads.md`, `backend/app/services/source_storage.py`, `backend/app/services/upload-recovery.md`, `backend/app/services/upload-validation.md`, `backend/app/services/upload.md`.

### backend/requirements.txt

`backend/requirements.txt`.

### backend/scripts

`backend/scripts/start_server.py`, `backend/scripts/verify_local_ai_v2.py`, `backend/scripts/verify_sprint2.py`.

### backend/tests

`backend/tests/api/test_ai_routes.py`, `backend/tests/api/test_ai_v2_routes.py`, `backend/tests/api/test_auth.py`, `backend/tests/api/test_config.py`, `backend/tests/api/test_rate_limits.py`, `backend/tests/api/test_real_parser_upload.py`, `backend/tests/api/test_upload_routes.py`, `backend/tests/api/test_workspace_analysis.py`, `backend/tests/api/test_workspace_dashboard.py`, `backend/tests/api/test_workspace_projections.py`, `backend/tests/api/test_workspace_routes.py`, `backend/tests/db/test_balance_document_saves.py`, `backend/tests/db/test_balance_recovery.py`, `backend/tests/db/test_parsed_document_reads.py`, `backend/tests/db/test_parsed_documents.py`, `backend/tests/db/test_settings_repository.py`, `backend/tests/db/test_source_uploads.py`, `backend/tests/db/test_upload_attempts.py`, `backend/tests/db/test_upload_recovery.py`, `backend/tests/db/test_workspaces.py`, `backend/tests/integration/test_balance_recovery_flow.py`, `backend/tests/integration/test_persistence_recovery.py`, `backend/tests/integration/test_settings.py`, `backend/tests/integration/test_sprint2_catalog.py`, `backend/tests/integration/test_sprint2_persistence_contracts.py`, `backend/tests/integration/test_sprint3_workflows.py`, `backend/tests/integration/test_upload_attempt_routes.py`, `backend/tests/integration/test_upload_journal.py`, `backend/tests/integration/test_workspace_chat_integration.py`, `backend/tests/integration/test_workspace_dashboard_integration.py`, `backend/tests/integration/test_workspace_projections_integration.py`, `backend/tests/services/test_source_storage.py`, `backend/tests/test_deployment.py`, `backend/tests/test_sprint2_verification_runner.py`.

### backend/verification

`backend/verification/test_balance_parser_persistence.py`, `backend/verification/test_owned_analysis_api.py`.

### contracts

`contracts/api/README.md`, `contracts/bank-projections.md`.

### docs

`docs/DESIGN_SPECIFICATION.md`, `docs/ai-v2-local-verification.md`, `docs/architecture.md`, `docs/backend-ci.md`, `docs/backend-deployment.md`, `docs/database-schema.md`, `docs/decisions/0001-foundation.md`, `docs/google-oauth-setup.md`, `docs/rate-limits.md`, `docs/settings-api-handoff.md`, `docs/setup.md`, `docs/sprint-1-api-handoff.md`, `docs/sprint-2-api-handoff.md`, `docs/sprint-2-dashboard-api-handoff.md`, `docs/sprint-2-upload-attempt-handoff.md`, `docs/sprint-2-verification.md`, `docs/sprint-3-api-handoff.md`, `docs/sprint-3-release-handoff.md`, `docs/sprint-3-verification.md`, `docs/supabase-setup.md`, `docs/team-ownership.md`.

### frontend/.env.example

`frontend/.env.example`.

### frontend/INTEGRATION-STATUS.md

`frontend/INTEGRATION-STATUS.md`.

### frontend/package-lock.json

`frontend/package-lock.json`.

### frontend/package.json

`frontend/package.json`.

### frontend/src

`frontend/src/App.test.jsx`, `frontend/src/app/authAdapter.js`, `frontend/src/app/authBoundaryFailures.test.jsx`, `frontend/src/app/releaseIntegration.test.jsx`, `frontend/src/features/auth/context/AuthContext.jsx`, `frontend/src/features/auth/index.js`, `frontend/src/features/auth/pages/AuthCallbackPage.jsx`, `frontend/src/features/auth/pages/ResetPasswordPage.jsx`, `frontend/src/features/auth/pages/SignupPage.jsx`, `frontend/src/features/auth/services/authClient.js`, `frontend/src/features/auth/utils/oauthRedirect.js`, `frontend/src/features/upload/uploadService.js`, `frontend/src/services/api.js`, `frontend/src/services/auth.js`, `frontend/src/services/supabase.js`.

### frontend/tests

`frontend/tests/auth-callback.test.js`, `frontend/tests/auth-google.test.js`, `frontend/tests/auth-lifecycle.test.js`, `frontend/tests/auth-tab-focus.test.js`, `frontend/tests/auth.test.js`, `frontend/tests/dashboard_summary_journey.test.js`.

### render.yaml

`render.yaml`.

### supabase/.gitignore

`supabase/.gitignore`.

### supabase/config.toml

`supabase/config.toml`.

### supabase/migrations

`supabase/migrations/20261025120342_initial_backend_foundation.sql`, `supabase/migrations/20261030202630_reserve_source_upload.sql`, `supabase/migrations/20261101181352_finalize_bank_statement.sql`, `supabase/migrations/20261101190235_upload_recovery.sql`, `supabase/migrations/20261116201152_finalize_balance_sheet.sql`, `supabase/migrations/20261117182410_user_settings_and_data_deletion.sql`, `supabase/migrations/20261117191222_balance_sheet_recovery.sql`, `supabase/migrations/20261120100100_durable_upload_attempts.sql`, `supabase/migrations/README.md`.

### supabase/tests

`supabase/tests/README.md`, `supabase/tests/balance_documents.sql`, `supabase/tests/balance_recovery.sql`, `supabase/tests/bridge.mjs`, `supabase/tests/database.mjs`, `supabase/tests/ownership.sql`, `supabase/tests/parsed_documents.sql`, `supabase/tests/run.mjs`, `supabase/tests/security_audit.sql`, `supabase/tests/settings.sql`, `supabase/tests/source_reservations.sql`, `supabase/tests/upload_attempts.sql`, `supabase/tests/upload_recovery.sql`.
