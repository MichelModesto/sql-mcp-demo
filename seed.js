// Builds a fictional wholesaler database. Same seed, same business data on every run (tokens are random).
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);

export function seed(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'company.db');
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL
      CHECK (role IN ('director','finance','rep','warehouse')), token_hash TEXT NOT NULL UNIQUE);
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL,
      rep_id INTEGER NOT NULL REFERENCES users(id));
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
      on_hand INTEGER NOT NULL, reorder_point INTEGER NOT NULL);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
      order_date TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('completed','cancelled')));
    CREATE TABLE order_items (order_id INTEGER NOT NULL REFERENCES orders(id), product_id INTEGER NOT NULL
      REFERENCES products(id), qty INTEGER NOT NULL, price_cents INTEGER NOT NULL, cost_cents INTEGER NOT NULL,
      PRIMARY KEY (order_id, product_id));
    CREATE TABLE invoices (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
      due_date TEXT NOT NULL, amount_cents INTEGER NOT NULL, paid_cents INTEGER NOT NULL);
    CREATE INDEX idx_orders_date ON orders(order_date);
    CREATE INDEX idx_orders_customer ON orders(customer_id);
  `);

  // Deterministic generator (mulberry32).
  let s = 2027;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

  const tokens = {};
  const addUser = db.prepare('INSERT INTO users VALUES (?,?,?,?)');
  [['Dana Whitlock', 'director'], ['Femi Adeyemi', 'finance'], ['Rosa Lind', 'rep'],
    ['Tom Okafor', 'rep'], ['Wes Harlan', 'warehouse']].forEach(([name, role], i) => {
    const token = randomBytes(24).toString('hex');
    tokens[name.split(' ')[0].toLowerCase()] = token;
    addUser.run(i + 1, name, role, createHash('sha256').update(token).digest('hex'));
  });

  const A = ['Bluebird', 'Copper Lane', 'Driftwood', 'Elm Street', 'Foxglove', 'Granite', 'Hazel', 'Ironbark', 'Juniper', 'Kestrel', 'Lantern', 'Marigold'];
  const B = ['Offices', 'Studios', 'Clinics', 'Schools'];
  const customers = [];
  const addCustomer = db.prepare('INSERT INTO customers VALUES (?,?,?,?)');
  A.forEach((a, i) => [0, 1].forEach((k) => {
    const id = customers.length + 1;
    const north = i % 2 === 0;
    addCustomer.run(id, `${a} ${B[(i + k) % 4]}`, north ? 'North' : 'South', north ? 3 : 4);
    customers.push(id);
  }));

  const products = [['Task Chair', 'Seating', 18900], ['Stool', 'Seating', 7900], ['Lounge Chair', 'Seating', 32900],
    ['Standing Desk', 'Desks', 45900], ['Bench Desk', 'Desks', 27900], ['Side Table', 'Desks', 9900],
    ['Filing Cabinet', 'Storage', 21900], ['Bookcase', 'Storage', 16900], ['Locker Unit', 'Storage', 38900],
    ['Desk Lamp', 'Lighting', 5900], ['Floor Lamp', 'Lighting', 11900], ['Panel Light', 'Lighting', 8900]]
    .map(([name, category, price], i) => ({ id: i + 1, name, category, price, cost: Math.round(price * (0.5 + rnd() * 0.2)) }));
  const addProduct = db.prepare('INSERT INTO products VALUES (?,?,?,?,?)');
  for (const p of products) addProduct.run(p.id, p.name, p.category, int(5, 120), 30);

  const addOrder = db.prepare('INSERT INTO orders VALUES (?,?,?,?)');
  const addItem = db.prepare('INSERT INTO order_items VALUES (?,?,?,?,?)');
  const addInvoice = db.prepare('INSERT INTO invoices VALUES (?,?,?,?,?)');
  const start = Date.UTC(2026, 0, 1), end = Date.UTC(2026, 11, 20);
  db.exec('BEGIN');
  for (let id = 1; id <= 900; id++) {
    const t = start + Math.floor(rnd() * ((end - start) / DAY + 1)) * DAY;
    const completed = rnd() > 0.06;
    addOrder.run(id, customers[int(0, customers.length - 1)], iso(t), completed ? 'completed' : 'cancelled');
    let amount = 0;
    const picked = new Set(Array.from({ length: int(1, 4) }, () => int(0, products.length - 1)));
    for (const i of picked) {
      const qty = int(1, 12);
      amount += qty * products[i].price;
      addItem.run(id, products[i].id, qty, products[i].price, products[i].cost);
    }
    if (completed) {
      const due = t + 30 * DAY;
      const r = rnd();
      const paid = due > end ? 0 : r < 0.9 ? amount : r < 0.94 ? Math.round(amount / 2) : 0;
      addInvoice.run(id, id, iso(due), amount, paid);
    }
  }
  db.exec('COMMIT');
  db.close();
  writeFileSync(join(dir, 'demo-tokens.json'), JSON.stringify(tokens, null, 2), { mode: 0o600 });
  return { file, tokens };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const dir = join(import.meta.dirname, 'data');
  console.log(`Created ${seed(dir).file}\nDemo tokens: ${join(dir, 'demo-tokens.json')}`);
}
