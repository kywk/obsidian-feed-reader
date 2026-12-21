// Shared data shapes for MVP implementation; these are not storage services.
export interface FeedSource {
  id: string;
  url: string;
  title: string;
  folderIds: string[];
}

export interface FeedFolder {
  id: string;
  title: string;
}

export interface SubscriptionDocument {
  version: 1;
  folders: FeedFolder[];
  feeds: FeedSource[];
}

export interface ArticleSummary {
  id: string;
  feedId: string;
  title: string;
  url?: string;
  publishedAt?: string;
  firstFetchedAt: string;
  author?: string;
  snippet?: string;
  imageUrl?: string;
}

export interface Article extends ArticleSummary {
  contentHtml: string;
}

export interface FeedReadState {
  version: 1;
  feedId: string;
  readBefore?: string;
  readIds: string[];
  unreadIds: string[];
}

export type ArticleFilter = 'all' | 'read' | 'unread' | 'today' | 'saved' | 'favorite' | 'readLater';
export type ListFilter = Exclude<ArticleFilter, 'saved' | 'favorite' | 'readLater'>;

export interface StoredArticleItem extends ArticleSummary {
  contentHtml?: string;
  addedAt: string;
}

export interface StoredArticleDocument {
  version: 1;
  items: StoredArticleItem[];
}

export type ReadLaterKind = 'article' | 'bookmark' | 'post' | 'note' | 'idea' | 'video' | 'other';
export type ReadLaterStatus = 'unread' | 'read' | 'archived';
export type ReadLaterSourceType = 'rss' | 'facebook' | 'web' | 'manual' | 'space' | (string & {});

export interface ReadLaterSource {
  type: ReadLaterSourceType;
  name?: string;
  externalId?: string;
  feedId?: string;
  spaceSlug?: string;
  [key: string]: unknown;
}

export interface ReadLaterItem extends StoredArticleItem {
  kind: ReadLaterKind;
  source: ReadLaterSource;
  updatedAt?: string;
  contentMarkdown?: string;
  contentText?: string;
  tags?: string[];
  note?: string;
  status: ReadLaterStatus;
}

export interface ReadLaterDocument {
  version: 2;
  items: ReadLaterItem[];
}

export type ReadLaterInput = Partial<ReadLaterItem> & {
  source?: Partial<ReadLaterSource> & Record<string, unknown>;
  [key: string]: unknown;
};
