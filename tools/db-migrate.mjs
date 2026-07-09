import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://city_tiles:city_tiles@localhost:5432/city_tiles';

const pool = new Pool({ connectionString: DATABASE_URL });

try {
  const sqlDir = path.join(__dirname, 'sql');
  const files = (await fs.readdir(sqlDir)).filter((file) => file.endsWith('.sql')).sort();

  for (const file of files) {
    const sql = await fs.readFile(path.join(sqlDir, file), 'utf8');
    await pool.query(sql);
    console.log(`[db] applied ${file}`);
  }
} finally {
  await pool.end();
}
