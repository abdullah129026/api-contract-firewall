-- API Contract Firewall — Postgres schema (Supabase, free tier).
--
-- Apply it in the Supabase dashboard: SQL editor → paste this file → run.
-- Everything talks to Postgres through the service_role key (Worker secret
-- and dashboard env var). No client ever connects directly. RLS is enabled
-- with no policies and anon/authenticated are revoked (bottom of file):
-- service_role bypasses RLS, everyone else is denied. Single-admin system,
-- no per-tenant rows, so deny-all is the correct policy set.

-- One row per API the user points at the proxy.
create table services (
  id uuid primary key default gen_random_uuid(),
  name text not null unique, -- ingest routes samples by name; duplicates misattribute
  origin text not null,
  created_at timestamptz not null default now()
);

-- API keys. Only the sha256 hash is stored; the plaintext key is shown
-- once at issuance and never again.
create table api_keys (
  key_hash text primary key,
  service_id uuid not null references services(id) on delete cascade,
  label text not null default 'default',
  created_at timestamptz not null default now()
);
create index api_keys_service_id_idx on api_keys(service_id);

-- One row per (service, method, path template). Holds the learning state:
-- LEARNING until 100 samples or a human confirms the contract, then
-- ENFORCING. Breaking violations are only emitted while ENFORCING.
create table endpoints (
  id uuid primary key default gen_random_uuid(),
  service_id uuid not null references services(id) on delete cascade,
  method text not null,
  path_template text not null,
  state text not null default 'LEARNING'
    check (state in ('LEARNING', 'ENFORCING')),
  sample_count integer not null default 0,
  human_confirmed boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (service_id, method, path_template)
);
create index endpoints_service_id_idx on endpoints(service_id);

-- Masked samples shipped by the proxy. Short retention (7 days); the
-- analyzer tick deletes older rows. Bodies are already PII-masked by the
-- proxy before they arrive here.
create table samples (
  id bigint generated always as identity primary key,
  endpoint_id uuid not null references endpoints(id) on delete cascade,
  status integer not null,
  duration_ms integer not null,
  proxy_ms integer not null,
  body jsonb,
  body_truncated boolean not null default false,
  sampled_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index samples_endpoint_id_sampled_at_idx on samples(endpoint_id, sampled_at desc);

-- Learned schemas. A new row is created only when the endpoint transitions
-- to ENFORCING (version 1, marked as the baseline), on a confirmed
-- breaking/warning diff (source 'detected', not the baseline), or on human
-- approve. Never on raw sample variance.
create table schema_versions (
  id uuid primary key default gen_random_uuid(),
  endpoint_id uuid not null references endpoints(id) on delete cascade,
  version integer not null,
  schema jsonb not null,
  is_baseline boolean not null default false,
  source text not null default 'learning'
    check (source in ('learning', 'human', 'detected')),
  created_at timestamptz not null default now(),
  unique (endpoint_id, version)
);
create index schema_versions_endpoint_id_idx on schema_versions(endpoint_id);

-- Detected contract breaks. One open row per distinct change; repeat
-- sightings bump occurrence_count and last_seen_at instead of inserting.
-- Triage moves a row to approved or false_positive; a later recurrence
-- then opens a fresh row.
create table violations (
  id uuid primary key default gen_random_uuid(),
  endpoint_id uuid not null references endpoints(id) on delete cascade,
  severity text not null check (severity in ('breaking', 'warning')),
  kind text not null,
  field_path text not null,
  summary text not null,
  detail jsonb not null default '{}',
  status text not null default 'open'
    check (status in ('open', 'approved', 'false_positive')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  occurrence_count integer not null default 1
);
create index violations_endpoint_id_idx on violations(endpoint_id);
create index violations_open_idx on violations(endpoint_id) where status = 'open';
create unique index violations_open_dedupe_idx
  on violations(endpoint_id, severity, kind, field_path) where status = 'open';

-- CI gate evaluations: one row per GET /api/gate call (pass or blocked).
-- Rendered as the evaluation history on the gate screen.
create table gate_evaluations (
  id bigint generated always as identity primary key,
  service_id uuid not null references services(id) on delete cascade,
  decision text not null check (decision in ('pass', 'blocked')),
  open_breaking integer not null default 0,
  evaluated_at timestamptz not null default now()
);
create index gate_evaluations_service_idx on gate_evaluations(service_id, evaluated_at desc);

-- Landing page waitlist (was migration 0004). One row per email;
-- duplicates are rejected by the unique constraint and the API answers
-- "already on the list".
create table waitlist (
  id bigint generated always as identity primary key,
  email text not null unique,
  created_at timestamptz not null default now()
);

-- Ingest concurrency hardening (was migration 0005). Bursts of traffic
-- produce many concurrent POSTs to /api/ingest; a read-modify-write
-- counter bump loses increments when requests overlap, so the bump is a
-- single atomic UPDATE behind an RPC the dashboard calls.
create or replace function public.bump_endpoint_sample_count(p_endpoint_id uuid)
returns public.endpoints
language sql
as $$
  update public.endpoints
    set sample_count = sample_count + 1,
        last_seen_at = now()
    where id = p_endpoint_id
  returning endpoints.*;
$$;
revoke execute on function public.bump_endpoint_sample_count(uuid)
  from public, anon, authenticated;
grant execute on function public.bump_endpoint_sample_count(uuid) to service_role;

-- Explicit minimal grants: service_role bypasses RLS but not grants, and
-- Supabase stops auto-granting on new public tables for existing projects
-- on 2026-10-30. A missing grant fails with 42501. Never GRANT ALL to
-- anon or authenticated.
grant select, insert, update, delete on public.services to service_role;
grant select, insert, update, delete on public.api_keys to service_role;
grant select, insert, update, delete on public.endpoints to service_role;
grant select, insert, update, delete on public.samples to service_role;
grant select, insert, update, delete on public.schema_versions to service_role;
grant select, insert, update, delete on public.violations to service_role;
grant select, insert, update, delete on public.gate_evaluations to service_role;
grant insert on public.waitlist to service_role;

-- Lockdown (was migration 0006): RLS on, no policies, anon/authenticated
-- revoked, function EXECUTE taken back from PUBLIC.
alter table public.services enable row level security;
alter table public.api_keys enable row level security;
alter table public.endpoints enable row level security;
alter table public.samples enable row level security;
alter table public.schema_versions enable row level security;
alter table public.violations enable row level security;
alter table public.gate_evaluations enable row level security;
alter table public.waitlist enable row level security;

revoke all on public.services from anon, authenticated;
revoke all on public.api_keys from anon, authenticated;
revoke all on public.endpoints from anon, authenticated;
revoke all on public.samples from anon, authenticated;
revoke all on public.schema_versions from anon, authenticated;
revoke all on public.violations from anon, authenticated;
revoke all on public.gate_evaluations from anon, authenticated;
revoke all on public.waitlist from anon, authenticated;

-- Functions are executable by PUBLIC by default in Postgres, which made
-- bump_endpoint_sample_count callable through PostgREST RPC with the
-- anon key (endpoint ids are visible on the public read surface).
revoke execute on function public.bump_endpoint_sample_count(uuid)
  from public, anon, authenticated;
grant execute on function public.bump_endpoint_sample_count(uuid)
  to service_role;


-- Exactly one enforced baseline per endpoint.
create unique index schema_versions_one_baseline_idx
  on public.schema_versions (endpoint_id) where is_baseline;

-- Atomic violation upsert + atomic triage (was migration 0006; see that
-- file for why). EXECUTE is service_role only.
create or replace function public.upsert_violation(
  p_endpoint_id uuid,
  p_severity text,
  p_kind text,
  p_field_path text,
  p_summary text,
  p_detail jsonb
)
returns table (created boolean)
language sql
as $$
  insert into public.violations
    (endpoint_id, severity, kind, field_path, summary, detail, status)
  values
    (p_endpoint_id, p_severity, p_kind, p_field_path, p_summary,
     coalesce(p_detail, '{}'::jsonb), 'open')
  on conflict (endpoint_id, severity, kind, field_path) where status = 'open'
  do update set
    occurrence_count = public.violations.occurrence_count + 1,
    last_seen_at = now()
  returning (xmax = 0) as created;
$$;
revoke execute on function
  public.upsert_violation(uuid, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function
  public.upsert_violation(uuid, text, text, text, text, jsonb)
  to service_role;

-- ---------------------------------------------------------------------
-- 3. Atomic triage: status transition + baseline promote/restore + undo
-- bookkeeping in one transaction, row-locked. Before this, approving a
-- violation was four separate writes (demote, promote, merge detail,
-- set status) and a concurrent dismiss or a mid-sequence failure could
-- leave the baseline promoted under a dismissed violation, or a decided
-- violation whose baseline never moved.
-- Returns the new status, no row when the violation does not exist, and
-- raises 'invalid_transition' for a move the state machine forbids
-- (mirrors dashboard/lib/triage.js).
-- ---------------------------------------------------------------------
create or replace function public.triage_violation(
  p_violation_id uuid,
  p_target text
)
returns table (status text)
language plpgsql
as $$
declare
  v public.violations%rowtype;
  latest integer;
  prev integer;
begin
  select * into v
    from public.violations
   where id = p_violation_id
     for update;
  if not found then
    return;
  end if;

  if not (
    (v.status = 'open' and p_target in ('approved', 'false_positive'))
    or (v.status in ('approved', 'false_positive') and p_target = 'open')
  ) then
    raise exception 'invalid_transition';
  end if;

  if v.status = 'open' and p_target = 'approved' then
    -- Promote the newest observed shape; remember what it replaced so
    -- reopening (undo) can restore it.
    select max(version) into latest
      from public.schema_versions
     where endpoint_id = v.endpoint_id;
    if latest is not null then
      select version into prev
        from public.schema_versions
       where endpoint_id = v.endpoint_id and is_baseline;
      update public.schema_versions
         set is_baseline = false
       where endpoint_id = v.endpoint_id
         and is_baseline
         and version <> latest;
      update public.schema_versions
         set is_baseline = true, source = 'human'
       where endpoint_id = v.endpoint_id and version = latest;
      update public.violations
         set detail = coalesce(detail, '{}'::jsonb)
                      || jsonb_build_object('previous_baseline', prev)
       where id = v.id;
    end if;
  elsif v.status = 'approved' and p_target = 'open' then
    prev := nullif(v.detail ->> 'previous_baseline', '')::integer;
    if prev is not null and exists (
      select 1 from public.schema_versions
       where endpoint_id = v.endpoint_id and version = prev
    ) then
      update public.schema_versions
         set is_baseline = false
       where endpoint_id = v.endpoint_id
         and is_baseline
         and version <> prev;
      update public.schema_versions
         set is_baseline = true, source = 'human'
       where endpoint_id = v.endpoint_id and version = prev;
    end if;
  end if;

  update public.violations
     set status = p_target, last_seen_at = now()
   where id = v.id;
  return query select p_target;
end;
$$;
revoke execute on function public.triage_violation(uuid, text)
  from public, anon, authenticated;
grant execute on function public.triage_violation(uuid, text)
  to service_role;

