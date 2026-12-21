import { describe, expect, it, vi } from 'vitest';
import { UserListsService } from '../../src/user-lists/service';
import type { UserListStorage } from '../../src/user-lists/storage';
import type { Article } from '../../src/domain/models';

class MemoryUserListStorage implements UserListStorage {
  files = new Map<string, string>();
  async read(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }
  async write(path: string, contents: string): Promise<void> {
    this.files.set(path, contents);
  }
}

const sampleArticle: Article = {
  id: 'article-1',
  feedId: 'feed-1',
  title: 'Test Article 1',
  url: 'https://example.com/1',
  publishedAt: '2026-09-25T00:00:00.000Z',
  firstFetchedAt: '2026-09-25T01:00:00.000Z',
  author: 'Author 1',
  snippet: 'Snippet 1',
  contentHtml: '<p>Hello World</p>',
};

const sampleArticle2: Article = {
  id: 'article-2',
  feedId: 'feed-1',
  title: 'Test Article 2',
  url: 'https://example.com/2',
  publishedAt: '2026-09-25T02:00:00.000Z',
  firstFetchedAt: '2026-09-25T02:00:00.000Z',
  contentHtml: '<p>Second article content</p>',
};

describe('UserListsService', () => {
  it('adds, checks, and removes favorites with persistence', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    expect(service.isFavorite('feed-1', 'article-1')).toBe(false);
    expect(service.getFavorites()).toHaveLength(0);

    const added = await service.toggleFavorite(sampleArticle, sampleArticle.contentHtml);
    expect(added).toBe(true);
    expect(service.isFavorite('feed-1', 'article-1')).toBe(true);
    expect(service.getFavorites()).toHaveLength(1);
    expect(service.getFavorites()[0]!.title).toBe('Test Article 1');
    expect(service.getFavorites()[0]!.contentHtml).toBe('<p>Hello World</p>');

    // Check JSON written
    const jsonText = await storage.read('state/favorites.json');
    expect(jsonText).not.toBeNull();
    const parsed = JSON.parse(jsonText!);
    expect(parsed.version).toBe(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].id).toBe('article-1');

    // Toggle off
    const removed = await service.toggleFavorite(sampleArticle);
    expect(removed).toBe(false);
    expect(service.isFavorite('feed-1', 'article-1')).toBe(false);
    expect(service.getFavorites()).toHaveLength(0);

    const updatedText = await storage.read('state/favorites.json');
    const updatedParsed = JSON.parse(updatedText!);
    expect(updatedParsed.items).toHaveLength(0);
  });

  it('adds, checks, and removes read-later items with persistence', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    expect(service.isReadLater('feed-1', 'article-2')).toBe(false);
    expect(service.getReadLater()).toHaveLength(0);

    await service.addReadLater(sampleArticle2, sampleArticle2.contentHtml);
    expect(service.isReadLater('feed-1', 'article-2')).toBe(true);
    expect(service.getReadLater()).toHaveLength(1);
    expect(service.getReadLater()[0]!.contentHtml).toBe('<p>Second article content</p>');

    // Verify stored article fallback for cache miss
    const stored = service.getStoredArticle('feed-1', 'article-2');
    expect(stored?.contentHtml).toBe('<p>Second article content</p>');

    await service.removeReadLater('feed-1', 'article-2');
    expect(service.isReadLater('feed-1', 'article-2')).toBe(false);
    expect(service.getReadLater()).toHaveLength(0);
  });

  it('sorts items by addedAt descending', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    await service.addFavorite(sampleArticle);
    await new Promise(r => setTimeout(r, 5));
    // Add second article
    await service.addFavorite(sampleArticle2);

    const favorites = service.getFavorites();
    expect(favorites).toHaveLength(2);
    // Latest added should be first
    expect(favorites[0]!.id).toBe('article-2');
    expect(favorites[1]!.id).toBe('article-1');
  });

  it('notifies subscribers on change', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);

    await service.addFavorite(sampleArticle);
    expect(listener).toHaveBeenCalled();

    listener.mockClear();
    // Self-triggered reload with unchanged file content does not emit again
    await service.reloadFile('state/favorites.json');
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
    await service.removeFavorite(sampleArticle.feedId, sampleArticle.id);
    expect(listener).not.toHaveBeenCalled();
  });

  it('gracefully recovers when json text is corrupted', async () => {
    const storage = new MemoryUserListStorage();
    await storage.write('state/favorites.json', 'INVALID JSON {{{{');

    const service = new UserListsService(storage, 'state');
    await service.load();

    expect(service.getFavorites()).toHaveLength(0);
  });

  it('upgrades v1 read-later documents to v2 on write while preserving favorites as v1', async () => {
    const storage = new MemoryUserListStorage();
    await storage.write('state/read-later.json', JSON.stringify({
      version: 1,
      items: [{
        id: 'a_legacy1',
        feedId: 'feed-legacy',
        title: 'Legacy RSS Item',
        url: 'https://example.com/legacy',
        firstFetchedAt: '2026-09-20T00:00:00.000Z',
        addedAt: '2026-09-21T00:00:00.000Z',
        contentHtml: '<p>Legacy body</p>',
      }],
    }));

    const service = new UserListsService(storage, 'state');
    await service.load();

    const items = service.getReadLater();
    expect(items).toHaveLength(1);
    expect(items[0]!.source).toEqual({ type: 'rss', feedId: 'feed-legacy' });
    expect(items[0]!.kind).toBe('article');
    expect(items[0]!.status).toBe('unread');

    // Trigger write-back by adding another item
    await service.addReadLater(sampleArticle, sampleArticle.contentHtml);
    const written = JSON.parse((await storage.read('state/read-later.json'))!);
    expect(written.version).toBe(2);
    expect(written.items).toHaveLength(2);
    const legacyOut = written.items.find((i: { id: string }) => i.id === 'a_legacy1');
    expect(legacyOut.source.type).toBe('rss');
    expect(legacyOut.feedId).toBe('feed-legacy');
    expect(legacyOut.firstFetchedAt).toBe('2026-09-20T00:00:00.000Z');
    expect(legacyOut.status).toBe('unread');

    // Favorites remains v1
    await service.addFavorite(sampleArticle);
    const favDoc = JSON.parse((await storage.read('state/favorites.json'))!);
    expect(favDoc.version).toBe(1);
  });

  it('fills missing fields for minimal read-later items', async () => {
    const storage = new MemoryUserListStorage();
    await storage.write('state/read-later.json', JSON.stringify({
      version: 2,
      items: [
        { title: 'Bookmark Item', url: 'https://Example.com/blog/post/?utm_source=x&fbclid=123' },
        { title: 'Quick Note', contentText: 'Remember to check this', tags: ['idea', 'Idea', 'pkm'] },
        { url: 'https://www.facebook.com/share/p/abc123/' },
      ],
    }));

    const service = new UserListsService(storage, 'state');
    await service.load();

    const items = service.getReadLater();
    expect(items).toHaveLength(3);

    const bookmark = items.find(i => i.title === 'Bookmark Item')!;
    expect(bookmark.id.startsWith('x_')).toBe(true);
    expect(bookmark.source.type).toBe('web');
    expect(bookmark.kind).toBe('bookmark');
    expect(bookmark.feedId).toBe('external:web');
    expect(bookmark.status).toBe('unread');
    expect(bookmark.firstFetchedAt).toBe(bookmark.addedAt);

    const note = items.find(i => i.title === 'Quick Note')!;
    expect(note.id.startsWith('x_')).toBe(true);
    expect(note.source.type).toBe('manual');
    expect(note.kind).toBe('note');
    expect(note.tags).toEqual(['idea', 'pkm']);
    expect(note.feedId).toBe('external:manual');

    const fb = items.find(i => i.url?.includes('facebook.com'))!;
    expect(fb.id.startsWith('x_')).toBe(true);
    expect(fb.source.type).toBe('facebook');
    expect(fb.kind).toBe('post');
    expect(fb.title).toBe('https://www.facebook.com/share/p/abc123/');
    expect(fb.feedId).toBe('external:facebook');
  });

  it('round-trips unknown fields on document, items, and source', async () => {
    const storage = new MemoryUserListStorage();
    const original = {
      version: 2,
      spaceMeta: { syncedBy: 'rss-reader', revision: 7 },
      items: [
        {
          id: 'x_fb1',
          feedId: 'external:facebook',
          kind: 'post',
          title: 'FB Saved Post',
          url: 'https://www.facebook.com/posts/123',
          source: {
            type: 'facebook',
            name: 'Facebook Saved',
            externalId: 'fb_123',
            collectionName: 'Reading',
          },
          addedAt: '2026-10-01T00:00:00.000Z',
          firstFetchedAt: '2026-10-01T00:00:00.000Z',
          status: 'unread',
          customPluginField: { nested: true, score: 42 },
        },
        {
          id: 'x_idea1',
          feedId: 'external:manual',
          kind: 'idea',
          title: 'Keep Me',
          addedAt: '2026-10-02T00:00:00.000Z',
          firstFetchedAt: '2026-10-02T00:00:00.000Z',
          status: 'unread',
          source: { type: 'manual' },
          extraTag: 'preserved',
        },
      ],
    };
    await storage.write('state/read-later.json', JSON.stringify(original, null, 2));

    const service = new UserListsService(storage, 'state');
    await service.load();
    await service.removeReadLaterById('x_idea1');

    const written = JSON.parse((await storage.read('state/read-later.json'))!);
    expect(written.version).toBe(2);
    expect(written.spaceMeta).toEqual({ syncedBy: 'rss-reader', revision: 7 });
    expect(written.items).toHaveLength(1);
    expect(written.items[0].customPluginField).toEqual({ nested: true, score: 42 });
    expect(written.items[0].source.collectionName).toBe('Reading');
  });

  it('deduplicates by externalId then normalized url then id and merges without resetting status', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    // First entry with normalized url target
    const first = await service.addReadLaterItem({
      id: 'x_custom_first',
      title: 'Original Title',
      url: 'https://Example.COM/article/?b=2&utm_campaign=fall&a=1&fbclid=xyz',
      source: { type: 'web', name: 'Web' },
      addedAt: '2026-10-01T00:00:00.000Z',
      tags: ['reading', 'tech'],
      status: 'read',
    });

    // Duplicate by normalized URL (different case, trailing slash, tracking params, param order)
    const mergedByUrl = await service.addReadLaterItem({
      title: 'Duplicate URL Title',
      url: 'https://example.com/article?a=1&b=2&utm_source=newsletter',
      source: { type: 'web' },
      addedAt: '2026-10-05T00:00:00.000Z',
      snippet: 'Added later snippet',
      tags: ['Tech', 'ai'],
      status: 'unread',
    });

    expect(service.getReadLater()).toHaveLength(1);
    expect(mergedByUrl.id).toBe(first.id);
    expect(mergedByUrl.addedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(mergedByUrl.snippet).toBe('Added later snippet');
    expect(mergedByUrl.tags).toEqual(['reading', 'tech', 'ai']);
    expect(mergedByUrl.status).toBe('read');

    // External ID dedup
    const ext1 = await service.addReadLaterItem({
      title: 'FB Post 1',
      source: { type: 'facebook', externalId: 'post-99' },
      addedAt: '2026-10-02T00:00:00.000Z',
      tags: ['social'],
      status: 'archived',
    });
    const ext2 = await service.addReadLaterItem({
      title: 'FB Post 1 updated',
      source: { type: 'facebook', externalId: 'post-99', name: 'FB Saved' },
      addedAt: '2026-10-03T00:00:00.000Z',
      note: 'Worth revisiting',
      tags: ['fb'],
      status: 'unread',
    });

    expect(service.getReadLater()).toHaveLength(2);
    expect(ext2.id).toBe(ext1.id);
    expect(ext2.addedAt).toBe('2026-10-02T00:00:00.000Z');
    expect(ext2.note).toBe('Worth revisiting');
    expect(ext2.source.name).toBe('FB Saved');
    expect(ext2.tags).toEqual(['social', 'fb']);
    expect(ext2.status).toBe('archived');
  });

  it('does not overwrite corrupted read-later.json and keeps last-good items until fixed', async () => {
    const storage = new MemoryUserListStorage();
    const validDoc = JSON.stringify({
      version: 2,
      items: [{
        id: 'x_good1',
        feedId: 'external:manual',
        kind: 'idea',
        title: 'Valid Item',
        source: { type: 'manual' },
        addedAt: '2026-10-01T00:00:00.000Z',
        firstFetchedAt: '2026-10-01T00:00:00.000Z',
        status: 'unread',
      }],
    });
    await storage.write('state/read-later.json', validDoc);

    const service = new UserListsService(storage, 'state');
    const errorListener = vi.fn();
    service.onError(errorListener);
    await service.load();
    expect(service.getReadLater()).toHaveLength(1);

    // Corrupt file externally and reload
    const corrupt = '{ not valid json';
    await storage.write('state/read-later.json', corrupt);
    await service.reloadFile('state/read-later.json');

    expect(service.getReadLater()).toHaveLength(1);
    expect(service.getReadLater()[0]!.id).toBe('x_good1');
    expect(service.isWritable('read-later')).toBe(false);
    expect(errorListener).toHaveBeenCalled();

    // Attempting to modify must fail and leave corrupt file untouched
    await expect(service.removeReadLaterById('x_good1')).rejects.toThrow(/invalid/i);
    expect(await storage.read('state/read-later.json')).toBe(corrupt);

    // Fix file externally and reload -> writable again
    await storage.write('state/read-later.json', validDoc);
    await service.reloadFile('state/read-later.json');
    expect(service.isWritable('read-later')).toBe(true);
    expect(service.getError('read-later')).toBeUndefined();
  });

  it('reloads external v2 changes without losing fields', async () => {
    const storage = new MemoryUserListStorage();
    const service = new UserListsService(storage, 'state');
    await service.load();

    const spaceDoc = {
      version: 2,
      items: [{
        id: 'x_space_item',
        feedId: 'external:space',
        kind: 'note',
        title: 'From Space',
        source: { type: 'space', spaceSlug: 'reading-notes', name: 'Reading Notes' },
        contentMarkdown: '# Hello\n\nFrom another space.',
        addedAt: '2026-10-10T00:00:00.000Z',
        firstFetchedAt: '2026-10-10T00:00:00.000Z',
        status: 'unread',
        tags: ['space'],
        spaceOriginId: 'orig-42',
      }],
    };
    await storage.write('state/read-later.json', JSON.stringify(spaceDoc));
    await service.reloadFile('state/read-later.json');

    const loaded = service.getReadLater();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.source.spaceSlug).toBe('reading-notes');

    // Add an RSS item and confirm spaceOriginId survives round-trip
    await service.addReadLater(sampleArticle, '<p>RSS Body</p>');
    const persisted = JSON.parse((await storage.read('state/read-later.json'))!);
    const spaceOut = persisted.items.find((i: { id: string }) => i.id === 'x_space_item');
    expect(spaceOut.spaceOriginId).toBe('orig-42');
    expect(spaceOut.contentMarkdown).toBe('# Hello\n\nFrom another space.');
  });
});
