#!/usr/bin/env node
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Command, CommanderError, Option } from 'commander';
import fg from 'fast-glob';
import { canonicalize } from './gate/canonicalize.js';
import { validate } from './gate/validate.js';
import { convert } from './convert/assemble.js';
import { author as generateRegisteredBlock } from './author/index.js';
import { realize } from './intent/index.js';
import { loadConfig } from './config/load.js';
import { collectSiteContext } from './context/run.js';
import { installCanonicalSkill, readCanonicalSkillGuide, SkillScope, SkillTarget } from './skill.js';
import {
  detectWpScriptsPlugin,
  planExistingPluginOutput,
  planStandalonePluginOutput,
  UnsupportedPluginLayoutError,
  writePluginOutput,
  type GeneratedBlockPackage,
} from './plugin/profile.js';
import { runProof, type ProofArtifactContract, type ProofFixture } from './proof/runner.js';
import { isProofProfileName, PROOF_PROFILE_NAMES } from './proof/profiles.js';
import { BlockRunnerReport, CommonOptions, HeadlessBootError } from './types.js';
import { hashAuthoringConfirmation, inspectAuthoringDestination, writeGeneratedRegisteredBlock } from './authoring/destination.js';
import { materializeAuthoringPlan, planRegisteredBlockOutput } from './authoring/generate.js';
import { classifyRegisteredBlockRegeneration } from './authoring/regeneration.js';
import { hashAuthoringPlan, serializeAuthoringPlan, validateAuthoringPlan } from './authoring/schema.js';
import { renderAuthoringPreview } from './authoring/preview.js';
import { formatTextReport } from './report/text.js';
import { discoverThemeMarkupFiles, isThemeDirectory, type ThemeMarkupFile } from './theme/folders.js';
import { validateThemeJson } from './theme/theme-json.js';
import { findThemeReferenceIssues } from './theme/references.js';
import { compileSite, compileThemeDocuments } from './site/compile.js';
import { planSite } from './site/plan.js';
import { applySite } from './site/apply.js';
import type { SitePlan } from './site/plan-types.js';
import { prepareSiteSource } from './site/input.js';
import { writeCompiledSite } from './site/write.js';
import type { SiteAttachmentBinding } from './site/types.js';
import { readStableRegularFile } from './publication.js';
import { inspectSiteDrift } from './site/drift.js';
import { confirmSitePull, previewSitePull, type SitePullSelection } from './site/pull.js';
const { version: packageVersion } = createRequire(import.meta.url)('../package.json') as {
  version: string;
};

interface CliOptions extends CommonOptions {
  config?: string;
  json?: boolean;
  out?: string;
  cssOut?: string;
  wpAppPasswordEnv?: string;
  name?: string;
  title?: string;
  category?: string;
  outDir?: string;
  write?: boolean;
}

interface CliInput {
  path?: string;
  content: string;
  theme?: ThemeMarkupFile;
}

interface ContextCliOptions {
  wpUrl?: string;
  wpPath?: string;
  ssh?: string;
  wpBinary?: string;
  strict?: boolean;
  out?: string;
}

interface SkillCliOptions {
  install?: boolean;
  dir?: string;
  scope?: SkillScope;
  target?: SkillTarget;
  dryRun?: boolean;
  force?: boolean;
}

interface AuthorPreviewCliOptions {
  json?: boolean;
  outputDir?: string;
  width?: string;
}

interface AuthorWriteCliOptions {
  confirm?: string;
  outputDir?: string;
  json?: boolean;
}

interface PluginInspectCliOptions {
  json?: boolean;
}

interface PluginPreviewCliOptions {
  host?: string;
  standalone?: string;
  json?: boolean;
}

interface PluginWriteCliOptions extends PluginPreviewCliOptions {
  confirm?: string;
  approveReplace?: string[];
}
interface ProofCliOptions {
  profile?: string;
  fixture?: string;
  artifact?: string;
  markup?: string;
  input?: string;
  receiptDir?: string;
  out?: string;
  wpEnvConfig?: string;
  theme?: string;
  site?: string;
  run?: boolean;
  keepEnvironment?: boolean;
  json?: boolean;
}

interface SiteCompileCliOptions {
  out: string;
  assetRoot: string;
  bindings?: string;
  themeAssetBaseUrl?: string;
  themeOnly?: boolean;
  strict?: boolean;
  json?: boolean;
}

interface SitePullCliOptions {
  out: string;
  select: string[];
  confirm?: string;
  wpPath: string;
  wpUrl?: string;
  wpBinary?: string;
  wpUser?: string;
  json?: boolean;
}

const program = new Command();

program
  .name('block-runner')
  .description('Convert design HTML into valid native Gutenberg block markup.')
  .version(packageVersion)
  .exitOverride();

addTokenOptions(
  addWpCredentialOptions(
    addSharedOptions(program.command('validate <globOrStdin>').description('Validate Gutenberg block markup.'), {
      output: false,
    }),
  ),
)
  .action(async (globOrStdin: string, options: CliOptions) => {
    const apiOptions = normalizeOptions(options);
    const inputs = await readInputs(globOrStdin, { allowTheme: true });
    const directThemeJson = inputs.length === 1 && inputs[0]?.path
      && path.basename(inputs[0].path) === 'theme.json'
      && path.resolve(globOrStdin) === path.resolve(inputs[0].path);
    let report: BlockRunnerReport;
    if (directThemeJson) {
      const input = inputs[0]!;
      report = validateThemeJson(input.content, input.path!, 'validate', (await loadConfig(apiOptions)).wordpress).report;
    } else if (inputs.some((input) => input.theme) || await isThemeDirectory(globOrStdin)) {
      report = await validateThemeInputs(inputs, apiOptions, globOrStdin);
    } else {
      report = aggregateReports('validate', await Promise.all(inputs.map((input) => validate(input.content, {
        ...apiOptions,
        sourcePath: input.path,
      }))));
    }
    await emit(report, options);
    process.exitCode = report.ok ? 0 : 1;
  });

const author = program.command('author').description('Review and materialize a versioned registered-block authoring plan.');

const siteCommand = program.command('site')
  .description('Compile site bundles and preview changes against an explicit WordPress target.');
siteCommand.command('compile <intentOrStdin>')
  .description('Compile a site intent into a new source bundle and installable theme.')
  .requiredOption('--out <new-bundle-dir>', 'new directory for the retained source and compiled bundle')
  .requiredOption('--asset-root <dir>', 'explicit root for declared source assets')
  .option('--bindings <path>', 'JSON file containing caller-supplied attachment bindings keyed by asset ID')
  .option('--theme-asset-base-url <url>', 'explicit target theme URL used by theme-document attachment references')
  .option('--theme-only', 'publish the fully gated theme while page-owned attachment bindings remain pending')
  .option('--strict', 'fail on strict warnings')
  .option('--json', 'emit a machine-readable compile result')
  .action(async (intentOrStdin: string, options: SiteCompileCliOptions) => {
    const intentPath = intentOrStdin === '-' ? undefined : path.resolve(intentOrStdin);
    const intentText = intentPath ? await readRegularJsonText(intentPath) : await readStdin();
    let intent: unknown;
    try {
      intent = JSON.parse(intentText);
    } catch (error) {
      throw new Error(`site intent is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    const assetRoot = path.resolve(options.assetRoot);
    const prepared = await prepareSiteSource(intent, assetRoot);
    if (!prepared.ok) {
      emitSiteCompileFailure(prepared.diagnostics, options.json === true);
      process.exitCode = 1;
      return;
    }

    const attachmentBindings = options.bindings ? await readAttachmentBindings(path.resolve(options.bindings)) : undefined;
    const strict = options.strict ?? ((await loadConfig()).strict === true);
    const compileOptions = {
      attachmentBindings,
      themeAssetBaseUrl: options.themeAssetBaseUrl,
      strict,
    };
    const compiled = options.themeOnly
      ? await compileThemeDocuments(prepared.source, compileOptions)
      : await compileSite(prepared.source, compileOptions);
    if (!compiled.ok) {
      emitSiteCompileFailure(compiled.diagnostics, options.json === true);
      process.exitCode = 1;
      return;
    }

    const artifact = 'site' in compiled ? compiled.site : compiled.artifact;
    const written = await writeCompiledSite(options.out, prepared.source, artifact);
    const result = {
      ok: true,
      command: 'site compile',
      artifactType: written.artifactType,
      directory: written.directory,
      files: written.files,
      sourceIdentity: prepared.source.sourceIdentity,
      artifactIdentity: artifact.artifactIdentity,
      diagnostics: compiled.diagnostics,
      ...('artifact' in compiled ? { pendingPageBindings: compiled.artifact.pendingPageBindings } : {}),
      runtimeProof: 'not-run',
    };
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Bundle: ${written.directory}`);
    console.log(`Artifact: ${written.artifactType === 'theme' ? 'theme-only; page bindings remain pending' : 'compiled site'}`);
    console.log(`Files: ${written.files.length}`);
    console.log('WordPress installation and runtime proof have not run.');
  });

siteCommand.command('apply <planFile>')
  .description('Apply an exactly confirmed site plan with durable mutation evidence.')
  .requiredOption('--confirm <hash>', 'exact plan confirmation hash')
  .requiredOption('--source <intent-or-bundle>', 're-read the planned source and declared asset bytes')
  .requiredOption('--journal <file>', 'private durable local journal; reuse this path for replay or recovery')
  .requiredOption('--wp-path <path>', 'local WordPress installation path')
  .option('--asset-root <dir>', 'declared asset root for raw intent')
  .option('--wp-url <url>', 'explicit target URL')
  .option('--wp-binary <path>', 'local WP-CLI executable')
  .option('--wp-user <id-or-login>', 'WordPress principal')
  .option('--strict', 'fail compilation on warnings')
  .action(async (planFile: string, options: import('./site/apply.js').SiteApplyOptions) => {
    const file = await readStableRegularFile(path.resolve(planFile), 'plan changed while reading');
    const result = await applySite(JSON.parse(file.content.toString('utf8')) as SitePlan, options);
    console.log(JSON.stringify(result,null,2));
    if (result.status !== 'completed') process.exitCode = 1;
  });

siteCommand.command('plan <intentOrBundle>')
  .description('Read an explicit WordPress target and produce a hash-bound plan without WordPress writes.')
  .requiredOption('--wp-path <path>', 'local WordPress installation path')
  .requiredOption('--out <plan-file>', 'new local JSON plan file')
  .option('--asset-root <dir>', 'explicit declared asset root for raw site intent input')
  .option('--wp-url <url>', 'explicit target URL, including multisite selection')
  .option('--wp-binary <path>', 'local WP-CLI executable path')
  .option('--wp-user <id-or-login>', 'WordPress principal; otherwise use configured WP-CLI principal')
  .option('--strict', 'fail on warnings unrelated to declared pending media')
  .option('--json', 'emit the machine-readable plan')
  .action(async (intentOrBundle: string, options: {wpPath:string;out:string;assetRoot?:string;wpUrl?:string;wpBinary?:string;wpUser?:string;strict?:boolean;json?:boolean}) => {
    const plan = await planSite(intentOrBundle, options);
    await writeFile(path.resolve(options.out), `${JSON.stringify(plan,null,2)}\n`, { flag: 'wx', mode: 0o600 });
    if (options.json) console.log(JSON.stringify(plan,null,2));
    else {
      console.log(`Plan: ${path.resolve(options.out)}`);
      console.log(`Confirmation: ${plan.confirmationHash}`);
      console.log(`Operations: ${plan.operations.length}; conflicts: ${plan.conflicts.length}`);
      for (const conflict of plan.conflicts) console.error(`- ${formatSiteDiagnostic(conflict)}`);
      for (const diagnostic of plan.diagnostics.filter(item=>item.status==='warning')) console.error(`- ${formatSiteDiagnostic(diagnostic)}`);
      console.log('WordPress was inspected; no WordPress mutation commands were issued.');
    }
    if (!plan.executable) process.exitCode = 1;
  });

siteCommand.command('drift <bundle>')
  .description('Compare one retained site bundle with a fresh read-only WordPress inspection.')
  .requiredOption('--wp-path <path>', 'local WordPress installation path')
  .option('--wp-url <url>', 'explicit target URL, including multisite selection')
  .option('--wp-binary <path>', 'local WP-CLI executable path')
  .option('--wp-user <id-or-login>', 'WordPress principal; otherwise use configured WP-CLI principal')
  .option('--json', 'emit the machine-readable drift report')
  .action(async (bundle: string, options: {wpPath:string;wpUrl?:string;wpBinary?:string;wpUser?:string;json?:boolean}) => {
    let report;
    try {
      report = await inspectSiteDrift(bundle, options);
    } catch (error) {
      const result = { version: 1, status: 'error', code: 'inspection-failed', message: error instanceof Error ? error.message : 'site drift inspection failed' };
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.error(`Site drift inspection failed: ${result.message}`);
      process.exitCode = 3;
      return;
    }
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Site drift: ${report.status}`);
      if (report.target) console.log(`Target: ${report.target.homeUrl} (blog ${report.target.blogId}, theme ${report.target.theme})`);
      else console.log('Target: unavailable; WordPress inspection was blocked.');
      console.log(`Bundle: ${report.bundle.siteId} (${report.bundle.sourceIdentity}; artifact ${report.bundle.artifactIdentity})`);
      for (const finding of report.findings) console.log(`- ${finding.status} ${finding.entityId ?? finding.code}: ${finding.message}${finding.sourcePath ? ` [${finding.sourcePath}]` : ''}${finding.wpId ? ` [wp_id ${finding.wpId}]` : ''}`);
      console.log('WordPress and bundle files were inspected without writing site state or EvidenceStore data.');
    }
    process.exitCode = report.status === 'clean' ? 0 : report.status === 'actionable' ? 1 : 2;
  });

siteCommand.command('pull <bundle>')
  .description('Preview selected saved theme templates or parts, then confirm their gated source adoption.')
  .requiredOption('--out <new-preview-dir>', 'new directory for the staged preview, before-bytes and publication journal')
  .option('--select <kind:theme//id:wp-id>', 'exact custom template or part selection; repeat for multiple entities', (value: string, previous: string[] = []) => [...previous, value], [])
  .option('--confirm <sha256>', 'publish the exact previously staged preview hash')
  .requiredOption('--wp-path <path>', 'local WordPress installation path')
  .option('--wp-url <url>', 'explicit target URL, including multisite selection')
  .option('--wp-binary <path>', 'local WP-CLI executable path')
  .option('--wp-user <id-or-login>', 'WordPress principal; otherwise use configured WP-CLI principal')
  .option('--json', 'emit the machine-readable pull result')
  .action(async (bundle: string, options: SitePullCliOptions) => {
    const selection = options.select.map(parseSitePullSelection);
    if (options.confirm && selection.length > 0) throw new Error('do not provide --select with --confirm; confirmation uses the staged selection');
    const result = options.confirm
      ? await confirmSitePull(bundle, options.out, options.confirm, options)
      : await previewSitePull(bundle, options.out, selection, options);
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`Site pull ${result.mode}: ${result.ok ? 'ready' : 'blocked'}`);
      console.log(`Preview: ${result.directory}`);
      if (result.confirmationHash) console.log(`Confirmation: ${result.confirmationHash}`);
      if (result.noOp) console.log('Selected saved markup is already equivalent to the retained source; no files were written.');
      for (const file of result.files) console.log(`- ${file.changed ? 'changed' : 'equivalent'} ${file.path}: ${file.beforeSha256} -> ${file.afterSha256}`);
      for (const item of result.diagnostics) console.error(`- ${item.status} ${item.code ?? 'theme-validation'}: ${item.reason}`);
      if (result.journal) console.log(`Journal: ${result.journal}`);
    }
    if (!result.ok) process.exitCode = 1;
  });

addTokenOptions(
  addWpCredentialOptions(
    addSharedOptions(program.command('generate-author <htmlOrStdin>', { hidden: true }), {
      output: false,
    }),
  ),
  { styling: false },
)
  .option('--name <namespace/slug>', 'registered block name, for example acme/hero')
  .option('--title <title>', 'block title (defaults from the slug)')
  .option('--category <category>', 'block category (default: widgets)')
  .option('--out-dir <path>', 'unsupported: use author preview/write to confirm source publication')
  .action(async (htmlOrStdin: string, options: CliOptions) => {
    if (options.outDir) {
      program.error('error: HTML authoring is analysis-only; use --json, review package.canonicalPlan with author preview, then author write --confirm');
    }
    if (!htmlOrStdin) {
      program.error('error: author needs exactly one design input');
    }
    if (!options.name) {
      program.error("error: required option '--name <namespace/slug>' not specified");
    }
    const apiOptions = normalizeOptions(options);
    const inputs = await readInputs(htmlOrStdin, { allowInline: true });
    if (inputs.length !== 1) {
      program.error('error: author accepts exactly one design input because it generates exactly one registered block');
    }
    if (!options.json) {
      program.error('error: HTML authoring needs --json to return its analysis and canonical plan; source publication uses author preview/write');
    }
    const input = inputs[0];
    if (!input) {
      return;
    }
    const report = await generateRegisteredBlock(input.content, {
      ...apiOptions,
      sourcePath: input.path,
      author: {
        name: options.name,
        title: options.title,
        category: options.category,
      },
    });
    await emit(report, options, inputs);
    process.exitCode = report.ok ? 0 : 1;
  });

addTokenOptions(
  addWpCredentialOptions(
    addSharedOptions(program.command('assemble <jsonOrStdin>').description('Assemble an intent tree into native block markup.')),
  ).option('--resolver <kind>', 'media resolver: noop, map, wpcli, rest'),
  { styling: false },
)
  .action(async (jsonOrStdin: string, options: CliOptions) => {
    const apiOptions = normalizeOptions(options);
    const inputs = await readInputs(jsonOrStdin, { allowRawInline: true });
    ensureSingleOutputTarget(inputs, options);
    const reports = await Promise.all(
      inputs.map((input) =>
        realize(input.content, {
          ...apiOptions,
          sourcePath: input.path,
        }),
      ),
    );
    const report = aggregateReports('assemble', reports);
    report.output = reports.map((item) => item.output ?? '').join('\n');
    await emit(report, options, inputs);
    process.exitCode = report.ok ? 0 : 1;
  });

addTokenOptions(
  addWpCredentialOptions(
    addSharedOptions(program.command('fix <globOrStdin>').description('Canonicalize Gutenberg block markup.')),
  ),
)
  .option('--write', 'write canonicalized block theme files in place')
  .action(async (globOrStdin: string, options: CliOptions) => {
    const apiOptions = normalizeOptions(options);
    const inputs = await readInputs(globOrStdin, { allowTheme: true });
    if (options.write && !inputs.some((input) => input.theme) && !await isThemeDirectory(globOrStdin)) {
      throw new Error('--write is only available for a block theme directory');
    }
    if (options.write && options.out) {
      throw new Error('--write cannot be combined with --out');
    }
    const isThemeInput = inputs.some((input) => input.theme) || await isThemeDirectory(globOrStdin);
    ensureSingleOutputTarget(inputs, options);
    let report: BlockRunnerReport;
    if (isThemeInput) {
      report = await fixThemeInputs(inputs, apiOptions, options.write === true, globOrStdin);
    } else {
      const reports = await Promise.all(inputs.map((input) => canonicalize(input.content, {
        ...apiOptions,
        sourcePath: input.path,
      })));
      report = aggregateReports('fix', reports);
      report.output = reports.map((item) => item.output ?? '').join('\n');
    }
    await emit(report, options, inputs);
    process.exitCode = report.ok ? 0 : 1;
  });

addTokenOptions(
  addWpCredentialOptions(
    addSharedOptions(program.command('convert <htmlOrStdin>').description('Convert authored HTML to native block markup.')),
  ).option('--resolver <kind>', 'media resolver: noop, map, wpcli, rest'),
)
  .action(async (htmlOrStdin: string, options: CliOptions) => {
    const apiOptions = normalizeOptions(options);
    // The `open` rung preserves CSS no block attribute can hold by emitting a stylesheet the caller
    // must ship. Without somewhere to put it that CSS is silently lost, so require a sink up front
    // rather than warning after the fact. Checked against the RESOLVED config, not just the flag —
    // `styling: 'open'` in block-runner.config.mjs must not slip past it.
    let resolvedStyling: string | undefined;
    try {
      resolvedStyling = (await loadConfig(apiOptions)).styling;
    } catch (error) {
      // A rejected rung or unreadable config is a usage error: report it as one (exit 1) rather than
      // letting it surface as an unhandled throw.
      program.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (resolvedStyling === 'open' && !options.cssOut && !options.json) {
      program.error(
        'error: --styling open emits sidecar CSS that must go somewhere — pass --css-out <path> to write it, or --json to receive it as sidecarCss',
      );
    }
    const inputs = await readInputs(htmlOrStdin, { allowInline: true });
    ensureSingleOutputTarget(inputs, options);
    const reports = await Promise.all(
      inputs.map((input) =>
        convert(input.content, {
          ...apiOptions,
          sourcePath: input.path,
        }),
      ),
    );
    const report = aggregateReports('convert', reports);
    report.output = reports.map((item) => item.output ?? '').join('\n');
    const fallbackCount = reports
      .flatMap((item) => item.items)
      .filter((item) => /Custom HTML fallback/i.test(item.reason)).length;
    if (fallbackCount > 0) {
      report.hint = `${fallbackCount} block${fallbackCount === 1 ? '' : 's'} fell back to Custom HTML — describing the structure as an intent tree usually converts cleanly: npx block-runner skill`;
    }
    const sidecarCss = reports.map((item) => item.sidecarCss ?? '').filter(Boolean).join('');
    if (sidecarCss) {
      report.sidecarCss = sidecarCss;
    }
    if (options.cssOut) {
      // Written even when empty, so a build step can depend on the file existing.
      await writeFile(options.cssOut, sidecarCss, 'utf8');
    }
    await emit(report, options, inputs);
    process.exitCode = report.ok ? 0 : 1;
  });

program
  .command('context')
  .description('Read a WordPress site into a wesper site.context.json manifest (WP-CLI).')
  .option('--wp-url <url>', 'WordPress site URL recorded in the manifest')
  .option('--wp-path <path>', 'WordPress install path for WP-CLI collection')
  .option('--ssh <target>', 'SSH target for remote WP-CLI collection')
  .option('--wp-binary <path>', 'wp-cli binary name or path (default: wp)')
  .option('--strict', 'fail when the collector reports partial data')
  .option('--out <path>', 'write the manifest to a file')
  .action(async (options: ContextCliOptions) => {
    const manifest = await collectSiteContext({
      wpUrl: options.wpUrl,
      wpPath: options.wpPath,
      ssh: options.ssh,
      wpBinary: options.wpBinary,
      strict: options.strict,
    });

    if (options.out) {
      await writeFile(options.out, manifest);
      return;
    }

    process.stdout.write(manifest);
    if (!manifest.endsWith('\n')) {
      process.stdout.write('\n');
    }
  });

const plugin = program
  .command('plugin')
  .description('Inspect or package a generated registered block for a supported wp-scripts plugin.');

plugin
  .command('inspect <hostDirectory>')
  .description('Report a read-only @wordpress/scripts host profile and its registration strategy.')
  .option('--json', 'emit a machine-readable profile')
  .action(async (hostDirectory: string, options: PluginInspectCliOptions) => {
    const profile = await detectWpScriptsPlugin(hostDirectory);
    if (options.json) {
      console.log(JSON.stringify(profile, null, 2));
      process.exitCode = profile.kind === 'recognized' ? 0 : 1;
      return;
    }
    if (profile.kind !== 'recognized') {
      console.error(`plugin inspect: ${profile.reason}`);
      console.error('No files written. Retain the generated source for developer integration into the existing project. If it suits the project, you can also use plugin preview <block-dir> --standalone <output-dir> to create a standalone plugin.');
      process.exitCode = 1;
      return;
    }
    console.log([
      'plugin inspect: recognised',
      `@wordpress/scripts=${profile.wpScriptsVersion}`,
      `source root=${profile.sourceRoot}`,
      `build root=${profile.buildRoot}`,
      `entry discovery=${profile.entryDiscovery}`,
      `registration=${profile.registration} (${profile.registrationFile})`,
    ].join('\n'));
  });

plugin
  .command('preview <blockDirectory>')
  .description('List every generated and bootstrap file that would be touched; writes nothing.')
  .option('--host <directory>', 'recognised existing wp-scripts plugin root')
  .option('--standalone <directory>', 'plan a complete standalone plugin wrapper instead')
  .option('--json', 'emit the machine-readable plan')
  .action(async (blockDirectory: string, options: PluginPreviewCliOptions) => {
    const plan = await pluginPlanForCli(blockDirectory, options);
    emitPluginPlan(plan, options.json ?? false);
  });

plugin
  .command('write <blockDirectory>')
  .description('Write exactly a previewed plugin source plan; build and runtime proof remain separate.')
  .requiredOption('--confirm <fingerprint>', 'exact fingerprint printed by plugin preview')
  .option('--host <directory>', 'recognised existing wp-scripts plugin root')
  .option('--standalone <directory>', 'write a complete standalone plugin wrapper instead')
  .option('--approve-replace <path...>', 'absolute preview paths explicitly approved for replacement')
  .option('--json', 'emit a machine-readable write result')
  .action(async (blockDirectory: string, options: PluginWriteCliOptions) => {
    const plan = await pluginPlanForCli(blockDirectory, options);
    if (options.confirm !== plan.fingerprint) {
      throw new Error('plugin confirmation does not match the reviewed preview; no files written');
    }
    const result = await writePluginOutput(plan, { authorizedReplacements: options.approveReplace });
    const delivery = pluginDelivery(plan.mode, result.directory);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, ...result, delivery }, null, 2));
      return;
    }
    console.log(`plugin write: ${result.written.length} file${result.written.length === 1 ? '' : 's'} written to ${result.directory}`);
    for (const file of result.written) console.log(`- ${file}`);
    console.log('Source delivery: complete. Build and WordPress runtime proof have not run.');
    console.log(`Next: ${delivery.nextCommand}`);
  });

program
  .command('proof [pluginZip]')
  .description('Run a WordPress proof profile and write a content-addressed receipt.')
  .addOption(new Option('--profile <profile>', 'historical profile or capability claim').choices(PROOF_PROFILE_NAMES.filter((name) => name !== 'theme' && name !== 'site') as unknown as string[]).default('full'))
  .option('--fixture <path>', 'JSON fixture with block name, editable fields, and proof assertions')
  .option('--artifact <path>', 'confirmed JSON artifact contract (SHA-256 and capabilities) for capability-scoped claims')
  .option('--markup <path>', 'generated block markup for the headless validation gate')
  .option('--input <path>', 'reviewed generator input to pin as evidence (required for a passing proof)')
  .option('--receipt-dir <path>', 'directory for immutable evidence and receipts (default: proof-receipts)')
  .option('--wp-env-config <path>', 'wp-env configuration (default: proof/wp-env.json)')
  .option('--theme <directory>', 'prove local theme templates and parts through a real Site Editor save')
  .option('--site <bundle>', 'prove an explicitly published site bundle in an owned sandbox')
  .option('--out <path>', 'alias for --receipt-dir')
  .option('--no-run', 'only produce a blocked receipt; do not start Docker or Playwright')
  .option('--keep-environment', 'leave wp-env running after the proof')
  .option('--json', 'emit the complete receipt result as JSON')
  .action(async (pluginZip: string | undefined, options: ProofCliOptions) => {
    const profile = options.profile ?? 'full';
    if (options.site && (options.theme || pluginZip)) program.error('error: --site is exclusive with --theme and plugin ZIP');
    if (options.theme && pluginZip) program.error('error: proof accepts either a plugin ZIP or --theme, not both');
    if (!options.site && !options.theme && !pluginZip) program.error('error: proof needs a plugin ZIP or --theme <directory>');
    if (profile === 'theme' && !options.theme) program.error('error: the theme proof profile is selected by --theme');
    if (!isProofProfileName(profile)) {
      program.error(`error: unsupported proof profile ${JSON.stringify(profile)}`);
      return;
    }
    const [fixture, artifact, markup, input] = await Promise.all([
      options.fixture ? readJsonFixture(options.fixture) : undefined,
      options.artifact ? readProofArtifact(options.artifact) : undefined,
      options.markup ? readFile(options.markup, 'utf8') : undefined,
      options.input ? readFile(options.input) : undefined,
    ]);
    const result = await runProof({
      profile: options.site ? 'site' : options.theme ? 'theme' : profile,
      pluginZip,
      theme: options.theme,
      site: options.site,
      fixture,
      artifact,
      markup,
      input,
      inputPath: options.input,
      outputDir: options.receiptDir ?? options.out,
      wpEnvConfig: options.wpEnvConfig,
      execute: options.run,
      keepEnvironment: options.keepEnvironment,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`proof ${result.profile.profile}: ${result.ok ? 'pass' : 'fail'}`);
      console.log(`receipt: ${result.receiptReference.path} (${result.receiptReference.sha256})`);
      for (const failed of result.profile.failedGates) {
        console.log(`- ${failed.gate}: ${failed.status}${failed.record?.reason ? ` — ${failed.record.reason}` : ''}`);
      }
    }
    process.exitCode = result.ok ? 0 : 1;
  });


program
  .command('skill')
  .description('Print or install the agent guide.')
  .option('--install', 'install the agent skill files')
  .addOption(new Option('--scope <scope>', 'installation scope (default: project)').choices(['project', 'user']))
  .addOption(new Option('--target <target>', 'skill discovery target (default: all)').choices(['all', 'agents', 'claude']))
  .option('--dir <path>', 'install under an explicit skills directory')
  .option('--dry-run', 'show destinations without writing files')
  .option('--force', 'replace locally changed or unmanaged skill files')
  .action(async (options: SkillCliOptions) => {
    if (!options.install) {
      if (options.dir || options.scope || options.target || options.dryRun || options.force) {
        program.error('error: --dir, --scope, --target, --dry-run, and --force require --install');
      }
      process.stdout.write(await readCanonicalSkillGuide());
      return;
    }

    const results = await installCanonicalSkill({
      cwd: process.cwd(),
      home: process.env.HOME || homedir(),
      packageVersion,
      directory: options.dir,
      scope: options.scope,
      target: options.target,
      dryRun: options.dryRun,
      force: options.force,
    });
    for (const result of results) {
      const status = result.dryRun && result.status !== 'unchanged'
        ? `would ${result.status === 'installed' ? 'install' : 'update'}`
        : result.status;
      console.log(`${status} ${result.destination}`);
      for (const warning of result.warnings) {
        console.error(`warning: ${warning}`);
      }
    }
  });

author
  .command('preview <planOrStdin>')
  .description('Validate and review a declarative authoring plan without writing files.')
  .option('--output-dir <dir>', 'exact destination directory to fingerprint (default: plan directory or current directory)')
  .option('--width <columns>', 'preview width in terminal columns')
  .option('--json', 'emit a machine-readable preview')
  .action(async (planOrStdin: string, options: AuthorPreviewCliOptions) => {
    const plan = validateAuthoringPlan(await readAuthoringPlan(planOrStdin));
    const hash = hashAuthoringPlan(plan);
    const outputPlan = planRegisteredBlockOutput(plan);
    const destination = authoringDestination(options.outputDir, plan.target.directory);
    const inspection = await inspectAuthoringDestination(destination, outputPlan);
    const generated = materializeAuthoringPlan(plan);
    const regeneration = await classifyRegisteredBlockRegeneration(inspection, generated);
    const confirmation = hashAuthoringConfirmation(plan, inspection);
    const touchedFiles = previewTouchedFiles(inspection, outputPlan.files);
    const width = parsePreviewWidth(options.width);
    const preview = renderAuthoringPreview(plan, {
      hash,
      confirmationHash: confirmation,
      width,
      // Rendering itself contains no ANSI. Explicitly force the plain policy when NO_COLOR is
      // set so a caller cannot accidentally enable colour through a shared option object later.
      color: !process.env.NO_COLOR,
      destination: inspection.directory,
      destinationFingerprint: inspection.fingerprint,
      touchedFiles,
      regeneration,
    });
    const result = {
      ok: true,
      command: 'author preview',
      // `hash` remains the copy-and-paste confirmation value for backwards-compatible CLI use.
      // `planHash` is included separately for consumers that only need plan identity.
      hash: confirmation,
      planHash: hash,
      confirmation,
      canonicalJson: serializeAuthoringPlan(plan),
      plan,
      destination: { directory: inspection.directory, fingerprint: inspection.fingerprint },
      touchedFiles,
      replacementApprovals: touchedFiles.filter((file) => file.operation === 'replace').map((file) => file.path),
      regeneration,
      preview,
      noFilesWritten: true,
    };
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    process.stdout.write(preview);
  });

author
  .command('write <planOrStdin>')
  .description('Generate and write a sealed registered-block source package; build and runtime proof remain separate.')
  .requiredOption('--confirm <hash>', 'exact destination-bound SHA-256 from author preview')
  .requiredOption('--output-dir <dir>', 'exact destination directory')
  .option('--json', 'emit a machine-readable write result')
  .action(async (planOrStdin: string, options: AuthorWriteCliOptions) => {
    const plan = validateAuthoringPlan(await readAuthoringPlan(planOrStdin));
    const planHash = hashAuthoringPlan(plan);
    if (!options.outputDir) {
      throw new Error('--output-dir is required');
    }
    const outputPlan = planRegisteredBlockOutput(plan);
    const destination = authoringDestination(options.outputDir, plan.target.directory);
    const inspection = await inspectAuthoringDestination(destination, outputPlan);
    const confirmation = hashAuthoringConfirmation(plan, inspection);
    // Inspection is read-only. The write boundary receives the same snapshot and checks it again
    // before creating a directory or establishing any new filesystem baseline.
    if (options.confirm !== confirmation) {
      throw new Error('authoring confirmation does not match the reviewed plan and destination; no files written');
    }
    const generated = materializeAuthoringPlan(plan);
    if (generated.sourcePlanHash !== planHash) {
      throw new Error('generated registered-block package does not match the confirmed plan; no files written');
    }
    const result = await writeGeneratedRegisteredBlock(destination, generated, inspection);
    const delivery = authoringDelivery(result.directory);
    const output = {
      ok: true,
      command: 'author write',
      hash: confirmation,
      planHash,
      destination: { directory: result.directory, fingerprint: result.fingerprint },
      written: result.written,
      noFilesWritten: result.written.length === 0,
      delivery,
    };
    if (options.json) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }
    console.log(`Plan SHA-256: ${planHash}`);
    console.log(`Confirmation SHA-256: ${confirmation}`);
    console.log(`Destination: ${result.directory}`);
    console.log(`Destination fingerprint: ${result.fingerprint}`);
    if (result.written.length === 0) {
      console.log('No files written.');
      return;
    }
    for (const file of result.written) {
      console.log(`Wrote: ${file}`);
    }
    console.log('Source delivery: complete. Build and WordPress runtime proof have not run.');
    console.log(`Next (existing plugin): ${delivery.next.existingPlugin}`);
    console.log(`Next (standalone plugin): ${delivery.next.standalonePlugin}`);
  });

async function main(): Promise<void> {
  try {
    routeDirectAuthorInvocation(process.argv);
    rejectAssembleStylingOptions(process.argv);
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode === 0 ? 0 : 2;
      return;
    }

    if (error instanceof HeadlessBootError || (error instanceof Error && error.name === 'HeadlessBootError')) {
      console.error(error.message);
      process.exitCode = 3;
      return;
    }

    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

function emitSiteCompileFailure(diagnostics: unknown[], json: boolean): void {
  const report = { ok: false, command: 'site compile', diagnostics, filesWritten: false };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.error('Site compilation failed; no bundle was published.');
    for (const diagnostic of diagnostics) console.error(`- ${formatSiteDiagnostic(diagnostic)}`);
  }
}

function formatSiteDiagnostic(diagnostic: unknown): string {
  if (!diagnostic || typeof diagnostic !== 'object') return String(diagnostic);
  const value = diagnostic as {
    path?: unknown;
    code?: unknown;
    message?: unknown;
    reason?: unknown;
    source?: { path?: unknown; selector?: unknown; htmlLine?: unknown; htmlColumn?: unknown; offset?: unknown };
    details?: unknown;
  };
  const location = value.source && typeof value.source === 'object'
    ? [value.source.path, value.source.selector,
      typeof value.source.htmlLine === 'number' ? `line ${value.source.htmlLine}` : undefined,
      typeof value.source.htmlColumn === 'number' ? `column ${value.source.htmlColumn}` : undefined,
      typeof value.source.offset === 'number' ? `offset ${value.source.offset}` : undefined]
      .filter((part): part is string => typeof part === 'string').join(' ')
    : undefined;
  const description = typeof value.reason === 'string' ? value.reason
    : typeof value.message === 'string' ? value.message : undefined;
  const details = value.details === undefined ? undefined : `details=${safeJson(value.details)}`;
  return [typeof value.path === 'string' ? value.path : location, typeof value.code === 'string' ? value.code : undefined,
    description, details].filter((part): part is string => typeof part === 'string' && part.length > 0).join(': ');
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value); }
  catch { return '[unserializable details]'; }
}

async function readRegularJsonText(file: string): Promise<string> {
  try {
    return (await readStableRegularFile(file, 'input must be a stable regular file')).content.toString('utf8');
  } catch (error) {
    throw new Error(`Could not read site intent ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readAttachmentBindings(file: string): Promise<Readonly<Record<string, SiteAttachmentBinding>>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readRegularJsonText(file));
  } catch (error) {
    throw new Error(`Could not read attachment bindings ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Attachment bindings ${file} must contain an object keyed by asset ID`);
  }
  for (const [assetId, binding] of Object.entries(parsed)) {
    if (!assetId || !binding || typeof binding !== 'object' || Array.isArray(binding)
      || !Number.isSafeInteger((binding as SiteAttachmentBinding).id)
      || (binding as SiteAttachmentBinding).id < 1
      || typeof (binding as SiteAttachmentBinding).url !== 'string'
      || !(binding as SiteAttachmentBinding).url.trim()) {
      throw new Error(`Attachment binding ${JSON.stringify(assetId)} must have a positive integer id and non-empty URL`);
    }
  }
  return parsed as Record<string, SiteAttachmentBinding>;
}

function routeDirectAuthorInvocation(argv: string[]): void {
  if (argv[2] === 'author' && argv[3] && !['preview', 'write'].includes(argv[3])) {
    argv[2] = 'generate-author';
  }
}

function addSharedOptions(command: Command, options: { output?: boolean } = {}): Command {
  const withCommon = command
    .option('--wordpress <version>', 'WordPress target (7.1 or 7.2)')
    .option('--config <path>', 'path to block-runner config')
    .option('--json', 'emit JSON report')
    .option('--strict', 'fail on strict warnings')
    .option('--explain', 'include converter rule attribution and near-misses');

  return options.output === false
    ? withCommon
    : withCommon.option('--out <path>', 'write converted/fixed markup to a file');
}

function addWpCredentialOptions(command: Command): Command {
  return command
    .option('--wp-url <url>', 'WordPress URL for wpcli/rest resolution')
    .option('--wp-user <user>', 'WordPress username for REST resolution')
    .option('--wp-app-password-env <name>', 'environment variable containing a WordPress application password');
}

function addTokenOptions(command: Command, options: { styling?: boolean } = {}): Command {
  const withTokens = command
    .option('--token-resolver <kind>', 'token resolver: noop, file, wpcli, rest, context')
    .option('--theme-json <path>', 'path to a theme.json for the file token resolver')
    .option('--context <path>', 'path to a wesper site.context.json manifest (token source)')
    .option('--token-match <mode>', 'token match mode: exact, nearest');

  return options.styling === false
    ? withTokens
    : withTokens
        .option('--styling <rung>', 'styling ceiling: strict, relaxed (default), open')
        .option('--css-out <path>', 'write sidecar CSS emitted by --styling open to a file');
}

function parseSitePullSelection(value: string): SitePullSelection {
  const first = value.indexOf(':');
  const last = value.lastIndexOf(':');
  const kind = value.slice(0, first);
  const entityId = value.slice(first + 1, last);
  const rawId = value.slice(last + 1);
  if (first < 0 || last <= first || !['template', 'part'].includes(kind)
    || !/^[-a-z0-9]+\/\/[A-Za-z0-9._/-]+$/.test(entityId)
    || !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) {
    throw new Error('pull selection must be template:theme//logical-id:positive-wp-id or part:theme//logical-id:positive-wp-id');
  }
  return { kind: kind as SitePullSelection['kind'], entityId, wpId: Number(rawId) };
}

function normalizeOptions(options: CliOptions): CommonOptions {
  const { config, json, out, wpAppPasswordEnv, name, title, category, outDir, ...rest } = options;
  const wpAppPassword = wpAppPasswordEnv ? process.env[wpAppPasswordEnv] : rest.wpAppPassword;
  return {
    ...rest,
    configPath: config,
    wpAppPassword,
  };
}

async function readInputs(
  target: string,
  options: { allowInline?: boolean; allowRawInline?: boolean; allowTheme?: boolean } = {},
): Promise<CliInput[]> {
  if (target === '-') {
    return [{ path: '<stdin>', content: await readStdin() }];
  }

  // Never let a matching file or glob replace recognizable author-supplied content.
  if ((options.allowInline && looksLikeInlineHtml(target))
    || (options.allowRawInline && looksLikeInlineIntent(target))) {
    return [{ path: '<inline>', content: target }];
  }

  if (existsSync(target)) {
    const stats = await stat(target);
    if (stats.isDirectory() && options.allowTheme) {
      if (!await isThemeDirectory(target)) {
        throw new Error(`Directory is not a block theme: ${target}`);
      }
      const files = await discoverThemeMarkupFiles(target);
      return files.map((theme) => ({ path: theme.path, content: theme.markup, theme }));
    }
    if (!stats.isFile() && !stats.isDirectory()) throw new Error(`Input is not a regular file: ${target}`);
    return [{ path: target, content: await readFile(target, 'utf8') }];
  }

  const files = await fg(target, {
    onlyFiles: true,
    dot: true,
  });

  if (files.length === 0) {
    if (options.allowRawInline) {
      return [{ path: '<inline>', content: target }];
    }
    throw new Error(`No files matched: ${target}`);
  }

  return Promise.all(files.map(async (file) => ({ path: file, content: await readFile(file, 'utf8') })));
}

/** Read an authoring plan from exactly one safe relative regular file or stdin. */
async function readAuthoringPlan(target: string): Promise<string> {
  if (target === '-') {
    return readStdin();
  }
  if (!isSafePlanPath(target)) {
    throw new Error(`authoring plan path must be a safe relative path: ${JSON.stringify(target)}`);
  }
  let current = path.resolve(process.cwd());
  const segments = target.split('/');
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stats = await lstat(current);
    if (stats.isSymbolicLink()) {
      throw new Error(`authoring plan path must not contain a symbolic link: ${target}`);
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new Error(`authoring plan path has a non-directory parent: ${target}`);
    }
    if (index === segments.length - 1 && !stats.isFile()) {
      throw new Error(`authoring plan path is not a regular file: ${target}`);
    }
  }
  return readFile(current, 'utf8');
}

function isSafePlanPath(value: string): boolean {
  if (
    !value ||
    value.includes('\0') ||
    value.includes('\\') ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function authoringDestination(outputDirectory: string | undefined, packageDirectory: string | undefined): string {
  // `--output-dir` names the exact package destination, so the directory printed by preview can
  // be passed unchanged to write. A plan directory is only the preview default when no explicit
  // destination was selected.
  if (outputDirectory !== undefined) {
    return path.resolve(outputDirectory);
  }
  return packageDirectory && packageDirectory !== '.'
    ? path.resolve(process.cwd(), ...packageDirectory.split('/'))
    : path.resolve(process.cwd());
}

function previewTouchedFiles(
  inspection: Awaited<ReturnType<typeof inspectAuthoringDestination>>,
  files: ReadonlyArray<{ path: string; operation: 'create' | 'replace' }>,
): Array<{ path: string; operation: 'create' | 'replace'; exists: boolean }> {
  return files.map((file) => {
    const target = path.resolve(inspection.directory, ...file.path.split('/'));
    return {
      path: target,
      operation: file.operation,
      exists: inspection.entries.some((entry) => entry.path === target && entry.kind === 'file'),
    };
  });
}

function authoringDelivery(directory: string): {
  status: 'source-delivered';
  buildRuntimeProof: 'not-run';
  next: { existingPlugin: string; standalonePlugin: string };
} {
  const runtime = pinnedBlockRunnerRuntime();
  return {
    status: 'source-delivered',
    buildRuntimeProof: 'not-run',
    next: {
      existingPlugin: `${runtime} plugin preview ${shellDisplay(directory)} --host <existing-plugin-root>`,
      standalonePlugin: `${runtime} plugin preview ${shellDisplay(directory)} --standalone <retained-plugin-directory>`,
    },
  };
}

function pluginDelivery(mode: 'existing' | 'standalone', directory: string): {
  status: 'source-delivered';
  buildRuntimeProof: 'not-run';
  nextCommand: string;
} {
  return {
    status: 'source-delivered',
    buildRuntimeProof: 'not-run',
    nextCommand: mode === 'standalone'
      ? `cd ${shellDisplay(directory)} && npm ci && npm run zip && npm run test:zip`
      : `cd ${shellDisplay(directory)} && npm run build`,
  };
}

function shellDisplay(value: string): string {
  // These strings are explicitly offered as the next command to run. JSON quoting is not shell
  // quoting: a double-quoted `$()` or backtick still executes. Single-quote every argument and
  // reopen around literal single quotes, which is safe in POSIX-compatible shells.
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function pinnedBlockRunnerRuntime(): string {
  return `npx -y block-runner@${packageVersion}`;
}

async function validateThemeInputs(
  inputs: CliInput[],
  options: CommonOptions,
  themeRoot?: string,
): Promise<BlockRunnerReport> {
  const { strict = false, wordpress } = await loadConfig(options);
  const results: Array<{ report: BlockRunnerReport; file: string }> = [];
  let themeJson: unknown;
  for (const input of inputs) {
    const theme = input.theme;
    if (!theme) continue;
    const report = theme.skipReason
      ? skippedThemeFileReport('validate', theme)
      : await validate(theme.markup, { ...options, sourcePath: input.path });
    shiftThemeSourceLocations(report, theme.header?.raw);
    results.push({ report, file: theme.file });
  }
  if (themeRoot) {
    const themeJsonPath = path.join(themeRoot, 'theme.json');
    if (existsSync(themeJsonPath)) {
      const checked = validateThemeJson(await readFile(themeJsonPath, 'utf8'), themeJsonPath, 'validate', wordpress);
      themeJson = checked.parsed;
      results.push({ report: checked.report, file: 'theme.json' });
    }
    await appendThemeReferenceIssues(results, inputs, themeRoot, themeJson, strict);
  }
  return themeAggregate('validate', results);
}

async function fixThemeInputs(
  inputs: CliInput[],
  options: CommonOptions,
  write: boolean,
  themeRoot?: string,
): Promise<BlockRunnerReport> {
  const { strict = false, wordpress } = await loadConfig(options);
  const results: Array<{ report: BlockRunnerReport; file: string; changed?: boolean }> = [];
  const themeJsonPath = themeRoot ? path.join(themeRoot, 'theme.json') : undefined;
  const checkedThemeJson = themeJsonPath && existsSync(themeJsonPath)
    ? validateThemeJson(await readFile(themeJsonPath, 'utf8'), themeJsonPath, 'fix', wordpress)
    : undefined;
  const referenceItems = themeRoot
    ? await findThemeReferenceIssues(themeRoot, inputs.flatMap((input) => input.theme ? [input.theme] : []), checkedThemeJson?.parsed)
    : [];
  for (const input of inputs) {
    const theme = input.theme;
    if (!theme) continue;
    if (theme.skipReason) {
      results.push({ report: skippedThemeFileReport('fix', theme), file: theme.file, changed: false });
      continue;
    }

    const report = await canonicalize(theme.markup, { ...options, sourcePath: theme.path });
    shiftThemeSourceLocations(report, theme.header?.raw);
    appendThemeReferenceItems(
      report,
      referenceItems.filter((item) => item.source?.path && path.resolve(item.source.path) === path.resolve(theme.path)),
      strict,
    );
    let changed = false;
    if (write && report.ok) {
      const output = `${theme.header?.raw ?? ''}${report.output ?? theme.markup}`;
      if (output !== theme.content) {
        try {
          await writeThemeFileAtomically(theme.path, theme.content, output);
          changed = true;
        } catch (error) {
          report.ok = false;
          report.summary.warnings += 1;
          report.items.push({
            status: 'warning',
            reason: `File was not written: ${error instanceof Error ? error.message : String(error)}`,
            source: { path: theme.path },
            code: 'theme-write-refused',
          });
        }
      }
    }
    results.push({ report, file: theme.file, changed });
  }
  if (themeRoot && checkedThemeJson && themeJsonPath) {
    appendThemeReferenceItems(
      checkedThemeJson.report,
      referenceItems.filter((item) => item.source?.path && path.resolve(item.source.path) === path.resolve(themeJsonPath)),
      strict,
    );
    results.push({ report: checkedThemeJson.report, file: 'theme.json', changed: false });
  }
  return themeAggregate('fix', results);
}

async function appendThemeReferenceIssues(
  results: Array<{ report: BlockRunnerReport; file: string; changed?: boolean }>,
  inputs: CliInput[],
  themeRoot: string,
  themeJson: unknown,
  strict: boolean,
): Promise<void> {
  const files = inputs.flatMap((input) => input.theme ? [input.theme] : []);
  const items = await findThemeReferenceIssues(themeRoot, files, themeJson);
  const reportsByPath = new Map(results.map((result) => [path.resolve(themeRoot, result.file), result.report]));
  for (const item of items) {
    const target = item.source?.path ? reportsByPath.get(path.resolve(item.source.path)) : undefined;
    if (!target) continue;
    appendThemeReferenceItems(target, [item], strict);
  }
}

function appendThemeReferenceItems(
  target: BlockRunnerReport,
  items: BlockRunnerReport['items'],
  strict: boolean,
): void {
  for (const item of items) {
    target.items.push(item);
    if (item.status === 'warning' && item.severity !== 'info') {
      target.summary.warnings += 1;
      if (strict) target.ok = false;
    }
  }
}

function skippedThemeFileReport(command: 'validate' | 'fix', theme: ThemeMarkupFile): BlockRunnerReport {
  const unsafe = theme.skipReason === 'theme-unsafe-target';
  return {
    ok: true,
    command,
    summary: { blocks: 0, valid: 0, invalid: 0, warnings: 1 },
    items: [{
      status: 'warning',
      reason: unsafe
        ? 'Theme file is a symbolic link or non-regular target; it was not read or rewritten.'
        : 'Pattern contains PHP beyond its leading metadata header; block validation was skipped and PHP was not executed or rewritten.',
      source: { path: theme.path },
      code: unsafe ? 'theme-unsafe-target' : 'pattern-php-body',
    }],
    ...(command === 'fix' ? { output: theme.content } : {}),
  };
}

function shiftThemeSourceLocations(report: BlockRunnerReport, prefix = ''): void {
  if (!prefix) return;
  const lineBreaks = prefix.match(/\r\n|\r|\n/g)?.length ?? 0;
  const lastLine = prefix.split(/\r\n|\r|\n/).at(-1)?.length ?? 0;
  for (const item of report.items) {
    if (!item.source) continue;
    if (item.source.offset !== undefined) item.source.offset += prefix.length;
    if (item.source.htmlLine !== undefined) {
      if (item.source.htmlLine === 1 && item.source.htmlColumn !== undefined) item.source.htmlColumn += lastLine;
      item.source.htmlLine += lineBreaks;
    }
  }
}

function themeAggregate(
  command: 'validate' | 'fix',
  results: Array<{ report: BlockRunnerReport; file: string; changed?: boolean }>,
): BlockRunnerReport {
  const report = aggregateReports(command, results.map((result) => result.report));
  report.files = results.map(({ report: fileReport, file, changed }) => ({
    file,
    blocks: fileReport.summary.blocks,
    invalid: fileReport.summary.invalid,
    warnings: fileReport.summary.warnings,
    ...(command === 'fix' ? { changed: changed ?? false } : {}),
  }));
  return report;
}

async function writeThemeFileAtomically(target: string, expected: string, content: string): Promise<void> {
  const originalStats = await lstat(target);
  if (originalStats.isSymbolicLink() || !originalStats.isFile()) {
    throw new Error('target is not a regular file');
  }
  if (await readFile(target, 'utf8') !== expected) {
    throw new Error('target changed after discovery');
  }

  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', originalStats.mode & 0o7777);
    await handle.writeFile(content, 'utf8');
    await handle.chmod(originalStats.mode & 0o7777);
    await handle.close();
    handle = undefined;

    const currentStats = await lstat(target);
    if (currentStats.isSymbolicLink() || !currentStats.isFile()) {
      throw new Error('target is not a regular file');
    }
    if (await readFile(target, 'utf8') !== expected) {
      throw new Error('target changed before atomic replacement');
    }
    await rename(temporary, target);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function parsePreviewWidth(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(value) || Number(value) < 1) {
    throw new Error('--width must be a positive integer');
  }
  return Number(value);
}

function rejectAssembleStylingOptions(argv: string[]): void {
  const commandIndex = argv.indexOf('assemble');
  if (commandIndex === -1) {
    return;
  }
  const assembleArgs = argv.slice(commandIndex + 1);
  if (assembleArgs.some((arg) => arg === '--styling' || arg.startsWith('--styling='))) {
    program.error(
      'error: --styling does not apply to intent trees because they carry no source CSS; use block-runner convert for authored HTML styling',
    );
  }
  if (assembleArgs.some((arg) => arg === '--css-out' || arg.startsWith('--css-out='))) {
    program.error(
      'error: --css-out does not apply to intent trees because they carry no source CSS; use block-runner convert for authored HTML styling',
    );
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function readProofArtifact(file: string): Promise<ProofArtifactContract> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read proof artifact contract ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const candidate = parsed as { sha256?: unknown; capabilities?: { patternOverrides?: unknown } } | undefined;
  if (!candidate || typeof candidate.sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(candidate.sha256)
    || typeof candidate.capabilities?.patternOverrides !== 'boolean') {
    throw new Error(`Proof artifact contract ${file} requires sha256 and capabilities.patternOverrides.`);
  }
  return candidate as ProofArtifactContract;
}

async function readJsonFixture(file: string): Promise<ProofFixture> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read proof fixture ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { blockName?: unknown }).blockName !== 'string') {
    throw new Error(`Proof fixture ${file} must be an object with a string blockName`);
  }
  return parsed as ProofFixture;
}

function aggregateReports(command: BlockRunnerReport['command'], reports: BlockRunnerReport[]): BlockRunnerReport {
  return {
    ok: reports.every((report) => report.ok),
    command,
    summary: {
      blocks: reports.reduce((sum, report) => sum + report.summary.blocks, 0),
      valid: reports.reduce((sum, report) => sum + report.summary.valid, 0),
      invalid: reports.reduce((sum, report) => sum + report.summary.invalid, 0),
      warnings: reports.reduce((sum, report) => sum + report.summary.warnings, 0),
    },
    items: reports.flatMap((report) => report.items),
  };
}

async function emit(
  report: BlockRunnerReport,
  options: CliOptions,
  inputs: Array<{ path?: string; content: string }> = [],
): Promise<void> {
  if (report.output && options.out) {
    ensureSafeOutputTarget(report, options, inputs);
    await writeFile(options.out, report.output);
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (report.output && !options.out) {
    process.stdout.write(report.output);
    if (!report.output.endsWith('\n')) {
      process.stdout.write('\n');
    }
    if (report.items.length > 0) {
      process.stderr.write(`${formatTextReport(report)}\n`);
    }
    emitHint(report);
    return;
  }

  console.log(formatTextReport(report));
  emitHint(report);
}

function emitHint(report: BlockRunnerReport): void {
  if (report.hint) {
    console.error(`hint: ${report.hint}`);
  }
}

function ensureSingleOutputTarget(inputs: Array<{ path?: string; content: string }>, options: CliOptions): void {
  if (inputs.length > 1 && options.out) {
    throw new Error('--out can only be used with a single input file or stdin');
  }
}

function ensureSafeOutputTarget(
  report: BlockRunnerReport,
  options: CliOptions,
  inputs: Array<{ path?: string; content: string }>,
): void {
  if (!options.out) {
    return;
  }

  if (!report.ok) {
    throw new Error('--out is only written when the command succeeds');
  }

  const inputPath = inputs.length === 1 ? inputs[0]?.path : undefined;
  if (inputPath && inputPath !== '<stdin>' && inputPath !== '<inline>' && path.resolve(inputPath) === path.resolve(options.out)) {
    throw new Error('--out must not overwrite the input file');
  }
}

function looksLikeInlineIntent(value: string): boolean {
  // Intent accepts fenced or marked JSON and prose around an object or array.
  // Keep filename patterns such as [ab].json and {header,footer}.json working.
  if (value.includes('===INTENT_START===') || value.includes('```')
    || /\{\s*["}]|\[\s*["{]/.test(value)) return true;

  // Even an invalid tree like [1] must reach intent validation. A character
  // class such as [a-z] is still a glob.
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return false;
  try {
    return Array.isArray(JSON.parse(trimmed));
  } catch {
    return false;
  }
}

function looksLikeInlineHtml(value: string): boolean {
  return /<([a-z][\w:-]*)(\s|>|\/>)/i.test(value) || /<!--\s+wp:/.test(value);
}

async function pluginPlanForCli(
  blockDirectory: string,
  options: Pick<PluginPreviewCliOptions, 'host' | 'standalone'>,
) {
  if (Boolean(options.host) === Boolean(options.standalone)) {
    throw new Error('Pass exactly one of --host <plugin-root> or --standalone <output-dir>.');
  }
  const generated = await readGeneratedBlockPackage(blockDirectory);
  if (options.standalone) {
    return planStandalonePluginOutput(options.standalone, generated);
  }
  try {
    return await planExistingPluginOutput(options.host!, generated);
  } catch (error) {
    if (error instanceof UnsupportedPluginLayoutError) {
      throw new Error(`${error.message} Standalone command: ${pinnedBlockRunnerRuntime()} plugin preview ${shellDisplay(blockDirectory)} --standalone <output-dir>.`);
    }
    throw error;
  }
}

function emitPluginPlan(
  plan: Awaited<ReturnType<typeof pluginPlanForCli>>,
  json = false,
): void {
  if (json) {
    console.log(JSON.stringify({ ok: true, ...plan, noFilesWritten: true }, null, 2));
    return;
  }
  console.log(`plugin preview: ${plan.mode}`);
  console.log(`target directory: ${plan.targetDirectory}`);
  console.log(`confirmation: ${plan.fingerprint}`);
  for (const note of plan.notes) console.log(`- ${note}`);
  console.log('touched files:');
  for (const file of plan.touchedFiles) {
    console.log(`- ${file.operation}${file.requiresSeparateAuthorization ? ' (separate authorization required)' : ''}: ${file.path}`);
  }
  console.log('No files written.');
}

async function readGeneratedBlockPackage(directory: string): Promise<GeneratedBlockPackage> {
  const root = path.resolve(directory);
  const metadataFile = path.join(root, 'block.json');
  if (!existsSync(metadataFile)) {
    throw new Error(`Generated block directory must contain block.json: ${root}`);
  }
  const files: Record<string, Buffer> = {};
  async function walk(current: string, prefix = ''): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new Error(`Generated block directory must not contain symbolic links: ${path.join(current, entry.name)}`);
      }
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) files[relative] = await readFile(absolute);
    }
  }
  await walk(root);
  let metadata: { name?: unknown };
  try {
    metadata = JSON.parse(files['block.json']!.toString('utf8')) as { name?: unknown };
  } catch {
    throw new Error(`Generated block metadata is not valid JSON: ${metadataFile}`);
  }
  if (typeof metadata.name !== 'string') {
    throw new Error(`Generated block metadata has no name: ${metadataFile}`);
  }
  return { name: metadata.name, files };
}

await main();
