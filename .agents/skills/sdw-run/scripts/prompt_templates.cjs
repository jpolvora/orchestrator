'use strict';

const fs = require('fs');
const path = require('path');

// Spec 00127 (candidate F): dispatch prompt texts live as section fragments
// under skills/sdw-run/templates/ and are loaded at render time. Builders keep
// conditionals, loops, and ordering; this module only resolves fragment text.
// Loading fails closed: a missing or unreadable template throws naming the
// file instead of emitting a partial prompt, and no embedded fallback exists.

const TEMPLATE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const PLACEHOLDER_PATTERN = /\{\{[A-Z][A-Z0-9_]*\}\}/;
const cache = new Map();

function templatePath(name, ext) {
  return path.join(__dirname, '..', 'templates', `${name}.${ext}`);
}

function assertValidName(name, ext) {
  if (typeof name !== 'string' || !TEMPLATE_NAME_PATTERN.test(name)) {
    throw new Error(
      `sdw-run prompt template invalid name: ${String(name)} ` +
      `(expected templates/<name>.${ext} with a lowercase-hyphen name)`);
  }
}

function loadTemplateFile(name, ext) {
  assertValidName(name, ext);
  const key = `${name}.${ext}`;
  if (cache.has(key)) return cache.get(key);
  let raw;
  try {
    raw = fs.readFileSync(templatePath(name, ext), 'utf8');
  } catch (err) {
    throw new Error(
      `sdw-run prompt template missing or unreadable: templates/${key} (${err.code || err.message})`);
  }
  const text = raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
  cache.set(key, text);
  return text;
}

function loadTemplate(name) {
  return loadTemplateFile(name, 'md');
}

function loadJsonTemplate(name) {
  const text = loadTemplateFile(name, 'json');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`sdw-run prompt template invalid JSON: templates/${name}.json (${err.message})`);
  }
}

function renderTemplate(name, values = {}) {
  let text = loadTemplate(name);
  for (const [key, value] of Object.entries(values)) {
    text = text.split(`{{${key}}}`).join(value === null || value === undefined ? '' : String(value));
  }
  const leftover = text.match(PLACEHOLDER_PATTERN);
  if (leftover) {
    throw new Error(`sdw-run prompt template templates/${name}.md has unresolved placeholder ${leftover[0]}`);
  }
  return text;
}

module.exports = {
  loadTemplate,
  loadJsonTemplate,
  renderTemplate
};
