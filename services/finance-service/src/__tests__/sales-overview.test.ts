import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Pool } from 'pg';
import { Server } from 'http';

const enterpriseId = randomUUID(), userId = randomUUID(), restaurant = randomUUID();
const other = randomUUID(), foreign = randomUUID(), branch = randomUUID(), guest = randomUUID();
const key = randomUUID();
const owner = { role: 'restaurant_owner', enterpriseId, userId };
const range = 'from=2026-02-01&to=2026-02-03';
async function get(query = range, claims: object | null = owner) {
  return fetch(`${url}/api/finance/reports/sales-overview?${query}`, {
    headers: claims ? { Authorization: `Bearer ${jwt.sign(claims, key)}` } : {},
  });
}
let server: Server, url: string, dir: string, db: Pool;
const postgres = process.env.FF_TEST_PG === '1';
const pgTest = postgres ? test : test.skip;
const migration = (name: string) => join(__dirname, '../../../../database/migrations', name + '.sql');

beforeAll(async () => {
  process.env.JWT_SECRET = key;
  process.env.DATABASE_URL = 'postgresql://localhost:1/test';
  if (postgres) {
    // Только одноразовый кластер, без сети и без подключения к пользовательской БД.
    dir = mkdtempSync(join(tmpdir(), 'ffpg-'));
    execFileSync('initdb', ['-D', dir, '-A', 'trust', '-U', 'fixture', '--no-sync', '-E', 'UTF8', '--locale=C']);
    execFileSync('pg_ctl', ['-D', dir, '-l', join(dir, 'log'), '-o', `-F -k ${dir} -h ''`, '-w', 'start']);
    process.env.DATABASE_URL = `postgresql://fixture@localhost/postgres?host=${encodeURIComponent(dir)}`;
    db = new Pool({ connectionString: process.env.DATABASE_URL });
    const init = readFileSync(join(__dirname, '../../../../database/init/01-init.sql'), 'utf8');
    await db.query(`CREATE TABLE enterprises(id uuid PRIMARY KEY, timezone text, is_active boolean DEFAULT true);
      CREATE TABLE users(id uuid PRIMARY KEY, enterprise_id uuid, first_name text, last_name text,
        role text DEFAULT 'customer', is_active boolean DEFAULT true);
      CREATE TABLE enterprise_users(user_id uuid, enterprise_id uuid, role text, is_active boolean DEFAULT true);
      CREATE TABLE menu_items(id uuid PRIMARY KEY, restaurant_id uuid, enterprise_id uuid, name text); CREATE TABLE addresses(id uuid PRIMARY KEY);
      CREATE TABLE restaurants(id uuid PRIMARY KEY, enterprise_id uuid);
      ${init.match(/CREATE TYPE (?:order_status|payment_status) [^;]+;/g)!.join(' ')}
      CREATE TABLE orders (${init.split('CREATE TABLE orders (')[1].split(');')[0].replace('uuid_generate_v4()', 'gen_random_uuid()')});
      ALTER TABLE orders ADD enterprise_id uuid, ADD order_type varchar(20) DEFAULT 'delivery',
        ADD refunded_amount decimal(12,2) NOT NULL DEFAULT 0;`);
    await db.query(readFileSync(migration('014_financials'), 'utf8'));
    await db.query(`ALTER TYPE order_status ADD VALUE 'completed';
      ALTER TYPE order_status ADD VALUE 'draft';
      ALTER TABLE orders ADD waiter_id uuid;
      ${['order_items','reviews'].map(name => `CREATE TABLE ${name} (` + init.split(`CREATE TABLE ${name} (`)[1]
        .split(');')[0].replace('uuid_generate_v4()', 'gen_random_uuid()') + ');').join(' ')}
      INSERT INTO enterprises VALUES ('${enterpriseId}','Europe/Moscow'), ('${other}','UTC');
      INSERT INTO restaurants VALUES ('${restaurant}','${enterpriseId}'), ('${branch}','${enterpriseId}'), ('${foreign}','${other}');
      INSERT INTO users VALUES ('${userId}','${enterpriseId}','Анна','Иванова','restaurant_owner'),
        ('${guest}','${enterpriseId}','Гость','А','customer');`);
  }
  const app = express();
  app.use('/api/finance', require('../routes/finance.routes').default);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
}, 30000);

afterAll(async () => {
  server?.close();
  server?.closeAllConnections();
  if (server) await require('../routes/finance.routes').financeService.close();
  await db?.end();
  if (dir) {
    if (existsSync(join(dir, 'postmaster.pid'))) execFileSync('pg_ctl', ['-D', dir, '-m', 'fast', '-w', 'stop']);
    rmSync(dir, { recursive: true });
  }
});

test('без JWT нет доступа', async () => {
  expect((await get(range, null)).status).toBe(401);
});

pgTest('менеджер должен иметь активное право именно в этом предприятии', async () => {
  const manager = { ...owner, userId: guest, role: 'customer', enterpriseRole: 'manager' };
  await db.query(`INSERT INTO enterprise_users VALUES ($1,$2,'manager',true), ($1,$3,'manager',false)`,
    [guest, other, enterpriseId]);
  expect((await get(range, manager)).status).toBe(403);
  expect((await get(range + '&restaurantId=' + foreign)).status).toBe(403);
  await db.query('UPDATE enterprise_users SET is_active=true WHERE user_id=$1', [guest]);
  const response = await get('from=2026-01-01&to=2026-04-03', manager);
  expect(response.status).toBe(200);
  expect((await response.json()).days).toHaveLength(93);
});

pgTest('один оплаченный чек — одна продажа; сутки предприятия, сравнение и все срезы', async () => {
  const item = randomUUID(), a = randomUUID(), b = randomUUID();
  await db.query(`INSERT INTO menu_items VALUES ('${item}','${restaurant}','${enterpriseId}','Чай');
    INSERT INTO orders(id,order_number,restaurant_id,enterprise_id,customer_id,waiter_id,status,payment_status,subtotal,total,delivery_fee)
    VALUES ('${a}','1','${restaurant}','${enterpriseId}','${guest}','${userId}','completed','completed',100.25,100.25,0),
           ('${b}','2','${restaurant}','${enterpriseId}','${guest}','${userId}','delivered','completed',50,70,20);
    INSERT INTO order_items(order_id,menu_item_id,quantity,unit_price,subtotal) VALUES
      ('${a}','${item}',2,50,100), ('${a}','${item}',1,0.25,0.25), ('${b}','${item}',1,50,50);
    INSERT INTO reviews(order_id,restaurant_id,rating) VALUES ('${a}','${restaurant}',4), ('${b}','${restaurant}',5);
    INSERT INTO payments(order_id,enterprise_id,amount,payment_method,status,created_at) VALUES
      ('${a}','${enterpriseId}',100.25,'cash','completed','2026-01-31 21:00Z'),
      ('${a}','${enterpriseId}',100.25,'cash','completed','2026-02-01 22:00Z'),
      ('${b}','${enterpriseId}',70,'card','completed','2026-02-03 20:59:59Z');`);
  for (const [point, tenant, time, status, paid, refund] of [
    [restaurant, enterpriseId, '2026-01-28 21:00Z', 'completed','completed',0],
    [restaurant, enterpriseId, '2026-01-28 20:59Z', 'completed','completed',0],
    [restaurant, enterpriseId, '2026-02-03 21:00Z', 'completed','completed',0],
    [restaurant, enterpriseId, '2026-02-02', 'cancelled','completed',0],
    [restaurant, enterpriseId, '2026-02-02', 'completed','pending',0],
    [restaurant, enterpriseId, '2026-02-02', 'completed','completed',1],
    [foreign, other, '2026-02-02', 'completed','completed',0],
    [foreign, enterpriseId, '2026-02-02', 'completed','completed',0],
    [branch, enterpriseId, '2026-02-02', 'completed','completed',0],
  ]) {
    await db.query(`WITH sale AS (INSERT INTO orders(order_number,restaurant_id,enterprise_id,status,payment_status,subtotal,total,refunded_amount)
      VALUES (gen_random_uuid(),$1,$2,$3,'completed',10,10,$4) RETURNING id)
      INSERT INTO payments(order_id,enterprise_id,amount,payment_method,status,created_at)
      SELECT id,$2,10,'cash',$5,$6 FROM sale`, [point, tenant, status, refund, paid, time]);
  }
  const response = await get(range + '&restaurantId=' + restaurant);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    current: { revenue: 170.25, count: 2, avg: 85.13 }, previous: { revenue: 10, count: 1, avg: 10 },
    days: [{ date: '2026-02-01', revenue: 100.25, count: 1, avg: 100.25 },
      { date: '2026-02-02', revenue: 0, count: 0, avg: 0 }, { date: '2026-02-03', revenue: 70, count: 1, avg: 70 }],
    payments: [{ name: 'cash', amount: 100.25 }, { name: 'card', amount: 70 }],
    products: [{ name: 'Чай', qty: 4, amount: 150.25 }], visits: { unique: 1, repeat: 1 },
    staff: [{ name: 'Анна Иванова', amount: 170.25 }], loyalty: { rating: 4.5, count: 2 },
    services: [{ name: 'Доставка', qty: 1, amount: 20 }],
  });
  expect((await (await get()).json()).current.revenue).toBe(180.25);
});


pgTest('обычная касса завершает платёж отдельно; возврат исключает чек целиком', async () => {
  const query = 'from=2025-12-01&to=2025-12-01';
  const id = randomUUID();
  await db.query(`INSERT INTO orders(id,order_number,restaurant_id,enterprise_id,status,subtotal,total)
    VALUES ('${id}','legacy','${restaurant}','${enterpriseId}','confirmed',30,30);
    INSERT INTO payments(order_id,enterprise_id,amount,payment_method,status,created_at)
    VALUES ('${id}','${enterpriseId}',30,'cash','completed','2025-12-01 10:00Z'),
           ('${id}','${other}',30,'card','refunded','2025-12-01 11:00Z');`);
  const report = await (await get(query)).json();
  expect(report.current).toEqual({ revenue: 30, count: 1, avg: 30 });
  expect(report.loyalty).toEqual({ rating: null, count: 0 });
  await db.query(`UPDATE payments SET refund_amount=1 WHERE order_id=$1 AND enterprise_id=$2`, [id, enterpriseId]);
  expect((await (await get(query)).json()).current.count).toBe(0);
  await db.query('UPDATE payments SET refund_amount=0 WHERE order_id=$1', [id]);
  await db.query(`INSERT INTO payments(order_id,enterprise_id,amount,payment_method,status)
    VALUES ($1,$2,30,'cash','refunded')`, [id, enterpriseId]);
  expect((await (await get(query)).json()).current.count).toBe(0);
});

test('нужны управленческая роль и контекст предприятия', async () => {
  expect((await get(range, { ...owner, role: 'cashier' })).status).toBe(403);
  expect((await get(range, { ...owner, enterpriseId: null })).status).toBe(403);
});

test.each(['', 'from=2026-02-29&to=2026-03-01', 'from=2026-2-01&to=2026-02-03',
  'from=2026-02-02&to=2026-02-01', 'from=2026-01-01&to=2026-04-04',
  range + '&restaurantId=bad', range + '&enterpriseId=' + other, range + '&from=2026-02-02',
])('недопустимый фильтр %s', async query => {
  expect((await get(query)).status).toBe(400);
});