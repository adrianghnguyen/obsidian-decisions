import {
  AbstractInputSuggest,
  FuzzySuggestModal,
  TFile,
  type App,
} from "obsidian";

export function isRulesetCandidateFile(file: TFile): boolean {
  const ext = file.extension.toLowerCase();
  return ext === "md" || ext === "yaml" || ext === "yml";
}

function getSortedRulesetCandidates(app: App): TFile[] {
  return app.vault
    .getFiles()
    .filter(isRulesetCandidateFile)
    .sort((a, b) => {
      const aMd = a.extension.toLowerCase() === "md" ? 0 : 1;
      const bMd = b.extension.toLowerCase() === "md" ? 0 : 1;
      if (aMd !== bMd) return aMd - bMd;
      return a.path.localeCompare(b.path);
    });
}

export class RulesetFileSuggest extends AbstractInputSuggest<TFile> {
  private readonly onPick: (path: string) => void | Promise<void>;

  constructor(
    app: App,
    inputEl: HTMLInputElement,
    onPick: (path: string) => void | Promise<void>
  ) {
    super(app, inputEl);
    this.onPick = onPick;
  }

  protected getSuggestions(query: string): TFile[] {
    const q = query.trim().toLowerCase();
    const candidates = getSortedRulesetCandidates(this.app);
    if (!q) {
      return candidates.slice(0, 50);
    }
    return candidates
      .filter((file) => file.path.toLowerCase().includes(q))
      .slice(0, 50);
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.setText(file.path);
  }

  selectSuggestion(file: TFile, _evt: MouseEvent | KeyboardEvent): void {
    this.setValue(file.path);
    void this.onPick(file.path);
    this.close();
  }
}

export class RulesetFileModal extends FuzzySuggestModal<TFile> {
  private readonly onPick: (path: string) => void | Promise<void>;

  constructor(app: App, onPick: (path: string) => void | Promise<void>) {
    super(app);
    this.onPick = onPick;
    this.setPlaceholder("Choose a Markdown (.md) or YAML (.yaml) ruleset file...");
  }

  getItems(): TFile[] {
    return getSortedRulesetCandidates(this.app);
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile, _evt: MouseEvent | KeyboardEvent): void {
    void this.onPick(item.path);
  }
}
