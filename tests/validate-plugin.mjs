#!/usr/bin/env node
/**
 * Strict Antigravity Marketplace plugin validator.
 *
 * Mirrors the official Antigravity plugin schema
 * (https://antigravity.google/schemas/v1/plugin.json) and the pre-publish
 * checklist in https://antigravity.google/docs/build-plugins.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

const ALLOWED_MANIFEST_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'display_name',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'suggested_prompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);

const FORBIDDEN_BRAND_PREFIXES = ['antigravity', 'gemini', 'claude', 'cursor'];
const SHADOWED_MULTI_TOOL_FILES = ['.mcp.json', 'mcp.json', 'AGENTS.md', 'GEMINI.md', 'commands'];

export function validatePluginDirectory(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const errors = [];
  const warnings = [];

  const err = (file, message) => errors.push({ severity: 'error', file, message });
  const warn = (file, message) => warnings.push({ severity: 'warning', file, message });
  const resolvedRoot = path.resolve(pluginRoot);
  const isInsideRoot = (candidate) => {
    const abs = path.resolve(candidate);
    return abs === resolvedRoot || abs.startsWith(resolvedRoot + path.sep);
  };

  // 1. plugin.json
  const manifestPath = path.join(pluginRoot, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    err('plugin.json', 'Missing required plugin.json manifest at plugin root.');
    return { ok: false, errors, warnings };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    err('plugin.json', `Invalid JSON: ${e.message}`);
    return { ok: false, errors, warnings };
  }

  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      err('plugin.json', `Unknown top-level key "${key}" violates additionalProperties: false.`);
    }
  }

  if (manifest.$schema !== 'https://antigravity.google/schemas/v1/plugin.json') {
    warn('plugin.json', 'Recommended $schema is "https://antigravity.google/schemas/v1/plugin.json".');
  }

  if (typeof manifest.name !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
    err('plugin.json', '"name" must be lowercase kebab-case matching ^[a-z0-9]+(-[a-z0-9]+)*$.');
  }

  if (typeof manifest.displayName !== 'string' || manifest.displayName.trim().length === 0) {
    err('plugin.json', '"displayName" is required for Marketplace publishing.');
  } else {
    const lowerDisplay = manifest.displayName.toLowerCase();
    for (const prefix of FORBIDDEN_BRAND_PREFIXES) {
      if (lowerDisplay.startsWith(prefix) || (manifest.name || '').startsWith(prefix)) {
        err('plugin.json', `Name/displayName must not start with "${prefix}".`);
      }
    }
    if (/\b(plugin|mcp)\s*$/i.test(manifest.displayName)) {
      warn('plugin.json', '"displayName" should omit trailing "Plugin" or "MCP" suffixes.');
    }
  }

  if (typeof manifest.description !== 'string' || manifest.description.trim().length < 20) {
    err('plugin.json', '"description" is required for Marketplace publishing (120-160 chars recommended).');
  } else if (manifest.description.length > 220) {
    warn('plugin.json', `"description" is ${manifest.description.length} chars (120-160 recommended).`);
  }

  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(manifest.version)) {
    err('plugin.json', '"version" must be a valid SemVer string (e.g. "1.0.0").');
  }

  if (typeof manifest.logo !== 'string' || !manifest.logo.trim()) {
    err('plugin.json', '"logo" is required for Marketplace publishing.');
  } else {
    if (/^[a-z][a-z0-9+.-]*:/i.test(manifest.logo) || manifest.logo.startsWith('/')) {
      err('plugin.json', '"logo" must be a relative path inside the plugin directory.');
    }
    const logoFull = path.join(pluginRoot, manifest.logo);
    if (!isInsideRoot(logoFull)) {
      err('plugin.json', `"logo" escapes plugin root directory: ${manifest.logo}`);
    } else if (!fs.existsSync(logoFull)) {
      err('plugin.json', `Referenced logo file not found: ${manifest.logo}`);
    } else if (manifest.logo.endsWith('.svg')) {
      const svgText = fs.readFileSync(logoFull, 'utf8');
      const vb = svgText.match(/viewBox="0 0 (\d+) (\d+)"/);
      if (!vb || vb[1] !== vb[2]) {
        warn(manifest.logo, 'SVG logo should declare a 1:1 square viewBox.');
      }
    }
  }

  if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length === 0 || manifest.suggestedPrompts.length > 3) {
    warn('plugin.json', '"suggestedPrompts" should contain 1 to 3 non-empty starter prompts (3 recommended).');
  } else if (manifest.suggestedPrompts.some((p) => typeof p !== 'string' || !p.trim())) {
    err('plugin.json', 'Every entry in "suggestedPrompts" must be a non-empty string.');
  }

  if (!manifest.author || (typeof manifest.author !== 'string' && typeof manifest.author?.name !== 'string')) {
    err('plugin.json', '"author" is required for Marketplace publishing.');
  } else if (typeof manifest.author === 'object') {
    for (const k of Object.keys(manifest.author)) {
      if (!['name', 'email', 'url'].includes(k)) {
        err('plugin.json', `Unknown author property "${k}".`);
      }
    }
    if (manifest.author.url && !manifest.author.url.startsWith('https://')) {
      err('plugin.json', 'author.url must start with https://.');
    }
  }

  if (!fs.existsSync(path.join(pluginRoot, 'README.md'))) {
    warn('README.md', 'README.md is recommended for Marketplace pre-install documentation.');
  }

  // 2. Check shadowed/multi-tool files that trigger strict warnings.
  for (const rel of SHADOWED_MULTI_TOOL_FILES) {
    if (fs.existsSync(path.join(pluginRoot, rel))) {
      warn(rel, `File "${rel}" is ignored/shadowed by native Antigravity plugins and triggers strict validation warnings.`);
    }
  }
  if (fs.existsSync(path.join(pluginRoot, 'hooks', 'hooks.json'))) {
    warn('hooks/hooks.json', 'Native Antigravity plugins must place hooks.json at the plugin root, not under hooks/.');
  }

  // 3. mcp_config.json
  const mcpPath = path.join(pluginRoot, 'mcp_config.json');
  if (fs.existsSync(mcpPath)) {
    let mcpCfg;
    try {
      mcpCfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    } catch (e) {
      err('mcp_config.json', `Invalid JSON: ${e.message}`);
      mcpCfg = null;
    }
    if (mcpCfg) {
      if (!mcpCfg.mcpServers || typeof mcpCfg.mcpServers !== 'object') {
        err('mcp_config.json', 'Root object must contain "mcpServers".');
      } else {
        if (mcpCfg.variables) {
          err('mcp_config.json', '"variables" must be inside mcpServers.<server>.variables, not at root.');
        }
        for (const [serverName, cfg] of Object.entries(mcpCfg.mcpServers)) {
          if (!cfg.command && !cfg.url && !cfg.serverUrl) {
            err('mcp_config.json', `Server "${serverName}" must define "command" or "url"/"serverUrl".`);
          }
          if (cfg.env && (Object.hasOwn(cfg.env, 'PLUGIN_ROOT') || Object.hasOwn(cfg.env, 'PLUGIN_DATA'))) {
            warn('mcp_config.json', `Server "${serverName}" should not duplicate PLUGIN_ROOT or PLUGIN_DATA in env.`);
          }
          for (const arg of cfg.args || []) {
            if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/')) {
              const relTarget = arg.slice('${PLUGIN_ROOT}/'.length);
              const fullTarget = path.join(pluginRoot, relTarget);
              if (!isInsideRoot(fullTarget)) {
                err('mcp_config.json', `Server "${serverName}" script path escapes plugin root: ${relTarget}`);
              } else if (!fs.existsSync(fullTarget)) {
                err('mcp_config.json', `Server "${serverName}" references missing script: ${relTarget}`);
              }
            }
          }
        }
      }
    }
  }

  // 4. skills/<name>/SKILL.md
  const skillsDir = path.join(pluginRoot, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
      const relPath = `skills/${entry.name}/SKILL.md`;
      if (!fs.existsSync(skillFile)) {
        err(relPath, 'Skill folder is missing required SKILL.md.');
        continue;
      }
      const text = fs.readFileSync(skillFile, 'utf8');
      const fm = parseFrontmatter(text);
      if (!fm) {
        err(relPath, 'Missing YAML frontmatter block.');
        continue;
      }
      if (fm.name !== entry.name) {
        err(relPath, `Frontmatter name "${fm.name}" must match directory name "${entry.name}".`);
      }
      if (!fm.description || fm.description.length > 1024) {
        err(relPath, 'Frontmatter description is required and must be <= 1024 characters.');
      }
      // Verify relative markdown links to references/ or scripts/
      for (const m of text.matchAll(/\]\(((?:references|scripts|assets)\/[^)]+)\)/g)) {
        const linked = path.join(skillsDir, entry.name, m[1]);
        if (!isInsideRoot(linked)) {
          err(relPath, `Relative skill link escapes plugin root: ${m[1]}`);
        } else if (!fs.existsSync(linked)) {
          err(relPath, `Broken relative skill link: ${m[1]}`);
        }
      }
    }
  }

  // 5. agents/*.md
  const agentsDir = path.join(pluginRoot, 'agents');
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const relPath = `agents/${entry.name}`;
      const text = fs.readFileSync(path.join(agentsDir, entry.name), 'utf8');
      const fm = parseFrontmatter(text);
      if (!fm || !fm.name || !fm.description) {
        err(relPath, 'Agent markdown must include YAML frontmatter with "name" and "description".');
      }
      if (Array.isArray(fm?.skills)) {
        for (const sPath of fm.skills) {
          const skillTarget = path.join(pluginRoot, sPath, 'SKILL.md');
          if (!isInsideRoot(skillTarget)) {
            err(relPath, `Agent skill path escapes plugin root: ${sPath}`);
          } else if (!fs.existsSync(skillTarget)) {
            err(relPath, `Agent references missing skill path: ${sPath}`);
          }
        }
      }
    }
  }

  // 6. rules/
  const rulesDir = path.join(pluginRoot, 'rules');
  if (fs.existsSync(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const full = path.join(rulesDir, entry.name);
      const size = fs.statSync(full).size;
      if (size > 24000) {
        err(`rules/${entry.name}`, `Rule exceeds 24,000 byte per-file limit (${size} bytes).`);
      }
    }
  }

  // 7. Cross-file version parity (plugin.json vs mcp-server.mjs & control-center.src.js)
  if (typeof manifest.version === 'string') {
    const mcpServerPath = path.join(pluginRoot, 'scripts', 'mcp-server.mjs');
    if (fs.existsSync(mcpServerPath)) {
      const serverSrc = fs.readFileSync(mcpServerPath, 'utf8');
      const mSrv = serverSrc.match(/new\s+McpStdioServer\(\{[\s\S]*?version:\s*['"]([^'"]+)['"]/);
      if (mSrv && mSrv[1] !== manifest.version) {
        err('scripts/mcp-server.mjs', `Server version "${mSrv[1]}" does not match plugin.json version "${manifest.version}".`);
      }
    }
    const uiSrcPath = path.join(pluginRoot, 'scripts', 'ui', 'control-center.src.js');
    if (fs.existsSync(uiSrcPath)) {
      const uiSrc = fs.readFileSync(uiSrcPath, 'utf8');
      const mUi = uiSrc.match(/new\s+App\(\{[^}]*version:\s*['"]([^'"]+)['"]/);
      if (mUi && mUi[1] !== manifest.version) {
        err('scripts/ui/control-center.src.js', `Control Center App version "${mUi[1]}" does not match plugin.json version "${manifest.version}".`);
      }
    }
  }

  return { ok: errors.length === 0 && warnings.length === 0, errors, warnings };
}

function parseFrontmatter(markdown) {
  const m = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const result = {};
  let currentKey = null;
  let mode = null; // 'folded' | 'list'

  for (const line of lines) {
    if (mode === 'folded') {
      if (/^\s+/.test(line)) {
        result[currentKey] = `${result[currentKey]} ${line.trim()}`.trim();
        continue;
      }
      mode = null;
    }
    if (mode === 'list') {
      const li = line.match(/^\s*-\s+(.*)$/);
      if (li) {
        result[currentKey].push(li[1].trim().replace(/^["']|["']$/g, ''));
        continue;
      }
      mode = null;
    }

    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    currentKey = key;
    if (rawVal === '>-' || rawVal === '>' || rawVal === '|') {
      result[key] = '';
      mode = 'folded';
    } else if (rawVal === '') {
      result[key] = [];
      mode = 'list';
    } else {
      result[key] = rawVal.trim().replace(/^["']|["']$/g, '');
    }
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_PLUGIN_ROOT;
  const report = validatePluginDirectory(target);
  console.log(JSON.stringify({ target, ...report }, null, 2));
  if (!report.ok) {
    process.exit(1);
  }
}
