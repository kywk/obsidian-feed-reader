import type { ReadLaterInput } from '../domain/models';

interface GoogleReaderLink {
  href?: string;
}

interface GoogleReaderItem {
  id?: string;
  title?: string;
  published?: number;
  updated?: number;
  author?: string;
  canonical?: GoogleReaderLink[];
  alternate?: GoogleReaderLink[];
  summary?: { content?: string };
  content?: { content?: string };
  origin?: { title?: string; streamId?: string; htmlUrl?: string };
  categories?: string[];
}

function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  // Google Reader API uses Unix seconds, though some exports use milliseconds.
  const ms = value > 1e12 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function extractLabels(categories: unknown): string[] {
  if (!Array.isArray(categories)) return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const cat of categories) {
    if (typeof cat !== 'string') continue;
    const match = /\/label\/([^/]+)$/.exec(cat.trim());
    if (!match) continue;
    const tag = match[1]!.trim();
    const key = tag.toLocaleLowerCase();
    if (tag && !seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }
  return tags;
}

function pickUrl(item: GoogleReaderItem): string | undefined {
  const candidates = [...(item.canonical ?? []), ...(item.alternate ?? [])];
  for (const entry of candidates) {
    if (typeof entry?.href !== 'string') continue;
    const trimmed = entry.href.trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
    } catch { /* ignore invalid link */ }
  }
  return undefined;
}

/**
 * Parse Google Reader API JSON exports (Inoreader, FreshRSS, Miniflux, etc.)
 * into Read Later v2 inputs using source.type = "starred".
 */
export function parseStarredExport(rawJson: string): ReadLaterInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('星號文章匯入檔不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('星號文章匯入檔必須是 JSON 物件');
  }
  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items)) {
    throw new Error('星號文章匯入檔缺少 items 清單');
  }

  const results: ReadLaterInput[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as GoogleReaderItem;
    const url = pickUrl(item);
    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : url;
    if (!title && !url) continue;

    const contentHtml =
      typeof item.content?.content === 'string' && item.content.content.trim()
        ? item.content.content
        : typeof item.summary?.content === 'string' && item.summary.content.trim()
          ? item.summary.content
          : undefined;
    const publishedAt = toIsoTimestamp(item.published);
    const updatedAt = toIsoTimestamp(item.updated);
    const tags = extractLabels(item.categories);
    const sourceName =
      typeof item.origin?.title === 'string' && item.origin.title.trim()
        ? item.origin.title.trim()
        : 'Starred Import';
    const externalId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;

    results.push({
      kind: 'article',
      title: title ?? 'Untitled',
      ...(url ? { url } : {}),
      source: {
        type: 'starred',
        name: sourceName,
        ...(externalId ? { externalId } : {}),
      },
      ...(typeof item.author === 'string' && item.author.trim() ? { author: item.author.trim() } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(contentHtml ? { contentHtml } : {}),
      ...(tags.length ? { tags } : {}),
      status: 'unread',
    });
  }
  return results;
}
