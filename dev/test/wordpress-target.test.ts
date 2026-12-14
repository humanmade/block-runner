import { expect, it } from 'vitest';
import { convert } from '../../src/index.js';

it('isolates 7.2 style supports from a subsequent default conversion', async () => {
  const html = '<p style="text-shadow:2px 2px 3px #000;min-width:12rem;min-height:4rem;box-shadow:0 1px 2px #000">Hello</p>';
  const current = await convert(html, { wordpress: '7.2', strict: true });
  expect(current.ok, JSON.stringify(current.items)).toBe(true);
  for (const key of ['textShadow', 'minWidth', 'minHeight', 'shadow']) expect(current.output).toContain('"' + key + '"');
  const previous = await convert(html);
  expect(previous.output).not.toContain('textShadow');
  expect(previous.output).not.toContain('minWidth');
});

it('rejects unknown targets at runtime', async () => {
  const result = await convert('<p>Hi</p>', { wordpress: 'latest' as '7.2' });
  expect(result.ok).toBe(false);
  expect(result.items[0]?.reason).toContain('WordPress target');
});
