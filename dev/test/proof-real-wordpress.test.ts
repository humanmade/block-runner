import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildNativeStyleAdapterProofFixture, buildPatternOverridesFixture, buildResponsiveStyleProofFixture } from '../../scripts/build-pattern-overrides-fixture.js';
import { createWordPressProofLifecycle } from './proof-wordpress-lifecycle.js';
import {
  PROOF_PROFILES,
  canonicalJson,
  evaluateReleaseAcceptance,
  runProof,
  summarizeReleaseAcceptance,
} from '../../src/index.js';
import {
  loadNativeHeadingControlEvidence,
  loadNativeParagraphControlEvidence,
  type NativeHeadingControlEvidence,
  type NativeParagraphControlEvidence,
  type ReleaseAcceptanceOptions,
} from '../../src/proof/release-acceptance.js';

const execFileAsync = promisify(execFile);
const wpEnvConfig = path.resolve('proof/wp-env.json');

type ResponsiveStyleMatrixEvidence = {
  scope?: string;
  snapshots?: Array<{
    label?: string;
    target?: string;
    sibling?: string;
    expected?: { target?: string; sibling?: string };
    viewport?: { surface?: { width?: number } };
  }>;
};

type NativeStyleAdapterMatrixEvidence = {
  scope?: string;
  button?: { wrapperNeutral?: boolean; paddingMatches?: boolean; aligned?: boolean; hoverMatches?: boolean; focusMatches?: boolean };
  image?: {
    sourceDimensions?: { width?: string; height?: string; aspectRatio?: string };
    observed?: { width?: string | null; height?: string | null; alt?: string | null; inlineWidth?: string; inlineHeight?: string; loaded?: boolean };
    caption?: string; ratioMatches?: boolean; matches?: boolean;
  };
  grid?: { matches?: boolean; samples?: Array<{ label?: string; columns?: number; expected?: number }> };
};

/**
 * This deliberately runs only through `npm run test:proof:wordpress`, after
 * the ordinary repository checks. It is unskipped there: Docker and a daemon
 * are explicit prerequisites, not optional evidence inputs.
 */
describe('real WordPress generated-pattern full-profile receipt', () => {
  let scopedFixture: Awaited<ReturnType<typeof buildPatternOverridesFixture>>;
  let historicalGates: Awaited<ReturnType<typeof runProof>>['receipt']['gates'];
  const lifecycle = createWordPressProofLifecycle(async (args) => {
    const { stdout, stderr } = await execFileAsync('npx', ['--no-install', 'wp-env', `--config=${wpEnvConfig}`, ...args], {
      timeout: args[0] === 'stop' ? 60_000 : 45_000,
    });
    return { stdout, stderr };
  });

  beforeAll(() => lifecycle.prepare(), 75_000);
  afterAll(() => lifecycle.cleanup(), 75_000);

  it('writes a complete raw WordPress 7.1 receipt with the retained root-grid iframe matrix and a separate acceptance assessment', async () => {
    await requireDocker();
    const outputDir = await proofOutputDirectory();
    const built = await buildPatternOverridesFixture(outputDir);
    scopedFixture = built;

    expect(existsSync(built.pluginZip)).toBe(true);
    expect(built.nativeContainerMarkup).toContain('has-background');
    expect(built.generatedBlockMarkup).toContain(`<!-- wp:${built.fixture.blockName}`);
    expect(built.fixture.patternOverrides?.canonicalContent).toBe(built.generatedBlockMarkup);
    expect(built.fixture.patternOverrides?.canonicalUpdate.content).toContain(`<!-- wp:${built.fixture.blockName}`);

    const result = await runProof({
      profile: 'full',
      pluginZip: built.pluginZip,
      inputPath: built.inputPath,
      markup: built.nativeContainerMarkup,
      fixture: built.fixture,
      artifact: built.artifact,
      outputDir,
      keepEnvironment: true,
    });
    historicalGates = result.receipt.gates;

    // Keep the raw receipt and the acceptance decision side by side. The
    // latter may be blocked: this test proves that the result is reported
    // honestly, while the release checker owns the publishable decision.
    const nativeControlEvidence = controlEvidenceFromEnvironment();
    const acceptance = evaluateReleaseAcceptance(result.receipt, nativeControlEvidence);
    const acceptanceSummary = summarizeReleaseAcceptance(acceptance);
    await writeFile(path.join(outputDir, 'acceptance.json'), `${JSON.stringify(acceptanceSummary, null, 2)}\n`, 'utf8');
    await writeFile(path.join(outputDir, 'receipt-index.json'), `${JSON.stringify({
      schemaVersion: 1,
      receipt: result.receiptReference,
      environment: result.receipt.environment,
      acceptance: { path: 'acceptance.json', summary: acceptanceSummary },
    }, null, 2)}\n`, 'utf8');

    process.stderr.write(`${JSON.stringify({
      receipt: result.receiptReference.path,
      failures: result.receipt.gates.filter(({ status }) => status !== 'pass' && status !== 'not_applicable')
        .map(({ gate, status, reason }) => ({ gate, status, reason })),
    })}\n`);

    // Retain the index and failure reasons before any assertion can stop the test.
    // Raw upstream editor findings and pending manual review remain unchanged.
    expect(result.ok).toBe(result.receipt.profile.ok);
    expect(result.receipt.ok).toBe(result.receipt.profile.ok);
    expect(result.receipt.environment.wordpress).toMatchObject({
      requestedVersion: '7.1.5',
      coreSource: 'WordPress/WordPress#7.1.5',
    });
    expect(result.receipt.environment.wordpress.version).toMatch(/^7\.1(?:\.\d+)?$/);
    expect(result.receipt.gates).toHaveLength(PROOF_PROFILES.full.requiredGates.length);
    expect(new Set(result.receipt.gates.map((gate) => gate.gate)).size)
      .toBe(PROOF_PROFILES.full.requiredGates.length);
    expect(existsSync(built.fixture.visual!.expectedPath)).toBe(true);

    // Assert acceptance only after the raw receipt, acceptance summary, and
    // receipt index have been retained. A failed release gate must not discard
    // the evidence needed to diagnose it.
    expect(acceptance.rawProfile).toEqual(result.receipt.profile);
    expect(acceptance.automated.ok).toBe(acceptance.automated.blockers.length === 0);
    expect(acceptance.release.ok).toBe(acceptance.release.blockers.length === 0);
    if (process.env.BLOCK_RUNNER_PROOF_ACCEPTANCE === 'required') {
      expect(acceptance.automated.ok, JSON.stringify(acceptance.automated.blockers, null, 2)).toBe(true);
    }

    const patternGate = result.receipt.gates.find((gate) => gate.gate === 'pattern_overrides');
    expect(patternGate?.details).toMatchObject({
      canonicalWpBlockContent: expect.stringContaining(`<!-- wp:${built.fixture.blockName}`),
      preSaveCoreBlockContent: expect.any(Array),
      reopenedCoreBlockContent: expect.any(Array),
      resetCoreBlockContent: expect.any(Array),
    });
    const lifecycle = patternGate?.details as {
      preSaveCoreBlockContent?: Array<{ content: Record<string, unknown> }>;
      reopenedCoreBlockContent?: Array<{ content: Record<string, unknown> }>;
      reopenClean?: { ok?: boolean; readings?: Array<{ isDirty?: boolean }> };
      canonicalReopenClean?: { ok?: boolean };
      resetReopenClean?: { ok?: boolean };
      edited?: Array<{
        ok?: boolean;
        scope?: { outsideUnchanged?: boolean };
        controls?: Array<{ field?: string; lockMode?: string; control?: string }>;
      }>;
    } | undefined;
    expect(lifecycle?.preSaveCoreBlockContent).toHaveLength(2);
    expect(lifecycle?.reopenedCoreBlockContent).toHaveLength(2);
    expect(lifecycle?.edited).toHaveLength(2);
    expect(lifecycle?.edited?.every((instance) => instance.ok === true && instance.scope?.outsideUnchanged === true)).toBe(true);
    expect(lifecycle?.reopenClean).toMatchObject({ ok: true, readings: [{ isDirty: false }, { isDirty: false }] });
    expect(lifecycle?.canonicalReopenClean).toMatchObject({ ok: true });
    expect(lifecycle?.resetReopenClean).toMatchObject({ ok: true });
    expect(lifecycle?.edited?.flatMap((instance) => instance.controls ?? [])).toEqual(expect.arrayContaining([
      expect.objectContaining({ lockMode: 'contentOnly', control: 'richText' }),
      expect.objectContaining({ lockMode: 'contentOnly', control: expect.stringContaining('Alt text') }),
      expect.objectContaining({ lockMode: 'contentOnly', control: expect.stringContaining('link') }),
    ]));
    expect(lifecycle?.preSaveCoreBlockContent?.[0]?.content)
      .not.toEqual(lifecycle?.preSaveCoreBlockContent?.[1]?.content);

    const editorReopen = result.receipt.gates.find((gate) => gate.gate === 'editor_reopen');
    expect((editorReopen?.details as { reopenedClean?: { ok?: boolean; readings?: Array<{ isDirty?: boolean }> } } | undefined)?.reopenedClean)
      .toMatchObject({ ok: true, readings: [{ isDirty: false }, { isDirty: false }] });
    const gridMatrix = (editorReopen?.details as {
      browserMatrix?: {
        iframe?: { observed?: boolean };
        rootLayout?: string;
        beforeAfter?: {
          ok?: boolean;
          longContentObserved?: boolean;
          emptyContentObserved?: boolean;
          alteredImageObserved?: boolean;
          directNativeChildren?: string[];
        };
        isolation?: { ok?: boolean; rootCount?: number };
        keyboard?: { undoRestored?: boolean; scope?: string };
      };
    } | undefined)?.browserMatrix;
    expect(gridMatrix).toMatchObject({
      iframe: { observed: true },
      rootLayout: 'grid',
      beforeAfter: {
        ok: true,
        longContentObserved: true,
        emptyContentObserved: true,
        alteredImageObserved: true,
        directNativeChildren: built.fixture.browserMatrix?.directNativeChildren,
      },
      isolation: { ok: true, rootCount: 2 },
      keyboard: { undoRestored: true, scope: 'editor-canvas' },
    });
    expect(retainedMediaTypes(editorReopen).filter((mediaType) => mediaType === 'image/png').length).toBeGreaterThanOrEqual(4);
    expect(retainedMediaTypes(editorReopen)).toContain('application/json');
    // Keyboard and automated accessibility evidence are retained by separate
    // gates/artifacts rather than being inferred from one generic screenshot.
    expect(retainedMediaTypes(result.receipt.gates.find((gate) => gate.gate === 'accessibility_editor'))).toContain('application/json');
    expect(retainedMediaTypes(result.receipt.gates.find((gate) => gate.gate === 'accessibility_frontend'))).toContain('application/json');
    const frontendMatrix = (result.receipt.gates.find((gate) => gate.gate === 'frontend_assets')?.details as {
      browserMatrix?: { display?: string; fontLoaded?: boolean; sharedStyles?: boolean };
    } | undefined)?.browserMatrix;
    expect(frontendMatrix).toMatchObject({ display: 'grid', fontLoaded: true, sharedStyles: true });
    expect(retainedMediaTypes(result.receipt.gates.find((gate) => gate.gate === 'frontend_assets'))).toContain('image/png');
    await expect(readFile(path.join(outputDir, result.receiptReference.path), 'utf8'))
      .resolves.toBe(canonicalJson(result.receipt));
  }, 480_000);

  it('proves an author()-produced exact @mobile child style in the WordPress iframe and frontend without sibling leakage', async () => {
    await requireDocker();
    const outputDir = await proofOutputDirectory('responsive-style');
    const built = await buildResponsiveStyleProofFixture(outputDir);
    const result = await runProof({
      // This existing profile runs the frontend browser gates. Its visual/a11y
      // gates remain intentionally blocked for this no-golden focused probe;
      // the assertions below are limited to the style transport evidence.
      profile: 'fidelity-checked',
      pluginZip: built.pluginZip,
      inputPath: built.inputPath,
      markup: built.nativeContainerMarkup,
      fixture: built.fixture,
      artifact: built.artifact,
      outputDir,
      keepEnvironment: true,
    });
    const editor = result.receipt.gates.find((gate) => gate.gate === 'editor_reopen');
    const frontend = result.receipt.gates.find((gate) => gate.gate === 'frontend_assets');
    const editorMatrix = (editor?.details as { responsiveStyleMatrix?: ResponsiveStyleMatrixEvidence } | undefined)?.responsiveStyleMatrix;
    const frontendMatrix = (frontend?.details as { responsiveStyleMatrix?: ResponsiveStyleMatrixEvidence } | undefined)?.responsiveStyleMatrix;
    const editorStates = editor?.details as {
      preEdit?: { tree?: Array<{ innerBlocks?: Array<{ name?: string; attributes?: { content?: unknown } }> }> };
      reopened?: { tree?: Array<{ innerBlocks?: Array<{ name?: string; attributes?: { content?: unknown } }> }> };
    } | undefined;
    const initialHeading = editorStates?.preEdit?.tree?.[0]?.innerBlocks?.find((block) => block.name === 'core/heading');
    const reopenedHeading = editorStates?.reopened?.tree?.[0]?.innerBlocks?.find((block) => block.name === 'core/heading');

    expect(editor?.status, editor?.reason).toBe('pass');
    expect(frontend?.status, frontend?.reason).toBe('pass');
    expect(initialHeading?.attributes?.content).toBe('Responsive native style');
    expect(reopenedHeading?.attributes?.content).toBe('Responsive native style (proof edited)');
    for (const matrix of [editorMatrix, frontendMatrix]) {
      expect(matrix?.scope).toMatch(/editor-canvas|frontend/);
      expect(matrix?.snapshots).toHaveLength(3);
      expect(matrix?.snapshots).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'below-mobile', target: '16px', sibling: 'rgb(1, 2, 3)', expected: { target: '16px', sibling: 'rgb(1, 2, 3)' }, viewport: expect.objectContaining({ surface: expect.objectContaining({ width: 479 }) }) }),
        expect.objectContaining({ label: 'mobile-boundary', target: '16px', sibling: 'rgb(1, 2, 3)', expected: { target: '16px', sibling: 'rgb(1, 2, 3)' }, viewport: expect.objectContaining({ surface: expect.objectContaining({ width: 480 }) }) }),
        expect.objectContaining({ label: 'above-mobile', target: '32px', sibling: 'rgb(1, 2, 3)', expected: { target: '32px', sibling: 'rgb(1, 2, 3)' }, viewport: expect.objectContaining({ surface: expect.objectContaining({ width: 481 }) }) }),
      ]));
    }
  }, 480_000);

  it('proves the public utility-hero native style adapters after save/reopen and on the published frontend', async () => {
    await requireDocker();
    const outputDir = await proofOutputDirectory('native-style-adapter');
    const built = await buildNativeStyleAdapterProofFixture(outputDir);
    const result = await runProof({
      profile: 'fidelity-checked',
      pluginZip: built.pluginZip,
      inputPath: built.inputPath,
      markup: built.nativeContainerMarkup,
      fixture: built.fixture,
      artifact: built.artifact,
      outputDir,
      keepEnvironment: true,
    });
    const editor = result.receipt.gates.find((gate) => gate.gate === 'editor_reopen');
    const frontend = result.receipt.gates.find((gate) => gate.gate === 'frontend_assets');
    const links = result.receipt.gates.find((gate) => gate.gate === 'frontend_links');
    expect(links?.status, links?.reason).toBe('pass');
    const editorMatrix = (editor?.details as { nativeStyleAdapterMatrix?: NativeStyleAdapterMatrixEvidence } | undefined)?.nativeStyleAdapterMatrix;
    const frontendMatrix = (frontend?.details as { nativeStyleAdapterMatrix?: NativeStyleAdapterMatrixEvidence } | undefined)?.nativeStyleAdapterMatrix;
    expect(editor?.status, JSON.stringify({ reason: editor?.reason, editorMatrix })).toBe('pass');
    expect(frontend?.status, JSON.stringify({ reason: frontend?.reason, frontendMatrix })).toBe('pass');
    for (const matrix of [editorMatrix, frontendMatrix]) {
      expect(matrix).toMatchObject({
        scope: expect.stringMatching(/editor-canvas|frontend/),
        button: { wrapperNeutral: true, paddingMatches: true, aligned: true, hoverMatches: true, focusMatches: true },
        image: {
          sourceDimensions: { width: '1280', height: '820', aspectRatio: '1280 / 820' },
          observed: { alt: 'A WordPress editor sidebar with editable block controls', inlineWidth: '', loaded: true },
          caption: 'Native controls stay with the block, not in a screenshot.', ratioMatches: true, renderedRatioMatches: true, sizingMatches: true, matches: true,
        },
        grid: { matches: true, samples: expect.arrayContaining([
          expect.objectContaining({ label: 'one-column', columns: 1, expected: 1 }),
          expect.objectContaining({ label: 'two-column', columns: 2, expected: 2 }),
        ]) },
      });
    }
    expect(frontendMatrix?.image?.observed).toMatchObject({ width: null, height: null, inlineWidth: '', inlineHeight: '' });
    const savedContent = (editor?.details as { saved?: { content?: string } } | undefined)?.saved?.content;
    expect(savedContent).toContain('wp:image');
    expect(savedContent).not.toMatch(/<img[^>]+\s(?:width|height)=/);
    expect(savedContent).not.toMatch(/<img[^>]+style="[^"]*(?:width|height)\s*:/);
    expect(retainedMediaTypes(editor)).toEqual(expect.arrayContaining(['application/json', 'image/png']));
    expect(retainedMediaTypes(frontend)).toEqual(expect.arrayContaining(['application/json', 'image/png']));
    await expect(readFile(path.join(outputDir, 'native-style-adapter.original.html'), 'utf8')).resolves.toContain('Build a WordPress block');
    await expect(readFile(path.join(outputDir, 'native-style-adapter.supplied.css'), 'utf8')).resolves.toContain('.hover\\:bg-cyan-200:hover');
    await expect(readFile(path.join(outputDir, 'native-style-adapter.proposal.json'), 'utf8')).resolves.toContain('core/button');
    await expect(readFile(path.join(outputDir, 'native-style-adapter.canonical-plan.json'), 'utf8')).resolves.toContain('native-adapter-target');
    await expect(readFile(path.join(outputDir, 'native-style-adapter.native.blocks.html'), 'utf8')).resolves.toContain('wp-block-button__link');
    await expect(readFile(path.join(outputDir, 'native-style-adapter.plugin-identity.json'), 'utf8')).resolves.toContain(built.artifact.sha256);
    await expect(readFile(built.inputPath, 'utf8')).resolves.toContain('native-style-adapter.native.blocks.html');
  }, 480_000);

  it.each(['editor-verified', 'fidelity-checked', 'pattern-verified'] as const)('executes %s through the real runner and browser', async (profile) => {
    expect(scopedFixture).toBeDefined();
    const built = scopedFixture;
    const outputDir = await proofOutputDirectory(profile);
    const result = await runProof({ profile, pluginZip: built.pluginZip, artifact: built.artifact,
      inputPath: built.inputPath, markup: built.nativeContainerMarkup, fixture: built.fixture, outputDir, keepEnvironment: true });
    expect(result.receipt.requirements?.missingInputs).toEqual([]);
    // Preserve upstream findings, not an artificial all-pass expectation. Every requested gate
    // must execute just as it did for the same artifact under the historical full profile.
    for (const record of result.receipt.gates) {
      expect(record.status, `${profile}: ${record.gate}: ${record.reason}`).toBe(
        historicalGates.find((original) => original.gate === record.gate)?.status);
    }
    expect(result.receipt.gates.find((record) => record.gate === 'pattern_overrides')?.details).toMatchObject({
      canonicalWpBlockContent: expect.stringContaining(`<!-- wp:${built.fixture.blockName}`),
      reopenedCoreBlockContent: expect.any(Array), resetCoreBlockContent: expect.any(Array),
    });
  }, 480_000);

  it('retains the minimal root-flex iframe reproduction at desktop and narrow widths', async () => {
    await requireDocker();
    const outputDir = await proofOutputDirectory('root-flex');
    const built = await buildPatternOverridesFixture(outputDir, { rootLayout: 'flex' });
    const result = await runProof({
      profile: 'editor',
      pluginZip: built.pluginZip,
      inputPath: built.inputPath,
      markup: built.nativeContainerMarkup,
      fixture: built.fixture,
      artifact: built.artifact,
      outputDir,
      keepEnvironment: true,
    });
    const matrix = (result.receipt.gates.find((gate) => gate.gate === 'editor_reopen')?.details as {
      browserMatrix?: {
        iframe?: { observed?: boolean };
        rootLayout?: string;
        beforeAfter?: { ok?: boolean; directNativeChildren?: string[] };
        isolation?: { ok?: boolean; rootCount?: number };
      };
    } | undefined)?.browserMatrix;

    expect(result.profile.ok).toBe(true);
    expect(matrix).toMatchObject({
      iframe: { observed: true },
      rootLayout: 'flex',
      beforeAfter: { ok: true, directNativeChildren: built.fixture.browserMatrix?.directNativeChildren },
      isolation: { ok: true, rootCount: 2 },
    });
  }, 480_000);

  it('proves root-owned grid and flex native sibling layouts in the WordPress iframe', async () => {
    for (const rootLayout of ['grid', 'flex'] as const) {
      const outputDir = await proofOutputDirectory('root-owned-' + rootLayout);
      const built = await buildPatternOverridesFixture(outputDir, { rootLayout, rootOwned: true });
      const result = await runProof({
        profile: 'editor', pluginZip: built.pluginZip, inputPath: built.inputPath,
        markup: built.nativeContainerMarkup, fixture: built.fixture, outputDir,
        keepEnvironment: true,
      });
      const matrix = (result.receipt.gates.find((gate) => gate.gate === 'editor_reopen')?.details as {
        browserMatrix?: { iframe?: { observed?: boolean }; rootLayout?: string; beforeAfter?: { ok?: boolean; directNativeChildren?: string[] } };
      } | undefined)?.browserMatrix;
      expect(result.profile.ok).toBe(true);
      expect(built.fixture.browserMatrix?.directNativeChildren).toEqual(expect.arrayContaining(['core/heading', 'core/image']));
      expect(matrix).toMatchObject({
        iframe: { observed: true },
        rootLayout,
        beforeAfter: { ok: true, directNativeChildren: built.fixture.browserMatrix?.directNativeChildren },
      });
    }
  }, 960_000);
});

function controlEvidenceFromEnvironment(): ReleaseAcceptanceOptions {
  return {
    nativeHeadingControlEvidence: headingControlEvidenceFromEnvironment(),
    nativeParagraphControlEvidence: paragraphControlEvidenceFromEnvironment(),
  };
}

function retainedMediaTypes(gate: { evidence?: unknown } | undefined): string[] {
  if (!Array.isArray(gate?.evidence)) return [];
  return gate.evidence.flatMap((value) => value && typeof value === 'object' && 'mediaType' in value
    && typeof value.mediaType === 'string' ? [value.mediaType] : []);
}

function headingControlEvidenceFromEnvironment(): NativeHeadingControlEvidence | undefined {
  const sourcePath = process.env.BLOCK_RUNNER_NATIVE_HEADING_CONTROL_EVIDENCE_PATH;
  const sha256 = process.env.BLOCK_RUNNER_NATIVE_HEADING_CONTROL_EVIDENCE_SHA256;
  const wordpressVersion = process.env.BLOCK_RUNNER_NATIVE_HEADING_CONTROL_WORDPRESS_VERSION;
  if (!sourcePath && !sha256 && !wordpressVersion) return undefined;
  if (!sourcePath || !sha256 || !wordpressVersion) {
    throw new Error('native Heading exception requires evidence path, SHA-256, and observed WordPress version');
  }
  return loadNativeHeadingControlEvidence({
    wordpressVersion,
    evidence: { path: path.resolve(sourcePath), sha256: sha256 as `sha256:${string}` },
  });
}

function paragraphControlEvidenceFromEnvironment(): NativeParagraphControlEvidence | undefined {
  const sourcePath = process.env.BLOCK_RUNNER_NATIVE_PARAGRAPH_CONTROL_EVIDENCE_PATH;
  const sha256 = process.env.BLOCK_RUNNER_NATIVE_PARAGRAPH_CONTROL_EVIDENCE_SHA256;
  const wordpressVersion = process.env.BLOCK_RUNNER_NATIVE_PARAGRAPH_CONTROL_WORDPRESS_VERSION;
  if (!sourcePath && !sha256 && !wordpressVersion) return undefined;
  if (!sourcePath || !sha256 || !wordpressVersion) {
    throw new Error('native Paragraph exception requires evidence path, SHA-256, and observed WordPress version');
  }
  return loadNativeParagraphControlEvidence({
    wordpressVersion,
    evidence: { path: path.resolve(sourcePath), sha256: sha256 as `sha256:${string}` },
  });
}

/**
 * CI supplies a retained directory so the receipt and every content-addressed
 * evidence object can be uploaded after this test. Local runs remain isolated
 * in a temporary directory.
 */
async function proofOutputDirectory(suffix?: string): Promise<string> {
  const configured = process.env.BLOCK_RUNNER_PROOF_OUTPUT_DIR;
  if (!configured) return mkdtemp(path.join(tmpdir(), 'block-runner-real-proof-'));
  const outputDir = path.resolve(configured, suffix ?? '.');
  await mkdir(outputDir, { recursive: true });
  return outputDir;
}

async function requireDocker(): Promise<void> {
  try {
    await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`The WordPress 7.1 receipt test requires a working Docker CLI and daemon (docker info): ${message}`);
  }
}
