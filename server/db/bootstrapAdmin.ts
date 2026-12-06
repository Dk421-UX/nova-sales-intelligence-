import bcrypt from 'bcryptjs';
import { getDb } from './database.ts';

export function bootstrapInitialAdmin(input: { username: string; email: string; password: string; fullName: string }) {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_ADMIN_BOOTSTRAP !== 'true') {
    throw new Error('Production administrator bootstrap requires ALLOW_ADMIN_BOOTSTRAP=true for this one-time operation.');
  }
  if (input.password.length < 14) throw new Error('Administrator password must be at least 14 characters.');
  const db = getDb();
  const existing = db.prepare("SELECT id FROM users WHERE role = 'ADMIN' AND is_active = 1 LIMIT 1").get();
  if (existing) throw new Error('An active administrator already exists; bootstrap is one-time only.');
  const now = new Date().toISOString();
  const id = `usr_admin_${Date.now()}`;
  db.prepare('INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
    .run(id, input.username, input.email.toLowerCase(), bcrypt.hashSync(input.password, 12), input.fullName, 'ADMIN', now, now);
  return { id, username: input.username, email: input.email.toLowerCase() };
}
