'use strict';

const crypto = require('node:crypto');

const { ValidationError } = require('../shared/errors');

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;

function normalizeUsername(value) {
  return String(value ?? '').trim().toLowerCase();
}

function assertUsername(value) {
  const username = normalizeUsername(value);
  if (!USERNAME_PATTERN.test(username)) {
    throw new ValidationError(
      'username must be 3-32 characters: lowercase letters, digits, dot, underscore or dash, starting with a letter or digit'
    );
  }
  return username;
}

function assertNote(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ValidationError('note must be a string');
  const note = value.trim();
  if (note.length > 200) throw new ValidationError('note must be at most 200 characters');
  return note || null;
}

function assertId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw new ValidationError('invalid id');
  return id;
}

module.exports = { normalizeUsername, assertUsername, assertNote, assertId, USERNAME_PATTERN };
