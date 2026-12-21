import { describe, expect, it } from 'vitest';
import {
  buildCapturePrompt,
  computeIsoWeekRange,
  extractCategories,
  formatCaptureEntry,
  hasCapturedUrl,
  insertCaptureEntry,
  parseCaptureResult,
  renderCapturePath,
  renderWeeklyNote,
} from '../../src/capture/weekly';
import { DEFAULT_CAPTURE, validateCaptureSettings } from '../../src/capture/config';

describe('weekly capture helpers', () => {
  it('computes ISO week range (Monday to Sunday)', () => {
    // 2026-12-22 is a Tuesday -> Monday 2026-12-21 .. Sunday 2026-12-27 (ISO week 52)
    const range = computeIsoWeekRange(new Date(2026, 11, 22));
    expect(range.year).toBe('2026');
    expect(range.week).toBe('52');
    expect(range.weekStart).toBe('2026-12-21');
    expect(range.weekEnd).toBe('2026-12-27');
    expect(range.startMd).toBe('12.21');
    expect(range.endMd).toBe('12.27');
  });

  it('renders weekly path and note template variables', () => {
    const date = new Date(2026, 11, 22);
    expect(renderCapturePath('Feed Reader/Captures', DEFAULT_CAPTURE.filenameTemplate, date))
      .toBe('Feed Reader/Captures/2026/2026-W52_Surfing.md');
    const note = renderWeeklyNote(DEFAULT_CAPTURE.weeklyTemplate, date, DEFAULT_CAPTURE.categories);
    expect(note).toContain('title: "Surf 12.21 ~ 12.27"');
    expect(note).toContain('Surfing 12.21 ~ 12.27');
    expect(note).toContain('### IT News');
    expect(note).toContain('### Tech');
    expect(note).toContain('### AI');
    expect(note).toContain('### Life');
  });

  it('expands custom categories into weekly template headings', () => {
    const date = new Date(2026, 11, 22);
    const note = renderWeeklyNote(DEFAULT_CAPTURE.weeklyTemplate, date, ['科技新聞', 'AI 新聞', '技術文章', '日常生活']);
    expect(note).toContain('### 科技新聞\n\n### AI 新聞\n\n### 技術文章\n\n### 日常生活');
    expect(extractCategories(note).map(c => c.heading)).toEqual(['科技新聞', 'AI 新聞', '技術文章', '日常生活']);
  });

  it('extracts heading categories outside frontmatter and code fences', () => {
    const md = `---\ntitle: Test\n---\n\n### IT News\n\n\`\`\`md\n### Not a category\n\`\`\`\n\n### AI\n\n## Life\n`;
    expect(extractCategories(md).map(c => c.heading)).toEqual(['IT News', 'AI', 'Life']);
  });

  it('builds prompt containing categories and parses AI JSON with max 3 bullets and unlimited todos', () => {
    const categories = ['IT News', 'Tech', 'AI', 'Life'];
    const prompt = buildCapturePrompt(DEFAULT_CAPTURE.prompt, categories);
    expect(prompt).toContain('- AI');
    expect(prompt).toContain('最多 3 個');

    const raw = JSON.stringify({
      category: 'AI',
      bullets: ['重點 1', '重點 2', '重點 3', '多餘的重點 4'],
      todos: ['待辦 1', '[ ] 待辦 2', '待辦 3'],
    });
    const parsed = parseCaptureResult('```json\n' + raw + '\n```', categories);
    expect(parsed.category).toBe('AI');
    expect(parsed.bullets).toEqual(['重點 1', '重點 2', '重點 3']);
    expect(parsed.todos).toEqual(['待辦 1', '待辦 2', '待辦 3']);
  });

  it('falls back to first category when AI returns an unknown category', () => {
    const parsed = parseCaptureResult(
      JSON.stringify({ category: 'Unknown', bullets: ['摘要 1'] }),
      ['IT News', 'AI'],
    );
    expect(parsed.category).toBe('IT News');
  });

  it('formats markdown entry matching Surfing list style', () => {
    const entry = formatCaptureEntry('AI news', 'https://example.com/post?a=1', {
      category: 'AI',
      bullets: ['摘要重點 1', '摘要重點 2', '摘要重點 3'],
      todos: ['試用該工具', '評估團隊導入'],
    });
    expect(entry).toBe([
      '- [AI news](https://example.com/post?a=1)',
      '  - 摘要重點 1',
      '  - 摘要重點 2',
      '  - 摘要重點 3',
      '  - [ ] 試用該工具',
      '  - [ ] 評估團隊導入',
    ].join('\n'));
  });

  it('inserts entry into matching heading section and detects duplicate URLs', () => {
    const base = renderWeeklyNote(DEFAULT_CAPTURE.weeklyTemplate, new Date(2026, 11, 22), DEFAULT_CAPTURE.categories);
    const entry = formatCaptureEntry('AI news', 'https://example.com/ai?utm_source=rss', {
      category: 'AI',
      bullets: ['重點 1', '重點 2'],
      todos: [],
    });
    const updated = insertCaptureEntry(base, 'AI', entry);
    expect(updated).toContain('### AI\n\n- [AI news](https://example.com/ai?utm_source=rss)\n  - 重點 1\n  - 重點 2\n\n### Life');
    expect(hasCapturedUrl(updated, 'https://example.com/ai')).toBe(true);
    expect(hasCapturedUrl(updated, 'https://example.com/other')).toBe(false);
  });

  it('appends missing category heading at the end of existing note', () => {
    const existing = '# Custom\n\n### Tech\n\n- [Old](https://example.com/old)\n';
    const updated = insertCaptureEntry(existing, 'AI', '- [New](https://example.com/new)\n  - 摘要');
    expect(updated).toContain('### Tech\n\n- [Old](https://example.com/old)');
    expect(updated).toContain('### AI\n\n- [New](https://example.com/new)\n  - 摘要');
  });

  it('validates capture settings', () => {
    expect(() => validateCaptureSettings(DEFAULT_CAPTURE)).not.toThrow();
    expect(() => validateCaptureSettings({ ...DEFAULT_CAPTURE, folder: '/abs/path' })).toThrow();
    expect(() => validateCaptureSettings({ ...DEFAULT_CAPTURE, filenameTemplate: '../escape' })).toThrow();
    expect(() => validateCaptureSettings({ ...DEFAULT_CAPTURE, filenameTemplate: '2026/week.md' })).toThrow();
  });
});
