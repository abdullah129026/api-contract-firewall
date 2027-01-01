-- 0006_hardening.sql — security + integrity hardening. Apply after 0005.
--
-- Run in the Supabase dashboard SQL editor (same as the earlier
-- migrations). Dashboard code falls back gracefully until this lands
-- (RPC 404 -> old path), so code and migration can ship in either order.
--
-- Order matters if a statement fails partway: the access lockdown runs
-- first, the uniqueness indexes last (they are the ones that can fail on
-- pre-existing duplicate data — see the pre-checks at the bottom).

-- ---------------------------------------------------------------------
-- 1. Lock the database to service_role only.
--
-- Until now no table had row level security enabled and nothing revoked
-- the default grants Supabase gives anon/authenticated on public tables.
-- The app only ever connects with the service_role key (dashboard env,
-- Worker secret), which bypasses RLS. Enabling RLS with no policies and
-- revoking anon/authenticated therefore changes nothing for the app and
-- denies everything to the anon key if it is ever exposed. There are no
-- end-user accounts and no per-tenant rows to write policies for: this
-- is a single-admin system, so deny-all is the correct policy set.
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- 2. Atomic violation upsert: insert-or-bump in one statement, so
-- concurrent sightings of the same diff cannot lose occurrence_count
-- increments to a read-modify-write race. Returns whether the row was
-- newly created (xmax = 0 on a fresh insert).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- 4. Uniqueness the app already assumes.
--
-- One baseline per endpoint: demote duplicates first (keep the highest
-- version, the one getBaselineSchemaVersion already picks), then index.
update public.schema_versions sv
   set is_baseline = false
 where sv.is_baseline
   and sv.version < (
     select max(s2.version)
       from public.schema_versions s2
      where s2.endpoint_id = sv.endpoint_id and s2.is_baseline
   );
create unique index if not exists schema_versions_one_baseline_idx
  on public.schema_versions (endpoint_id) where is_baseline;

-- Service names are the ingest routing key (samples carry the name), so
-- duplicates would misattribute samples. The dashboard checks before
-- inserting, but check-then-insert races; this index is the arbiter.
-- Pre-check for duplicates before running this file:
--   select name, count(*) from public.services group by name having count(*) > 1;
-- If that returns rows, rename/merge them first or this statement fails
-- (everything above it has already applied; re-run just this statement
-- after cleaning up).
create unique index if not exists services_name_key
  on public.services (name);
