const mysql = require('mysql2/promise');

// MySQL connections ka pool banata hai.
// Pool: pehle se khuli hui connections ka group, taake har request par nayi connection na kholni paray.
function createPool(config) {
  return mysql.createPool({
    ...config,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: 'Z'
  });
}

module.exports = { createPool };