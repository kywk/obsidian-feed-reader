import { describe, expect, it } from 'vitest';
import { matchesFilterRules, parseFilterRules } from '../../src/feeds/filter';

describe('article filter rules', () => {
  it('parses comments, hide/exclude, include, and target prefixes', () => {
    const rules = parseFilterRules([
      '# comment line',
      '',
      '- /shorts/',
      'hide url: /ads/',
      'exclude title: sponsored',
      '+ rust',
      'include title: typescript',
    ].join('\n'));

    expect(rules).toEqual([
      { action: 'hide', target: 'any', pattern: '/shorts/' },
      { action: 'hide', target: 'url', pattern: '/ads/' },
      { action: 'hide', target: 'title', pattern: 'sponsored' },
      { action: 'include', target: 'any', pattern: 'rust' },
      { action: 'include', target: 'title', pattern: 'typescript' },
    ]);
  });

  it('applies hide rules before include rules case-insensitively', () => {
    const rules = parseFilterRules('- /shorts/\n+ Rust\ninclude title: Obsidian');
    expect(matchesFilterRules({ title: 'New Rust 2.0 release', url: 'https://example.com/rust' }, rules)).toBe(true);
    expect(matchesFilterRules({ title: 'Rust tip', url: 'https://youtube.com/shorts/123' }, rules)).toBe(false);
    expect(matchesFilterRules({ title: 'Obsidian Plugins', url: 'https://example.com/p' }, rules)).toBe(true);
    expect(matchesFilterRules({ title: 'Random news', url: 'https://example.com/news' }, rules)).toBe(false);
  });

  it('allows everything when no rules are configured', () => {
    expect(matchesFilterRules({ title: 'Anything', url: 'https://example.com' }, [])).toBe(true);
  });
});
