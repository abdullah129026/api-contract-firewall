// Admin unlock: dashboard writes need ADMIN_TOKEN. Reads stay public.
// The token is exchanged once for an httpOnly cookie; it is never
// stored in the browser beyond this form field.
'use client';

import { useState } from 'react';

export default function AdminUnlock() {
  const [token, setToken] = useState('');
  const [state, setState] = useState('');

  async function submit(e) {
    e.preventDefault();
    setState('');
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await res.json();
      if (!res.ok) {
        setState(data.error || 'request_failed');
        return;
      }
      setToken('');
      setState('unlocked');
    } catch {
      setState('request_failed');
    }
  }

  return (
    <form onSubmit={submit} style={{ marginTop: 16 }}>
      <p className="nav-label">Admin</p>
      <input
        type="password"
        placeholder="Admin token"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        aria-label="Admin token"
        style={{ width: '100%', marginBottom: 6 }}
      />
      <button className="btn" type="submit" disabled={!token}>
        Unlock writes
      </button>
      {state && <p className={state === 'unlocked' ? '' : 'error'}>{state}</p>}
    </form>
  );
}
