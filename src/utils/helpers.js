/**
 * Utility functions for Tool Fabric
 */

/**
 * Deep clone an object
 * 
 * @param {any} obj - Object to clone
 * @returns {any} - Cloned object
 */
export function deepClone(obj) {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  if (obj instanceof Date) {
    return new Date(obj.getTime());
  }

  if (obj instanceof Array) {
    return obj.map(item => deepClone(item));
  }

  if (obj instanceof Object) {
    const copy = {};
    for (const [key, value] of Object.entries(obj)) {
      copy[key] = deepClone(value);
    }
    return copy;
  }

  return obj;
}

/**
 * Merge objects deeply
 * 
 * @param {object} target - Target object
 * @param {object} source - Source object
 * @returns {object} - Merged object
 */
export function deepMerge(target, source) {
  const result = { ...target };

  for (const [key, value] of Object.entries(source)) {
    if (value instanceof Object && !Array.isArray(value) && result[key] instanceof Object) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = deepClone(value);
    }
  }

  return result;
}

/**
 * Generate a unique ID
 * 
 * @returns {string} - Unique ID
 */
export function generateId() {
  return Math.random().toString(36).substring(2, 15) + 
         Math.random().toString(36).substring(2, 15);
}

/**
 * Sleep for a specified duration
 * 
 * @param {number} ms - Duration in milliseconds
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry a function with exponential backoff
 * 
 * @param {Function} fn - Function to retry
 * @param {object} options - Retry options
 * @returns {Promise<any>} - Function result
 */
export async function retry(fn, options = {}) {
  const { maxRetries = 3, delay = 1000, backoff = 2 } = options;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt === maxRetries) {
        throw error;
      }

      const waitTime = delay * Math.pow(backoff, attempt);
      await sleep(waitTime);
    }
  }
}

/**
 * Validate JSON Schema
 * 
 * @param {object} schema - JSON Schema
 * @param {any} data - Data to validate
 * @returns {object} - Validation result
 */
export function validateSchema(schema, data) {
  // Simple validation
  // For production, use a proper JSON Schema validator
  const errors = [];

  if (schema.type === 'object' && schema.properties) {
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (propSchema.required && !(key in data)) {
        errors.push(`Missing required property: ${key}`);
      }

      if (key in data) {
        const value = data[key];
        const type = typeof value;

        if (propSchema.type && type !== propSchema.type) {
          errors.push(`Invalid type for ${key}: expected ${propSchema.type}, got ${type}`);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Format error message
 * 
 * @param {Error} error - Error object
 * @returns {string} - Formatted error message
 */
export function formatError(error) {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return String(error);
}

/**
 * Check if value is empty
 * 
 * @param {any} value - Value to check
 * @returns {boolean} - True if empty
 */
export function isEmpty(value) {
  if (value === null || value === undefined) {
    return true;
  }

  if (typeof value === 'string') {
    return value.trim().length === 0;
  }

  if (Array.isArray(value)) {
    return value.length === 0;
  }

  if (value instanceof Object) {
    return Object.keys(value).length === 0;
  }

  return false;
}

/**
 * Truncate string
 * 
 * @param {string} str - String to truncate
 * @param {number} maxLength - Maximum length
 * @param {string} suffix - Suffix to add
 * @returns {string} - Truncated string
 */
export function truncate(str, maxLength, suffix = '...') {
  if (!str || str.length <= maxLength) {
    return str || '';
  }

  return str.substring(0, maxLength - suffix.length) + suffix;
}

/**
 * Camel case to snake case
 * 
 * @param {string} str - Camel case string
 * @returns {string} - Snake case string
 */
export function camelToSnake(str) {
  return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

/**
 * Snake case to camel case
 * 
 * @param {string} str - Snake case string
 * @returns {string} - Camel case string
 */
export function snakeToCamel(str) {
  return str.replace(/_([a-z])/g, (match, letter) => letter.toUpperCase());
}