import type {
  ReadLaterDocument,
  ReadLaterInput,
  ReadLaterItem,
  ReadLaterKind,
  ReadLaterSource,
  ReadLaterStatus,
} from '../domain/models';

export const READ_LATER_KINDS: readonly ReadLaterKind[] = [
  'article',
  'bookmark',
  'post',
  'note',
  'idea',
  'video',
  'other',
];

export const READ_LATER_STATUSES: readonly ReadLaterStatus[] = ['unread', 'read', 'archived'];

const VALID_KINDS = new Set<string>(READ_LATER_KINDS);
const VALID_STATUSES = new Set<string>(READ_LATER_STATUSES);

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'gclsrc',
  'dclid',
  'igshid',
  'igsh',
  'mc_cid',
  'mc_eid',
  'mkt_tok',
  'yclid',
  'msclkid',
  'ref',
  'ref_src',
  'ref_url',
  'si',
  'spm',
  'feature',
]);

const KNOWN_ITEM_KEYS = new Set([
  'id',
  'feedId',
  'title',
  'url',
  'publishedAt',
  'firstFetchedAt',
  'addedAt',
  'updatedAt',
  'author',
  'snippet',
  'contentMarkdown',
  'contentHtml',
  'contentText',
  'imageUrl',
  'tags',
  'note',
  'status',
  'kind',
  'source',
]);

const KNOWN_SOURCE_KEYS = new Set(['type', 'name', 'externalId', 'feedId', 'spaceSlug']);

export interface ReadLaterEntry {
  key: string;
  item: ReadLaterItem;
  raw: Record<string, unknown>;
  rawSource: Record<string, unknown>;
}

export interface ParsedReadLaterDocument {
  entries: ReadLaterEntry[];
  rawDocMeta: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim();
    if (!tag) continue;
    const lower = tag.toLocaleLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    tags.push(tag);
  }
  return tags.length > 0 ? tags : undefined;
}

function mergeTags(existing?: string[], incoming?: string[]): string[] | undefined {
  if (!existing?.length && !incoming?.length) return undefined;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const tag of [...(existing ?? []), ...(incoming ?? [])]) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLocaleLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    merged.push(trimmed);
  }
  return merged.length > 0 ? merged : undefined;
}

export function normalizeReadLaterUrl(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  parsed.hostname = parsed.hostname.toLowerCase();
  const kept: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  parsed.search = '';
  for (const [k, v] of kept) {
    parsed.searchParams.append(k, v);
  }
  parsed.hash = '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const search = parsed.search;
  return `${parsed.protocol}//${parsed.host}${pathname}${search}`;
}

export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function inferSourceType(raw: Record<string, unknown>, url?: string, rawFeedId?: string): string {
  if (isPlainObject(raw.source) && nonEmptyString(raw.source.type)) {
    return nonEmptyString(raw.source.type)!.toLowerCase();
  }
  if (rawFeedId && !rawFeedId.startsWith('external:')) {
    return 'rss';
  }
  if (rawFeedId && rawFeedId.startsWith('external:')) {
    const suffix = rawFeedId.slice('external:'.length).trim().toLowerCase();
    if (suffix) return suffix;
  }
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (
        host === 'facebook.com' ||
        host.endsWith('.facebook.com') ||
        host === 'fb.watch' ||
        host === 'fb.com' ||
        host.endsWith('.fb.com')
      ) {
        return 'facebook';
      }
    } catch {
      /* ignore invalid URL */
    }
    return 'web';
  }
  return 'manual';
}

function inferKind(
  rawKind: unknown,
  sourceType: string,
  url: string | undefined,
  contentMarkdown: string | undefined,
  contentHtml: string | undefined,
  contentText: string | undefined,
): ReadLaterKind {
  if (typeof rawKind === 'string' && VALID_KINDS.has(rawKind.toLowerCase())) {
    return rawKind.toLowerCase() as ReadLaterKind;
  }
  if (sourceType === 'rss') return 'article';
  if (sourceType === 'facebook') return 'post';
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (
        host === 'youtube.com' ||
        host.endsWith('.youtube.com') ||
        host === 'youtu.be' ||
        host === 'vimeo.com' ||
        host.endsWith('.vimeo.com')
      ) {
        return 'video';
      }
    } catch {
      /* ignore */
    }
    return 'bookmark';
  }
  if (contentMarkdown || contentHtml || contentText) return 'note';
  return 'idea';
}

function extractUnknown(obj: Record<string, unknown>, known: Set<string>): Record<string, unknown> {
  const unknown: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!known.has(k)) {
      unknown[k] = cloneValue(v);
    }
  }
  return unknown;
}

export function dedupKeyForItem(item: ReadLaterItem): string {
  const sourceType = (item.source?.type ?? 'manual').toLowerCase();
  const externalId = nonEmptyString(item.source?.externalId);
  if (sourceType && externalId) {
    return `ext:${sourceType}\0${externalId}`;
  }
  const normalizedUrl = normalizeReadLaterUrl(item.url);
  if (normalizedUrl) {
    return `url:${normalizedUrl}`;
  }
  return `id:${item.id}`;
}

function earlierTimestamp(a: string, b: string): string {
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA <= msB ? a : b;
  }
  return a.localeCompare(b) <= 0 ? a : b;
}

function isIncomingNewer(existingUpdatedAt?: string, incomingUpdatedAt?: string): boolean {
  if (!incomingUpdatedAt) return false;
  if (!existingUpdatedAt) return true;
  const msExisting = Date.parse(existingUpdatedAt);
  const msIncoming = Date.parse(incomingUpdatedAt);
  if (Number.isFinite(msExisting) && Number.isFinite(msIncoming)) {
    return msIncoming > msExisting;
  }
  return incomingUpdatedAt.localeCompare(existingUpdatedAt) > 0;
}

export async function normalizeReadLaterEntry(
  input: unknown,
  docVersion: number,
  nowIso = new Date().toISOString(),
): Promise<ReadLaterEntry | null> {
  if (!isPlainObject(input)) return null;

  const rawId = nonEmptyString(input.id);
  const rawFeedId = nonEmptyString(input.feedId);
  const url = nonEmptyString(input.url);
  const contentMarkdown = typeof input.contentMarkdown === 'string' && input.contentMarkdown.length > 0
    ? input.contentMarkdown
    : undefined;
  const contentHtml = typeof input.contentHtml === 'string' && input.contentHtml.length > 0
    ? input.contentHtml
    : undefined;
  const contentText = typeof input.contentText === 'string' && input.contentText.length > 0
    ? input.contentText
    : undefined;
  const rawTitle = nonEmptyString(input.title);

  // Skip completely empty entries that carry no identifying or display data.
  if (!rawId && !url && !rawTitle && !contentMarkdown && !contentHtml && !contentText) {
    return null;
  }

  const rawSourceObj = isPlainObject(input.source) ? input.source : {};
  const sourceType =
    docVersion === 1
      ? 'rss'
      : inferSourceType(input, url, nonEmptyString(rawSourceObj.feedId) ?? rawFeedId);

  const sourceFeedId =
    sourceType === 'rss'
      ? nonEmptyString(rawSourceObj.feedId) ?? (rawFeedId && !rawFeedId.startsWith('external:') ? rawFeedId : undefined)
      : nonEmptyString(rawSourceObj.feedId);

  const source: ReadLaterSource = {
    type: sourceType,
    ...(nonEmptyString(rawSourceObj.name) ? { name: nonEmptyString(rawSourceObj.name) } : {}),
    ...(nonEmptyString(rawSourceObj.externalId) ? { externalId: nonEmptyString(rawSourceObj.externalId) } : {}),
    ...(sourceFeedId ? { feedId: sourceFeedId } : {}),
    ...(nonEmptyString(rawSourceObj.spaceSlug) ? { spaceSlug: nonEmptyString(rawSourceObj.spaceSlug) } : {}),
  };

  const title =
    rawTitle ??
    (url ? url : undefined) ??
    (contentText ? contentText.slice(0, 80).replace(/\s+/g, ' ').trim() : undefined) ??
    (contentMarkdown ? contentMarkdown.slice(0, 80).replace(/\s+/g, ' ').trim() : undefined) ??
    'Untitled';

  const normalizedUrl = normalizeReadLaterUrl(url);
  let id = rawId;
  if (!id) {
    if (sourceType === 'rss' && sourceFeedId) {
      const identity = normalizedUrl ?? title;
      id = `a_${await sha256Hex(`${sourceFeedId}\n${identity}`)}`;
    } else {
      const idKey = source.externalId ?? normalizedUrl ?? title;
      id = `x_${await sha256Hex(`${sourceType}\n${idKey}`)}`;
    }
  }

  const addedAt = normalizeIsoTimestamp(input.addedAt) ?? nowIso;
  const firstFetchedAt = normalizeIsoTimestamp(input.firstFetchedAt) ?? addedAt;
  const publishedAt = normalizeIsoTimestamp(input.publishedAt);
  const updatedAt = normalizeIsoTimestamp(input.updatedAt);
  const author = nonEmptyString(input.author);
  const snippet = typeof input.snippet === 'string' && input.snippet.length > 0 ? input.snippet : undefined;
  const imageUrl = nonEmptyString(input.imageUrl);
  const note = typeof input.note === 'string' && input.note.length > 0 ? input.note : undefined;
  const tags = normalizeTags(input.tags);

  const statusRaw = typeof input.status === 'string' ? input.status.toLowerCase() : '';
  const status: ReadLaterStatus =
    docVersion === 1 || !VALID_STATUSES.has(statusRaw)
      ? 'unread'
      : (statusRaw as ReadLaterStatus);

  const kind: ReadLaterKind =
    docVersion === 1
      ? 'article'
      : inferKind(input.kind, sourceType, url, contentMarkdown, contentHtml, contentText);

  const feedId = sourceType === 'rss' ? (sourceFeedId ?? rawFeedId ?? 'rss') : `external:${sourceType}`;

  const item: ReadLaterItem = {
    id,
    feedId,
    title,
    kind,
    source,
    addedAt,
    firstFetchedAt,
    status,
    ...(url ? { url } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(author ? { author } : {}),
    ...(snippet ? { snippet } : {}),
    ...(contentMarkdown ? { contentMarkdown } : {}),
    ...(contentHtml ? { contentHtml } : {}),
    ...(contentText ? { contentText } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(tags ? { tags } : {}),
    ...(note ? { note } : {}),
  };

  const raw = extractUnknown(input, KNOWN_ITEM_KEYS);
  const rawSource = extractUnknown(rawSourceObj, KNOWN_SOURCE_KEYS);

  return {
    key: dedupKeyForItem(item),
    item,
    raw,
    rawSource,
  };
}

export function mergeReadLaterEntries(existing: ReadLaterEntry, incoming: ReadLaterEntry): ReadLaterEntry {
  const newer = isIncomingNewer(existing.item.updatedAt, incoming.item.updatedAt);
  const pick = <T>(oldVal: T | undefined, newVal: T | undefined): T | undefined => {
    if (newer) return newVal !== undefined ? newVal : oldVal;
    return oldVal !== undefined ? oldVal : newVal;
  };

  const mergedTags = mergeTags(existing.item.tags, incoming.item.tags);
  const addedAt = earlierTimestamp(existing.item.addedAt, incoming.item.addedAt);
  const firstFetchedAt = existing.item.firstFetchedAt || incoming.item.firstFetchedAt || addedAt;

  const source: ReadLaterSource = {
    type: existing.item.source.type || incoming.item.source.type,
    ...(pick(existing.item.source.name, incoming.item.source.name)
      ? { name: pick(existing.item.source.name, incoming.item.source.name) }
      : {}),
    ...(pick(existing.item.source.externalId, incoming.item.source.externalId)
      ? { externalId: pick(existing.item.source.externalId, incoming.item.source.externalId) }
      : {}),
    ...(pick(existing.item.source.feedId, incoming.item.source.feedId)
      ? { feedId: pick(existing.item.source.feedId, incoming.item.source.feedId) }
      : {}),
    ...(pick(existing.item.source.spaceSlug, incoming.item.source.spaceSlug)
      ? { spaceSlug: pick(existing.item.source.spaceSlug, incoming.item.source.spaceSlug) }
      : {}),
  };

  const url = pick(existing.item.url, incoming.item.url);
  const publishedAt = pick(existing.item.publishedAt, incoming.item.publishedAt);
  const updatedAt = newer ? incoming.item.updatedAt : (existing.item.updatedAt ?? incoming.item.updatedAt);
  const author = pick(existing.item.author, incoming.item.author);
  const snippet = pick(existing.item.snippet, incoming.item.snippet);
  const contentMarkdown = pick(existing.item.contentMarkdown, incoming.item.contentMarkdown);
  const contentHtml = pick(existing.item.contentHtml, incoming.item.contentHtml);
  const contentText = pick(existing.item.contentText, incoming.item.contentText);
  const imageUrl = pick(existing.item.imageUrl, incoming.item.imageUrl);
  const note = pick(existing.item.note, incoming.item.note);

  const item: ReadLaterItem = {
    id: existing.item.id,
    feedId: existing.item.feedId || incoming.item.feedId,
    title: newer ? (incoming.item.title || existing.item.title) : (existing.item.title || incoming.item.title),
    kind: existing.item.kind || incoming.item.kind,
    source,
    addedAt,
    firstFetchedAt,
    // Status is never reset on duplicate add.
    status: existing.item.status,
    ...(url ? { url } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(author ? { author } : {}),
    ...(snippet ? { snippet } : {}),
    ...(contentMarkdown ? { contentMarkdown } : {}),
    ...(contentHtml ? { contentHtml } : {}),
    ...(contentText ? { contentText } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(mergedTags ? { tags: mergedTags } : {}),
    ...(note ? { note } : {}),
  };

  const raw: Record<string, unknown> = newer
    ? { ...cloneValue(existing.raw), ...cloneValue(incoming.raw) }
    : { ...cloneValue(incoming.raw), ...cloneValue(existing.raw) };
  const rawSource: Record<string, unknown> = newer
    ? { ...cloneValue(existing.rawSource), ...cloneValue(incoming.rawSource) }
    : { ...cloneValue(incoming.rawSource), ...cloneValue(existing.rawSource) };

  return {
    key: existing.key,
    item,
    raw,
    rawSource,
  };
}

export async function parseReadLaterDocument(
  data: unknown,
  nowIso = new Date().toISOString(),
): Promise<ParsedReadLaterDocument> {
  if (!isPlainObject(data)) {
    throw new Error('Read-later document must be an object');
  }
  const version = data.version;
  if (version !== undefined && version !== 1 && version !== 2) {
    throw new Error(`Unsupported read-later document version: ${String(version)}`);
  }
  if (!Array.isArray(data.items)) {
    throw new Error('Read-later document items must be an array');
  }

  const rawDocMeta = extractUnknown(data, new Set(['version', 'items']));
  const effectiveVersion = version === 1 ? 1 : 2;
  const byKey = new Map<string, ReadLaterEntry>();

  for (const rawItem of data.items) {
    const entry = await normalizeReadLaterEntry(rawItem, effectiveVersion, nowIso);
    if (!entry) continue;
    const existing = byKey.get(entry.key);
    if (existing) {
      byKey.set(entry.key, mergeReadLaterEntries(existing, entry));
    } else {
      byKey.set(entry.key, entry);
    }
  }

  return {
    entries: [...byKey.values()],
    rawDocMeta,
  };
}

export function serializeReadLaterEntry(entry: ReadLaterEntry): ReadLaterItem & Record<string, unknown> {
  const { item, raw, rawSource } = entry;
  const serializedSource: ReadLaterSource = {
    ...cloneValue(rawSource),
    ...item.source,
  };
  return {
    ...cloneValue(raw),
    id: item.id,
    feedId: item.feedId,
    kind: item.kind,
    title: item.title,
    ...(item.url !== undefined ? { url: item.url } : {}),
    source: serializedSource,
    ...(item.author !== undefined ? { author: item.author } : {}),
    ...(item.publishedAt !== undefined ? { publishedAt: item.publishedAt } : {}),
    addedAt: item.addedAt,
    firstFetchedAt: item.firstFetchedAt,
    ...(item.updatedAt !== undefined ? { updatedAt: item.updatedAt } : {}),
    ...(item.snippet !== undefined ? { snippet: item.snippet } : {}),
    ...(item.contentMarkdown !== undefined ? { contentMarkdown: item.contentMarkdown } : {}),
    ...(item.contentHtml !== undefined ? { contentHtml: item.contentHtml } : {}),
    ...(item.contentText !== undefined ? { contentText: item.contentText } : {}),
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    ...(item.tags !== undefined ? { tags: [...item.tags] } : {}),
    ...(item.note !== undefined ? { note: item.note } : {}),
    status: item.status,
  };
}

export function buildReadLaterDocument(
  entries: Iterable<ReadLaterEntry>,
  rawDocMeta: Record<string, unknown> = {},
): ReadLaterDocument & Record<string, unknown> {
  const sorted = [...entries].sort((a, b) => {
    const cmp = b.item.addedAt.localeCompare(a.item.addedAt);
    if (cmp !== 0) return cmp;
    return (b.item.publishedAt || b.item.firstFetchedAt).localeCompare(
      a.item.publishedAt || a.item.firstFetchedAt,
    );
  });
  return {
    ...cloneValue(rawDocMeta),
    version: 2,
    items: sorted.map(serializeReadLaterEntry),
  };
}

export function isExternalReadLaterItem(item: { feedId: string; source?: { type?: string } }): boolean {
  if (item.source?.type && item.source.type !== 'rss') return true;
  return item.feedId.startsWith('external:');
}

export async function normalizeReadLaterInput(
  input: ReadLaterInput,
  nowIso = new Date().toISOString(),
): Promise<ReadLaterEntry | null> {
  return normalizeReadLaterEntry(input, 2, nowIso);
}
