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

/** Turn HTML entities back into characters, so "&amp;" reads as "&". */
function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body) => {
    if (body[0] !== '#') return named[body.toLowerCase()] ?? entity;
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
  });
  // Unconverted LaTeX and invisible markers occasionally survive in labels.
  return decoded.replace(/\\text\{([^{}]*)\}/g, '$1').replace(/[\u200b-\u200d\ufeff]/g, '');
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

/** The six numbers of an SVG matrix(a b c d e f), or null. */
function matrixValues(transform) {
  const body = String(transform ?? '').match(/matrix\(\s*([^)]*)\)/i)?.[1];
  if (!body) return null;
  const values = body.split(/[\s,]+/).filter(Boolean).map(Number);
  return values.length === 6 && values.every(Number.isFinite) ? values : null;
}

/** Each top-level ltx_p paragraph of a label, in order (possibly nested in
 *  container spans). Falls back to the whole label when there is none. */
function labelParagraphs(inner) {
  const paragraphs = [];
  const tags = /<span\b[^>]*>|<\/span\s*>/gi;
  let depth = 0;
  let current = null;
  let match;
  while ((match = tags.exec(inner))) {
    if (match[0].startsWith('</')) {
      // An open element sits one level below the depth recorded at its start.
      if (current && depth === current.depth + 1) {
        paragraphs.push(inner.slice(current.start, match.index));
        current = null;
      }
      depth--;
      continue;
    }
    if (!current && /\bltx_p\b/.test(attributes(match[0]).class ?? '')) {
      current = { depth, start: match.index };
    }
    depth++;
  }
  return paragraphs.length > 0 ? paragraphs : [inner];
}

/**
 * LaTeXML renders figure text (box labels, legends, annotations) as
 * <foreignObject> containing HTML spans. SVG rasterizers reject that, so the
 * whole figure fails to decode and falls back to a slower, blurrier PDF crop.
 * Rewrite each one as native <text> lines.
 *
 * Placing the lines correctly needs three facts about LaTeXML's output:
 *  - The label sits inside its own <g>, which already applies the label's
 *    position; only the label's own small offset may be added inside it.
 *  - Its own matrix(1 0 0 -1 0 y) hangs the text box DOWN from that point in
 *    a picture whose y axis points up, and marks the picture as flipped, so
 *    the glyphs must be un-flipped about their own origin.
 *  - A label is a stack of paragraphs (bold heading, body, …), each with its
 *    own style, wrapped to the box width.
 *
 * Relies on a font being installed in the runtime image: a rasterizer with no
 * fonts draws text as nothing, silently.
 */
export function foreignObjectsToText(svg, measure = null) {
  if (!/<foreignObject\b/i.test(svg)) return svg;
  const escape = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const round = (value) => Math.round(value * 100) / 100;
  const widthOf = (value, fontSize, weight, family) => (measure
    ? measure(value, fontSize, weight, family)
    // Rough average for when no font metrics are available (unit tests).
    : value.length * fontSize * (weight === 'bold' ? 0.58 : 0.54));

  return svg.replace(/<foreignObject\b([^>]*)>([\s\S]*?)<\/foreignObject>/gi, (match, attrText, inner) => {
    const attrs = attributes(attrText);
    const foreignStyle = String(attrs.style ?? '');
    const ptToPx = (size) => Number(size[1]) * ((size[2] ?? 'px').toLowerCase() === 'pt' ? 96 / 72 : 1);
    const em = (name, fallback) => Number(foreignStyle.match(new RegExp(`${name}\\s*:\\s*([\\d.]+)\\s*em`, 'i'))?.[1] ?? fallback);

    // Paragraphs of the label, each carrying the style of its own spans.
    const base = { fontSize: 11, fill: '#000000', weight: 'normal', align: 'left', family: 'serif' };
    const ownSize = foreignStyle.match(/font-size\s*:\s*([\d.]+)\s*(pt|px)?/i);
    if (ownSize) base.fontSize = ptToPx(ownSize);
    const blocks = labelParagraphs(inner).map((paragraph) => {
      const style = { ...base };
      for (const tag of paragraph.matchAll(/<span\b[^>]*>/gi)) {
        const spanAttrs = attributes(tag[0]);
        const spanStyle = String(spanAttrs.style ?? '');
        const size = spanStyle.match(/font-size\s*:\s*([\d.]+)\s*(pt|px)?/i);
        if (size) style.fontSize = ptToPx(size);
        const color = spanStyle.match(/(?:^|;)\s*(?:--ltx-fg-color|color)\s*:\s*([^;]+)/i);
        if (color) style.fill = color[1].trim();
        const classes = (spanAttrs.class ?? '').split(/\s+/);
        if (classes.some(name => name.startsWith('ltx_font_bold'))) style.weight = 'bold';
        if (classes.includes('ltx_font_sansserif')) style.family = 'sans-serif';
        if (classes.includes('ltx_align_center')) style.align = 'center';
        else if (classes.includes('ltx_align_right')) style.align = 'right';
        else if (classes.includes('ltx_align_left')) style.align = 'left';
      }
      return { text: decodeEntities(stripTags(paragraph)), ...style };
    }).filter((block) => block.text);
    // Text outside any paragraph must not be dropped.
    const unwrapped = blocks.length === 0 ? stripTags(inner) : '';
    if (unwrapped) blocks.push({ text: decodeEntities(unwrapped), ...base });
    if (blocks.length === 0) return '';

    // Wrap each paragraph to the label box's width.
    const width = Number.parseFloat(String(attrs.width ?? '0')) || 0;
    const boxHeight = Number.parseFloat(String(attrs.height ?? '0')) || 0;
    const layout = (scale) => {
      const laid = [];
      for (const block of blocks) {
        const size = block.fontSize * scale;
        const fits = (value) => !(width > 0) || widthOf(value, size, block.weight, block.family) <= width;
        const wrapped = [];
        let line = '';
        if (fits(block.text)) {
          wrapped.push(block.text);
        } else {
          for (const word of block.text.split(/\s+/)) {
            const candidate = line ? `${line} ${word}` : word;
            if (line && !fits(candidate)) { wrapped.push(line); line = word; }
            else line = candidate;
          }
          if (line) wrapped.push(line);
        }
        // Spread first: the paragraph's own `text` must not overwrite the line's.
        for (const text of wrapped) {
          laid.push({ ...block, fontSize: size, text, w: widthOf(text, size, block.weight, block.family) });
        }
      }
      return laid;
    };
    // The box was sized for the paper's own font, which is narrower than the
    // one we draw with, so the text can need more lines than the box holds and
    // spill into whatever is below. Shrink it a little until it fits.
    const allowedLines = boxHeight > 0 ? Math.max(1, Math.round(boxHeight / (1.14 * blocks[0].fontSize))) : Infinity;
    let lines = layout(1);
    for (const scale of [0.95, 0.9, 0.85, 0.8, 0.75]) {
      if (lines.length <= allowedLines) break;
      lines = layout(scale);
    }

    // This replacement sits INSIDE the label's group, which already applies
    // the group's translation, so only the label's own offset is added here.
    // (Translating by the group's position again would double it.)
    const own = matrixValues(attrs.transform);
    const flipped = (own?.[3] ?? 1) < 0;
    const left = own?.[4] ?? Number(attrs.x ?? 0);
    const top = own?.[5] ?? Number(attrs.y ?? 0);

    // Line spacing: fit the stack into the box when it clearly was sized for
    // it, otherwise fall back to a normal 1.2em line height.
    const ascent = em('--ltx-fo-height', 0.8) * lines[0].fontSize;
    const descent = 0.22 * lines[lines.length - 1].fontSize;
    let advance = lines.length > 1 ? (boxHeight - ascent - descent) / (lines.length - 1) : 0;
    if (!(advance >= lines[0].fontSize && advance <= 1.5 * lines[0].fontSize)) advance = 1.2 * lines[0].fontSize;

    const tagFor = (line, baseline) => {
      // A left-aligned block is centred as a whole in the box, as an
      // inline-block is; centred and right-aligned lines anchor differently.
      const blockWidth = Math.max(...lines.filter(other => other.align === line.align).map(other => other.w));
      const x = line.align === 'center' ? width / 2 : line.align === 'right' ? width
        : Math.max(0, (width - blockWidth) / 2);
      const anchor = line.align === 'center' ? 'middle' : line.align === 'right' ? 'end' : 'start';
      return `<text x="${round(x)}" y="${round(baseline)}" font-size="${round(line.fontSize)}" fill="${line.fill}"`
        + ` stroke="none" font-weight="${line.weight}" font-family="${line.family}" text-anchor="${anchor}"`
        + `>${escape(line.text)}</text>`;
    };
    const body = lines.map((line, index) => tagFor(line, ascent + index * advance)).join('');
    if (flipped) {
      // Un-flip the glyphs about their OWN origin: translate first, then scale.
      // A bare scale(1,-1) mirrors about the group's origin instead.
      return `<g transform="translate(${round(left)},${round(top)}) scale(1,-1)">${body}</g>`;
    }
    // Unflipped space runs downward from the top edge as normal.
    return `<g transform="translate(${round(left)},${round(top)})">${body}</g>`;
  });
}
/**
 * Rasterize SVGs at 2x their printed size so vector diagrams stay crisp in the
 * feed instead of decoding at their small intrinsic pixel dimensions.
 */
export function upscaleSvg(buffer, measure = null) {
  // Normalise unsupported HTML-in-SVG before any other processing, including
  // on SVGs that are never resized.
  const svg = foreignObjectsToText(buffer.toString('utf8'), measure);
  const open = svg.match(/<svg\b[^>]*>/i)?.[0];
  if (!open) return buffer;
  const unitPx = { pt: 96 / 72, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, px: 1 };
  const dim = (name) => {
    // Same guard as the replacement below: \b alone would read the value of
    // stroke-width / stroke-height as the element's own size.
    const m = open.match(new RegExp(`(?<![\\w-])${name}\\s*=\\s*["']([\\d.]+)\\s*(pt|px|mm|cm|in)?["']`, 'i'));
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
  // `(?<![\w-])` anchors on the attribute itself: a plain \b would also match
  // the "width" inside stroke-width (a hyphen is a word boundary), turning
  // stroke-width="2" into an invalid stroke-width="4px" and corrupting the SVG.
  const widthAttr = /(?<![\w-])width\s*=\s*["'][^"']*["']/i;
  const heightAttr = /(?<![\w-])height\s*=\s*["'][^"']*["']/i;
  // Function replacements: a string like `width="${w}px"` would treat the
  // digit after `$` as a capture-group reference ($6, $0 …) and silently eat
  // most of the number, producing an invalid width.
  let next = open
    .replace(widthAttr, () => `width="${w}px"`)
    .replace(heightAttr, () => `height="${h}px"`);
  if (!widthAttr.test(next)) next = next.replace(/^<svg\b/, () => `<svg width="${w}px"`);
  if (!heightAttr.test(next)) next = next.replace(/^<svg\b/, () => `<svg height="${h}px"`);
  return Buffer.from(svg.replace(open, next), 'utf8');
}

let measureContext = null;

// A synchronous width measure in the font the label will be drawn with, used
// to word-wrap. The canvas context is created up front because the SVG
// rewrite itself is synchronous.
async function svgTextMeasure() {
  const { createCanvas } = await import('@napi-rs/canvas');
  const context = measureContext ??= createCanvas(1, 1).getContext('2d');
  return (text, fontSize, weight, family = 'serif') => {
    context.font = `${weight} ${fontSize}px ${family}`;
    return context.measureText(text).width;
  };
}

async function decodeImage(buffer) {
  const { loadImage } = await import('@napi-rs/canvas');
  const head = buffer.subarray(0, 256).toString('utf8').trimStart();
  const isSvg = head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg\b/i.test(head));
  return loadImage(isSvg ? upscaleSvg(buffer, await svgTextMeasure()) : buffer);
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
  assetFetchImpl = fetchImpl,
  headers = {},
  onFigure = null,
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
  for (let position = 0; position < blocks.length; position++) {
    const { urls, labels } = blocks[position];
    try {
      // Figure assets come from arXiv's image CDN, not its HTML service, so
      // they bypass the page politeness queue and download concurrently.
      const kept = urls.slice(0, 12);
      const decoded = await Promise.all(kept.map(url =>
        downloadImage(url, assetFetchImpl, headers).then(decodeImage)));
      if (decoded.length > 0) {
        const figure = await encodeFigure(decoded, labels.slice(0, kept.length));
        figures.push(figure);
        // Stream each finished figure so the caller can show it immediately
        // instead of waiting for every figure in the paper.
        if (onFigure) onFigure(figure, position);
      }
    } catch (error) {
      console.warn(`[figures] arXiv asset for ${id} needs PDF fallback: ${error.message}`);
      figures.push(null);
    }
  }
  return figures.some(Boolean) ? figures : null;
}