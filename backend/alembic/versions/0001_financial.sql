-- Transaction-local owner comes exclusively from FastAPI's verified identity.
create role fingenie_runtime nologin nosuperuser nocreatedb nocreaterole nobypassrls;
create schema fingenie;
revoke all on schema fingenie from public;
grant usage on schema fingenie to fingenie_runtime;

create function fingenie.owner_id() returns uuid language sql stable as $$
    select nullif(current_setting('fingenie.user_id', true), '')::uuid;
$$;
create table fingenie.principals (id uuid primary key);
alter table fingenie.principals enable row level security;
create policy own_principal on fingenie.principals to fingenie_runtime
    using (id = fingenie.owner_id()) with check (id = fingenie.owner_id());
grant select, insert on fingenie.principals to fingenie_runtime;

-- Storage adapter records confirmed private object keys. Reservations and the
-- durable attempt journal retain intended paths across uncertain operations.
create table fingenie.source_objects (
    name text primary key,
    user_id uuid not null references fingenie.principals(id),
    check (split_part(name, '/', 1) = user_id::text)
);
alter table fingenie.source_objects enable row level security;
grant select, insert, delete on fingenie.source_objects to fingenie_runtime;


create table fingenie.workspaces (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references fingenie.principals(id),
    user_type text not null check (user_type in ('personal', 'business')),
    document_type text not null check (document_type in ('bank_statement', 'balance_sheet')),
    name text not null check (length(btrim(name)) > 0),
    created_at timestamptz not null default now(),
    constraint eligible_document_type check (
        user_type = 'business' or document_type = 'bank_statement'
    )
);

create table fingenie.documents (
    id uuid primary key default gen_random_uuid(),
    workspace_id uuid not null unique references fingenie.workspaces(id),
    file_path text not null unique,
    original_filename text not null check (length(btrim(original_filename)) > 0),
    currency text check (currency ~ '^[A-Z]{3}$'),
    period_start date,
    period_end date,
    status text not null default 'uploaded' check (status in ('uploaded', 'parsed', 'failed')),
    parsed_json jsonb,
    created_at timestamptz not null default now(),
    constraint valid_document_period check (
        period_start is null or period_end is null or period_start <= period_end
    ),
    constraint parsed_document_has_content check (
        status <> 'parsed' or (parsed_json is not null and jsonb_typeof(parsed_json) = 'object')
    ),
    constraint canonical_document_path check (
        array_length(string_to_array(file_path, '/'), 1) = 4
        and split_part(file_path, '/', 2) = workspace_id::text
        and split_part(file_path, '/', 3) = id::text
        and split_part(file_path, '/', 4) in ('source.csv', 'source.xlsx')
    )
);

create table fingenie.transactions (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references fingenie.documents(id),
    date date not null,
    description text not null,
    debit numeric not null check (debit >= 0 and debit < 'Infinity'::numeric),
    credit numeric not null check (credit >= 0 and credit < 'Infinity'::numeric),
    balance numeric not null check (
        balance > '-Infinity'::numeric and balance < 'Infinity'::numeric
    ),
    source_row integer not null check (source_row > 0)
);

create table fingenie.upload_cancellations (
    user_id uuid not null references fingenie.principals(id),
    workspace_id uuid not null,
    document_id uuid not null,
    created_at timestamptz not null default now(),
    primary key (user_id, workspace_id)
);

create table fingenie.user_preferences (
    user_id uuid primary key references fingenie.principals(id),
    default_currency text not null default 'INR'
        check (default_currency in ('INR','USD','EUR','GBP','AED','AUD','CAD','JPY')),
    theme text not null default 'light' check (theme in ('light','dark'))
);

create table fingenie.financial_data_state (
    user_id uuid primary key references fingenie.principals(id),
    generation bigint not null check (generation >= 0)
);

create table fingenie.data_deletion_jobs (
    user_id uuid not null references fingenie.principals(id),
    id uuid not null,
    status text not null default 'pending' check (status in ('pending','completed')),
    created_at timestamptz not null default now(),
    completed_at timestamptz,
    primary key (user_id,id),
    check ((status = 'completed') = (completed_at is not null))
);

create table fingenie.data_deletion_sources (
    user_id uuid not null,
    job_id uuid not null,
    path text not null check (split_part(path,'/',1) = user_id::text),
    removed boolean not null default false,
    primary key (user_id,job_id,path),
    foreign key (user_id,job_id) references fingenie.data_deletion_jobs(user_id,id)
);

create table fingenie.upload_attempts (
    id uuid primary key,
    user_id uuid not null references fingenie.principals(id),
    workspace_id uuid not null,
    document_id uuid not null,
    upload_generation bigint not null check (upload_generation >= 0),
    user_type text not null check (user_type in ('personal','business')),
    document_type text not null check (document_type in ('bank_statement','balance_sheet')),
    kind text not null check (kind in ('csv','xlsx')),
    name text not null check (length(name) between 1 and 255),
    original_filename text not null check (length(original_filename) between 1 and 255),
    expected_json jsonb not null check (jsonb_typeof(expected_json) = 'object'),
    status text not null default 'pending'
        check (status in ('pending','completed','cleaned','needs_review')),
    last_error_code text,
    receipt jsonb,
    revision bigint not null default 0 check (revision >= 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique(user_id,workspace_id),
    unique(user_id,document_id),
    check (user_type = 'business' or document_type = 'bank_statement'),
    check ((status = 'completed') = (receipt is not null)),
    check (last_error_code is null or last_error_code in (
        'auth_required','reconciliation_required','cleanup_required','state_conflict')),
    check ((status = 'needs_review') = (last_error_code is not distinct from 'state_conflict')),
    check (status not in ('completed','cleaned') or last_error_code is null)
);

create index workspaces_owner_created_idx
    on fingenie.workspaces (user_id, created_at desc, id desc);

create index transactions_document_row_idx
    on fingenie.transactions (document_id, source_row, id);

create index transactions_document_date_idx
    on fingenie.transactions (document_id, date);

create unique index one_pending_data_deletion on fingenie.data_deletion_jobs(user_id)
    where status = 'pending';

create index upload_attempts_owner_page on fingenie.upload_attempts(user_id,created_at desc,id desc);

create function fingenie.finalize_bank_statement(
    p_workspace_id uuid,
    p_document_id uuid,
    p_parsed_json jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_document fingenie.documents%rowtype;
    v_document_type text;
    v_row jsonb;
    v_field text;
    v_count integer;
begin
    if fingenie.owner_id() is null then
        raise exception using errcode = '42501', message = 'Authentication required';
    end if;
    perform fingenie.lock_source_upload(p_workspace_id);
    if exists (select 1 from fingenie.upload_cancellations
        where user_id = fingenie.owner_id() and workspace_id = p_workspace_id) then
        raise sqlstate 'PT409' using message = 'This upload attempt was cancelled';
    end if;

    -- Lock this document so two saves cannot both append its transactions.
    select d.* into v_document
    from fingenie.documents d
    join fingenie.workspaces w on w.id = d.workspace_id
    where d.id = p_document_id and w.id = p_workspace_id and w.user_id = fingenie.owner_id()
    for update of d;

    if not found then
        raise sqlstate 'PT404' using message = 'Workspace not found';
    end if;
    select document_type into v_document_type
    from fingenie.workspaces where id = p_workspace_id;
    if v_document_type <> 'bank_statement'
        or v_document.status <> 'uploaded'
        or v_document.parsed_json is not null
        or exists (select 1 from fingenie.transactions where document_id = p_document_id)
    then
        raise sqlstate 'PT409' using message = 'Document cannot be finalized in its current state';
    end if;
    if not exists (
        select 1 from fingenie.source_objects
        where name = v_document.file_path
    ) then
        raise sqlstate 'PT409' using message = 'A registered source file is required';
    end if;

    if jsonb_typeof(p_parsed_json) is distinct from 'object'
        or not (p_parsed_json ?& array[
            'bank', 'account_holder', 'account_type', 'currency',
            'period_start', 'period_end', 'opening_balance', 'closing_balance',
            'transactions', 'unmapped', 'source_metadata'
        ])
        or jsonb_typeof(p_parsed_json->'transactions') is distinct from 'array'
        or jsonb_typeof(p_parsed_json->'unmapped') is distinct from 'array'
        or jsonb_typeof(p_parsed_json->'source_metadata') is distinct from 'object'
        or p_parsed_json->'source_metadata'->>'document_id' is distinct from p_document_id::text
    then
        raise sqlstate 'PT422' using message = 'Invalid parsed bank statement';
    end if;

    foreach v_field in array array['bank', 'account_holder', 'account_type', 'currency', 'period_start', 'period_end']
    loop
        if jsonb_typeof(p_parsed_json->v_field) not in ('string', 'null') then
            raise sqlstate 'PT422' using message = 'Invalid statement metadata';
        end if;
    end loop;
    foreach v_field in array array['opening_balance', 'closing_balance']
    loop
        if jsonb_typeof(p_parsed_json->v_field) not in ('number', 'null') then
            raise sqlstate 'PT422' using message = 'Invalid statement balance';
        end if;
    end loop;
    foreach v_field in array array['period_start', 'period_end']
    loop
        if p_parsed_json->>v_field is not null
            and p_parsed_json->>v_field !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        then
            raise sqlstate 'PT422' using message = 'Dates must use YYYY-MM-DD';
        end if;
    end loop;

    update fingenie.documents
    set currency = p_parsed_json->>'currency',
        period_start = (p_parsed_json->>'period_start')::date,
        period_end = (p_parsed_json->>'period_end')::date,
        parsed_json = p_parsed_json,
        status = 'parsed'
    where id = p_document_id;

    for v_row in select value from jsonb_array_elements(p_parsed_json->'transactions')
    loop
        if jsonb_typeof(v_row) is distinct from 'object'
            or jsonb_typeof(v_row->'date') is distinct from 'string'
            or (v_row->>'date') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            or jsonb_typeof(v_row->'description') is distinct from 'string'
            or jsonb_typeof(v_row->'debit') is distinct from 'number'
            or jsonb_typeof(v_row->'credit') is distinct from 'number'
            or jsonb_typeof(v_row->'balance') is distinct from 'number'
            or jsonb_typeof(v_row->'source_row') is distinct from 'number'
        then
            raise sqlstate 'PT422' using message = 'Invalid transaction fields';
        end if;

        insert into fingenie.transactions (document_id, date, description, debit, credit, balance, source_row)
        values (
            p_document_id, (v_row->>'date')::date, v_row->>'description',
            (v_row->>'debit')::numeric, (v_row->>'credit')::numeric,
            (v_row->>'balance')::numeric, (v_row->>'source_row')::integer
        );
    end loop;
    v_count := jsonb_array_length(p_parsed_json->'transactions');

    return jsonb_build_object(
        'workspace_id', p_workspace_id, 'document_id', p_document_id,
        'status', 'parsed', 'transaction_count', v_count
    );
exception
    -- A bad later row must undo the metadata update and earlier inserted rows.
    when check_violation or not_null_violation or invalid_text_representation
        or datetime_field_overflow or numeric_value_out_of_range then
        raise sqlstate 'PT422' using message = 'Parsed values violate the save contract';
end;
$$;

create function fingenie.lock_source_upload(p_workspace_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if exists (select 1 from fingenie.data_deletion_jobs where user_id = fingenie.owner_id() and status = 'pending') then
        raise sqlstate 'PT409' using message = 'Financial data deletion is in progress';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(
        'fingenie.source:' || fingenie.owner_id()::text || ':' || p_workspace_id::text,0));
end;
$$;

create function fingenie.can_insert_source_object(p_name text) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
    v_parts text[] := string_to_array(p_name, '/');
    v_workspace_id uuid;
    v_document_id uuid;
begin
    if fingenie.owner_id() is null or array_length(v_parts, 1) is distinct from 4
        or v_parts[1] <> fingenie.owner_id()::text
        or v_parts[4] not in ('source.csv', 'source.xlsx')
    then
        return false;
    end if;
    begin
        v_workspace_id := v_parts[2]::uuid;
        v_document_id := v_parts[3]::uuid;
    exception when invalid_text_representation then
        return false;
    end;
    perform fingenie.lock_source_upload(v_workspace_id);
    if exists (select 1 from fingenie.upload_cancellations
        where user_id = fingenie.owner_id() and workspace_id = v_workspace_id)
    then
        return false;
    end if;
    return exists (
        select 1 from fingenie.documents d join fingenie.workspaces w on w.id = d.workspace_id
        where d.id = v_document_id and w.id = v_workspace_id and w.user_id = fingenie.owner_id()
            and d.file_path = p_name and d.status = 'uploaded' and d.parsed_json is null
    );
end;
$$;

create function fingenie.begin_upload_recovery(
    p_workspace_id uuid, p_document_id uuid, p_file_extension text, p_expected_json jsonb
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
    v_document fingenie.documents%rowtype;
    v_count integer;
    v_path text;
    v_has_document boolean;
begin
    perform fingenie.lock_source_upload(p_workspace_id);
    if p_file_extension is null or p_file_extension not in ('csv', 'xlsx')
        or jsonb_typeof(p_expected_json) is distinct from 'object'
        or jsonb_typeof(p_expected_json->'transactions') is distinct from 'array'
        or p_expected_json->'source_metadata'->>'document_id' is distinct from p_document_id::text
    then
        raise sqlstate 'PT422' using message = 'Invalid recovery context';
    end if;
    v_path := fingenie.owner_id()::text || '/' || p_workspace_id::text || '/' || p_document_id::text || '/source.' || p_file_extension;

    if exists (select 1 from fingenie.upload_cancellations where user_id = fingenie.owner_id()
        and workspace_id = p_workspace_id and document_id <> p_document_id)
    then
        return jsonb_build_object('state', 'conflict');
    end if;

    perform 1 from fingenie.workspaces where id = p_workspace_id and user_id = fingenie.owner_id() for update;
    select d.* into v_document from fingenie.documents d join fingenie.workspaces w on w.id = d.workspace_id
    where d.id = p_document_id and w.id = p_workspace_id and w.user_id = fingenie.owner_id() for update of d;
    v_has_document := found;

    if v_has_document then
        if v_document.file_path <> v_path then
            return jsonb_build_object('state', 'conflict');
        end if;
        select count(*) into v_count from fingenie.transactions where document_id = p_document_id;
        if v_document.status = 'parsed' then
            -- Compare the complete JSON, metadata and transaction multiset.
            if v_document.parsed_json is distinct from p_expected_json
                or v_document.currency is distinct from p_expected_json->>'currency'
                or v_document.period_start is distinct from (p_expected_json->>'period_start')::date
                or v_document.period_end is distinct from (p_expected_json->>'period_end')::date
                or v_count <> jsonb_array_length(p_expected_json->'transactions')
                or exists (select 1 from fingenie.upload_cancellations
                    where user_id = fingenie.owner_id() and workspace_id = p_workspace_id)
                or not exists (select 1 from fingenie.source_objects where name = v_path)
                or exists (
                    select t.date, t.description, t.debit, t.credit, t.balance, t.source_row
                    from fingenie.transactions t where t.document_id = p_document_id
                    except all
                    select x.date, x.description, x.debit, x.credit, x.balance, x.source_row
                    from jsonb_to_recordset(p_expected_json->'transactions') as x(
                        date date, description text, debit numeric, credit numeric,
                        balance numeric, source_row integer
                    )
                )
            then
                return jsonb_build_object('state', 'conflict');
            end if;
            return jsonb_build_object('state', 'completed', 'receipt', jsonb_build_object(
                'workspace_id', p_workspace_id, 'document_id', p_document_id,
                'status', 'parsed', 'transaction_count', v_count
            ));
        end if;
        if v_document.status not in ('uploaded', 'failed') or v_document.parsed_json is not null or v_count <> 0 then
            return jsonb_build_object('state', 'conflict');
        end if;
    elsif exists (select 1 from fingenie.documents where workspace_id = p_workspace_id) then
        return jsonb_build_object('state', 'conflict');
    end if;

    insert into fingenie.upload_cancellations (user_id, workspace_id, document_id)
    values (fingenie.owner_id(), p_workspace_id, p_document_id)
    on conflict (user_id, workspace_id) do nothing;
    if v_has_document then
        update fingenie.documents set status = 'failed' where id = p_document_id;
        return jsonb_build_object('state', 'failed');
    end if;
    return jsonb_build_object('state', 'absent');
exception when invalid_text_representation or datetime_field_overflow or numeric_value_out_of_range then
    raise sqlstate 'PT422' using message = 'Invalid recovery values';
end;
$$;

create function fingenie.release_failed_upload(p_workspace_id uuid, p_document_id uuid, p_file_extension text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    v_document fingenie.documents%rowtype;
    v_path text;
begin
    perform fingenie.lock_source_upload(p_workspace_id);
    if p_file_extension is null or p_file_extension not in ('csv', 'xlsx') then
        raise sqlstate 'PT422' using message = 'Unsupported source extension';
    end if;
    v_path := fingenie.owner_id()::text || '/' || p_workspace_id::text || '/' || p_document_id::text || '/source.' || p_file_extension;
    if not exists (select 1 from fingenie.upload_cancellations where user_id = fingenie.owner_id()
        and workspace_id = p_workspace_id and document_id = p_document_id)
        or exists (select 1 from fingenie.source_objects where name = v_path)
    then
        raise sqlstate 'PT409' using message = 'Source cleanup has not been confirmed';
    end if;
    perform 1 from fingenie.workspaces where id = p_workspace_id and user_id = fingenie.owner_id() for update;
    select d.* into v_document from fingenie.documents d join fingenie.workspaces w on w.id = d.workspace_id
    where d.id = p_document_id and w.id = p_workspace_id and w.user_id = fingenie.owner_id() for update of d;
    if found then
        if v_document.status <> 'failed' or v_document.parsed_json is not null
            or v_document.file_path <> v_path
            or exists (select 1 from fingenie.transactions where document_id = p_document_id)
        then
            raise sqlstate 'PT409' using message = 'Document is not safe to release';
        end if;
        delete from fingenie.documents where id = p_document_id;
    end if;
    if exists (select 1 from fingenie.documents where workspace_id = p_workspace_id) then
        raise sqlstate 'PT409' using message = 'Workspace still contains a document';
    end if;
    delete from fingenie.workspaces where id = p_workspace_id and user_id = fingenie.owner_id();
    return jsonb_build_object('released', true);
end;
$$;

create function fingenie.finalize_balance_sheet(
    p_workspace_id uuid, p_document_id uuid, p_parsed_json jsonb
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
    v_workspace fingenie.workspaces%rowtype;
    v_document fingenie.documents%rowtype;
    v_section jsonb;
    v_row jsonb;
    v_field text;
    v_section_name text;
    v_group text;
    v_prefix text;
    v_reporting_date date;
begin
    perform fingenie.lock_source_upload(p_workspace_id);

    -- Match recovery's lock order: advisory lock, owned workspace, then document.
    select * into v_workspace from fingenie.workspaces
    where id = p_workspace_id and user_id = fingenie.owner_id() for update;
    if not found then
        raise sqlstate 'PT404' using message = 'Workspace not found';
    end if;
    select * into v_document from fingenie.documents
    where id = p_document_id and workspace_id = p_workspace_id for update;
    if not found then
        raise sqlstate 'PT404' using message = 'Workspace not found';
    end if;
    if v_workspace.user_type <> 'business'
        or v_workspace.document_type <> 'balance_sheet'
        or v_document.status <> 'uploaded' or v_document.parsed_json is not null
        or exists (select 1 from fingenie.transactions where document_id = p_document_id)
        or exists (select 1 from fingenie.upload_cancellations
            where user_id = fingenie.owner_id() and workspace_id = p_workspace_id)
    then
        raise sqlstate 'PT409' using message = 'Document cannot be finalized in its current state';
    end if;

    v_prefix := fingenie.owner_id()::text || '/' || p_workspace_id::text || '/' || p_document_id::text;
    if v_document.file_path not in (v_prefix || '/source.csv', v_prefix || '/source.xlsx')
        or not exists (select 1 from fingenie.source_objects
            where name = v_document.file_path)
    then
        raise sqlstate 'PT409' using message = 'A registered canonical source is required';
    end if;

    -- Validate direct RPC calls too; Python validation is not an access boundary.
    if jsonb_typeof(p_parsed_json) is distinct from 'object'
        or not (p_parsed_json ?& array[
            'company', 'reporting_date', 'currency', 'unit_scale', 'assets',
            'liabilities', 'equity', 'unmapped', 'source_metadata'
        ])
        or jsonb_typeof(p_parsed_json->'company') not in ('string', 'null')
        or jsonb_typeof(p_parsed_json->'currency') not in ('string', 'null')
        or (p_parsed_json->>'currency' is not null
            and p_parsed_json->>'currency' not in ('INR', 'USD'))
        or jsonb_typeof(p_parsed_json->'unit_scale') not in ('number', 'null')
        or (p_parsed_json->>'unit_scale' is not null
            and (p_parsed_json->>'unit_scale')::numeric not in (1, 1000, 100000, 1000000, 10000000))
        or jsonb_typeof(p_parsed_json->'reporting_date') is distinct from 'string'
        or p_parsed_json->>'reporting_date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        or jsonb_typeof(p_parsed_json->'unmapped') is distinct from 'array'
        or jsonb_typeof(p_parsed_json->'source_metadata') is distinct from 'object'
        or p_parsed_json->'source_metadata'->>'document_id' is distinct from p_document_id::text
        or not (p_parsed_json->'source_metadata' ? 'sheet_name')
        or jsonb_typeof(p_parsed_json->'source_metadata'->'sheet_name') not in ('string', 'null')
        or (p_parsed_json ? 'source_locations'
            and jsonb_typeof(p_parsed_json->'source_locations') is distinct from 'object')
    then
        raise sqlstate 'PT422' using message = 'Invalid parsed balance sheet';
    end if;
    v_reporting_date := (p_parsed_json->>'reporting_date')::date;
    if to_char(v_reporting_date, 'YYYY-MM-DD') <> p_parsed_json->>'reporting_date' then
        raise sqlstate 'PT422' using message = 'Invalid reporting date';
    end if;

    foreach v_section_name in array array['assets', 'liabilities'] loop
        v_section := p_parsed_json->v_section_name;
        if jsonb_typeof(v_section) is distinct from 'object'
            or not (v_section ?& array['current', 'non_current', 'total'])
            or jsonb_typeof(v_section->'current') is distinct from 'array'
            or jsonb_typeof(v_section->'non_current') is distinct from 'array'
            or jsonb_typeof(v_section->'total') not in ('number', 'null')
        then
            raise sqlstate 'PT422' using message = 'Invalid balance section';
        end if;
        foreach v_group in array array['current', 'non_current'] loop
            for v_row in select value from jsonb_array_elements(v_section->v_group) loop
                if jsonb_typeof(v_row) is distinct from 'object'
                    or not (v_row ?& array['canonical_field', 'raw_label', 'value', 'source_row'])
                    or jsonb_typeof(v_row->'canonical_field') not in ('string', 'null')
                    or jsonb_typeof(v_row->'raw_label') is distinct from 'string'
                    or jsonb_typeof(v_row->'value') not in ('number', 'null')
                    or jsonb_typeof(v_row->'source_row') is distinct from 'number'
                    or (v_row->>'source_row')::numeric <= 0
                    or trunc((v_row->>'source_row')::numeric) <> (v_row->>'source_row')::numeric
                    or (v_row->>'source_row')::numeric > 2147483647
                then
                    raise sqlstate 'PT422' using message = 'Invalid balance item';
                end if;
            end loop;
        end loop;
    end loop;
    v_section := p_parsed_json->'equity';
    if jsonb_typeof(v_section) is distinct from 'object'
        or not (v_section ?& array['share_capital', 'retained_earnings', 'total']) then
        raise sqlstate 'PT422' using message = 'Invalid equity section';
    end if;
    foreach v_field in array array['share_capital', 'retained_earnings', 'total'] loop
        if jsonb_typeof(v_section->v_field) not in ('number', 'null') then
            raise sqlstate 'PT422' using message = 'Invalid equity amount';
        end if;
    end loop;
    if exists (select 1 from jsonb_array_elements(p_parsed_json->'unmapped') item
        where jsonb_typeof(item) is distinct from 'object') then
        raise sqlstate 'PT422' using message = 'Invalid unmapped data';
    end if;

    -- Keep reported units and discrepancies intact. Analysis owns reconciliation.
    update fingenie.documents set
        parsed_json = p_parsed_json, currency = p_parsed_json->>'currency',
        period_start = null, period_end = null, status = 'parsed'
    where id = p_document_id;
    return jsonb_build_object(
        'workspace_id', p_workspace_id, 'document_id', p_document_id,
        'status', 'parsed', 'transaction_count', 0
    );
exception when check_violation or not_null_violation or invalid_text_representation
    or datetime_field_overflow or numeric_value_out_of_range then
    raise sqlstate 'PT422' using message = 'Parsed values violate the save contract';
end;
$$;

create function fingenie.lock_financial_data() returns void
language plpgsql security invoker set search_path = '' as $$
begin
    if fingenie.owner_id() is null then
        raise exception using errcode = '42501', message = 'Authentication required';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('fingenie.owner:' || fingenie.owner_id()::text,0));
end;
$$;

create function fingenie.get_upload_generation() returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if exists (select 1 from fingenie.data_deletion_jobs where user_id = fingenie.owner_id() and status = 'pending') then
        raise sqlstate 'PT409' using message = 'Financial data deletion is in progress';
    end if;
    return jsonb_build_object('generation',coalesce((select generation from fingenie.financial_data_state
        where user_id = fingenie.owner_id()),0));
end;
$$;

create function fingenie.reserve_source_upload_at_generation(
    p_workspace_id uuid,p_document_id uuid,p_user_type text,p_document_type text,
    p_name text,p_original_filename text,p_file_extension text,p_generation bigint
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    v_workspace fingenie.workspaces%rowtype;
    v_document fingenie.documents%rowtype;
begin
    perform fingenie.lock_source_upload(p_workspace_id);
    if p_generation is distinct from coalesce((select generation from fingenie.financial_data_state
        where user_id = fingenie.owner_id()),0) or exists (select 1 from fingenie.upload_cancellations
        where user_id = fingenie.owner_id() and workspace_id = p_workspace_id) then
        raise sqlstate 'PT409' using message = 'Upload was invalidated by data deletion or cancellation';
    end if;
    if p_file_extension is null or p_file_extension not in ('csv','xlsx') then
        raise exception using errcode = '22023', message = 'Unsupported source extension';
    end if;
    insert into fingenie.workspaces(id,user_id,user_type,document_type,name)
        values(p_workspace_id,fingenie.owner_id(),p_user_type,p_document_type,p_name) returning * into v_workspace;
    insert into fingenie.documents(id,workspace_id,file_path,original_filename)
        values(p_document_id,p_workspace_id,fingenie.owner_id()::text || '/' || p_workspace_id::text || '/'
            || p_document_id::text || '/source.' || p_file_extension,p_original_filename)
        returning * into v_document;
    return jsonb_build_object('workspace',jsonb_build_object('id',v_workspace.id,
        'name',v_workspace.name,'user_type',v_workspace.user_type,'document_type',v_workspace.document_type,
        'created_at',v_workspace.created_at),'document',jsonb_build_object('id',v_document.id,
        'file_path',v_document.file_path,'status',v_document.status));
end;
$$;

create function fingenie.patch_user_preferences(p_patch jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare v_preferences fingenie.user_preferences%rowtype;
begin
    if fingenie.owner_id() is null then
        raise exception using errcode = '42501', message = 'Authentication required';
    end if;
    if jsonb_typeof(p_patch) is distinct from 'object' then
        raise sqlstate 'PT422' using message = 'Invalid preferences';
    end if;
    if exists (select 1 from jsonb_object_keys(p_patch) k where k not in ('default_currency','theme'))
        or (p_patch ? 'default_currency' and (jsonb_typeof(p_patch->'default_currency') is distinct from 'string'
            or p_patch->>'default_currency' not in ('INR','USD','EUR','GBP','AED','AUD','CAD','JPY')))
        or (p_patch ? 'theme' and (jsonb_typeof(p_patch->'theme') is distinct from 'string'
            or p_patch->>'theme' not in ('light','dark'))) then
        raise sqlstate 'PT422' using message = 'Invalid preferences';
    end if;
    insert into fingenie.user_preferences(user_id,default_currency,theme)
        values(fingenie.owner_id(),coalesce(p_patch->>'default_currency','INR'),coalesce(p_patch->>'theme','light'))
    on conflict(user_id) do update set
        default_currency = case when p_patch ? 'default_currency' then excluded.default_currency else user_preferences.default_currency end,
        theme = case when p_patch ? 'theme' then excluded.theme else user_preferences.theme end
    returning * into v_preferences;
    return jsonb_build_object('default_currency',v_preferences.default_currency,'theme',v_preferences.theme);
end;
$$;

create function fingenie.begin_financial_data_deletion(p_operation_id uuid default null) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare v_job fingenie.data_deletion_jobs%rowtype;
begin
    perform fingenie.lock_financial_data();
    if p_operation_id is not null then
        select * into v_job from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and id=p_operation_id;
        if found then
            if v_job.status='completed' and (
                exists(select 1 from fingenie.workspaces where user_id=fingenie.owner_id()) or
                exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')) or
                exists(select 1 from fingenie.upload_attempts where user_id=fingenie.owner_id())) then
                raise sqlstate 'PT410' using message='New data exists; confirm a new deletion';
            end if;
            return jsonb_build_object('id',v_job.id,'status',v_job.status);
        end if;
    end if;
    select * into v_job from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and status='pending';
    if found then
        if p_operation_id is not null and p_operation_id <> v_job.id then
            raise sqlstate 'PT409' using message='Another deletion is in progress';
        end if;
        return jsonb_build_object('id',v_job.id,'status',v_job.status);
    end if;
    insert into fingenie.data_deletion_jobs(user_id,id) values(fingenie.owner_id(),coalesce(p_operation_id,gen_random_uuid())) returning * into v_job;
    return jsonb_build_object('id',v_job.id,'status',v_job.status);
end;
$$;

create function fingenie.initialize_financial_data_deletion() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if tg_when = 'BEFORE' then return new; end if;
    insert into fingenie.financial_data_state(user_id,generation) values(fingenie.owner_id(),1)
        on conflict(user_id) do update set generation = financial_data_state.generation + 1;
    -- Cancellation IDs remain after deletion so old finalization/recovery cannot resurrect data.
    insert into fingenie.upload_cancellations(user_id,workspace_id,document_id)
        select fingenie.owner_id(),w.id,d.id from fingenie.workspaces w join fingenie.documents d on d.workspace_id=w.id
        where w.user_id=fingenie.owner_id() on conflict(user_id,workspace_id) do nothing;
    insert into fingenie.data_deletion_sources(user_id,job_id,path)
        select fingenie.owner_id(),new.id,paths.path from (
            select d.file_path as path from fingenie.documents d join fingenie.workspaces w on w.id=d.workspace_id where w.user_id=fingenie.owner_id()
            union select name from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')
        ) paths;
    return new;
end;
$$;

create function fingenie.get_financial_data_deletion_sources(p_operation_id uuid,p_limit integer default 100) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if not exists(select 1 from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and id=p_operation_id) then
        raise sqlstate 'PT404' using message='Deletion not found';
    end if;
    if p_limit is null or p_limit < 1 or p_limit > 100 then
        raise sqlstate 'PT422' using message='Invalid deletion batch limit';
    end if;
    return jsonb_build_object('id',p_operation_id,'sources',coalesce((select jsonb_agg(path) from (
        select path from fingenie.data_deletion_sources where user_id=fingenie.owner_id() and job_id=p_operation_id and not removed
        order by path limit p_limit) batch),'[]'::jsonb));
end;
$$;

create function fingenie.confirm_financial_data_sources_removed(p_operation_id uuid,p_paths text[]) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if not exists(select 1 from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and id=p_operation_id and status='pending') then
        raise sqlstate 'PT409' using message='Deletion is not pending';
    end if;
    if p_paths is null or cardinality(p_paths) > 100 or exists(select 1 from unnest(p_paths) as requested(path)
        where requested.path is null or not exists(select 1 from fingenie.data_deletion_sources s
            where s.user_id=fingenie.owner_id() and s.job_id=p_operation_id and s.path=requested.path)) then
        raise sqlstate 'PT422' using message='Invalid deletion sources';
    end if;
    if exists(select 1 from fingenie.source_objects where name=any(p_paths)) then
        raise sqlstate 'PT409' using message='Source removal has not been confirmed';
    end if;
    update fingenie.data_deletion_sources set removed=true where user_id=fingenie.owner_id() and job_id=p_operation_id and path=any(p_paths);
    return jsonb_build_object('confirmed',true);
end;
$$;

create function fingenie.finish_financial_data_deletion(p_operation_id uuid) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
    perform fingenie.lock_financial_data();
    if not exists(select 1 from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and id=p_operation_id) then
        raise sqlstate 'PT404' using message='Deletion not found';
    end if;
    if exists(select 1 from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and id=p_operation_id and status='completed') then
        if exists(select 1 from fingenie.workspaces where user_id=fingenie.owner_id()) or
            exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')) or
            exists(select 1 from fingenie.upload_attempts where user_id=fingenie.owner_id()) then
            raise sqlstate 'PT410' using message='New data exists; confirm a new deletion';
        end if;
        return jsonb_build_object('status','deleted');
    end if;
    if exists(select 1 from fingenie.data_deletion_sources where user_id=fingenie.owner_id() and job_id=p_operation_id and not removed)
        or exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')) then
        raise sqlstate 'PT409' using message='Financial source removal is incomplete';
    end if;
    delete from fingenie.transactions where document_id in (select d.id from fingenie.documents d join fingenie.workspaces w on w.id=d.workspace_id where w.user_id=fingenie.owner_id());
    delete from fingenie.documents where workspace_id in (select id from fingenie.workspaces where user_id=fingenie.owner_id());
    delete from fingenie.workspaces where user_id=fingenie.owner_id();
    -- The completion trigger purges owned journal payloads in this transaction.
    update fingenie.data_deletion_jobs set status='completed',completed_at=coalesce(completed_at,now()) where user_id=fingenie.owner_id() and id=p_operation_id;
    delete from fingenie.data_deletion_sources where user_id=fingenie.owner_id() and job_id=p_operation_id;
    return jsonb_build_object('status','deleted');
end;
$$;

create function fingenie.guard_deletion_evidence() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
    perform fingenie.lock_financial_data();
    if tg_table_name='financial_data_state' then
        if new.generation <= old.generation then
            raise sqlstate 'PT409' using message='Upload generation cannot be reset';
        end if;
    elsif tg_table_name='data_deletion_sources' then
        if (old.removed and not new.removed) or (new.removed and exists(select 1 from fingenie.source_objects
            where name=new.path)) then
            raise sqlstate 'PT409' using message='Source removal is not verified';
        end if;
    elsif (old.status='completed' and new.status <> old.status) or (new.status='completed' and (
        exists(select 1 from fingenie.workspaces where user_id=fingenie.owner_id()) or
        exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')))) then
        raise sqlstate 'PT409' using message='Deletion completion is not verified';
    end if;
    return new;
end;
$$;

create function fingenie.begin_balance_sheet_recovery(
    p_workspace_id uuid,p_document_id uuid,p_file_extension text,p_expected_json jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    v_workspace fingenie.workspaces%rowtype;
    v_document fingenie.documents%rowtype;
    v_path text;
    v_has_document boolean;
begin
    -- Includes the account deletion barrier and existing workspace lock order.
    perform fingenie.lock_source_upload(p_workspace_id);
    if p_file_extension is null or p_file_extension not in ('csv','xlsx')
        or jsonb_typeof(p_expected_json) is distinct from 'object'
        or not (p_expected_json ?& array['company','reporting_date','currency','unit_scale',
            'assets','liabilities','equity','unmapped','source_metadata'])
        or jsonb_typeof(p_expected_json->'assets') is distinct from 'object'
        or jsonb_typeof(p_expected_json->'liabilities') is distinct from 'object'
        or jsonb_typeof(p_expected_json->'equity') is distinct from 'object'
        or jsonb_typeof(p_expected_json->'unmapped') is distinct from 'array'
        or jsonb_typeof(p_expected_json->'source_metadata') is distinct from 'object'
        or p_expected_json->'source_metadata'->>'document_id' is distinct from p_document_id::text
    then
        raise sqlstate 'PT422' using message='Invalid balance recovery context';
    end if;
    v_path:=fingenie.owner_id()::text || '/' || p_workspace_id::text || '/' || p_document_id::text || '/source.' || p_file_extension;
    if exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id()
        and workspace_id=p_workspace_id and document_id<>p_document_id) then
        return jsonb_build_object('state','conflict');
    end if;
    select * into v_workspace from fingenie.workspaces
        where id=p_workspace_id and user_id=fingenie.owner_id() for update;
    if found and (v_workspace.user_type<>'business' or v_workspace.document_type<>'balance_sheet') then
        return jsonb_build_object('state','conflict');
    end if;
    select d.* into v_document from fingenie.documents d join fingenie.workspaces w on w.id=d.workspace_id
        where d.id=p_document_id and w.id=p_workspace_id and w.user_id=fingenie.owner_id() for update of d;
    v_has_document:=found;
    if v_has_document then
        if v_document.file_path<>v_path then
            return jsonb_build_object('state','conflict');
        end if;
        if v_document.status='parsed' then
            -- Compare every reported/current/prior-period field, not just totals.
            if v_document.parsed_json is distinct from p_expected_json
                or v_document.currency is distinct from p_expected_json->>'currency'
                or v_document.period_start is not null or v_document.period_end is not null
                or exists(select 1 from fingenie.transactions where document_id=p_document_id)
                or exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id() and workspace_id=p_workspace_id)
                or not exists(select 1 from fingenie.source_objects where name=v_path)
            then
                return jsonb_build_object('state','conflict');
            end if;
            return jsonb_build_object('state','completed','receipt',jsonb_build_object(
                'workspace_id',p_workspace_id,'document_id',p_document_id,
                'status','parsed','transaction_count',0));
        end if;
        if v_document.status not in ('uploaded','failed') or v_document.parsed_json is not null
            or exists(select 1 from fingenie.transactions where document_id=p_document_id) then
            return jsonb_build_object('state','conflict');
        end if;
    elsif exists(select 1 from fingenie.documents where workspace_id=p_workspace_id) then
        return jsonb_build_object('state','conflict');
    end if;
    -- Only an unfinished/absent owned attempt reaches cancellation and cleanup.
    insert into fingenie.upload_cancellations(user_id,workspace_id,document_id)
        values(fingenie.owner_id(),p_workspace_id,p_document_id)
        on conflict(user_id,workspace_id) do nothing;
    if v_has_document then
        update fingenie.documents set status='failed' where id=p_document_id;
        return jsonb_build_object('state','failed');
    end if;
    return jsonb_build_object('state','absent');
end;
$$;

create function fingenie.upload_attempt_summary(p_row fingenie.upload_attempts) returns jsonb
language sql security invoker set search_path='' as $$
    select jsonb_build_object('attempt_id',p_row.id,'workspace_id',p_row.workspace_id,
        'document_id',p_row.document_id,'document_type',p_row.document_type,
        'status',p_row.status,'last_error_code',p_row.last_error_code,
        'receipt',p_row.receipt,'created_at',p_row.created_at,'updated_at',p_row.updated_at);
$$;

create function fingenie.upload_attempt_context(p_row fingenie.upload_attempts) returns jsonb
language sql security invoker set search_path='' as $$
    select jsonb_build_object('user_id',p_row.user_id,'workspace_id',p_row.workspace_id,
        'document_id',p_row.document_id,'upload_generation',p_row.upload_generation,
        'user_type',p_row.user_type,'document_type',p_row.document_type,'kind',p_row.kind,
        'name',p_row.name,'original_filename',p_row.original_filename);
$$;

create function fingenie.reconcile_journal_attempt(p_row fingenie.upload_attempts) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare v_decision jsonb;
begin
    if p_row.user_id is distinct from fingenie.owner_id() then
        raise sqlstate 'PT404' using message='Upload attempt not found';
    end if;
    perform fingenie.lock_source_upload(p_row.workspace_id);
    if p_row.status='needs_review' or p_row.upload_generation is distinct from
        coalesce((select generation from fingenie.financial_data_state where user_id=fingenie.owner_id()),0) then
        return jsonb_build_object('state','conflict');
    end if;
    if p_row.status='cleaned' then
        if exists(select 1 from fingenie.workspaces where id=p_row.workspace_id)
            or exists(select 1 from fingenie.documents where id=p_row.document_id)
            or exists(select 1 from fingenie.source_objects where name=fingenie.owner_id()::text || '/' || p_row.workspace_id::text || '/' || p_row.document_id::text || '/source.' || p_row.kind)
            or not exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id()
                and workspace_id=p_row.workspace_id and document_id=p_row.document_id) then
            return jsonb_build_object('state','conflict');
        end if;
        return jsonb_build_object('state','absent');
    end if;
    -- A formerly completed record must never trigger destructive reconciliation.
    -- Raising inside this block rolls back any cancellation the old RPC attempted.
    begin
        if p_row.document_type='bank_statement' then
            v_decision := fingenie.begin_upload_recovery(p_row.workspace_id,p_row.document_id,p_row.kind,p_row.expected_json);
        else
            v_decision := fingenie.begin_balance_sheet_recovery(p_row.workspace_id,p_row.document_id,p_row.kind,p_row.expected_json);
        end if;
        if p_row.status='completed' and v_decision->>'state' <> 'completed' then
            raise no_data_found;
        end if;
        return v_decision;
    exception when no_data_found then
        return jsonb_build_object('state','conflict');
    end;
end;
$$;

create function fingenie.guard_upload_attempt() returns trigger
language plpgsql security invoker set search_path='' as $$
declare v_decision jsonb;
begin
    perform fingenie.lock_source_upload(new.workspace_id);
    if new.user_id is distinct from fingenie.owner_id() then
        raise exception using errcode='42501',message='Upload attempt owner mismatch';
    end if;
    if tg_op='INSERT' then
        if new.status <> 'pending' or new.last_error_code is not null or new.receipt is not null
            or new.revision <> 0 or new.upload_generation is distinct from coalesce(
                (select generation from fingenie.financial_data_state where user_id=fingenie.owner_id()),0)
            or exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id() and workspace_id=new.workspace_id)
            or exists(select 1 from fingenie.workspaces where id=new.workspace_id)
            or exists(select 1 from fingenie.documents where id=new.document_id) then
            raise sqlstate 'PT409' using message='Upload journal must precede source writes';
        end if;
        if octet_length(new.expected_json::text) > 16777216
            or new.expected_json->'source_metadata'->>'document_id' is distinct from new.document_id::text
            or (new.document_type='bank_statement' and jsonb_typeof(new.expected_json->'transactions') is distinct from 'array')
            or (new.document_type='balance_sheet' and not (new.expected_json ?& array['assets','liabilities','equity','reporting_date']))
            or new.original_filename ~ '[/\\[:cntrl:]]'
            or lower(right(new.original_filename,length(new.kind)+1)) <> '.' || new.kind
            or btrim(new.name)='' or new.name ~ '[[:cntrl:]]' then
            raise sqlstate 'PT422' using message='Invalid upload journal context';
        end if;
        new.created_at := now();
    else
        if (to_jsonb(new)-array['status','last_error_code','receipt','revision','updated_at'])
            is distinct from (to_jsonb(old)-array['status','last_error_code','receipt','revision','updated_at'])
            or new.revision <> old.revision+1
            or (old.status='needs_review' and new.status <> 'needs_review')
            or (old.status in ('completed','cleaned') and new.status not in (old.status,'needs_review')) then
            raise sqlstate 'PT409' using message='Upload journal context or transition conflicts';
        end if;
        if new.status='completed' then
            v_decision := fingenie.reconcile_journal_attempt(old);
            if v_decision->>'state' <> 'completed' then
                raise sqlstate 'PT409' using message='Saved upload has not been verified';
            end if;
            new.receipt := v_decision->'receipt';
        elsif new.status='cleaned' then
            if exists(select 1 from fingenie.workspaces where id=new.workspace_id)
                or exists(select 1 from fingenie.documents where id=new.document_id)
                or exists(select 1 from fingenie.source_objects where name=fingenie.owner_id()::text || '/' || new.workspace_id::text || '/' || new.document_id::text || '/source.' || new.kind)
                or not exists(select 1 from fingenie.upload_cancellations where user_id=fingenie.owner_id()
                    and workspace_id=new.workspace_id and document_id=new.document_id) then
                raise sqlstate 'PT409' using message='Upload cleanup has not been verified';
            end if;
            new.receipt := null;
        else
            new.receipt := null;
        end if;
    end if;
    new.updated_at := now();
    return new;
end;
$$;

create function fingenie.create_upload_attempt(p_attempt_id uuid,p_context jsonb,p_expected_json jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare v_row fingenie.upload_attempts%rowtype;
begin
    perform fingenie.lock_source_upload((p_context->>'workspace_id')::uuid);
    if p_context->>'user_id' is distinct from fingenie.owner_id()::text or p_attempt_id is null
        or jsonb_typeof(p_context) is distinct from 'object'
        or not (p_context ?& array['user_id','workspace_id','document_id','upload_generation',
            'user_type','document_type','kind','name','original_filename'])
        or exists(select 1 from jsonb_object_keys(p_context) k where k not in
            ('user_id','workspace_id','document_id','upload_generation','user_type','document_type','kind','name','original_filename')) then
        raise sqlstate 'PT422' using message='Invalid upload journal context';
    end if;
    select * into v_row from fingenie.upload_attempts where id=p_attempt_id and user_id=fingenie.owner_id() for update;
    if found then
        if v_row.status <> 'pending' or fingenie.upload_attempt_context(v_row) is distinct from p_context
            or v_row.expected_json is distinct from p_expected_json then
            raise sqlstate 'PT409' using message='Upload journal already exists with different state';
        end if;
        return fingenie.upload_attempt_summary(v_row);
    end if;
    insert into fingenie.upload_attempts(id,user_id,workspace_id,document_id,upload_generation,
        user_type,document_type,kind,name,original_filename,expected_json)
    values(p_attempt_id,fingenie.owner_id(),(p_context->>'workspace_id')::uuid,(p_context->>'document_id')::uuid,
        (p_context->>'upload_generation')::bigint,p_context->>'user_type',p_context->>'document_type',
        p_context->>'kind',p_context->>'name',p_context->>'original_filename',p_expected_json)
    returning * into v_row;
    return fingenie.upload_attempt_summary(v_row);
exception when unique_violation then
    raise sqlstate 'PT409' using message='Upload journal identity conflicts';
end;
$$;

create function fingenie.begin_journal_recovery(p_attempt_id uuid,p_revision bigint) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare v_row fingenie.upload_attempts%rowtype;
begin
    perform fingenie.lock_financial_data();
    select * into v_row from fingenie.upload_attempts where id=p_attempt_id and user_id=fingenie.owner_id() for update;
    if not found then raise sqlstate 'PT404' using message='Upload attempt not found'; end if;
    if v_row.revision is distinct from p_revision then
        raise sqlstate 'PT409' using message='Upload attempt changed; read it again';
    end if;
    return fingenie.reconcile_journal_attempt(v_row);
end;
$$;

create function fingenie.list_upload_attempts(p_limit integer default 50,p_offset integer default 0) returns jsonb
language plpgsql security invoker set search_path='' as $$
begin
    perform fingenie.lock_financial_data();
    if p_limit is null or p_offset is null or p_limit < 1 or p_limit > 100 or p_offset < 0 then
        raise sqlstate 'PT422' using message='Invalid upload attempt pagination';
    end if;
    return jsonb_build_object('limit',p_limit,'offset',p_offset,
        'total',(select count(*) from fingenie.upload_attempts where user_id=fingenie.owner_id()),
        'items',coalesce((select jsonb_agg(fingenie.upload_attempt_summary(page.entry)
            order by (page.entry).created_at desc,(page.entry).id desc) from (
            select a as entry from fingenie.upload_attempts a where user_id=fingenie.owner_id()
            order by created_at desc,id desc limit p_limit offset p_offset
        ) page),'[]'::jsonb));
end;
$$;

create function fingenie.settle_upload_attempt(p_attempt_id uuid,p_revision bigint,p_status text,p_error_code text default null) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare v_row fingenie.upload_attempts%rowtype;
begin
    perform fingenie.lock_financial_data();
    select * into v_row from fingenie.upload_attempts where id=p_attempt_id and user_id=fingenie.owner_id() for update;
    if not found then raise sqlstate 'PT404' using message='Upload attempt not found'; end if;
    if v_row.revision is distinct from p_revision then
        raise sqlstate 'PT409' using message='Upload attempt changed; read it again';
    end if;
    update fingenie.upload_attempts set status=p_status,last_error_code=p_error_code,
        revision=revision+1 where id=p_attempt_id returning * into v_row;
    return fingenie.upload_attempt_summary(v_row);
end;
$$;

create function fingenie.cancel_journal_on_data_deletion() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
    perform fingenie.lock_financial_data();
    insert into fingenie.upload_cancellations(user_id,workspace_id,document_id)
        select user_id,workspace_id,document_id from fingenie.upload_attempts where user_id=fingenie.owner_id()
        on conflict(user_id,workspace_id) do nothing;
    return new;
end;
$$;

create function fingenie.purge_journal_on_data_deletion() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
    if new.status='completed' and old.status='pending' then
        perform fingenie.lock_financial_data();
        if exists(select 1 from fingenie.workspaces where user_id=fingenie.owner_id())
            or exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/'))
            or exists(select 1 from fingenie.data_deletion_sources where user_id=fingenie.owner_id() and job_id=new.id and not removed) then
            raise sqlstate 'PT409' using message='Financial deletion has not been verified';
        end if;
        delete from fingenie.upload_attempts where user_id=fingenie.owner_id();
    end if;
    return new;
end;
$$;

create function fingenie.guard_journal_deletion_replay() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
    perform fingenie.lock_financial_data();
    if new.status='completed' and exists(select 1 from fingenie.upload_attempts where user_id=fingenie.owner_id()) then
        raise sqlstate 'PT410' using message='New upload context exists; confirm a new deletion';
    end if;
    return new;
end;
$$;

create function fingenie.reserve_source_upload(
    p_workspace_id uuid,p_document_id uuid,p_user_type text,p_document_type text,
    p_name text,p_original_filename text,p_file_extension text
) returns jsonb language sql security invoker set search_path = '' as $$
    select fingenie.reserve_source_upload_at_generation(p_workspace_id,p_document_id,p_user_type,
        p_document_type,p_name,p_original_filename,p_file_extension,0);
$$;

alter table fingenie.workspaces enable row level security;

alter table fingenie.documents enable row level security;

alter table fingenie.transactions enable row level security;

alter table fingenie.upload_cancellations enable row level security;

alter table fingenie.user_preferences enable row level security;

alter table fingenie.financial_data_state enable row level security;

alter table fingenie.data_deletion_jobs enable row level security;

alter table fingenie.data_deletion_sources enable row level security;

alter table fingenie.upload_attempts enable row level security;

create policy workspaces_select_own on fingenie.workspaces
    for select to fingenie_runtime using (user_id = (select fingenie.owner_id()));

create policy workspaces_insert_own on fingenie.workspaces
    for insert to fingenie_runtime with check (user_id = (select fingenie.owner_id()));

create policy workspaces_update_own on fingenie.workspaces
    for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id()))
    with check (user_id = (select fingenie.owner_id()));

create policy workspaces_delete_own on fingenie.workspaces
    for delete to fingenie_runtime using (user_id = (select fingenie.owner_id()));

create policy documents_select_own on fingenie.documents
    for select to fingenie_runtime using (
        workspace_id in (select id from fingenie.workspaces where user_id = (select fingenie.owner_id()))
    );

create policy documents_insert_own on fingenie.documents
    for insert to fingenie_runtime with check (
        workspace_id in (select id from fingenie.workspaces where user_id = (select fingenie.owner_id()))
        and split_part(file_path, '/', 1) = (select fingenie.owner_id())::text
    );

create policy documents_update_own on fingenie.documents
    for update to fingenie_runtime using (
        workspace_id in (select id from fingenie.workspaces where user_id = (select fingenie.owner_id()))
    ) with check (
        workspace_id in (select id from fingenie.workspaces where user_id = (select fingenie.owner_id()))
        and split_part(file_path, '/', 1) = (select fingenie.owner_id())::text
    );

create policy documents_delete_own on fingenie.documents
    for delete to fingenie_runtime using (
        workspace_id in (select id from fingenie.workspaces where user_id = (select fingenie.owner_id()))
    );

create policy transactions_select_own on fingenie.transactions
    for select to fingenie_runtime using (
        document_id in (
            select d.id from fingenie.documents d
            join fingenie.workspaces w on w.id = d.workspace_id
            where w.user_id = (select fingenie.owner_id())
        )
    );

create policy transactions_insert_own on fingenie.transactions
    for insert to fingenie_runtime with check (
        document_id in (
            select d.id from fingenie.documents d
            join fingenie.workspaces w on w.id = d.workspace_id
            where w.user_id = (select fingenie.owner_id())
        )
    );

create policy transactions_update_own on fingenie.transactions
    for update to fingenie_runtime using (
        document_id in (
            select d.id from fingenie.documents d
            join fingenie.workspaces w on w.id = d.workspace_id
            where w.user_id = (select fingenie.owner_id())
        )
    ) with check (
        document_id in (
            select d.id from fingenie.documents d
            join fingenie.workspaces w on w.id = d.workspace_id
            where w.user_id = (select fingenie.owner_id())
        )
    );

create policy transactions_delete_own on fingenie.transactions
    for delete to fingenie_runtime using (
        document_id in (
            select d.id from fingenie.documents d
            join fingenie.workspaces w on w.id = d.workspace_id
            where w.user_id = (select fingenie.owner_id())
        )
    );

create policy cancellations_select_own on fingenie.upload_cancellations
    for select to fingenie_runtime using (user_id = (select fingenie.owner_id()));

create policy cancellations_insert_own on fingenie.upload_cancellations
    for insert to fingenie_runtime with check (user_id = (select fingenie.owner_id()));

create policy preferences_select on fingenie.user_preferences for select to fingenie_runtime
    using (user_id = (select fingenie.owner_id()));

create policy preferences_insert on fingenie.user_preferences for insert to fingenie_runtime
    with check (user_id = (select fingenie.owner_id()));

create policy preferences_update on fingenie.user_preferences for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id())) with check (user_id = (select fingenie.owner_id()));

create policy data_state_select on fingenie.financial_data_state for select to fingenie_runtime
    using (user_id = (select fingenie.owner_id()));

create policy data_state_insert on fingenie.financial_data_state for insert to fingenie_runtime
    with check (user_id = (select fingenie.owner_id()));

create policy data_state_update on fingenie.financial_data_state for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id())) with check (user_id = (select fingenie.owner_id()));

create policy deletion_jobs_select on fingenie.data_deletion_jobs for select to fingenie_runtime
    using (user_id = (select fingenie.owner_id()));

create policy deletion_jobs_insert on fingenie.data_deletion_jobs for insert to fingenie_runtime
    with check (user_id = (select fingenie.owner_id()) and status = 'pending');

create policy deletion_jobs_update on fingenie.data_deletion_jobs for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id())) with check (user_id = (select fingenie.owner_id()));

create policy deletion_sources_select on fingenie.data_deletion_sources for select to fingenie_runtime
    using (user_id = (select fingenie.owner_id()));

create policy deletion_sources_insert on fingenie.data_deletion_sources for insert to fingenie_runtime
    with check (user_id = (select fingenie.owner_id()) and not removed and exists (
        select 1 from fingenie.data_deletion_jobs j where j.user_id = fingenie.owner_id()
            and j.id = job_id and j.status = 'pending'));

create policy deletion_sources_update on fingenie.data_deletion_sources for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id())) with check (user_id = (select fingenie.owner_id()));

create policy deletion_sources_delete on fingenie.data_deletion_sources for delete to fingenie_runtime
    using (user_id = (select fingenie.owner_id()) and removed);

create policy attempts_select on fingenie.upload_attempts for select to fingenie_runtime
    using (user_id = (select fingenie.owner_id()));

create policy attempts_insert on fingenie.upload_attempts for insert to fingenie_runtime
    with check (user_id = (select fingenie.owner_id()));

create policy attempts_update on fingenie.upload_attempts for update to fingenie_runtime
    using (user_id = (select fingenie.owner_id())) with check (user_id = (select fingenie.owner_id()));

create policy attempts_delete on fingenie.upload_attempts for delete to fingenie_runtime
    using (user_id = (select fingenie.owner_id()) and exists (
        select 1 from fingenie.data_deletion_jobs where user_id=fingenie.owner_id() and status='pending'
    ) and not exists(select 1 from fingenie.workspaces where user_id=fingenie.owner_id())
      and not exists(select 1 from fingenie.source_objects where starts_with(name,fingenie.owner_id()::text || '/')));

create trigger lock_data_deletion_insert before insert on fingenie.data_deletion_jobs
    for each row execute function fingenie.initialize_financial_data_deletion();

create trigger initialize_data_deletion_insert after insert on fingenie.data_deletion_jobs
    for each row execute function fingenie.initialize_financial_data_deletion();

create trigger guard_upload_generation before update on fingenie.financial_data_state
    for each row execute function fingenie.guard_deletion_evidence();

create trigger guard_deletion_job before update on fingenie.data_deletion_jobs
    for each row execute function fingenie.guard_deletion_evidence();

create trigger guard_deletion_source before update on fingenie.data_deletion_sources
    for each row execute function fingenie.guard_deletion_evidence();

create trigger guard_upload_attempt before insert or update on fingenie.upload_attempts
    for each row execute function fingenie.guard_upload_attempt();

create trigger cancel_journal_on_data_deletion after insert on fingenie.data_deletion_jobs
    for each row execute function fingenie.cancel_journal_on_data_deletion();

create trigger aa_purge_upload_journal before update on fingenie.data_deletion_jobs
    for each row execute function fingenie.purge_journal_on_data_deletion();

create trigger guard_journal_deletion_replay before update on fingenie.data_deletion_jobs
    for each row execute function fingenie.guard_journal_deletion_replay();

grant select, insert, update, delete on fingenie.workspaces, fingenie.documents, fingenie.transactions
    to fingenie_runtime;

grant select, insert on fingenie.upload_cancellations to fingenie_runtime;

grant select,insert on fingenie.user_preferences,fingenie.financial_data_state,
    fingenie.data_deletion_jobs,fingenie.data_deletion_sources to fingenie_runtime;

grant update(default_currency,theme) on fingenie.user_preferences to fingenie_runtime;

grant update(generation) on fingenie.financial_data_state to fingenie_runtime;

grant update(status,completed_at) on fingenie.data_deletion_jobs to fingenie_runtime;

grant update(removed),delete on fingenie.data_deletion_sources to fingenie_runtime;

grant select,insert on fingenie.upload_attempts to fingenie_runtime;

grant update(status,last_error_code,receipt,revision,updated_at),delete
    on fingenie.upload_attempts to fingenie_runtime;

create policy objects_read on fingenie.source_objects for select to fingenie_runtime
    using (user_id = fingenie.owner_id());
create policy objects_insert on fingenie.source_objects for insert to fingenie_runtime
    with check (user_id = fingenie.owner_id() and fingenie.can_insert_source_object(name));
create policy objects_remove on fingenie.source_objects for delete to fingenie_runtime
    using (user_id = fingenie.owner_id());
revoke all on all functions in schema fingenie from public;
grant execute on all functions in schema fingenie to fingenie_runtime;
