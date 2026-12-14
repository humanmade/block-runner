import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BlockRunnerConfig, CommonOptions, TokenResolver } from '../types.js';
import { emptyTokens, parseThemeJsonSettings } from './resolver.js';

// A collector can refresh the same path during a long-running import. Only
// reuse a parsed snapshot when its bytes still match, including provenance.
let cached: { content: string; tokens: ReturnType<typeof emptyTokens> } | undefined;
const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);

type PresetKind = 'color' | 'font-family' | 'font-size' | 'spacing';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePresetRegistry(presets: unknown) {
  if (!Array.isArray(presets)) {
    return emptyTokens();
  }

  const tokens = emptyTokens();
  const maps: Record<PresetKind, Record<string, string>> = {
    color: tokens.colors,
    'font-family': tokens.fonts,
    'font-size': tokens.fontSizes,
    spacing: tokens.spacing,
  };

  for (const preset of presets) {
    if (!isRecord(preset)) {
      return emptyTokens();
    }

    const { kind, slug, value } = preset;
    if (
      (kind !== 'color' && kind !== 'font-family' && kind !== 'font-size' && kind !== 'spacing') ||
      typeof slug !== 'string' ||
      slug.trim().length === 0 ||
      unsafeKeys.has(slug) ||
      typeof value !== 'string' ||
      value.trim().length === 0
    ) {
      return emptyTokens();
    }

    maps[kind][slug] = value;
  }

  return tokens;
}

export function createContextTokenResolver(config: BlockRunnerConfig, options: CommonOptions): TokenResolver {
  return {
    kind: 'context',
    async resolve() {
      const manifestPath = options.context ?? config.tokens?.context;
      if (!manifestPath) {
        return emptyTokens();
      }

      const resolved = path.resolve(manifestPath);
      if (!existsSync(resolved)) {
        return emptyTokens();
      }

      try {
        const content = readFileSync(resolved, 'utf8');
        if (cached?.content === content) return structuredClone(cached.tokens);
        const manifest = JSON.parse(content) as unknown;
        const theme = isRecord(manifest) && isRecord(manifest.theme) ? manifest.theme : undefined;
        const themeTokens = theme && isRecord(theme.tokens) ? theme.tokens : undefined;
        const provenance = isRecord(manifest) && isRecord(manifest.provenance) ? manifest.provenance : undefined;
        // Older REST snapshots can have a populated match list despite never
        // observing user overrides. Never promote those declarations to matches.
        if (provenance?.collector === 'rest' || (theme?.settingsOrigin && theme.settingsOrigin !== 'merged')) return emptyTokens();
        let presets = themeTokens?.presets;
        if (isRecord(manifest) && manifest.contextVersion !== undefined) {
          const { validate, nativeTokenCoverage } = await import('wesper');
          const { context } = validate(manifest);
          if (!context || context.theme?.settingsOrigin !== 'merged' || !context.theme.tokens?.presets) return emptyTokens();
          const complete = new Set([...new Set(context.theme.tokens.presets.map(preset => preset.kind))]
            .filter(kind => nativeTokenCoverage(context, kind).coverage === 'complete'));
          presets = context.theme.tokens.presets.filter(preset => complete.has(preset.kind));
        }
        const tokens = themeTokens && Object.hasOwn(themeTokens, 'presets')
          ? parsePresetRegistry(presets)
          : parseThemeJsonSettings(theme?.settings as Parameters<typeof parseThemeJsonSettings>[0]);
        cached = { content, tokens: structuredClone(tokens) };
        return tokens;
      } catch {
        return emptyTokens();
      }
    },
  };
}
