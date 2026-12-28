// MCP server over a company SQL database.
// Three layers: the database is opened read-only, queries are fixed and parameterised (no SQL from the model),
// and every call is checked against the user's role and written to the audit log before any data leaves.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const openDb = (file) => new DatabaseSync(file, { readOnly: true });

const SEES_MARGIN = ['director', 'finance'];
const SALES_ROLES = ['director', 'finance', 'rep'];
const GROUPS = { // whitelist: the model picks a key, never a column
  month: "strftime('%Y-%m', o.order_date)", region: 'c.region', category: 'p.category', rep: 'r.name',
};
const money = (cents) => (cents ?? 0) / 100;
const day = z.iso.date().describe('YYYY-MM-DD');

// Reps only see their own customers. Every query on customer data goes through this.
const scope = (user) => (user.role === 'rep'
  ? { sql: 'AND c.rep_id = ?', params: [user.id], label: `Only customers assigned to ${user.name}, not the whole company` }
  : { sql: '', params: [], label: 'Whole company' });

const TOOLS = {
  sales_summary: {
    roles: SALES_ROLES,
    description: 'Revenue, orders and units for a period, grouped by month, region, category or sales rep.',
    input: { from: day, to: day, group_by: z.enum(Object.keys(GROUPS)) },
    run(db, user, { from, to, group_by }) {
      const s = scope(user);
      const query = (label, tail) => db.prepare(`
        SELECT ${label} AS label, COUNT(DISTINCT o.id) AS orders, SUM(i.qty) AS units,
          SUM(i.qty * i.price_cents) AS revenue, SUM(i.qty * (i.price_cents - i.cost_cents)) AS margin
        FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
          JOIN customers c ON c.id = o.customer_id JOIN users r ON r.id = c.rep_id
        WHERE o.status = 'completed' AND o.order_date BETWEEN ? AND ? ${s.sql} ${tail}`).all(from, to, ...s.params);
      const shape = (r) => ({
        orders: r.orders, units: r.units ?? 0, revenue: money(r.revenue),
        ...(SEES_MARGIN.includes(user.role) && { gross_margin: money(r.margin) }),
      });
      const rows = query(GROUPS[group_by], 'GROUP BY 1 ORDER BY 1').map((r) => ({ [group_by]: r.label, ...shape(r) }));
      const range = db.prepare('SELECT MIN(order_date) AS first, MAX(order_date) AS last FROM orders').get();
      return {
        scope: s.label, currency: 'USD', period: { from, to }, data_available: { ...range },
        definition: 'Completed orders only, by order date. Cancelled orders are excluded.',
        // Counted separately: one order can span several categories, so group counts do not add up.
        total: shape(query("'total'", '')[0]), rows,
      };
    },
  },
  overdue_invoices: {
    roles: SALES_ROLES,
    description: 'Who owes money: overdue balance per customer and the overdue invoices as of today, largest first.',
    input: { min_days_overdue: z.number().int().min(1).max(3650).default(1), limit: z.number().int().min(1).max(50).default(10) },
    run(db, user, { min_days_overdue, limit }) {
      const s = scope(user);
      const from = `FROM invoices v JOIN orders o ON o.id = v.order_id JOIN customers c ON c.id = o.customer_id
        WHERE v.paid_cents < v.amount_cents
          AND julianday(date('now','localtime')) - julianday(v.due_date) >= ? ${s.sql}`;
      const params = [min_days_overdue, ...s.params];
      const all = db.prepare(`SELECT COUNT(*) AS n, SUM(v.amount_cents - v.paid_cents) AS balance ${from}`).get(...params);
      const rows = db.prepare(`SELECT v.id AS invoice, c.name AS customer, c.region, v.due_date,
          CAST(julianday(date('now','localtime')) - julianday(v.due_date) AS INTEGER) AS days_overdue,
          v.amount_cents - v.paid_cents AS balance ${from} ORDER BY balance DESC, v.id LIMIT ?`).all(...params, limit);
      const customers = db.prepare(`SELECT c.name AS customer, COUNT(*) AS invoices, SUM(v.amount_cents - v.paid_cents) AS balance
          ${from} GROUP BY c.id ORDER BY balance DESC, c.id LIMIT ?`).all(...params, limit);
      return {
        scope: s.label, currency: 'USD', total_invoices: all.n, total_balance: money(all.balance),
        definition: 'Past the due date only. Balances not due yet are excluded. Both lists stop at the limit; totals do not.',
        top_customers: customers.map((c) => ({ ...c, balance: money(c.balance) })),
        showing: rows.length, rows: rows.map((r) => ({ ...r, balance: money(r.balance) })),
      };
    },
  },
  find_customer: {
    roles: SALES_ROLES,
    description: 'Find customers by part of the name, with 2026 revenue, last order and open balance.',
    input: { name: z.string().trim().min(2).max(80) },
    run(db, user, { name }) {
      const s = scope(user);
      const rows = db.prepare(`
        SELECT c.name AS customer, c.region, r.name AS rep,
          (SELECT MAX(order_date) FROM orders WHERE customer_id = c.id AND status = 'completed') AS last_order,
          (SELECT SUM(i.qty * i.price_cents) FROM orders o JOIN order_items i ON i.order_id = o.id
            WHERE o.customer_id = c.id AND o.status = 'completed' AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31') AS revenue,
          (SELECT SUM(v.amount_cents - v.paid_cents) FROM invoices v JOIN orders o ON o.id = v.order_id
            WHERE o.customer_id = c.id) AS open_balance
        FROM customers c JOIN users r ON r.id = c.rep_id
        WHERE c.name LIKE ? ESCAPE '\\' ${s.sql} ORDER BY c.name LIMIT 11`)
        .all(`%${name.replace(/[\\%_]/g, '\\$&')}%`, ...s.params);
      return {
        scope: s.label, currency: 'USD', more_matches: rows.length > 10,
        rows: rows.slice(0, 10).map(({ revenue, open_balance, ...r }) => ({ ...r, revenue_2026: money(revenue), open_balance: money(open_balance) })),
      };
    },
  },
  low_stock: {
    roles: ['director', 'finance', 'rep', 'warehouse'],
    description: 'Products at or below their reorder point.',
    input: {},
    run: (db) => ({
      rows: db.prepare(`SELECT name AS product, category, on_hand, reorder_point FROM products
        WHERE on_hand <= reorder_point ORDER BY on_hand, name`).all(),
    }),
  },
};

export function createApp({ dbFile, auditFile }) {
  const db = openDb(dbFile);
  const findUser = db.prepare('SELECT id, name, role FROM users WHERE token_hash = ?');
  // ponytail: synchronous append to one local file; move to a central log store with several servers.
  const audit = (entry) => appendFileSync(auditFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });

  function mcpFor(user) {
    const mcp = new McpServer({ name: 'sql-mcp-demo', version: '1.0.0' });
    for (const [name, tool] of Object.entries(TOOLS)) {
      mcp.registerTool(name, {
        description: tool.description, inputSchema: tool.input, annotations: { readOnlyHint: true, openWorldHint: false },
      }, (args) => {
        const ref = randomUUID();
        const entry = { ref, user: user.name, role: user.role, tool: name, args };
        const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
        try {
          if (!tool.roles.includes(user.role)) {
            audit({ ...entry, status: 'denied' });
            return fail(`Not allowed: the ${user.role} role has no access to ${name}.`);
          }
          const result = tool.run(db, user, args);
          audit({ ...entry, status: 'ok', rows: result.rows.length }); // throws = no data returned
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch (err) {
          console.error(ref, err);
          try { audit({ ...entry, status: 'error' }); } catch { /* already on stderr */ }
          return fail(`The query failed. Reference: ${ref}`);
        }
      });
    }
    return mcp;
  }

  const http = createServer(async (req, res) => {
    const reply = (code, message, headers = {}) => res.writeHead(code, { 'content-type': 'application/json', ...headers })
      .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
    try {
      if (req.url !== '/mcp') return reply(404, 'Not found');
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
      const user = token && findUser.get(createHash('sha256').update(token).digest('hex'));
      if (!user) {
        audit({ status: 'unauthenticated', ip: req.socket.remoteAddress });
        return reply(401, 'Missing or invalid token', { 'www-authenticate': 'Bearer' });
      }
      if (req.method !== 'POST') return reply(405, 'Method not allowed', { allow: 'POST' });
      const mcp = mcpFor(user);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => mcp.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) reply(500, 'Internal error');
    }
  });
  http.on('close', () => db.close());
  return http;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const dir = join(import.meta.dirname, 'data');
  const port = Number(process.env.PORT ?? 1212);
  createApp({ dbFile: join(dir, 'company.db'), auditFile: join(dir, 'audit.jsonl') })
    .listen(port, '127.0.0.1', () => console.log(`MCP server on http://127.0.0.1:${port}/mcp`));
}
