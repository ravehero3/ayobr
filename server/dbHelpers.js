// Helper utilities for DB operations
// Simple retry wrapper for transient pool exhaustion errors.

const { pool } = require('./db');

/**
 * Executes a query with a small retry loop when the pool is exhausted.
 * Retries up to `attempts` times with exponential back‑off (100 ms, 200 ms, …).
 */
async function queryWithRetry(sql, params = [], attempts = 2) {
  for (let i = 0; i <= attempts; i++) {
    try {
      return await pool.query(sql, params);
    } catch (e) {
      // pg-pool throws errors containing "pool" when max connections are hit.
      if (e.message && e.message.toLowerCase().includes('pool') && i < attempts) {
        const delay = 100 * (i + 1);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw e;
    }
  }
}

module.exports = { queryWithRetry };
