import { t, translateMessage } from '../i18n';
import { Setting } from 'obsidian';
import { DEFAULT_CAPTURE, defaultCaptureFolder, validateCaptureSettings, type CaptureSettings } from './config';
import { renderCapturePath } from './weekly';

function parseCategoriesText(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const name = line.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

export function displayCaptureSettings(
  container: HTMLElement,
  current: CaptureSettings,
  rootFolder: string,
  save: (value: CaptureSettings) => Promise<void>,
): void {
  const section = container.createDiv({ cls: 'vfr-capture-settings' });
  new Setting(section).setName(t('Weekly AI capture')).setHeading();
  section.createEl('p', {
    text: t('Clicking Capture summary in the reader sends the article to the configured AI endpoint, selects a matching category heading from your weekly template, and appends a concise bullet summary (up to 3 points plus optional todos) to the current week note.'),
  });
  const draft: CaptureSettings = structuredClone({
    ...DEFAULT_CAPTURE,
    ...current,
    categories: Array.isArray(current.categories) ? [...current.categories] : [...DEFAULT_CAPTURE.categories],
  });
  const status = section.createDiv({ attr: { role: 'status', 'aria-live': 'polite' } });
  const pathPreview = section.createEl('code', { cls: 'vfr-capture-path-preview' });

  const updatePathPreview = (): void => {
    try {
      pathPreview.textContent = renderCapturePath(draft.folder, draft.filenameTemplate, new Date());
    } catch (error) {
      pathPreview.textContent = translateMessage(error instanceof Error ? error.message : String(error));
    }
  };

  let folderInput: { setValue(value: string): unknown } | undefined;
  new Setting(section)
    .setName(t('Weekly capture folder'))
    .setDesc(t('Vault-relative folder for weekly capture notes.'))
    .addText(text => {
      folderInput = text;
      text.setValue(draft.folder).onChange(value => {
        draft.folder = value.trim();
        updatePathPreview();
      });
    });

  let filenameInput: { setValue(value: string): unknown } | undefined;
  new Setting(section)
    .setName(t('Weekly filename / path format'))
    .setDesc(t('Relative path without .md (supports subfolders). Variables: {{year}}, {{month}}, {{week}}, {{week_start}}, {{week_end}}, {{start_md}}, {{end_md}}, {{month_start}}, {{month_end}}.'))
    .addText(text => {
      filenameInput = text;
      text.setValue(draft.filenameTemplate).onChange(value => {
        draft.filenameTemplate = value.trim();
        updatePathPreview();
      });
    });

  updatePathPreview();

  let categoriesInput: HTMLTextAreaElement | undefined;
  new Setting(section)
    .setName(t('Capture categories'))
    .setDesc(t('One category per line. AI chooses from these categories; leave blank to detect headings from the weekly template.'));
  categoriesInput = section.createEl('textarea', {
    cls: 'vfr-stacked-textarea',
    attr: { rows: '5', placeholder: 'IT News\nTech\nAI\nLife', 'aria-label': t('Capture categories') },
  });
  categoriesInput.value = draft.categories.join('\n');
  categoriesInput.addEventListener('input', () => {
    draft.categories = parseCategoriesText(categoriesInput!.value);
  });

  let templateInput: HTMLTextAreaElement | undefined;
  new Setting(section)
    .setName(t('Weekly note template'))
    .setDesc(t('Use {{categories}} to expand the configured categories as ### headings, or write custom ##–#### headings directly.'))
    .addButton(button => button.setButtonText(t('Restore default template')).onClick(() => {
      draft.weeklyTemplate = DEFAULT_CAPTURE.weeklyTemplate;
      if (templateInput) templateInput.value = draft.weeklyTemplate;
    }));
  templateInput = section.createEl('textarea', {
    cls: 'vfr-stacked-textarea',
    attr: { rows: '10', 'aria-label': t('Weekly note template') },
  });
  templateInput.value = draft.weeklyTemplate;
  templateInput.addEventListener('input', () => {
    draft.weeklyTemplate = templateInput!.value;
  });

  let promptInput: HTMLTextAreaElement | undefined;
  new Setting(section)
    .setName(t('Capture summary prompt'))
    .setDesc(t('Instructions for categorizing and summarizing captured articles. JSON output protocol is appended automatically.'))
    .addButton(button => button.setButtonText(t('Restore default prompt')).onClick(() => {
      draft.prompt = DEFAULT_CAPTURE.prompt;
      if (promptInput) promptInput.value = draft.prompt;
    }));
  promptInput = section.createEl('textarea', {
    cls: 'vfr-stacked-textarea',
    attr: { rows: '6', 'aria-label': t('Capture summary prompt') },
  });
  promptInput.value = draft.prompt;
  promptInput.addEventListener('input', () => {
    draft.prompt = promptInput!.value;
  });

  new Setting(section)
    .addButton(button => button.setButtonText(t('Apply capture settings')).setCta().onClick(async () => {
      button.setDisabled(true);
      try {
        validateCaptureSettings(draft);
        await save({
          ...draft,
          folder: draft.folder.trim().replace(/\/+$/, ''),
          filenameTemplate: draft.filenameTemplate.trim(),
          categories: [...draft.categories],
        });
        status.setText(t('Capture settings saved'));
      } catch (error) {
        status.setText(translateMessage(error instanceof Error ? error.message : String(error)));
      } finally {
        button.setDisabled(false);
      }
    }))
    .addButton(button => button.setButtonText(t('Load defaults')).onClick(() => {
      draft.folder = defaultCaptureFolder(rootFolder);
      draft.filenameTemplate = DEFAULT_CAPTURE.filenameTemplate;
      draft.categories = [...DEFAULT_CAPTURE.categories];
      draft.weeklyTemplate = DEFAULT_CAPTURE.weeklyTemplate;
      draft.prompt = DEFAULT_CAPTURE.prompt;
      folderInput?.setValue(draft.folder);
      filenameInput?.setValue(draft.filenameTemplate);
      if (categoriesInput) categoriesInput.value = draft.categories.join('\n');
      if (templateInput) templateInput.value = draft.weeklyTemplate;
      if (promptInput) promptInput.value = draft.prompt;
      updatePathPreview();
      status.setText(t('Defaults loaded. Click Apply capture settings to save.'));
    }));
}
