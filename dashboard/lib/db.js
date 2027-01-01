// Minimal Supabase client over PostgREST (plain fetch, no dependency).
//
// Only the queries the MVP needs. Every method takes and returns plain
// JSON. Errors throw with the Supabase status and a short body excerpt so
// the caller can log them; ingest failures must never leak details to the
// proxy.

'use strict';

import { transitionAllowed, baselineEffect } from './triage.js';

export function createDb({ url, serviceKey }) {
  if (!url || !serviceKey) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY are required');
  const base = url.replace(/\/$/, '');

  async function req(path, { method = 'GET', body, prefer } = {}) {
    const res = await fetch(`${base}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'content-type': 'application/json',
        ...(prefer ? { Prefer: prefer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`supabase ${res.status}: ${text.slice(0, 200)}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  // PostgREST caps every response at 1000 rows (Supabase max-rows), so a
  // plain select silently truncates past that. Page with limit/offset
  // until a short page comes back. Callers must order by something
  // unique (or add a unique tiebreaker), or pages can skip and repeat
  // rows that tie.
  const PAGE = 1000;
  async function reqAll(path) {
    const rows = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await req(`${path}&limit=${PAGE}&offset=${offset}`);
      rows.push(...page);
      if (page.length < PAGE) return rows;
    }
  }

  return {
    // Services and keys
    async getServiceByName(name) {
      const rows = await req(
        `services?name=eq.${encodeURIComponent(name)}&select=id,name,origin`
      );
      return rows[0] || null;
    },
    async getServiceById(id) {
      const rows = await req(
        `services?id=eq.${encodeURIComponent(id)}&select=id,name,origin`
      );
      return rows[0] || null;
    },
    async createService({ name, origin }) {
      const rows = await req('services', {
        method: 'POST',
        prefer: 'return=representation',
        body: { name, origin },
      });
      return rows[0];
    },
    async createApiKey({ keyHash, serviceId, label }) {
      const rows = await req('api_keys', {
        method: 'POST',
        prefer: 'return=representation',
        body: { key_hash: keyHash, service_id: serviceId, label: label || 'default' },
      });
      return rows[0];
    },
    async getKeyWithService(keyHash) {
      const rows = await req(
        `api_keys?key_hash=eq.${encodeURIComponent(keyHash)}` +
          `&select=key_hash,service:services(id,name,origin)`
      );
      return rows[0] || null;
    },

    // Endpoints and learning
    // Get the endpoint row, creating it if needed. One atomic upsert: a
    // separate select-then-insert loses the race when a burst of samples
    // hits a new endpoint and every loser gets a 409 (the sample is then
    // dropped). On conflict only last_seen_at is touched; new rows take
    // the table defaults (LEARNING, sample_count 0).
    async getOrCreateEndpoint({ serviceId, method, pathTemplate }) {
      const rows = await req('endpoints?on_conflict=service_id,method,path_template', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: {
          service_id: serviceId,
          method,
          path_template: pathTemplate,
          last_seen_at: new Date().toISOString(),
        },
      });
      return rows[0];
    },
    // Bump the sample counter and refresh last_seen, returning the row.
    // The counter lives in a Postgres function (migration 0005) because a
    // read-modify-write loses increments under concurrent ingest bursts.
    async bumpEndpointSampleCount(endpointId) {
      try {
        const row = await req('rpc/bump_endpoint_sample_count', {
          method: 'POST',
          prefer: 'return=representation',
          body: { p_endpoint_id: endpointId },
        });
        return Array.isArray(row) ? row[0] : row;
      } catch (err) {
        if (!/^supabase 404/.test(err.message)) throw err;
        // Migration 0005 is a human step (Supabase SQL editor) and may not
        // be applied yet. Fall back to read-modify-write until it lands;
        // under concurrency this can undercount, but nothing is dropped.
        const current = (
          await req(`endpoints?id=eq.${endpointId}&select=id,state,sample_count,human_confirmed`)
        )[0];
        const bumped = await req(
          `endpoints?id=eq.${endpointId}&select=id,state,sample_count,human_confirmed`,
          {
            method: 'PATCH',
            prefer: 'return=representation',
            body: {
              sample_count: current.sample_count + 1,
              last_seen_at: new Date().toISOString(),
            },
          }
        );
        return bumped[0];
      }
    },
    async setEndpointEnforcing(endpointId) {
      const rows = await req(`endpoints?id=eq.${endpointId}&select=id,state,sample_count,human_confirmed`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: { state: 'ENFORCING' },
      });
      return rows[0];
    },
    async insertSample({ endpointId, status, durationMs, proxyMs, body, bodyTruncated, sampledAt }) {
      await req('samples', {
        method: 'POST',
        body: {
          endpoint_id: endpointId,
          status,
          duration_ms: durationMs,
          proxy_ms: proxyMs,
          body: body === undefined ? null : body,
          body_truncated: !!bodyTruncated,
          sampled_at: sampledAt ? new Date(sampledAt).toISOString() : new Date().toISOString(),
        },
      });
    },
    // Bodies for baseline inference. Only complete 2xx responses count,
    // the same rule drift detection applies: error bodies in the baseline
    // dilute real fields under the required threshold (removed-field
    // detection then never fires) and a mostly-error learning window
    // would baseline the error shape itself.
    async getSampleBodies(endpointId, limit) {
      const rows = await req(
        `samples?endpoint_id=eq.${endpointId}&select=body` +
          '&status=gte.200&status=lt.300&body_truncated=is.false&body=not.is.null' +
          `&order=sampled_at.asc,id.asc&limit=${limit}`
      );
      return rows.map((r) => r.body).filter((b) => b !== null && b !== undefined);
    },
    async insertSchemaVersion({ endpointId, version, schema, isBaseline, source }) {
      const rows = await req('schema_versions', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          endpoint_id: endpointId,
          version,
          schema,
          is_baseline: !!isBaseline,
          source: source || 'learning',
        },
      });
      return rows[0];
    },
    // The enforced baseline for an endpoint (null until it exists).
    async getBaselineSchemaVersion(endpointId) {
      const rows = await req(
        `schema_versions?endpoint_id=eq.${endpointId}` +
          `&is_baseline=is.true&select=version,schema&order=version.desc&limit=1`
      );
      return rows[0] || null;
    },
    async getMaxSchemaVersion(endpointId) {
      const rows = await req(
        `schema_versions?endpoint_id=eq.${endpointId}` +
          `&select=version&order=version.desc&limit=1`
      );
      return rows.length ? rows[0].version : 0;
    },
    // Record a detected change. An open row for the same
    // (endpoint, severity, kind, field) just gets its count bumped; a new
    // distinct change inserts a row. Returns { created }.
    async upsertViolation({ endpointId, severity, kind, fieldPath, summary, detail }) {
      try {
        // Atomic insert-or-bump (migration 0006): the read-modify-write
        // below loses occurrence_count increments when two samples sight
        // the same diff concurrently.
        const rows = await req('rpc/upsert_violation', {
          method: 'POST',
          prefer: 'return=representation',
          body: {
            p_endpoint_id: endpointId,
            p_severity: severity,
            p_kind: kind,
            p_field_path: fieldPath,
            p_summary: summary,
            p_detail: detail || {},
          },
        });
        const row = Array.isArray(rows) ? rows[0] : rows;
        return { created: !!(row && row.created) };
      } catch (err) {
        if (!/^supabase 404/.test(err.message)) throw err;
        // Migration 0006 not applied yet: fall through to the old path.
        // The open-row dedupe index still prevents duplicate rows; only
        // the counter can undercount under concurrency.
      }
      const open = await req(
        `violations?endpoint_id=eq.${endpointId}` +
          `&severity=eq.${encodeURIComponent(severity)}` +
          `&kind=eq.${encodeURIComponent(kind)}` +
          `&field_path=eq.${encodeURIComponent(fieldPath)}` +
          `&status=eq.open&select=id,occurrence_count`
      );
      if (open[0]) {
        await req(`violations?id=eq.${open[0].id}`, {
          method: 'PATCH',
          body: {
            occurrence_count: open[0].occurrence_count + 1,
            last_seen_at: new Date().toISOString(),
          },
        });
        return { created: false };
      }
      await req('violations', {
        method: 'POST',
        body: {
          endpoint_id: endpointId,
          severity,
          kind,
          field_path: fieldPath,
          summary,
          detail: detail || {},
          status: 'open',
        },
      });
      return { created: true };
    },
    // ---- Triage and detail reads ----

    async getEndpointById(id) {
      const rows = await req(
        `endpoints?id=eq.${encodeURIComponent(id)}` +
          `&select=id,method,path_template,state,sample_count,last_seen_at,service_id,` +
          `service:services(id,name)`
      );
      return rows[0] || null;
    },
    // Schema versions for the endpoint timeline, newest first.
    async listSchemaVersions(endpointId) {
      return reqAll(
        `schema_versions?endpoint_id=eq.${encodeURIComponent(endpointId)}` +
          `&select=version,schema,is_baseline,source,created_at&order=version.desc`
      );
    },
    // Violation stream. Filters are optional: status, severity,
    // endpointId, q (matches the field path or the summary).
    async listViolations({ status, severity, endpointId, q, limit = 200 } = {}) {
      let path =
        'violations?select=id,endpoint_id,severity,kind,field_path,summary,detail,' +
        'status,first_seen_at,last_seen_at,occurrence_count,' +
        'endpoint:endpoints(id,method,path_template,service_id,service:services(id,name))';
      const filters = [];
      if (status) filters.push(`status=eq.${encodeURIComponent(status)}`);
      if (severity) filters.push(`severity=eq.${encodeURIComponent(severity)}`);
      if (endpointId) filters.push(`endpoint_id=eq.${encodeURIComponent(endpointId)}`);
      if (q) {
        // The ilike pattern sits inside an or=(...) clause, so q cannot
        // carry the clause's own punctuation.
        const safe = q.replace(/[(),]/g, '').replace(/[%_\\]/g, '\\$&');
        const pat = `*${encodeURIComponent(safe)}*`;
        filters.push(`or=(field_path.ilike.${pat},summary.ilike.${pat})`);
      }
      if (filters.length) path += `&${filters.join('&')}`;
      path += '&order=last_seen_at.desc,id.asc';
      path += `&limit=${Math.max(1, Math.min(1000, limit))}`;
      return req(path);
    },
    async getViolation(id) {
      const rows = await req(
        `violations?id=eq.${encodeURIComponent(id)}` +
          `&select=id,endpoint_id,severity,kind,field_path,summary,detail,` +
          `status,first_seen_at,last_seen_at,occurrence_count,` +
          `endpoint:endpoints(id,method,path_template,service_id,service:services(id,name))`
      );
      return rows[0] || null;
    },
    // With `from`, the update only lands if the row is still in that
    // status: a conditional claim, so two concurrent triage actions
    // cannot both apply. Returns null when the claim was lost.
    async setViolationStatus(id, status, from) {
      const claim = from ? `&status=eq.${encodeURIComponent(from)}` : '';
      const rows = await req(`violations?id=eq.${encodeURIComponent(id)}${claim}&select=id,status`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: { status, last_seen_at: new Date().toISOString() },
      });
      return rows[0] || null;
    },
    // Merge extra keys into the violation's detail jsonb (read first, then
    // write the union back; violations are not hot).
    async mergeViolationDetail(id, extra) {
      const v = await this.getViolation(id);
      const detail = { ...(v.detail || {}), ...extra };
      const rows = await req(`violations?id=eq.${encodeURIComponent(id)}&select=id`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: { detail },
      });
      return rows[0];
    },
    // One triage action, atomically: status transition + baseline
    // promote/restore + undo bookkeeping in a single transaction behind
    // the triage_violation RPC (migration 0006), row-locked so concurrent
    // approve/dismiss cannot interleave. Returns { status }, null when
    // the violation does not exist, throws Error('invalid_transition')
    // when the move is not allowed from the current status.
    async triageViolation(id, target) {
      try {
        const rows = await req('rpc/triage_violation', {
          method: 'POST',
          prefer: 'return=representation',
          body: { p_violation_id: id, p_target: target },
        });
        const row = Array.isArray(rows) ? rows[0] : rows;
        return row ? { status: row.status } : null;
      } catch (err) {
        if (/invalid_transition/.test(err.message)) throw new Error('invalid_transition');
        if (!/^supabase 404/.test(err.message)) throw err;
        // Migration 0006 not applied yet: claim-then-apply fallback below.
      }
      const violation = await this.getViolation(id);
      if (!violation) return null;
      if (!transitionAllowed(violation.status, target)) {
        throw new Error('invalid_transition');
      }
      // Claim the transition first; the loser of a concurrent triage
      // gets null here and applies nothing.
      const claimed = await this.setViolationStatus(id, target, violation.status);
      if (!claimed) throw new Error('invalid_transition');
      try {
        const effect = baselineEffect(violation.status, target);
        if (effect === 'promote_latest') {
          const versions = await this.listSchemaVersions(violation.endpoint_id);
          if (versions[0]) {
            // Record the undo target before promoting, so a failure
            // mid-promote never loses which baseline to restore.
            const current = await this.getBaselineSchemaVersion(violation.endpoint_id);
            await this.mergeViolationDetail(id, {
              previous_baseline: current ? current.version : null,
            });
            await this.rebaseline(violation.endpoint_id, versions[0].version);
          }
        } else if (effect === 'restore') {
          const prev = violation.detail && violation.detail.previous_baseline;
          if (prev) await this.rebaseline(violation.endpoint_id, prev);
        }
      } catch (err) {
        // Roll the claim back so the violation is not left decided with
        // its baseline effect unapplied. Best-effort: if this also
        // fails, the RPC path (migration 0006) is the real fix.
        await this.setViolationStatus(id, violation.status, target).catch(() => null);
        throw err;
      }
      return { status: target };
    },
    // Promote one schema version to the enforced baseline and demote the
    // current one. Returns the promoted version and the id of the baseline
    // it replaced (for the undo path).
    async rebaseline(endpointId, versionId) {
      const enc = encodeURIComponent(endpointId);
      const current = await req(
        `schema_versions?endpoint_id=eq.${enc}&is_baseline=is.true&select=version`
      );
      const previousBaseline = current[0] ? current[0].version : null;
      if (previousBaseline !== null && previousBaseline !== versionId) {
        await req(`schema_versions?endpoint_id=eq.${enc}&version=eq.${previousBaseline}`, {
          method: 'PATCH',
          body: { is_baseline: false },
        });
      }
      const updated = await req(
        `schema_versions?endpoint_id=eq.${enc}&version=eq.${versionId}&select=version`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: { is_baseline: true, source: 'human' },
        }
      );
      return { versionId, previousBaseline, promoted: updated.length > 0 };
    },

    // ---- CI gate ----

    // Append one row per gate evaluation. Best-effort: callers never fail
    // the gate itself because this write failed.
    async insertGateEvaluation({ serviceId, decision, openBreaking }) {
      await req('gate_evaluations', {
        method: 'POST',
        body: {
          service_id: serviceId,
          decision,
          open_breaking: openBreaking,
        },
      });
    },
    // Evaluation history for the gate screen, newest first.
    async listGateEvaluations(serviceId, limit = 20) {
      return req(
        `gate_evaluations?service_id=eq.${encodeURIComponent(serviceId)}` +
          `&select=decision,open_breaking,evaluated_at&order=evaluated_at.desc` +
          `&limit=${Math.max(1, Math.min(100, limit))}`
      );
    },

    // Waitlist signup. The email column is unique; PostgREST answers 409
    // on a duplicate, which is not an error for the user (they are
    // already on the list), so it becomes a status instead of a throw.
    async addToWaitlist(email) {
      try {
        const rows = await req('waitlist', {
          method: 'POST',
          prefer: 'return=representation',
          body: { email },
        });
        return { status: 'joined', row: rows[0] };
      } catch (err) {
        if (/^supabase 409/.test(err.message)) return { status: 'already' };
        throw err;
      }
    },

    // ---- Dashboard shell reads ----

    async listServices() {
      return reqAll('services?select=id,name,origin,created_at&order=created_at.asc,id.asc');
    },
    async getService(id) {
      const rows = await req(
        `services?id=eq.${encodeURIComponent(id)}&select=id,name,origin,created_at`
      );
      return rows[0] || null;
    },
    async listEndpointsByService(serviceId) {
      return reqAll(
        `endpoints?service_id=eq.${encodeURIComponent(serviceId)}` +
          `&select=id,method,path_template,state,sample_count,human_confirmed,last_seen_at` +
          `&order=last_seen_at.desc,id.asc`
      );
    },
    // Key hashes only. The plaintext key is shown once at issuance and is
    // never stored, so the setup screen can list keys but not re-display them.
    async listApiKeys(serviceId) {
      return reqAll(
        `api_keys?service_id=eq.${encodeURIComponent(serviceId)}` +
          `&select=key_hash,label,created_at&order=created_at.desc,key_hash.asc`
      );
    },
    // Recent per-request durations for the p95 sparkline, newest first.
    async getLatencySeries(endpointId, limit = 120) {
      const rows = await req(
        `samples?endpoint_id=eq.${encodeURIComponent(endpointId)}` +
          `&select=duration_ms&order=sampled_at.desc&limit=${limit}`
      );
      return rows.map((r) => r.duration_ms);
    },
    // Open breaking violations for one service, scoped server-side to the
    // service's endpoints. The old global query returned an arbitrary
    // capped page of every service's rows and filtered in memory, so past
    // 1000 open breaking rows system-wide this service's rows could be
    // absent entirely and the CI gate false-passed. Endpoint ids go in
    // chunks so the in.() list stays a sane URL length.
    async listOpenBreakingViolations(serviceId) {
      const endpoints = await this.listEndpointsByService(serviceId);
      const rows = [];
      for (let i = 0; i < endpoints.length; i += 100) {
        const ids = endpoints.slice(i, i + 100).map((e) => e.id);
        rows.push(
          ...(await reqAll(
            'violations?select=id,endpoint_id,field_path,summary' +
              `&status=eq.open&severity=eq.breaking&endpoint_id=in.(${ids.join(',')})` +
              '&order=id.asc'
          ))
        );
      }
      return rows;
    },
    // Latest schema change or violation sighting for an endpoint, for the
    // "last change" column. Null when nothing changed yet.
    async getLastChangeAt(endpointId) {
      const enc = encodeURIComponent(endpointId);
      const [versions, violations] = await Promise.all([
        req(`schema_versions?endpoint_id=eq.${enc}&select=created_at&order=created_at.desc&limit=1`),
        req(`violations?endpoint_id=eq.${enc}&select=first_seen_at&order=first_seen_at.desc&limit=1`),
      ]);
      const times = [];
      if (versions[0]) times.push(new Date(versions[0].created_at).getTime());
      if (violations[0]) times.push(new Date(violations[0].first_seen_at).getTime());
      return times.length ? new Date(Math.max(...times)).toISOString() : null;
    },
  };
}

// Returns a db client from env, or null when the env vars are absent. Pages
// and routes use this so a missing DB config renders an empty state
// instead of a 500.
export function dbFromEnv() {
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !serviceKey) return null;
  return createDb({ url, serviceKey });
}
