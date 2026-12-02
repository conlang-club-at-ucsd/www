#!/usr/bin/env node
// check (and optionally repair) tlag/data/dictionary.json.
//
// Usage:
//   node scripts/check-dictionary.mjs                 # val
//   node scripts/check-dictionary.mjs --fix        # repair safe mistakes
//   node scripts/check-dictionary.mjs --strict    # warn to errors
//   node scripts/check-dictionary.mjs --quiet     # print problems

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DICT_PATH = path.join(ROOT, 'tlag', 'data', 'dictionary.json');

const argv = process.argv.slice(2);
const has = (...flags) => flags.some((flag) => argv.includes(flag));
const FIX = has('--fix', '-f');
const STRICT = has('--strict');
const QUIET = has('--quiet', '-q');
const HELP = has('--help', '-h');
const FILE_ARG = argv.find((arg) => !arg.startsWith('-'));

const DICT_PATH = FILE_ARG ? path.resolve(process.cwd(), FILE_ARG) : DEFAULT_DICT_PATH;
const REL_FROM_ROOT = path.relative(ROOT, DICT_PATH);
const REL_PATH = REL_FROM_ROOT.startsWith('..') ? DICT_PATH : REL_FROM_ROOT || DICT_PATH;

const ENTRY_STRING_FIELDS = ['t', 'en', 'enHtml', 'ipa', 'pos', 'ety'];
const ENTRY_ARRAY_FIELDS = ['cats', 'ex'];
const ENTRY_FIELDS = new Set([...ENTRY_STRING_FIELDS, ...ENTRY_ARRAY_FIELDS]);
const EXAMPLE_FIELDS = new Set(['tlag', 'en', 'gloss']);
const ROOT_FIELDS = new Set(['_readme', 'updated', 'count', 'entries', 'todo']);
const PUNCTUATION = new Set(['{', '}', '[', ']', ':', ',']);
const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
const CLOSING_FOR = { '{': '}', '[': ']' };

class JsonProblem extends Error {
  constructor(message, position = 0) {
    super(message);
    this.name = 'JsonProblem';
    this.position = Math.max(0, position);
  }
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineCol(text, position, starts = lineStarts(text)) {
  const pos = Math.max(0, Math.min(position, text.length));
  let lo = 0;
  let hi = starts.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= pos) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { line: found + 1, column: pos - starts[found] + 1, index: found };
}

function codeFrame(text, position, context = 2) {
  const starts = lineStarts(text);
  const { line, column, index } = lineCol(text, position, starts);
  const first = Math.max(0, index - context);
  const last = Math.min(starts.length - 1, index + context);
  const width = String(last + 1).length;
  const out = [];

  for (let i = first; i <= last; i++) {
    let end = i + 1 < starts.length ? starts[i + 1] - 1 : text.length;
    if (end > starts[i] && text[end - 1] === '\r') end--;
    const marker = i === index ? '>' : ' ';
    out.push(`${marker} ${String(i + 1).padStart(width)} | ${text.slice(starts[i], end)}`);
    if (i === index) {
      out.push(`  ${' '.repeat(width)} | ${' '.repeat(Math.max(0, column - 1))}^`);
    }
  }

  return out.join('\n');
}

function cleanJsonError(message) {
  return String(message ?? '')
    .replace(/\s+in JSON at position \d+(?: \(line \d+ column \d+\))?/i, '')
    .trim();
}

function errorPosition(error, text) {
  const message = String(error?.message ?? error);
  const byPosition = message.match(/position\s+(\d+)/i);
  if (byPosition) return Math.min(text.length, Number(byPosition[1]));

  const byLineCol = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (byLineCol) {
    const starts = lineStarts(text);
    const index = Math.min(starts.length - 1, Math.max(0, Number(byLineCol[1]) - 1));
    return Math.min(text.length, starts[index] + Math.max(0, Number(byLineCol[2]) - 1));
  }

  const token = message.match(/Unexpected token '(.)'/);
  if (token) {
    const index = text.indexOf(token[1]);
    if (index >= 0) return index;
  }

  return text.length;
}

function tryParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error, position: errorPosition(error, text) };
  }
}

function tokenize(text) {
  const tokens = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (WHITESPACE.has(ch)) {
      i++;
      continue;
    }

    if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') {
          throw new JsonProblem(
            'A string contains a real line break. Use \\n inside the string instead.',
            i
          );
        }
        i++;
      }
      if (!closed) {
        throw new JsonProblem('A string is missing its closing double quote.', start);
      }
      tokens.push({ type: 'string', start, end: i, raw: text.slice(start, i) });
      continue;
    }

    if (PUNCTUATION.has(ch)) {
      tokens.push({ type: ch, start: i, end: i + 1 });
      i++;
      continue;
    }

    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (number) {
      const raw = number[0];
      tokens.push({ type: 'number', start: i, end: i + raw.length, raw });
      i += raw.length;
      continue;
    }

    const literal = /^(?:true|false|null)\b/.exec(text.slice(i));
    if (literal) {
      const raw = literal[0];
      tokens.push({ type: 'literal', start: i, end: i + raw.length, raw });
      i += raw.length;
      continue;
    }

    throw new JsonProblem(`Unexpected character ${JSON.stringify(ch)}.`, i);
  }

  return tokens;
}

function blankComments(text) {
  const out = text.split('');
  const ranges = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      const start = i;
      while (i < text.length && text[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      ranges.push({ start, end: i, kind: '//' });
      continue;
    }

    if (ch === '/' && text[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      if (i < text.length) i += 2;
      for (let j = start; j < i; j++) {
        if (out[j] !== '\n' && out[j] !== '\r') out[j] = ' ';
      }
      ranges.push({ start, end: i, kind: '/* */' });
      continue;
    }

    i++;
  }

  return { blanked: out.join(''), ranges };
}

class Repairer {
  constructor(text) {
    this.text = text;
    this.edits = [];
    this.sequence = 0;
  }

  insert(position, value, reason) {
    this.edits.push({ kind: 'insert', position, value, reason, sequence: this.sequence++ });
  }

  remove(start, end, reason) {
    if (end > start) {
      this.edits.push({ kind: 'remove', start, end, reason, sequence: this.sequence++ });
    }
  }

  apply() {
    const edits = [...this.edits].sort((a, b) => {
      const aPos = a.kind === 'insert' ? a.position : a.start;
      const bPos = b.kind === 'insert' ? b.position : b.start;
      if (aPos !== bPos) return aPos - bPos;
      if (a.kind !== b.kind) return a.kind === 'remove' ? -1 : 1;
      return a.sequence - b.sequence;
    });

    let out = '';
    let cursor = 0;

    for (const edit of edits) {
      if (edit.kind === 'insert') {
        const position = Math.max(cursor, edit.position);
        out += this.text.slice(cursor, position) + edit.value;
        cursor = position;
      } else {
        const start = Math.max(cursor, edit.start);
        const end = Math.max(start, edit.end);
        out += this.text.slice(cursor, start);
        cursor = end;
      }
    }

    return out + this.text.slice(cursor);
  }
}

function describeToken(token) {
  if (!token) return 'the end of the file';
  if (token.type === 'string') return 'a string';
  if (token.type === 'number') return `the number ${token.raw}`;
  if (token.type === 'literal') return token.raw;
  return `"${token.type}"`;
}

function balanceBrackets(tokens, repairer, decisions = new Map(), ambiguous = null) {
  const stack = [];

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];

    if (token.type === '{' || token.type === '[') {
      stack.push(token);
      continue;
    }

    if (token.type !== '}' && token.type !== ']') continue;

    const expected = stack.length ? CLOSING_FOR[stack[stack.length - 1].type] : null;
    if (expected === token.type) {
      stack.pop();
      continue;
    }

    let matchIndex = -1;
    for (let j = stack.length - 1; j >= 0; j--) {
      if (CLOSING_FOR[stack[j].type] === token.type) {
        matchIndex = j;
        break;
      }
    }

    if (matchIndex === -1) {
      repairer.remove(token.start, token.end, `removed an extra "${token.type}"`);
      continue;
    }

    if (ambiguous) ambiguous.push(index);
    if (decisions.get(index) === 'remove') {
      repairer.remove(token.start, token.end, `removed an extra "${token.type}"`);
      continue;
    }

    for (let j = stack.length - 1; j > matchIndex; j--) {
      const close = CLOSING_FOR[stack[j].type];
      repairer.insert(token.start, close, `added a missing "${close}" before "${token.type}"`);
    }
    stack.length = matchIndex;
  }

  for (let j = stack.length - 1; j >= 0; j--) {
    const close = CLOSING_FOR[stack[j].type];
    repairer.insert(
      repairer.text.length,
      close,
      `added a missing closing "${close}" at the end of the file`
    );
  }
}

function repairStructure(text, tokens, repairer) {
  const eof = text.length;
  let i = 0;

  function parseValue() {
    const token = tokens[i];
    if (!token) {
      throw new JsonProblem('The file ends where a value was expected.', eof);
    }
    if (token.type === '{') return parseObject();
    if (token.type === '[') return parseArray();
    if (token.type === 'string' || token.type === 'number' || token.type === 'literal') {
      i++;
      return;
    }
    throw new JsonProblem(`Expected a value, found ${describeToken(token)}.`, token.start);
  }

  function parseObject() {
    i++; // {
    let needsComma = false;

    while (true) {
      const token = tokens[i];

      if (!token) {
        repairer.insert(eof, '}', 'added a missing closing brace "}"');
        return;
      }

      if (token.type === '}') {
        i++;
        return;
      }

      if (token.type === ',') {
        repairer.remove(token.start, token.end, 'removed a stray or duplicate comma');
        i++;
        continue;
      }

      if (token.type !== 'string') {
        throw new JsonProblem(
          `Expected a property name in double quotes, found ${describeToken(
            token
          )}. A comma may be missing after the previous value.`,
          token.start
        );
      }

      if (needsComma) {
        repairer.insert(
          tokens[i - 1].end,
          ',',
          'inserted a missing comma between properties'
        );
      }

      i++; // property name
      let colon = tokens[i];
      if (!colon || colon.type !== ':') {
        throw new JsonProblem(
          `Expected ":" after the property name, found ${describeToken(colon)}.`,
          colon?.start ?? token.end
        );
      }
      i++; // :

      while (tokens[i]?.type === ':') {
        repairer.remove(tokens[i].start, tokens[i].end, 'removed an extra colon');
        i++;
      }

      parseValue();
      needsComma = true;

      const after = tokens[i];
      if (!after) continue;
      if (after.type === ',') {
        const next = tokens[i + 1];
        if (next && (next.type === '}' || next.type === ']')) {
          repairer.remove(after.start, after.end, 'removed a trailing comma');
        }
        i++;
        needsComma = false;
        continue;
      }
      if (after.type === '}') continue;
    }
  }

  function parseArray() {
    i++; // [
    let needsComma = false;

    while (true) {
      const token = tokens[i];

      if (!token) {
        repairer.insert(eof, ']', 'added a missing closing bracket "]"');
        return;
      }

      if (token.type === ']') {
        i++;
        return;
      }

      if (token.type === ',') {
        repairer.remove(token.start, token.end, 'removed a stray or duplicate comma');
        i++;
        continue;
      }

      if (needsComma) {
        repairer.insert(
          tokens[i - 1].end,
          ',',
          'inserted a missing comma between array items'
        );
      }

      parseValue();
      needsComma = true;

      const after = tokens[i];
      if (!after) continue;
      if (after.type === ',') {
        const next = tokens[i + 1];
        if (next && (next.type === ']' || next.type === '}')) {
          repairer.remove(after.start, after.end, 'removed a trailing comma');
        }
        i++;
        needsComma = false;
        continue;
      }
      if (after.type === ']') continue;
    }
  }

  parseValue();

  while (i < tokens.length) {
    const token = tokens[i];
    if (token.type === '}' || token.type === ']') {
      repairer.remove(token.start, token.end, `removed an extra "${token.type}" at the end of the file`);
      i++;
      continue;
    }
    if (token.type === ',') {
      repairer.remove(token.start, token.end, 'removed an extra comma at the end of the file');
      i++;
      continue;
    }
    throw new JsonProblem(
      `Unexpected ${describeToken(
        token
      )} after the end of the JSON value. Check for a missing comma or an extra closing bracket/brace.`,
      token.start
    );
  }
}

function countEntryKeys(tokens) {
  let count = 0;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i].type === 'string' && tokens[i].raw === '"t"' && tokens[i + 1].type === ':') {
      count++;
    }
  }
  return count;
}

function attemptRepair(text, tokens, decisions, sourceEntryKeys) {
  const brackets = new Repairer(text);
  balanceBrackets(tokens, brackets, decisions);
  const bracketFixed = brackets.apply();

  const commas = new Repairer(bracketFixed);
  const editGroups = [
    { text, edits: brackets.edits },
    { text: bracketFixed, edits: commas.edits },
  ];

  try {
    repairStructure(bracketFixed, tokenize(bracketFixed), commas);
  } catch (error) {
    const problem = error instanceof JsonProblem ? error : new JsonProblem(error.message, 0);
    return {
      ok: false,
      baseText: bracketFixed,
      error: problem,
      position: problem.position,
      editGroups,
    };
  }

  const repaired = commas.apply();
  const parsed = tryParse(repaired);
  if (!parsed.ok) {
    return {
      ok: false,
      baseText: repaired,
      error: parsed.error,
      position: parsed.position,
      editGroups,
    };
  }

  const repairedEntries = Array.isArray(parsed.value?.entries) ? parsed.value.entries.length : null;
  if (repairedEntries !== null && repairedEntries < sourceEntryKeys) {
    return {
      ok: false,
      unsafe: true,
      unsafeReason: `it would reduce the dictionary from ${sourceEntryKeys} entries to ${repairedEntries}.`,
      baseText: repaired,
      error: new JsonProblem('Refusing an unsafe bracket repair.', 0),
      position: 0,
      editGroups,
    };
  }

  return {
    ok: true,
    baseText: bracketFixed,
    text: repaired,
    value: parsed.value,
    editGroups,
  };
}

function findAmbiguousClosers(text, tokens) {
  const ambiguous = [];
  balanceBrackets(tokens, new Repairer(text), new Map(), ambiguous);
  return ambiguous;
}

function candidateDecisionSets(ambiguous) {
  const limited = ambiguous.slice(0, 6);
  const sets = [];

  for (let mask = 1; mask < 1 << limited.length; mask++) {
    const decisions = new Map();
    for (let j = 0; j < limited.length; j++) {
      if (mask & (1 << j)) decisions.set(limited[j], 'remove');
    }
    sets.push(decisions);
  }

  if (ambiguous.length > limited.length) {
    sets.push(new Map(ambiguous.map((index) => [index, 'remove'])));
  }

  return sets;
}

function repairJson(source) {
  let text = source;
  const notes = [];

  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
    notes.push('removed a UTF-8 BOM at the start of the file');
  }

  const { blanked, ranges } = blankComments(text);
  text = blanked;
  if (ranges.length === 1) {
    notes.push(`removed a ${ranges[0].kind} comment`);
  } else if (ranges.length > 1) {
    notes.push(`removed ${ranges.length} comments`);
  }

  let tokens;
  try {
    tokens = tokenize(text);
  } catch (error) {
    const problem = error instanceof JsonProblem ? error : new JsonProblem(error.message, 0);
    return {
      ok: false,
      baseText: text,
      error: problem,
      position: problem.position,
      notes,
      editGroups: [],
    };
  }

  const sourceEntryKeys = countEntryKeys(tokens);
  const firstAttempt = attemptRepair(text, tokens, new Map(), sourceEntryKeys);
  if (firstAttempt.ok) return { ...firstAttempt, notes };

  for (const decisions of candidateDecisionSets(findAmbiguousClosers(text, tokens))) {
    const attempt = attemptRepair(text, tokens, decisions, sourceEntryKeys);
    if (attempt.ok) return { ...attempt, notes };
  }

  return { ...firstAttempt, notes };
}

function describeEdits(edits, text, limit = 20) {
  const starts = lineStarts(text);
  const seen = new Set();
  const lines = [];

  for (const edit of edits) {
    const position = edit.kind === 'insert' ? edit.position : edit.start;
    const { line } = lineCol(text, position, starts);
    const label = `line ${line}: ${edit.reason}`;
    if (seen.has(label)) continue;
    seen.add(label);
    lines.push(label);
  }

  if (lines.length > limit) {
    const extra = lines.length - limit;
    return [...lines.slice(0, limit), `…and ${extra} more`];
  }
  return lines;
}

function hintFor(message) {
  if (/[“”‘’]/.test(message)) {
    return 'Curly quotes are not valid JSON. Replace them with straight double quotes (").';
  }
  if (/Expected ',' or '}'|Expected ',' or ']'/.test(message)) {
    return 'A comma is probably missing after the previous value, or the file ends before its final closing "}" / "]". Running with --fix can usually repair this.';
  }
  if (/Unexpected non-whitespace character after JSON/.test(message)) {
    return 'There is extra content after the closing brace, often a doubled "}}" or "]]".';
  }
  if (/Expected double-quoted property name|Expected property name/.test(message)) {
    return 'Check for a stray or trailing comma, a doubled bracket, or a missing comma before this property.';
  }
  if (/Unexpected end of JSON input/.test(message)) {
    return 'The file ends too early; a closing "}" or "]" is probably missing.';
  }
  if (/Bad control character/.test(message)) {
    return 'A string contains a real line break. Use \\n inside the string instead.';
  }
  if (/Unexpected character/.test(message)) {
    if (/[“”‘’]/.test(message)) {
      return 'Curly/smart quotes are not valid JSON. Replace them with straight double quotes (").';
    }
    if (/Unexpected character "'"/.test(message)) {
      return 'JSON strings must use double quotes ("), not single quotes.';
    }
    return 'There is an unexpected character here. Check for a typo, smart quotes, or text outside the JSON structure.';
  }
  return null;
}

function reportParseError(source, parsed) {
  const { line, column } = lineCol(source, parsed.position);
  const message = cleanJsonError(parsed.error?.message);

  console.error(`✗ ${REL_PATH} is not valid JSON.`);
  console.error(`  Line ${line}, column ${column}: ${message}`);
  console.error('');
  console.error(codeFrame(source, parsed.position));

  const hint =
    source[parsed.position] === "'"
      ? 'JSON strings and property names must use double quotes ("), not single quotes.'
      : hintFor(String(parsed.error?.message ?? ''));
  if (hint) console.error(`\nHint: ${hint}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateDictionary(dict) {
  const errors = [];
  const warnings = [];

  if (!isObject(dict)) {
    errors.push('the root value must be a JSON object');
    return { errors, warnings };
  }

  for (const key of Object.keys(dict)) {
    if (!ROOT_FIELDS.has(key)) warnings.push(`unknown root field "${key}" (typo?)`);
  }

  if (dict._readme !== undefined && typeof dict._readme !== 'string') {
    warnings.push('"_readme" should be a string');
  }
  if (dict.updated !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(dict.updated))) {
    warnings.push('"updated" should be a YYYY-MM-DD date string');
  }

  if (!Array.isArray(dict.entries)) {
    errors.push('"entries" must be an array');
    return { errors, warnings };
  }

  if (dict.todo !== undefined) {
    if (!Array.isArray(dict.todo)) {
      errors.push('"todo" must be an array of strings');
    } else {
      dict.todo.forEach((item, index) => {
        if (typeof item !== 'string') errors.push(`todo[${index}] must be a string`);
      });
    }
  }

  dict.entries.forEach((entry, index) => {
    const label =
      `entries[${index}]` +
      (isObject(entry) && typeof entry.t === 'string' ? ` ("${entry.t}")` : '');

    if (!isObject(entry)) {
      errors.push(`${label} must be an object`);
      return;
    }

    for (const key of Object.keys(entry)) {
      if (!ENTRY_FIELDS.has(key)) warnings.push(`${label}: unknown field "${key}" (typo?)`);
    }

    if (typeof entry.t !== 'string' || entry.t.trim() === '') {
      errors.push(`${label}: "t" must be a non-empty string`);
    }

    for (const field of ['en', 'enHtml', 'ipa', 'pos', 'ety']) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        errors.push(`${label}: "${field}" must be a string`);
      }
    }

    if (typeof entry.en !== 'string' && typeof entry.enHtml !== 'string') {
      warnings.push(`${label}: has neither "en" nor "enHtml"`);
    }

    if (entry.cats !== undefined) {
      if (!Array.isArray(entry.cats)) {
        errors.push(`${label}: "cats" must be an array of strings`);
      } else {
        entry.cats.forEach((cat, catIndex) => {
          if (typeof cat !== 'string' || cat.trim() === '') {
            errors.push(`${label}: cats[${catIndex}] must be a non-empty string`);
          }
        });
      }
    }

    if (entry.ex !== undefined) {
      if (!Array.isArray(entry.ex)) {
        errors.push(`${label}: "ex" must be an array of objects`);
      } else {
        entry.ex.forEach((example, exampleIndex) => {
          const exampleLabel = `${label}: ex[${exampleIndex}]`;
          if (!isObject(example)) {
            errors.push(`${exampleLabel} must be an object`);
            return;
          }
          for (const key of Object.keys(example)) {
            if (!EXAMPLE_FIELDS.has(key)) {
              warnings.push(`${exampleLabel}: unknown field "${key}" (typo?)`);
            }
          }
          for (const field of ['tlag', 'en', 'gloss']) {
            if (example[field] !== undefined && typeof example[field] !== 'string') {
              errors.push(`${exampleLabel}: "${field}" must be a string`);
            }
          }
          if (
            example.tlag === undefined &&
            example.en === undefined &&
            example.gloss === undefined
          ) {
            warnings.push(`${exampleLabel} has no "tlag", "en", or "gloss" text`);
          }
        });
      }
    }
  });

  if (dict.count === undefined) {
    warnings.push('"count" is missing; it should match the number of entries');
  } else if (!Number.isInteger(dict.count)) {
    warnings.push('"count" should be an integer');
  } else if (dict.count !== dict.entries.length) {
    warnings.push(`"count" is ${dict.count}, but there are ${dict.entries.length} entries`);
  }

  return { errors, warnings };
}

function validateText(text) {
  const parsed = tryParse(text);
  if (!parsed.ok) {
    reportParseError(text, parsed);
    process.exitCode = 1;
    return;
  }

  const { errors, warnings } = validateDictionary(parsed.value);

  if (!QUIET) {
    const count = Array.isArray(parsed.value?.entries) ? parsed.value.entries.length : 0;
    console.log(`✓ ${REL_PATH} is valid JSON (${count} entries).`);
  }

  for (const warning of warnings) console.warn(`${warning}`);
  for (const error of errors) console.error(`✗ ${error}`);

  if (errors.length) {
    console.error(`\n${errors.length} error(s) found.`);
    process.exitCode = 1;
    return;
  }

  if (STRICT && warnings.length) {
    console.error(`\n${warnings.length} warning(s) treated as errors by --strict.`);
    process.exitCode = 1;
    return;
  }

  if (!QUIET) console.log('Dictionary check passed.');
}

async function main() {
  if (HELP) {
    console.log(`Check and repair ${REL_PATH}

Usage:
  node scripts/check-dictionary.mjs [options] [file]

Options:
  --fix, -f      Repair safe, mechanical JSON mistakes in place
  --strict       Treat schema warnings as errors
  --quiet, -q    Only print problems
  --help, -h     Show this help`);
    return;
  }

  let source;
  try {
    source = await readFile(DICT_PATH, 'utf8');
  } catch (error) {
    console.error(`✗ Could not read ${REL_PATH}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const parsed = tryParse(source);

  if (parsed.ok) {
    if (FIX && !QUIET) {
      console.log(`✓ ${REL_PATH} is already valid JSON; nothing to repair.`);
    }
    validateText(source);
    return;
  }

  reportParseError(source, parsed);

  const repair = repairJson(source);

  if (!repair.ok) {
    if (repair.unsafe) {
      console.error('\nAutomatic repair was refused because it would change the dictionary structure:');
      console.error(`  ${repair.unsafeReason}`);
      console.error('  A bracket is probably missing or extra. Fix the brackets manually before retrying.');
      process.exitCode = 1;
      return;
    }
    console.error('\nAutomatic repair could not safely fix this file.');
    if (repair.error) {
      const { line, column } = lineCol(repair.baseText ?? source, repair.position ?? 0);
      console.error(
        `  Repair attempt stopped at line ${line}, column ${column}: ${cleanJsonError(
          repair.error.message
        )}`
      );
    }
    const hint = hintFor(String(repair.error?.message ?? ''));
    if (hint) console.error(`  ${hint}`);
    process.exitCode = 1;
    return;
  }

  if (!QUIET) {
    console.error('\nThis file can be repaired automatically:');
    for (const group of repair.editGroups) {
      for (const line of describeEdits(group.edits, group.text)) {
        console.error(`  ${line}`);
      }
    }
    for (const note of repair.notes) console.error(`  ${note}`);
  }

  if (!FIX) {
    if (!QUIET) console.error('\nRun: node scripts/check-dictionary.mjs --fix');
    process.exitCode = 1;
    return;
  }

  try {
    await writeFile(DICT_PATH, repair.text);
  } catch (error) {
    console.error(`\n✗ Could not write ${REL_PATH}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (!QUIET) console.log(`\n✓ Repaired ${REL_PATH}.`);
  validateText(repair.text);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
