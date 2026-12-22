export class Notice {
  constructor(_message: string, _timeout?: number) {}
}

export class Modal {
  contentEl: Record<string, unknown> = {};
  modalEl: Record<string, unknown> = {};
  constructor(_app: unknown) {}
  open(): void {}
  close(): void {}
}

export class Plugin {
  app: Record<string, unknown> = {};
  async loadData(): Promise<unknown> {
    return null;
  }
  async saveData(_data: unknown): Promise<void> {}
  addSettingTab(_tab: unknown): void {}
  addCommand(_cmd: unknown): void {}
  addStatusBarItem(): { setText: (text: string) => void } {
    return { setText: () => {} };
  }
  registerEvent(_ref: unknown): void {}
  registerView(_type: string, _creator: unknown): void {}
}

export class WorkspaceLeaf {
  view: unknown = null;
}

export abstract class ItemView {
  app: unknown;
  leaf: WorkspaceLeaf;
  contentEl: Record<string, unknown> = {};
  containerEl: Record<string, unknown> = {};
  constructor(leaf: WorkspaceLeaf) {
    this.leaf = leaf;
  }
  abstract getViewType(): string;
  abstract getDisplayText(): string;
  getIcon(): string {
    return "document";
  }
  async onOpen(): Promise<void> {}
  async onClose(): Promise<void> {}
}

export class TFolder {
  path = "";
  name = "";
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl: Record<string, unknown> = {};
  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }
  display(): void {}
}

export class Setting {
  constructor(_containerEl: unknown) {}
  setName(_name: string): this {
    return this;
  }
  setDesc(_desc: string): this {
    return this;
  }
  setHeading(): this {
    return this;
  }
  addText(_cb: unknown): this {
    return this;
  }
  addButton(_cb: unknown): this {
    return this;
  }
  addDropdown(_cb: unknown): this {
    return this;
  }
  addToggle(_cb: unknown): this {
    return this;
  }
  addComponent(_cb: unknown): this {
    return this;
  }
}

export class SecretComponent {
  constructor(_app: unknown, _el: unknown) {}
  setValue(_value: string): this {
    return this;
  }
  onChange(_cb: unknown): this {
    return this;
  }
}

export class TFile {
  path = "";
  basename = "";
  extension = "md";
  stat = { mtime: 0 };
}

export abstract class AbstractInputSuggest<T> {
  app: unknown;
  inputEl: unknown;
  constructor(app: unknown, inputEl: unknown) {
    this.app = app;
    this.inputEl = inputEl;
  }
  setValue(_value: string): void {}
  getValue(): string {
    return "";
  }
  close(): void {}
  protected abstract getSuggestions(query: string): T[] | Promise<T[]>;
}

export abstract class FuzzySuggestModal<T> extends Modal {
  setPlaceholder(_placeholder: string): void {}
  abstract getItems(): T[];
  abstract getItemText(item: T): string;
  abstract onChooseItem(item: T, evt: MouseEvent | KeyboardEvent): void;
}

export async function requestUrl(_params: unknown): Promise<{ status: number; text: string }> {
  return { status: 200, text: "{}" };
}

export function setIcon(_el: unknown, _iconId: string): void {}
