const Module = require('module');
const path = require('path');
const ws = process.argv[2];
const cmds = {}; const diags = new Map(); const msgs = [];
const vscode = {
  languages: { createDiagnosticCollection: () => ({ set: (u, d) => diags.set(u.fsPath, d), clear: () => diags.clear(), get: u => diags.get(u.fsPath), dispose() {} }) },
  window: {
    createOutputChannel: () => ({ appendLine: l => msgs.push(l), show() {}, dispose() {} }),
    showInformationMessage: async (m, opts, ...items) => { msgs.push('INFO: ' + m); return typeof opts === 'object' && opts.modal ? 'Write All' : undefined; },
    showWarningMessage: async m => msgs.push('WARN: ' + m), showErrorMessage: async m => msgs.push('ERR: ' + m),
    withProgress: async (o, fn) => fn({ report() {} }),
    showQuickPick: async items => items[0], showTextDocument: async () => {}, activeTextEditor: undefined,
    createTerminal: () => ({ show() {}, sendText: t => msgs.push('TERM: ' + t) }),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ws } }],
    getConfiguration: () => ({ get: (k, d) => d, update: async () => {} }),
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
    openTextDocument: async o => ({ uri: { toString: () => 'untitled' }, content: o.content }),
  },
  commands: { registerCommand: (n, f) => (cmds[n] = f, { dispose() {} }), executeCommand: async (...a) => msgs.push('CMD: ' + a[0]) },
  Uri: { file: f => ({ fsPath: f, toString: () => 'file://' + f }), parse: s => ({ fsPath: s, toString: () => s }) },
  Range: class { constructor(...a) { this.a = a; } }, Diagnostic: class { constructor(r, m, s) { this.message = m; this.severity = s; } },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 }, ProgressLocation: { Notification: 15 }, ViewColumn: { Beside: -2 }, ConfigurationTarget: { Workspace: 2 },
};
const orig = Module._load;
Module._load = function (req, ...rest) { return req === 'vscode' ? vscode : orig.call(this, req, ...rest); };
const ext = require(path.resolve(__dirname, '../dist/extension.js'));
ext.activate({ subscriptions: [] });
(async () => {
  console.log('commands:', Object.keys(cmds).join(', '));
  await cmds['podspecToSpm.convertWorkspace']();
  console.log(msgs.join('\n'));
  console.log('Problems entries:', [...diags.entries()].map(([f, d]) => `${path.relative(ws, f)}: ${d.length}`).join(' | '));
  msgs.length = 0;
  await cmds['podspecToSpm.validate']();
  console.log(msgs.slice(-3).join('\n'));
})();
