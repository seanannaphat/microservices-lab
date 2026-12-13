-- Database-per-Service: each service has its own database and its own user
-- A service must never read/write another service's database; talk through its API only

CREATE DATABASE IF NOT EXISTS product_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS cart_db    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS order_db   CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER IF NOT EXISTS 'product_user'@'%' IDENTIFIED BY 'product_pass';
CREATE USER IF NOT EXISTS 'cart_user'@'%'    IDENTIFIED BY 'cart_pass';
CREATE USER IF NOT EXISTS 'order_user'@'%'   IDENTIFIED BY 'order_pass';

GRANT ALL PRIVILEGES ON product_db.* TO 'product_user'@'%';
GRANT ALL PRIVILEGES ON cart_db.*    TO 'cart_user'@'%';
GRANT ALL PRIVILEGES ON order_db.*   TO 'order_user'@'%';

FLUSH PRIVILEGES;
