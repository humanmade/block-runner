import { JSDOM } from 'jsdom';
import type { WpBlock, WpModules } from '../types.js';

/** Resolve specific save differences, always leaving child validation to the normal walk. */
export function editorVariant(block: WpBlock, wp: WpModules): string | undefined {
  const html = block.originalContent;
  if (!html) return;
  if (block.name === 'core/cover' && !html.includes('data-object-fit=')) {
    // Gutenberg 24.6 no longer saves the implicit image fit. Require the whole
    // rest of the wrapper to pass the pinned validator, including image URL and overlay.
    const restored = html.replace(/<img class="wp-block-cover__image-background[^"]*"/, '$& data-object-fit="cover"');
    if (restored !== html && wp.validateBlock({ ...block, originalContent: restored })[0]) return 'Gutenberg 24.6 Cover';
  }
  if (block.name !== 'core/math' || block.innerBlocks.length) return;
  const { latex, mathML } = block.attributes;
  if (typeof latex === 'string' && latex && mathML === '' && block.isValid &&
      html === '<div class="wp-block-math"><math display="block"></math></div>') return 'WordPress 7.1 Math';
  if (latex !== undefined || !mathML) return;
  // Core 7.2 reads LaTeX from MathML instead of a block comment. Reject
  // ambiguous annotations and unexpected markup outside the math element.
  const annotations = JSDOM.fragment(html).querySelectorAll('math > semantics > annotation[encoding="application/x-tex"]');
  const expression = annotations[0]?.textContent;
  if (annotations.length !== 1 || !expression?.trim() || annotations[0]?.children.length) return;
  if (wp.validateBlock({ ...block, attributes: { ...block.attributes, latex: expression } })[0]) return 'WordPress 7.2 Math';
}
