# Phase 1 handover to ChatGPT

The migration worktree is ~/Developer/neon-phase-1 on migration/neon-phase-1, based on b18c46a5e6992c9e8864d58fa9a933b8ecfd36fb. The original checkout was 3601ff2. All changes listed below were uncommitted at intake. The checkpoint commit containing this handover preserves them. No tracked files were removed.

CLI 9.15.3 is now authenticated. A live config plan confirmed dev-phase-1 (br-frosty-shadow-biyqgf4d) matches policy. Project and global skills CLI locks have no entries. Codex lists the enabled Neon MCP endpoint with auth status Unknown. User-level plugin installs provide the skills separately. No installation changes were needed for preflight.

Changed and new files at intake

```text
backend/alembic.ini
backend/alembic/env.py
backend/alembic/script.py.mako
backend/alembic/versions/0001_financial.py
backend/alembic/versions/0001_financial.sql
backend/app/db/postgres.py
backend/app/db/repositories/neon.py
backend/tests/db/test_neon_security.py
backend/verification/test_neon_persistence.py
docs/neon-phase-1.md
neon.ts
package-lock.json
package.json
.gitignore
backend/.env.example
backend/app/core/config.py
backend/app/db/dependencies.py
backend/app/db/repositories/parsed_documents.py
backend/app/db/repositories/source_uploads.py
backend/app/db/repositories/workspaces.py
backend/app/main.py
backend/app/services/source_dependencies.py
backend/requirements-production.txt
backend/requirements.txt
```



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
