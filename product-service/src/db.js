const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'product_user',
  password: process.env.DB_PASSWORD || 'product_pass',
  database: process.env.DB_NAME || 'product_db',
  connectionLimit: 10,
  decimalNumbers: true, // return DECIMAL columns as numbers, not strings
  allowPublicKeyRetrieval: true,
});

// Wait until MySQL is ready (essential under Docker Compose)
async function waitForDb(retries = 30) {
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      console.log(`[db] waiting for MySQL (${i}/${retries}): ${err.code || err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('MySQL not reachable');
}

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      price DECIMAL(10, 2) NOT NULL,
      stock INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_reservations (
      order_id VARCHAR(64) PRIMARY KEY,
      items JSON NOT NULL,
      status ENUM('RESERVED', 'RELEASED') NOT NULL DEFAULT 'RESERVED',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const [[{ count }]] = await pool.query('SELECT COUNT(*) AS count FROM products');
  if (count === 0) {
    await pool.query(
      'INSERT INTO products (name, description, price, stock) VALUES ?',
      [[
        ['Mechanical Keyboard', 'Tactile switches, RGB', 2490.00, 15],
        ['Wireless Mouse', 'Ergonomic 2.4GHz + BT', 890.00, 30],
        ['USB-C Hub 7-in-1', 'HDMI 4K, PD 100W', 1290.00, 20],
        ['27" IPS Monitor', '1440p 144Hz', 8990.00, 8],
        ['Laptop Stand', 'Adjustable aluminum', 650.00, 25],
      ]]
    );
    console.log('[db] seeded 5 products');
  }
}

module.exports = { pool, waitForDb, migrate };
