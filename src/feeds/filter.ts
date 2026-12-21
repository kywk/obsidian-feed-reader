export type FilterRuleAction = 'hide' | 'include';
export type FilterRuleTarget = 'title' | 'url' | 'any';

export interface ArticleFilterRule {
  action: FilterRuleAction;
  target: FilterRuleTarget;
  pattern: string;
}

/**
 * Parse line-based article filter rules.
 * Supported syntax (case-insensitive substring match):
 * - `- /shorts/` or `hide url: /shorts/`
 * - `- sponsored` or `hide: sponsored`
 * - `+ rust` or `include title: rust`
 * Blank lines and `#` comments are ignored.
 */
export function parseFilterRules(text: string): ArticleFilterRule[] {
  if (!text || !text.trim()) return [];
  const rules: ArticleFilterRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let action: FilterRuleAction = 'hide';
    let rest = line;
    const prefix = /^(hide|exclude|-|include|\+)(?:\s+(title|url|any))?\s*:?\s+(.+)$/i.exec(line);
    if (prefix) {
      const verb = prefix[1]!.toLowerCase();
      action = verb === 'include' || verb === '+' ? 'include' : 'hide';
      const targetToken = prefix[2]?.toLowerCase();
      const target: FilterRuleTarget = targetToken === 'title' || targetToken === 'url' ? targetToken : 'any';
      const pattern = prefix[3]!.trim();
      if (pattern) rules.push({ action, target, pattern });
      continue;
    }

    // Fallback: treat plain lines as hide-any rules.
    const colon = /^(title|url|any)\s*:\s*(.+)$/i.exec(rest);
    if (colon) {
      const target = colon[1]!.toLowerCase() as FilterRuleTarget;
      const pattern = colon[2]!.trim();
      if (pattern) rules.push({ action, target, pattern });
    } else {
      rules.push({ action, target: 'any', pattern: rest });
    }
  }
  return rules;
}

function matchesRule(article: { title?: string; url?: string }, rule: ArticleFilterRule): boolean {
  const needle = rule.pattern.toLocaleLowerCase();
  if (rule.target === 'title') return (article.title ?? '').toLocaleLowerCase().includes(needle);
  if (rule.target === 'url') return (article.url ?? '').toLocaleLowerCase().includes(needle);
  return (
    (article.title ?? '').toLocaleLowerCase().includes(needle) ||
    (article.url ?? '').toLocaleLowerCase().includes(needle)
  );
}

export function matchesFilterRules(
  article: { title?: string; url?: string },
  rules: readonly ArticleFilterRule[],
): boolean {
  if (!rules.length) return true;
  for (const rule of rules) {
    if (rule.action === 'hide' && matchesRule(article, rule)) return false;
  }
  const includes = rules.filter(rule => rule.action === 'include');
  if (includes.length > 0 && !includes.some(rule => matchesRule(article, rule))) return false;
  return true;
}
