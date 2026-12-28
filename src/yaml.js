'use strict';
// A deliberately small YAML subset, enough for apps.yaml, so AppKeeper has no
// npm dependencies. Supports: block mappings, block sequences (of scalars or
// mappings), nested mappings, comments, quoted and plain scalars, numbers,
// booleans, null, and empty [] / {}. Anchors, multi-line strings and flow
// collections with content are not supported and raise a clear error.

class YamlError extends Error {
  constructor(msg, line) {
    super(line ? `apps.yaml line ${line}: ${msg}` : msg);
    this.line = line;
  }
}

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === '"' && c === '\\') { i++; continue; }
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      // quotes only open a string at the start of a value
      const before = s.slice(0, i).trimEnd();
      if (before === '' || before.endsWith(':') || before.endsWith('-')) q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i);
    }
  }
  return s;
}

function prep(src) {
  const out = [];
  String(src).replace(/\r\n?/g, '\n').split('\n').forEach((raw, idx) => {
    if (/^\s*\t/.test(raw)) throw new YamlError('tabs are not allowed for indentation, use spaces', idx + 1);
    const text = stripComment(raw).trimEnd();
    if (!text.trim()) return;
    if (text.trim() === '---') return;
    const indent = text.length - text.trimStart().length;
    out.push({ indent, text: text.trimStart(), n: idx + 1 });
  });
  return out;
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#:][^:]*?)\s*:(?:\s+|$)/;
const isSeq = (t) => t === '-' || t.startsWith('- ');

function scalar(raw, n) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (s[0] === '"') {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(s)) throw new YamlError('unterminated double-quoted string', n);
    try { return JSON.parse(s); } catch { throw new YamlError('bad escape in double-quoted string', n); }
  }
  if (s[0] === "'") {
    if (!/^'(?:[^']|'')*'$/.test(s)) throw new YamlError('unterminated single-quoted string', n);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s[0] === '[' || s[0] === '{') throw new YamlError('inline lists/maps are not supported; use one item per line', n);
  if (s[0] === '|' || s[0] === '>') throw new YamlError('multi-line strings are not supported; put the value on one line', n);
  if (s[0] === '&' || s[0] === '*') throw new YamlError('anchors and aliases are not supported', n);
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}

function unquoteKey(k) {
  if (k[0] === '"') return JSON.parse(k);
  if (k[0] === "'") return k.slice(1, -1).replace(/''/g, "'");
  return k.trim();
}

function parse(src) {
  const lines = prep(src);
  let i = 0;
  if (!lines.length) return {};

  function node(indent) {
    return isSeq(lines[i].text) ? seq(indent) : map(indent);
  }

  function map(indent) {
    const obj = {};
    while (i < lines.length && lines[i].indent === indent && !isSeq(lines[i].text)) {
      const { text, n } = lines[i];
      const m = text.match(KEY_RE);
      if (!m) throw new YamlError(`expected "key: value", got "${text}"`, n);
      const key = unquoteKey(m[1]);
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new YamlError(`duplicate key "${key}"`, n);
      const rest = text.slice(m[0].length);
      i++;
      if (rest.trim() === '') {
        if (i < lines.length && lines[i].indent > indent) obj[key] = node(lines[i].indent);
        else if (i < lines.length && lines[i].indent === indent && isSeq(lines[i].text)) obj[key] = seq(indent);
        else obj[key] = null;
      } else {
        obj[key] = scalar(rest, n);
      }
    }
    if (i < lines.length && lines[i].indent > indent) throw new YamlError('unexpected indentation', lines[i].n);
    return obj;
  }

  function seq(indent) {
    const arr = [];
    while (i < lines.length && lines[i].indent === indent && isSeq(lines[i].text)) {
      const { text, n } = lines[i];
      const rest = text === '-' ? '' : text.slice(2).replace(/^\s+/, '');
      if (rest === '') {
        i++;
        if (i < lines.length && lines[i].indent > indent) arr.push(node(lines[i].indent));
        else arr.push(null);
      } else if (KEY_RE.test(rest)) {
        const itemIndent = indent + (text.length - rest.length);
        lines[i] = { indent: itemIndent, text: rest, n };
        arr.push(map(itemIndent));
      } else {
        arr.push(scalar(rest, n));
        i++;
      }
    }
    if (i < lines.length && lines[i].indent > indent) throw new YamlError('unexpected indentation', lines[i].n);
    return arr;
  }

  const root = node(lines[0].indent);
  if (i < lines.length) throw new YamlError('unexpected content (check indentation)', lines[i].n);
  return root;
}

function needsQuote(s) {
  return s === '' ||
    /^\s|\s$/.test(s) ||
    /^(true|false|null|~|yes|no|on|off)$/i.test(s) ||
    /^-?\d+(\.\d+)?$/.test(s) ||
    /^[-?:,\[\]{}#&*!|>'"%@`]/.test(s) ||
    /:(\s|$)/.test(s) ||
    /\s#/.test(s) ||
    /[\n\r\t]/.test(s);
}

function scalarOut(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

function keyOut(k) {
  return /^[A-Za-z0-9_][A-Za-z0-9_.\-\/]*$/.test(k) ? k : JSON.stringify(k);
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function emitMap(o, ind) {
  const pad = ' '.repeat(ind);
  const out = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      if (!v.length) out.push(`${pad}${keyOut(k)}: []`);
      else out.push(`${pad}${keyOut(k)}:`, ...emitSeq(v, ind + 2));
    } else if (isObj(v)) {
      if (!Object.keys(v).length) out.push(`${pad}${keyOut(k)}: {}`);
      else out.push(`${pad}${keyOut(k)}:`, ...emitMap(v, ind + 2));
    } else {
      out.push(`${pad}${keyOut(k)}: ${scalarOut(v)}`);
    }
  }
  return out;
}

function emitSeq(arr, ind) {
  const pad = ' '.repeat(ind);
  const out = [];
  for (const item of arr) {
    if (isObj(item) && Object.keys(item).length) {
      const sub = emitMap(item, ind + 2);
      out.push(`${pad}- ${sub[0].trimStart()}`, ...sub.slice(1));
    } else if (Array.isArray(item)) {
      throw new Error('nested lists are not supported');
    } else {
      out.push(`${pad}- ${isObj(item) ? '{}' : scalarOut(item)}`);
    }
  }
  return out;
}

function stringify(value) {
  if (Array.isArray(value)) return emitSeq(value, 0).join('\n') + '\n';
  if (isObj(value)) return emitMap(value, 0).join('\n') + '\n';
  return scalarOut(value) + '\n';
}

module.exports = { parse, stringify, YamlError };
