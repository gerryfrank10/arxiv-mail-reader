import { describe, expect, it } from 'vitest';
import { createArxivHtmlFigures, extractArxivFigureSources, extractArxivFigureBlocks, foreignObjectsToText, upscaleSvg } from './arxivFigures.mjs';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect width="120" height="60" fill="#369"/></svg>';

describe('arXiv HTML figure extraction', () => {
  it('keeps external assets, inline SVG, and nested subfigure groups', () => {
    const html = `
      <figure id="F1" class="ltx_figure"><object data="paper/one.svg"></object><figcaption>Figure 1</figcaption></figure>
      <figure id="F2" class="ltx_figure"><svg width="10" height="10"><rect width="10" height="10"/></svg></figure>
      <figure id="F3" class="ltx_figure">
        <figure class="ltx_figure ltx_figure_panel"><object data="paper/two.svg"></object></figure>
        <figure class="ltx_figure ltx_figure_panel"><object data="paper/three.svg"></object></figure>
      </figure>`;
    const groups = extractArxivFigureSources(html, 'https://arxiv.org/html/1234.56789v1');
    expect(groups).toHaveLength(3);
    expect(groups[0]).toEqual(['https://arxiv.org/html/paper/one.svg']);
    expect(groups[1][0]).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(groups[2]).toEqual([
      'https://arxiv.org/html/paper/two.svg',
      'https://arxiv.org/html/paper/three.svg',
    ]);
  });

  it('decodes original SVG assets without making network requests in production code', async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/figure.svg')) return new Response(SVG, { status: 200 });
      return new Response('<figure class="ltx_figure"><object data="figure.svg"></object></figure>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    const figures = await createArxivHtmlFigures('2401.00001', { fetchImpl });
    expect(figures).toHaveLength(1);
    expect(figures[0].width).toBeGreaterThan(0);
    expect(figures[0].height).toBeGreaterThan(0);
    expect(figures[0].buffer.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });

  it('marks a failed figure for PDF fallback without dropping later figures', async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/good.svg')) return new Response(SVG, { status: 200 });
      if (String(url).endsWith('/bad.svg')) return new Response('missing', { status: 404 });
      return new Response(`
        <figure class="ltx_figure"><object data="bad.svg"></object></figure>
        <figure class="ltx_figure"><object data="good.svg"></object></figure>`, { status: 200 });
    };
    const figures = await createArxivHtmlFigures('2401.00001', { fetchImpl });
    expect(figures).toHaveLength(2);
    expect(figures[0]).toBeNull();
    expect(figures[1].buffer.length).toBeGreaterThan(100);
  });

  it('keeps subfigure (a)/(b) labels from nested panel captions', () => {
    const html = `
      <figure class="ltx_figure">
        <figure class="ltx_figure ltx_figure_panel">
          <object data="paper/a.svg"></object>
          <figcaption><span class="ltx_tag ltx_tag_figure">(a)</span> First panel</figcaption>
        </figure>
        <figure class="ltx_figure ltx_figure_panel">
          <object data="paper/b.svg"></object>
          <figcaption><span class="ltx_tag ltx_tag_figure">(b)</span> Second panel</figcaption>
        </figure>
        <figcaption>Figure 1: Both panels.</figcaption>
      </figure>`;
    const blocks = extractArxivFigureBlocks(html, 'https://arxiv.org/html/1234.56789v1');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].urls).toEqual([
      'https://arxiv.org/html/paper/a.svg',
      'https://arxiv.org/html/paper/b.svg',
    ]);
    expect(blocks[0].labels).toEqual(['(a)', '(b)']);
  });

  it('upscales SVG dimensions for crisp rasterization', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120pt" height="60pt" viewBox="0 0 120 60"><rect/></svg>');
    const next = upscaleSvg(svg).toString('utf8');
    expect(next).toContain('width="320px"');
    expect(next).toContain('height="160px"');
  });

  it('leaves stroke-width alone when scaling the svg dimensions', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" stroke-width="2" width="300" height="150"><path d="M0 0"/></svg>');
    const next = upscaleSvg(svg).toString('utf8');
    expect(next).toContain('stroke-width="2"');
    expect(next).toContain('width="600px"');
    expect(next).toContain('height="300px"');
    // The scaled output must still be a loadable image, not just well-formed text.
    expect(next).toMatch(/^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  });

  it('converts foreignObject labels to native SVG text so the figure decodes', async () => {
    // LaTeXML writes figure labels as HTML inside <foreignObject>, which SVG
    // rasterizers reject. The wording must survive the rewrite.
    const INLINE = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60" viewBox="0 0 200 60">'
      + '<rect width="200" height="60" fill="#F6F8F9"/>'
      + '<g fill="#244C66" stroke="#244C66" transform="matrix(1.0 0.0 0.0 1.0 123.95 60.32)">'
      + '<foreignObject style="--ltx-fo-height:0.63em;font-size:11pt;" height="12.3" width="224.54" transform="matrix(1 0 0 -1 0 9.61)">'
      + '<span class="ltx_foreignobject_container"><span class="ltx_p"></span>'
      + '<span class="ltx_p"><span class="ltx_text ltx_font_bold" style="color:#244C66;">Execution loop</span></span></span></foreignObject>'
      + '</g></svg>';
    const fetchImpl = async () => new Response(
      `<figure class="ltx_figure">${INLINE}</figure>`, { status: 200 });
    const figures = await createArxivHtmlFigures('2401.00001', { fetchImpl });
    expect(figures).toHaveLength(1);
    expect(figures[0]).not.toBeNull();
    expect(figures[0].width).toBeGreaterThan(0);
    const converted = foreignObjectsToText(INLINE);
    expect(converted).not.toMatch(/<foreignObject/i);
    const tag = converted.match(/<g transform="[^"]*"><text [^>]*>/)[0];
    // Only the label's own offset is applied: its group already translates.
    expect(tag).toContain('translate(0,9.61) scale(1,-1)');
    // The first baseline sits one ascent (0.63em) below the box top.
    expect(tag).toContain('y="9.24"');
    // 11pt in CSS pixels.
    expect(tag).toContain('font-size="14.67"');
    expect(tag).toContain('fill="#244C66"');
    // Never inherit the group's stroke, or glyphs render blobby.
    expect(tag).toContain('stroke="none"');
    expect(tag).toContain('font-weight="bold"');
    expect(converted).toContain('>Execution loop</text>');
  });

  it('does not translate labels twice inside their own group', () => {
    // The group at (100, 50) already positions the label; repeating that
    // offset inside it threw every label off by its own position.
    const svg = '<svg><g transform="matrix(1.0 0.0 0.0 1.0 100 50)">'
      + '<foreignObject width="80" height="10" transform="matrix(1 0 0 -1 0 4)"><span>A</span></foreignObject></g></svg>';
    const out = foreignObjectsToText(svg);
    expect(out).toContain('translate(0,4) scale(1,-1)');
    expect(out).not.toContain('translate(100');
  });

  it('centres a centred label on the middle of its box', () => {
    const svg = '<svg><g transform="matrix(1 0 0 -1 40 20)">'
      + '<foreignObject width="50" height="10" transform="matrix(1 0 0 -1 0 5)">'
      + '<span class="ltx_align_center">Label</span></foreignObject></g></svg>';
    const converted = foreignObjectsToText(svg);
    expect(converted).toContain('translate(0,5) scale(1,-1)');
    expect(converted).toMatch(/<text x="25" y="8.8"[^>]*text-anchor="middle"/);
  });

  it('wraps long labels onto several lines inside the box width', () => {
    const svg = '<svg><g transform="matrix(1 0 0 1 0 0)">'
      + '<foreignObject width="50" height="40" transform="matrix(1 0 0 -1 0 0)">'
      + '<span class="ltx_p">aaa bbb ccc</span></foreignObject></g></svg>';
    // Every character is 10 wide, so two words (70) never fit in 50.
    const converted = foreignObjectsToText(svg, (text) => text.length * 10);
    const ys = [...converted.matchAll(/<text x="[\d.]+" y="([\d.]+)"/g)].map(m => Number(m[1]));
    expect(ys).toHaveLength(3);
    expect(converted).toContain('>aaa</text>');
    expect(converted).toContain('>ccc</text>');
    // Lines advance down the box and the last one stays inside it.
    expect(ys[1]).toBeGreaterThan(ys[0]);
    expect(ys[2]).toBeLessThan(40);
  });

  it('keeps a label heading and body as separate paragraphs', () => {
    const body = '<span class="ltx_foreignobject_content"><span class="ltx_inline-block">'
      + '<span class="ltx_p"><span class="ltx_text ltx_font_bold">Case <b>1</b></span></span>'
      + '<span class="ltx_p"><span class="ltx_text">Four <i>attempts</i> blocked</span></span></span>';
    const svg = `<svg><g><foreignObject width="200" height="30" transform="matrix(1 0 0 -1 0 0)">${body}</foreignObject></g></svg>`;
    const texts = [...foreignObjectsToText(svg).matchAll(/<text [^>]*font-weight="(\w+)"[^>]*>([^<]*)<\/text>/g)]
      .map(m => `${m[1]}:${m[2]}`);
    // Flattened, these read as one sentence; they must stay two lines.
    expect(texts).toEqual(['bold:Case 1', 'normal:Four attempts blocked']);
  });

  it('shrinks a heading that would wrap inside a single-line box', () => {
    const svg = '<svg><g><foreignObject width="120" height="12.3" transform="matrix(1 0 0 -1 0 0)">'
      + '<span class="ltx_p">A heading far too long ok!</span></foreignObject></g></svg>';
    const converted = foreignObjectsToText(svg, (text, size) => text.length * size * 0.5);
    const texts = [...converted.matchAll(/<text [^>]*font-size="([\d.]+)"[^>]*>([^<]*)<\/text>/g)];
    expect(texts).toHaveLength(1);
    expect(texts[0][2]).toBe('A heading far too long ok!');
    // At the default 11px the heading needs 143px in a 120px box; at 80% it
    // needs 114px.
    expect(Number(texts[0][1])).toBeCloseTo(11 * 0.8, 2);
  });

  it('decodes HTML entities in labels', () => {
    const svg = '<svg><g><foreignObject width="200" height="12" transform="matrix(1 0 0 -1 0 0)">'
      + '<span class="ltx_p">A &amp; B &#8212; C +257\\text{ ms}</span></foreignObject></g></svg>';
    const converted = foreignObjectsToText(svg);
    expect(converted).toContain('>A &amp; B — C +257 ms</text>');
  });


  it('streams each finished figure with its true position, even after a failed one', async () => {
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/ok.svg')) return new Response(SVG, { status: 200 });
      if (String(url).endsWith('/bad.svg')) return new Response('missing', { status: 404 });
      return new Response(`
        <figure class="ltx_figure"><object data="bad.svg"></object></figure>
        <figure class="ltx_figure"><object data="ok.svg"></object></figure>
        <figure class="ltx_figure"><object data="ok.svg"></object></figure>`, { status: 200 });
    };
    const streamed = [];
    const figures = await createArxivHtmlFigures('2401.00001', { fetchImpl, onFigure: (_figure, position) => streamed.push(position) });
    // Position 0 failed and needs the PDF fallback, so it must not be reported.
    expect(streamed).toEqual([1, 2]);
    expect(figures[0]).toBeNull();
    expect(figures[1].buffer.length).toBeGreaterThan(100);
  });

  it('fetches figure assets through the asset fetcher, not the page fetcher', async () => {
    const pageFetch = async () => new Response(
      '<figure class="ltx_figure"><object data="a.svg"></object><object data="b.svg"></object></figure>',
      { status: 200 });
    const assetUrls = [];
    const assetFetch = async (url) => { assetUrls.push(String(url)); return new Response(SVG, { status: 200 }); };
    const figures = await createArxivHtmlFigures('2401.00001', { fetchImpl: pageFetch, assetFetchImpl: assetFetch });
    expect(figures).toHaveLength(1);
    expect(assetUrls).toEqual([
      'https://arxiv.org/html/a.svg',
      'https://arxiv.org/html/b.svg',
    ]);
  });
});
