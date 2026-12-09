alter table fingenie.documents drop constraint canonical_document_path;
alter table fingenie.documents add constraint canonical_document_path check (
 array_length(string_to_array(file_path,'/'),1)=4 and split_part(file_path,'/',2)=workspace_id::text
 and split_part(file_path,'/',3)=id::text and split_part(file_path,'/',4) in ('source.csv','source.xlsx','source.xls'));
alter table fingenie.upload_attempts drop constraint upload_attempts_kind_check;
alter table fingenie.upload_attempts add constraint upload_attempts_kind_check check
 (kind in ('csv','xlsx') or (kind='xls' and document_type='bank_statement'));

create or replace function fingenie.can_insert_source_object(p_name text) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
    v_parts text[] := string_to_array(p_name, '/');
    v_workspace_id uuid;
    v_document_id uuid;
begin
    if fingenie.owner_id() is null or array_length(v_parts, 1) is distinct from 4
        or v_parts[1] <> fingenie.owner_id()::text
        or v_parts[4] not in ('source.csv', 'source.xlsx', 'source.xls')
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

create or replace function fingenie.begin_upload_recovery(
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
    if p_file_extension is null or p_file_extension not in ('csv','xlsx','xls')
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

create or replace function fingenie.release_failed_upload(p_workspace_id uuid, p_document_id uuid, p_file_extension text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    v_document fingenie.documents%rowtype;
    v_path text;
begin
    perform fingenie.lock_source_upload(p_workspace_id);
    if p_file_extension is null or p_file_extension not in ('csv','xlsx','xls') then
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

create or replace function fingenie.reserve_source_upload_at_generation(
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
    if p_file_extension is null or p_file_extension not in ('csv','xlsx','xls') then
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

create or replace function fingenie.begin_balance_sheet_recovery(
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
    if p_file_extension is null or p_file_extension not in ('csv','xlsx','xls')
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

-- An owner may purge a single attempt after its tombstone and source cleanup.
create policy attempts_delete_cancelled_workspace on fingenie.upload_attempts
for delete to fingenie_runtime using (
 user_id=fingenie.owner_id() and exists (
 select 1 from fingenie.upload_cancellations c where c.user_id=fingenie.owner_id()
 and c.workspace_id=upload_attempts.workspace_id and c.document_id=upload_attempts.document_id)
 and not exists(select 1 from fingenie.documents d where d.id=upload_attempts.document_id)
 and not exists(select 1 from fingenie.source_objects s where starts_with(s.name,
 fingenie.owner_id()::text || '/' || upload_attempts.workspace_id::text || '/')));
