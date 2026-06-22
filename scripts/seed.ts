// WARNING: Seeds test data only. DO NOT use in production.
import { initDb, getDb } from '../src/db';

initDb();
const db = getDb();

db.run(
  `INSERT OR IGNORE INTO upstreams (id, name, \`group\`, base_url, healthy)
   VALUES (?, ?, ?, ?, 1)`,
  ['test-upstream', 'Local Test', 'default', 'http://localhost:11434'],
);

console.log('Seed data inserted (healthy=1).');
