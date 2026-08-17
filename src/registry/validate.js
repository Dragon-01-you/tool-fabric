/**
 * Registry Catalog Validation
 *
 * Validates the documented Tool Fabric catalog format before remote
 * catalogs are merged into a local registry (see ToolRegistry.syncRemote
 * / installFromRemote). Invalid entries are reported with a human-readable
 * reason instead of silently polluting the local registry.
 *
 * Catalog document shape:
 *   {
 *     "name": "community",
 *     "version": "1.0.0",
 *     "tools": [
 *       {
 *         "name": "github_get_pr",
 *         "description": "Get a pull request by number",
 *         "source": "openapi" | "mcp" | "cli",
 *         "schema": { ... raw tool schema ... },
 *         "tags": ["github", "dev"],
 *         "installs": 1284,
 *         "rating": 4.7,
 *         "idempotent": false
 *       }
 *     ]
 *   }
 */

const ALLOWED_SOURCES = new Set(['mcp', 'openapi', 'cli', 'generic', 'grpc', 'graphql']);

/**
 * Validate a single catalog tool entry.
 *
 * @param {object} entry - Catalog tool entry
 * @param {number} [index] - Index in the tools array (for error messages)
 * @returns {{ valid: boolean, errors: Array<string> }} - Validation result
 */
export function validateCatalogEntry(entry, index) {
  const where = index === undefined ? 'tool' : `tool[${index}]`;
  const errors = [];

  if (!entry || typeof entry !== 'object') {
    return { valid: false, errors: [`${where}: must be an object`] };
  }

  if (typeof entry.name !== 'string' || entry.name.trim() === '') {
    errors.push(`${where}: name is required and must be a non-empty string`);
  }

  if (entry.description !== undefined && typeof entry.description !== 'string') {
    errors.push(`${where}: description must be a string`);
  }

  if (entry.source !== undefined) {
    if (typeof entry.source !== 'string') {
      errors.push(`${where}: source must be a string`);
    } else if (!ALLOWED_SOURCES.has(entry.source)) {
      errors.push(`${where}: source "${entry.source}" is not one of ${[...ALLOWED_SOURCES].join(', ')}`);
    }
  }

  if (entry.schema !== undefined && (typeof entry.schema !== 'object' || entry.schema === null || Array.isArray(entry.schema))) {
    errors.push(`${where}: schema must be an object`);
  }

  if (entry.tags !== undefined && !Array.isArray(entry.tags)) {
    errors.push(`${where}: tags must be an array`);
  } else if (Array.isArray(entry.tags)) {
    for (const tag of entry.tags) {
      if (typeof tag !== 'string') {
        errors.push(`${where}: tags must contain only strings`);
        break;
      }
    }
  }

  if (entry.installs !== undefined && (typeof entry.installs !== 'number' || !Number.isFinite(entry.installs) || entry.installs < 0)) {
    errors.push(`${where}: installs must be a non-negative number`);
  }

  if (entry.rating !== undefined && (typeof entry.rating !== 'number' || !Number.isFinite(entry.rating))) {
    errors.push(`${where}: rating must be a number`);
  }

  if (entry.idempotent !== undefined && typeof entry.idempotent !== 'boolean') {
    errors.push(`${where}: idempotent must be a boolean`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate a full catalog document.
 *
 * @param {object} catalog - Catalog document
 * @returns {{ valid: boolean, errors: Array<string>, entryErrors: Array<string> }} -
 *   Validation result; `entryErrors` lists per-tool problems.
 */
export function validateCatalog(catalog) {
  const errors = [];
  const entryErrors = [];

  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
    return { valid: false, errors: ['catalog must be an object'], entryErrors: [] };
  }

  if (typeof catalog.name !== 'string' || catalog.name.trim() === '') {
    errors.push('catalog name is required and must be a non-empty string');
  }

  if (catalog.version !== undefined && typeof catalog.version !== 'string') {
    errors.push('catalog version must be a string');
  }

  if (!Array.isArray(catalog.tools)) {
    errors.push('catalog tools must be an array');
    return { valid: false, errors, entryErrors };
  }

  for (let i = 0; i < catalog.tools.length; i++) {
    const result = validateCatalogEntry(catalog.tools[i], i);
    if (!result.valid) {
      entryErrors.push(...result.errors);
    }
  }

  return { valid: errors.length === 0, errors, entryErrors };
}

/**
 * Compare two dotted version strings (e.g. "1.2.0" vs "1.10.0").
 *
 * Supports optional "v" prefixes and numeric segments of any length.
 * Non-numeric segments are compared lexically. Missing segments default
 * to 0 ("1.0" == "1.0.0").
 *
 * @param {string} a - First version
 * @param {string} b - Second version
 * @returns {number} - -1 when a < b, 0 when equal, 1 when a > b
 */
export function compareVersions(a, b) {
  const parse = (v) => String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map(part => (/^\d+$/.test(part) ? Number(part) : part));

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);

  for (let i = 0; i < len; i++) {
    const x = pa[i] === undefined ? 0 : pa[i];
    const y = pb[i] === undefined ? 0 : pb[i];

    // Both numeric: compare numerically.
    if (typeof x === 'number' && typeof y === 'number') {
      if (x < y) return -1;
      if (x > y) return 1;
      continue;
    }

    // Mixed numeric/string: a numeric segment is the release segment and
    // sorts AFTER a prerelease-style string segment ("1.0.0-beta" < "1.0.0").
    if (typeof x === 'number' && typeof y === 'string') return 1;
    if (typeof x === 'string' && typeof y === 'number') return -1;

    // Both strings: lexical order.
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
