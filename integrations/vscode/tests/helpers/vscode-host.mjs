import path from "node:path";
import { EventEmitter } from "node:events";

export function createState() {
  const values = new Map();
  return {
    values,
    get(key, fallback) { return values.has(key) ? values.get(key) : fallback; },
    async update(key, value) { values.set(key, value); },
  };
}

export function createFakeVscode(overrides = {}) {
  const registered = new Map();
  const treeProviders = new Map();
  const executed = [];
  const messages = [];
  const opened = [];
  const output = [];
  const quickPicks = [];
  const openDialogs = [];
  const progressCalls = [];
  const progressReports = [];
  const config = new Map(Object.entries(overrides.config || {}));
  const configScopes = overrides.configScopes || {};
  const vscode = {
    ThemeIcon: class { constructor(id) { this.id = id; } },
    UIKind: { Desktop: 1, Web: 2 },
    TreeItemCollapsibleState: { None: 0 },
    ProgressLocation: { Notification: 15 },
    env: {
      remoteName: overrides.remoteName,
      uiKind: overrides.uiKind || 1,
      openExternal: async (uri) => { opened.push(uri.fsPath); return true; },
    },
    Uri: { file: (fsPath) => ({ scheme: "file", fsPath }) },
    workspace: {
      isTrusted: overrides.isTrusted !== false,
      workspaceFolders: overrides.workspaceFolders || [],
      getConfiguration: () => ({
        get: (key, fallback) => configScopes[key]?.workspaceFolderValue ?? configScopes[key]?.workspaceValue ?? configScopes[key]?.globalValue ?? (config.has(key) ? config.get(key) : fallback),
        inspect: (key) => ({ globalValue: configScopes[key]?.globalValue ?? (config.has(key) ? config.get(key) : undefined), workspaceValue: configScopes[key]?.workspaceValue, workspaceFolderValue: configScopes[key]?.workspaceFolderValue, workspaceLanguageValue: configScopes[key]?.workspaceLanguageValue, workspaceFolderLanguageValue: configScopes[key]?.workspaceFolderLanguageValue }),
      }),
    },
    window: {
      registerTreeDataProvider: (id, provider) => { treeProviders.set(id, provider); return { dispose: () => treeProviders.delete(id) }; },
      createOutputChannel: () => ({ appendLine: (line) => output.push(line), show: () => {}, dispose: () => {} }),
      showWarningMessage: async (message, ...actions) => { messages.push({ type: "warning", message, actions }); return overrides.warningSelector?.(message, actions); },
      showErrorMessage: async (message, ...actions) => { messages.push({ type: "error", message, actions }); return overrides.errorMessageHandler?.(message, actions); },
      showInformationMessage: async (message, ...actions) => { messages.push({ type: "info", message, actions }); return overrides.infoMessageHandler ? overrides.infoMessageHandler(message, actions) : overrides.infoAction; },
      createQuickPick() {
        const events = new EventEmitter();
        const picker = {
          value: "", activeItems: [], selectedItems: [],
          onDidAccept(listener) { events.once("accept", listener); },
          onDidHide(listener) { events.once("hide", listener); },
          onDidTriggerItemButton(listener) { events.once("button", listener); },
          async show() {
            if (overrides.inspectQuickPick?.(picker, item => events.emit("button", { item }))) return;
            const selected = await vscode.window.showQuickPick(picker.items, { placeHolder: picker.placeholder });
            picker.selectedItems = selected ? [selected] : [];
            events.emit(selected ? "accept" : "hide");
          },
          dispose() { events.removeAllListeners(); },
        };
        return picker;
      },
      showQuickPick: async (items, options) => {
        quickPicks.push({ items, options });
        if (overrides.quickPickSelector) return overrides.quickPickSelector(items, options);
        if (Object.prototype.hasOwnProperty.call(overrides, "quickPickItem")) return overrides.quickPickItem;
        return items[0];
      },
      showOpenDialog: async (options) => { openDialogs.push(options); return overrides.openDialogSelector ? overrides.openDialogSelector(options) : overrides.openDialogResult || []; },
      withProgress: async (options, task) => {
        progressCalls.push(options);
        const callbacks = [];
        const result = task({ report: (event) => { overrides.progressReportHandler?.(event); progressReports.push(event); } }, { onCancellationRequested(callback) { callbacks.push(callback); return { dispose() {} }; } });
        if (overrides.cancelProgressImmediately) callbacks.forEach(callback => callback());
        return result;
      },
    },
    commands: {
      executeCommand: async (command, ...args) => { executed.push({ command, args }); return registered.get(command)?.(...args); },
      registerCommand: (name, callback) => { registered.set(name, callback); return { dispose: () => registered.delete(name) }; },
    },
  };
  return { vscode, registered, treeProviders, executed, messages, opened, output, quickPicks, openDialogs, progressCalls, progressReports, config };
}

export function createContext(extensionPath = path.resolve(".")) {
  return { extensionPath, subscriptions: [], globalState: createState() };
}

export function folder(fsPath, scheme = "file") {
  return { uri: { scheme, fsPath } };
}
