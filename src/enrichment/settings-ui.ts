import { t, translateMessage } from '../i18n';
import { Setting } from 'obsidian';
import type { EnrichmentController } from './controller';
import { DEFAULT_ENRICHMENT, validateEnrichment, type EnrichmentSettings } from './config';
import { buildSystemPrompt, validateLlmEndpoint } from './llm';
import { summaryWithTagsPrompt } from './summary';

export function displayEnrichmentSettings(container: HTMLElement, current: EnrichmentSettings, save: (value: EnrichmentSettings) => Promise<void>, controller?: EnrichmentController): () => void {
  const section = container.createDiv({ cls: 'vfr-enrichment-settings' });
  new Setting(section).setName(t("Full text and AI summaries")).setHeading();
  section.createEl('p', { text: t("Applies to the current Markdown note through the command palette. Fetching again replaces edits inside the original-text section; content outside it is preserved.") });
  const draft = structuredClone(current);
  const state = section.createDiv({ attr: { role: 'status', 'aria-live': 'polite' } });
  new Setting(section).setName(t("Original URL fields")).setDesc(t("Comma-separated fields, checked in order. Conflicting URLs prompt you to choose."))
    .addText(text => text.setValue(draft.urlFields.join(', ')).onChange(value => { draft.urlFields = value.split(',').map(v => v.trim()).filter(Boolean); }));
  new Setting(section).setName(t("Appended full-text heading")).addText(text => text.setValue(draft.fullTextHeading).onChange(value => { draft.fullTextHeading = value; }));
  section.createEl('p', { text: t("Rules are checked from top to bottom; the first match wins. Property matching supports Web Clipper templates, e.g. type = clipping. Configure it for your template; a URL alone does not imply full text. Whole-body rules only select summary input; fetching still appends a separate section.") });
  const rules = section.createDiv();
  const renderRules = (): void => {
    rules.empty();
    draft.rules.forEach((rule, index) => {
      const row = rules.createDiv();
      new Setting(row).setName(t('Rule {number} · {kind}', { number: index + 1, kind: rule.kind === 'heading' ? t('Heading section') : t('Whole body') }))
        .addButton(button => button.setButtonText('↑').setDisabled(index === 0).onClick(() => {
          [draft.rules[index - 1], draft.rules[index]] = [draft.rules[index]!, draft.rules[index - 1]!]; renderRules();
        }))
        .addButton(button => button.setButtonText('↓').setDisabled(index === draft.rules.length - 1).onClick(() => {
          [draft.rules[index + 1], draft.rules[index]] = [draft.rules[index]!, draft.rules[index + 1]!]; renderRules();
        }))
        .addButton(button => button.setButtonText(t("Remove")).onClick(() => { draft.rules.splice(index, 1); renderRules(); }));
      if (rule.kind === 'heading') new Setting(row).setName(t("Heading text")).addText(text => text.setValue(rule.heading).onChange(value => { rule.heading = value; }));
      else {
        new Setting(row).setName(t("Property field")).addText(text => text.setValue(rule.property).onChange(value => { rule.property = value; }));
        new Setting(row).setName(t("Matching value")).addText(text => text.setValue(rule.value).onChange(value => { rule.value = value; }));
      }
    });
  };
  renderRules();
  new Setting(section)
    .addButton(button => button.setButtonText(t("Add heading rule")).onClick(() => { draft.rules.push({ kind: 'heading', heading: '' }); renderRules(); }))
    .addButton(button => button.setButtonText(t("Add whole-body rule")).onClick(() => { draft.rules.push({ kind: 'body', property: '', value: '' }); renderRules(); }));
  let promptInput: HTMLTextAreaElement | undefined;
  let promptPreview: HTMLPreElement | undefined;
  const updatePromptPreview = (): void => {
    if (promptPreview) promptPreview.textContent = buildSystemPrompt(summaryWithTagsPrompt(draft.summaryPrompt));
  };
  new Setting(section).setName(t("Summary prompt")).setDesc(t("Controls summary content. The plugin also requests topic tags in the same response, merges existing tags, and requires JSON output."))
    .addButton(button => button.setButtonText(t("Restore default prompt")).onClick(() => {
      draft.summaryPrompt = DEFAULT_ENRICHMENT.summaryPrompt;
      if (promptInput) promptInput.value = draft.summaryPrompt;
      updatePromptPreview();
    }));
  promptInput = section.createEl('textarea', {
    cls: 'vfr-stacked-textarea',
    attr: { rows: '8', 'aria-label': t("Summary prompt") },
  });
  promptInput.value = draft.summaryPrompt;
  promptInput.addEventListener('input', () => {
    draft.summaryPrompt = promptInput!.value;
    updatePromptPreview();
  });
  const previewDetails = section.createEl('details', { cls: 'vfr-prompt-preview' });
  previewDetails.createEl('summary', { text: t("Preview full system prompt sent to AI") });
  promptPreview = previewDetails.createEl('pre', { cls: 'vfr-template-preview' });
  updatePromptPreview();
  new Setting(section).addButton(button => button.setButtonText(t("Apply article settings")).setCta().onClick(async () => {
    button.setDisabled(true);
    try { validateEnrichment(draft); await save(structuredClone(draft)); state.setText(t("Article settings saved")); }
    catch (error) { state.setText(translateMessage(error instanceof Error ? error.message : String(error))); }
    finally { button.setDisabled(false); }
  }));
  if (!controller) return () => {};
  new Setting(section).setName(t("AI endpoint (OpenAI-compatible)")).setHeading();
  section.createEl('p', { text: t("Connects to any OpenAI-compatible HTTP endpoint (such as OpenAI, Ollama, LM Studio, or OpenRouter). Endpoint settings and API key are stored only on this device. Tests send sample text without notes and may use model quota.") });
  const endpointDraft = { ...controller.endpoint };
  let disposed = false;
  const tests = new Set<AbortController>();
  const status = section.createDiv({ attr: { role: 'status', 'aria-live': 'polite' } });
  const errorText = (error: unknown): void => { if (!disposed) status.setText(translateMessage(error instanceof Error ? error.message : String(error))); };
  new Setting(section).setName(t("API base URL")).setDesc(t("Base URL (e.g. https://api.openai.com/v1 or http://localhost:11434/v1) or full /chat/completions endpoint."))
    .addText(text => text.setPlaceholder('https://api.openai.com/v1').setValue(endpointDraft.baseUrl).onChange(value => { endpointDraft.baseUrl = value; }));
  new Setting(section).setName(t("API key")).setDesc(t("Optional for local servers like Ollama or LM Studio. Stored only on this device."))
    .addText(text => {
      text.inputEl.type = 'password';
      text.inputEl.autocomplete = 'off';
      text.setPlaceholder('sk-…').setValue(endpointDraft.apiKey).onChange(value => { endpointDraft.apiKey = value; });
    });
  new Setting(section).setName(t("Model")).setDesc(t("Model identifier sent to the endpoint (e.g. gpt-4o-mini or llama3.2)."))
    .addText(text => text.setPlaceholder('gpt-4o-mini').setValue(endpointDraft.model).onChange(value => { endpointDraft.model = value; }));
  new Setting(section)
    .addButton(button => button.setButtonText(t("Apply AI settings")).setCta().onClick(() => {
      try {
        validateLlmEndpoint(endpointDraft);
        controller.saveEndpoint({ ...endpointDraft, baseUrl: endpointDraft.baseUrl.trim(), apiKey: endpointDraft.apiKey.trim(), model: endpointDraft.model.trim() });
        status.setText(t("AI settings saved"));
      } catch (error) { errorText(error); }
    }))
    .addButton(button => button.setButtonText(t("Test")).onClick(async () => {
      const abort = new AbortController(); tests.add(abort); button.setDisabled(true);
      status.setText(t("Testing…"));
      try {
        validateLlmEndpoint(endpointDraft);
        const answer = await controller.test({ ...endpointDraft }, abort.signal);
        if (!disposed) status.setText(t('Test succeeded: {answer}', { answer: answer.slice(0, 120) }));
      } catch (error) { errorText(error); }
      finally { tests.delete(abort); button.setDisabled(false); }
    }));
  return () => { disposed = true; for (const test of tests) test.abort(); };
}
