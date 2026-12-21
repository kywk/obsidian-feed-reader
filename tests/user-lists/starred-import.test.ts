import { describe, expect, it } from 'vitest';
import { parseStarredExport } from '../../src/user-lists/starred-import';

describe('parseStarredExport', () => {
  it('parses Google Reader API JSON items from Inoreader/FreshRSS into Read Later v2 inputs', () => {
    const raw = JSON.stringify({
      id: 'user/123/state/com.google/starred',
      items: [
        {
          id: 'tag:google.com,2005:reader/item/abc',
          title: 'Deep Dive into IndexedDB',
          published: 1700000000,
          author: 'Jane Doe',
          canonical: [{ href: 'https://example.com/indexeddb' }],
          content: { content: '<p>Full article content</p>' },
          origin: { title: 'Web Engineering Blog' },
          categories: [
            'user/123/state/com.google/starred',
            'user/123/label/Database',
            'user/123/label/web',
            'user/123/label/database',
          ],
        },
        {
          id: 'tag:google.com,2005:reader/item/def',
          title: 'Fallback alternate link',
          alternate: [{ href: 'https://example.com/alt' }],
          summary: { content: '<p>Snippet only</p>' },
          published: 1700000000000,
        },
      ],
    });

    const items = parseStarredExport(raw);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'article',
      title: 'Deep Dive into IndexedDB',
      url: 'https://example.com/indexeddb',
      author: 'Jane Doe',
      contentHtml: '<p>Full article content</p>',
      tags: ['Database', 'web'],
      source: {
        type: 'starred',
        name: 'Web Engineering Blog',
        externalId: 'tag:google.com,2005:reader/item/abc',
      },
      publishedAt: new Date(1700000000 * 1000).toISOString(),
      status: 'unread',
    });
    expect(items[1]).toMatchObject({
      url: 'https://example.com/alt',
      contentHtml: '<p>Snippet only</p>',
      source: { type: 'starred', name: 'Starred Import' },
      publishedAt: new Date(1700000000000).toISOString(),
    });
  });

  it('rejects invalid JSON or missing items array', () => {
    expect(() => parseStarredExport('not json')).toThrow('JSON');
    expect(() => parseStarredExport('[]')).toThrow('物件');
    expect(() => parseStarredExport('{}')).toThrow('items');
  });

  it('skips entries without title/url and ignores non-http links', () => {
    const raw = JSON.stringify({
      items: [
        { id: 'empty' },
        { id: 'bad-url', alternate: [{ href: 'javascript:alert(1)' }] },
        { id: 'ok', title: 'Valid' },
      ],
    });
    const items = parseStarredExport(raw);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('Valid');
  });
});
