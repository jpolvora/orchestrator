'use strict';

// Spec 00088 AC12: derive configuration defaults from .sdw/config.schema.json
// at runtime instead of a hand-maintained default table in code.

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Walks `properties` recursively and returns [dottedPath, defaultValue] for every
// property that declares `default`. Metadata keys ($schema, $id, title, description)
// are ignored because they are not `properties` entries.
function collectDefaults(schema, prefix = '') {
  const entries = [];
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return entries;
  for (const [key, property] of Object.entries(schema.properties)) {
    if (!isPlainObject(property)) continue;
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (Object.prototype.hasOwnProperty.call(property, 'default')) {
      entries.push([keyPath, property.default]);
    }
    entries.push(...collectDefaults(property, keyPath));
  }
  return entries;
}

function applyDefaults(target, schema) {
  if (!isPlainObject(target) || !isPlainObject(schema) || !isPlainObject(schema.properties)) return;
  for (const [key, property] of Object.entries(schema.properties)) {
    if (!isPlainObject(property)) continue;
    if (Object.prototype.hasOwnProperty.call(target, key)) {
      if (isPlainObject(target[key])) applyDefaults(target[key], property);
    } else if (Object.prototype.hasOwnProperty.call(property, 'default')) {
      target[key] = cloneValue(property.default);
      if (isPlainObject(target[key])) applyDefaults(target[key], property);
    } else if (collectDefaults(property).length > 0) {
      // Container without its own default but with defaulted descendants.
      target[key] = {};
      applyDefaults(target[key], property);
    }
  }
}

// Returns a new object where every absent defaulted property is set to its schema
// default. Present values win at every depth, including null, "", and [].
function fillDefaults(config, schema) {
  const filled = isPlainObject(config) ? cloneValue(config) : {};
  applyDefaults(filled, schema);
  return filled;
}

module.exports = {
  collectDefaults,
  fillDefaults
};
