#!/usr/bin/env node
/**
 * Blog build step.
 *
 * Reads the markdown drafts that live OUTSIDE this repo (~/Blogs/drafts by
 * default), converts each one to HTML, and writes the result into content/
 * inside the site:
 *
 *   content/posts.json        - metadata for every post, newest first
 *   content/posts/<slug>.html - the rendered article body
 *
 * Everything under content/ is committed, so the deployed site never needs
 * the Blogs folder and never parses markdown at request time. marked and
 * gray-matter are devDependencies for exactly that reason.
 *
 * Usage:
 *   npm run blog:build                    # skips draft: true
 *   BLOG_INCLUDE_DRAFTS=1 npm run blog:build
 *   BLOG_SOURCE=/some/other/dir npm run blog:build
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const matter = require('gray-matter');
const { marked } = require('marked');

const SOURCE_DIR = process.env.BLOG_SOURCE || path.join(os.homedir(), 'Blogs', 'drafts');
const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'content');
const POSTS_DIR = path.join(CONTENT_DIR, 'posts');
const IMAGE_DIR = path.join(ROOT, 'images', 'blog');
const INCLUDE_DRAFTS = process.env.BLOG_INCLUDE_DRAFTS === '1';

const WORDS_PER_MINUTE = 220;

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

/** Turn a heading's text into a URL-safe anchor id. */
function slugify(text) {
    return String(text)
        .toLowerCase()
        .replace(/<[^>]+>/g, '')
        .replace(/[^\w\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .slice(0, 80);
}

/** Escape text that gets interpolated into HTML/XML we build by hand. */
function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** "test-automation" -> "Test Automation" for tag pills. */
function humanizeTag(tag) {
    const special = {
        qa: 'QA',
        ai: 'AI',
        'ci-cd': 'CI/CD',
        devops: 'DevOps',
        seo: 'SEO',
        llm: 'LLM',
        api: 'API',
        sre: 'SRE',
        github: 'GitHub',
        gitlab: 'GitLab',
        'github-actions': 'GitHub Actions',
        'ai-testing': 'AI Testing',
    };
    if (special[tag]) return special[tag];
    return String(tag)
        .split('-')
        .map((word) => (special[word] ? special[word] : word.charAt(0).toUpperCase() + word.slice(1)))
        .join(' ');
}

/**
 * Frontmatter dates parse as JS Date via YAML. Normalize whatever we get
 * (Date, "2026-07-25", timestamp) to a plain YYYY-MM-DD string so the
 * templates never have to care.
 */
function normalizeDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

/**
 * The drafts open with an H1 that repeats the frontmatter title, then an
 * italic "9 min read" line. Both are rendered by the page template, so
 * strip them from the body to avoid showing each twice.
 */
function stripDuplicateHeader(markdown) {
    return markdown
        .replace(/^\s*#\s+.*\n/, '')
        .replace(/^\s*\*\d+\s*min read\*\s*\n/im, '')
        .trimStart();
}

/**
 * The writing pipeline appends author-facing appendices - "Appendix: SEO
 * Metadata", "Appendix: Image Plan", and the AEO/GEO/term-coverage notes
 * under them. Those are working notes for whoever edits the draft, not
 * something a reader should see, so everything from the first Appendix
 * heading onward is cut before rendering.
 */
function stripAppendices(markdown) {
    const match = markdown.match(/\n#{2,3}\s+Appendix\b/i);
    if (!match) return markdown;
    // Also drop a trailing `---` rule that separated it from the body.
    return markdown.slice(0, match.index).replace(/\n+-{3,}\s*$/, '').trimEnd() + '\n';
}

/** Plain-text excerpt from the first real paragraph of the body. */
function buildExcerpt(markdown, limit = 180) {
    const paragraph = markdown
        .split(/\n{2,}/)
        .map((block) => block.trim())
        .find(
            (block) =>
                block &&
                !block.startsWith('#') &&
                !block.startsWith('<!--') &&
                !block.startsWith('>') &&
                !block.startsWith('|') &&
                !block.startsWith('```') &&
                !block.startsWith('*') &&
                !block.startsWith('-')
        );

    if (!paragraph) return '';

    const text = paragraph
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // links -> label
        .replace(/[*_`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (text.length <= limit) return text;
    return text.slice(0, text.lastIndexOf(' ', limit)).trim() + '…';
}

// ---------------------------------------------------------------------
// Markdown -> HTML
// ---------------------------------------------------------------------

/**
 * Render one post body. Alongside the HTML we collect the H2/H3 headings
 * (with the ids we just assigned) so the article page can build its table
 * of contents without re-parsing anything at runtime.
 */
function renderBody(markdown) {
    const toc = [];
    const usedIds = new Set();

    const renderer = new marked.Renderer();

    // marked 12 hands renderers positional args, with inline content
    // already parsed to HTML.
    renderer.heading = function heading(text, level) {
        const base = slugify(text) || `section-${toc.length + 1}`;
        let unique = base;
        let n = 2;
        while (usedIds.has(unique)) unique = `${base}-${n++}`;
        usedIds.add(unique);

        if (level === 2 || level === 3) {
            toc.push({ id: unique, text: text.replace(/<[^>]+>/g, ''), level });
        }
        return `<h${level} id="${unique}">${text}</h${level}>\n`;
    };

    // Tables need a wrapper so they can scroll horizontally on mobile
    // instead of blowing out the page width.
    const baseTable = renderer.table.bind(renderer);
    renderer.table = function table(header, body) {
        return `<div class="tbl-wrap">${baseTable(header, body)}</div>\n`;
    };

    // External links open in a new tab; internal ones stay put.
    renderer.link = function link(href, title, text) {
        const isExternal = /^https?:\/\//i.test(href) && !/crosstecch\.com/i.test(href);
        const attrs = [
            `href="${escapeHtml(href)}"`,
            title ? `title="${escapeHtml(title)}"` : '',
            isExternal ? 'target="_blank" rel="noopener noreferrer"' : '',
        ]
            .filter(Boolean)
            .join(' ');
        return `<a ${attrs}>${text}</a>`;
    };

    // Lazy-load inline images and let CSS round/scale them.
    renderer.image = function image(href, title, text) {
        const src = /^https?:\/\//i.test(href) ? href : `/images/blog/${href.replace(/^\.?\//, '')}`;
        return `<figure class="post-fig"><img loading="lazy" src="${escapeHtml(src)}" alt="${escapeHtml(
            text || ''
        )}">${title ? `<figcaption>${escapeHtml(title)}</figcaption>` : ''}</figure>`;
    };

    let html = marked.parse(markdown, { renderer, gfm: true, breaks: false });

    // The drafts use two recurring editorial devices. Tag them so the
    // stylesheet can give each its own treatment instead of rendering
    // them as anonymous bold paragraphs.
    html = html.replace(
        /<p><strong>TL;DR<\/strong><\/p>\s*<ol>/g,
        '<div class="callout callout--tldr"><p class="callout__label">TL;DR</p><ol>'
    );
    html = html.replace(/(<div class="callout callout--tldr">[\s\S]*?<\/ol>)/g, '$1</div>');
    html = html.replace(
        /<p><strong>The bottom line:([\s\S]*?)<\/strong><\/p>/g,
        '<p class="callout callout--bottom"><strong>The bottom line:</strong>$1</p>'
    );

    return { html, toc };
}

// ---------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------

function build() {
    if (!fs.existsSync(SOURCE_DIR)) {
        console.error(`✗ Source folder not found: ${SOURCE_DIR}`);
        console.error('  Set BLOG_SOURCE to point at your drafts folder.');
        process.exit(1);
    }

    fs.mkdirSync(POSTS_DIR, { recursive: true });
    fs.mkdirSync(IMAGE_DIR, { recursive: true });

    const files = fs.readdirSync(SOURCE_DIR).filter((f) => f.endsWith('.md'));
    const posts = [];
    const skipped = [];

    for (const file of files) {
        const raw = fs.readFileSync(path.join(SOURCE_DIR, file), 'utf8');
        const { data, content } = matter(raw);

        if (!data.title || !data.slug) {
            skipped.push(`${file} (missing title or slug)`);
            continue;
        }
        if (data.draft === true && !INCLUDE_DRAFTS) {
            skipped.push(`${file} (draft: true)`);
            continue;
        }

        const body = stripAppendices(stripDuplicateHeader(content));
        const { html, toc } = renderBody(body);

        const words = body.split(/\s+/).filter(Boolean).length;
        const image = data.image ? String(data.image).replace(/^\.?\//, '') : null;
        const tags = Array.isArray(data.tags) ? data.tags : [];

        fs.writeFileSync(path.join(POSTS_DIR, `${data.slug}.html`), html, 'utf8');

        posts.push({
            slug: data.slug,
            title: data.title,
            description: data.description || buildExcerpt(body),
            excerpt: buildExcerpt(body),
            date: normalizeDate(data.date) || normalizeDate(Date.now()),
            author: data.author || 'CrossTecch',
            readingTime: data.readingTime || `${Math.max(1, Math.round(words / WORDS_PER_MINUTE))} min`,
            primaryKeyword: data.primaryKeyword || '',
            tags,
            tagLabels: tags.map(humanizeTag),
            category: tags.length ? humanizeTag(tags[0]) : 'Insights',
            image,
            // Only reference the file if it's actually on disk - otherwise the
            // template falls back to a branded placeholder rather than
            // rendering a broken-image icon.
            hasImage: Boolean(image && fs.existsSync(path.join(IMAGE_DIR, image))),
            imageAlt: data.imageAlt || data.title,
            words,
            toc,
            draft: data.draft === true,
        });
    }

    posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    // Drop bodies left over from posts that have since been renamed,
    // deleted, or flipped back to draft, so content/ always mirrors the
    // current source exactly.
    const live = new Set(posts.map((p) => `${p.slug}.html`));
    for (const file of fs.readdirSync(POSTS_DIR)) {
        if (file.endsWith('.html') && !live.has(file)) {
            fs.unlinkSync(path.join(POSTS_DIR, file));
            skipped.push(`removed stale ${file}`);
        }
    }

    const allTags = [...new Set(posts.flatMap((p) => p.tags))].sort();

    fs.writeFileSync(
        path.join(CONTENT_DIR, 'posts.json'),
        JSON.stringify(
            {
                generatedAt: new Date().toISOString(),
                source: SOURCE_DIR,
                includedDrafts: INCLUDE_DRAFTS,
                tags: allTags.map((t) => ({ slug: t, label: humanizeTag(t) })),
                posts,
            },
            null,
            2
        ),
        'utf8'
    );

    console.log(`✓ ${posts.length} post${posts.length === 1 ? '' : 's'} → content/`);
    for (const p of posts) {
        const cover = p.hasImage ? '' : `  ⚠ missing image: images/blog/${p.image || '(none set)'}`;
        console.log(`  · ${p.date}  ${p.slug}  (${p.words} words, ${p.toc.length} headings)${cover}`);
    }
    if (skipped.length) {
        console.log(`\n  skipped: ${skipped.join(', ')}`);
        if (!INCLUDE_DRAFTS && skipped.some((s) => s.includes('draft'))) {
            console.log('  → set draft: false in frontmatter, or run with BLOG_INCLUDE_DRAFTS=1');
        }
    }
}

build();
