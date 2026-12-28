import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { seed } from './seed.js';
import { createApp, openDb } from './server.js';

const YEAR = { from: '2026-01-01', to: '2026-12-31' };
let dir, file, tokens, app, url, db, auditFile;

const listen = (a) => new Promise((ok) => a.listen(0, '127.0.0.1', () => ok(new URL(`http://127.0.0.1:${a.address().port}/mcp`))));
const auditLog = () => readFileSync(auditFile, 'utf8').trim().split('\n').map(JSON.parse);
async function call(who, name, args = {}, to = url) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(to, { requestInit: { headers: { authorization: `Bearer ${tokens[who]}` } } }));
  const r = await client.callTool({ name, arguments: args });
  await client.close();
  const text = r.content[0].text;
  return r.isError ? { error: text } : JSON.parse(text);
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sql-mcp-'));
  ({ file, tokens } = seed(dir));
  auditFile = join(dir, 'audit.jsonl');
  app = createApp({ dbFile: file, auditFile });
  url = await listen(app);
  db = openDb(file);
});
after(() => { app.close(); db.close(); rmSync(dir, { recursive: true }); });

test('the database connection itself refuses writes', () => {
  for (const sql of ['DELETE FROM orders', "UPDATE users SET role='director'", 'DROP TABLE orders', 'CREATE TABLE x (a)']) {
    assert.throws(() => db.exec(sql), /readonly/, sql);
  }
});

test('no token or a wrong token gets 401 and is logged', async () => {
  for (const headers of [{}, { authorization: 'Bearer nope' }, { authorization: "Bearer '--" }]) {
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 401);
  }
  assert.equal(auditLog().filter((e) => e.status === 'unauthenticated').length, 3);
});

test('totals match an independent query, and one order in two categories counts once', async () => {
  const r = await call('dana', 'sales_summary', { ...YEAR, group_by: 'category' });
  // Invoices are written once per completed order, so they are a separate source for the same totals.
  const inv = db.prepare('SELECT COUNT(*) AS n, SUM(amount_cents) AS cents FROM invoices').get();
  assert.equal(r.total.orders, inv.n);
  assert.equal(r.total.revenue, inv.cents / 100);
  assert.ok(r.rows.reduce((a, x) => a + x.orders, 0) > r.total.orders);
  assert.ok(r.total.gross_margin > 0);
});

test('a rep sees only their own customers and never the margin', async () => {
  const args = { ...YEAR, group_by: 'rep' };
  const [all, rosa, tom] = [await call('dana', 'sales_summary', args), await call('rosa', 'sales_summary', args), await call('tom', 'sales_summary', args)];
  assert.deepEqual(rosa.rows.map((r) => r.rep), ['Rosa Lind']);
  assert.equal(Math.round((rosa.total.revenue + tom.total.revenue) * 100), Math.round(all.total.revenue * 100));
  assert.ok(!JSON.stringify(rosa).includes('margin'));
  assert.match(rosa.scope, /not the whole company/);
  assert.equal((await call('tom', 'find_customer', { name: 'Bluebird' })).rows.length, 0);
  assert.equal((await call('rosa', 'find_customer', { name: 'Bluebird' })).rows.length, 2);
  const od = await Promise.all(['dana', 'rosa', 'tom'].map((u) => call(u, 'overdue_invoices', { limit: 1 })));
  assert.equal(od[0].total_invoices, od[1].total_invoices + od[2].total_invoices);
  assert.ok(od[0].total_invoices > 1 && od[0].showing === 1);
});

test('overdue balance per customer adds up to the total', async () => {
  const r = await call('dana', 'overdue_invoices', { limit: 50 });
  const cents = r.top_customers.map((c) => Math.round(c.balance * 100));
  assert.equal(cents.reduce((a, b) => a + b, 0), Math.round(r.total_balance * 100));
  assert.deepEqual(cents, [...cents].sort((a, b) => b - a));
});

test('a forbidden tool is refused and logged', async () => {
  assert.match((await call('wes', 'sales_summary', { ...YEAR, group_by: 'month' })).error, /Not allowed/);
  assert.ok((await call('wes', 'low_stock')).rows.length > 0);
  assert.ok(auditLog().some((e) => e.user === 'Wes Harlan' && e.tool === 'sales_summary' && e.status === 'denied'));
});

test('hostile input is treated as text or rejected', async () => {
  for (const name of ["' OR 1=1 --", '%%', '__', "x'; DROP TABLE orders; --"]) {
    assert.equal((await call('dana', 'find_customer', { name })).rows.length, 0, name);
  }
  assert.ok((await call('dana', 'sales_summary', { ...YEAR, group_by: 'c.name; DROP TABLE orders' })).error);
  assert.ok((await call('dana', 'sales_summary', { from: "2026-01-01' OR '1'='1", to: '2026-12-31', group_by: 'month' })).error);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 900);
});

test('if the audit log cannot be written, no data is returned', async () => {
  const broken = createApp({ dbFile: file, auditFile: join(dir, 'missing', 'audit.jsonl') });
  const r = await call('dana', 'low_stock', {}, await listen(broken));
  broken.close();
  assert.match(r.error, /^The query failed\. Reference: [0-9a-f-]+$/);
});
