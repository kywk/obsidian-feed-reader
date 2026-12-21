import { describe, expect, it } from 'vitest';
import { findRelatedNotes, replaceRelatedNotes } from '../../src/enrichment/related';

describe('related notes', () => {
  const candidates = [
    { path: 'Notes/Obsidian Sync.md', title: 'Obsidian Sync', tags: ['obsidian', 'sync'] },
    { path: 'Notes/RSS Architecture.md', title: 'RSS Architecture', tags: ['rss', 'obsidian'] },
    { path: 'Notes/Cooking.md', title: 'Pasta Recipe', tags: ['food'] },
    { path: 'Notes/Current.md', title: 'Current Article', tags: ['obsidian', 'rss', 'sync'] },
  ];

  it('ranks notes by shared tags and title overlap while excluding the current note', () => {
    const related = findRelatedNotes(candidates, {
      title: 'Building an Obsidian RSS Reader',
      tags: ['obsidian', 'rss'],
      excludePath: 'Notes/Current.md',
    });
    expect(related.map(n => n.path)).toEqual(['Notes/RSS Architecture.md', 'Notes/Obsidian Sync.md']);
    expect(related[0]!.matchedTags).toEqual(['rss', 'obsidian']);
  });

  it('inserts managed related-notes section after summary end and replaces it cleanly on rerun', () => {
    const base = '---\ntitle: Test\n---\n<!-- feed-reader:summary:start -->\n## AI 摘要\n\nSummary.\n<!-- feed-reader:summary:end -->\n\nBody.';
    const first = replaceRelatedNotes(base, [{ path: 'Notes/A.md', title: 'Note A', score: 3, matchedTags: ['rss'] }]);
    expect(first).toContain('<!-- feed-reader:related:start -->');
    expect(first).toContain('[[Notes/A|Note A]] (#rss)');
    expect(first).toContain('Body.');

    const second = replaceRelatedNotes(first, [{ path: 'Notes/B.md', title: 'Note B', score: 6, matchedTags: ['ai'] }]);
    expect(second).not.toContain('Note A');
    expect(second).toContain('[[Notes/B|Note B]] (#ai)');
    expect(second).toContain('Body.');
  });
});
