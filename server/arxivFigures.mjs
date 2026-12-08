import { getDocumentProxy } from 'unpdf';

const MAX_ASSET_BYTES = 20 * 1024 * 1024;
const MAX_FIGURES = 60;
const MAX_OUTPUT_EDGE = 1600;
const SVG_UPSCALE = 2;
const SVG_MAX_EDGE = 3200;

export async function detectArxivPdfVersion(pdfBuffer, arxivId) {
  const document = await getDocumentProxy(new Uint8Array(pdfBuffer));
  try {
    const page = await document.getPage(1);
    const content = await page.getTextContent();
    const text = content.items.map(item => item.str).join(' ');
    const escaped = String(arxivId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/v\d+$/i, '');
    return text.match(new RegExp(`(?:arXiv:)?${escaped}(v\\d+)`, 'i'))?.[1] ?? null;
  } finally {
    await document.cleanup?.();
  }
}

function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([:\w-]+)\s*=\s*(["'])(.*?)\2/g)) {
    result[match[1].toLowerCase()] = match[3];
  }
  return result;
}

function stripTags(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Asset URLs (objects, images, inline SVG) inside one figure block, in order. */
function assetUrls(block, pageUrl) {
  const objects = [...block.matchAll(/<object\b[^>]*>/gi)]
    .map(tag => attributes(tag[0]).data).filter(Boolean);
  const images = [...block.matchAll(/<img\b[^>]*>/gi)]
    .map(tag => attributes(tag[0]).src).filter(Boolean);
  // Prefer vector objects, but use all images when a figure has PNG-only
  // subfigures. Identical URLs are never downloaded twice.
  const inlineSvg = [...block.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)].map(match => {
    let svg = match[0];
    if (!/\bxmlns\s*=/.test(svg)) svg = svg.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
    if (/\bxlink:/.test(svg) && !/\bxmlns:xlink\s*=/.test(svg)) {
      svg = svg.replace(/^<svg\b/, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
    }
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  });
  const candidates = objects.length > 0 ? [...objects, ...images] : [...images, ...inlineSvg];
  return [...new Set(candidates.map(src => {
    if (src.startsWith('data:image/svg+xml;base64,')) return src;
    try { return new URL(src, pageUrl).href; } catch { return null; }
  }).filter(url => url && (/^https:\/\/(?:[^/]+\.)?arxiv\.org\//i.test(url) || url.startsWith('data:image/svg+xml;base64,'))))];
}

/**
 * Parse one outer <figure class="ltx_figure"> block into ordered assets with
 * their subfigure labels. Nested panel figures keep their "(a)"/"(b)" markers
 * so composed multi-panel figures stay readable.
 */
function parseFigureBlock(raw, pageUrl) {
  // Locate direct child figure blocks (the subfigure panels).
  const panels = [];
  const tags = /<(\/?)figure\b[^>]*>/gi;
  const stack = [];
  let match;
  while ((match = tags.exec(raw))) {
    if (match[1] !== '/') {
      stack.push({ depth: stack.length + 1, start: match.index });
      continue;
    }
    const entry = stack.pop();
    if (entry && entry.depth === 2) panels.push({ start: entry.start, end: tags.lastIndex });
  }

  const entries = [];
  let outer = raw;
  for (const panel of panels) {
    const html = raw.slice(panel.start, panel.end);
    const caption = html.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i)?.[1] ?? '';
    const label = stripTags(caption).match(/\([a-z0-9]+\)/i)?.[0] ?? null;
    const urls = assetUrls(html.replace(/<figcaption\b[\s\S]*?<\/figcaption>/gi, ''), pageUrl);
    urls.forEach((url, i) => entries.push({ url, label: i === 0 ? label : null }));
    outer = outer.replace(raw.slice(panel.start, panel.end), '');
  }
  // Assets outside any panel (single-image figures, or mixed layouts).
  outer = outer.replace(/<figcaption\b[\s\S]*?<\/figcaption>/gi, '');
  for (const url of assetUrls(outer, pageUrl)) entries.push({ url, label: null });

  const seen = new Set();
  const urls = [];
  const labels = [];
  for (const { url, label } of entries) {
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
    labels.push(label);
  }
  return { urls, labels };
}

/** Extract complete arXiv/LaTeXML figure blocks with subfigure labels. */
export function extractArxivFigureBlocks(html, pageUrl) {
  const blocks = [];
  const tags = /<(\/?)figure\b[^>]*>/gi;
  const stack = [];
  let active = null;
  let match;
  while ((match = tags.exec(html)) && blocks.length < MAX_FIGURES) {
    const closing = match[1] === '/';
    if (!closing) {
      const attrs = attributes(match[0]);
      const classes = (attrs.class ?? '').split(/\s+/);
      const entry = { depth: stack.length + 1 };
      stack.push(entry);
      if (!active && classes.includes('ltx_figure')) {
        active = { start: match.index, depth: entry.depth };
      }
      continue;
    }
    const entry = stack.pop();
    if (active && entry && active.depth === entry.depth) {
      const block = parseFigureBlock(html.slice(active.start, tags.lastIndex), pageUrl);
      if (block.urls.length > 0) blocks.push(block);
      active = null;
    }
  }
  return blocks;
}

/** Back-compatible view: just the asset URL groups. */
export function extractArxivFigureSources(html, pageUrl) {
  return extractArxivFigureBlocks(html, pageUrl).map(block => block.urls);
}

async function downloadImage(url, fetchImpl, headers) {
  if (url.startsWith('data:image/svg+xml;base64,')) {
    const buffer = Buffer.from(url.slice('data:image/svg+xml;base64,'.length), 'base64');
    if (buffer.length > MAX_ASSET_BYTES) throw new Error('Inline SVG exceeds the 20 MB limit');
    return buffer;
  }
  const response = await fetchImpl(url, {
    headers: { ...headers, Accept: 'image/avif,image/webp,image/png,image/svg+xml,image/jpeg,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`Figure asset returned HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_ASSET_BYTES) throw new Error('Figure asset exceeds the 20 MB limit');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_ASSET_BYTES) throw new Error('Figure asset exceeds the 20 MB limit');
  return buffer;
}

/**
 * Rasterize SVGs at 2x their printed size so vector diagrams stay crisp in the
 * feed instead of decoding at their small intrinsic pixel dimensions.
 */
export function upscaleSvg(buffer) {
  const svg = buffer.toString('utf8');
  const open = svg.match(/<svg\b[^>]*>/i)?.[0];
  if (!open) return buffer;
  const unitPx = { pt: 96 / 72, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, px: 1 };
  const dim = (name) => {
    const m = open.match(new RegExp(`\\b${name}\\s*=\\s*["']([\\d.]+)\\s*(pt|px|mm|cm|in)?["']`, 'i'));
    return m ? parseFloat(m[1]) * (unitPx[(m[2] ?? 'px').toLowerCase()] ?? 1) : null;
  };
  let width = dim('width');
  let height = dim('height');
  if (width == null || height == null) {
    const vb = open.match(/viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    if (!vb) return buffer;
    width = width ?? parseFloat(vb[1]);
    height = height ?? parseFloat(vb[2]);
  }
  if (!(width > 0) || !(height > 0)) return buffer;
  const cap = Math.min(1, SVG_MAX_EDGE / Math.max(width, height) / SVG_UPSCALE);
  const w = Math.max(1, Math.round(width * SVG_UPSCALE * cap));
  const h = Math.max(1, Math.round(height * SVG_UPSCALE * cap));
  let next = open
    .replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${w}px"`)
    .replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${h}px"`);
  if (!/\bwidth\s*=/.test(next)) next = next.replace(/^<svg\b/, `<svg width="${w}px"`);
  if (!/\bheight\s*=/.test(next)) next = next.replace(/^<svg\b/, `<svg height="${h}px"`);
  return Buffer.from(svg.replace(open, next), 'utf8');
}

async function decodeImage(buffer) {
  const { loadImage } = await import('@napi-rs/canvas');
  const head = buffer.subarray(0, 256).toString('utf8').trimStart();
  const isSvg = head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg\b/i.test(head));
  return loadImage(isSvg ? upscaleSvg(buffer) : buffer);
}

/**
 * Compose a figure's panels into one image, keeping each panel's "(a)"-style
 * label underneath it. Single images pass through at up to 1600px edge.
 */
async function encodeFigure(images, labels = []) {
  const { createCanvas } = await import('@napi-rs/canvas');
  const columns = Math.min(images.length <= 3 ? images.length : 2, 3);
  const gap = 12;
  const labelHeight = 34;
  const cellWidth = MAX_OUTPUT_EDGE / columns;
  const rows = [];
  for (let i = 0; i < images.length; i += columns) {
    rows.push(images.slice(i, columns + i).map((image, j) => ({ image, label: labels[i + j] ?? null })));
  }
  const rowHeights = rows.map(row => {
    const imageHeight = Math.max(...row.map(({ image }) => image.height * Math.min(1, cellWidth / image.width)));
    return imageHeight + (row.some(({ label }) => label) ? labelHeight : 0);
  });
  const width = Math.round(cellWidth * columns + gap * (columns - 1));
  const height = Math.round(rowHeights.reduce((sum, value) => sum + value, 0) + gap * (rows.length - 1));
  const canvas = createCanvas(Math.max(1, width), Math.max(1, height));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  let y = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    const imageHeight = Math.max(...row.map(({ image }) => image.height * Math.min(1, cellWidth / image.width)));
    for (let column = 0; column < row.length; column++) {
      const { image, label } = row[column];
      const scale = Math.min(1, cellWidth / image.width);
      const w = image.width * scale;
      const h = image.height * scale;
      const x = column * (cellWidth + gap) + (cellWidth - w) / 2;
      context.drawImage(image, x, y, w, h);
      if (label) {
        context.fillStyle = '#1f2937';
        context.font = 'bold 22px sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(label, column * (cellWidth + gap) + cellWidth / 2, y + imageHeight + labelHeight / 2);
      }
    }
    y += rowHeights[rowIndex] + gap;
  }
  return { buffer: canvas.toBuffer('image/jpeg', 92), width: canvas.width, height: canvas.height };
}

/**
 * Use arXiv's original composed assets instead of guessing PDF crop bounds.
 * Returns null when HTML/assets are unavailable so the caller can use its PDF
 * fallback. Network and decoding errors are isolated to individual figures.
 */
export async function createArxivHtmlFigures(arxivId, {
  fetchImpl = fetch,
  headers = {},
} = {}) {
  const id = String(arxivId).trim().replace(/^arxiv:/i, '');
  if (!/^(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z-]+)?\/\d{7})(v\d+)?$/i.test(id)) return null;
  const pageUrl = `https://arxiv.org/html/${id}`;
  const response = await fetchImpl(pageUrl, {
    headers: { ...headers, Accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) return null;
  const html = await response.text();
  const blocks = extractArxivFigureBlocks(html, response.url || pageUrl);
  if (blocks.length === 0) return null;

  const figures = [];
  for (const { urls, labels } of blocks) {
    try {
      const images = [];
      const usedLabels = [];
      const kept = urls.slice(0, 12);
      for (let i = 0; i < kept.length; i++) {
        images.push(await decodeImage(await downloadImage(kept[i], fetchImpl, headers)));
        usedLabels.push(labels[i] ?? null);
      }
      if (images.length > 0) figures.push(await encodeFigure(images, usedLabels));
    } catch (error) {
      console.warn(`[figures] arXiv asset for ${id} needs PDF fallback: ${error.message}`);
      figures.push(null);
    }
  }
  return figures.some(Boolean) ? figures : null;
}