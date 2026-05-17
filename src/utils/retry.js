const logger = require('./logger');

async function withRetry(fn, { maxRetries = 3, delayMs = 2000, label = 'operation' } = {}) {
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const isLast = attempt === maxRetries;

      logger.warn(`${label} failed on attempt ${attempt}/${maxRetries}: ${err.message}`);

      if (!isLast) {
        const wait = delayMs * attempt;
        logger.info(`Retrying ${label} in ${wait}ms...`);
        await sleep(wait);
      }
    }
  }

  throw new Error(`${label} failed after ${maxRetries} attempts: ${lastError.message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { withRetry, sleep };
