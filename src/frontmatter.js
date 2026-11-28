/**
 * Zero-dependency YAML frontmatter parser & serializer tailored for zsyeh.github.io Astro blog posts.
 * Preserves unknown keys (haloId, haloUrl, githubIssue, etc.) on round-trip edits.
 */

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseInlineArray(raw) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      cur += ch;
      escape = true;
      continue;
    }
    if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
      cur += ch;
      continue;
    }
    if (quote && ch === quote) {
      quote = null;
      cur += ch;
      continue;
    }
    if (!quote && ch === ',') {
      const val = parseScalar(cur);
      if (val !== '') items.push(String(val));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) {
    const val = parseScalar(cur);
    if (val !== '') items.push(String(val));
  }
  return items;
}

export function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { data: {}, body: normalized };
  }

  const yamlText = match[1];
  const body = match[2].replace(/^\n/, '');
  const lines = yamlText.split('\n');
  const data = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2].trim();

    if (rest.startsWith('[') && rest.endsWith(']')) {
      data[key] = parseInlineArray(rest);
    } else if (rest === '' || rest === '|' || rest === '>') {
      // Check for YAML list items or multiline block
      const list = [];
      let blockLines = [];
      let isList = false;
      let j = i + 1;
      while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
        const sub = lines[j];
        const listMatch = sub.match(/^\s*-\s+(.*)$/);
        if (listMatch) {
          isList = true;
          list.push(String(parseScalar(listMatch[1])));
        } else if (sub.trim() !== '') {
          blockLines.push(sub.replace(/^\s{2}/, ''));
        } else if (blockLines.length) {
          blockLines.push('');
        }
        j += 1;
      }
      if (isList) {
        data[key] = list;
        i = j - 1;
      } else if (blockLines.length) {
        data[key] = blockLines.join('\n').trim();
        i = j - 1;
      } else {
        data[key] = '';
      }
    } else {
      data[key] = parseScalar(rest);
    }
  }

  return { data, body };
}

function escapeYamlString(val) {
  return JSON.stringify(String(val ?? ''));
}

function formatInlineArray(arr) {
  const clean = (arr || []).map((s) => String(s).trim()).filter(Boolean);
  return `[${clean.map((s) => escapeYamlString(s)).join(', ')}]`;
}

const ORDERED_KEYS = [
  'haloId',
  'githubIssue',
  'author',
  'source',
  'title',
  'slug',
  'description',
  'pubDate',
  'updatedDate',
  'cover',
  'categories',
  'tags',
  'pinned',
  'draft',
  'haloUrl',
];

export function serializeFrontmatter(data, body) {
  const lines = ['---'];
  const emitted = new Set();

  const emitKey = (key, val) => {
    if (val === undefined || val === null) return;
    if (key === 'cover' && val === '') return;
    if (key === 'draft' && val === false) return; // keep published posts clean unless explicitly drafted
    if (key === 'haloId' && val === '') return;
    if (key === 'haloUrl' && val === '') return;
    if (key === 'githubIssue' && !val) return;

    if (Array.isArray(val)) {
      lines.push(`${key}: ${formatInlineArray(val)}`);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      lines.push(`${key}: ${val}`);
    } else {
      lines.push(`${key}: ${escapeYamlString(val)}`);
    }
    emitted.add(key);
  };

  for (const key of ORDERED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      emitKey(key, data[key]);
    }
  }
  for (const [key, val] of Object.entries(data)) {
    if (!emitted.has(key)) {
      emitKey(key, val);
    }
  }

  lines.push('---', '');
  const cleanBody = String(body || '').replace(/\r\n/g, '\n').trimEnd();
  return `${lines.join('\n')}${cleanBody}\n`;
}

export function formatIsoLocal(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function slugifyTitle(title) {
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 4) return ascii.slice(0, 64);
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${Math.random().toString(36).slice(2, 6)}`;
  return ascii ? `${ascii}-${stamp}` : `post-${stamp}`;
}
