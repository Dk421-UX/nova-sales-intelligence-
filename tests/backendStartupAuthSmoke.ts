import http from 'node:http';
import app from '../server/index.ts';

const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Smoke server did not bind to an ephemeral port.');
const baseUrl = `http://127.0.0.1:${address.port}`;

async function request(path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

try {
  const health = await request('/api/health');
  if (!health.response.ok || health.body?.status === 'error') throw new Error('Liveness endpoint failed.');

  const ready = await request('/api/ready');
  if (!ready.response.ok || ready.body?.status !== 'ready') throw new Error('Readiness endpoint did not report ready.');

  const meta = await request('/api/saas/platform-meta');
  if (!meta.response.ok || meta.body?.success !== true) throw new Error('Platform metadata endpoint failed.');

  const email = `backend-smoke-${Date.now()}@example.test`;
  const password = 'SmokeTestPassword!2026';
  const registered = await request('/api/saas/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password, displayName: 'Backend Smoke User' }),
  });
  if (registered.response.status !== 201 || !registered.body?.token) throw new Error('Synthetic registration failed.');

  const invalid = await request('/api/saas/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier: email, password: 'WrongPassword!2026' }),
  });
  if (invalid.response.status !== 401) throw new Error(`Invalid credentials were not rejected (${invalid.response.status}).`);

  const login = await request('/api/saas/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier: email, password }),
  });
  if (!login.response.ok || !login.body?.token) throw new Error('Valid login failed.');

  const session = await request('/api/saas/auth/me', {
    headers: { Authorization: `Bearer ${login.body.token}` },
  });
  if (!session.response.ok || session.body?.success !== true) throw new Error('Authenticated session request failed.');

  const logout = await request('/api/saas/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${login.body.token}` },
  });
  if (!logout.response.ok || logout.body?.success !== true) throw new Error('Logout failed.');

  console.log('BACKEND AUTH SMOKE: PASS');
} finally {
  await new Promise<void>(resolve => server.close(() => resolve()));
}
