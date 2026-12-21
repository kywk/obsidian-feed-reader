import { t, getLocale } from '../i18n';
import { ItemView, MarkdownRenderer, Notice, WorkspaceLeaf, setIcon } from 'obsidian';
import type {
  Article,
  ArticleFilter,
  ArticleSummary,
  FeedReadState,
  FeedSource,
  ListFilter,
  ReadLaterItem,
  ReadLaterKind,
  ReadLaterStatus,
  SubscriptionDocument,
} from '../domain/models';
import type { ArticleCache } from '../cache';
import { effectiveArticleTimestamp, isArticleRead, type ReadStateService } from '../read-state';
import type { SubscriptionService } from '../subscriptions';
import { sanitizeArticleFragment } from './content';
import { articleMarkdownLink } from './links';
import { isExternalReadLaterItem, type UserListsService } from '../user-lists';
import type { ArticleSaveService } from '../save';
import { matchesFilterRules, type ArticleFilterRule } from '../feeds/filter';

export const SOURCES_VIEW = 'vault-feed-reader-sources';
export const READER_VIEW = 'vault-feed-reader-articles';
const PAGE_SIZE = 50;

export type ReaderScope =
  | { kind: 'global'; filter: ArticleFilter }
  | { kind: 'feed'; feedId: string; filter: ListFilter }
  | { kind: 'folder'; folderId: string; filter: ListFilter };

export interface ReaderScopeBatchRequest { scope: ReaderScope; before: Date; all?: boolean; }

export interface ReaderViewDependencies {
  subscriptions?: Pick<SubscriptionService, 'getSnapshot' | 'subscribe'>;
  cache?: Pick<ArticleCache, 'queryMetadata' | 'getArticle'>;
  readState?: Pick<ReadStateService, 'load' | 'markRead' | 'markUnread' | 'markAllRead' | 'subscribe'>;
  userLists?: UserListsService;
  saveService?: Pick<ArticleSaveService, 'subscribe' | 'findSaved' | 'isSaved'>;
  isArticleSaved?: (feedId: string, articleId: string) => boolean;
  onSaveSubscription?: { subscribe: (listener: () => void) => () => void };
  /** Supplies saved-note metadata, including notes whose cache entry has expired. */
  getSavedArticles?: () => Promise<readonly ArticleSummary[]>;
  /** Save or reveal the note for this article. */
  onSaveArticle?: (article: Article) => Promise<void> | void;
  /** Summarize this article with AI and append it to the current week's capture note. */
  onCaptureArticle?: (article: Article) => Promise<void> | void;
  onOpenSavedArticle?: (summary: ArticleSummary) => Promise<void> | void;
  onManageSubscriptions?: () => void;
  onOpenReader?: () => Promise<void> | void;
  onRefresh?: (sources: readonly FeedSource[]) => Promise<void> | void;
  /** Per-source refresh errors supplied by FeedRefreshService's UI adapter. */
  getFeedErrors?: () => ReadonlyMap<string, string>;
  /** Mark every matching item in this scope read; T5 can page cache metadata safely. */
  onMarkScopeRead?: (request: ReaderScopeBatchRequest) => Promise<void> | void;
  markReadOnNavigate?: boolean;
  defaultListFilter?: ListFilter;
  getFilterRules?: () => readonly ArticleFilterRule[];
  state?: ReaderUiState;
}

type ScopeListener = (scope: ReaderScope) => void;

/** Shared by the two Obsidian leaves so a source click changes the reader. */
export class ReaderUiState {
  private scope: ReaderScope;
  private readonly listeners = new Set<ScopeListener>();
  private readonly batchListeners = new Set<() => void>();
  constructor(initialScope: ReaderScope = { kind: 'global', filter: 'unread' }) {
    this.scope = initialScope;
  }
  getScope(): ReaderScope { return this.scope; }
  select(scope: ReaderScope): void {
    this.scope = scope;
    for (const listener of this.listeners) listener(scope);
  }
  subscribe(listener: ScopeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  requestMarkAllRead(): void { for (const listener of this.batchListeners) listener(); }
  onMarkAllRead(listener: () => void): () => void {
    this.batchListeners.add(listener);
    return () => this.batchListeners.delete(listener);
  }
}

export function createReaderUiState(initialScopeOrFilter?: ReaderScope | ListFilter): ReaderUiState {
  if (!initialScopeOrFilter) return new ReaderUiState({ kind: 'global', filter: 'unread' });
  if (typeof initialScopeOrFilter === 'string') return new ReaderUiState({ kind: 'global', filter: initialScopeOrFilter });
  return new ReaderUiState(initialScopeOrFilter);
}

export class SourcesView extends ItemView {
  private readonly state: ReaderUiState;
  private cleanups: (() => void)[] = [];
  private collapsed = new Set<string>();
  private counts = new Map<string, number>();
  private generation = 0;
  private closed = true;
  constructor(leaf: WorkspaceLeaf, private readonly dependencies: ReaderViewDependencies = {}) {
    super(leaf); this.state = dependencies.state ?? createReaderUiState(dependencies.defaultListFilter);
  }
  getViewType(): string { return SOURCES_VIEW; }
  getDisplayText(): string { return t("RSS sources"); }
  getIcon(): string { return 'rss'; }
  async onOpen(): Promise<void> {
    this.closed = false;
    this.cleanups = [this.state.subscribe(() => this.updateSelection())];
    const subscriptions = this.dependencies.subscriptions?.subscribe(() => this.refresh());
    const states = this.dependencies.readState?.subscribe((feedId, result) => {
      if (!this.closed) void this.updateSingleFeedCount(feedId, this.generation, result);
    });
    const userLists = this.dependencies.userLists?.subscribe(() => {
      if (!this.closed) this.updateUserListCounts();
    });
    if (subscriptions) this.cleanups.push(subscriptions);
    if (states) this.cleanups.push(states);
    if (userLists) this.cleanups.push(userLists);
    this.refresh();
  }
  async onClose(): Promise<void> { this.closed = true; ++this.generation; this.cleanups.forEach(fn => fn()); this.cleanups = []; }
  refresh(): void {
    if (this.closed) return;
    this.render();
    void this.updateCounts(++this.generation);
  }
  private async countFeedUnread(
    feedId: string,
    generation: number,
    preloaded?: { ok: boolean; state: FeedReadState },
  ): Promise<number | undefined> {
    const { cache, readState } = this.dependencies;
    if (!cache || !readState) return undefined;
    const result = preloaded ?? await readState.load(feedId);
    if (!result.ok) return undefined;
    let cursor: string | undefined, count = 0;
    do {
      if (generation !== this.generation || this.closed) return undefined;
      const page = await cache.queryMetadata({ feedId, limit: 500, cursor });
      for (const article of page.items) {
        if (!isArticleRead(result.state, article)) count += 1;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return count;
  }
  private renderCountBadges(): void {
    for (const badge of this.contentEl.querySelectorAll<HTMLElement>('[data-count-feeds]')) {
      const ids = JSON.parse(badge.dataset.countFeeds!) as string[];
      const known = ids.every(id => this.counts.has(id));
      badge.textContent = known ? String(ids.reduce((sum, id) => sum + this.counts.get(id)!, 0)) : '';
    }
  }
  private async updateSingleFeedCount(
    feedId: string,
    generation: number,
    preloaded?: { ok: boolean; state: FeedReadState },
  ): Promise<void> {
    const { subscriptions } = this.dependencies;
    if (!subscriptions) return;
    if (!subscriptions.getSnapshot().document.feeds.some(feed => feed.id === feedId)) return;
    try {
      const count = await this.countFeedUnread(feedId, generation, preloaded);
      if (count === undefined || generation !== this.generation || this.closed) return;
      this.counts.set(feedId, count);
      this.renderCountBadges();
    } catch { /* Counts are supplementary; source errors remain visible. */ }
  }
  private async updateCounts(generation: number): Promise<void> {
    const { cache, readState, subscriptions } = this.dependencies;
    if (!cache || !readState || !subscriptions) return;
    const feeds = subscriptions.getSnapshot().document.feeds;
    const counts = new Map<string, number>();
    try {
      for (const feed of feeds) {
        const count = await this.countFeedUnread(feed.id, generation);
        if (generation !== this.generation || this.closed) return;
        if (count !== undefined) counts.set(feed.id, count);
      }
      if (generation !== this.generation || this.closed) return;
      this.counts = counts;
      this.renderCountBadges();
    } catch { /* Counts are supplementary; source errors remain visible. */ }
  }
  private updateUserListCounts(): void {
    for (const button of this.contentEl.querySelectorAll<HTMLElement>('[data-user-list-count]')) {
      const kind = button.dataset.userListCount;
      const count = kind === 'favorite'
        ? (this.dependencies.userLists?.getFavorites().length ?? 0)
        : (this.dependencies.userLists?.getReadLater().length ?? 0);
      const existing = button.querySelector<HTMLElement>('.vfr-unread-count');
      if (count > 0) {
        if (existing) existing.textContent = String(count);
        else button.createSpan({ cls: 'vfr-unread-count', text: String(count) });
      } else {
        existing?.remove();
      }
    }
  }
  private getDefaultListFilter(): ListFilter {
    return this.dependencies.defaultListFilter ?? 'unread';
  }
  private render(): void {
    const snapshot = this.dependencies.subscriptions?.getSnapshot();
    this.contentEl.empty();
    const root = this.contentEl.createDiv({ cls: 'vfr-sources' });
    const header = root.createDiv({ cls: 'vfr-sidebar-header' });
    setIcon(header.createSpan({ cls: 'vfr-nav-icon' }), 'rss');
    header.createSpan({ text: t("Feed Reader"), cls: 'vfr-sidebar-title' });
    const nav = root.createDiv({ cls: 'vfr-navigation', attr: { 'aria-label': t("Reader navigation") } });
    for (const [filter, icon] of [['today', 'calendar-days'], ['saved', 'bookmark'], ['favorite', 'star'], ['readLater', 'clock']] as const) {
      const button = this.row(nav, labelForFilter(filter), icon, { kind: 'global', filter });
      if (filter === 'favorite' || filter === 'readLater') {
        button.dataset.userListCount = filter;
      }
    }
    this.updateUserListCounts();
    const feedHeading = root.createDiv({ cls: 'vfr-feeds-heading' });
    feedHeading.createSpan({ cls: 'vfr-section-label', text: t('Feeds') });
    const actions = feedHeading.createDiv({ cls: 'vfr-sidebar-tools' });
    this.action(actions, t("Manage sources"), 'list-plus', () => this.dependencies.onManageSubscriptions?.(), true);
    this.action(actions, t("Refresh"), 'refresh-cw', () => this.dependencies.onRefresh?.(snapshot?.document.feeds ?? []), true);
    this.action(actions, t("Mark scope read"), 'check-check', () => this.state.requestMarkAllRead(), true);
    if (!snapshot) { root.createEl('p', { text: t("Reader services are not available yet.") }); return; }
    if (snapshot.error) root.createEl('p', { cls: 'vfr-error', text: snapshot.error.message });
    if (!snapshot.document.feeds.length) root.createEl('p', { cls: 'vfr-empty-sources', text: t("Add your first source to start reading.") });
    const defaultFilter = this.getDefaultListFilter();
    for (const folder of snapshot.document.folders) {
      const feeds = snapshot.document.feeds.filter(feed => feed.folderIds.includes(folder.id));
      const section = root.createDiv({ cls: 'vfr-folder' });
      const heading = section.createDiv({ cls: 'vfr-folder-heading' });
      const collapsed = this.collapsed.has(folder.id);
      const toggle = heading.createEl('button', { cls: 'vfr-folder-toggle clickable-icon', attr: { 'aria-label': t('Toggle {title}', { title: folder.title }), 'aria-expanded': String(!collapsed) } });
      setIcon(toggle, collapsed ? 'chevron-right' : 'chevron-down');
      const children = section.createDiv({ cls: 'vfr-folder-children' });
      children.hidden = collapsed;
      toggle.addEventListener('click', () => {
        children.hidden = !children.hidden;
        if (children.hidden) this.collapsed.add(folder.id); else this.collapsed.delete(folder.id);
        toggle.setAttribute('aria-expanded', String(!children.hidden));
        setIcon(toggle, children.hidden ? 'chevron-right' : 'chevron-down');
      });
      this.row(heading, folder.title, undefined, { kind: 'folder', folderId: folder.id, filter: defaultFilter }, feeds.map(feed => feed.id));
      feeds.forEach(feed => this.feedRow(children, feed));
    }
    const unfiled = snapshot.document.feeds.filter(feed => !feed.folderIds.length);
    if (unfiled.length) {
      root.createDiv({ cls: 'vfr-section-label', text: t("Unfiled") });
      unfiled.forEach(feed => this.feedRow(root, feed));
    }
    this.updateSelection();
  }
  private feedRow(parent: HTMLElement, feed: FeedSource): void {
    const button = this.row(parent, feed.title, 'rss', { kind: 'feed', feedId: feed.id, filter: this.getDefaultListFilter() }, [feed.id]);
    const error = this.dependencies.getFeedErrors?.().get(feed.id);
    if (error) {
      button.title = `${feed.title}: ${error}`;
      setIcon(button.createSpan({ cls: 'vfr-error vfr-nav-icon', attr: { 'aria-label': error } }), 'circle-alert');
    }
  }
  private row(parent: HTMLElement, title: string, icon: string | undefined, scope: ReaderScope, feedIds?: string[]): HTMLButtonElement {
    const button = this.action(parent, title, icon, async () => {
      this.state.select(scope);
      await this.dependencies.onOpenReader?.();
    });
    button.dataset.scope = JSON.stringify(scope);
    if (feedIds) button.createSpan({ cls: 'vfr-unread-count', text: feedIds.every(id => this.counts.has(id)) ? String(feedIds.reduce((sum, id) => sum + this.counts.get(id)!, 0)) : '', attr: { 'data-count-feeds': JSON.stringify(feedIds), 'aria-label': 'Unread articles' } });
    return button;
  }
  private action(parent: HTMLElement, title: string, icon: string | undefined, click: () => unknown, iconOnly = false): HTMLButtonElement {
    const button = parent.createEl('button', { cls: iconOnly ? 'vfr-sidebar-action clickable-icon' : 'vfr-nav-row tree-item-self', attr: { title, 'aria-label': title } });
    if (icon) setIcon(button.createSpan({ cls: 'vfr-nav-icon' }), icon);
    if (!iconOnly) button.createSpan({ cls: 'vfr-nav-label tree-item-inner', text: title });
    button.addEventListener('click', () => { void Promise.resolve().then(click).catch(error => new Notice(message(error))); });
    return button;
  }
  private updateSelection(): void {
    const current = this.state.getScope();
    for (const button of this.contentEl.querySelectorAll<HTMLElement>('[data-scope]')) {
      const scope = JSON.parse(button.dataset.scope!) as ReaderScope;
      const selected = scope.kind === current.kind && (scope.kind === 'global' ? scope.filter === current.filter : scope.kind === 'feed' ? current.kind === 'feed' && scope.feedId === current.feedId : current.kind === 'folder' && scope.folderId === current.folderId);
      button.classList.toggle('is-active', selected);
      if (selected) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    }
  }
}

export class ReaderView extends ItemView {
  private readonly state: ReaderUiState;
  private closed = true;
  private root?: HTMLElement;
  private listEl?: HTMLElement;
  private articleEl?: HTMLElement;
  private backToTop?: HTMLButtonElement;
  private readonly updateBackToTop = (): void => {
    if (this.backToTop) this.backToTop.hidden = !this.openedKey || !this.articleEl || this.articleEl.hidden || this.articleEl.scrollTop < 240;
  };
  private search?: HTMLInputElement;
  private readerScope: ReaderScope;
  private summaries: ArticleSummary[] = [];
  private nextCursor?: string;
  private selectedIndex = -1;
  private openedKey?: string;
  private composing = false;
  private loading = false;
  private loadGeneration = 0;
  private query = '';
  private listScroll = 0;
  private pageHistory: { items: ArticleSummary[]; nextCursor?: string }[] = [];
  private navigationQueue = Promise.resolve();
  private stateError?: string;
  private states = new Map<string, FeedReadState>();
  private currentArticle?: Article;
  private unsubscribeScope?: () => void;
  private unsubscribeStates?: () => void;
  private unsubscribeSubscriptions?: () => void;
  private unsubscribeBatch?: () => void;
  private unsubscribeUserLists?: () => void;
  private unsubscribeSave?: () => void;

  constructor(leaf: WorkspaceLeaf, private readonly dependencies: ReaderViewDependencies = {}) {
    super(leaf);
    this.state = dependencies.state ?? createReaderUiState(dependencies.defaultListFilter);
    this.readerScope = this.state.getScope();
  }
  getViewType(): string { return READER_VIEW; }
  getDisplayText(): string { return t("RSS reader"); }
  getIcon(): string { return 'rss'; }
  async onOpen(): Promise<void> {
    this.closed = false;
    this.contentEl.empty();
    this.root = this.contentEl.createDiv({ cls: 'vfr-reader', attr: { tabindex: '0', 'aria-label': t("RSS reader") } });
    this.listEl = this.root.createDiv({ cls: 'vfr-list' });
    this.articleEl = this.root.createDiv({ cls: 'vfr-content' });
    this.backToTop = this.root.createEl('button', { cls: 'vfr-back-to-top clickable-icon', attr: { title: t('Back to top'), 'aria-label': t('Back to top') } });
    this.backToTop.hidden = true;
    setIcon(this.backToTop, 'arrow-up');
    this.backToTop.addEventListener('click', () => {
      if (this.articleEl) this.articleEl.scrollTop = 0;
      this.updateBackToTop();
      this.root?.focus();
    });
    this.articleEl.addEventListener('scroll', this.updateBackToTop, { passive: true });
    this.root.addEventListener('keydown', event => void this.onKeyDown(event).catch(error => this.showError(error)));
    this.root.addEventListener('compositionstart', () => { this.composing = true; });
    this.root.addEventListener('compositionend', () => { this.composing = false; });
    this.unsubscribeScope = this.state.subscribe(scope => { this.root?.focus(); void this.applyScope(scope); });
    this.unsubscribeBatch = this.state.onMarkAllRead(() => void this.markScopeRead().catch(error => this.showError(error)));
    this.unsubscribeStates = this.dependencies.readState?.subscribe((feedId, result) => {
      if (this.closed) return;
      this.states.set(feedId, result.state);
      this.stateError = result.ok ? undefined : result.error.message;
      this.renderList(); // A read item remains in an already-visible unread list.
    });
    this.unsubscribeSubscriptions = this.dependencies.subscriptions?.subscribe(() => void this.refresh());
    this.unsubscribeUserLists = this.dependencies.userLists?.subscribe(() => {
      if (this.closed) return;
      const filter = scopeFilter(this.readerScope);
      if (filter === 'readLater' || filter === 'favorite') {
        void this.refresh();
      } else {
        this.renderList();
      }
      if (this.currentArticle && this.openedKey === articleKey(this.currentArticle)) {
        const updatedLater = this.dependencies.userLists?.getReadLaterItem(
          this.currentArticle.feedId,
          this.currentArticle.id,
        );
        if (updatedLater && isExternalReadLaterItem(updatedLater)) {
          this.currentArticle = readLaterItemToArticle(updatedLater);
          this.renderArticle(this.currentArticle, updatedLater);
        } else {
          this.renderArticle(this.currentArticle);
        }
      }
    });
    this.unsubscribeSave = (this.dependencies.saveService?.subscribe ?? this.dependencies.onSaveSubscription?.subscribe)?.(() => {
      if (this.closed) return;
      if (scopeFilter(this.readerScope) === 'saved') {
        void this.refresh();
      }
      if (this.currentArticle && this.openedKey === articleKey(this.currentArticle)) {
        this.renderArticle(this.currentArticle);
      }
    });
    await this.applyScope(this.readerScope);
  }
  async onClose(): Promise<void> {
    this.closed = true;
    ++this.loadGeneration; this.openedKey = undefined; this.currentArticle = undefined;
    this.articleEl?.removeEventListener('scroll', this.updateBackToTop);
    this.backToTop?.remove(); this.backToTop = undefined;
    this.root = undefined; this.listEl = undefined; this.articleEl = undefined;
    this.unsubscribeScope?.(); this.unsubscribeBatch?.(); this.unsubscribeStates?.(); this.unsubscribeSubscriptions?.(); this.unsubscribeUserLists?.(); this.unsubscribeSave?.();
  }
  private async applyScope(scope: ReaderScope): Promise<void> {
    const generation = ++this.loadGeneration;
    this.readerScope = scope; this.selectedIndex = -1; this.openedKey = undefined; this.currentArticle = undefined; this.nextCursor = undefined; this.summaries = [];
    this.pageHistory = []; this.listScroll = 0; this.showList(false);
    this.renderArticlePlaceholder('Choose an article');
    await this.loadPage(undefined, generation);
  }
  private async loadPage(cursor?: string, generation = ++this.loadGeneration): Promise<void> {
    if (!this.dependencies.cache || !this.dependencies.subscriptions) return this.renderUnavailable();
    const scope = this.readerScope, query = this.query, normalizedQuery = query.toLocaleLowerCase();
    this.loading = true; this.renderList();
    try {
      if (scopeFilter(scope) === 'saved') {
        const saved = await this.dependencies.getSavedArticles?.() ?? [];
        const all = normalizedQuery ? saved.filter(article => article.title.toLocaleLowerCase().includes(normalizedQuery)) : saved;
        const offset = cursor?.startsWith('saved:') ? Number(cursor.slice(6)) : 0;
        if (generation !== this.loadGeneration) return;
        this.summaries = [...all].slice(offset, offset + PAGE_SIZE); this.nextCursor = offset + PAGE_SIZE < all.length ? `saved:${offset + PAGE_SIZE}` : undefined;
      } else if (scopeFilter(scope) === 'favorite') {
        const favs = this.dependencies.userLists?.getFavorites() ?? [];
        const all = normalizedQuery ? favs.filter(article => article.title.toLocaleLowerCase().includes(normalizedQuery)) : favs;
        const offset = cursor?.startsWith('favorite:') ? Number(cursor.slice(9)) : 0;
        if (generation !== this.loadGeneration) return;
        this.summaries = [...all].slice(offset, offset + PAGE_SIZE); this.nextCursor = offset + PAGE_SIZE < all.length ? `favorite:${offset + PAGE_SIZE}` : undefined;
      } else if (scopeFilter(scope) === 'readLater') {
        const later = this.dependencies.userLists?.getReadLater() ?? [];
        const all = normalizedQuery ? later.filter(item => matchesReadLaterQuery(item, normalizedQuery)) : later;
        const offset = cursor?.startsWith('readLater:') ? Number(cursor.slice(10)) : 0;
        if (generation !== this.loadGeneration) return;
        this.summaries = [...all].slice(offset, offset + PAGE_SIZE); this.nextCursor = offset + PAGE_SIZE < all.length ? `readLater:${offset + PAGE_SIZE}` : undefined;
      } else {
        const feedIds = this.scopeFeedIds(this.dependencies.subscriptions.getSnapshot().document, scope);
        await this.loadStates(feedIds);
        const result = await this.collectMatchingPage(feedIds, cursor, scope, query);
        if (generation !== this.loadGeneration) return;
        this.summaries = result.items; this.nextCursor = result.nextCursor;
      }
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      this.summaries = []; this.nextCursor = undefined; this.renderList(message(error)); return;
    }
    finally { if (generation === this.loadGeneration) this.loading = false; }
    if (generation !== this.loadGeneration) return;
    this.renderList();
  }
  private async collectMatchingPage(feedIds: readonly string[], cursor: string | undefined, scope: ReaderScope, query: string): Promise<{ items: ArticleSummary[]; nextCursor?: string }> {
    const matches: ArticleSummary[] = [], seen = new Set<string>();
    const normalizedQuery = query.toLocaleLowerCase();
    const predicate = (summary: ArticleSummary): boolean => this.matches(summary, scope, query, normalizedQuery);
    let next = cursor;
    do {
      const page = await this.dependencies.cache!.queryMetadata({
        feedIds,
        limit: PAGE_SIZE - matches.length,
        ...(next ? { cursor: next } : {}),
        predicate,
      });
      next = page.nextCursor;
      for (const summary of page.items) if (!seen.has(articleKey(summary)) && predicate(summary)) {
        seen.add(articleKey(summary)); matches.push(summary); if (matches.length === PAGE_SIZE) break;
      }
    } while (next && matches.length < PAGE_SIZE);
    return { items: matches, ...(next ? { nextCursor: next } : {}) };
  }
  private scopeFeedIds(document: SubscriptionDocument, scope: ReaderScope): string[] {
    if (scope.kind === 'feed') return document.feeds.some(feed => feed.id === scope.feedId) ? [scope.feedId] : [];
    if (scope.kind === 'folder') return [...new Set(document.feeds.filter(feed => feed.folderIds.includes(scope.folderId)).map(feed => feed.id))];
    return document.feeds.map(feed => feed.id);
  }
  private async loadStates(feedIds: readonly string[]): Promise<void> {
    if (!this.dependencies.readState) return;
    const loaded = await Promise.all(feedIds.map(feedId => this.dependencies.readState!.load(feedId)));
    for (const result of loaded) {
      this.states.set(result.state.feedId, result.state);
      if (!result.ok) this.stateError = result.error.message;
    }
  }
  private matches(article: ArticleSummary, scope: ReaderScope, query: string, normalizedQuery = query.toLocaleLowerCase()): boolean {
    const rules = this.dependencies.getFilterRules?.() ?? [];
    if (rules.length && !matchesFilterRules(article, rules)) return false;
    const filter = scopeFilter(scope), state = this.states.get(article.feedId);
    const statusMatch = filter === 'read' ? (state ? isArticleRead(state, article) : false)
      : filter === 'unread' ? (state ? !isArticleRead(state, article) : true)
        : filter === 'today' ? isToday(article) : true;
    if (!statusMatch) return false;
    if (!normalizedQuery) return true;
    return article.title.toLocaleLowerCase().includes(normalizedQuery);
  }
  private renderList(error?: string): void {
    const list = this.listEl; if (!list) return;
    const active = document.activeElement;
    const restoreSearch = active === this.search;
    const restoreRow = active instanceof HTMLElement && active.classList.contains('vfr-article-row');
    const restoreRoot = active === this.root;
    const start = restoreSearch && this.search ? this.search.selectionStart : undefined;
    const end = restoreSearch && this.search ? this.search.selectionEnd : undefined;
    const scroll = list.scrollTop;
    list.empty();
    const heading = list.createDiv({ cls: 'vfr-list-heading' });
    heading.createEl('h1', { text: this.scopeLabel() });
    heading.createEl('p', { cls: 'vfr-list-description', text: t("Choose an article to read · j / k to navigate") });
    const filters = list.createDiv({ cls: 'vfr-filter-actions' });
    const statusFilters: ArticleFilter[] = ['all', 'unread', 'read'];
    const scopeFilters: ArticleFilter[] = ['today', 'saved', 'favorite', 'readLater'];

    for (const filter of statusFilters) {
      const button = filters.createEl('button', { text: labelForFilter(filter) });
      button.setAttribute('aria-pressed', String(this.readerScope.filter === filter));
      button.addEventListener('click', () => this.setScopeFilter(filter));
    }
    filters.createSpan({ cls: 'vfr-filter-divider', text: '|', attr: { 'aria-hidden': 'true' } });
    for (const filter of scopeFilters) {
      const button = filters.createEl('button', { text: labelForFilter(filter) });
      button.setAttribute('aria-pressed', String(this.readerScope.filter === filter));
      button.addEventListener('click', () => this.setScopeFilter(filter));
    }
    const search = list.createEl('input', { type: 'search', placeholder: t("Search titles"), cls: 'vfr-search' });
    search.value = this.search?.value ?? '';
    search.addEventListener('input', () => { this.query = search.value; void this.applyScope(this.readerScope); }); this.search = search;
    const more = list.createEl('details', { cls: 'vfr-batch-menu' });
    more.createEl('summary', { text: t("Reading actions") });
    const actions = more.createDiv({ cls: 'vfr-list-actions' });
    const batch = actions.createEl('button', { text: t("Mark scope read") }); batch.addEventListener('click', () => void this.markScopeRead().catch(error => this.showError(error)));
    const date = actions.createEl('input', { type: 'date', attr: { 'aria-label': t("Mark articles before local date") } });
    const before = actions.createEl('button', { text: t("Mark before date") });
    before.addEventListener('click', () => {
      if (!date.value) { this.showError(t("Choose a local cutoff date")); return; }
      const cutoff = new Date(`${date.value}T00:00:00`);
      void this.markScopeRead(cutoff).catch(error => this.showError(error));
    });
    actions.createEl('small', { text: t("Applies to the entire source, folder, or global scope, regardless of search and filter. Date excludes that local day.") });
    const refresh = actions.createEl('button', { text: t("Refresh") });
    refresh.addEventListener('click', () => void this.refreshFromSource().catch(error => this.showError(error)));
    if (error ?? this.stateError) list.createEl('p', { cls: 'vfr-error', text: error ?? this.stateError! });
    if (scopeFilter(this.readerScope) === 'readLater') {
      const readLaterError = this.dependencies.userLists?.getError?.('read-later');
      if (readLaterError) {
        list.createEl('p', { cls: 'vfr-error', text: `${readLaterError.path}: ${readLaterError.message}` });
      }
    }
    if (this.loading) list.createEl('p', { text: t("Loading articles…") });
    this.renderRows(search.value);
    list.scrollTop = scroll;
    if (restoreSearch) { search.focus(); search.setSelectionRange(start ?? search.value.length, end ?? search.value.length); }
    else if (restoreRow) this.listEl?.querySelector<HTMLElement>('.is-selected')?.focus();
    else if (restoreRoot) this.root?.focus();
  }
  private renderRows(query: string): void {
    const list = this.listEl; if (!list) return;
    list.querySelector('.vfr-rows')?.remove(); list.querySelector('.vfr-page-controls')?.remove();
    const isDetailedView = this.readerScope.kind === 'feed';
    const rows = list.createDiv({
      cls: `vfr-rows${isDetailedView ? ' vfr-magazine-view' : ''}`,
      attr: { role: 'listbox', 'aria-label': t("Articles") }
    });
    const visible = this.summaries.slice(0, PAGE_SIZE);
    if (!visible.length && !this.loading) rows.createEl('p', { text: t("No articles match this view.") });

    if (isDetailedView) {
      let lastDateGroup: string | undefined;
      for (const [index, summary] of visible.entries()) {
        const groupLabel = formatGroupDate(summary);
        if (groupLabel && groupLabel !== lastDateGroup) {
          lastDateGroup = groupLabel;
          rows.createDiv({
            cls: 'vfr-date-group-header',
            text: groupLabel,
            attr: { 'aria-hidden': 'true' }
          });
        }

        const row = rows.createEl('button', {
          cls: `vfr-article-row vfr-magazine-row${index === this.selectedIndex ? ' is-selected' : ''}`,
          attr: { role: 'option', 'aria-selected': String(index === this.selectedIndex) }
        });
        if (!this.articleRead(summary)) row.addClass('is-unread');

        if (summary.imageUrl) {
          const thumb = row.createDiv({ cls: 'vfr-magazine-thumbnail' });
          const img = thumb.createEl('img', {
            attr: {
              src: summary.imageUrl,
              alt: summary.title || '',
              loading: 'lazy',
              referrerpolicy: 'no-referrer',
            }
          });
          img.addEventListener('error', () => { thumb.remove(); });
        }

        const details = row.createDiv({ cls: 'vfr-magazine-details' });
        details.createDiv({ cls: 'vfr-article-title', text: summary.title || t("Untitled article") });

        const meta = details.createDiv({ cls: 'vfr-magazine-meta' });
        const relTime = formatRelativeTime(summary);
        if (summary.author) {
          meta.createSpan({ cls: 'vfr-magazine-author', text: `by ${summary.author}` });
          if (relTime) {
            meta.createSpan({ cls: 'vfr-magazine-meta-sep', text: ' / ' });
            meta.createSpan({ cls: 'vfr-magazine-time', text: relTime });
          }
        } else if (relTime) {
          meta.createSpan({ cls: 'vfr-magazine-time', text: relTime });
        }

        if (summary.snippet) {
          details.createDiv({ cls: 'vfr-magazine-snippet', text: summary.snippet });
        }

        row.addEventListener('click', () => {
          this.selectedIndex = index;
          void this.openSelected().catch(error => this.showError(error));
        });
      }
    } else {
      const feeds = this.dependencies.subscriptions?.getSnapshot().document.feeds ?? [];
      const feedTitleById = new Map(feeds.map(feed => [feed.id, feed.title]));
      const fallbackTitle = t("Saved article");
      const untitledTitle = t("Untitled article");
      const inReadLater = scopeFilter(this.readerScope) === 'readLater';
      for (const [index, summary] of visible.entries()) {
        const laterItem = inReadLater && isReadLaterItem(summary) ? summary : undefined;
        const row = rows.createEl('button', {
          cls: `vfr-article-row${laterItem ? ' vfr-read-later-row' : ''}${index === this.selectedIndex ? ' is-selected' : ''}`,
          attr: { role: 'option', 'aria-selected': String(index === this.selectedIndex) },
        });
        const sourceText = laterItem
          ? formatReadLaterSourceLabel(laterItem, feedTitleById)
          : (feedTitleById.get(summary.feedId) ?? fallbackTitle);
        row.createSpan({ cls: 'vfr-article-source', text: sourceText });
        if (laterItem) {
          const mainCell = row.createSpan({ cls: 'vfr-read-later-main' });
          const titleLine = mainCell.createSpan({ cls: 'vfr-read-later-title-line' });
          titleLine.createSpan({ cls: 'vfr-article-title', text: summary.title || untitledTitle });
          titleLine.createSpan({ cls: 'vfr-rl-badge vfr-rl-kind', text: labelForReadLaterKind(laterItem.kind) });
          if (laterItem.status && laterItem.status !== 'unread') {
            titleLine.createSpan({
              cls: `vfr-rl-badge vfr-rl-status is-${laterItem.status}`,
              text: labelForReadLaterStatus(laterItem.status),
            });
          }
          if (laterItem.tags?.length || laterItem.note) {
            const extraLine = mainCell.createSpan({ cls: 'vfr-read-later-extra' });
            if (laterItem.tags?.length) {
              const tagsWrap = extraLine.createSpan({ cls: 'vfr-rl-tags' });
              for (const tag of laterItem.tags) {
                tagsWrap.createSpan({ cls: 'vfr-rl-tag', text: `#${tag}` });
              }
            }
            if (laterItem.note) {
              extraLine.createSpan({ cls: 'vfr-rl-note-preview', text: laterItem.note });
            }
          }
        } else {
          row.createSpan({ cls: 'vfr-article-title', text: summary.title || untitledTitle });
        }
        row.createSpan({ cls: 'vfr-article-date', text: formatDate(summary) });
        const unread = laterItem && isExternalReadLaterItem(laterItem)
          ? laterItem.status === 'unread'
          : !this.articleRead(summary);
        if (unread) row.addClass('is-unread');
        row.addEventListener('click', () => { this.selectedIndex = index; void this.openSelected().catch(error => this.showError(error)); });
      }
    }
    if (this.nextCursor || this.pageHistory.length) {
      const controls = list.createDiv({ cls: 'vfr-page-controls' });
      if (this.pageHistory.length) {
        const previous = controls.createEl('button', { text: t("Previous page") });
        previous.addEventListener('click', () => void this.changePage(-1));
      }
      if (this.nextCursor) {
        const next = controls.createEl('button', { text: t("Next 50 articles") });
        next.addEventListener('click', () => void this.changePage(1));
      }
    }
  }
  private scopeLabel(): string {
    const doc = this.dependencies.subscriptions?.getSnapshot().document, scope = this.readerScope;
    return scope.kind === 'feed' ? doc?.feeds.find(feed => feed.id === scope.feedId)?.title ?? t("Source articles")
      : scope.kind === 'folder' ? doc?.folders.find(folder => folder.id === scope.folderId)?.title ?? t("Folder articles") : labelForFilter(scope.filter);
  }
  private showList(focus = true): void {
    this.openedKey = undefined;
    this.currentArticle = undefined;
    this.updateBackToTop();
    if (this.listEl) { this.listEl.hidden = false; this.listEl.scrollTop = this.listScroll; }
    if (this.articleEl) this.articleEl.hidden = true;
    if (focus) (this.listEl?.querySelector<HTMLElement>('.is-selected') ?? this.root)?.focus();
  }
  private showArticle(): void {
    if (this.listEl && !this.listEl.hidden) this.listScroll = this.listEl.scrollTop;
    if (this.listEl) this.listEl.hidden = true;
    if (this.articleEl) { this.articleEl.hidden = false; this.articleEl.scrollTop = 0; }
    this.updateBackToTop();
    this.root?.focus();
  }
  private async changePage(direction: number): Promise<void> {
    if (this.loading) return;
    if (direction > 0 && this.nextCursor) {
      this.pageHistory.push({ items: this.summaries, nextCursor: this.nextCursor });
      await this.loadPage(this.nextCursor);
    } else if (direction < 0 && this.pageHistory.length) {
      const page = this.pageHistory.pop()!;
      this.summaries = page.items; this.nextCursor = page.nextCursor;
    } else return;
    this.selectedIndex = -1; this.listScroll = 0; this.renderList();
    if (this.listEl) this.listEl.scrollTop = 0;
  }

  private async onKeyDown(event: KeyboardEvent): Promise<void> {
    if (this.closed || this.composing || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || isEditingTarget(event.target)) return;
    if (!['j', 'k', 'Enter', 'o', 'm', 's', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'j') return this.move(1);
    if (event.key === 'k') return this.move(-1);
    if (event.key === 'Enter') return this.openSelected();
    if (event.key === 'o') return this.openOriginal();
    if (event.key === 'm') return this.toggleRead();
    if (event.key === 's') return this.saveSelected();
    this.showList();
  }
  private move(delta: number): Promise<void> {
    const scope = this.readerScope;
    const action = this.navigationQueue.then(() => {
      if (!this.closed && scope === this.readerScope) return this.moveNow(delta);
    });
    this.navigationQueue = action.catch(() => {});
    return action;
  }
  private async moveNow(delta: number): Promise<void> {
    if (!this.summaries.length || this.loading) return;
    const inArticle = !!this.openedKey;
    const scope = this.readerScope;
    {
      let index = this.selectedIndex < 0 ? 0 : this.selectedIndex + delta;
      if (index >= this.summaries.length && this.nextCursor) { await this.changePage(1); index = 0; }
      else if (index < 0 && this.pageHistory.length) { await this.changePage(-1); index = this.summaries.length - 1; }
      if (this.closed || scope !== this.readerScope) return;
      this.selectedIndex = Math.min(this.summaries.length - 1, Math.max(0, index)); this.renderList();
      if (inArticle) await this.openSelected();
      else {
        const selectedRow = this.listEl?.querySelector<HTMLElement>('.is-selected');
        selectedRow?.focus(); selectedRow?.scrollIntoView?.({ block: 'nearest' });
        const selected = this.selected();
        if (selected && this.dependencies.markReadOnNavigate) await this.markRead(selected);
      }
    }
  }
  private async openSelected(): Promise<void> {
    const selected = this.selected(); if (!selected) return;
    if (scopeFilter(this.readerScope) === 'saved' && this.dependencies.onOpenSavedArticle) {
      await this.dependencies.onOpenSavedArticle(selected); return;
    }
    const laterItem = this.dependencies.userLists?.getReadLaterItem(selected.feedId, selected.id)
      ?? (isReadLaterItem(selected) ? selected : undefined);
    const isExternal = laterItem ? isExternalReadLaterItem(laterItem) : isExternalReadLaterItem({ feedId: selected.feedId });

    if (isExternal && laterItem) {
      this.openedKey = articleKey(selected); this.showArticle();
      const article = readLaterItemToArticle(laterItem);
      this.currentArticle = article;
      this.renderArticle(article, laterItem);
      return;
    }

    if (!this.dependencies.cache) return;
    this.openedKey = articleKey(selected); this.showArticle(); this.renderArticlePlaceholder(t("Loading article…"));
    try {
      let article = await this.dependencies.cache.getArticle(selected.feedId, selected.id);
      if (!article) {
        if (laterItem) {
          article = readLaterItemToArticle(laterItem);
        } else {
          const stored = this.dependencies.userLists?.getStoredArticle(selected.feedId, selected.id);
          if (stored && stored.contentHtml) {
            article = {
              ...stored,
              contentHtml: stored.contentHtml,
            };
          }
        }
      }
      if (!article) throw new Error(t("The article is no longer in the cache."));
      if (this.openedKey !== articleKey(selected)) return;
      this.currentArticle = article;
      this.renderArticle(article, laterItem);
      if (scopeFilter(this.readerScope) !== 'readLater') {
        await this.markRead(article);
      }
    } catch (error) { if (!this.closed && this.openedKey === articleKey(selected)) this.renderArticlePlaceholder(message(error), true); }
  }
  private renderArticle(article: Article, laterItem?: ReadLaterItem): void {
    const container = this.articleEl; if (!container) return;
    const resolvedLater = laterItem ?? this.dependencies.userLists?.getReadLaterItem(article.feedId, article.id);
    const external = resolvedLater ? isExternalReadLaterItem(resolvedLater) : isExternalReadLaterItem({ feedId: article.feedId });
    container.empty(); this.articleNavigation(container, article.title || t("Untitled article"));
    const reading = container.createDiv({ cls: 'vfr-reading-column' });
    reading.createEl('h1', { text: article.title || t("Untitled article") });
    const feeds = this.dependencies.subscriptions?.getSnapshot().document.feeds ?? [];
    const feedTitleById = new Map(feeds.map(feed => [feed.id, feed.title]));
    const sourceTitle = resolvedLater
      ? formatReadLaterSourceLabel(resolvedLater, feedTitleById)
      : (feedTitleById.get(article.feedId) ?? '');
    let metaText = sourceTitle;
    if (article.author) {
      metaText = metaText ? `${metaText} by ${article.author}` : `by ${article.author}`;
    }
    const dateTimeStr = formatArticleDateTime(article);
    if (dateTimeStr) {
      metaText = metaText ? `${metaText} / ${dateTimeStr}` : dateTimeStr;
    }
    reading.createEl('p', { cls: 'vfr-article-meta', text: metaText });

    if (resolvedLater) {
      const rlMeta = reading.createDiv({ cls: 'vfr-rl-article-meta' });
      rlMeta.createSpan({ cls: 'vfr-rl-badge vfr-rl-kind', text: labelForReadLaterKind(resolvedLater.kind) });
      rlMeta.createSpan({
        cls: `vfr-rl-badge vfr-rl-status is-${resolvedLater.status}`,
        text: labelForReadLaterStatus(resolvedLater.status),
      });
      if (resolvedLater.tags?.length) {
        for (const tag of resolvedLater.tags) {
          rlMeta.createSpan({ cls: 'vfr-rl-tag', text: `#${tag}` });
        }
      }
      if (resolvedLater.note) {
        reading.createDiv({ cls: 'vfr-rl-note-box', text: resolvedLater.note });
      }
    }

    const actions = reading.createDiv({ cls: 'vfr-article-actions' });
    const actionGroups: HTMLElement[][] = [];

    // Group 1: Open original, Copy original link, Copy Markdown link
    if (article.url && isSafeHttpUrl(article.url)) {
      const linkGroup: HTMLElement[] = [];

      const link = actions.ownerDocument.createElement('a');
      link.className = 'clickable-icon vfr-action-btn';
      link.href = article.url;
      link.setAttribute('title', t("Open original"));
      link.setAttribute('aria-label', t("Open original"));
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      addActionIcon(link, 'external-link');
      linkGroup.push(link);

      const copyUrlBtn = actions.ownerDocument.createElement('button');
      copyUrlBtn.type = 'button';
      copyUrlBtn.className = 'clickable-icon vfr-action-btn';
      copyUrlBtn.setAttribute('title', t("Copy original URL"));
      copyUrlBtn.setAttribute('aria-label', t("Copy original URL"));
      addActionIcon(copyUrlBtn, 'link');
      copyUrlBtn.addEventListener('click', () => {
        void (async () => {
          copyUrlBtn.disabled = true;
          try {
            await copyUrlBtn.ownerDocument.defaultView!.navigator.clipboard.writeText(article.url!);
            if (!this.closed) new Notice(t('Copied to clipboard'));
          } catch {
            if (!this.closed) new Notice(t('Could not copy to clipboard. Please try again.'));
          } finally { copyUrlBtn.disabled = false; }
        })();
      });
      linkGroup.push(copyUrlBtn);

      const copyMdBtn = actions.ownerDocument.createElement('button');
      copyMdBtn.type = 'button';
      copyMdBtn.className = 'clickable-icon vfr-action-btn';
      copyMdBtn.setAttribute('title', t("Copy Markdown link"));
      copyMdBtn.setAttribute('aria-label', t("Copy Markdown link"));
      addActionIcon(copyMdBtn, 'file-text');
      copyMdBtn.addEventListener('click', () => {
        void (async () => {
          copyMdBtn.disabled = true;
          try {
            const md = articleMarkdownLink(article.title || t('Untitled article'), article.url!);
            await copyMdBtn.ownerDocument.defaultView!.navigator.clipboard.writeText(md);
            if (!this.closed) new Notice(t('Copied to clipboard'));
          } catch {
            if (!this.closed) new Notice(t('Could not copy to clipboard. Please try again.'));
          } finally { copyMdBtn.disabled = false; }
        })();
      });
      linkGroup.push(copyMdBtn);

      actionGroups.push(linkGroup);
    }

    // Group 2: Save / open note, Capture summary
    const saveCaptureGroup: HTMLElement[] = [];
    if (!external) {
      const isSaved = this.dependencies.isArticleSaved?.(article.feedId, article.id)
        ?? this.dependencies.saveService?.isSaved(article.feedId, article.id)
        ?? false;
      const saveBtn = actions.ownerDocument.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = `clickable-icon vfr-action-btn${isSaved ? ' is-active' : ''}`;
      saveBtn.setAttribute('title', isSaved ? t("Open saved note") : t("Save / open note"));
      saveBtn.setAttribute('aria-label', isSaved ? t("Open saved note") : t("Save / open note"));
      addActionIcon(saveBtn, isSaved ? 'bookmark-check' : 'bookmark');
      saveBtn.addEventListener('click', () => {
        void (async () => {
          saveBtn.disabled = true;
          try {
            await this.dependencies.onSaveArticle?.(article);
            if (!this.closed) this.renderArticle(article);
          } catch (error) {
            this.showError(error);
          } finally {
            saveBtn.disabled = false;
          }
        })();
      });
      saveCaptureGroup.push(saveBtn);
    }
    if (this.dependencies.onCaptureArticle) {
      const captureBtn = actions.ownerDocument.createElement('button');
      captureBtn.type = 'button';
      captureBtn.className = 'clickable-icon vfr-action-btn';
      captureBtn.setAttribute('title', t("Capture summary"));
      captureBtn.setAttribute('aria-label', t("Capture summary"));
      addActionIcon(captureBtn, 'sparkles');
      captureBtn.addEventListener('click', () => {
        void (async () => {
          captureBtn.disabled = true;
          captureBtn.classList.add('is-active');
          try {
            await this.dependencies.onCaptureArticle?.(article);
          } catch (error) {
            this.showError(error);
          } finally {
            captureBtn.disabled = false;
            captureBtn.classList.remove('is-active');
          }
        })();
      });
      saveCaptureGroup.push(captureBtn);
    }
    if (saveCaptureGroup.length) actionGroups.push(saveCaptureGroup);

    // Group 3: Add to favorite, Add to read later
    const userLists = this.dependencies.userLists;
    if (userLists) {
      const listGroup: HTMLElement[] = [];
      if (!external) {
        const isFav = userLists.isFavorite(article.feedId, article.id);
        const favBtn = actions.ownerDocument.createElement('button');
        favBtn.type = 'button';
        favBtn.className = `clickable-icon vfr-action-btn${isFav ? ' is-active' : ''}`;
        favBtn.setAttribute('title', isFav ? t("Remove from favorites") : t("Add to favorites"));
        favBtn.setAttribute('aria-label', isFav ? t("Remove from favorites") : t("Add to favorites"));
        addActionIcon(favBtn, 'star');
        favBtn.addEventListener('click', () => {
          void (async () => {
            favBtn.disabled = true;
            try {
              const added = await userLists.toggleFavorite(article, article.contentHtml);
              if (!this.closed) {
                new Notice(added ? t("Added to favorites") : t("Removed from favorites"));
                this.renderArticle(article);
              }
            } catch (error) {
              this.showError(error);
            } finally {
              favBtn.disabled = false;
            }
          })();
        });
        listGroup.push(favBtn);
      }

      const isLater = userLists.isReadLater(article.feedId, article.id);
      const laterBtn = actions.ownerDocument.createElement('button');
      laterBtn.type = 'button';
      laterBtn.className = `clickable-icon vfr-action-btn${isLater ? ' is-active' : ''}`;
      laterBtn.setAttribute('title', isLater ? t("Remove from read later") : t("Add to read later"));
      laterBtn.setAttribute('aria-label', isLater ? t("Remove from read later") : t("Add to read later"));
      addActionIcon(laterBtn, 'clock');
      laterBtn.addEventListener('click', () => {
        void (async () => {
          laterBtn.disabled = true;
          try {
            if (external) {
              if (isLater) {
                await userLists.removeReadLater(article.feedId, article.id);
                if (!this.closed) {
                  new Notice(t("Removed from read later"));
                  this.showList();
                }
              }
            } else {
              const added = await userLists.toggleReadLater(article, article.contentHtml);
              if (!this.closed) {
                new Notice(added ? t("Added to read later") : t("Removed from read later"));
                this.renderArticle(article);
              }
            }
          } catch (error) {
            this.showError(error);
          } finally {
            laterBtn.disabled = false;
          }
        })();
      });
      listGroup.push(laterBtn);

      if (listGroup.length) actionGroups.push(listGroup);
    }

    // Group 4: Toggle read / unread (RSS only)
    if (!external) {
      const isRead = this.articleRead(article);
      const readBtn = actions.ownerDocument.createElement('button');
      readBtn.type = 'button';
      readBtn.className = `clickable-icon vfr-action-btn${isRead ? ' is-active' : ''}`;
      readBtn.setAttribute('title', t("Toggle read / unread"));
      readBtn.setAttribute('aria-label', t("Toggle read / unread"));
      addActionIcon(readBtn, 'check-check');
      readBtn.addEventListener('click', () => {
        void (async () => {
          await this.toggleRead();
          if (!this.closed) this.renderArticle(article);
        })().catch(error => this.showError(error));
      });
      actionGroups.push([readBtn]);
    }

    actionGroups.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        const divider = actions.ownerDocument.createElement('span');
        divider.className = 'vfr-action-divider';
        divider.setAttribute('aria-hidden', 'true');
        actions.appendChild(divider);
      }
      for (const el of group) actions.appendChild(el);
    });

    const body = reading.createDiv({ cls: 'vfr-article-body markdown-rendered' });
    const baseUrl = external ? article.url : (this.sourceUrl(article.feedId) ?? article.url);
    if (resolvedLater?.contentMarkdown) {
      const renderFn = (MarkdownRenderer as { render?: (...args: unknown[]) => Promise<void> })?.render;
      if (typeof renderFn === 'function' && this.app) {
        const temp = body.createDiv({ attr: { hidden: 'true' } });
        void renderFn(this.app, resolvedLater.contentMarkdown, temp, '', this)
          .then(() => {
            const html = temp.innerHTML;
            temp.remove();
            if (this.closed || this.openedKey !== articleKey(article)) return;
            body.empty();
            body.append(sanitizeArticleFragment(html, baseUrl));
            for (const link of body.querySelectorAll('a[href]')) {
              link.setAttribute('target', '_blank'); link.setAttribute('rel', 'noopener noreferrer');
            }
          })
          .catch(() => {
            temp.remove();
            if (this.closed || this.openedKey !== articleKey(article)) return;
            body.empty();
            body.createDiv({ cls: 'vfr-content-text', text: resolvedLater.contentMarkdown });
          });
      } else {
        body.createDiv({ cls: 'vfr-content-text', text: resolvedLater.contentMarkdown });
      }
    } else if (resolvedLater?.contentHtml || article.contentHtml) {
      body.append(sanitizeArticleFragment(resolvedLater?.contentHtml || article.contentHtml, baseUrl));
      for (const link of body.querySelectorAll('a[href]')) {
        link.setAttribute('target', '_blank'); link.setAttribute('rel', 'noopener noreferrer');
      }
      if (!body.textContent?.trim() && !body.children.length) body.createEl('p', { text: t("This source did not provide article content.") });
    } else if (resolvedLater?.contentText) {
      body.createDiv({ cls: 'vfr-content-text', text: resolvedLater.contentText });
    } else if (resolvedLater?.snippet || article.snippet) {
      body.createDiv({ cls: 'vfr-content-text', text: resolvedLater?.snippet || article.snippet });
    } else {
      body.createEl('p', { text: t("This source did not provide article content.") });
    }
  }
  private articleNavigation(container: HTMLElement, title = this.selected()?.title || t("Untitled article")): void {
    const nav = container.createDiv({ cls: 'vfr-article-navigation' });
    const leading = nav.createDiv({ cls: 'vfr-navigation-leading' });
    const back = leading.createEl('button', { text: t("Back to list"), attr: { 'aria-label': t("Back to list (Escape)") } });
    back.addEventListener('click', () => this.showList());
    leading.createSpan({ cls: 'vfr-navigation-scope', text: this.scopeLabel() });
    nav.createSpan({ cls: 'vfr-navigation-title', text: title, attr: { title } });
    const trailing = nav.createDiv({ cls: 'vfr-navigation-trailing' });
    const previous = trailing.createEl('button', { text: t("Previous"), attr: { 'aria-label': t("Previous article (k)") } });
    previous.disabled = this.selectedIndex <= 0 && !this.pageHistory.length;
    previous.addEventListener('click', () => void this.move(-1).catch(error => this.showError(error)));
    const next = trailing.createEl('button', { text: t("Next"), attr: { 'aria-label': t("Next article (j)") } });
    next.disabled = this.selectedIndex >= this.summaries.length - 1 && !this.nextCursor;
    next.addEventListener('click', () => void this.move(1).catch(error => this.showError(error)));
  }
  private sourceUrl(feedId: string): string | undefined {
    return this.dependencies.subscriptions?.getSnapshot().document.feeds.find(feed => feed.id === feedId)?.url;
  }
  private renderArticlePlaceholder(text: string, failure = false): void {
    if (!this.articleEl) return;
    this.articleEl.empty(); if (this.openedKey) this.articleNavigation(this.articleEl); this.articleEl.createEl('h2', { text: failure ? t("Could not open article") : text });
    if (failure) this.articleEl.createEl('p', { cls: 'vfr-error', text });
  }
  private renderUnavailable(): void {
    this.renderArticlePlaceholder(t("Reader services are not available yet."));
    this.listEl?.empty(); this.listEl?.createEl('p', { text: t("Reader services are not available yet.") });
  }
  private selected(): ArticleSummary | undefined { return this.selectedIndex < 0 ? undefined : this.summaries[this.selectedIndex]; }
  private articleRead(article: ArticleSummary): boolean { const state = this.states.get(article.feedId); return state ? isArticleRead(state, article) : false; }
  private async markRead(article: ArticleSummary): Promise<void> {
    let notified = false;
    const unsubscribe = this.dependencies.readState?.subscribe((feedId) => {
      if (feedId === article.feedId) notified = true;
    });
    try {
      const result = await this.dependencies.readState?.markRead(article.feedId, article.id);
      if (this.closed) return;
      if (result && !notified) {
        this.states.set(article.feedId, result.state);
        this.stateError = result.ok ? undefined : result.error.message;
        this.renderList();
      }
    } finally {
      unsubscribe?.();
    }
  }
  private async toggleRead(): Promise<void> {
    const article = this.selected(); if (!article || !this.dependencies.readState) return;
    let notified = false;
    const unsubscribe = this.dependencies.readState.subscribe((feedId) => {
      if (feedId === article.feedId) notified = true;
    });
    try {
      const result = this.articleRead(article)
        ? await this.dependencies.readState.markUnread(article.feedId, article.id)
        : await this.dependencies.readState.markRead(article.feedId, article.id);
      if (this.closed) return;
      if (!notified) {
        this.states.set(article.feedId, result.state);
        this.stateError = result.ok ? undefined : result.error.message;
        this.renderList();
      }
    } finally {
      unsubscribe?.();
    }
  }
  private async saveSelected(): Promise<void> {
    const summary = this.selected(); if (!summary) return;
    if (scopeFilter(this.readerScope) === 'saved' && this.dependencies.onOpenSavedArticle) {
      await this.dependencies.onOpenSavedArticle(summary); return;
    }
    if (!this.dependencies.cache || !this.dependencies.onSaveArticle) return;
    const article = await this.dependencies.cache.getArticle(summary.feedId, summary.id); if (article) await this.dependencies.onSaveArticle(article);
  }
  private async openOriginal(): Promise<void> {
    const article = this.selected(); if (!article?.url || !isSafeHttpUrl(article.url)) return;
    window.open(article.url, '_blank', 'noopener,noreferrer');
  }
  private async markScopeRead(before?: Date): Promise<void> {
    await this.dependencies.onMarkScopeRead?.({ scope: this.readerScope, before: before ?? new Date(), all: !before });
    if (this.closed) return;
    // T5 owns the paged cache traversal; reapply only after it persists state.
    await this.applyScope(this.readerScope);
  }
  /** Reloads metadata without dislodging the selected article or just-read unread rows. */
  async refresh(): Promise<void> {
    if (this.closed) return;
    const selectedKey = this.selected() ? articleKey(this.selected()!) : undefined;
    const retained = this.summaries;
    const generation = ++this.loadGeneration;
    await this.loadPage(undefined, generation);
    if (generation !== this.loadGeneration) return;
    if (scopeFilter(this.readerScope) === 'unread') {
      this.summaries = [...new Map([...retained, ...this.summaries].map(item => [articleKey(item), item])).values()].slice(0, PAGE_SIZE);
    }
    this.selectedIndex = selectedKey ? this.summaries.findIndex(item => articleKey(item) === selectedKey) : -1;
    this.renderList();
  }
  private async refreshFromSource(): Promise<void> {
    await this.dependencies.onRefresh?.(this.dependencies.subscriptions?.getSnapshot().document.feeds ?? []);
    await this.refresh();
  }
  private showError(error: unknown): void { if (!this.closed) { this.stateError = message(error); this.renderList(); new Notice(this.stateError); } }
  private setScopeFilter(filter: ArticleFilter): void {
    if (filter === 'saved' || filter === 'favorite' || filter === 'readLater') {
      this.state.select({ kind: 'global', filter });
    } else if (this.readerScope.kind === 'feed') {
      this.state.select({ ...this.readerScope, filter });
    } else if (this.readerScope.kind === 'folder') {
      this.state.select({ ...this.readerScope, filter });
    } else {
      this.state.select({ kind: 'global', filter });
    }
  }
}

function articleKey(article: ArticleSummary): string { return `${article.feedId}\u0000${article.id}`; }
function scopeFilter(scope: ReaderScope): ArticleFilter { return scope.filter; }
function labelForFilter(filter: ArticleFilter): string {
  return ({
    all: t("All articles"),
    unread: t("Unread"),
    read: t("Read"),
    today: t("Today"),
    saved: t("Saved"),
    favorite: t("Favorite"),
    readLater: t("Read Later"),
  })[filter];
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function isSafeHttpUrl(value: string): boolean { try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; } }
function isEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}
let cachedLocale = '';
let shortDateFormatter: Intl.DateTimeFormat | undefined;
let dateTimeFormatter: Intl.DateTimeFormat | undefined;
let groupDateFormatter: Intl.DateTimeFormat | undefined;
let monthDayFormatter: Intl.DateTimeFormat | undefined;

function ensureFormatters(locale: string): void {
  if (cachedLocale === locale && shortDateFormatter) return;
  cachedLocale = locale;
  shortDateFormatter = new Intl.DateTimeFormat(locale);
  dateTimeFormatter = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  groupDateFormatter = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  monthDayFormatter = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
  });
}

function isToday(article: ArticleSummary, now = new Date()): boolean {
  const date = new Date(effectiveArticleTimestamp(article));
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
}
function formatDate(article: ArticleSummary): string {
  const date = new Date(effectiveArticleTimestamp(article));
  if (!Number.isFinite(date.getTime())) return '';
  ensureFormatters(getLocale());
  return shortDateFormatter!.format(date);
}

function formatArticleDateTime(article: ArticleSummary): string {
  const date = new Date(effectiveArticleTimestamp(article));
  if (!Number.isFinite(date.getTime())) return '';
  ensureFormatters(getLocale());
  return dateTimeFormatter!.format(date);
}

function formatGroupDate(article: ArticleSummary): string {
  const date = new Date(effectiveArticleTimestamp(article));
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();

  const isTodayDate =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (isTodayDate) return t("Today");

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return t("Yesterday");

  ensureFormatters(getLocale());
  return groupDateFormatter!.format(date);
}

function formatRelativeTime(article: ArticleSummary): string {
  const date = new Date(effectiveArticleTimestamp(article));
  if (!Number.isFinite(date.getTime())) return '';
  const now = Date.now();
  const diffMs = Math.max(0, now - date.getTime());
  const diffMin = Math.floor(diffMs / 60000);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffMin < 1) return 'now';
  if (diffMin < 60) return `${diffMin}m`;
  if (diffHour < 24) return `${diffHour}h`;
  if (diffDay < 30) return `${diffDay}d`;
  ensureFormatters(getLocale());
  return monthDayFormatter!.format(date);
}

function addActionIcon(element: HTMLElement, icon: string): void {
  const glyph = element.createSpan({ cls: 'vfr-action-icon', attr: { 'aria-hidden': 'true' } });
  setIcon(glyph, icon);
  element.prepend(glyph);
}

function isReadLaterItem(item: ArticleSummary): item is ReadLaterItem {
  return 'source' in item && typeof (item as ReadLaterItem).source === 'object' && (item as ReadLaterItem).source !== null;
}

function readLaterItemToArticle(item: ReadLaterItem): Article {
  return {
    ...item,
    contentHtml: item.contentHtml ?? '',
  };
}

function matchesReadLaterQuery(item: ReadLaterItem, normalizedQuery: string): boolean {
  if (item.title.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.source.name?.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.source.spaceSlug?.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.source.type.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.note?.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.snippet?.toLocaleLowerCase().includes(normalizedQuery)) return true;
  if (item.tags?.some(tag => tag.toLocaleLowerCase().includes(normalizedQuery))) return true;
  return false;
}

function formatReadLaterSourceLabel(item: ReadLaterItem, feedTitleById: ReadonlyMap<string, string>): string {
  if (item.source.name) return item.source.name;
  if (item.source.type === 'rss') {
    return feedTitleById.get(item.source.feedId ?? item.feedId) ?? t("Saved article");
  }
  if (item.source.type === 'facebook') return 'Facebook';
  if (item.source.type === 'web') return t("Web");
  if (item.source.type === 'manual') return t("Manual");
  if (item.source.type === 'space') return item.source.spaceSlug || t("Space");
  return item.source.type;
}

function labelForReadLaterKind(kind: ReadLaterKind): string {
  return ({
    article: t("Article"),
    bookmark: t("Bookmark"),
    post: t("Post"),
    note: t("Note"),
    idea: t("Idea"),
    video: t("Video"),
    other: t("Other"),
  })[kind] ?? kind;
}

function labelForReadLaterStatus(status: ReadLaterStatus): string {
  return ({
    unread: t("Unread"),
    read: t("Read"),
    archived: t("Archived"),
  })[status] ?? status;
}
