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
