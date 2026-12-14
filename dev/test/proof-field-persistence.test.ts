import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// Exercise the shipped browser helper's pure assertion, not a copied test implementation.
const helper = readFileSync(new URL('../../scripts/proof-playwright.mjs', import.meta.url), 'utf8');
const stateStart = helper.indexOf('async function editorState(');
const attributesStart = helper.indexOf('const canonicalAttributes =', stateStart);
const attributesEnd = helper.indexOf(';\n    const semantic =', attributesStart);
const canonicalEditorAttributes = runInNewContext(`(${helper.slice(attributesStart, attributesEnd).replace(/^const canonicalAttributes = /, '')})`) as (
  attributes: Record<string, unknown>,
  definitions: Record<string, { default?: unknown }> | undefined,
) => Record<string, unknown>;
const start = helper.indexOf('function editedValuesPersisted(');
const end = helper.indexOf('\nfunction ', start + 1);
const check = runInNewContext(`(${helper.slice(start, end)})`) as (...args: unknown[]) => { ok: boolean; checks: unknown[] };
const matcherStart = helper.indexOf('function samePatternContent(');
const matcherEnd = helper.indexOf('\nasync function observePatternStructure', matcherStart);
const matchers = runInNewContext(`(() => { ${helper.slice(matcherStart, matcherEnd)}; return { samePatternContent, normalizeNativePatternContent }; })()`) as {
  samePatternContent: (actual: unknown, expected: unknown) => boolean;
  normalizeNativePatternContent: (content: unknown) => unknown;
};
const relStart = helper.indexOf('function nativeButtonRel(');
const relEnd = helper.indexOf('\nasync function waitForPatternOverrideValueIfScoped', relStart);
const nativeButtonRel = runInNewContext(`(${helper.slice(relStart, relEnd)})`) as (values: unknown) => string;
const cleanStart = helper.indexOf('function cleanEditorReadings(');
const cleanEnd = helper.indexOf('\n/**', cleanStart);
const cleanReadings = runInNewContext(`(${helper.slice(cleanStart, cleanEnd)})`) as (readings: unknown[]) => { ok: boolean; ready: boolean };
const settingsStart = helper.indexOf('async function openNativeLinkSettings(');
const settingsEnd = helper.indexOf('\nasync function ', settingsStart + 1);
const openSettings = runInNewContext(`(${helper.slice(settingsStart, settingsEnd)})`) as (control: unknown) => Promise<void>;
const before = { contentHash: 'before', treeHash: 'before' };
const heading = (name: string, content: string) => ({ name: 'core/heading', attributes: { metadata: { name }, content } });
const field = { path: 'title', metadataName: 'wanted', surface: 'richText', value: 'Updated' };
const state = (children: unknown[], others: unknown[] = []) => ({
  contentHash: 'after', treeHash: 'after', content: 'Updated appears somewhere',
  tree: [{ name: 'acme/hero', innerBlocks: children }, ...others],
});

describe('native field persistence scope', () => {
  it('canonicalizes an omitted registered default without hiding real or unknown attributes', () => {
    const definitions = { content: { default: '' }, level: { default: 2 } };
    expect(canonicalEditorAttributes({}, definitions)).toEqual({});
    expect(canonicalEditorAttributes({ content: '', level: 2 }, definitions)).toEqual({});
    expect(canonicalEditorAttributes({ content: 'Changed', level: 2 }, definitions)).toEqual({ content: 'Changed' });
    expect(canonicalEditorAttributes({ content: '', unknown: '' }, definitions)).toEqual({ unknown: '' });
  });

  it('requires two ready clean observations after reopening instead of trusting matching content', () => {
    expect(cleanReadings([
      { currentPostId: 12, isDirty: false },
      { currentPostId: 12, isDirty: false },
    ])).toMatchObject({ ok: true, ready: true });
    expect(cleanReadings([
      { currentPostId: 12, isDirty: false },
      { currentPostId: 12, isDirty: true },
    ])).toMatchObject({ ok: false, ready: true });
    expect(cleanReadings([
      { currentPostId: 12, isDirty: false },
      { currentPostId: undefined, isDirty: undefined },
    ])).toMatchObject({ ok: false, ready: false });
  });

  it.each(['true', 'false'])('opens link settings without closing a remembered open drawer (%s)', async (initial) => {
    let expanded = initial;
    let clicks = 0;
    let waited = false;
    await openSettings({
      getByRole: () => ({ getAttribute: async () => expanded, click: async () => {
        clicks++; expanded = expanded === 'true' ? 'false' : 'true';
      } }),
      locator: () => ({ waitFor: async () => { expect(expanded).toBe('true'); waited = true; } }),
    });
    expect(clicks).toBe(initial === 'true' ? 0 : 1);
    expect(waited).toBe(true);
  });

  it('does not accept the requested value in a competing field or unrelated block', () => {
    const after = state([heading('wanted', 'Unchanged'), heading('other', 'Updated')], [heading('wanted', 'Updated')]);
    expect(check(before, after, [field], 'acme/hero').ok).toBe(false);
  });

  it('requires a unique native field and checks its exact persisted value', () => {
    const after = state([heading('wanted', 'Updated'), heading('other', 'Unchanged')]);
    expect(check(before, after, [field], 'acme/hero').ok).toBe(true);
    expect(check(before, after, [{ ...field, metadataName: undefined }], 'acme/hero').ok).toBe(false);
    expect(check(before, state([heading('wanted', 'Updated plus unexpected text')]), [field], 'acme/hero').ok).toBe(false);
  });

  it('rejects matching text on the wrong selector block and accepts the resolved selector owner', () => {
    const selectorField = { path: 'title', surface: 'richText', selector: 'h1.wp-block-heading[contenteditable="true"]', value: 'Updated' };
    const after = {
      contentHash: 'after', treeHash: 'after', content: 'Updated appears somewhere',
      tree: [{ name: 'acme/hero', clientId: 'root', innerBlocks: [
        { name: 'core/heading', clientId: 'wrong', attributes: { content: 'Updated' } },
        { name: 'core/heading', clientId: 'target', attributes: { content: 'Unchanged' } },
      ] }],
    };
    expect(check(before, after, [selectorField], 'acme/hero', [{ clientId: 'target', ownership: { belongsToRoot: true } }]).ok).toBe(false);
    after.tree[0].innerBlocks[1].attributes.content = 'Updated';
    expect(check(before, after, [selectorField], 'acme/hero', [{ clientId: 'target', ownership: { belongsToRoot: true } }]).ok).toBe(true);
  });

  it('requires all prepared media properties instead of skipping media persistence', () => {
    const media = { id: 7, url: 'https://example.test/image.png', alt: 'Description' };
    const input = { path: 'image', surface: 'media', media };
    expect(check(before, state([{ name: 'core/image', attributes: media }]), [input], 'acme/hero').ok).toBe(true);
    expect(check(before, state([{ name: 'core/image', attributes: { ...media, id: 8 } }]), [input], 'acme/hero').ok).toBe(false);
  });

  it('keeps Image title and caption in the exact native override contract', () => {
    const expected = {
      image: {
        id: 7,
        url: 'https://example.test/image.png',
        alt: 'Description',
        title: 'Native title',
        caption: 'Native caption',
      },
    };
    expect(matchers.samePatternContent(expected, expected)).toBe(true);
    expect(matchers.samePatternContent({ image: { ...expected.image, caption: 'Wrong caption' } }, expected)).toBe(false);
    expect(matchers.normalizeNativePatternContent(expected)).toEqual(expected);
  });

  it('matches WordPress native Button target and rel normalization', () => {
    const requested = { cta: { linkTarget: '_blank', rel: 'nofollow' } };
    const observed = { cta: { linkTarget: '_blank', rel: 'noopener nofollow' } };
    expect(nativeButtonRel(requested.cta)).toBe('noopener nofollow');
    expect(matchers.normalizeNativePatternContent(requested)).toEqual(observed);
    expect(matchers.samePatternContent(observed, requested)).toBe(true);
    expect(matchers.samePatternContent({ cta: { linkTarget: '', rel: 'nofollow' } }, requested)).toBe(false);
    expect(matchers.samePatternContent({ cta: { linkTarget: '_blank', rel: 'noopener' } }, requested)).toBe(false);
  });
});

describe('responsive editor measurements', () => {
  const from = helper.indexOf('async function setResponsiveSurfaceViewport(');
  const to = helper.indexOf('\nasync function ', from + 1);
  const resize = runInNewContext(`(${helper.slice(from, to)})`) as (...args: unknown[]) => Promise<{ width: number }>;
  const sample = { label: 'two-column', viewport: { width: 1280, height: 900 }, surfaceViewport: { width: 1280 } };

  it('waits for the editor sidebar to settle before compensating for its width', async () => {
    const requested: number[] = [];
    let width = 0;
    const sidebar = [0, 21, 79, 150, 280];
    const page = {
      setViewportSize: async (size: { width: number }) => { width = size.width; requested.push(width); },
      viewportSize: () => ({ width, height: 900 }),
      waitForTimeout: async () => undefined,
    };
    const frame = { evaluate: async () => ({ width: width - (sidebar.shift() ?? 280), height: 771 }) };
    expect((await resize(page, frame, sample)).width).toBe(1280);
    expect(requested).toEqual([1280, 1560]);
  });

  it('still rejects a stable canvas that cannot reach the required width', async () => {
    const page = {
      setViewportSize: async () => undefined,
      viewportSize: () => sample.viewport,
      waitForTimeout: async () => undefined,
    };
    const frame = { evaluate: async () => ({ width: 1259, height: 771 }) };
    await expect(resize(page, frame, sample)).rejects.toThrow(/two-column.*1280.*1259/);
  });
});
