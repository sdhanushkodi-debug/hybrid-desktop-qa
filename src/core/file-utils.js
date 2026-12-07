'use strict';
/**
 * Generic filesystem & polling helpers.
 */
const fs = require('fs');
const crypto = require('crypto');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Poll fn() until it returns a truthy value. Returns that value, or false on timeout. */
async function pollUntil(fn, { timeout = 15000, interval = 500 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (_) {
      // Transient error; keep polling until timeout.
    }
    await sleep(interval);
  }
  return false;
}

function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', d => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

function readHeaderHex(filePath, bytes = 16) {
  const buf = Buffer.alloc(bytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, bytes, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString('hex');
}

/** Retry with exponential backoff if OS indexers or AV scanners briefly hold a newly written file. */
async function waitForUnlock(filePath, maxRetries = 6) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const fd = fs.openSync(filePath, 'r+');
      fs.closeSync(fd);
      return true;
    } catch (_) {
      await sleep(500 * Math.pow(1.5, i));
    }
  }
  throw new Error(`File remained locked: ${filePath}`);
}

const sizeOf = p => fs.statSync(p).size;
const exists = p => fs.existsSync(p);

module.exports = {
  sleep,
  pollUntil,
  sha256,
  readHeaderHex,
  waitForUnlock,
  sizeOf,
  exists
};
