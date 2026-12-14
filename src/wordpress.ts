/** Schema families are explicit. Only stable core versions may match a site. */
export type WordPressTarget = '7.1' | '7.2';

export function wordpressTarget(value: unknown = '7.1'): WordPressTarget {
  if (value !== '7.1' && value !== '7.2') throw new Error('WordPress target must be 7.1 or 7.2');
  return value;
}

export function matchesWordPress(version: string, target?: WordPressTarget): boolean {
  const match = /^(7\.[12])(?:\.\d+)?$/.exec(version);
  return !!match && (target === undefined || match[1] === target);
}
