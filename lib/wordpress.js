/**
 * lib/wordpress.js
 * WordPress REST API client.
 *
 * Auth: WordPress Application Passwords (WP 5.6+)
 * Generate in WP Admin → Users → Edit User → Application Passwords
 *
 * Required client config:
 *   wordpress.url          - site URL (e.g. 'https://clientsite.com')
 *   wordpress.username     - WP username
 *   wordpress.appPassword  - Application Password (spaces OK, WP strips them)
 *   wordpress.defaultAuthorId - WP user ID to assign posts to (default: 1)
 */

/**
 * Build Basic auth header from WP config.
 */
function authHeader(wpConfig) {
  const credentials = Buffer.from(
    `${wpConfig.username}:${wpConfig.appPassword}`
  ).toString('base64');
  return `Basic ${credentials}`;
}

/**
 * Make a WordPress REST API request.
 */
async function wpRequest(wpConfig, method, endpoint, body = null) {
  const base = wpConfig.url.replace(/\/$/, '');
  const url = `${base}/wp-json${endpoint}`;

  const options = {
    method,
    headers: {
      Authorization: authHeader(wpConfig),
      'Content-Type': 'application/json',
      'User-Agent': 'SEO-System/1.0',
    },
    signal: AbortSignal.timeout(30000),
  };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(url, options);
  if (!res.ok) {
    let msg = res.statusText;
    try { const e = await res.json(); msg = e.message || e.error || msg; } catch {}
    throw new Error(`WP ${method} ${endpoint} → ${res.status}: ${msg}`);
  }
  return res.json();
}

/**
 * Get the WP post ID of the site's front page (static homepage).
 * Returns null if front page is set to 'posts' (blog index).
 */
export async function getFrontPageId(wpConfig) {
  try {
    const settings = await wpRequest(wpConfig, 'GET', '/wp/v2/settings');
    return settings.page_on_front > 0 ? settings.page_on_front : null;
  } catch {
    return null;
  }
}

/**
 * Find a post or page by its URL path.
 * Handles homepage ('/') via settings API.
 * Returns { id, type, title, link } or null.
 */
export async function findPostByPath(wpConfig, urlPath) {
  const clean = urlPath.replace(/^\/|\/$/g, '');

  // Homepage special case
  if (!clean || clean === '') {
    const frontId = await getFrontPageId(wpConfig);
    if (frontId) {
      const page = await wpRequest(wpConfig, 'GET', `/wp/v2/pages/${frontId}?_fields=id,slug,link,title,type`).catch(() => null);
      if (page) return { ...page, type: 'page' };
    }
    return null;
  }

  // Try pages first, then posts
  for (const type of ['pages', 'posts']) {
    const results = await wpRequest(
      wpConfig, 'GET',
      `/wp/v2/${type}?slug=${encodeURIComponent(clean)}&_fields=id,slug,link,title,type&per_page=1`
    ).catch(() => []);
    if (results.length > 0) return { ...results[0], type: type === 'pages' ? 'page' : 'post' };
  }
  return null;
}

/**
 * Get all pages (for mapping/targeting).
 */
export async function getAllPages(wpConfig) {
  return wpRequest(wpConfig, 'GET', '/wp/v2/pages?per_page=100&_fields=id,slug,link,title,type');
}

/**
 * Get all posts (paginated if needed).
 */
export async function getAllPosts(wpConfig, perPage = 100) {
  return wpRequest(wpConfig, 'GET', `/wp/v2/posts?per_page=${perPage}&_fields=id,slug,link,title,type,status`);
}

/**
 * Get or create a category by name. Returns the category ID.
 */
export async function getOrCreateCategory(wpConfig, name) {
  const slug = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const existing = await wpRequest(wpConfig, 'GET', `/wp/v2/categories?slug=${slug}&per_page=1`).catch(() => []);
  if (existing.length > 0) return existing[0].id;
  const created = await wpRequest(wpConfig, 'POST', '/wp/v2/categories', { name, slug });
  return created.id;
}

/**
 * Create a draft post or page.
 *
 * @param {object} wpConfig
 * @param {object} params
 *   type         - 'post' | 'page' (default: 'post')
 *   title        - Post title
 *   content      - HTML content
 *   slug         - URL slug
 *   meta         - Meta fields object (e.g. AIOSEO fields)
 *   categories   - Array of category IDs (posts only)
 *   tags         - Array of tag IDs (posts only)
 * @returns WP post object
 */
export async function createDraft(wpConfig, { type = 'post', title, content, slug, meta = {}, categories = [], tags = [] }) {
  const body = {
    title,
    content,
    slug,
    status: 'draft',
    meta,
    ...(wpConfig.defaultAuthorId ? { author: wpConfig.defaultAuthorId } : {}),
  };
  if (type === 'post') {
    if (categories.length) body.categories = categories;
    if (tags.length) body.tags = tags;
  }
  return wpRequest(wpConfig, 'POST', `/wp/v2/${type}s`, body);
}

/**
 * Update an existing post.
 */
export async function updatePost(wpConfig, postId, data) {
  return wpRequest(wpConfig, 'POST', `/wp/v2/posts/${postId}`, data);
}

/**
 * Update an existing page.
 */
export async function updatePage(wpConfig, pageId, data) {
  return wpRequest(wpConfig, 'POST', `/wp/v2/pages/${pageId}`, data);
}

/**
 * Update a post or page regardless of type.
 */
export async function updatePostOrPage(wpConfig, post, data) {
  return post.type === 'page'
    ? updatePage(wpConfig, post.id, data)
    : updatePost(wpConfig, post.id, data);
}

/**
 * Test connection and auth. Returns site info or throws.
 */
export async function testConnection(wpConfig) {
  return wpRequest(wpConfig, 'GET', '/wp/v2/users/me?_fields=id,name,roles');
}
