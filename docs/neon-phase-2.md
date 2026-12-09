# FinGenie Phase 2 handover to ChatGPT

## Repository and scope

The original checkout was at 3601ff2. The migration worktree is ~/Developer/neon-phase-1 on migration/neon-phase-1, forked from b18c46a5e6992c9e8864d58fa9a933b8ecfd36fb. Local HEAD c607b7d is the recoverable Phase 1 checkpoint, one commit ahead of the local origin/main tracking ref. Phase 2 changes are unstaged or untracked. No push, deployment, production mutation or original Supabase project operation was performed. The Phase 1 file inventory, transaction design and baseline are in docs/neon-phase-1-handover.md.

## Tooling and development infrastructure

The official Neon skill was fetched from https://neon.com/.well-known/agent-skills/neon/SKILL.md. The Auth, Postgres and Object Storage guidance was used. The preflight commands and results were:

| Command | Result |
|---|---|
| neon --version | 9.15.3 |
| neon skills status | No project skill lock entries |
| neon skills status --global | No global skill lock entries. User-level plugins supply the skills independently |
| codex mcp list | Existing Neon MCP enabled. CLI displayed Unknown for MCP authentication |
| neon config plan | Authenticated successfully. Existing dev-phase-1 configuration matched the plan |

No global installation, skill replacement, duplicate API key or MCP registration was necessary. Project-level changes include frontend and backend dependencies, their configuration examples, and one new ignored mode-0600 backend/.env.neon-services file. The CLI also created backend/.gitignore. The pull command was `neon env pull --branch dev-phase-1 --services auth,object-storage --file backend/.env.neon-services`. Existing backend/.env.neon-admin and backend/.env.neon-development files were preserved.

Organization org-cool-firefly-77932252, project fingenie (delicate-shadow-87734016), Singapore, branch dev-phase-1 (br-frosty-shadow-biyqgf4d), PostgreSQL 18, database neondb, application schema fingenie. The private branch bucket is uploads. Google and email/password sign-in were provisioned, localhost allowed, registration open. Functions and Realtime were outside the implementation. The app does not require an LLM key.

## Integration and file inventory

* Authentication and settings — frontend/src/features/auth/{context/AuthContext.jsx,pages/ResetPasswordPage.jsx,services/authClient.js}, frontend/src/services/supabase.js, backend/app/core/{config,security}.py, backend/app/db/dependencies.py, frontend/.env.example and backend/.env.example. React uses @neon/auth 0.8.2 and its SupabaseAuthAdapter to preserve the existing UI session interface. The managed service establishes the session, and the SDK obtains a signed API bearer token. FastAPI verifies EdDSA against cached branch JWKS, issuer, audience, timestamps and UUID subject. Five seconds of clock tolerance accommodates observed clock skew. An optional server-side FINGENIE_ALLOWED_USER_ID restricts access to an enrolled subject. Google sign-in and recovery use Neon flows. The runtime does not use Supabase Auth. The former SDK is a development dependency for historical tests. Legacy repository and test interfaces remain in the tree.
* Persistence and storage — backend/app/services/{neon_storage,source_dependencies,source_models}.py, backend/app/db/repositories/neon.py and backend/app/api/routes/workspaces.py. SQLAlchemy 2 and psycopg 3 use the pooled application role, transaction-local owner identity and existing RLS. The app principal is the verified Neon UUID. The direct administrator URL is used for Alembic. No foreign key or write targets the managed Auth schema.
* Uploads reserve an owner/workspace/document path and journal expected data before completion. Boto3 uses SigV4 and path-style addressing on the branch endpoint. The original bytes, content type and SHA-256 are verified, and create-only writes protect existing objects. PostgreSQL advisory locks, the upload journal, cancellation records and deletion manifests coordinate retries across SQL and S3. A SQL rollback can leave a physical object. The live recovery test exercises exactly that case. Owner-scoped workspace deletion removes the original source and financial rows. Cancellation evidence can persist to make retries safe.
* ICICI and frontend — backend/app/parsers/bank_statement/{__init__,csv_parser,xls_parser,xlsx_parser}.py, backend/app/services/upload_validation.py, frontend/src/features/upload/{UploadDocumentScreen.jsx,uploadService.js,upload.test.jsx}, frontend/src/features/transactions/TransactionHistoryPage.jsx and frontend/src/features/documents/DocumentDetail.jsx. Native BIFF8 uses xlrd. CSV, XLSX and XLS share header, date and amount interpretation. Transaction Date takes precedence over Value Date. Source rows and exact decimal amounts survive normalization. Sorting and search apply to the current ledger page. The document detail screen supports workspace deletion.
* Tests and dependencies — backend/tests/{services/test_upload_validation.py,parsers/test_icici_files.py,fixtures/icici/synthetic.csv,fixtures/icici/synthetic.xls,fixtures/icici/synthetic.xlsx}, backend/verification/test_neon_services.py, backend/requirements{,-production}.txt, frontend/package{,-lock}.json. The reference parser and tests were inspected at https://github.com/screwedinger/statement (f8d3fb8). Synthetic rows 14 and 15 on June 1 and 2, 2026 have opening INR 100025.75, withdrawal 25.25, deposit 50.75 and closing 100051.25. The original BIFF8 MIME type is application/vnd.ms-excel.
* Schema — backend/alembic/versions/0002_icici.{py,sql}, applied to development via alembic upgrade head. Revision 0001_financial remains intact. The increment extends canonical source path and attempt-kind checks and five SQL functions for reservation, admission and recovery. The attempts_delete_cancelled_workspace policy permits owner-scoped deletion of a cancelled attempt only after document and source cleanup. There are still 11 application tables with RLS: principals, workspaces, documents, transactions, user_preferences, source_objects, upload_attempts, upload_cancellations, financial_data_state, data_deletion_jobs and data_deletion_sources. The fingenie_app login inherits fingenie_runtime without BYPASSRLS.

## Local operation

From the migration worktree, start the backend and frontend in separate terminals. The commands below use the existing ignored development files and keep credentials out of Vite. The backend intentionally clears optional external model keys for deterministic verification.

```sh
cd ~/Developer/neon-phase-1/backend
.venv/bin/python -c 'import os,uvicorn; from dotenv import dotenv_values; s=dotenv_values(".env.neon-services"); assert s["NEON_BRANCH_ID"]=="br-frosty-shadow-biyqgf4d"; os.environ.update(s); os.environ.update(dotenv_values(".env.neon-development")); os.environ.update(FINGENIE_GEMINI_API_KEY="",FINGENIE_GROQ_API_KEY=""); uvicorn.run("app.main:app",host="127.0.0.1",port=8000)'
```

```sh
cd ~/Developer/neon-phase-1/frontend
VITE_NEON_AUTH_URL="$(../backend/.venv/bin/python -c 'from dotenv import dotenv_values; print(dotenv_values("../backend/.env.neon-services")["NEON_AUTH_BASE_URL"])')" VITE_API_BASE_URL=http://localhost:8000/api npm run dev -- --host 127.0.0.1
```

Use http://localhost:5173/login. Server configuration includes DATABASE_URL, DATABASE_URL_UNPOOLED (migration credential), NEON_AUTH_BASE_URL, NEON_AUTH_JWKS_URL, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_ENDPOINT_URL_S3, AWS_REGION, NEON_BRANCH and NEON_BRANCH_ID. Only VITE_NEON_AUTH_URL and VITE_API_BASE_URL are required by the frontend for this integration.

## Verification

The frontend passed npm run build, npm test (216 Node unit tests and 159 Vitest component tests), and npm run lint. Backend checks included Ruff lint, Ruff format and pip check. The parser-persistence and owned-analysis suites passed six tests. Phase 1's regression baseline was 2,205 backend tests. The opt-in Phase 2 run of verification/test_neon_persistence.py and verification/test_neon_services.py passed four tests, zero skipped, in 59.58 seconds. Starlette emitted a TestClient deprecation warning. Two persistence tests exercise bank and balance-sheet DB operations. The service tests use the actual API, two managed identities and private bucket. They verify a missing bearer returns 401, cross-user read/delete return 404, the fetched object matches the fixture bytes and hash, anonymous retrieval fails, paged transactions persist, repeat owner deletion succeeds and S3 returns 404 afterward. Recovery after an interrupted acknowledgment also removed the orphaned physical object. The injected failure simulates lost acknowledgment after a real write.

To repeat the four live tests, start the API and load the development runtime and service files into the backend process and test process. Supply the two synthetic accounts through FINGENIE_LIVE_TEST_EMAIL, FINGENIE_LIVE_TEST_PASSWORD, FINGENIE_LIVE_OTHER_EMAIL and FINGENIE_LIVE_OTHER_PASSWORD. Keep those values private. Set FINGENIE_TEST_DATABASE_URL to the development runtime DATABASE_URL for the two persistence tests.

### Final release evidence

| Location | Command | Actual result |
|---|---|---|
| backend | .venv/bin/python -m pytest -q --strict-markers | 2210 passed, 1 warning in 40.67s |
| backend | .venv/bin/python -m pytest -q verification/test_balance_parser_persistence.py verification/test_owned_analysis_api.py | 6 passed, 1 warning |
| backend, live credentials loaded | .venv/bin/python -m pytest -q --tb=short verification/test_neon_services.py verification/test_neon_persistence.py | 4 passed, 1 warning in 59.58s |
| backend | .venv/bin/ruff check --no-cache . | All checks passed! |
| backend | .venv/bin/ruff format --no-cache --check . | 220 files already formatted |
| backend | .venv/bin/python -m pip check | No broken requirements found |
| frontend | npm run build; npm run lint; npm test | Production build succeeded, lint exited 0, 216 unit and 159 component tests passed |
| frontend | npm ls --depth=0 | Resolved all top-level dependencies |
| worktree | git diff --check; git status --porcelain -uall | Diff check passed; 27 modified tracked files and 11 untracked files; nothing staged |

The five counted suites comprise 2,595 passing tests, zero failures and zero skips. Browser and additional live checks below are separate. A malformed BIFF8 compound header now produces a controlled parser error and has a dedicated regression test.

**Chrome against real services.** Email/password login opened Documents. Uploading the original synthetic XLS created a workspace and returned HTTP 201. The dashboard showed both fixture rows, the two boundary balances and the correct withdrawals and deposits. Reload retained session and data. Date sorting, movement filtering and search passed. Summary generation returned 200. The mobile document view at 390 pixels had no horizontal overflow. Workspace deletion returned to Documents. A duplicate delete control found during testing was removed. Focused logout verification waited for Neon sign-out (200) before navigating back to a protected route, which returned to /login. The SDK refreshSession method returned a credential accepted by GET /api/me. A real signed token was accepted for its allowed UUID, denied for a different configured UUID, and rejected with 401 when the verifier clock advanced beyond expiry.

**Deterministic assistant.** The checked-in fixture has no declared reporting period. Assistant V2 withheld a period-dependent calculation even though the dashboard could display the known transactions. A separate synthetic BIFF8 copy with an explicit June 1–2 statement period returned INR 25.25 for total debits, with source/calculation controls, through the streaming chat endpoint. Both runs used blank external provider keys. The implementation preserves the distinction between stated reporting dates and observed transaction dates.

**Preferences and cleanup.** A preference change persisted across API reads and was restored. A live financial-data deletion job was retried with the same idempotency key. Both calls succeeded, the synthetic owner's workspace count was zero afterward, and S3 HEAD returned 404 for both remaining browser fixture objects. Each source checksum was matched to a generated fixture before deletion. One older Phase 1 workspace was positively identified from its exact synthetic financial value, filename, pending journal, document ID and lack of an Auth identity, then removed. Unattributed principals and cancellation/deletion evidence were retained. Two dedicated development test identities were used. User-controlled identities were outside cleanup.

**Coverage limits.** Real Chrome covered the paths above. Monthly trends, additional loading/error presentations and other responsive layouts relied on existing regression coverage rather than a separate live visual audit. The expiry check advanced verifier time; it did not wait for a real managed session to age out.

## Owner acceptance and Phase 3

The owner reported that both manual checks passed: Google consent returned to Documents, and the emailed recovery link allowed a password reset followed by successful sign-in. Enroll the intended owner, read the verified UUID from authenticated GET /api/me, set FINGENIE_ALLOWED_USER_ID on the server, restart and verify the owner succeeds and another account is denied. Then disable public email registration in the development branch's Neon Auth settings and verify new registration is denied. Review OAuth onboarding separately if intended to restrict all new identities. The backend allowlist applies to either login method.

ChatGPT can independently verify the development branch, the private uploads bucket, Auth providers, revision 0002_icici, the eleven RLS flags, application-role grants and the new policy through Neon. Review changes and enrollment before planning any separately authorized Phase 3 deployment. Frontend SDK peer-dependency warnings and the Starlette deprecation warning remain. Optional Gemini/Groq features still require provider credentials. Deterministic reporting and supported questions run locally against the persisted statement.
