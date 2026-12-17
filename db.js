const { Pool } = require('pg');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

// SSL: явное DATABASE_SSL=true/false главнее. Если не задано — определяем сами:
// внутренний адрес Render (host без точки) и localhost — без SSL, внешние базы (Neon, Supabase и т.п.) — с SSL.
function needSsl() {
  const flag = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  try {
    const host = new URL(process.env.DATABASE_URL).hostname;
    return host.includes('.') && host !== 'localhost' && host !== '127.0.0.1';
  } catch {
    return false;
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: needSsl() ? { rejectUnauthorized: false } : false,
  max: 5,
});
// Без этого обработчика обрыв соединения с базой роняет весь процесс.
pool.on('error', e => console.error('Database pool error:', e.message));
module.exports = pool;
