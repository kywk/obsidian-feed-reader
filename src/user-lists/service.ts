import type {
  ArticleSummary,
  ReadLaterInput,
  ReadLaterItem,
  StoredArticleDocument,
  StoredArticleItem,
} from '../domain/models';
import {
  buildReadLaterDocument,
  mergeReadLaterEntries,
  normalizeReadLaterEntry,
  parseReadLaterDocument,
  type ReadLaterEntry,
} from './read-later-v2';
import type { UserListStorage } from './storage';

export const DEFAULT_USER_LISTS_DIRECTORY = 'Feed Reader/state';

export interface UserListError {
  path: string;
  message: string;
  cause?: unknown;
}

export type UserListKind = 'favorites' | 'read-later';

function itemKey(feedId: string, articleId: string): string {
  return `${feedId}\0${articleId}`;
}

function validateFavoritesDocument(data: unknown): StoredArticleDocument {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('User list document must be an object');
  }
  const record = data as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error('User list document version must be 1');
  }
  if (!Array.isArray(record.items)) {
    throw new Error('User list items must be an array');
  }

  const items: StoredArticleItem[] = [];
  for (const raw of record.items) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      continue;
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.feedId !== 'string') {
      continue;
    }
    items.push({
      id: item.id,
      feedId: item.feedId,
      title: typeof item.title === 'string' ? item.title : '',
      firstFetchedAt: typeof item.firstFetchedAt === 'string' ? item.firstFetchedAt : new Date().toISOString(),
      addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
      ...(typeof item.url === 'string' ? { url: item.url } : {}),
      ...(typeof item.publishedAt === 'string' ? { publishedAt: item.publishedAt } : {}),
      ...(typeof item.author === 'string' ? { author: item.author } : {}),
      ...(typeof item.snippet === 'string' ? { snippet: item.snippet } : {}),
      ...(typeof item.imageUrl === 'string' ? { imageUrl: item.imageUrl } : {}),
      ...(typeof item.contentHtml === 'string' ? { contentHtml: item.contentHtml } : {}),
    });
  }

  return { version: 1, items };
}

function sortByAddedAtDesc<T extends { addedAt: string; publishedAt?: string; firstFetchedAt: string }>(
  items: Iterable<T>,
): T[] {
  return [...items].sort((a, b) => {
    const cmp = b.addedAt.localeCompare(a.addedAt);
    if (cmp !== 0) return cmp;
    return (b.publishedAt || b.firstFetchedAt).localeCompare(a.publishedAt || a.firstFetchedAt);
  });
}

export class UserListsService {
  private favorites = new Map<string, StoredArticleItem>();
  private readLater = new Map<string, ReadLaterEntry>();
  private readLaterDocMeta: Record<string, unknown> = {};
  private readLaterWritable = true;
  private lastSerialized = new Map<UserListKind, string | null>();
  private errors = new Map<UserListKind, UserListError>();
  private queues = new Map<UserListKind, Promise<void>>();
  private listeners = new Set<() => void>();
  private errorListeners = new Set<(error: UserListError) => void>();
  private _directory: string;

  constructor(
    private readonly storage: UserListStorage,
    directory = DEFAULT_USER_LISTS_DIRECTORY,
  ) {
    this._directory = directory;
  }

  get directory(): string {
    return this._directory;
  }

  setDirectory(directory: string): void {
    this._directory = directory;
    this.lastSerialized.clear();
    this.errors.clear();
    this.readLaterWritable = true;
    void this.load();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onError(listener: (error: UserListError) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  getError(kind: UserListKind): UserListError | undefined {
    return this.errors.get(kind);
  }

  isWritable(kind: UserListKind): boolean {
    return kind === 'read-later' ? this.readLaterWritable : true;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        /* Ignore listener errors */
      }
    }
  }

  private emitError(error: UserListError): void {
    for (const listener of this.errorListeners) {
      try {
        listener(error);
      } catch {
        /* Ignore listener errors */
      }
    }
  }

  private filePath(kind: UserListKind): string {
    return `${this.directory}/${kind}.json`;
  }

  async load(): Promise<void> {
    await Promise.all([
      this.loadFile('favorites'),
      this.loadFile('read-later'),
    ]);
  }

  async reloadFile(filePath: string): Promise<void> {
    if (filePath === this.filePath('favorites')) {
      await this.loadFile('favorites', true);
    } else if (filePath === this.filePath('read-later')) {
      await this.loadFile('read-later', true);
    }
  }

  private async loadFile(kind: UserListKind, isReload = false): Promise<void> {
    const path = this.filePath(kind);
    try {
      const text = await this.storage.read(path);
      if (
        isReload &&
        !this.errors.has(kind) &&
        this.lastSerialized.has(kind) &&
        this.lastSerialized.get(kind) === text
      ) {
        return;
      }
      if (text === null) {
        if (kind === 'favorites') {
          this.favorites.clear();
        } else {
          this.readLater.clear();
          this.readLaterDocMeta = {};
          this.readLaterWritable = true;
        }
        this.errors.delete(kind);
        this.lastSerialized.set(kind, null);
        this.notify();
        return;
      }
      const parsed = JSON.parse(text) as unknown;
      if (kind === 'favorites') {
        const doc = validateFavoritesDocument(parsed);
        this.favorites.clear();
        for (const item of doc.items) {
          this.favorites.set(itemKey(item.feedId, item.id), item);
        }
      } else {
        const doc = await parseReadLaterDocument(parsed);
        this.readLater.clear();
        for (const entry of doc.entries) {
          this.readLater.set(entry.key, entry);
        }
        this.readLaterDocMeta = doc.rawDocMeta;
        this.readLaterWritable = true;
      }
      this.errors.delete(kind);
      this.lastSerialized.set(kind, text);
      this.notify();
    } catch (cause) {
      // Keep last-good memory items on error; do not overwrite corrupt files.
      if (kind === 'read-later') {
        this.readLaterWritable = false;
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      const err: UserListError = { path, message, cause };
      this.errors.set(kind, err);
      console.error(`Failed to load ${kind} list from ${path}:`, cause);
      this.emitError(err);
      this.notify();
    }
  }

  private enqueue<T>(kind: UserListKind, op: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(kind) ?? Promise.resolve();
    const result = prev.then(op, op);
    const tail = result.then(() => undefined, () => undefined);
    this.queues.set(kind, tail);
    void tail.finally(() => {
      if (this.queues.get(kind) === tail) this.queues.delete(kind);
    });
    return result;
  }

  private async persistFavorites(): Promise<void> {
    const path = this.filePath('favorites');
    const items = sortByAddedAtDesc(this.favorites.values());
    const doc: StoredArticleDocument = { version: 1, items };
    const content = `${JSON.stringify(doc, null, 2)}\n`;
    await this.storage.write(path, content);
    this.lastSerialized.set('favorites', content);
  }

  private async persistReadLater(): Promise<void> {
    const path = this.filePath('read-later');
    if (!this.readLaterWritable) {
      const reason = this.errors.get('read-later')?.message ?? 'File is corrupted';
      throw new Error(`Cannot write read-later list while ${path} is invalid: ${reason}`);
    }
    const doc = buildReadLaterDocument(this.readLater.values(), this.readLaterDocMeta);
    const content = `${JSON.stringify(doc, null, 2)}\n`;
    await this.storage.write(path, content);
    this.lastSerialized.set('read-later', content);
  }

  private assertReadLaterWritable(): void {
    if (!this.readLaterWritable) {
      const path = this.filePath('read-later');
      const reason = this.errors.get('read-later')?.message ?? 'File is corrupted';
      throw new Error(`Cannot modify read-later list while ${path} is invalid: ${reason}`);
    }
  }

  // --- Favorites (v1) ---

  isFavorite(feedId: string, articleId: string): boolean {
    return this.favorites.has(itemKey(feedId, articleId));
  }

  getFavorites(): readonly StoredArticleItem[] {
    return sortByAddedAtDesc(this.favorites.values());
  }

  async addFavorite(article: ArticleSummary, contentHtml?: string): Promise<void> {
    const key = itemKey(article.feedId, article.id);
    const existing = this.favorites.get(key);
    const item: StoredArticleItem = {
      ...article,
      contentHtml: contentHtml ?? existing?.contentHtml,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    };
    this.favorites.set(key, item);
    await this.enqueue('favorites', async () => {
      await this.persistFavorites();
      this.notify();
    });
  }

  async removeFavorite(feedId: string, articleId: string): Promise<void> {
    const key = itemKey(feedId, articleId);
    if (!this.favorites.has(key)) return;
    this.favorites.delete(key);
    await this.enqueue('favorites', async () => {
      await this.persistFavorites();
      this.notify();
    });
  }

  async toggleFavorite(article: ArticleSummary, contentHtml?: string): Promise<boolean> {
    if (this.isFavorite(article.feedId, article.id)) {
      await this.removeFavorite(article.feedId, article.id);
      return false;
    } else {
      await this.addFavorite(article, contentHtml);
      return true;
    }
  }

  // --- Read Later (v2) ---

  private findReadLaterEntry(feedId: string, articleId: string): ReadLaterEntry | undefined {
    for (const entry of this.readLater.values()) {
      if (entry.item.feedId === feedId && entry.item.id === articleId) {
        return entry;
      }
    }
    return undefined;
  }

  private findReadLaterEntryById(articleId: string): ReadLaterEntry | undefined {
    for (const entry of this.readLater.values()) {
      if (entry.item.id === articleId) {
        return entry;
      }
    }
    return undefined;
  }

  isReadLater(feedId: string, articleId: string): boolean {
    return this.findReadLaterEntry(feedId, articleId) !== undefined;
  }

  getReadLater(): readonly ReadLaterItem[] {
    return sortByAddedAtDesc([...this.readLater.values()].map(entry => entry.item));
  }

  getReadLaterItem(feedId: string, articleId: string): ReadLaterItem | undefined {
    return this.findReadLaterEntry(feedId, articleId)?.item;
  }

  async addReadLaterItem(input: ReadLaterInput): Promise<ReadLaterItem> {
    this.assertReadLaterWritable();
    const incoming = await normalizeReadLaterEntry(input, 2);
    if (!incoming) {
      throw new Error('Read-later item must contain at least a title, url, id, or content');
    }
    const existing = this.readLater.get(incoming.key) ?? this.findReadLaterEntryById(incoming.item.id);
    let saved: ReadLaterEntry;
    if (existing) {
      saved = mergeReadLaterEntries(existing, incoming);
      this.readLater.set(existing.key, saved);
    } else {
      saved = incoming;
      this.readLater.set(incoming.key, saved);
    }
    await this.enqueue('read-later', async () => {
      await this.persistReadLater();
      this.notify();
    });
    return saved.item;
  }

  async importReadLaterItems(inputs: readonly ReadLaterInput[]): Promise<{ added: number; merged: number }> {
    this.assertReadLaterWritable();
    let added = 0;
    let merged = 0;
    const nowIso = new Date().toISOString();
    for (const input of inputs) {
      const incoming = await normalizeReadLaterEntry(input, 2, nowIso);
      if (!incoming) continue;
      const existing = this.readLater.get(incoming.key) ?? this.findReadLaterEntryById(incoming.item.id);
      if (existing) {
        this.readLater.set(existing.key, mergeReadLaterEntries(existing, incoming));
        merged += 1;
      } else {
        this.readLater.set(incoming.key, incoming);
        added += 1;
      }
    }
    if (added > 0 || merged > 0) {
      await this.enqueue('read-later', async () => {
        await this.persistReadLater();
        this.notify();
      });
    }
    return { added, merged };
  }

  async addReadLater(article: ArticleSummary, contentHtml?: string): Promise<void> {
    this.assertReadLaterWritable();
    const nowIso = new Date().toISOString();
    const incoming = await normalizeReadLaterEntry(
      {
        ...article,
        ...(contentHtml !== undefined ? { contentHtml } : {}),
        kind: 'article',
        source: {
          type: 'rss',
          feedId: article.feedId,
        },
        addedAt: nowIso,
        status: 'unread',
      },
      2,
      nowIso,
    );
    if (!incoming) return;

    const existing = this.readLater.get(incoming.key) ?? this.findReadLaterEntry(article.feedId, article.id);
    if (existing) {
      const merged = mergeReadLaterEntries(existing, incoming);
      // Preserve explicit contentHtml passed during RSS save/toggle if provided.
      if (contentHtml !== undefined && !merged.item.contentHtml) {
        merged.item.contentHtml = contentHtml;
      }
      this.readLater.set(existing.key, merged);
    } else {
      this.readLater.set(incoming.key, incoming);
    }

    await this.enqueue('read-later', async () => {
      await this.persistReadLater();
      this.notify();
    });
  }

  async removeReadLater(feedId: string, articleId: string): Promise<void> {
    this.assertReadLaterWritable();
    const entry = this.findReadLaterEntry(feedId, articleId);
    if (!entry) return;
    this.readLater.delete(entry.key);
    await this.enqueue('read-later', async () => {
      await this.persistReadLater();
      this.notify();
    });
  }

  async removeReadLaterById(articleId: string): Promise<void> {
    this.assertReadLaterWritable();
    const entry = this.findReadLaterEntryById(articleId);
    if (!entry) return;
    this.readLater.delete(entry.key);
    await this.enqueue('read-later', async () => {
      await this.persistReadLater();
      this.notify();
    });
  }

  async toggleReadLater(article: ArticleSummary, contentHtml?: string): Promise<boolean> {
    if (this.isReadLater(article.feedId, article.id)) {
      await this.removeReadLater(article.feedId, article.id);
      return false;
    } else {
      await this.addReadLater(article, contentHtml);
      return true;
    }
  }

  // --- Cross-lookup for offline cache fallback ---

  getStoredArticle(feedId: string, articleId: string): StoredArticleItem | undefined {
    const key = itemKey(feedId, articleId);
    return this.favorites.get(key) ?? this.findReadLaterEntry(feedId, articleId)?.item;
  }
}
