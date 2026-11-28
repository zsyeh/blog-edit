/**
 * GitHub REST & GraphQL client for managing zsyeh/zsyeh.github.io posts, images, and deploy status.
 */

const API_BASE = 'https://api.github.com';

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToUtf8(b64) {
  const binary = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class GitHubBlogClient {
  constructor({ token, owner, repo, branch = 'main', siteUrl = 'https://blog.ehzsy.site' }) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.siteUrl = siteUrl.replace(/\/$/, '');
  }

  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...extra,
    };
  }

  async request(path, options = {}) {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: this.headers(options.headers || {}),
    });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const err = await res.json();
        if (err?.message) msg = `${res.status}: ${err.message}`;
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(msg);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  async verifyAuth() {
    const [user, repoInfo] = await Promise.all([
      this.request('/user'),
      this.request(`/repos/${this.owner}/${this.repo}`),
    ]);
    if (!repoInfo.permissions?.push) {
      throw new Error(`当前 Token 对 ${this.owner}/${this.repo} 没有写入权限（需要 Contents: Read and write）`);
    }
    return { user, repoInfo };
  }

  /**
   * Fetch all markdown posts in src/content/blog in 1 fast GraphQL request (with REST fallback).
   */
  async listAllPosts() {
    try {
      const query = `
        query($owner: String!, $repo: String!, $expr: String!) {
          repository(owner: $owner, name: $repo) {
            object(expression: $expr) {
              ... on Tree {
                entries {
                  name
                  path
                  type
                  oid
                  object {
                    ... on Blob {
                      text
                      byteSize
                    }
                  }
                }
              }
            }
          }
        }
      `;
      const res = await fetch(`${API_BASE}/graphql`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          query,
          variables: {
            owner: this.owner,
            repo: this.repo,
            expr: `${this.branch}:src/content/blog`,
          },
        }),
      });
      if (res.ok) {
        const json = await res.json();
        const entries = json?.data?.repository?.object?.entries;
        if (Array.isArray(entries)) {
          return entries
            .filter((e) => e.type === 'blob' && (e.name.endsWith('.md') || e.name.endsWith('.mdx')))
            .map((e) => ({
              name: e.name,
              path: e.path,
              sha: e.oid,
              content: e.object?.text || '',
            }));
        }
      }
    } catch {
      // Fall back to REST below
    }

    // REST fallback
    const items = await this.request(
      `/repos/${this.owner}/${this.repo}/contents/src/content/blog?ref=${encodeURIComponent(this.branch)}`
    );
    const mdFiles = items.filter((item) => item.type === 'file' && (item.name.endsWith('.md') || item.name.endsWith('.mdx')));
    const results = [];
    const concurrency = 8;
    for (let i = 0; i < mdFiles.length; i += concurrency) {
      const batch = mdFiles.slice(i, i + concurrency);
      const loaded = await Promise.all(
        batch.map(async (f) => {
          const detail = await this.request(
            `/repos/${this.owner}/${this.repo}/contents/${encodeURIComponent(f.path).replace(/%2F/g, '/')}?ref=${encodeURIComponent(this.branch)}`
          );
          return {
            name: f.name,
            path: f.path,
            sha: detail.sha,
            content: base64ToUtf8(detail.content || ''),
          };
        })
      );
      results.push(...loaded);
    }
    return results;
  }

  async savePost({ path, content, sha, message }) {
    const body = {
      message,
      content: utf8ToBase64(content),
      branch: this.branch,
    };
    if (sha) body.sha = sha;
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const res = await this.request(`/repos/${this.owner}/${this.repo}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      sha: res.content.sha,
      path: res.content.path,
      commitSha: res.commit.sha,
      commitUrl: res.commit.html_url,
    };
  }

  async deleteFile({ path, sha, message }) {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    return this.request(`/repos/${this.owner}/${this.repo}/contents/${encodedPath}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        sha,
        branch: this.branch,
      }),
    });
  }

  /**
   * Upload an image file/blob directly into the blog repo's public/article-assets/uploads/<folder>/
   * returning both the clean site-relative path (/article-assets/...) and the immediate GitHub raw URL.
   */
  async uploadImage({ file, folder = 'general', urlMode = 'relative' }) {
    const safeFolder = String(folder || 'general')
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'general';

    const extFromType = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/svg+xml': 'svg',
      'image/avif': 'avif',
    }[file.type];

    const origName = (file.name || 'pasted-image').replace(/\.[^.]+$/, '');
    const origExt = (file.name || '').match(/\.([a-zA-Z0-9]+)$/)?.[1]?.toLowerCase();
    const ext = extFromType || origExt || 'png';
    const cleanBase = origName
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'image';

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 6);
    const filename = `${stamp}-${rand}-${cleanBase}.${ext}`;

    const repoPath = `public/article-assets/uploads/${safeFolder}/${filename}`;
    const sitePath = `/article-assets/uploads/${safeFolder}/${filename}`;
    const rawUrl = `https://raw.githubusercontent.com/${this.owner}/${this.repo}/${this.branch}/${repoPath}`;
    const absoluteUrl = `${this.siteUrl}${sitePath}`;

    const buffer = await file.arrayBuffer();
    const b64 = arrayBufferToBase64(buffer);

    const encodedPath = repoPath.split('/').map(encodeURIComponent).join('/');
    await this.request(`/repos/${this.owner}/${this.repo}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `assets: upload ${filename}`,
        content: b64,
        branch: this.branch,
      }),
    });

    const markdownUrl = urlMode === 'raw'
      ? rawUrl
      : urlMode === 'absolute'
        ? absoluteUrl
        : sitePath;

    return {
      filename,
      repoPath,
      sitePath,
      rawUrl,
      absoluteUrl,
      markdownUrl,
    };
  }

  async getLatestDeployStatus() {
    const data = await this.request(
      `/repos/${this.owner}/${this.repo}/actions/runs?per_page=4`
    );
    const runs = data?.workflow_runs || [];
    const buildRun = runs.find((r) => r.name?.includes('Sync Halo') || r.event === 'push') || runs[0];
    const pagesRun = runs.find((r) => r.name === 'pages-build-deployment');
    return { buildRun, pagesRun };
  }
}
