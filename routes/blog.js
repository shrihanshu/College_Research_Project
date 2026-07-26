/**
 * Blog routes.
 *
 * Serves everything from the pre-built artefacts in content/ that
 * `npm run blog:build` produces from the markdown drafts. Nothing here
 * parses markdown or touches the drafts folder, so this works identically
 * on Vercel as it does locally.
 *
 *   GET /blog            index
 *   GET /blog/:slug      article
 *   GET /sitemap.xml     site + post URLs
 *   GET /rss.xml         full post feed
 */

const fs = require('fs');
const path = require('path');
const express = require('express');

const router = express.Router();

const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'content');
const INDEX_FILE = path.join(CONTENT_DIR, 'posts.json');

// Pages that should appear in the sitemap alongside the posts.
const STATIC_ROUTES = ['/', '/about', '/services', '/solution', '/Product', '/blog', '/ContactUs'];

// ---------------------------------------------------------------------
// Content loading
// ---------------------------------------------------------------------

let cache = null;

/**
 * Read content/posts.json. Cached in production (the file only changes at
 * build time) and re-read on every request in development so a rebuild
 * shows up without restarting the server.
 */
function loadContent() {
    if (cache && process.env.NODE_ENV === 'production') return cache;

    if (!fs.existsSync(INDEX_FILE)) {
        console.warn('[blog] content/posts.json missing - run `npm run blog:build`');
        return { posts: [], tags: [] };
    }

    try {
        const data = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
        cache = { posts: data.posts || [], tags: data.tags || [] };
        return cache;
    } catch (err) {
        console.error('[blog] could not parse content/posts.json:', err.message);
        return { posts: [], tags: [] };
    }
}

/** Rendered article body for one slug, or null if it was never built. */
function loadBody(slug) {
    const file = path.join(CONTENT_DIR, 'posts', `${slug}.html`);
    if (!file.startsWith(path.join(CONTENT_DIR, 'posts'))) return null; // path traversal guard
    if (!fs.existsSync(file)) return null;
    return fs.readFileSync(file, 'utf8');
}

// ---------------------------------------------------------------------
// Helpers shared with the templates
// ---------------------------------------------------------------------

/** Absolute origin for canonical URLs, OG tags and the feeds. */
function originOf(req) {
    if (process.env.SITE_ORIGIN) return process.env.SITE_ORIGIN.replace(/\/$/, '');
    const proto = req.get('x-forwarded-proto') || req.protocol;
    return `${proto}://${req.get('host')}`;
}

/** "2026-07-25" -> "Jul 25, 2026" */
function fmtDate(iso) {
    const d = new Date(iso + 'T00:00:00Z');
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function escapeXml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** Posts sharing the most tags with `post`, newest first, capped at `limit`. */
function findRelated(post, posts, limit = 3) {
    return posts
        .filter((p) => p.slug !== post.slug)
        .map((p) => ({ post: p, overlap: p.tags.filter((t) => post.tags.includes(t)).length }))
        .sort((a, b) => b.overlap - a.overlap || (a.post.date < b.post.date ? 1 : -1))
        .slice(0, limit)
        .map((x) => x.post);
}

// ---------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------

router.get('/blog', (req, res) => {
    const { posts, tags } = loadContent();

    res.render('blog-index', {
        posts,
        tags,
        // Newest post gets the wide featured card; the rest fill the grid.
        featured: posts[0] || null,
        rest: posts.slice(1),
        fmtDate,
        site: { origin: originOf(req) },
    });
});

router.get('/blog/:slug', (req, res, next) => {
    const { posts } = loadContent();
    const index = posts.findIndex((p) => p.slug === req.params.slug);
    if (index === -1) return next();

    const post = posts[index];
    const body = loadBody(post.slug);
    if (body === null) return next();

    res.render('blog-post', {
        post,
        body,
        // posts is newest-first, so the *newer* neighbour sits at index-1.
        prev: posts[index + 1] || null,
        next: posts[index - 1] || null,
        related: findRelated(post, posts),
        fmtDate,
        site: { origin: originOf(req) },
    });
});

router.get('/sitemap.xml', (req, res) => {
    const { posts } = loadContent();
    const origin = originOf(req);
    const today = new Date().toISOString().slice(0, 10);

    const urls = [
        ...STATIC_ROUTES.map((route) => ({
            loc: origin + route,
            lastmod: today,
            priority: route === '/' ? '1.0' : '0.8',
        })),
        ...posts.map((p) => ({
            loc: `${origin}/blog/${p.slug}`,
            lastmod: p.date,
            priority: '0.7',
        })),
    ];

    const xml =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        urls
            .map(
                (u) =>
                    `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n` +
                    `    <lastmod>${u.lastmod}</lastmod>\n` +
                    `    <priority>${u.priority}</priority>\n  </url>`
            )
            .join('\n') +
        '\n</urlset>\n';

    res.type('application/xml').send(xml);
});

router.get('/rss.xml', (req, res) => {
    const { posts } = loadContent();
    const origin = originOf(req);

    const items = posts
        .map(
            (p) =>
                `    <item>\n` +
                `      <title>${escapeXml(p.title)}</title>\n` +
                `      <link>${origin}/blog/${p.slug}</link>\n` +
                `      <guid isPermaLink="true">${origin}/blog/${p.slug}</guid>\n` +
                `      <description>${escapeXml(p.description)}</description>\n` +
                `      <pubDate>${new Date(p.date + 'T09:00:00Z').toUTCString()}</pubDate>\n` +
                `      <dc:creator>${escapeXml(p.author)}</dc:creator>\n` +
                p.tagLabels.map((t) => `      <category>${escapeXml(t)}</category>`).join('\n') +
                `\n    </item>`
        )
        .join('\n');

    const xml =
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">\n' +
        '  <channel>\n' +
        '    <title>CrossTecch Blog</title>\n' +
        `    <link>${origin}/blog</link>\n` +
        '    <description>Engineering notes on QA, AI testing, CI/CD and DevOps.</description>\n' +
        '    <language>en</language>\n' +
        `    <atom:link href="${origin}/rss.xml" rel="self" type="application/rss+xml"/>\n` +
        (items ? items + '\n' : '') +
        '  </channel>\n</rss>\n';

    res.type('application/rss+xml').send(xml);
});

module.exports = router;
