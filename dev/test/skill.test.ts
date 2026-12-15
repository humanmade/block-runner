import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCanonicalSkillGuide, validateCanonicalSkill } from '../../src/skill.js';
import { validateAuthoringPlan } from '../../src/authoring/schema.js';
import { compileRegisteredBlock } from '../../src/authoring/generate.js';

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.resetModules();
});

describe('canonical agent skill', () => {
  it('compiles the complete registered-block plan taught to calling agents', async () => {
    const guide = await readCanonicalSkillGuide();
    const example = guide.match(/Here is a complete valid plan[\s\S]*?```json\n([\s\S]*?)\n```/);
    expect(example).not.toBeNull();
    const generated = compileRegisteredBlock(validateAuthoringPlan(JSON.parse(example![1]!)));
    expect(generated.files).toHaveLength(7);
    expect(generated.template[0]?.[2]?.[0]?.[1]).toMatchObject({
      content: 'Our features',
      metadata: { bindings: { __default: { source: 'core/pattern-overrides' } } },
    });
  });

  it('keeps the proof install examples aligned with the optional toolchain', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    for (const file of ['docs/reference.md', 'skills/block-runner/references/AUTHORING.md']) {
      const text = await readFile(new URL(`../../${file}`, import.meta.url), 'utf8');
      const commands = text.replace(/\\\n/g, ' ').split('\n').filter((line) => line.startsWith('npm install '));
      const { overrides } = manifest;
      for (const setting of [
        `overrides.@wordpress/env.rimraf=${overrides['rimraf@^5.0.10']}`,
        `overrides.@wordpress/env.@wp-playground/cli.ws=${overrides['ws@>=8.0.0 <8.23.0']}`,
        `overrides.@wordpress/env.@wp-playground/cli.qs=${overrides['qs@<6.16.0']}`,
      ]) {
        expect(text, file).toContain(`'${setting}'`);
      }
      for (const name of Object.keys(manifest.peerDependenciesMeta)) {
        const pin = `${name}@${manifest.devDependencies[name]}`;
        const command = commands.find((line) => line.split(/\s+/).includes(pin));
        expect(command, `${file} install for ${pin}`).toContain('--ignore-scripts');
      }
    }
  });

  it('passes the portable Agent Skills invariants', async () => {
    await expect(validateCanonicalSkill()).resolves.toBeUndefined();
  });

  it('reads only the ordered page references with Unicode and trailing-newline normalization', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
    const reads: string[] = [];
    vi.resetModules();
    vi.doMock('node:fs', () => ({
      ...actual,
      readFileSync(file: string, encoding: string) {
        reads.push(file);
        if (file.endsWith('/GUIDE.md')) return 'guide α';
        if (file.endsWith('/ASSEMBLE.md')) return 'assemble β\n';
        throw new Error(`unexpected page reference read: ${file}`);
      },
    }));
    const { readPageIntentSkillGuideSync } = await import('../../src/skill.js');

    expect(readPageIntentSkillGuideSync()).toBe(
      'guide α\n\n---\n\n<!-- references/ASSEMBLE.md -->\n\nassemble β\n',
    );
    expect(reads.map((file) => file.split('/').at(-1))).toEqual(['GUIDE.md', 'ASSEMBLE.md']);
  });
});
