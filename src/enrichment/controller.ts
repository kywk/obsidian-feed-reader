import { t, translateMessage } from '../i18n';
import { MarkdownView, Modal, Notice, Setting, TFile, requestUrl, type App, type Plugin } from 'obsidian';
import { DEFAULT_LLM_ENDPOINT, summarizeWithEndpoint, type HttpPost, type LlmEndpointConfig } from './llm';
import { fetchArticle } from './fetch';
import type { EnrichmentSettings } from './config';
import { enrichNote, type EnrichmentAction } from './service';
import { findRelatedNotes, type NoteCandidate } from './related';

const ENDPOINT_KEY = 'vault-feed-reader:llm-endpoint:v1';

class ChoiceModal extends Modal {
  private settled = false;
  constructor(app: App, private title: string, private options: string[], private resolve: (value: number | null) => void, private preview?: string) { super(app); }
  onOpen(): void {
    this.titleEl.setText(this.title);
    if (this.preview !== undefined) {
      this.contentEl.createEl('p', { text: t("The note changed during this operation. The complete result below was generated from the starting content. Applying it replaces the current note, including newer edits. Copy the result to merge manually, or cancel to keep the current note.") });
      const text = this.contentEl.createEl('textarea', { cls: 'vfr-enrichment-preview', attr: { 'aria-label': t("Complete result"), readonly: 'true' } });
      text.value = this.preview;
      text.rows = 20;
    }
    this.options.forEach((label, index) => {
      new Setting(this.contentEl).setName(label).addButton(button => button.setButtonText(t("Select")).onClick(() => this.finish(index)));
    });
    new Setting(this.contentEl).addButton(button => button.setButtonText(t("Cancel")).onClick(() => this.finish(null)));
  }
  private finish(value: number | null): void { this.settled = true; this.resolve(value); this.close(); }
  onClose(): void { if (!this.settled) this.resolve(null); this.contentEl.empty(); }
}

const obsidianPost: HttpPost = async (url, body, headers) => {
  const response = await requestUrl({ url, method: 'POST', headers, body, throw: false });
  return { status: response.status, text: response.text };
};

export class EnrichmentController {
  endpoint: LlmEndpointConfig;
  private stopped = false;
  private jobs = new Map<TFile, AbortController>();
  private tests = new Set<AbortController>();
  constructor(private plugin: Plugin, private settings: () => EnrichmentSettings) {
    const stored = plugin.app.loadLocalStorage(ENDPOINT_KEY) as Partial<LlmEndpointConfig> | null;
    this.endpoint = {
      baseUrl: typeof stored?.baseUrl === 'string' ? stored.baseUrl : DEFAULT_LLM_ENDPOINT.baseUrl,
      apiKey: typeof stored?.apiKey === 'string' ? stored.apiKey : DEFAULT_LLM_ENDPOINT.apiKey,
      model: typeof stored?.model === 'string' ? stored.model : DEFAULT_LLM_ENDPOINT.model,
    };
  }
  register(): void {
    for (const [action, name] of [['fetch', t("Fetch original full text")], ['summarize', t("Generate AI summary")], ['both', t("Fetch full text and summarize")]] as const) {
      this.plugin.addCommand({ id: `article-${action}`, name, checkCallback: checking => {
        const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
        const file = view?.file;
        if (!file || file.extension !== 'md') return false;
        if (!checking) void this.run(file, action);
        return true;
      } });
    }
    this.plugin.register(() => this.dispose());
  }
  saveEndpoint(next: LlmEndpointConfig): void {
    this.plugin.app.saveLocalStorage(ENDPOINT_KEY, next);
    this.endpoint = next;
  }
  async summarize(article: string, prompt: string, signal?: AbortSignal): Promise<string> {
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    if (this.stopped || signal?.aborted) abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    this.tests.add(abort);
    try {
      return await summarizeWithEndpoint({ ...this.endpoint }, obsidianPost, {
        article,
        prompt,
        signal: abort.signal,
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.tests.delete(abort);
    }
  }
  async test(config: LlmEndpointConfig, signal?: AbortSignal): Promise<string> {
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    if (this.stopped || signal?.aborted) abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    this.tests.add(abort);
    try {
      return await summarizeWithEndpoint(config, obsidianPost, {
        article: 'This is a connection test. No vault content is included.',
        prompt: 'Reply only with OK.',
        signal: abort.signal,
        timeoutMs: 60_000,
      });
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.tests.delete(abort);
    }
  }
  private choose(title: string, options: string[], signal: AbortSignal, preview?: string): Promise<number | null> {
    if (signal.aborted || this.stopped) return Promise.resolve(null);
    return new Promise(resolve => {
      const modal = new ChoiceModal(this.plugin.app, title, options, value => { signal.removeEventListener('abort', close); resolve(value); }, preview);
      const close = (): void => modal.close();
      signal.addEventListener('abort', close, { once: true });
      modal.open();
    });
  }
  private async run(file: TFile, action: EnrichmentAction): Promise<void> {
    if (this.jobs.has(file)) { new Notice(t("This note already has an operation in progress")); return; }
    const abort = new AbortController();
    this.jobs.set(file, abort);
    const message = createFragment();
    message.append(createSpan({ text: t("Processing article… ") }));
    const cancel = createEl('button', { text: t("Cancel") });
    cancel.addEventListener('click', () => abort.abort(), { once: true }); message.append(cancel);
    const notice = new Notice(message, 0);
    const app = this.plugin.app;
    // Snapshot settings and endpoint config for the whole operation.
    const settings = structuredClone(this.settings());
    const endpoint = { ...this.endpoint };
    const openEditors = (): MarkdownView[] => app.workspace.getLeavesOfType('markdown')
      .map(leaf => leaf.view).filter((view): view is MarkdownView => view instanceof MarkdownView && view.file === file);
    try {
      const wrote = await enrichNote({
        read: async () => openEditors()[0]?.editor.getValue() ?? await app.vault.read(file),
        compareAndWrite: async (expected, next) => {
          if (this.stopped || abort.signal.aborted) throw new Error(t("Operation cancelled"));
          // The visible editor can be newer than disk. Update through its undo-aware API
          // synchronously, leaving Obsidian to save its own buffer.
          const views = openEditors();
          if (views.length) {
            if (views.some(view => view.editor.getValue() !== expected)) return false;
            for (const view of views) {
              if (view.editor.getValue() === next) continue; // panes may share a buffer
              const end = view.editor.offsetToPos(expected.length);
              view.editor.replaceRange(next, { line: 0, ch: 0 }, end);
            }
            return true;
          }
          let written = false;
          await app.vault.process(file, current => {
            if (this.stopped || abort.signal.aborted) throw new Error(t("Operation cancelled"));
            if (current !== expected) return current;
            written = true; return next;
          });
          return written;
        },
      }, action, settings, {
        fetch: async (url, signal) => (await fetchArticle(url, async target => {
          const response = await requestUrl({ url: target, throw: false });
          return { status: response.status, text: response.text, headers: response.headers };
        }, { signal })).markdown,
        summarize: (article, prompt, signal) => summarizeWithEndpoint(endpoint, obsidianPost, { article, prompt, signal }),
        findRelatedNotes: (title, tags) => {
          const candidates: NoteCandidate[] = app.vault.getMarkdownFiles().map(note => {
            const cache = app.metadataCache.getFileCache(note);
            const fmTags: unknown = cache?.frontmatter?.tags;
            const noteTags: string[] = [];
            if (typeof fmTags === 'string') noteTags.push(...fmTags.split(/[,\s]+/u).filter(Boolean));
            else if (Array.isArray(fmTags)) noteTags.push(...fmTags.filter((item): item is string => typeof item === 'string'));
            if (cache?.tags) noteTags.push(...cache.tags.map(entry => entry.tag));
            return { path: note.path, title: note.basename, tags: noteTags };
          });
          return findRelatedNotes(candidates, { title: title || file.basename, tags, excludePath: file.path });
        },
        interaction: {
          choose: (title, options, signal) => this.choose(translateMessage(title), options, signal),
          review: async (result, signal) => (await this.choose(t("Note content changed"), [t("Replace current note with result")], signal, result)) === 0,
        },
      }, abort.signal);
      if (!this.stopped) new Notice(wrote ? t("Article note updated") : t("Cancelled; note unchanged"));
    } catch (error) {
      if (!this.stopped) new Notice(abort.signal.aborted ? t("Operation cancelled") : translateMessage(error instanceof Error ? error.message : String(error)));
    } finally { notice.hide(); this.jobs.delete(file); }
  }
  dispose(): void {
    this.stopped = true;
    for (const job of this.jobs.values()) job.abort();
    for (const test of this.tests) test.abort();
    this.jobs.clear(); this.tests.clear();
  }
}
