export interface NoteCandidate {
  path: string;
  title: string;
  tags: readonly string[];
}

export interface RelatedNote {
  path: string;
  title: string;
  score: number;
  matchedTags: string[];
}

function normalizeTag(tag: string): string {
  return tag.trim().replace(/^#/, '').normalize('NFC').toLowerCase();
}

function tokenizeTitle(title: string): string[] {
  return title
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length >= 2);
}

/**
 * Lightweight related-notes lookup using only note titles and tags
 * (no full-vault text read or ML embeddings required).
 */
export function findRelatedNotes(
  candidates: readonly NoteCandidate[],
  query: { title: string; tags: readonly string[]; excludePath?: string },
  limit = 5,
): RelatedNote[] {
  const queryTags = new Set(query.tags.map(normalizeTag).filter(Boolean));
  const queryTokens = new Set(tokenizeTitle(query.title));
  if (!queryTags.size && !queryTokens.size) return [];

  const scored: RelatedNote[] = [];
  for (const candidate of candidates) {
    if (query.excludePath && candidate.path === query.excludePath) continue;
    const matchedTags: string[] = [];
    let score = 0;

    const seenTag = new Set<string>();
    for (const rawTag of candidate.tags) {
      const normalized = normalizeTag(rawTag);
      if (!normalized || seenTag.has(normalized)) continue;
      seenTag.add(normalized);
      if (queryTags.has(normalized)) {
        matchedTags.push(rawTag.trim().replace(/^#/, ''));
        score += 3;
      }
    }

    const candidateTitleLower = candidate.title.normalize('NFC').toLowerCase();
    for (const tag of queryTags) {
      if (tag.length >= 2 && candidateTitleLower.includes(tag) && !matchedTags.some(t => normalizeTag(t) === tag)) {
        score += 2;
      }
    }

    if (queryTokens.size) {
      let tokenHits = 0;
      for (const token of tokenizeTitle(candidate.title)) {
        if (queryTokens.has(token)) tokenHits++;
      }
      score += Math.min(tokenHits, 3);
    }

    if (score > 0) {
      scored.push({ path: candidate.path, title: candidate.title, score, matchedTags });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, limit);
}

export function formatRelatedNotesBlock(notes: readonly RelatedNote[]): string {
  const lines = notes.map(note => {
    const label = note.path.replace(/\.md$/i, '');
    const reason = note.matchedTags.length ? ` (${note.matchedTags.map(tag => `#${tag}`).join(', ')})` : '';
    return `- [[${label}|${note.title}]]${reason}`;
  });
  return `<!-- feed-reader:related:start -->\n## 相關筆記\n\n${lines.join('\n')}\n<!-- feed-reader:related:end -->\n`;
}

export function replaceRelatedNotes(source: string, notes: readonly RelatedNote[]): string {
  if (!notes.length) return source;
  const block = formatRelatedNotesBlock(notes);
  const pattern = /<!-- feed-reader:related:start -->\r?\n[\s\S]*?<!-- feed-reader:related:end -->\r?\n?/;
  if (pattern.test(source)) {
    return source.replace(pattern, block);
  }
  const summaryEnd = /<!-- feed-reader:summary:end -->\r?\n?/;
  if (summaryEnd.test(source)) {
    return source.replace(summaryEnd, match => `${match.endsWith('\n') ? match : `${match}\n`}\n${block}`);
  }
  return `${source}${source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n'}${block}`;
}
