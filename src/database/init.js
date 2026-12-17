const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const config = require('../config/env');

// Database, tables aur 6 flights banata hai (schema.sql chala kar)
async function initialize() {
  const { host, port, user, password } = config.database;

  // multipleStatements: true, taake schema.sql ke saare SQL ek saath chal sakein
  const connection = await mysql.createConnection({
    host,
    port,
    user,
    password,
    multipleStatements: true
  });

  try {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');

    await connection.query(schema);
    console.log('Database, tables and repeat-safe flight seeds are ready.');
  } finally {
    await connection.end();
  }
}

// "npm run db:init" chalane par ye function chalta hai
async function main() {
  try {
    await initialize();
  } catch (error) {
    console.error('Database initialization failed:', error);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { initialize };