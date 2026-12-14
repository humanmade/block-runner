import { it, expect } from 'vitest';
import { canonicalize, validate } from '../../src/index.js';

const cover = `<!-- wp:cover {"url":"https://example.org/bg.jpg","dimRatio":0} -->
<div class="wp-block-cover"><img class="wp-block-cover__image-background" alt="" src="https://example.org/bg.jpg"/><span aria-hidden="true" class="wp-block-cover__background has-background-dim-0 has-background-dim"></span><div class="wp-block-cover__inner-container"><!-- wp:heading -->
<h2 class="wp-block-heading">Sample heading</h2>
<!-- /wp:heading --></div></div>
<!-- /wp:cover -->`;
const math = `<!-- wp:math -->
<div class="wp-block-math"><math display="block"><semantics><annotation encoding="application/x-tex">x^2</annotation></semantics></math></div>
<!-- /wp:math -->`;
const legacy = `<!-- wp:math {"latex":"x^2"} -->
<div class="wp-block-math"><math display="block"></math></div>
<!-- /wp:math -->`;

it.each([cover, math, legacy])('accepts native save output without rewriting it', async markup => {
  const result = await validate(markup, { strict: true });
  expect(result.ok, JSON.stringify(result.items)).toBe(true);
  expect(await canonicalize(markup)).toMatchObject({ ok: true, output: markup });
});

it.each([
  cover.replace('wp-block-cover__background', 'unexpected'),
  cover.replace('<h2 class="wp-block-heading">', '<h2>'),
  math.replace('application/x-tex', 'text/plain'),
  math.replace('x^2', ''),
  math.replace('</math>', '</math><p>Unrelated</p>'),
  legacy.replace('wp-block-math', 'unexpected'),
])('rejects damaged wrappers, children or equations', async markup => {
  expect((await validate(markup)).ok).toBe(false);
});

it('distinguishes passthrough blocks from checked saves', async () => {
  const result = await validate('<!-- wp:html -->raw<!-- /wp:html -->\n\n<!-- wp:vendor/custom /-->');
  expect(result.summary.unchecked).toBe(2);
});
