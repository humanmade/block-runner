import { JSDOM } from 'jsdom';
import type { ReportItem } from '../types.js';
import { sourceForNode } from './dom.js';

/**
 * Check the sanitized document against the final save output, independently of
 * block validity. Generated labels and wrappers may add content. A later match
 * must never satisfy two occurrences of an authored string.
 */
export function preservationWarnings(dom: JSDOM, output: string, path?: string): ReportItem[] {
  const source = dom.window.document.body;
  const saved = JSDOM.fragment(output);
  const warnings: ReportItem[] = [];
  function lost(node: Node, field: string) {
    warnings.push({
      status: 'warning', code: 'content-loss', source: sourceForNode(dom, node, path),
      reason: `Authored ${field} is missing, changed or out of order in saved markup`,
    });
  }
  const normalize = (s: string) => s.replace(/\s+/gu, ' ').trim();
  const text = normalize(saved.textContent ?? '');
  let cursor = 0;
  const walker = dom.window.document.createTreeWalker(source, dom.window.NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const part = normalize(node.textContent ?? '');
    if (!part || node.parentElement?.closest('script,style')) continue;
    if (node.parentElement?.matches('audio,video') &&
      part === `Your browser does not support the ${node.parentElement.localName} element.`) continue;
    const match = text.indexOf(part, cursor);
    if (match < 0) lost(node, 'text');
    else cursor = match + part.length;
  }
  for (const [selector, field] of [
    ['a[href]', 'href'], ['img[alt]', 'alt'], ['[aria-label]', 'aria-label'],
    ['video[poster]', 'poster'],
    ['iframe[title]', 'title'], ['ol[start]', 'start'], ['ol[reversed]', 'reversed'],
  ] as const) {
    const value = (el: Element) => field === 'reversed' ? true : el.getAttribute(field);
    const values = [...saved.querySelectorAll(selector)].map(value);
    let next = 0;
    for (const el of source.querySelectorAll(selector)) {
      const match = values.indexOf(value(el), next);
      if (match < 0) lost(el, field);
      else next = match + 1;
    }
  }
  // A Group can carry a resolved name, but cannot point at a live label.
  const names = [...saved.querySelectorAll('[aria-label],[aria-labelledby]')];
  for (const el of source.querySelectorAll('[aria-labelledby]')) {
    const ids = el.getAttribute('aria-labelledby')!;
    const label = ids.trim().split(/\s+/).map(id => source.ownerDocument.getElementById(id)?.textContent?.trim()).join(' ');
    const match = names.findIndex(name => name.getAttribute('aria-labelledby') === ids ||
      (!!label && normalize(name.getAttribute('aria-label') ?? '') === normalize(label)));
    if (match < 0) lost(el, 'aria-labelledby');
    else names.splice(match, 1);
  }
  return warnings;
}
