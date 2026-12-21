import { JSDOM } from 'jsdom';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Article, ArticleSummary, FeedReadState } from '../../src/domain/models';

vi.mock('obsidian', () => ({
  ItemView: class {
    contentEl: HTMLElement;
    constructor(leaf: { contentEl: HTMLElement }) { this.contentEl = leaf.contentEl; }
  },
  WorkspaceLeaf: class {},
  Modal: class {},
  requestUrl: vi.fn(),
  Notice: class {},
  setIcon: () => {},
  Setting: class {
    el: HTMLElement;
    constructor(parent: HTMLElement) { this.el = document.createElement('div'); parent.append(this.el); }
    setName(value: string) { const el = document.createElement('span'); el.textContent = value; this.el.append(el); return this; }
    setDesc(value: string) { return this.setName(value); }
    addDropdown(configure: (dropdown: unknown) => void) {
      const el = document.createElement('select'); this.el.append(el);
      const component = {
        addOptions(options: Record<string, string>) { for (const [value, label] of Object.entries(options)) { const option = document.createElement('option'); option.value = value; option.textContent = label; el.append(option); } return component; },
        onChange(action: (value: string) => void) { el.addEventListener('change', () => action(el.value)); return component; },
      };
      configure(component); return this;
    }
    addButton(configure: (button: unknown) => void) {
      const el = document.createElement('button'); this.el.append(el);
      const component = {
        setCta() { return component; },
        setWarning() { return component; },
        setButtonText(value: string) { el.textContent = value; return component; },
        setDisabled(value: boolean) { el.disabled = value; return component; },
        onClick(action: () => void) { el.addEventListener('click', action); return component; },
      };
      configure(component); return this;
    }
  },
}));

import { ReaderView, SourcesView, createReaderUiState } from '../../src/ui/views';
import { ManageSubscriptionsView } from '../../src/ui/manage/subscriptions';
import { sanitizeArticleHtml } from '../../src/ui/content';

beforeAll(() => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://vault.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent });
  const prototype = dom.window.HTMLElement.prototype as HTMLElement & { empty?: () => void; createEl?: (tag: string, options?: Record<string, unknown>) => HTMLElement; createDiv?: (options?: Record<string, unknown>) => HTMLElement; addClass?: (name: string) => void };
  prototype.empty = function empty() { this.replaceChildren(); };
  prototype.addClass = function addClass(name: string) { this.classList.add(name); };
  (prototype as unknown as { createEl: (tag: string, options?: Record<string, unknown>) => HTMLElement }).createEl = function createEl(this: HTMLElement, tag: string, options: Record<string, unknown> = {}) {
    const element = document.createElement(tag);
    const optionsRecord = options as { text?: string; cls?: string; type?: string; placeholder?: string; href?: string; attr?: Record<string, string> };
    if (optionsRecord.text !== undefined) element.textContent = optionsRecord.text;
    if (optionsRecord.cls) element.className = optionsRecord.cls;
    if (optionsRecord.type) element.setAttribute('type', optionsRecord.type);
    if (optionsRecord.placeholder) element.setAttribute('placeholder', optionsRecord.placeholder);
    if (optionsRecord.href) element.setAttribute('href', optionsRecord.href);
    for (const [name, value] of Object.entries(optionsRecord.attr ?? {})) element.setAttribute(name, value);
    this.append(element); return element;
  };
  (prototype as unknown as { createDiv: (options?: Record<string, unknown>) => HTMLElement }).createDiv = function createDiv(this: HTMLElement, options = {}) { return (this as unknown as { createEl: (tag: string, options?: Record<string, unknown>) => HTMLElement }).createEl('div', options); };
  (prototype as unknown as { createSpan: (options?: Record<string, unknown>) => HTMLElement }).createSpan = function createSpan(this: HTMLElement, options = {}) { return (this as unknown as { createEl: (tag: string, options?: Record<string, unknown>) => HTMLElement }).createEl('span', options); };
});

const feed = { id: 'feed-1', title: 'A feed', url: 'https://example.test/feed/', folderIds: ['folder-1'] };
const summary = (number: number): ArticleSummary => ({ id: `article-${number}`, feedId: feed.id, title: number === 1 ? 'Needle article' : `Article ${number}`, publishedAt: '2026-09-22T03:00:00.000Z', firstFetchedAt: '2026-09-22T03:00:00.000Z' });
const article = (item: ArticleSummary): Article => ({ ...item, contentHtml: '<p>Body</p>' });

function setup(markReadOnNavigate = false) {
  const rows = Array.from({ length: 60 }, (_, index) => summary(index + 1));
  let state: FeedReadState = { version: 1, feedId: feed.id, readIds: [], unreadIds: [] };
  const listeners = new Set<(feedId: string, result: { ok: true; state: FeedReadState }) => void>();
  const emit = () => { for (const listener of listeners) listener(feed.id, { ok: true, state }); };
  const markRead = vi.fn(async (_feedId: string, id: string) => { state = { ...state, readIds: [...new Set([...state.readIds, id])] }; emit(); return { ok: true as const, state }; });
  const markUnread = vi.fn(async (_feedId: string, id: string) => { state = { ...state, readIds: state.readIds.filter(item => item !== id) }; emit(); return { ok: true as const, state }; });
  const markAllRead = vi.fn(async (_feedId: string, items: ArticleSummary[]) => { state = { ...state, readIds: [...new Set([...state.readIds, ...items.map(item => item.id)])] }; emit(); return { ok: true as const, state }; });
  const cache = {
    queryMetadata: vi.fn(async ({ cursor, limit = 50 }: { cursor?: string; limit?: number }) => {
      const offset = cursor ? Number(cursor) : 0;
      return { items: rows.slice(offset, offset + limit), ...(offset + limit < rows.length ? { nextCursor: String(offset + limit) } : {}) };
    }),
    getArticle: vi.fn(async (_feedId: string, id: string) => article(rows.find(item => item.id === id)!)),
  };
  const root = document.createElement('div'); document.body.append(root);
  const onMarkScopeRead = vi.fn(); const uiState = createReaderUiState();
  const view = new ReaderView({ contentEl: root } as never, {
    state: uiState, cache,
    subscriptions: { getSnapshot: () => ({ document: { version: 1 as const, feeds: [feed], folders: [{ id: 'folder-1', title: 'Folder' }] }, writable: true }), subscribe: () => () => {} },
    readState: { load: async () => ({ ok: true as const, state }), markRead, markUnread, markAllRead, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } },
    onMarkScopeRead,
    markReadOnNavigate,
  });
  return { view, root, markRead, markAllRead, onMarkScopeRead, state: uiState };
}

describe('reader view', () => {
  it('filters rows, handles keyboard commands, retains a just-read unread row, and batches the visible page', async () => {
    const { view, root, markRead, onMarkScopeRead } = setup();
    await view.onOpen();
    expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(50);
    const search = root.querySelector<HTMLInputElement>('.vfr-search')!;
    search.value = 'needle'; search.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(1));
    const preservedSearch = root.querySelector<HTMLInputElement>('.vfr-search')!;
    preservedSearch.focus(); preservedSearch.value = 'needle a'; preservedSearch.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(root.querySelector('.vfr-search')));
    root.querySelector<HTMLInputElement>('.vfr-search')!.value = 'article 60';
    root.querySelector<HTMLInputElement>('.vfr-search')!.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.textContent).toContain('Article 60'));
    root.querySelector<HTMLInputElement>('.vfr-search')!.value = 'needle';
    root.querySelector<HTMLInputElement>('.vfr-search')!.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(1));
    const row = root.querySelector<HTMLElement>('.vfr-article-row')!;
    row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector('.is-selected')).not.toBeNull());
    const selected = root.querySelector<HTMLElement>('.is-selected')!;
    expect(document.activeElement).toBe(selected);
    selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement).toBe(root.querySelector('.is-selected')));
    root.querySelector<HTMLElement>('.is-selected')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith(feed.id, 'article-1'));
    expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(1);
    root.querySelector<HTMLButtonElement>('.vfr-list-actions button')!.click();
    await vi.waitFor(() => expect(onMarkScopeRead).toHaveBeenCalledOnce());
  });

  it('does not intercept typing in its search input', async () => {
    const { view, root, markRead } = setup(); await view.onOpen();
    root.querySelector<HTMLInputElement>('.vfr-search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
    await Promise.resolve(); expect(markRead).not.toHaveBeenCalled();
  });

  it('marks navigation targets read and keeps row focus across consecutive j commands', async () => {
    const { view, root, markRead } = setup(true); await view.onOpen();
    const first = root.querySelector<HTMLElement>('.vfr-article-row')!; first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith(feed.id, 'article-1'));
    const selected = root.querySelector<HTMLElement>('.is-selected')!;
    expect(document.activeElement).toBe(selected);
    selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(markRead).toHaveBeenCalledWith(feed.id, 'article-2'));
    expect(document.activeElement).toBe(root.querySelector('.is-selected'));
  });

  it('keeps a just-read article visible when an unread view refreshes', async () => {
    const { view, root, state } = setup(); await view.onOpen();
    state.select({ kind: 'global', filter: 'unread' });
    await vi.waitFor(() => expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(50));
    const row = root.querySelector<HTMLElement>('.vfr-article-row')!; row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector('.is-selected')).not.toBeNull());
    root.querySelector<HTMLElement>('.is-selected')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector('.vfr-article-title')?.textContent).toContain('Needle article'));
    await view.refresh();
    expect(root.textContent).toContain('Needle article');
  });

  it('opens a saved note through its callback when the article cache has expired', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const state = createReaderUiState(); state.select({ kind: 'global', filter: 'saved' });
    const openSaved = vi.fn(); const saved = summary(1);
    const view = new ReaderView({ contentEl: root } as never, {
      state, cache: { queryMetadata: async () => ({ items: [] }), getArticle: async () => undefined },
      subscriptions: { getSnapshot: () => ({ document: { version: 1 as const, feeds: [feed], folders: [] }, writable: true }), subscribe: () => () => {} },
      getSavedArticles: async () => [saved], onOpenSavedArticle: openSaved,
    });
    await view.onOpen();
    const row = root.querySelector<HTMLElement>('.vfr-article-row')!; row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(root.querySelector('.is-selected')).not.toBeNull());
    root.querySelector<HTMLElement>('.is-selected')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(openSaved).toHaveBeenCalledWith(saved));
    root.querySelector<HTMLElement>('.is-selected')!.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
    await vi.waitFor(() => expect(openSaved).toHaveBeenCalledTimes(2));
  });

  it('sanitizes executable markup and resolves only safe relative URLs from the feed URL', () => {
    const clean = sanitizeArticleHtml('<style>body{display:none}</style><script>alert(1)</script><a href="javascript:alert(1)" onclick="alert(2)">bad</a><img src="images/a.png"><iframe src="https://bad.test"></iframe>', feed.url);
    expect(clean).not.toMatch(/script|iframe|style|onclick|javascript:/i);
    expect(clean).toContain('https://example.test/feed/images/a.png');
  });
});


describe('Source navigation', () => {
  it('counts metadata once globally, preserves collapse and reflects folder selection', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const state = createReaderUiState();
    const getArticle = vi.fn();
    const view = new SourcesView({ contentEl: root } as never, {
      state,
      subscriptions: { getSnapshot: () => ({ document: { version: 1, feeds: [feed], folders: [{ id: 'folder-1', title: 'Folder' }] }, writable: true }), subscribe: () => () => {} },
      cache: { queryMetadata: async () => ({ items: [summary(1), summary(2)] }), getArticle },
      readState: { load: async () => ({ ok: true, state: { version: 1, feedId: feed.id, readIds: ['article-1'], unreadIds: [] } }), subscribe: () => () => {}, markRead: vi.fn(), markUnread: vi.fn(), markAllRead: vi.fn() },
    });
    await view.onOpen();
    await vi.waitFor(() => expect(root.querySelector('.vfr-unread-count')?.textContent).toBe('1'));
    expect(getArticle).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('.vfr-folder-toggle')!.click();
    expect(root.querySelector<HTMLElement>('.vfr-folder-children')!.hidden).toBe(true);
    state.select({ kind: 'folder', folderId: 'folder-1', filter: 'unread' });
    expect(root.querySelector('[aria-current="page"]')?.textContent).toContain('Folder');
    view.refresh();
    expect(root.querySelector<HTMLElement>('.vfr-folder-children')!.hidden).toBe(true);
    await view.onClose();
  });
  it('incrementally updates only the changed feed unread count without rebuilding sidebar DOM', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const feed2 = { id: 'feed-2', title: 'Second feed', url: 'https://example.test/feed2/', folderIds: ['folder-1'] };
    let state1: FeedReadState = { version: 1, feedId: feed.id, readIds: [], unreadIds: [] };
    const state2: FeedReadState = { version: 1, feedId: feed2.id, readIds: [], unreadIds: [] };
    const listeners = new Set<(feedId: string, result: { ok: true; state: FeedReadState }) => void>();
    const queryMetadata = vi.fn(async ({ feedId }: { feedId?: string }) => ({
      items: feedId === feed.id ? [summary(1), summary(2)] : [{ ...summary(3), feedId: feed2.id }],
    }));
    const view = new SourcesView({ contentEl: root } as never, {
      subscriptions: {
        getSnapshot: () => ({ document: { version: 1, feeds: [feed, feed2], folders: [{ id: 'folder-1', title: 'Folder' }] }, writable: true }),
        subscribe: () => () => {},
      },
      cache: { queryMetadata, getArticle: vi.fn() },
      readState: {
        load: async (feedId: string) => ({ ok: true as const, state: feedId === feed.id ? state1 : state2 }),
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        markRead: vi.fn(), markUnread: vi.fn(), markAllRead: vi.fn(),
      },
    });
    await view.onOpen();
    await vi.waitFor(() => {
      const badges = [...root.querySelectorAll<HTMLElement>('[data-count-feeds]')].map(el => el.textContent);
      expect(badges).toEqual(['3', '2', '1']);
    });
    const navElementBefore = root.querySelector('.vfr-sources');
    queryMetadata.mockClear();

    state1 = { ...state1, readIds: ['article-1'] };
    for (const listener of listeners) listener(feed.id, { ok: true, state: state1 });

    await vi.waitFor(() => {
      const badges = [...root.querySelectorAll<HTMLElement>('[data-count-feeds]')].map(el => el.textContent);
      expect(badges).toEqual(['2', '1', '1']);
    });
    expect(queryMetadata).toHaveBeenCalledTimes(1);
    expect(queryMetadata).toHaveBeenCalledWith(expect.objectContaining({ feedId: feed.id }));
    expect(root.querySelector('.vfr-sources')).toBe(navElementBefore);
    await view.onClose();
    root.remove();
  });
  it('removes publisher theme overrides while retaining semantic content', () => {
    const clean = sanitizeArticleHtml('<p class="theme-dark" style="color:red" id="app"><font color="red" face="Arial" size="7">Hello</font><strong>World</strong></p>');
    expect(clean).not.toMatch(/class=|style=|id=|color=|face=|size=/);
    expect(clean).toContain('<strong>World</strong>');
  });
});


describe('List to article reading flow', () => {
  it('opens full-width content, navigates with j/k, returns with Escape, and resets on source selection', async () => {
    const { view, root, state, markRead } = setup(); await view.onOpen();
    const surface = root.querySelector<HTMLElement>('.vfr-reader')!;
    const list = root.querySelector<HTMLElement>('.vfr-list')!;
    const content = root.querySelector<HTMLElement>('.vfr-content')!;
    expect(list.hidden).toBe(false); expect(content.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>('.vfr-article-row')!.click();
    await vi.waitFor(() => expect(content.querySelector('h1')?.textContent).toBe('Needle article'));
    expect(list.hidden).toBe(true); expect(content.hidden).toBe(false);
    expect(document.activeElement).toBe(surface);
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(content.querySelector('h1')?.textContent).toBe('Article 2'));
    expect(markRead).toHaveBeenCalledWith(feed.id, 'article-2');
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    await vi.waitFor(() => expect(content.querySelector('h1')?.textContent).toBe('Needle article'));
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(list.hidden).toBe(false); expect(content.hidden).toBe(true);
    expect(document.activeElement).toBe(root.querySelector('.is-selected'));
    root.querySelector<HTMLButtonElement>('.vfr-article-row')!.click();
    await vi.waitFor(() => expect(content.hidden).toBe(false));
    state.select({ kind: 'feed', feedId: feed.id, filter: 'all' });
    await vi.waitFor(() => expect(list.querySelector('h1')?.textContent).toBe('A feed'));
    expect(list.hidden).toBe(false); expect(content.hidden).toBe(true);
    await view.onClose();
  });
  it('navigates across the 50-row page boundary in both directions', async () => {
    const { view, root } = setup(); await view.onOpen();
    const surface = root.querySelector<HTMLElement>('.vfr-reader')!;
    const title = () => root.querySelector('.vfr-content h1')?.textContent;
    root.querySelectorAll<HTMLButtonElement>('.vfr-article-row')[49]!.click();
    await vi.waitFor(() => expect(title()).toBe('Article 50'));
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    await vi.waitFor(() => expect(title()).toBe('Article 51'));
    expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(10);
    surface.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    await vi.waitFor(() => expect(title()).toBe('Article 50'));
    expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(50);
    await view.onClose();
  });
});


describe('Sidebar reopening the reader', () => {
  it('requests the reader with the selected source even after the previous reader has closed', async () => {
    const { view, state } = setup(); await view.onOpen(); await view.onClose();
    const root = document.createElement('div'); document.body.append(root);
    const onOpenReader = vi.fn(async () => { expect(state.getScope()).toEqual({ kind: 'feed', feedId: feed.id, filter: 'unread' }); });
    const sources = new SourcesView({ contentEl: root } as never, {
      state, ...{ onOpenReader },
      subscriptions: { getSnapshot: () => ({ document: { version: 1, feeds: [feed], folders: [{ id: 'folder-1', title: 'Folder' }] }, writable: true }), subscribe: () => () => {} },
    });
    await sources.onOpen();
    root.querySelector<HTMLButtonElement>('[title="A feed"]')!.click();
    await vi.waitFor(() => expect(onOpenReader).toHaveBeenCalledOnce());
    expect(state.getScope()).toEqual({ kind: 'feed', feedId: feed.id, filter: 'unread' });
    await sources.onClose();
  });
});


describe('Large source manager', () => {
  it('paginates 200 sources and searches every page without replacing the input', async () => {
    const root = document.createElement('div'); document.body.append(root);
    const feeds = Array.from({ length: 200 }, (_, i) => ({ id: `feed-${i}`, title: `Source ${i}`, url: `https://example.test/${i}`, folderIds: i === 199 ? ['rare'] : [] }));
    const service = { getSnapshot: () => ({ writable: true, document: { version: 1, feeds, folders: [{ id: 'rare', title: 'Rare folder' }] } }), subscribe: () => () => {} };
    const view = new ManageSubscriptionsView({ contentEl: root } as never, service as never, async () => {});
    await view.onOpen();
    expect(view.getViewType()).toBe('vault-feed-reader-manage');
    expect(root.querySelectorAll('.vfr-managed-source')).toHaveLength(50);
    expect(root.textContent).toContain('1–50 of 200 sources');
    Array.from(root.querySelectorAll('button')).find(button => button.textContent === 'Next page')!.click();
    expect(root.textContent).toContain('51–100 of 200 sources');
    const search = root.querySelector<HTMLInputElement>('.vfr-manager-search')!;
    search.focus(); search.value = 'Rare folder'; search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelectorAll('.vfr-managed-source')).toHaveLength(1);
    expect(root.querySelector('.vfr-managed-source')?.textContent).toContain('Source 199');
    expect(document.activeElement).toBe(search);
    search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.querySelectorAll('.vfr-managed-source')).toHaveLength(50);
    await view.onClose();
  });
});


it('routes OPML export and import through the selected format and confirms replacement', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const exported = '<opml version="2.0"><body/></opml>';
  const service = {
    getSnapshot: () => ({ document: { version: 1, feeds: [], folders: [] }, writable: true }),
    subscribe: () => () => {}, export: vi.fn(() => exported), import: vi.fn(async () => {}),
  };
  const view = new ManageSubscriptionsView({ contentEl: root } as never, service as never, async () => {});
  await view.onOpen();
  const click = (label: string) => { const button = [...root.querySelectorAll('button')].find(b => b.textContent === label); expect(button).toBeDefined(); button!.click(); };
  click('Import / export');
  const format = root.querySelector('select')!; format.value = 'opml'; format.dispatchEvent(new Event('change'));
  click('Generate export');
  expect(service.export).toHaveBeenCalledWith('opml');
  expect(root.querySelector('textarea')!.value).toBe(exported);
  expect(root.querySelector('input[type=file]')!.getAttribute('accept')).toContain('.opml');
  click('Import');
  await vi.waitFor(() => expect(service.import).toHaveBeenCalledWith(exported, 'opml', 'merge'));
  await vi.waitFor(() => expect(root.querySelector('h2')!.textContent).toBe('Manage RSS sources'));
  click('Import / export');
  const selectors = root.querySelectorAll('select');
  selectors[0]!.value = 'opml'; selectors[0]!.dispatchEvent(new Event('change'));
  selectors[1]!.value = 'replace'; selectors[1]!.dispatchEvent(new Event('change'));
  root.querySelector('textarea')!.value = exported;
  click('Import');
  expect(service.import).toHaveBeenCalledTimes(1);
  expect(root.textContent).toContain('Replace all subscriptions?');
  click('Confirm');
  await vi.waitFor(() => expect(service.import).toHaveBeenCalledWith(exported, 'opml', 'replace'));
  await view.onClose();
});

it('renders Chinese navigation without translating source names', async () => {
  const { configureLanguage } = await import('../../src/i18n');
  configureLanguage('zh-TW', 'en');
  const contentEl = document.createElement('div');
  const view = new SourcesView({ contentEl } as never, {
    subscriptions: {
      getSnapshot: () => ({ writable: true, document: { version: 1, feeds: [feed], folders: [{ id: 'folder-1', title: 'My folder' }] } }),
      subscribe: () => () => {},
    },
  });
  try {
    await view.onOpen();
    expect(view.getDisplayText()).toBe('RSS 來源');
    expect(contentEl.textContent).toContain('今日');
    expect(contentEl.textContent).toContain('A feed');
    expect(contentEl.querySelector('[aria-label="展開／收合 My folder"]')).not.toBeNull();
  } finally { await view.onClose(); configureLanguage('en', 'en'); }
});

it('copies the original URL and Markdown link from article actions', async () => {
  const writeText = vi.fn(async (_value: string) => {});
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText } });
  const root = document.createElement('div');
  const item = { ...summary(1), title: 'A [title]', url: 'https://example.com/a(b)' };
  const view = new ReaderView({ contentEl: root } as never, {
    cache: { queryMetadata: async () => ({ items: [item] }), getArticle: async () => ({ ...item, contentHtml: '<p>Body</p>' }) },
    subscriptions: { getSnapshot: () => ({ writable: true, document: { version: 1, feeds: [feed], folders: [] } }), subscribe: () => () => {} },
  });
  try {
    await view.onOpen();
    root.querySelector<HTMLButtonElement>('.vfr-article-row')!.click();
    await vi.waitFor(() => expect(root.querySelector('[aria-label="Copy original URL"]')).not.toBeNull());
    root.querySelector<HTMLButtonElement>('[aria-label="Copy original URL"]')!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(item.url));
    const markdown = root.querySelector<HTMLButtonElement>('[aria-label="Copy Markdown link"]')!;
    markdown.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('[A \\[title\\]](https://example.com/a%28b%29)'));
    expect(root.querySelectorAll('.vfr-article-actions .vfr-action-icon')).toHaveLength(5);
    writeText.mockRejectedValueOnce(new Error('denied'));
    markdown.click();
    await vi.waitFor(() => expect(markdown.disabled).toBe(false));
  } finally { await view.onClose(); }
});

it('keeps the article title in navigation and shows back-to-top only after scrolling', async () => {
  const { view, root } = setup();
  await view.onOpen();
  const top = root.querySelector<HTMLButtonElement>('.vfr-back-to-top')!;
  expect(top.hidden).toBe(true);
  root.querySelector<HTMLButtonElement>('.vfr-article-row')!.click();
  await vi.waitFor(() => expect(root.querySelector('.vfr-navigation-title')?.textContent).toBe('Needle article'));
  const content = root.querySelector<HTMLElement>('.vfr-content')!;
  content.scrollTop = 500; content.dispatchEvent(new Event('scroll'));
  expect(top.hidden).toBe(false);
  top.click();
  expect(content.scrollTop).toBe(0);
  expect(top.hidden).toBe(true);
  content.scrollTop = 500; content.dispatchEvent(new Event('scroll'));
  root.querySelector<HTMLButtonElement>('[aria-label="Back to list (Escape)"]')!.click();
  expect(top.hidden).toBe(true);
  await view.onClose();
  expect(root.querySelector('.vfr-back-to-top')).toBeNull();
});

it('defaults reader list mode to unread and allows configuring default list filter', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const viewUnread = new ReaderView({ contentEl: root } as never, {
    cache: { queryMetadata: async () => ({ items: [] }), getArticle: async () => undefined },
    subscriptions: { getSnapshot: () => ({ document: { version: 1, feeds: [feed], folders: [] }, writable: true }), subscribe: () => () => {} },
  });
  await viewUnread.onOpen();
  const unreadBtn = root.querySelector<HTMLButtonElement>('.vfr-filter-actions button:nth-child(2)')!;
  expect(unreadBtn.textContent).toBe('Unread');
  expect(unreadBtn.getAttribute('aria-pressed')).toBe('true');
  await viewUnread.onClose();
  root.remove();

  const rootAll = document.createElement('div'); document.body.append(rootAll);
  const viewAll = new ReaderView({ contentEl: rootAll } as never, {
    defaultListFilter: 'all',
    cache: { queryMetadata: async () => ({ items: [] }), getArticle: async () => undefined },
    subscriptions: { getSnapshot: () => ({ document: { version: 1, feeds: [feed], folders: [] }, writable: true }), subscribe: () => () => {} },
  });
  await viewAll.onOpen();
  const allBtn = rootAll.querySelector<HTMLButtonElement>('.vfr-filter-actions button:nth-child(1)')!;
  expect(allBtn.textContent).toBe('All articles');
  expect(allBtn.getAttribute('aria-pressed')).toBe('true');
  await viewAll.onClose();
  rootAll.remove();
});

it('applies defaultListFilter to feed and folder clicks in SourcesView', async () => {
  const root = document.createElement('div'); document.body.append(root);
  const state = createReaderUiState();
  const onOpenReader = vi.fn();
  const sources = new SourcesView({ contentEl: root } as never, {
    state, onOpenReader, defaultListFilter: 'today',
    subscriptions: { getSnapshot: () => ({ document: { version: 1, feeds: [feed], folders: [{ id: 'folder-1', title: 'Folder' }] }, writable: true }), subscribe: () => () => {} },
  });
  await sources.onOpen();
  root.querySelector<HTMLButtonElement>('[title="A feed"]')!.click();
  await vi.waitFor(() => expect(onOpenReader).toHaveBeenCalledOnce());
  expect(state.getScope()).toEqual({ kind: 'feed', feedId: feed.id, filter: 'today' });

  root.querySelector<HTMLButtonElement>('[title="Folder"]')!.click();
  await vi.waitFor(() => expect(onOpenReader).toHaveBeenCalledTimes(2));
  expect(state.getScope()).toEqual({ kind: 'folder', folderId: 'folder-1', filter: 'today' });
  await sources.onClose();
  root.remove();
});

describe('Feed vs folder view layout', () => {
  it('renders simple list layout for folder selection and detailed magazine layout for single feed', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const state = createReaderUiState();
    const richItem: ArticleSummary = {
      id: 'rich-1',
      feedId: feed.id,
      title: 'Detailed Article Title',
      publishedAt: '2026-09-24T00:00:00.000Z',
      firstFetchedAt: '2026-09-24T00:00:00.000Z',
      author: 'TechNews Reporter',
      snippet: 'This is the snippet of the article [...]',
      imageUrl: 'https://example.test/thumb.jpg',
    };

    const cache = {
      queryMetadata: vi.fn(async () => ({ items: [richItem] })),
      getArticle: vi.fn(async () => ({ ...richItem, contentHtml: '<p>Content</p>' })),
    };

    const view = new ReaderView({ contentEl: root } as never, {
      state,
      cache,
      subscriptions: {
        getSnapshot: () => ({
          document: {
            version: 1 as const,
            feeds: [feed],
            folders: [{ id: 'folder-1', title: 'Folder' }],
          },
          writable: true,
        }),
        subscribe: () => () => {},
      },
    });

    await view.onOpen();

    // 1. When folder is selected: simple list layout
    state.select({ kind: 'folder', folderId: 'folder-1', filter: 'all' });
    await vi.waitFor(() => expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(1));
    const folderRow = root.querySelector<HTMLElement>('.vfr-article-row')!;
    expect(folderRow.classList.contains('vfr-magazine-row')).toBe(false);
    expect(folderRow.querySelector('.vfr-article-source')).not.toBeNull();
    expect(folderRow.querySelector('.vfr-article-title')).not.toBeNull();
    expect(folderRow.querySelector('.vfr-article-date')).not.toBeNull();
    expect(folderRow.querySelector('.vfr-magazine-thumbnail')).toBeNull();
    expect(folderRow.querySelector('.vfr-magazine-snippet')).toBeNull();
    expect(root.querySelector('.vfr-date-group-header')).toBeNull();

    // 2. When single feed is selected: detailed magazine layout with thumbnail
    state.select({ kind: 'feed', feedId: feed.id, filter: 'all' });
    await vi.waitFor(() => expect(root.querySelector('.vfr-magazine-row')).not.toBeNull());
    const feedRow = root.querySelector<HTMLElement>('.vfr-magazine-row')!;
    expect(feedRow.querySelector('.vfr-magazine-thumbnail img')).not.toBeNull();
    expect(feedRow.querySelector('.vfr-magazine-thumbnail img')?.getAttribute('src')).toBe('https://example.test/thumb.jpg');
    expect(feedRow.querySelector('.vfr-article-title')?.textContent).toBe('Detailed Article Title');
    expect(feedRow.querySelector('.vfr-magazine-author')?.textContent).toContain('TechNews Reporter');
    expect(feedRow.querySelector('.vfr-magazine-snippet')?.textContent).toBe('This is the snippet of the article [...]');
    expect(root.querySelector('.vfr-date-group-header')).not.toBeNull();

    await view.onClose();
    root.remove();
  });

  it('detects saved note state on the toolbar action button and updates on save event', async () => {
    const root = document.createElement('div');
    document.body.append(root);

    const testItem: ArticleSummary = {
      id: 'article-save-test',
      feedId: feed.id,
      title: 'Save Test Article',
      publishedAt: '2026-09-24T00:00:00.000Z',
      firstFetchedAt: '2026-09-24T00:00:00.000Z',
    };

    let isSaved = false;
    const saveListeners = new Set<() => void>();
    const onSaveSubscription = {
      subscribe: (listener: () => void) => {
        saveListeners.add(listener);
        return () => saveListeners.delete(listener);
      },
    };
    const onSaveArticle = vi.fn(async () => {
      isSaved = true;
      for (const listener of saveListeners) listener();
    });

    const cache = {
      queryMetadata: vi.fn(async () => ({ items: [testItem] })),
      getArticle: vi.fn(async () => ({ ...testItem, contentHtml: '<p>Content</p>' })),
    };

    const state = createReaderUiState();
    const view = new ReaderView({ contentEl: root } as never, {
      state,
      cache,
      subscriptions: {
        getSnapshot: () => ({
          document: { version: 1 as const, feeds: [feed], folders: [] },
          writable: true,
        }),
        subscribe: () => () => {},
      },
      isArticleSaved: () => isSaved,
      onSaveSubscription,
      onSaveArticle,
    });

    await view.onOpen();
    state.select({ kind: 'global', filter: 'all' });
    await vi.waitFor(() => expect(root.querySelectorAll('.vfr-article-row')).toHaveLength(1));

    // Open article
    const row = root.querySelector<HTMLElement>('.vfr-article-row')!;
    row.click();
    await vi.waitFor(() => expect(root.querySelector('.vfr-article-actions')).not.toBeNull());

    // 1. Initial unsaved state: title is "Save / open note", not active
    const saveBtn = root.querySelectorAll<HTMLButtonElement>('.vfr-article-actions > button')[0]!;
    expect(saveBtn.getAttribute('title')).toBe('Save / open note');
    expect(saveBtn.classList.contains('is-active')).toBe(false);

    // 2. Click save: onSaveArticle is called, and after completion button becomes active with "Open saved note"
    saveBtn.click();
    await vi.waitFor(() => expect(onSaveArticle).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const updatedBtn = root.querySelectorAll<HTMLButtonElement>('.vfr-article-actions > button')[0]!;
      expect(updatedBtn.getAttribute('title')).toBe('Open saved note');
      expect(updatedBtn.classList.contains('is-active')).toBe(true);
    });

    // 3. Delete / unsave external event notification
    isSaved = false;
    for (const listener of saveListeners) listener();
    await vi.waitFor(() => {
      const updatedBtn = root.querySelectorAll<HTMLButtonElement>('.vfr-article-actions > button')[0]!;
      expect(updatedBtn.getAttribute('title')).toBe('Save / open note');
      expect(updatedBtn.classList.contains('is-active')).toBe(false);
    });

    await view.onClose();
    root.remove();
  });

  it('renders article action buttons in the requested 4-group order with dividers', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const feed = { id: 'f1', title: 'Feed 1', url: 'https://example.com/feed.xml', folderIds: [] };
    const item = {
      id: 'a1', feedId: 'f1', title: 'Order Test Article',
      url: 'https://example.com/order', firstFetchedAt: '2026-09-22T00:00:00.000Z',
    };
    const onCaptureArticle = vi.fn(async () => {});
    const userLists = {
      isFavorite: () => false,
      isReadLater: () => false,
      getReadLaterItem: () => undefined,
      getStoredArticle: () => undefined,
      getFavorites: () => [],
      getReadLater: () => [],
      getError: () => undefined,
      toggleFavorite: vi.fn(async () => true),
      toggleReadLater: vi.fn(async () => true),
      removeReadLater: vi.fn(async () => true),
      subscribe: () => () => {},
    } as unknown as import('../../src/user-lists').UserListsService;
    const view = new ReaderView({ contentEl: root } as never, {
      subscriptions: {
        getSnapshot: () => ({ writable: true, document: { version: 1, feeds: [feed], folders: [] } }),
        subscribe: () => () => {},
      },
      cache: {
        queryMetadata: async () => ({ items: [item] }),
        getArticle: async () => ({ ...item, contentHtml: '<p>Body</p>' }),
      },
      userLists,
      onCaptureArticle,
    });
    try {
      await view.onOpen();
      root.querySelector<HTMLElement>('.vfr-article-row')!.click();
      await vi.waitFor(() => expect(root.querySelector('.vfr-article-actions')).not.toBeNull());
      const bar = root.querySelector('.vfr-article-actions')!;
      const sequence = Array.from(bar.children).map(el =>
        el.classList.contains('vfr-action-divider') ? '|' : el.getAttribute('aria-label'),
      );
      expect(sequence).toEqual([
        'Open original',
        'Copy original URL',
        'Copy Markdown link',
        '|',
        'Save / open note',
        'Capture summary',
        '|',
        'Add to favorites',
        'Add to read later',
        '|',
        'Toggle read / unread',
      ]);
      root.querySelector<HTMLButtonElement>('[aria-label="Capture summary"]')!.click();
      await vi.waitFor(() => expect(onCaptureArticle).toHaveBeenCalledTimes(1));
    } finally {
      await view.onClose();
      root.remove();
    }
  });

  it('renders all articles / unread / read | today / saved / favorite / read later filter buttons and updates scope', async () => {
    const root = document.createElement('div');
    document.body.append(root);

    const state = createReaderUiState();
    const view = new ReaderView({ contentEl: root } as never, {
      state,
      cache: { queryMetadata: async () => ({ items: [] }), getArticle: async () => undefined },
      subscriptions: {
        getSnapshot: () => ({ document: { version: 1 as const, feeds: [feed], folders: [] }, writable: true }),
        subscribe: () => () => {},
      },
      userLists: {
        getFavorites: () => [],
        getReadLater: () => [],
        subscribe: () => () => {},
      } as never,
    });

    await view.onOpen();

    const buttons = root.querySelectorAll<HTMLButtonElement>('.vfr-filter-actions button');
    expect(buttons).toHaveLength(7);

    const buttonTexts = [...buttons].map(b => b.textContent);
    expect(buttonTexts).toEqual([
      'All articles',
      'Unread',
      'Read',
      'Today',
      'Saved',
      'Favorite',
      'Read Later',
    ]);

    const divider = root.querySelector<HTMLElement>('.vfr-filter-divider');
    expect(divider).not.toBeNull();
    expect(divider?.textContent).toBe('|');

    // Click 'Saved' button -> selects global saved
    buttons[4]!.click();
    await Promise.resolve();
    expect(state.getScope()).toEqual({ kind: 'global', filter: 'saved' });

    // Click 'Favorite' button -> selects global favorite
    buttons[5]!.click();
    await Promise.resolve();
    expect(state.getScope()).toEqual({ kind: 'global', filter: 'favorite' });

    // Click 'Read Later' button -> selects global readLater
    buttons[6]!.click();
    await Promise.resolve();
    expect(state.getScope()).toEqual({ kind: 'global', filter: 'readLater' });

    // Click 'Today' button -> selects global today
    buttons[3]!.click();
    await Promise.resolve();
    expect(state.getScope()).toEqual({ kind: 'global', filter: 'today' });

    // Click 'Unread' button -> selects global unread
    buttons[1]!.click();
    await Promise.resolve();
    expect(state.getScope()).toEqual({ kind: 'global', filter: 'unread' });

    await view.onClose();
    root.remove();
  });
});
