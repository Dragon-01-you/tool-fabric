/**
 * Tool Registry
 *
 * Local + remote tool registry powering the Tool Fabric marketplace
 * prototype: register, search, install, uninstall and sync tools.
 *
 * The local registry is persisted to a JSON file (default
 * ~/.tool-fabric/registry.json) so installed tools survive restarts.
 * Remote registries expose a documented catalog format:
 *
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
 *         "rating": 4.7
 *       }
 *     ]
 *   }
 */

import { readFile, writeFile, access, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fetchJSONWithRetry } from '../utils/http.js';
import { validateCatalog, validateCatalogEntry, compareVersions } from './validate.js';

const DEFAULT_REGISTRY_PATH = () => path.join(
  os.homedir(),
  '.tool-fabric',
  'registry.json'
);

export class ToolRegistry {
  /**
   * @param {object} options - Registry options
   * @param {string} [options.filePath] - Persistence path
   * @param {boolean} [options.persist=true] - Enable disk persistence
   */
  constructor(options = {}) {
    this.filePath = options.filePath || DEFAULT_REGISTRY_PATH();
    this.persist = options.persist !== false;
    /** @type {Map<string, object>} tool name -> catalog entry */
    this.tools = new Map();
    this._loaded = false;
  }

  /**
   * Load persisted registry from disk (idempotent)
   *
   * @returns {Promise<void>}
   */
  async load() {
    if (this._loaded || !this.persist) {
      return;
    }

    try {
      await access(this.filePath);
      const content = await readFile(this.filePath, 'utf8');
      const data = JSON.parse(content);

      if (data && Array.isArray(data.tools)) {
        for (const tool of data.tools) {
          if (tool && tool.name) {
            this.tools.set(tool.name, tool);
          }
        }
      }
    } catch (error) {
      // Missing or corrupt registry file: start empty
      if (error.code !== 'ENOENT') {
        console.warn(`[tool-fabric] Could not load registry from ${this.filePath}: ${error.message}`);
      }
    } finally {
      this._loaded = true;
    }
  }

  /**
   * Persist registry to disk
   *
   * @returns {Promise<boolean>} - True when persisted successfully
   */
  async save() {
    if (!this.persist) {
      return false;
    }

    try {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const data = {
        version: 1,
        updatedAt: new Date().toISOString(),
        tools: Array.from(this.tools.values())
      };
      await writeFile(this.filePath, JSON.stringify(data, null, 2), 'utf8');
      return true;
    } catch (error) {
      console.warn(`[tool-fabric] Could not save registry to ${this.filePath}: ${error.message}`);
      return false;
    }
  }

  /**
   * Register one tool in the local registry
   *
   * @param {object} tool - Tool catalog entry
   * @param {object} options - Registration options
   * @param {boolean} [options.persist=true] - Save to disk
   * @returns {Promise<object>} - Registered entry (with id/timestamps)
   *
   * @example
   * await registry.register({
   *   name: 'github_get_pr',
   *   description: 'Get a pull request',
   *   source: 'openapi',
   *   schema: { ... },
   *   tags: ['github']
   * });
   */
  async register(tool, options = {}) {
    await this.load();

    if (!tool || typeof tool !== 'object' || !tool.name) {
      throw new Error('Invalid tool: name is required');
    }

    const now = new Date().toISOString();
    const existing = this.tools.get(tool.name);

    const entry = {
      ...tool,
      id: existing?.id || `tool_${tool.name}`,
      installs: existing?.installs || tool.installs || 0,
      rating: existing?.rating ?? tool.rating ?? 0,
      tags: Array.isArray(tool.tags) ? tool.tags : [],
      registeredAt: existing?.registeredAt || now,
      updatedAt: now
    };

    this.tools.set(entry.name, entry);

    if (options.persist !== false) {
      await this.save();
    }

    return entry;
  }

  /**
   * Register multiple tools at once
   *
   * @param {Array<object>} tools - Tool catalog entries
   * @returns {Promise<Array<object>>} - Registered entries
   */
  async registerMany(tools) {
    if (!Array.isArray(tools)) {
      throw new Error('Invalid input: must be an array');
    }

    const results = [];
    for (const tool of tools) {
      results.push(await this.register(tool, { persist: false }));
    }
    await this.save();
    return results;
  }

  /**
   * Get a tool by name
   *
   * @param {string} name - Tool name
   * @returns {object|null} - Catalog entry or null
   */
  async get(name) {
    await this.load();
    return this.tools.get(name) || null;
  }

  /**
   * List all registered tools
   *
   * @returns {Promise<Array<object>>} - All catalog entries
   */
  async list() {
    await this.load();
    return Array.from(this.tools.values());
  }

  /**
   * Search the registry by keyword
   *
   * Scores tools by name, description and tag matches, then
   * boosts popular (install count) and well-rated entries.
   *
   * @param {string} query - Search query
   * @param {object} options - Search options
   * @param {number} [options.limit=20] - Max results
   * @param {string} [options.source] - Filter by source
   * @returns {Promise<Array<object>>} - Ranked matches
   */
  async search(query, options = {}) {
    await this.load();

    const { limit = 20, source } = options;
    const terms = query
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter(Boolean);

    if (terms.length === 0) {
      const all = Array.from(this.tools.values());
      const filtered = source ? all.filter(t => t.source === source) : all;
      return filtered
        .sort((a, b) => (b.installs || 0) - (a.installs || 0))
        .slice(0, limit);
    }

    const scored = [];

    for (const tool of this.tools.values()) {
      if (source && tool.source !== source) {
        continue;
      }

      let score = 0;
      const name = tool.name.toLowerCase();
      const desc = (tool.description || '').toLowerCase();
      const tags = (tool.tags || []).join(' ').toLowerCase();

      for (const term of terms) {
        if (name === term) score += 10;
        else if (name.includes(term)) score += 5;
        if (desc.includes(term)) score += 2;
        if (tags.includes(term)) score += 3;
      }

      if (score > 0) {
        // Popularity + rating boost (bounded influence)
        score += Math.min((tool.installs || 0) / 100, 2);
        score += Math.min(tool.rating || 0, 1);
        scored.push({ ...tool, _score: Math.round(score * 100) / 100 });
      }
    }

    return scored
      .sort((a, b) => b._score - a._score)
      .slice(0, limit)
      .map(({ _score, ...tool }) => tool);
  }

  /**
   * Install a tool into the local registry
   *
   * Marks the entry as installed and bumps its install counter
   * (even when the tool was already registered, unlike register()).
   *
   * @param {object} tool - Tool catalog entry
   * @returns {Promise<object>} - Installed entry
   */
  async install(tool) {
    await this.load();
    const currentInstalls = this.tools.get(tool.name)?.installs || 0;

    const entry = await this.register({
      ...tool,
      installs: currentInstalls + 1
    }, { persist: false });

    // register() preserves the existing install count on re-registration;
    // install() must still record the bump explicitly.
    entry.installs = currentInstalls + 1;
    await this.save();
    entry.installed = true;
    return entry;
  }

  /**
   * Uninstall a tool from the local registry
   *
   * @param {string} name - Tool name
   * @returns {Promise<boolean>} - True when removed
   */
  async uninstall(name) {
    await this.load();
    const removed = this.tools.delete(name);
    if (removed) {
      await this.save();
    }
    return removed;
  }

  /**
   * Remove a tool from the local registry entirely
   *
   * @param {string} name - Tool name
   * @returns {Promise<boolean>} - True when removed
   */
  async remove(name) {
    return this.uninstall(name);
  }

  /**
   * Sync tools from a remote registry catalog
   *
   * Fetches the remote catalog, validates its structure (see
   * src/registry/validate.js) and merges valid entries into the local
   * registry, preserving locally-installed metadata. Invalid entries are
   * reported in the result's `validationErrors` instead of being merged.
   *
   * Version negotiation: when `minVersion` is provided, the catalog's
   * `version` is compared and a catalog older than the requirement is
   * rejected outright.
   *
   * @param {string} registryUrl - Remote registry URL
   * @param {object} options - Sync options
   * @param {boolean} [options.overwrite=true] - Overwrite local entries
   * @param {string} [options.minVersion] - Reject catalogs older than this
   * @param {boolean} [options.strict=false] - Throw on catalog-level
   *   validation failures (entry problems are always tolerated and reported)
   * @returns {Promise<object>} - Sync result
   */
  async syncRemote(registryUrl, options = {}) {
    const { overwrite = true, minVersion, strict = false } = options;

    if (!registryUrl) {
      throw new Error('registryUrl is required');
    }

    const catalog = await fetchJSONWithRetry(registryUrl, {
      timeoutMs: options.timeoutMs || 10000
    });

    if (!catalog || !Array.isArray(catalog.tools)) {
      throw new Error(`Remote registry at ${registryUrl} returned an invalid catalog`);
    }

    // Validate the whole catalog before merging anything
    const validation = validateCatalog(catalog);
    if (!validation.valid) {
      const detail = validation.errors.join('; ');
      if (strict) {
        throw new Error(`Remote registry at ${registryUrl} failed validation: ${detail}`);
      }
      // Non-strict: still merge well-formed entries, but surface the issue
      console.warn(`[tool-fabric] Remote registry ${registryUrl} has catalog-level issues: ${detail}`);
    }

    // Version negotiation: refuse catalogs older than minVersion
    if (minVersion && typeof catalog.version === 'string') {
      if (compareVersions(catalog.version, minVersion) < 0) {
        throw new Error(
          `Remote registry at ${registryUrl} version ${catalog.version} is older than ` +
          `the required ${minVersion}`
        );
      }
    }

    await this.load();

    let added = 0;
    let updated = 0;
    const errors = [];
    // Catalog-level validation already ran validateCatalogEntry on every
    // entry; keep that single report (avoids double counting below).
    const validationErrors = [...validation.entryErrors];

    for (let i = 0; i < catalog.tools.length; i++) {
      const tool = catalog.tools[i];

      // Skip entries that fail per-tool validation
      if (!validateCatalogEntry(tool, i).valid) {
        continue;
      }

      if (!tool.name) {
        errors.push('Catalog contains a tool without a name');
        continue;
      }

      const existing = this.tools.get(tool.name);
      if (existing && !overwrite) {
        continue;
      }

      const entry = {
        ...tool,
        registry: catalog.name || registryUrl,
        registryVersion: catalog.version || '',
        installs: existing?.installs || tool.installs || 0,
        rating: existing?.rating ?? tool.rating ?? 0,
        updatedAt: new Date().toISOString(),
        registeredAt: existing?.registeredAt || new Date().toISOString()
      };

      this.tools.set(entry.name, entry);
      if (existing) {
        updated += 1;
      } else {
        added += 1;
      }
    }

    await this.save();

    return {
      added,
      updated,
      errors,
      validationErrors,
      total: this.tools.size,
      registryUrl,
      catalogVersion: catalog.version || '',
      catalogName: catalog.name || ''
    };
  }

  /**
   * Install a specific tool from a remote registry.
   *
   * Marketplace "install" flow: sync the remote catalog, locate the
   * requested tool by name, then install it locally and return the
   * installed entry (including its `schema` for execution).
   *
   * @param {string} registryUrl - Remote registry catalog URL
   * @param {string} toolName - Tool name to install
   * @param {object} [options] - Sync options (timeoutMs, overwrite)
   * @returns {Promise<object>} - Installed catalog entry
   *
   * @example
   * const tool = await registry.installFromRemote('https://registry.example.com/catalog.json', 'weather_get');
   * // then: connector.registerTool(tool.schema, tool.source) and call it
   */
  async installFromRemote(registryUrl, toolName, options = {}) {
    if (!registryUrl) {
      throw new Error('registryUrl is required');
    }
    if (!toolName || typeof toolName !== 'string') {
      throw new Error('toolName is required');
    }

    await this.syncRemote(registryUrl, options);
    const entry = this.tools.get(toolName);
    if (!entry) {
      throw new Error(`Tool "${toolName}" not found in registry ${registryUrl}`);
    }

    // Carry the catalog's reconnect-safety hint into the raw schema so
    // `connector.registerTool(installed.schema, installed.source)`
    // preserves it automatically (registerTool copies tool.idempotent).
    if (entry.idempotent !== undefined && entry.schema && typeof entry.schema === 'object') {
      entry.schema = { ...entry.schema, idempotent: entry.idempotent };
    }

    return this.install(entry);
  }

  /**
   * Get registry statistics
   *
   * @returns {Promise<object>} - Registry statistics
   */
  async getStatistics() {
    await this.load();

    const bySource = {};
    let totalInstalls = 0;

    for (const tool of this.tools.values()) {
      bySource[tool.source || 'unknown'] = (bySource[tool.source || 'unknown'] || 0) + 1;
      totalInstalls += tool.installs || 0;
    }

    return {
      total: this.tools.size,
      bySource,
      totalInstalls,
      filePath: this.filePath,
      persisted: this.persist
    };
  }

  /**
   * Clear the registry
   *
   * @returns {Promise<void>}
   */
  async clear() {
    this.tools.clear();
    if (this.persist) {
      await this.save();
    }
  }
}

export default ToolRegistry;
