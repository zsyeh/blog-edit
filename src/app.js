import {
  formatIsoLocal,
  parseFrontmatter,
  serializeFrontmatter,
  slugifyTitle,
} from './frontmatter.js';
import { GitHubBlogClient } from './github.js';

const STORAGE_CONFIG = 'eh-blog-edit-config-v1';
const STORAGE_PREFS = 'eh-blog-edit-prefs-v1';
const STORAGE_BACKUP = 'eh-blog-edit-backup-v1';

// Optional runtime Markdown renderer loaded from jsDelivr (with clean built-in fallback)
let markedParse = null;
let purifySanitize = null;

async function initMarkdownLibs() {
  try {
    const [{ marked }, dompurifyMod] = await Promise.all([
      import('https://cdn.jsdelivr.net/npm/marked@15.0.7/lib/marked.esm.js'),
      import('https://cdn.jsdelivr.net/npm/dompurify@3.2.4/dist/purify.es.mjs'),
    ]);
    marked.setOptions({ gfm: true, breaks: true });
    markedParse = (src) => marked.parse(src);
    purifySanitize = (html) => dompurifyMod.default.sanitize(html, { ADD_TAGS: ['figure', 'figcaption'] });
    renderPreview();
  } catch {
    // Fallback renderer already active
  }
}

function fallbackMarkdown(md) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return md
    .replace(/```([\w-]*)\n([\s\S]*?)```/g, (_, _l, code) => `<pre><code>${esc(code)}</code></pre>`)
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1" />')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^> (.*)$/gm, '<blockquote>$1</blockquote>')
    .replace(/^---$/gm, '<hr />')
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/^/, '<p>')
    .replace(/$/, '</p>');
}

// Application state
const state = {
  client: null,
  config: null,
  prefs: {
    author: 'eH',
    urlMode: 'relative', // relative | absolute | raw
  },
  user: null,
  posts: [], // { name, path, sha, raw, data, body }
  filter: 'all',
  search: '',
  current: null, // { isNew, path, sha, originalData, title, slug, description, pubDate, cover, categories, tags, pinned, draft, body }
  dirty: false,
  mode: 'split',
  localImageMap: new Map(), // sitePath / rawUrl -> blob: URL for 0ms preview
  deployTimer: null,
};

const $ = (sel) => document.querySelector(sel);

function toast(msg, kind = '') {
  const root = $('#toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`.trim();
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function toggleTheme() {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  try {
    localStorage.setItem('eh-blog-edit-theme', next);
  } catch {
    // ignore
  }
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_PREFS);
    if (raw) Object.assign(state.prefs, JSON.parse(raw));
  } catch {
    // ignore
  }
}

function savePrefs() {
  try {
    localStorage.setItem(STORAGE_PREFS, JSON.stringify(state.prefs));
  } catch {
    // ignore
  }
}

function toDatetimeLocal(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatShortDate(isoStr) {
  const d = new Date(isoStr || '');
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function estimateStats(body) {
  const cleaned = String(body || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
  const cjk = (cleaned.match(/[\u3400-\u9fff]/g) || []).length;
  const words = cleaned
    .replace(/[\u3400-\u9fff]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const total = cjk + words;
  const mins = Math.max(1, Math.round(cjk / 450 + words / 220));
  return { total, mins };
}

function collectTaxonomies() {
  const catMap = new Map();
  const tagMap = new Map();
  for (const p of state.posts) {
    for (const c of p.data.categories || []) catMap.set(c, (catMap.get(c) || 0) + 1);
    for (const t of p.data.tags || []) tagMap.set(t, (tagMap.get(t) || 0) + 1);
  }
  return {
    categories: [...catMap.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k),
    tags: [...tagMap.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k),
  };
}

// ---------- Auth & Boot ----------

async function connect(config, persist = true) {
  const client = new GitHubBlogClient(config);
  const { user } = await client.verifyAuth();
  state.client = client;
  state.config = config;
  state.user = user;

  if (persist) {
    try {
      localStorage.setItem(STORAGE_CONFIG, JSON.stringify(config));
    } catch {
      // ignore
    }
  }

  $('#user-avatar').src = user.avatar_url;
  $('#user-login').textContent = user.login;
  $('#open-blog-link').href = config.siteUrl;
  $('#deploy-pill').href = `https://github.com/${config.owner}/${config.repo}/actions`;

  $('#login-view').hidden = true;
  $('#studio-view').hidden = false;

  await loadPosts();
  refreshDeployStatus();
}

async function loadPosts(selectPath = null) {
  const listEl = $('#post-list');
  listEl.innerHTML = '<div class="list-loading">正在从 GitHub 拉取全部文章…</div>';
  try {
    const rawFiles = await state.client.listAllPosts();
    const parsed = rawFiles.map((f) => {
      const { data, body } = parseFrontmatter(f.content);
      const pubTime = new Date(data.pubDate || 0).valueOf() || 0;
      return {
        name: f.name,
        path: f.path,
        sha: f.sha,
        raw: f.content,
        data: {
          ...data,
          title: String(data.title || f.name.replace(/\.mdx?$/, '')),
          slug: String(data.slug || f.name.replace(/\.mdx?$/, '')),
          description: String(data.description || ''),
          categories: Array.isArray(data.categories) ? data.categories : [],
          tags: Array.isArray(data.tags) ? data.tags : [],
          pinned: Boolean(data.pinned),
          draft: Boolean(data.draft),
          pubDate: data.pubDate ? String(data.pubDate) : formatIsoLocal(),
        },
        body,
        pubTime,
      };
    });

    parsed.sort((a, b) => {
      if (a.data.draft !== b.data.draft) return a.data.draft ? -1 : 1;
      if (a.data.pinned !== b.data.pinned) return a.data.pinned ? -1 : 1;
      return b.pubTime - a.pubTime;
    });

    state.posts = parsed;
    renderPostList();
    renderSuggestions();

    const target = selectPath
      ? state.posts.find((p) => p.path === selectPath)
      : state.current && !state.current.isNew
        ? state.posts.find((p) => p.path === state.current.path)
        : state.posts[0];

    if (target) {
      openPost(target);
    } else {
      startNewPost();
    }
  } catch (err) {
    listEl.innerHTML = `<div class="list-loading">加载失败：${err.message}</div>`;
    toast(`加载文章失败：${err.message}`, 'err');
  }
}

// ---------- Sidebar List ----------

function renderPostList() {
  const all = state.posts.length;
  const pub = state.posts.filter((p) => !p.data.draft).length;
  const draft = state.posts.filter((p) => p.data.draft).length;
  const pin = state.posts.filter((p) => p.data.pinned).length;

  $('#count-all').textContent = String(all);
  $('#count-pub').textContent = String(pub);
  $('#count-draft').textContent = String(draft);
  $('#count-pin').textContent = String(pin);

  const q = state.search.trim().toLowerCase();
  const filtered = state.posts.filter((p) => {
    if (state.filter === 'published' && p.data.draft) return false;
    if (state.filter === 'draft' && !p.data.draft) return false;
    if (state.filter === 'pinned' && !p.data.pinned) return false;
    if (!q) return true;
    const hay = `${p.data.title} ${p.data.slug} ${p.data.categories.join(' ')} ${p.data.tags.join(' ')}`.toLowerCase();
    return hay.includes(q);
  });

  const listEl = $('#post-list');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="list-loading">没有匹配的文章</div>';
    return;
  }

  listEl.innerHTML = '';
  for (const post of filtered) {
    const item = document.createElement('div');
    const isActive = state.current && !state.current.isNew && state.current.path === post.path;
    item.className = `post-item ${isActive ? 'active' : ''} ${post.data.draft ? 'is-draft' : ''}`.trim();
    item.setAttribute('role', 'button');
    item.tabIndex = 0;

    const titleEl = document.createElement('div');
    titleEl.className = 'post-item-title';
    titleEl.textContent = post.data.title;

    const metaRow = document.createElement('div');
    metaRow.className = 'post-item-meta';

    const tagsBox = document.createElement('div');
    tagsBox.className = 'post-item-tags';
    if (post.data.draft) {
      const b = document.createElement('span');
      b.className = 'mini-badge mini-draft';
      b.textContent = '已下架';
      tagsBox.appendChild(b);
    }
    if (post.data.pinned) {
      const b = document.createElement('span');
      b.className = 'mini-badge mini-pin';
      b.textContent = '置顶';
      tagsBox.appendChild(b);
    }
    if (post.data.categories[0]) {
      const c = document.createElement('span');
      c.className = 'mini-badge mini-cat';
      c.textContent = post.data.categories[0];
      tagsBox.appendChild(c);
    }
    const dateSpan = document.createElement('span');
    dateSpan.textContent = formatShortDate(post.data.pubDate);
    tagsBox.appendChild(dateSpan);

    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'quick-toggle';
    quickBtn.textContent = post.data.draft ? '上架' : '下架';
    quickBtn.title = post.data.draft ? '重新上架发布到博客' : '临时下架（隐藏但保留文件）';
    quickBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      quickToggleDraft(post);
    });

    metaRow.appendChild(tagsBox);
    metaRow.appendChild(quickBtn);
    item.appendChild(titleEl);
    item.appendChild(metaRow);

    item.addEventListener('click', () => {
      if (state.dirty && !confirm('当前文章有未保存的改动，确定切换吗？')) return;
      openPost(post);
      $('#sidebar').classList.remove('open');
    });

    listEl.appendChild(item);
  }
}

// ---------- Editor Lifecycle ----------

function openPost(post) {
  state.current = {
    isNew: false,
    path: post.path,
    sha: post.sha,
    originalData: { ...post.data },
    title: post.data.title,
    slug: post.data.slug,
    description: post.data.description,
    pubDate: post.data.pubDate,
    cover: post.data.cover || '',
    categories: [...post.data.categories],
    tags: [...post.data.tags],
    pinned: Boolean(post.data.pinned),
    draft: Boolean(post.data.draft),
    body: post.body,
  };
  setDirty(false);
  syncFormFromCurrent();
  renderPostList();
}

function startNewPost() {
  if (state.dirty && !confirm('当前文章有未保存的改动，确定新建文章吗？')) return;
  const nowIso = formatIsoLocal();
  state.current = {
    isNew: true,
    path: '',
    sha: null,
    originalData: {
      author: state.prefs.author || 'eH',
      source: 'GitHub',
    },
    title: '',
    slug: '',
    description: '',
    pubDate: nowIso,
    cover: '',
    categories: [],
    tags: [],
    pinned: false,
    draft: false,
    body: '',
  };
  setDirty(false);
  syncFormFromCurrent();
  renderPostList();
  $('#meta-panel').hidden = false;
  $('#meta-toggle-btn').textContent = '隐藏元信息';
  $('#field-title').focus();
}

function syncFormFromCurrent() {
  const cur = state.current;
  if (!cur) return;

  $('#field-title').value = cur.title;
  $('#field-slug').value = cur.slug;
  $('#field-desc').value = cur.description;
  $('#field-date').value = toDatetimeLocal(cur.pubDate);
  $('#field-cover').value = cur.cover;
  $('#field-pinned').checked = cur.pinned;
  $('#field-draft').checked = cur.draft;
  $('#md-textarea').value = cur.body;

  renderChips('cat');
  renderChips('tag');
  syncActionBar();
  renderPreview();
  updateWordStats();
}

function syncActionBar() {
  const cur = state.current;
  if (!cur) return;

  const badge = $('#post-status-badge');
  const unpubBtn = $('#unpublish-btn');
  const liveBtn = $('#view-live-btn');
  const delBtn = $('#delete-btn');
  const saveBtn = $('#save-btn');

  if (cur.isNew) {
    badge.className = 'badge badge-new';
    badge.textContent = cur.draft ? '新草稿（未保存）' : '新文章（未发布）';
    unpubBtn.hidden = true;
    liveBtn.hidden = true;
    delBtn.hidden = true;
    saveBtn.textContent = cur.draft ? '保存为草稿' : '发布文章';
  } else if (cur.draft) {
    badge.className = 'badge badge-draft';
    badge.textContent = '已临时下架';
    unpubBtn.hidden = false;
    unpubBtn.className = 'btn btn-success btn-sm';
    unpubBtn.textContent = '重新上架';
    liveBtn.hidden = true;
    delBtn.hidden = false;
    saveBtn.textContent = '保存草稿';
  } else {
    badge.className = 'badge badge-pub';
    badge.textContent = '已发布';
    unpubBtn.hidden = false;
    unpubBtn.className = 'btn btn-warn btn-sm';
    unpubBtn.textContent = '临时下架';
    liveBtn.hidden = false;
    liveBtn.href = `${state.config.siteUrl}/posts/${encodeURIComponent(cur.slug)}/`;
    delBtn.hidden = false;
    saveBtn.textContent = '保存并发布';
  }
}

function setDirty(flag) {
  state.dirty = flag;
  $('#dirty-indicator').hidden = !flag;
  if (flag && state.current) {
    try {
      localStorage.setItem(STORAGE_BACKUP, JSON.stringify({
        savedAt: Date.now(),
        path: state.current.path,
        title: state.current.title,
        body: state.current.body,
      }));
    } catch {
      // ignore
    }
  }
}

// ---------- Chips & Taxonomy Suggestions ----------

function renderChips(kind) {
  const cur = state.current;
  if (!cur) return;
  const list = kind === 'cat' ? cur.categories : cur.tags;
  const container = $(kind === 'cat' ? '#cat-chips' : '#tag-chips');
  container.innerHTML = '';

  list.forEach((val, idx) => {
    const chip = document.createElement('span');
    chip.className = kind === 'cat' ? 'chip' : 'chip tag-chip';
    chip.textContent = kind === 'cat' ? val : `#${val}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.setAttribute('aria-label', `移除 ${val}`);
    btn.addEventListener('click', () => {
      list.splice(idx, 1);
      setDirty(true);
      renderChips(kind);
    });
    chip.appendChild(btn);
    container.appendChild(chip);
  });
}

function addChip(kind, rawValue) {
  const cur = state.current;
  if (!cur) return;
  const list = kind === 'cat' ? cur.categories : cur.tags;
  const parts = String(rawValue || '')
    .split(/[,，\n]/)
    .map((s) => s.replace(/^#+/, '').trim())
    .filter(Boolean);
  let changed = false;
  for (const val of parts) {
    if (!list.includes(val)) {
      list.push(val);
      changed = true;
    }
  }
  if (changed) {
    setDirty(true);
    renderChips(kind);
  }
}

function renderSuggestions() {
  const { categories, tags } = collectTaxonomies();

  const catBox = $('#cat-suggestions');
  catBox.innerHTML = '';
  categories.slice(0, 8).forEach((cat) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sug-btn';
    b.textContent = `+ ${cat}`;
    b.addEventListener('click', () => addChip('cat', cat));
    catBox.appendChild(b);
  });

  const tagBox = $('#tag-suggestions');
  tagBox.innerHTML = '';
  tags.slice(0, 10).forEach((tag) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sug-btn';
    b.textContent = `+ #${tag}`;
    b.addEventListener('click', () => addChip('tag', tag));
    tagBox.appendChild(b);
  });
}

// ---------- Markdown Preview & Image Resolution ----------

function resolvePreviewImageUrl(src) {
  if (!src) return src;
  if (state.localImageMap.has(src)) return state.localImageMap.get(src);
  if (src.startsWith('/article-assets/') || src.startsWith('/halo-assets/')) {
    return `https://raw.githubusercontent.com/${state.config.owner}/${state.config.repo}/${state.config.branch}/public${src}`;
  }
  if (state.config && src.startsWith(`${state.config.siteUrl}/article-assets/`)) {
    const rel = src.slice(state.config.siteUrl.length);
    if (state.localImageMap.has(rel)) return state.localImageMap.get(rel);
    return `https://raw.githubusercontent.com/${state.config.owner}/${state.config.repo}/${state.config.branch}/public${rel}`;
  }
  return src;
}

function renderPreview() {
  const cur = state.current;
  if (!cur) return;
  const preview = $('#md-preview');
  const rawHtml = markedParse ? markedParse(cur.body || '') : fallbackMarkdown(cur.body || '');
  const safeHtml = purifySanitize ? purifySanitize(rawHtml) : rawHtml;

  const titleHtml = cur.title ? `<h1>${cur.title.replace(/</g, '&lt;')}</h1>` : '';
  preview.innerHTML = titleHtml + safeHtml;

  preview.querySelectorAll('img').forEach((img) => {
    const orig = img.getAttribute('src') || '';
    const resolved = resolvePreviewImageUrl(orig);
    if (resolved !== orig) img.setAttribute('src', resolved);
  });
}

function updateWordStats() {
  const { total, mins } = estimateStats(state.current?.body || '');
  $('#word-stats').textContent = `${total} 字 · ${mins} min`;
}

// ---------- GitHub-Style Image Paste & Drag-Drop Upload ----------

function insertAtCursor(textarea, text) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  textarea.value = before + text + after;
  const pos = start + text.length;
  textarea.setSelectionRange(pos, pos);
  state.current.body = textarea.value;
  setDirty(true);
  renderPreview();
  updateWordStats();
}

function replaceTextInEditor(textarea, needle, replacement) {
  const idx = textarea.value.indexOf(needle);
  if (idx === -1) return;
  const selStart = textarea.selectionStart;
  const selEnd = textarea.selectionEnd;
  textarea.value = textarea.value.slice(0, idx) + replacement + textarea.value.slice(idx + needle.length);
  const delta = replacement.length - needle.length;
  const newStart = selStart > idx ? Math.max(idx, selStart + delta) : selStart;
  const newEnd = selEnd > idx ? Math.max(idx, selEnd + delta) : selEnd;
  textarea.setSelectionRange(newStart, newEnd);
  state.current.body = textarea.value;
  setDirty(true);
  renderPreview();
  updateWordStats();
}

async function handleImageFiles(files) {
  const imgFiles = [...files].filter((f) => f && f.type.startsWith('image/'));
  if (!imgFiles.length) return;

  const textarea = $('#md-textarea');
  const statusEl = $('#upload-status');
  statusEl.hidden = false;

  const folder = state.current.slug || slugifyTitle(state.current.title || 'uploads');

  for (let i = 0; i < imgFiles.length; i += 1) {
    const file = imgFiles[i];
    const displayName = file.name || `image-${Date.now()}.png`;
    const placeholder = `![Uploading ${displayName}...](uploading-${Date.now()}-${i})`;
    statusEl.textContent = `正在上传图片 (${i + 1}/${imgFiles.length})…`;

    insertAtCursor(textarea, `\n${placeholder}\n`);

    try {
      const blobUrl = URL.createObjectURL(file);
      const uploaded = await state.client.uploadImage({
        file,
        folder,
        urlMode: state.prefs.urlMode,
      });

      // Cache blob URL under all possible URL forms for instant 0ms preview
      state.localImageMap.set(uploaded.sitePath, blobUrl);
      state.localImageMap.set(uploaded.rawUrl, blobUrl);
      state.localImageMap.set(uploaded.absoluteUrl, blobUrl);
      state.localImageMap.set(uploaded.markdownUrl, blobUrl);

      const alt = displayName.replace(/\.[^.]+$/, '');
      replaceTextInEditor(textarea, placeholder, `![${alt}](${uploaded.markdownUrl})`);
      toast(`图片已上传到 GitHub 图床：${uploaded.filename}`, 'ok');
    } catch (err) {
      replaceTextInEditor(textarea, placeholder, `<!-- 图片上传失败: ${err.message} -->`);
      toast(`图片上传失败：${err.message}`, 'err');
    }
  }

  statusEl.hidden = true;
}

// ---------- Save, Unpublish, Delete ----------

function buildDocument() {
  const cur = state.current;
  const title = cur.title.trim();
  if (!title) throw new Error('请先填写文章标题');

  const slug = (cur.slug.trim() || slugifyTitle(title))
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error('请填写合法的 URL Slug（英文/数字/连字符）');

  cur.slug = slug;
  $('#field-slug').value = slug;

  const pubDateIso = $('#field-date').value
    ? formatIsoLocal(new Date($('#field-date').value))
    : cur.pubDate || formatIsoLocal();

  const data = {
    ...cur.originalData,
    author: cur.originalData?.author || state.prefs.author || 'eH',
    source: cur.originalData?.source || 'GitHub',
    title,
    slug,
    description: cur.description.trim(),
    pubDate: pubDateIso,
    updatedDate: formatIsoLocal(new Date()),
    cover: cur.cover.trim(),
    categories: cur.categories,
    tags: cur.tags,
    pinned: Boolean(cur.pinned),
    draft: Boolean(cur.draft),
  };

  const path = cur.isNew ? `src/content/blog/${slug}.md` : cur.path;
  const markdown = serializeFrontmatter(data, cur.body);
  return { path, data, markdown };
}

async function saveCurrentPost(customMessage = null) {
  const saveBtn = $('#save-btn');
  const unpubBtn = $('#unpublish-btn');
  try {
    const { path, data, markdown } = buildDocument();
    saveBtn.disabled = true;
    unpubBtn.disabled = true;
    saveBtn.textContent = '提交中…';

    const actionVerb = state.current.isNew
      ? (data.draft ? 'draft' : 'publish')
      : (data.draft ? 'unpublish/save draft' : 'update');
    const message = customMessage || `content: ${actionVerb} ${data.slug}`;

    const res = await state.client.savePost({
      path,
      content: markdown,
      sha: state.current.sha,
      message,
    });

    state.current.isNew = false;
    state.current.path = res.path;
    state.current.sha = res.sha;
    state.current.originalData = { ...data };
    setDirty(false);
    try { localStorage.removeItem(STORAGE_BACKUP); } catch { /* ignore */ }

    toast(data.draft ? '已保存为下架草稿，GitHub Actions 正在更新站点' : '已发布到 GitHub，正在自动构建博客', 'ok');
    await loadPosts(res.path);
    scheduleDeployPoll();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    saveBtn.disabled = false;
    unpubBtn.disabled = false;
    syncActionBar();
  }
}

async function toggleCurrentDraft() {
  if (!state.current || state.current.isNew) return;
  const nextDraft = !state.current.draft;
  state.current.draft = nextDraft;
  $('#field-draft').checked = nextDraft;
  const msg = nextDraft
    ? `content: unpublish ${state.current.slug}`
    : `content: republish ${state.current.slug}`;
  await saveCurrentPost(msg);
}

async function quickToggleDraft(post) {
  const nextDraft = !post.data.draft;
  const label = nextDraft ? '临时下架' : '重新上架';
  try {
    const updatedData = {
      ...post.data,
      draft: nextDraft,
      updatedDate: formatIsoLocal(new Date()),
    };
    const markdown = serializeFrontmatter(updatedData, post.body);
    await state.client.savePost({
      path: post.path,
      content: markdown,
      sha: post.sha,
      message: `content: ${nextDraft ? 'unpublish' : 'republish'} ${post.data.slug}`,
    });
    toast(`「${post.data.title}」已${label}`, 'ok');
    const keepPath = state.current?.path || post.path;
    await loadPosts(keepPath);
    scheduleDeployPoll();
  } catch (err) {
    toast(`${label}失败：${err.message}`, 'err');
  }
}

async function deleteCurrentPost() {
  const cur = state.current;
  if (!cur || cur.isNew) return;
  const ok = confirm(`确定永久删除「${cur.title}」吗？\n\n如果只是想暂时隐藏，建议使用「临时下架」。`);
  if (!ok) return;

  try {
    await state.client.deleteFile({
      path: cur.path,
      sha: cur.sha,
      message: `content: delete ${cur.slug}`,
    });
    toast(`已删除「${cur.title}」`, 'ok');
    state.current = null;
    setDirty(false);
    await loadPosts();
    scheduleDeployPoll();
  } catch (err) {
    toast(`删除失败：${err.message}`, 'err');
  }
}

// ---------- Deploy Status Poller ----------

async function refreshDeployStatus() {
  if (!state.client) return;
  const pill = $('#deploy-pill');
  const text = $('#deploy-text');
  try {
    const { buildRun, pagesRun } = await state.client.getLatestDeployStatus();
    const active = [buildRun, pagesRun].find((r) => r && r.status !== 'completed');
    if (active) {
      pill.className = 'deploy-pill building';
      text.textContent = active.name === 'pages-build-deployment' ? 'Pages 部署中…' : 'Astro 构建中…';
      pill.href = active.html_url;
      return true;
    }
    const latest = pagesRun || buildRun;
    if (latest?.conclusion === 'success') {
      pill.className = 'deploy-pill ok';
      text.textContent = '博客已上线 ✓';
      pill.href = latest.html_url;
    } else if (latest) {
      pill.className = 'deploy-pill fail';
      text.textContent = `构建状态: ${latest.conclusion || latest.status}`;
      pill.href = latest.html_url;
    }
  } catch {
    // Actions permission might be omitted; keep pill unobtrusive
    pill.className = 'deploy-pill';
    text.textContent = 'Actions';
  }
  return false;
}

function scheduleDeployPoll() {
  if (state.deployTimer) clearInterval(state.deployTimer);
  let ticks = 0;
  setTimeout(async () => {
    await refreshDeployStatus();
    state.deployTimer = setInterval(async () => {
      ticks += 1;
      const stillRunning = await refreshDeployStatus();
      if (!stillRunning || ticks >= 24) {
        clearInterval(state.deployTimer);
        state.deployTimer = null;
      }
    }, 5000);
  }, 3500);
}

// ---------- Markdown Toolbar Actions ----------

function applyFormat(kind) {
  const ta = $('#md-textarea');
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const selected = ta.value.slice(start, end);

  const wrap = (prefix, suffix, placeholder) => {
    const content = selected || placeholder;
    const text = `${prefix}${content}${suffix}`;
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    ta.focus();
    ta.setSelectionRange(start + prefix.length, start + prefix.length + content.length);
  };

  if (kind === 'bold') wrap('**', '**', '加粗文字');
  else if (kind === 'italic') wrap('*', '*', '斜体文字');
  else if (kind === 'code') wrap('`', '`', 'code');
  else if (kind === 'h2') wrap('\n## ', '\n', '二级标题');
  else if (kind === 'h3') wrap('\n### ', '\n', '三级标题');
  else if (kind === 'quote') wrap('\n> ', '\n', '引用内容');
  else if (kind === 'codeblock') wrap('\n```bash\n', '\n```\n', '# code here');
  else if (kind === 'link') wrap('[', '](https://)', selected || '链接文字');

  state.current.body = ta.value;
  setDirty(true);
  renderPreview();
  updateWordStats();
}

// ---------- Event Bindings ----------

function bindEvents() {
  $('#theme-btn').addEventListener('click', toggleTheme);
  $('#login-theme-btn').addEventListener('click', toggleTheme);

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#login-error');
    const btn = $('#login-submit');
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = '验证中…';

    try {
      const config = {
        token: $('#login-token').value.trim(),
        owner: $('#login-owner').value.trim() || 'zsyeh',
        repo: $('#login-repo').value.trim() || 'zsyeh.github.io',
        branch: $('#login-branch').value.trim() || 'main',
        siteUrl: ($('#login-site').value.trim() || 'https://blog.ehzsy.site').replace(/\/$/, ''),
      };
      await connect(config, true);
      toast('登录成功', 'ok');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = '验证并进入控制台';
    }
  });

  $('#logout-btn').addEventListener('click', () => {
    if (!confirm('退出登录并清除浏览器本地保存的 Token？')) return;
    localStorage.removeItem(STORAGE_CONFIG);
    state.client = null;
    $('#studio-view').hidden = true;
    $('#login-view').hidden = false;
    $('#login-token').value = '';
  });

  $('#sidebar-toggle').addEventListener('click', () => {
    $('#sidebar').classList.toggle('open');
  });

  $('#new-post-btn').addEventListener('click', () => {
    startNewPost();
    $('#sidebar').classList.remove('open');
  });

  $('#refresh-btn').addEventListener('click', () => loadPosts());

  $('#list-search').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderPostList();
  });

  document.querySelectorAll('.status-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.status-tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.filter = tab.dataset.filter || 'all';
      renderPostList();
    });
  });

  // View modes
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.mode = btn.dataset.mode;
      const panes = $('#editor-panes');
      panes.className = `editor-panes mode-${state.mode}`;
    });
  });

  $('#meta-toggle-btn').addEventListener('click', () => {
    const panel = $('#meta-panel');
    panel.hidden = !panel.hidden;
    $('#meta-toggle-btn').textContent = panel.hidden ? '展开元信息' : '隐藏元信息';
  });

  // Form bindings
  $('#field-title').addEventListener('input', (e) => {
    state.current.title = e.target.value;
    setDirty(true);
    renderPreview();
  });
  $('#field-slug').addEventListener('input', (e) => {
    state.current.slug = e.target.value;
    setDirty(true);
  });
  $('#gen-slug-btn').addEventListener('click', () => {
    const slug = slugifyTitle(state.current.title);
    state.current.slug = slug;
    $('#field-slug').value = slug;
    setDirty(true);
  });
  $('#field-desc').addEventListener('input', (e) => {
    state.current.description = e.target.value;
    setDirty(true);
  });
  $('#field-date').addEventListener('input', (e) => {
    if (e.target.value) state.current.pubDate = formatIsoLocal(new Date(e.target.value));
    setDirty(true);
  });
  $('#field-cover').addEventListener('input', (e) => {
    state.current.cover = e.target.value;
    setDirty(true);
  });
  $('#field-pinned').addEventListener('change', (e) => {
    state.current.pinned = e.target.checked;
    setDirty(true);
  });
  $('#field-draft').addEventListener('change', (e) => {
    state.current.draft = e.target.checked;
    setDirty(true);
    syncActionBar();
  });

  // Chip inputs
  ['cat', 'tag'].forEach((kind) => {
    const inp = $(kind === 'cat' ? '#cat-input' : '#tag-input');
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault();
        if (inp.value.trim()) {
          addChip(kind, inp.value);
          inp.value = '';
        }
      } else if (e.key === 'Backspace' && !inp.value) {
        const list = kind === 'cat' ? state.current.categories : state.current.tags;
        if (list.length) {
          list.pop();
          setDirty(true);
          renderChips(kind);
        }
      }
    });
    inp.addEventListener('blur', () => {
      if (inp.value.trim()) {
        addChip(kind, inp.value);
        inp.value = '';
      }
    });
  });

  // Cover upload
  $('#upload-cover-btn').addEventListener('click', () => $('#cover-file-input').click());
  $('#cover-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const folder = state.current.slug || slugifyTitle(state.current.title || 'covers');
    toast('正在上传封面图…');
    try {
      const uploaded = await state.client.uploadImage({ file, folder, urlMode: 'absolute' });
      state.current.cover = uploaded.absoluteUrl;
      $('#field-cover').value = uploaded.absoluteUrl;
      setDirty(true);
      toast('封面图已上传并填入', 'ok');
    } catch (err) {
      toast(`封面上传失败：${err.message}`, 'err');
    }
  });

  // Markdown editor input, paste, drag-drop, tab
  const ta = $('#md-textarea');
  ta.addEventListener('input', () => {
    state.current.body = ta.value;
    setDirty(true);
    renderPreview();
    updateWordStats();
  });

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      insertAtCursor(ta, '  ');
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      applyFormat('bold');
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      applyFormat('link');
    }
  });

  // Paste image directly like GitHub!
  ta.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      handleImageFiles(files);
    }
  });

  // Drag & drop images directly onto editor
  const dz = $('#editor-dropzone');
  const overlay = $('#drop-overlay');
  let dragDepth = 0;
  dz.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth += 1;
    overlay.hidden = false;
  });
  dz.addEventListener('dragover', (e) => e.preventDefault());
  dz.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay.hidden = true;
  });
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay.hidden = true;
    if (e.dataTransfer?.files?.length) {
      handleImageFiles(e.dataTransfer.files);
    }
  });

  // Toolbar buttons
  document.querySelectorAll('.md-tools button[data-md]').forEach((btn) => {
    btn.addEventListener('click', () => applyFormat(btn.dataset.md));
  });
  $('#upload-img-btn').addEventListener('click', () => $('#img-file-input').click());
  $('#img-file-input').addEventListener('change', (e) => {
    if (e.target.files?.length) handleImageFiles(e.target.files);
    e.target.value = '';
  });

  // Action bar buttons
  $('#save-btn').addEventListener('click', () => saveCurrentPost());
  $('#unpublish-btn').addEventListener('click', () => toggleCurrentDraft());
  $('#delete-btn').addEventListener('click', () => deleteCurrentPost());

  // Global Ctrl/Cmd+S shortcut
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && !$('#studio-view').hidden) {
      e.preventDefault();
      saveCurrentPost();
    }
  });

  // Settings modal
  const openSettings = () => {
    $('#set-author').value = state.prefs.author;
    $('#set-url-mode').value = state.prefs.urlMode;
    $('#settings-modal').hidden = false;
  };
  const closeSettings = () => { $('#settings-modal').hidden = true; };
  $('#settings-btn').addEventListener('click', openSettings);
  $('#settings-close').addEventListener('click', closeSettings);
  $('#settings-modal').addEventListener('click', (e) => {
    if (e.target === $('#settings-modal')) closeSettings();
  });
  $('#settings-save').addEventListener('click', () => {
    state.prefs.author = $('#set-author').value.trim() || 'eH';
    state.prefs.urlMode = $('#set-url-mode').value;
    savePrefs();
    closeSettings();
    toast('设置已保存', 'ok');
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// ---------- Startup ----------

async function boot() {
  loadPrefs();
  bindEvents();
  initMarkdownLibs();

  try {
    const saved = localStorage.getItem(STORAGE_CONFIG);
    if (saved) {
      const cfg = JSON.parse(saved);
      if (cfg?.token && cfg?.owner && cfg?.repo) {
        $('#login-token').value = cfg.token;
        $('#login-owner').value = cfg.owner;
        $('#login-repo').value = cfg.repo;
        $('#login-branch').value = cfg.branch || 'main';
        $('#login-site').value = cfg.siteUrl || 'https://blog.ehzsy.site';
        await connect(cfg, false);
      }
    }
  } catch (err) {
    toast(`自动登录失败，请重新验证 Token：${err.message}`, 'err');
  }
}

boot();
