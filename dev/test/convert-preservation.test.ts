import { expect, it } from 'vitest';
import { convert } from '../../src/index.js';

it.each([
  ['<p>See <a href="/one">one</a> and <a href="/two">two</a> today.</p>', ['wp:paragraph', 'See ', '/one', ' and ', '/two', ' today.']],
  ['<div class="cta"><h2>Join us</h2><p>Free for a week</p><a href="/go">Join</a></div>', ['Join us', 'Free for a week', '/go']],
  ['<div class="grid"><img src="a.jpg" alt="Alpha"><img src="b.jpg" alt="Beta"></div>', ['a.jpg', 'Alpha', 'b.jpg', 'Beta']],
  ['<section><div style="background-image:url(bg.jpg)"><h2>Keep me</h2></div><p>Next</p></section>', ['bg.jpg', 'Keep me', 'Next']],
  ['<div class="grid"><p>One</p>between<p>Two</p></div>', ['One', 'between', 'Two']],
  ['<ol start="5" reversed type="A"><li>Fifth</li><li>Fourth</li></ol>', ['reversed', 'start="5"', 'list-style-type:upper-alpha', 'Fifth', 'Fourth']],
  ['<div class="actions"> <a href="/1">One</a><!-- gap --> <a href="/2">Two</a></div>', ['wp:buttons', '/1', '/2']],
] as const)('retains authored material in %s', async (html, expected) => {
  const result = await convert(html, { strict: true, sourcePath: 'content.html' });
  expect(result.summary.invalid).toBe(0);
  expect(result.output).not.toContain('<!-- wp:html');
  let output = result.output!;
  for (const part of expected) {
    expect(output).toContain(part);
    output = output.slice(output.indexOf(part) + part.length);
  }
});

it('locates an item numbering fallback at the affected item', async () => {
  const result = await convert('<ol>\n<li value="9">Nine</li></ol>', { strict: true, sourcePath: 'list.html' });
  expect(result.ok).toBe(false);
  expect(result.output).toContain('value="9"');
  expect(result.items).toContainEqual(expect.objectContaining({ source: expect.objectContaining({ htmlLine: 2 }) }));
});

it.each(['audio', 'video'])('retains a single %s source and caption', async (tag) => {
  const result = await convert(`<figure><${tag} controls><source src="clip" type="${tag}/mp4"></${tag}><figcaption>Caption</figcaption></figure>`);
  expect(result.ok).toBe(true);
  expect(result.output).toContain('wp:' + tag);
  expect(result.output).toContain('src="clip"');
  expect(result.output).toMatch(/<figcaption[^>]*>Caption/);
});

it.each([
  '<audio controls><source src="clip" media="(min-width:600px)"></audio>',
  '<video src="clip">Call for a transcript</video>',
  '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=20"></iframe>',
  '<figure>Before<img src="a" alt="A">After</figure>',
])('preserves unsupported content with an explicit fallback %s', async (html) => {
  const result = await convert(html, { strict: true });
  expect(result.ok).toBe(false);
  expect(result.output).toContain('wp:html');
  expect(result.output).toContain(html.replace(' controls>', ' controls="">'));
});

it('fails strict conversion when a custom rule silently discards repeated text or references', async () => {
  const report = await convert('<div>สวัสดี สวัสดี\n<a href="/go" aria-label="Go">Go</a><img alt="Picture" src="a"></div>', {
    sourcePath: 'page.html', strict: true, config: { rules: [{
      id: 'lossy', match: () => true, emit: (_node: Element, ctx: import('../../src/types.js').RuleContext) => ctx.wp.createBlock('core/paragraph', { content: 'สวัสดี Go' }, []),
    }] },
  });
  expect(report.ok).toBe(false);
  const losses = report.items.filter(item => item.code === 'content-loss');
  for (const field of ['text', 'href', 'aria-label', 'alt']) {
    expect(losses.some(item => item.reason.includes('Authored ' + field))).toBe(true);
  }
  expect(losses.every(item => item.source?.path === 'page.html' && item.source.htmlLine)).toBe(true);
});

it('promotes repeated disclosures while leaving an independent disclosure intact', async () => {
  const detail = '<details open><summary>Question</summary><p>Answer</p></details>';
  const group = await convert('<div>' + detail.repeat(2) + '</div>');
  expect(group.ok).toBe(true);
  expect(group.output?.match(/<!-- wp:accordion-item /g)).toHaveLength(2);
  expect(group.output).toContain('"openByDefault":true');
  expect((await convert(detail)).output).toContain('wp:details');
});

it('converts only a clear media and text pair, retaining image accessibility and text', async () => {
  const html = '<div class="row"><div><img src="chart.png" alt="Chart"></div><div><h2>Title</h2><p>Details</p></div></div>';
  const result = await convert(html);
  expect(result.summary.invalid).toBe(0);
  expect(result.output).toContain('wp:media-text');
  expect(result.output).toContain('alt="Chart"');
  expect(result.output).toContain('Details');
  expect((await convert(html.replace('<img', 'Before <img'))).output).toContain('wp:columns');
});

it('preserves the quote, avatar and attribution inside each grid cell', async () => {
  const figure = '<figure><blockquote>Quote</blockquote><figcaption><span><img alt="Portrait" src="p.jpg"></span><span>Author</span></figcaption></figure>';
  const result = await convert('<div class="grid">' + figure.repeat(2) + '</div>');
  expect(result.output?.match(/<!-- wp:quote/g)).toHaveLength(2);
  expect(result.output?.match(/alt="Portrait"/g)).toHaveLength(2);
  expect(result.output?.match(/<p>Author<\/p>/g)).toHaveLength(2);
  expect(result.items.some(item => item.code === 'content-loss')).toBe(false);
});

it('keeps section names and informative images with object-fit utility classes', async () => {
  const html = '<section aria-labelledby="name"><h2 id="name">Pricing</h2><div><img class="object-cover" src="photo" alt="A chart"></div></section>';
  const result = await convert(html);
  expect(result.output).toContain('aria-label="Pricing"');
  expect(result.output).toContain('alt="A chart"');
  expect(result.output).not.toContain('wp:cover');
  expect(result.items.some(item => item.code === 'content-loss')).toBe(false);
});

it('keeps a named landmark around a native Cover', async () => {
  const report = await convert('<section aria-label="Intro" style="background-image:url(a.jpg)"><h2>Read me</h2></section>');
  expect(report.output).toMatch(/<section [^>]*aria-label="Intro"[^>]*>[\s\S]*wp:cover/);
  expect(report.output?.match(/<section/g)).toHaveLength(1);
  expect(report.summary.invalid).toBe(0);
  expect(report.items.some(item => item.code === 'content-loss')).toBe(false);
});

it('preserves a titled player and the distinct figure caption with a located fallback', async () => {
  const report = await convert('<figure>\n<iframe title="Walkthrough" src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe><figcaption>12 minutes</figcaption></figure>', { strict: true });
  expect(report.output).toContain('title="Walkthrough"');
  expect(report.output).toContain('12 minutes');
  expect(report.ok).toBe(false);
  expect(report.items.some(item => item.reason.includes('Named iframe') && item.source?.htmlLine === 2)).toBe(true);
  expect(report.items.some(item => item.code === 'content-loss')).toBe(false);
});
