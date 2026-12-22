import { articleMarkdownLink } from '../ui/links';
import { normalizeReadLaterUrl } from '../user-lists/read-later-v2';

export interface IsoWeekRange {
  year: string;
  month: string;
  week: string;
  weekStart: string;
  weekEnd: string;
  startMd: string;
  endMd: string;
  monthStart: string;
  monthEnd: string;
}

export interface CaptureCategory {
  heading: string;
  level: number;
  lineIndex: number;
}

export interface CaptureSummaryResult {
  category: string;
  bullets: string[];
  todos: string[];
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Compute the local-timezone ISO week (Monday–Sunday) containing `date`. */
export function computeIsoWeekRange(date: Date): IsoWeekRange {
  const local = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = local.getDay() || 7; // Monday = 1 .. Sunday = 7
  const monday = new Date(local);
  monday.setDate(local.getDate() - day + 1);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  // ISO week year & week number are anchored to Thursday of this week.
  const thursday = new Date(monday);
  thursday.setDate(monday.getDate() + 3);
  const isoYear = thursday.getFullYear();
  const jan4 = new Date(isoYear, 0, 4);
  const jan4Day = jan4.getDay() || 7;
  const firstMonday = new Date(jan4);
  firstMonday.setDate(jan4.getDate() - jan4Day + 1);
  const diffDays = Math.round((monday.getTime() - firstMonday.getTime()) / 86_400_000);
  const weekNum = Math.floor(diffDays / 7) + 1;

  const year = String(isoYear);
  const month = pad2(monday.getMonth() + 1);
  const week = pad2(weekNum);
  const weekStart = `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
  const weekEnd = `${sunday.getFullYear()}-${pad2(sunday.getMonth() + 1)}-${pad2(sunday.getDate())}`;
  const startMd = `${pad2(monday.getMonth() + 1)}.${pad2(monday.getDate())}`;
  const endMd = `${pad2(sunday.getMonth() + 1)}.${pad2(sunday.getDate())}`;
  const monthStart = `${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
  const monthEnd = `${pad2(sunday.getMonth() + 1)}-${pad2(sunday.getDate())}`;

  return { year, month, week, weekStart, weekEnd, startMd, endMd, monthStart, monthEnd };
}

function applyTemplateVars(template: string, range: IsoWeekRange): string {
  const vars: Record<string, string> = {
    year: range.year,
    month: range.month,
    week: range.week,
    week_start: range.weekStart,
    week_end: range.weekEnd,
    start_md: range.startMd,
    end_md: range.endMd,
    month_start: range.monthStart,
    month_end: range.monthEnd,
  };
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key: string) => {
    const val = vars[key.toLowerCase()];
    return val !== undefined ? val : match;
  });
}

function sanitizePathSegment(segment: string): string {
  let cleaned = '';
  for (const ch of segment) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || '<>:"|?*'.includes(ch)) continue;
    cleaned += ch;
  }
  return cleaned.trim();
}

export function renderCapturePath(folder: string, filenameTemplate: string, date: Date): string {
  const range = computeIsoWeekRange(date);
  const cleanFolder = folder.trim().replace(/\/+$/, '');
  const rawRel = applyTemplateVars(filenameTemplate.trim(), range).replace(/\.md$/i, '');
  const segments = rawRel.split('/').map(sanitizePathSegment).filter(part => part && part !== '.' && part !== '..');
  if (!segments.length) throw new Error('每週擷取檔名模板產生了空路徑');
  return `${cleanFolder}/${segments.join('/')}.md`;
}

export function renderWeeklyNote(weeklyTemplate: string, date: Date, categories?: readonly string[]): string {
  const range = computeIsoWeekRange(date);
  let rendered = applyTemplateVars(weeklyTemplate, range);
  if (/\{\{\s*categories\s*\}\}/i.test(rendered)) {
    const cleanCategories = (categories ?? []).map(c => c.trim()).filter(Boolean);
    const sections = cleanCategories.length
      ? cleanCategories.map(c => `### ${c}`).join('\n\n')
      : '';
    rendered = rendered.replace(/\{\{\s*categories\s*\}\}/gi, sections);
  }
  return rendered;
}

/** Extract Markdown headings (level 2–4) outside frontmatter as capture categories. */
export function extractCategories(markdown: string): CaptureCategory[] {
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  if (lines[0] === '---') {
    i = 1;
    while (i < lines.length && lines[i] !== '---') i++;
    if (i < lines.length) i++;
  }
  const categories: CaptureCategory[] = [];
  let inFence = false;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,4})\s+(.+?)\s*$/.exec(line);
    if (match) {
      categories.push({
        level: match[1]!.length,
        heading: match[2]!.trim(),
        lineIndex: i,
      });
    }
  }
  return categories;
}

export function buildCapturePrompt(userPrompt: string, categories: readonly string[]): string {
  const listText = categories.length
    ? categories.map(c => `- ${c}`).join('\n')
    : '- General';
  return [
    userPrompt.trim(),
    '',
    '可用分類（必須從中擇一，完全符合文字）：',
    listText,
    '',
    '輸出協定（優先於上述格式要求）：',
    '只輸出 JSON 物件：{"category":"分類名稱","bullets":["重點1","重點2"],"todos":["待辦1"]}',
    '- category 必須完全符合上方其中一個可用分類名稱。',
    '- bullets 為字串陣列，最多 3 個精簡重點。',
    '- todos 為字串陣列，僅在有明確建議或待辦事項時加入，沒有則輸出空陣列 []，數量不限。',
    '- 不要輸出 JSON 以外的內容。',
  ].join('\n');
}

export function parseCaptureResult(output: string, categories: readonly string[]): CaptureSummaryResult {
  const cleaned = output.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('AI 擷取結果格式不正確，請重試（需要 JSON）');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('AI 端點未回傳有效的擷取結果');
  }
  const data = parsed as { category?: unknown; bullets?: unknown; todos?: unknown };
  const rawCategory = typeof data.category === 'string' ? data.category.trim() : '';
  const exactMatch = categories.find(c => c === rawCategory);
  const caseMatch = exactMatch ?? categories.find(c => c.toLowerCase() === rawCategory.toLowerCase());
  const category = caseMatch ?? (categories[0] ?? (rawCategory || 'General'));

  const bullets = Array.isArray(data.bullets)
    ? data.bullets
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.replace(/[\r\n]+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
    : [];

  if (!bullets.length) {
    throw new Error('AI 端點未回傳摘要重點');
  }

  const todos = Array.isArray(data.todos)
    ? data.todos
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.replace(/[\r\n]+/g, ' ').replace(/^\s*\[[ xX]\]\s*/, '').trim())
      .filter(Boolean)
    : [];

  return { category, bullets, todos };
}

export function formatCaptureEntry(title: string, url: string | undefined, result: CaptureSummaryResult): string {
  const safeTitle = (title || 'Untitled article').replace(/[\r\n]+/g, ' ').trim();
  const header = url ? `- ${articleMarkdownLink(safeTitle, url)}` : `- ${safeTitle}`;
  const lines = [header];
  for (const bullet of result.bullets.slice(0, 3)) {
    lines.push(`  - ${bullet}`);
  }
  for (const todo of result.todos) {
    lines.push(`  - [ ] ${todo}`);
  }
  return lines.join('\n');
}

/** Check whether a normalized URL already appears in the weekly note. */
export function hasCapturedUrl(markdown: string, url: string | undefined): boolean {
  if (!url) return false;
  const target = normalizeReadLaterUrl(url);
  if (!target) return false;
  const urlMatches = markdown.match(/https?:\/\/[^\s)>"']+/g) ?? [];
  return urlMatches.some(candidate => normalizeReadLaterUrl(candidate) === target);
}

/** Insert a formatted capture entry under the matching heading section. */
export function insertCaptureEntry(markdown: string, category: string, entry: string, defaultLevel = 3): string {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.split(/\r?\n/);
  const categories = extractCategories(markdown);
  const match = categories.find(c => c.heading === category)
    ?? categories.find(c => c.heading.toLowerCase() === category.toLowerCase());

  const entryLines = entry.split(/\r?\n/);

  if (!match) {
    const trimmed = [...lines];
    while (trimmed.length && trimmed[trimmed.length - 1] === '') trimmed.pop();
    const hashes = '#'.repeat(Math.min(Math.max(defaultLevel, 2), 4));
    const result = [...trimmed];
    if (result.length) result.push('');
    result.push(`${hashes} ${category}`, '', ...entryLines, '');
    return result.join(eol);
  }

  // Find end of this section: next heading with level <= match.level (outside frontmatter/fences).
  let sectionEnd = lines.length;
  let inFence = false;
  for (let i = match.lineIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h = /^(#{1,6})\s+/.exec(line);
    if (h && h[1]!.length <= match.level) {
      sectionEnd = i;
      break;
    }
  }

  // Trim trailing blank lines inside the section so we insert cleanly.
  let insertAt = sectionEnd;
  while (insertAt > match.lineIndex + 1 && lines[insertAt - 1]!.trim() === '') {
    insertAt--;
  }

  // Remove a lone empty bullet `- ` if the user's template left one.
  if (insertAt === match.lineIndex + 2 && lines[insertAt - 1]!.trim() === '-') {
    lines.splice(insertAt - 1, 1);
    insertAt--;
    sectionEnd--;
  }

  const before = lines.slice(0, insertAt);
  const after = lines.slice(insertAt);
  const needLeadingBlank = insertAt === match.lineIndex + 1;
  const needTrailingBlank = after.length > 0 && after[0]!.trim() !== '';

  const block: string[] = [];
  if (needLeadingBlank) block.push('');
  block.push(...entryLines);
  if (needTrailingBlank) block.push('');

  return [...before, ...block, ...after].join(eol);
}
