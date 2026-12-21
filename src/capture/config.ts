export interface CaptureSettings {
  /** Vault-relative folder where weekly capture notes are stored. */
  folder: string;
  /** Filename template relative to folder, without .md extension. */
  filenameTemplate: string;
  /** Ordered category names AI chooses from and generated notes include. */
  categories: string[];
  /** Markdown template used when creating a new weekly capture note. */
  weeklyTemplate: string;
  /** AI prompt instructing how to categorize and summarize articles. */
  prompt: string;
}

export const DEFAULT_CAPTURE_CATEGORIES = ['IT News', 'Tech', 'AI', 'Life'];

export const DEFAULT_CAPTURE_FILENAME_TEMPLATE = '{{year}}/{{year}}-W{{week}}_Surfing';

export const DEFAULT_CAPTURE_TEMPLATE = `---
title: "Surf {{start_md}} ~ {{end_md}}"
description: "Surfing quick note {{start_md}} ~ {{end_md}}"
tags:
  - Surf
  - "{{year}}/{{month}}"
---

Surfing {{start_md}} ~ {{end_md}}
==================

{{categories}}
`;

export const DEFAULT_CAPTURE_PROMPT = [
  '請以台灣常用繁體中文分析這篇文章，選出最適合的分類，並整理重點。',
  '重點原則：',
  '- bullets 提供 2 到 3 個精簡的摘要重點（最多 3 個）。',
  '- todos 僅在文章有明確可執行的建議或待辦事項時列出，可為空陣列，數量不限。',
  '- 忠於原文，不捏造事實。',
].join('\n');

export function defaultCaptureFolder(rootFolder: string): string {
  return `${rootFolder}/Captures`;
}

export const DEFAULT_CAPTURE: CaptureSettings = {
  folder: 'Feed Reader/Captures',
  filenameTemplate: DEFAULT_CAPTURE_FILENAME_TEMPLATE,
  categories: [...DEFAULT_CAPTURE_CATEGORIES],
  weeklyTemplate: DEFAULT_CAPTURE_TEMPLATE,
  prompt: DEFAULT_CAPTURE_PROMPT,
};

function isSafeRelativeTemplate(template: string): boolean {
  const trimmed = template.trim();
  if (!trimmed) return false;
  if (/^(\/|[A-Za-z]:)/.test(trimmed) || trimmed.includes('\\')) return false;
  if (trimmed.endsWith('.md')) return false;
  return trimmed.split('/').every(part => Boolean(part) && part !== '.' && part !== '..');
}

export function validateCaptureSettings(value: CaptureSettings): void {
  const folder = value.folder.trim().replace(/\/+$/, '');
  if (!folder || /^(\/|[A-Za-z]:)/.test(folder) || folder.includes('\\') || folder.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('每週擷取資料夾必須是有效的 vault 相對路徑');
  }
  if (!isSafeRelativeTemplate(value.filenameTemplate)) {
    throw new Error('每週擷取檔名模板必須是有效的 vault 相對路徑（不含 .md）');
  }
  if (value.categories !== undefined) {
    if (!Array.isArray(value.categories) || value.categories.some(c => typeof c !== 'string' || !c.trim() || /[\r\n]/.test(c))) {
      throw new Error('分類項目不可包含空白行或換行');
    }
  }
  if (!value.weeklyTemplate.trim()) {
    throw new Error('每週文章樣板不可空白');
  }
  if (!value.prompt.trim()) {
    throw new Error('擷取摘要提示詞不可空白');
  }
}
