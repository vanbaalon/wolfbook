"use strict";
/*
 *  wolfbook
 *
 *  Copyright (c) 2026 Nikolay Gromov. All rights reserved.
 *  Licensed under the Apache License, Version 2.0.
 *
 *  LSP client layer based on vscode-wolfram by Wolfram Research (Apache 2.0).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.deactivate = exports.activate = void 0;
const open = require('open');
const path = require('path');
const os = require('os');
const fs = require('fs');
// Module-level controller reference so deactivate() can call quitKernel().
let _activeController = null;
let _activeKernelManager = null;
let _windowClosing = false;
const find_kernel_1 = require("./find-kernel");
const vscode = require("vscode");
const controller_1 = require("./controller");
const { scrollLog } = controller_1;
const { devLog, LOG_CHANNELS } = require('./utils/dev-logger');
const serializer_1 = require("./serializer");
const unicode_replacer_1 = require("./unicode-replacer");
const escape_mode_1 = require("./escape-mode");
const _scrollMgr = require("./scroll/manager");
const notebook_settings_1 = require("./notebook-settings");
const vscode_1 = require("vscode");
const node_1 = require("vscode-languageclient/node");
const configCompat = require('./config-compat');
const _tools = require('./tools/index');
const { wlSanitizeForLSP } = require('./namedchars');
const { splitIntoSubexpressions } = require('./utils/wl-parse');
const { associateNotebook } = require('./kernel/association');

/** Convert hover Markdown text to a minimal HTML string for the Watch panel. */

const NOTEBOOK_TYPE = 'extended-wolfram-notebook';
let extensionKernel = new find_kernel_1.FindKernel();
let client;
let wolframTmpDir;
let _activeLspLifecycle = null;
let implicitTokensDecorationType = vscode.window.createTextEditorDecorationType({});
async function activate(context) {
    // One definition of "standalone" (host.js); `when` clauses read this key.
    vscode.commands.executeCommand('setContext', 'wolfbook.host.standalone', require('./host').isStandalone());
    _windowClosing = false;
    // Resolve the diagnostic-log root before anything can write. Logs go to
    // globalStorage, never the workspace — see utils/log-paths.js.
    require('./utils/log-paths').init(context);
    require('./agent-accounts').register(context);
    require('./local-theme').register(context);

    // Show a loading indicator while the extension activates
    const _loadingStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    _loadingStatus.text = '$(loading~spin) Wolfbook loading…';
    _loadingStatus.show();
    const _dismissLoading = () => { try { _loadingStatus.dispose(); } catch (_) {} };
    // Dismiss after activation completes (end of this function)
    // or after 8s safety timeout
    const _loadingTimeout = setTimeout(_dismissLoading, 8000);

    await configCompat.migrateLegacySettings([
        'evalMode',
        'lsp.serverEnabled',
        'notebook.kernelEnabled',
        'editor.autoReplaceUnicode',
        'timeout_warning_enabled',
        'systemKernel',
        'advanced.lsp.ServerLogDirectory',
        'advanced.notebook.logDirectory',
        'advanced.lsp.command',
        'lsp.implicitTokens',
        'lsp.semanticTokens',
        'lsp.ignoreUnicodeCharacters',
        'editor.globalSymbolColor',
        'notebook.rendering.invertBrightnessInDarkThemes',
        'notebook.rendering.imageScalingFactor',
        'notebook.rendering.outputFormat',
        'notebook.rendering.lineBreaking.baseFontSizePx',
        'notebook.rendering.lineBreaking.indentStep',
        'notebook.rendering.lineBreaking.maxDelimDepth',
        'notebook.rendering.lineBreaking.maxIterations',
        'notebook.rendering.lineBreaking.compact',
        'notebook.textOutput.pageWidth',
        'notebook.print.pageWidth',
        'notebook.customCSS'
    ]);
    const _legacyLineBreaking = vscode.workspace.getConfiguration('wolfram').inspect('notebook.rendering.lineBreaking');
    const _newLineBreaking = vscode.workspace.getConfiguration('wolfbook').inspect('notebook.rendering.lineBreakingEnabled');
    const _hasNewLineBreaking = _newLineBreaking && (
        _newLineBreaking.workspaceFolderValue !== undefined
        || _newLineBreaking.workspaceValue !== undefined
        || _newLineBreaking.globalValue !== undefined
    );
    if (!_hasNewLineBreaking && _legacyLineBreaking) {
        if (_legacyLineBreaking.workspaceFolderValue !== undefined) {
            await vscode.workspace.getConfiguration('wolfbook').update('notebook.rendering.lineBreakingEnabled', _legacyLineBreaking.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder);
        }
        if (_legacyLineBreaking.workspaceValue !== undefined) {
            await vscode.workspace.getConfiguration('wolfbook').update('notebook.rendering.lineBreakingEnabled', _legacyLineBreaking.workspaceValue, vscode.ConfigurationTarget.Workspace);
        }
        if (_legacyLineBreaking.globalValue !== undefined) {
            await vscode.workspace.getConfiguration('wolfbook').update('notebook.rendering.lineBreakingEnabled', _legacyLineBreaking.globalValue, vscode.ConfigurationTarget.Global);
        }
    }

    const config = configCompat.getConfiguration();
    // Agent notebook work can run without taking editor focus. Register the
    // opt-in Follow Agent UI before any LM/MCP tools can fire.
    require('./tools/shared').registerAgentFollow(context);

    // Hoisted here so wolfram.expandHoverDoc command (registered below) can close over it
    // even though the LSP client (which populates it) is set up later.
    const _hoverDocCache = new Map();  // key → full vscode.Hover

    // Setup the menu
    context.subscriptions.push(vscode_1.commands.registerCommand('wolfbook.OpenNotebook', (name) => { if (name) {
        open(name.fsPath);
    } }));
    context.subscriptions.push(vscode_1.commands.registerCommand('wolfbook.DownloadWolframEngine', onDownloadWolframEngine));
    // ---- Are our keyboard shortcuts wanted? ----------------------------------
    //
    // Every Wolfbook keybinding is now gated on one of these, so a reader who
    // wants their own bindings back can have them without uninstalling. They
    // default ON: the shortcuts are most of what makes the notebook usable.
    //
    // Kept as context keys rather than read in each command, because a command
    // that runs and does nothing has still TAKEN the key from whatever else
    // wanted it — which is the whole complaint.
    const _applyKeybindingContexts = () => {
        const cfg = vscode.workspace.getConfiguration('wolfbook.keybindings');
        for (const [key, ctx] of [['notebook', 'wolfbook.keysNotebook'], ['tex', 'wolfbook.keysTex']]) {
            let on = true;
            try { on = cfg.get(key, true) !== false; } catch (_) {}
            try { vscode.commands.executeCommand('setContext', ctx, on); } catch (_) {}
        }
    };
    _applyKeybindingContexts();
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('wolfbook.keybindings')) _applyKeybindingContexts();
        }),
    );
    // No viewer is open at activation; say so, or a stale key from a previous
    // window would leave the .tex shortcuts live with nothing behind them.
    try { vscode.commands.executeCommand('setContext', 'wolfbook.texViewerOpen', false); } catch (_) {}
    // A cell editor scrolled out of view and back is a NEW editor object with no
    // decorations on it, so the running-lines mark has to be re-applied or it
    // silently disappears part-way through a long computation.
    context.subscriptions.push(
        vscode.window.onDidChangeVisibleTextEditors(() => {
            try { require('./execution/running-lines').refresh(); } catch (_) {}
        }),
        { dispose: () => { try { require('./execution/running-lines').dispose(); } catch (_) {} } },
    );
    context.subscriptions.push(vscode.commands.registerCommand("wolfbook.openConfigurations", async () => {
        await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:wolfbook.wolfbook");
    }));

    // ── Select Kernel command ──────────────────────────────────────────────
    context.subscriptions.push(vscode.commands.registerCommand("wolfbook.selectKernel", async () => {
        const { FindKernel } = require('./find-kernel');
        const finder = new FindKernel();
        const kernels = finder.discoverKernels();
        const current = configCompat.getSetting("systemKernel", "Automatic");

        const items = [];
        // "Automatic" option
        items.push({
            label: '$(sparkle) Automatic',
            description: kernels.length > 0 ? `→ ${kernels[0].label}` : '',
            detail: 'Use the first detected kernel',
            _path: 'Automatic',
            picked: current === 'Automatic'
        });
        // Each discovered kernel
        for (const k of kernels) {
            const isCurrent = current === k.path;
            items.push({
                label: `${isCurrent ? '$(check) ' : ''}${k.label}`,
                description: k.description,
                detail: k.path,
                _path: k.path,
                picked: isCurrent
            });
        }
        // Browse option
        items.push({
            label: '$(folder-opened) Browse…',
            description: '',
            detail: 'Choose a custom kernel executable',
            _path: '__browse__'
        });

        const pick = await vscode.window.showQuickPick(items, {
            title: 'Select Wolfram Kernel',
            placeHolder: 'Choose a kernel (current: ' + (current === 'Automatic' ? 'Automatic' : current) + ')',
            matchOnDetail: true
        });
        if (!pick) return;

        let selectedPath = pick._path;
        if (selectedPath === '__browse__') {
            const uris = await vscode.window.showOpenDialog({
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                title: 'Select Wolfram Kernel Executable',
                openLabel: 'Select Kernel'
            });
            if (!uris || uris.length === 0) return;
            selectedPath = uris[0].fsPath;
        }

        await configCompat.updateSetting("systemKernel", selectedPath, vscode.ConfigurationTarget.Global);
        const action = await vscode.window.showInformationMessage(
            `Kernel set to: ${selectedPath}. Restart kernel to apply.`,
            'Restart Kernel'
        );
        if (action === 'Restart Kernel') {
            await vscode.commands.executeCommand('wolfbook.restartKernel');
        }
    }));

    // Register settings command early — before kernel guard, so it works even without a kernel
    (0, notebook_settings_1.registerNotebookSettings)(context);
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Notebook settings registered (early)');

    // ── Debugger (Stages 4-7) ── instantiated early so keybindings work immediately
    const { BreakpointManager }    = require('./debugger/breakpointManager');
    const { WatchPanelProvider, VIEW_ID: DBG_VIEW_ID } = require('./debugger/watchPanel');
    const { AskSpecialistPanel, VIEW_ID: ASK_VIEW_ID } = require('./tools/askSpecialistPanel');
    const { DebugController }      = require('./debugger/debugController');
    const { WolframDebugAdapter }  = require('./debugger/wolframDebugAdapter');

    let _controllerResolver = () => controller;
    const _bpMgr       = new BreakpointManager(context);
    // Seed _bpMgr from any native breakpoints already present (set before this workspace loaded)
    for (const bp of vscode.debug.breakpoints) {
        if (!(bp instanceof vscode.SourceBreakpoint)) continue;
        if (bp.location.uri.scheme !== 'vscode-notebook-cell') continue;
        _bpMgr.addBreakpointAt(bp.location.uri.toString(), bp.location.range.start.line);
    }
    const _watchPanel  = new WatchPanelProvider(context);
    const _askPanel    = new AskSpecialistPanel();
    const _debugCtrl   = new DebugController(() => _controllerResolver(), _bpMgr, _watchPanel);

    // ── Evaluate Selection ─────────────────────────────────────────────────
    const evalSel = require('./editor/evaluateSelection');
    evalSel.register(context, () => _controllerResolver(), _watchPanel);
    // The client id is assigned further down in activate(); pass a getter so the
    // copied reference can name the window the MCP tools route on.
    require('./editor/cell-reference').register(context, () => _clientId);
    require('./execution/global-symbols').register(context);

    // ── WL Code Formatter ──────────────────────────────────────────────────
    // Callable from outside the try block (e.g. wolfbook.executeCell) once
    // the formatter module loads.  Null if the module failed to load.
    let _autoFormatCell = null;

    try {
        const { format: wlFormat } = require('./wl-formatter');

        function _getFormatterOpts(overrides) {
            const cfg = vscode.workspace.getConfiguration('wolfbook');
            return {
                lineWidth: cfg.get('formatter.pageLength', 150),
                replaceNamedChars: cfg.get('formatter.replaceNamedChars', false),
                replaceMultiply: cfg.get('formatter.replaceMultiply', false),
                ...overrides
            };
        }

        function _formatDocument(editor, opts) {
            const doc  = editor.document;
            const text = doc.getText();
            let formatted;
            try {
                formatted = wlFormat(text, opts);
            } catch (e) {
                vscode.window.showErrorMessage('Wolfbook formatter error: ' + e.message);
                return Promise.resolve(false);
            }
            const edits = _computeMinimalEdits(doc, text, formatted);
            if (edits.length === 0) return Promise.resolve(true);
            const wsEdit = new vscode.WorkspaceEdit();
            wsEdit.set(doc.uri, edits);
            return vscode.workspace.applyEdit(wsEdit);
        }

        _autoFormatCell = (editor) => _formatDocument(editor,
            _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true }));

        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.format', () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            _formatDocument(editor, _getFormatterOpts({}));
        }));

        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.formatWithUTF', () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            return _formatDocument(editor, _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true }));
        }));

        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.formatWithUTFWide', () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            _formatDocument(editor, _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true, lineWidth: 200 }));
        }));

        // Compute minimal TextEdits so formatting doesn't nuke the undo stack.
        // Splits old/new text into lines, finds the first and last differing line,
        // and returns a single replacement covering only the changed region.
        function _computeMinimalEdits(doc, oldText, newText) {
            const oldLines = oldText.split('\n');
            const newLines = newText.split('\n');
            // Find first differing line
            let top = 0;
            while (top < oldLines.length && top < newLines.length && oldLines[top] === newLines[top]) top++;
            if (top === oldLines.length && oldLines.length === newLines.length) return []; // identical
            // Find last differing line (from end)
            let botOld = oldLines.length - 1;
            let botNew = newLines.length - 1;
            while (botOld > top && botNew > top && oldLines[botOld] === newLines[botNew]) { botOld--; botNew--; }
            const startPos = new vscode.Position(top, 0);
            const endPos = top <= botOld
                ? new vscode.Position(botOld, oldLines[botOld].length)
                : new vscode.Position(top, 0);
            const replacement = newLines.slice(top, botNew + 1).join('\n');
            return [vscode.TextEdit.replace(new vscode.Range(startPos, endPos), replacement)];
        }

        context.subscriptions.push(
            vscode.languages.registerDocumentFormattingEditProvider(
                [{ language: 'wolfram' }, { scheme: 'vscode-notebook-cell', language: 'wolfram' }],
                {
                    provideDocumentFormattingEdits(doc) {
                        if (doc.languageId === 'markdown') return [];
                        const text = doc.getText();
                        try {
                            const formatted = wlFormat(text, _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true }));
                            if (formatted === text) return [];
                            return _computeMinimalEdits(doc, text, formatted);
                        } catch (e) {
                            return [];
                        }
                    }
                }
            )
        );

        context.subscriptions.push(
            vscode.languages.registerDocumentRangeFormattingEditProvider(
                [{ language: 'wolfram' }, { scheme: 'vscode-notebook-cell', language: 'wolfram' }],
                {
                    provideDocumentRangeFormattingEdits(doc, range) {
                        if (doc.languageId === 'markdown') return [];
                        const text = doc.getText(range);
                        try {
                            const formatted = wlFormat(text, _getFormatterOpts({}));
                            if (formatted === text) return [];
                            return [vscode.TextEdit.replace(range, formatted)];
                        } catch (e) {
                            return [];
                        }
                    }
                }
            )
        );

        // ── Auto-format on Enter (when wolfbook.formatter.autoFormat is enabled) ──
        // Strategy: intercept Enter via a keybinding → command.
        //   1. Format the document FIRST (no newline in the text yet, so formatter
        //      won't strip it and offsets won't shift).
        //   2. await applyEdit so the document is updated.
        //   3. Insert '\n' at the current cursor position in the formatted text.
        // The cursor ends up on the freshly-inserted blank line, correct position.
        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.handleEnter', async () => {
            const cfg = vscode.workspace.getConfiguration('wolfbook');
            if (!cfg.get('formatter.autoFormat', false)) {
                return vscode.commands.executeCommand('default:type', { text: '\n' });
            }

            const editor = vscode.window.activeTextEditor;
            if (!editor) return vscode.commands.executeCommand('default:type', { text: '\n' });

            const doc = editor.document;
            const isWolfram = doc.languageId === 'wolfram' ||
                doc.fileName.endsWith('.evsnb') || doc.fileName.endsWith('.vsnb');
            if (!isWolfram) return vscode.commands.executeCommand('default:type', { text: '\n' });

            // Format first — cursor stays at its pre-Enter position in the formatted result
            await _formatDocument(editor, _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true }));

            // Now insert the newline; cursor lands on the new blank line
            await vscode.commands.executeCommand('default:type', { text: '\n' });
        }));


        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.formatNotebook', async () => {
            const nb = vscode.window.activeNotebookEditor?.notebook;
            if (!nb) {
                vscode.window.showInformationMessage('No active notebook.');
                return;
            }
            const opts = _getFormatterOpts({ replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true });
            const we = new vscode.WorkspaceEdit();
            let count = 0;
            for (const cell of nb.getCells()) {
                if (cell.kind !== vscode.NotebookCellKind.Code) continue;
                const doc = cell.document;
                const text = doc.getText();
                try {
                    const formatted = wlFormat(text, opts);
                    if (formatted !== text) {
                        const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(text.length));
                        we.replace(doc.uri, fullRange, formatted);
                        count++;
                    }
                } catch (e) { /* skip cells that fail to parse */ }
            }
            if (count > 0) {
                await vscode.workspace.applyEdit(we);
                vscode.window.showInformationMessage(`Formatted ${count} cell(s).`);
            }
        }));

        // ── Format + Execute (Shift+Enter in edit mode) ────────────────────────
        // Bound to shift+enter when editorTextFocus is true, so activeTextEditor
        // is guaranteed to be the cell's Monaco editor.  Format first, then
        // delegate to wolfbook.executeCell for the actual cell execution.
        context.subscriptions.push(vscode.commands.registerCommand('wolfbook.formatAndExecute', async () => {
            const _cfg = vscode.workspace.getConfiguration('wolfbook');
            if (_cfg.get('formatter.autoFormat', false)) {
                const _ed = vscode.window.activeTextEditor;
                if (_ed) {
                    const _doc = _ed.document;
                    const _isWolfram = _doc.languageId === 'wolfram' ||
                        _doc.fileName.endsWith('.evsnb') || _doc.fileName.endsWith('.vsnb');
                    if (_isWolfram) {
                        await _formatDocument(_ed, _getFormatterOpts({
                            replaceNamedChars: true, replaceMultiply: true, replacePartBrackets: true
                        }));
                    }
                }
            }
            await vscode.commands.executeCommand('wolfbook.executeCell');
        }));

        devLog(LOG_CHANNELS.EXTENSION, '[Extension] WL code formatter registered');
    } catch (e) {
        console.error('[Extension] WL formatter failed to load, skipping:', e.message);
    }

    // ── Wolfram math insertion shortcuts ──────────────────────────────────────

    // Ctrl+/ — wrap selection as fraction: (selection)/(|)
    //          or, with no selection, append /(|) to everything left of cursor on the line
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.wrapFraction', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const sel = editor.selection;
        if (sel.isEmpty) {
            // No selection: take from line start to cursor, append /(|) without extra parens
            const lineStart = new vscode.Position(sel.active.line, 0);
            const leftText  = editor.document.getText(new vscode.Range(lineStart, sel.active));
            const newText   = `${leftText}/()`;
            const startOffset = editor.document.offsetAt(lineStart);
            editor.edit(eb => eb.replace(new vscode.Range(lineStart, sel.active), newText)).then(() => {
                const cursorPos = editor.document.positionAt(startOffset + newText.length - 1);
                editor.selection = new vscode.Selection(cursorPos, cursorPos);
            });
        } else {
            // Selection: wrap in parens → (selection)/(|)
            const selectedText = editor.document.getText(sel);
            const newText = `(${selectedText})/()`;
            const startOffset = editor.document.offsetAt(sel.start);
            editor.edit(eb => eb.replace(sel, newText)).then(() => {
                const cursorPos = editor.document.positionAt(startOffset + newText.length - 1);
                editor.selection = new vscode.Selection(cursorPos, cursorPos);
            });
        }
    }));

    // Cmd+2 — wrap selection as Sqrt[selection|]
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.wrapSqrt', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const sel = editor.selection;
        const selectedText = editor.document.getText(sel);
        const newText = `Sqrt[${selectedText}]`;
        const startOffset = editor.document.offsetAt(sel.start);
        editor.edit(eb => eb.replace(sel, newText)).then(() => {
            const cursorPos = editor.document.positionAt(startOffset + newText.length - 1);
            editor.selection = new vscode.Selection(cursorPos, cursorPos);
        });
    }));

    // option+) / option+] / option+} — wrap expression-to-the-left in matching brackets
    // option+) / option+] / option+} — wrap the sub-expression containing the cursor in brackets.
    // Uses the same splitIntoSubexpressions logic as the kernel execution path to find boundaries.
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.wrapBracket', (openBracket) => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const CLOSE = { '(': ')', '[': ']', '{': '}' };
        const closeBracket = CLOSE[openBracket];
        if (!closeBracket) return;

        const doc = editor.document;
        const cursorLine = editor.selection.active.line;
        const cursorChar = editor.selection.active.character;

        // Split the full cell text into top-level sub-expressions using the shared parser.
        const cellText = doc.getText();
        const parts = splitIntoSubexpressions(cellText);

        // Find which part the cursor is in (cursor line falls within [startLine, endLine]).
        const part = parts.find(p => cursorLine >= p.startLine && cursorLine <= p.endLine)
                  || parts[parts.length - 1];

        // Find where the part starts in the document — skip leading whitespace.
        const partStartLineText = doc.lineAt(part.startLine).text;
        const leadingSpaces = partStartLineText.length - partStartLineText.trimStart().length;
        const insertStart = new vscode.Position(part.startLine, leadingSpaces);

        // Insert openBracket at expression start, closeBracket at cursor.
        const cursorPos = editor.selection.active;
        editor.edit(eb => {
            eb.insert(cursorPos, closeBracket);
            eb.insert(insertStart, openBracket);
        }).then(() => {
            const sameLineShift = (insertStart.line === cursorPos.line) ? 1 : 0;
            const finalPos = new vscode.Position(
                cursorPos.line,
                cursorPos.character + sameLineShift + 1
            );
            editor.selection = new vscode.Selection(finalPos, finalPos);
        });
    }));

    // Register the Watch Panel webview view provider
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(DBG_VIEW_ID, _watchPanel,
            { webviewOptions: { retainContextWhenHidden: true } })
    );

    // Register the Ask Specialist Panel webview view provider
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ASK_VIEW_ID, _askPanel,
            { webviewOptions: { retainContextWhenHidden: true } })
    );

    // ── Oberon (research-agent layer) ─────────────────────────────────────
    // Foundation surface: activity-bar container, sidebar Control Room,
    // editor-tab Run Inspector, telemetry bus, RunManager, settings & roles.
    // Real Planner / Fairy / Reviewer / Wards land in MVP-1+.
    let _oberon = null;
    try {
        const oberon = require('./oberon');
        _oberon = oberon.activate(context);
        if (_oberon && _oberon.runManager) {
            _watchPanel.setFairyRunActive(!!_oberon.runManager.isActive);
        }
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Oberon foundation activated');
        // Feed Fairy telemetry (steps/cost/status) into the watch panel's Agents-tab
        // history so a launched run's metrics land on its prompt entry.
        if (_oberon && _oberon.bus && typeof _oberon.bus.on === 'function') {
            _oberon.bus.on('event', ev => {
                try { _watchPanel.onFairyEvent(ev); } catch (_) { /* never break the run */ }
            });
        }
    } catch (e) {
        console.error('[Extension] Oberon failed to activate, skipping:', e && e.stack || e);
    }

    // ── Watch panel background: track active .wb notebook ─────────────────
    function _updateWatchPanelBg() {
        const nb     = vscode.window.activeNotebookEditor;
        const isWb   = nb && nb.notebook.uri.fsPath.endsWith('.wb');
        const colors = isWb
            ? (vscode.workspace.getConfiguration('workbench').get('colorCustomizations') || {})
            : {};
        _watchPanel.setBackground(isWb ? (colors['notebook.cellEditorBackground'] || null) : null);
    }
    context.subscriptions.push(
        vscode.window.onDidChangeActiveNotebookEditor(() => _updateWatchPanelBg()),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('workbench.colorCustomizations')) _updateWatchPanelBg();
        })
    );
    _updateWatchPanelBg();

    // ── DAP adapter factory + config provider ──────────────────────────────
    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory('wolfram', {
            createDebugAdapterDescriptor(_session) {
                return new vscode.DebugAdapterInlineImplementation(
                    new WolframDebugAdapter(_debugCtrl, _bpMgr, () => _controllerResolver())
                );
            }
        })
    );
    context.subscriptions.push(
        vscode.debug.registerDebugConfigurationProvider('wolfram', {
            resolveDebugConfiguration(_folder, config) {
                if (!config.cellUri) {
                    const editor = vscode.window.activeNotebookEditor;
                    if (editor && editor.selections.length > 0) {
                        const cell = editor.notebook.cellAt(editor.selections[0].start);
                        config.cellUri = cell.document.uri.toString();
                    }
                }
                config.type    = config.type    || 'wolfram';
                config.request = config.request || 'launch';
                config.name    = config.name    || 'Debug Cell';
                return config;
            }
        })
    );

    // Helper: get the currently-focused notebook cell
    function _getFocusedCell() {
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) return null;
        const sel = editor.selections;
        if (!sel || sel.length === 0) return null;
        return editor.notebook.cellAt(sel[0].start);
    }

    // ── Debug commands ──────────────────────────────────────────────────────
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.debugCell', () => {
        // Capture the cell URI NOW — before startDebugging() shifts focus away from
        // the notebook editor (opening the Run & Debug panel changes activeNotebookEditor).
        const cell = _getFocusedCell();
        if (!cell) { vscode.window.showInformationMessage('Select a code cell to debug.'); return; }
        vscode.debug.startDebugging(undefined, {
            type:    'wolfram',
            request: 'launch',
            name:    'Debug Cell',
            cellUri: cell.document.uri.toString(),
        });
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.stepOver',  () => _debugCtrl.stepOver()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.stepInto',  () => _debugCtrl.stepInto()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.stepOut',   () => _debugCtrl.stepOut()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.continueToBreakpoint', () => _debugCtrl.continueRun()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.continueToEnd', () => _debugCtrl.runToEnd()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.stop',      () => _debugCtrl.stop()));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.toggleBreakpoint', () => {
        // Delegate to the native VS Code breakpoint toggle — this creates a proper
        // SourceBreakpoint which syncs to _bpMgr via onDidChangeBreakpoints and
        // shows in the VS Code Breakpoints panel.
        vscode.commands.executeCommand('editor.debug.action.toggleBreakpoint');
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.clearTimings', () => {
        // Exposed for manual palette use; normally auto-cleared on cell edit.
        const cell = _getFocusedCell();
        if (cell) _bpMgr.clearBreakpoints(cell); // clears BP decorations too
        // Timing clear is internal to debugCtrl — trigger via a cell edit event is preferred
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.debug.openWatchInEditor', async (arg) => {
        // Invoked from debug/variables/context right-click menu.
        // VS Code passes the selected tree item; extract the expression and displayed value defensively.
        const expr       = arg?.variable?.evaluateName ?? arg?.variable?.name ?? arg?.evaluateName ?? arg?.name ?? '';
        const displayed  = arg?.variable?.value        ?? arg?.value          ?? '';
        if (!expr && !displayed) return;
        // Prefer the cached full value (already fetched at each pause via wolfbookDebug$GetWatchValues)
        const label      = expr || displayed;
        const cached     = _debugCtrl.lastWatchValues.find(v => v.name === label);
        const fullVal    = cached?.full ?? displayed;
        _debugCtrl._openWatchInEditor(label, fullVal);
    }));
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Debug commands registered (Stages 4-7)');

    // ── Breakpoint sync ──────────────────────────────────────────────────────
    // Native SourceBreakpoints (gutter click, F9, Breakpoints panel) are the
    // single source of truth.  We mirror them into _bpMgr so the Watch panel
    // can list them and so startDebugCell() can read them at launch time.
    // When a wolfram DAP session is active, VS Code sends `setBreakpoints` DAP
    // requests instead — the adapter handles those; we skip here to avoid races.
    {
        context.subscriptions.push(
            vscode.debug.onDidChangeBreakpoints(e => {
                if (vscode.debug.activeDebugSession?.type === 'wolfram') return;
                for (const bp of e.added) {
                    if (!(bp instanceof vscode.SourceBreakpoint)) continue;
                    const uri = bp.location.uri;
                    if (uri.scheme !== 'vscode-notebook-cell') continue;
                    const uriStr = uri.toString();
                    const line   = bp.location.range.start.line;
                    _bpMgr.addBreakpointAt(uriStr, line);
                    devLog(LOG_CHANNELS.DEBUGGER, '[wolfbook-bp] synced native add at line', line);
                }
                for (const bp of e.removed) {
                    if (!(bp instanceof vscode.SourceBreakpoint)) continue;
                    const uri = bp.location.uri;
                    if (uri.scheme !== 'vscode-notebook-cell') continue;
                    const uriStr = uri.toString();
                    const line   = bp.location.range.start.line;
                    _bpMgr.removeBreakpointLine(uriStr, line);
                    devLog(LOG_CHANNELS.DEBUGGER, '[wolfbook-bp] synced native remove at line', line);
                }
            })
        );
    }

    let mainKernel = extensionKernel.resolveKernel();
    const download_WEngine_MDString = new vscode.MarkdownString(`[Download Wolfram Engine for kernel support.](https://www.wolfram.com/engine/)`);
    download_WEngine_MDString.supportHtml = true;
    download_WEngine_MDString.isTrusted = true;
    /*
        kernel setting is Automatic and kernel could not be found. As LSP and Notebook kernels
        are same as mainKernel, these kernels will also be missing. So no point of going further.
        Show error message here.
    */
    let kernelAvailable = true;
    if (mainKernel === "kernel-not-found") {
        vscode.window.showWarningMessage("Kernel is not found in the default location. Either change \"System Kernel\" in the configuration or " + download_WEngine_MDString.value);
        kernelAvailable = false;
    }
    else if (!fs.existsSync(mainKernel)) {
        vscode.window.showWarningMessage("Kernel executable path does not exist: " + mainKernel + ". Either change \"System Kernel\" in the configuration or " + download_WEngine_MDString.value);
        kernelAvailable = false;
    }
    // Add Terminal
    let terminalKernel = mainKernel;
    if (process.platform === "win32") {
        terminalKernel = terminalKernel.replace("WolframKernel.exe", "wolfram.exe");
    }
    ;
    context.subscriptions.push(vscode_1.commands.registerCommand('createWolframScriptTerminal', () => {
        if (!kernelAvailable) {
            vscode.window.showWarningMessage("Kernel is not available. Configure \"System Kernel\" first.");
            return;
        }
        // Reads systemKernel configuration value, and resolve the kernel
        // For defaulkt value, it will resolve to the actual path
        // For any kernel path is given in the configuration, it will be used
        const wolframscriptTerminal = vscode_1.window.createTerminal(`WolframKernel`, terminalKernel);
        wolframscriptTerminal.show();
    }));
    // Setup Notebook client
    const { KernelManager } = require('./kernel/manager');
    const { reserveKernelLabel, releaseKernelLabel, renameKernelLabel } = require('./kernel/label-registry');
    let kernelManager;
    let _startLanguageServer = () => {};
    let controller = new controller_1.WolframNotebookKernel(context, {
        controllerLabel: 'Wolfram K1',
        autoQuitWhenUnselected: false,
        autoSelectActive: false,
        claimNotebook: nb => !kernelManager || kernelManager.bindingFor(nb)?.controller === controller,
    });
    kernelManager = new KernelManager(context, {
        experimental: config.get('kernels.experimentalIsolation', false),
        maximum: config.get('kernels.maximum', 3),
        retainUnusedDays: config.get('kernels.retainUnusedDays', 7),
        newNotebookDefaultSlot: config.get('kernels.defaultForNewNotebooks', ''),
        labelAllocator: reserveKernelLabel,
        labelReleaser: releaseKernelLabel,
        labelRenamer: renameKernelLabel,
        factory: async () => {
            let isolated;
            isolated = new controller_1.WolframNotebookKernel(context, {
                controllerId: `wolfram-notebook-kernel-${Date.now()}-${Math.random().toString(16).slice(2)}`,
                controllerLabel: 'Wolfram isolated',
                autoQuitWhenUnselected: false,
                autoSelectActive: false,
                claimNotebook: nb => kernelManager.bindingFor(nb)?.controller === isolated,
            });
            isolated.preExecuteHook = controller.preExecuteHook;
            isolated._onKernelReady = () => { _startLanguageServer(); _debugCtrl.refreshLiveWatch(); _refreshKernelIdentity?.(); };
            return isolated;
        },
    });
    _activeKernelManager = kernelManager;
    const _defaultKernelEntry = kernelManager.addDefault(controller);
    context.subscriptions.push({ dispose: () => kernelManager.releaseLabels() });
    controller._controller.label = `Wolfram ${_defaultKernelEntry.label}`;
    let _refreshKernelIdentity = () => {};
    const _trackedKernelControllers = new WeakSet();
    const _trackBuiltInKernelSelection = (entry, useDefault = false) => {
        if (_trackedKernelControllers.has(entry.controller)) return null;
        _trackedKernelControllers.add(entry.controller);
        const disposable = entry.controller._controller.onDidChangeSelectedNotebooks(
            event => _kernelPicker.selectionChanged(entry, event));
        // Remote entries own their subscription (disposed on eviction); local
        // entries live for the window, so context.subscriptions is fine.
        if (entry.remote) {
            (entry._disposables = entry._disposables || []).push(disposable);
        } else {
            context.subscriptions.push(disposable);
        }
        return disposable;
    };
    const _kernelPicker = require('./kernel/picker').createKernelPicker(vscode, kernelManager, {
        track: entry => _trackBuiltInKernelSelection(entry, false),
        refresh: () => _refreshKernelIdentity?.(),
    });
    _trackBuiltInKernelSelection(_defaultKernelEntry, true);
    // Keep VS Code's controller affinity in step with KernelManager bindings —
    // see kernel/affinity.js for why an MCP bind needs this.
    const { syncBindingAffinities } = require('./kernel/affinity');
    context.subscriptions.push(kernelManager.onDidChange(() => syncBindingAffinities(vscode, kernelManager)));
    const _startNewKernelForNotebook = notebook => _kernelPicker.start(notebook);
    context.subscriptions.push(vscode.workspace.onDidCloseNotebookDocument(notebook => _kernelPicker.forget(notebook)));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('wolfbook.kernels.defaultForNewNotebooks')) {
            kernelManager.setNewNotebookDefaultSlot(
                vscode.workspace.getConfiguration('wolfbook').get('kernels.defaultForNewNotebooks', ''));
        }
        if (event.affectsConfiguration('wolfbook.kernels.maximum')) {
            kernelManager.maximum = Math.max(1,
                Number(vscode.workspace.getConfiguration('wolfbook').get('kernels.maximum', 3)) || 3);
        }
    }));
    // VS Code's native kernel picker only displays NotebookControllers, not
    // arbitrary commands. A lightweight action controller makes creation
    // available in that same list; it immediately hands selection to the real
    // controller after the user confirms the resource cost.
    const _newKernelActionController = vscode.notebooks.createNotebookController(
        'wolfram-start-new-kernel', 'extended-wolfram-notebook', '＋ Start New Wolfram Kernel…'
    );
    _newKernelActionController.supportedLanguages = controller._controller.supportedLanguages;
    _newKernelActionController.executeHandler = async cells => {
        const notebook = cells?.[0]?.notebook || vscode.window.activeNotebookEditor?.notebook;
        if (notebook) await _startNewKernelForNotebook(notebook);
    };
    context.subscriptions.push(_newKernelActionController,
        _newKernelActionController.onDidChangeSelectedNotebooks(async event => {
            if (event.selected) await _startNewKernelForNotebook(event.notebook);
        }));
    kernelManager.restore().then(entries => {
        for (const entry of entries) {
            _trackBuiltInKernelSelection(entry, false);
            for (const notebook of vscode.workspace.notebookDocuments || []) {
                if (kernelManager.explicitBindingFor(notebook)?.id === entry.id) {
                    entry.controller._controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Preferred);
                }
            }
        }
        _refreshKernelIdentity?.();
    }).catch(error => vscode.window.showWarningMessage(`Could not restore saved Wolfram kernels: ${error.message}`));
    const { RemoteKernelSession } = require('./claude-mcp/remote-kernel-session');
    const { listRecent: _listLiveWindows } = require('./claude-mcp/registry');
    const _liveKernelTopology = () => {
        const kernels = [];
        const owners = _listLiveWindows();
        const attached = new Map();
        for (const owner of owners) {
            for (const binding of owner.kernelBindings || []) {
                if (!attached.has(binding.kernel_id)) attached.set(binding.kernel_id, new Set());
                for (const notebook of binding.notebooks || []) attached.get(binding.kernel_id).add(notebook);
            }
        }
        for (const owner of owners) {
            for (const kernel of (owner.kernels || [])) {
                if (kernel.remote) continue;
                const local = Number(owner.pid) === process.pid ? kernelManager.get(kernel.kernel_id) : null;
                const notebooks = new Set([...(kernel.notebooks || []), ...(attached.get(kernel.kernel_id) || [])]);
                kernels.push({ ...kernel, kernel_label: local?.label || kernel.kernel_label, notebooks: [...notebooks], clientId: owner.clientId, ownerPid: owner.pid,
                    workerPort: owner.workerPort, generation: owner.generation });
            }
        }
        for (const entry of kernelManager._entries.values()) {
            if (entry.remote || kernels.some(kernel => kernel.kernel_id === entry.id)) continue;
            kernels.push({ ...kernelManager.describe(entry), clientId: null, ownerPid: process.pid,
                workerPort: null, generation: null });
        }
        const unique = [...new Map(kernels.map(kernel => [kernel.kernel_id, kernel])).values()];
        unique.sort((a, b) => Number(String(a.kernel_label || '').replace(/^K/, '')) -
            Number(String(b.kernel_label || '').replace(/^K/, '')) || String(a.kernel_id).localeCompare(String(b.kernel_id)));
        return unique;
    };
    const _remoteKernelDescriptors = () => {
        return _liveKernelTopology().filter(kernel => Number(kernel.ownerPid) !== process.pid && kernel.workerPort);
    };
    const _attachRemoteKernel = descriptor => {
        const existing = kernelManager.get(descriptor.kernel_id);
        if (existing) {
            if (existing.label !== descriptor.kernel_label) {
                existing.label = descriptor.kernel_label;
                existing.controller.kernelIdentity.label = descriptor.kernel_label;
                existing.controller._controller.label = `Wolfram ${descriptor.kernel_label}`;
            }
            return existing;
        }
        let remote;
        remote = new controller_1.WolframNotebookKernel(context, {
            controllerId: `wolfram-remote-${descriptor.kernel_id}`,
            controllerLabel: `Wolfram ${descriptor.kernel_label}`,
            autoQuitWhenUnselected: false,
            autoSelectActive: false,
            claimNotebook: nb => kernelManager.bindingFor(nb)?.controller === remote,
        });
        const session = new RemoteKernelSession(descriptor.workerPort, descriptor.kernel_id, descriptor.generation);
        remote.session = session;
        remote.kernelStatusString = 'resolved';
        remote.kernelMetadata = {
            executable: descriptor.executable || null,
            startedAt: descriptor.started_at ? Date.parse(descriptor.started_at) : null,
            pid: descriptor.process_id || null,
            wolframVersion: descriptor.wolfram_version || null,
        };
        remote.launchKernel = async () => { await session.status(); remote.kernelStatusString = 'resolved'; };
        remote.quitKernel = () => { remote.kernelStatusString = 'unresolved'; };
        remote.restartKernel = async () => session.restart();
        remote.abortAndWait = async () => session.abort();
        remote.abortEvaluation = () => session.abort();
        const entry = kernelManager.addRemote(remote, descriptor);
        const exposeAsCandidate = notebook => {
            if (notebook.notebookType === 'extended-wolfram-notebook') {
                remote._controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Default);
            }
        };
        for (const notebook of vscode.workspace.notebookDocuments) exposeAsCandidate(notebook);
        // Owned by the entry so eviction can dispose it — pushing to
        // context.subscriptions leaked one listener per dead remote generation.
        (entry._disposables = entry._disposables || []).push(
            vscode.workspace.onDidOpenNotebookDocument(exposeAsCandidate));
        _trackBuiltInKernelSelection(entry, false);
        return entry;
    };
    // Evict a dead remote proxy: dispose its listeners and NotebookController and
    // drop it from the manager, so `manager.size` reflects live kernels again
    // (a permanently inflated size forced kernel_id on every kernel-scoped call).
    // Deliberately does NOT release the K-label: the machine-wide label lease
    // belongs to the OWNER window's PID — releasing it here would let another
    // window steal the owner's label.
    const _detachRemoteKernel = (entry) => {
        try { (entry._disposables || []).forEach(d => { try { d.dispose(); } catch (_) {} }); } catch (_) {}
        entry._disposables = [];
        try { _trackedKernelControllers.delete(entry.controller); } catch (_) {}
        kernelManager.removeRemote(entry.id);
        _refreshKernelIdentity?.();
    };
    const _syncRemoteKernelControllers = () => {
        try { kernelManager.reconcileLabels(); }
        catch (error) { console.warn('[Wolfbook Kernels] Could not reconcile kernel names:', error.message); }
        const topology = _liveKernelTopology();
        const controllerLabel = kernel => {
            const count = (kernel.notebooks || []).length;
            return `Wolfram ${kernel.kernel_label} · ${count} ${count === 1 ? 'notebook' : 'notebooks'}`;
        };
        for (const kernel of topology.filter(item => Number(item.ownerPid) === process.pid)) {
            const local = kernelManager.get(kernel.kernel_id);
            if (local) local.controller._controller.label = controllerLabel(kernel);
        }
        // Only kernels that exist: another window's OFFLINE slots used to be imported
        // here and shown as idle (≈75 phantom "idle" kernels against 17 processes).
        const descriptors = topology.filter(kernel => Number(kernel.ownerPid) !== process.pid && kernel.workerPort
            && kernel.lifecycle !== 'offline');
        const liveIds = new Set(descriptors.map(item => item.kernel_id));
        for (const descriptor of descriptors) {
            try {
                const entry = _attachRemoteKernel(descriptor);
                entry.ownerUnavailable = false;
                entry.missedSyncs = 0;
                entry.controller.kernelStatusString = descriptor.lifecycle === 'faulted' ? 'error' : 'resolved';
                entry.controller._controller.label = controllerLabel(descriptor);
            } catch (error) {
                console.error(`[Wolfbook Kernels] Failed to expose remote ${descriptor.kernel_label} (${descriptor.kernel_id}):`, error);
            }
        }
        // Debounced eviction (3 consecutive missed syncs ≈ 4.5 s): a remote whose
        // owner window is gone is REMOVED, not just flagged — otherwise dead
        // generations accumulate forever and every kernel-scoped call demands
        // kernel_id ("this window has multiple live kernels").
        for (const entry of [...kernelManager._entries.values()]) {
            if (!entry.remote || liveIds.has(entry.id)) continue;
            entry.missedSyncs = (entry.missedSyncs || 0) + 1;
            entry.ownerUnavailable = true;
            entry.controller.kernelStatusString = 'error';
            if (entry.missedSyncs >= 3) _detachRemoteKernel(entry);
        }
    };
    const _stopUnattachedKernel = async notebook => {
        _syncRemoteKernelControllers();
        const topology = _liveKernelTopology();
        const candidates = topology.filter(kernel => (kernel.notebooks || []).length === 0 && !kernel.busy);
        if (!candidates.length) {
            vscode.window.showInformationMessage('There are no idle Wolfram kernels without notebook bindings.');
            if (notebook) await _selectKernelEntry(notebook, kernelManager.bindingFor(notebook));
            return;
        }
        const picked = await vscode.window.showQuickPick(candidates.map(kernel => ({
            label: `$(debug-stop) Stop Wolfram ${kernel.kernel_label}`,
            description: kernel.kernel_id,
            detail: `${kernel.clientId || 'This window'} · ${kernel.lifecycle}`,
            kernel,
        })), { placeHolder: 'Select an unattached kernel to stop' });
        if (!picked) {
            if (notebook) await _selectKernelEntry(notebook, kernelManager.bindingFor(notebook));
            return;
        }
        const confirmed = await vscode.window.showWarningMessage(
            `Stop Wolfram ${picked.kernel.kernel_label}? This kernel is not attached to any notebook and its in-memory definitions will be lost.`,
            { modal: true }, 'Stop Kernel'
        );
        if (confirmed !== 'Stop Kernel') {
            if (notebook) await _selectKernelEntry(notebook, kernelManager.bindingFor(notebook));
            return;
        }
        const local = kernelManager.get(picked.kernel.kernel_id);
        if (local && !local.remote) {
            if (local.isDefault) await local.controller.quitKernel();
            else await kernelManager.stop(local.id);
        } else {
            const session = new RemoteKernelSession(picked.kernel.workerPort, picked.kernel.kernel_id, picked.kernel.generation);
            await session.stop();
        }
        if (notebook) await _selectKernelEntry(notebook, kernelManager.bindingFor(notebook));
        _refreshKernelIdentity?.();
        vscode.window.showInformationMessage(`Stopped Wolfram ${picked.kernel.kernel_label}.`);
    };
    const _stopUnattachedActionController = vscode.notebooks.createNotebookController(
        'wolfram-stop-unattached-kernel', 'extended-wolfram-notebook', '− Stop Unattached Wolfram Kernel…'
    );
    _stopUnattachedActionController.supportedLanguages = controller._controller.supportedLanguages;
    _stopUnattachedActionController.executeHandler = async cells => {
        await _stopUnattachedKernel(cells?.[0]?.notebook || vscode.window.activeNotebookEditor?.notebook);
    };
    context.subscriptions.push(_stopUnattachedActionController,
        _stopUnattachedActionController.onDidChangeSelectedNotebooks(async event => {
            if (event.selected) await _stopUnattachedKernel(event.notebook);
        }));
    const _remoteControllerTimer = setInterval(_syncRemoteKernelControllers, 1500);
    // Idle kernel shutdown (wolfbook.kernels.idleShutdownMinutes, 0 = off).
    const _idleReaperTimer = setInterval(() => {
        const minutes = vscode.workspace.getConfiguration('wolfbook').get('kernels.idleShutdownMinutes', 60);
        // Kernels another window has a notebook bound to are never reaped here.
        let attachedElsewhere = new Set();
        try {
            const own = new Set([...kernelManager._entries.values()].filter(e => !e.remote).map(e => e.id));
            for (const w of _listLiveWindows() || []) {
                if (Number(w.pid) === process.pid) continue;
                for (const b of w.kernelBindings || []) if (own.has(b.kernel_id) && (b.notebooks || []).length) attachedElsewhere.add(b.kernel_id);
            }
        } catch (_) { return; }   // cannot see other windows: do not reap blind
        kernelManager.reapIdle({ idleMinutes: minutes, isExternallyAttached: e => attachedElsewhere.has(e.id) }).then(reaped => {
            for (const r of reaped) {
                try { require('./utils/kernel-lifecycle-log').record('idle.shutdown', { kernelId: r.id, reason: r.action, state: String(r.idleMinutes) }); } catch (_) {}
                console.log(`[Wolfbook Kernels] ${r.action === 'removed' ? 'Removed' : 'Shut down'} idle kernel ${r.label} (${r.id}) after ${r.idleMinutes} min`);
            }
        }).catch(() => {});
    }, 60000);
    context.subscriptions.push({ dispose: () => clearInterval(_idleReaperTimer) });
    setTimeout(_syncRemoteKernelControllers, 250);
    context.subscriptions.push({ dispose: () => clearInterval(_remoteControllerTimer) });
    const _resolveController = (input = {}) => {
        input=kernelManager.toolInput(input);
        return kernelManager.resolveController({
        // Kernel-scoped calls (_kernelOnly) must NOT inherit the active notebook:
        // injecting it makes a CORRECT explicit kernel_id fail with
        // KERNEL_TARGET_CHANGED whenever it differs from the active notebook's
        // binding — the caller is addressing a kernel, not a notebook.
        notebook: input._kernelOnly === true
            ? (input.notebook || null)
            : (input.notebook || (input._agentScope ? null : vscode.window.activeNotebookEditor?.notebook?.uri?.fsPath)),
        kernel_id: input.kernel_id,
        requireExplicit: input._kernelOnly === true,
        _agentScope: input._agentScope,
        });
    };
    _resolveController.manager = kernelManager;
    _controllerResolver = _resolveController;
    const { registerKernelStatusIndicators } = require('./kernel/status-indicators');
    registerKernelStatusIndicators(context, kernelManager, {
        // Local state is live to the millisecond; registry topology is used
        // only for remote kernels and refreshes on its normal heartbeat.
        getSnapshot: entry => entry.remote
            ? (_liveKernelTopology().find(kernel => kernel.kernel_id === entry.id) || kernelManager.describe(entry))
            : kernelManager.describe(entry),
        abort: async (entry, snapshot) => {
            if (entry.remote) {
                await entry.controller.session.abort();
                return;
            }
            const status = entry.controller.arbiter?.status(entry.controller) || {};
            const operationId = status.activeOperation?.operationId ||
                snapshot.active_operation?.operationId || snapshot.active_operation?.operation_id;
            await entry.controller.arbiter?.abort(entry.controller, {
                operationId, requestedBy: 'kernel-status-indicator', reason: 'user selected Abort Task',
            });
            if (operationId) entry.controller.operations?.abort(operationId, {
                requestedBy: 'kernel-status-indicator', reason: 'user selected Abort Task', ts: Date.now(),
            });
        },
        restart: async (entry, snapshot) => {
            if (entry.remote && (snapshot.busy || ['busy', 'aborting'].includes(snapshot.lifecycle))) {
                await entry.controller.session.abort();
            }
            entry.controller.arbiter?.invalidate('kernel restart requested from status indicator');
            entry.controller.operations?.invalidateAll('kernel restart requested from status indicator');
            await entry.controller.restartKernel();
            vscode.window.showInformationMessage(`Restarting Wolfram ${entry.label}.`);
        },
        stop: async (entry, snapshot) => {
            if (entry.remote) {
                if (snapshot.busy || ['busy', 'aborting'].includes(snapshot.lifecycle)) {
                    await entry.controller.session.abort();
                }
                await entry.controller.session.stop();
                _detachRemoteKernel(entry);
            } else {
                await Promise.resolve(entry.controller.quitKernel());
                if (!entry.isDefault) await kernelManager.stop(entry.id);
            }
            vscode.window.showInformationMessage(`Stopped Wolfram ${entry.label}.`);
        },
    });
    const _kernelIdentityItem = vscode.window.createStatusBarItem(
        'wolfbook-kernel-identity', vscode.StatusBarAlignment.Right, 100
    );
    _kernelIdentityItem.name = 'Wolfbook Kernel Identity';
    _kernelIdentityItem.command = 'wolfbook.manageKernelBinding';
    _refreshKernelIdentity = () => {
        const notebook = vscode.window.activeNotebookEditor?.notebook?.uri?.fsPath;
        const entry = kernelManager.bindingFor(notebook);
        const openNotebooks = (vscode.workspace.notebookDocuments || [])
            .filter(nb => nb.notebookType === 'extended-wolfram-notebook').map(nb => nb.uri.fsPath);
        const info = _liveKernelTopology().find(kernel => kernel.kernel_id === entry?.id)
            || kernelManager.list(openNotebooks).find(kernel => kernel.kernel_id === entry?.id)
            || kernelManager.describe(entry, notebook);
        const attachmentCount = (info.notebooks || []).length;
        _kernelIdentityItem.text = `$(server-process) Wolfram ${info.kernel_label || 'unbound'} · ${attachmentCount}`;
        _kernelIdentityItem.tooltip = new vscode.MarkdownString(
            `**Wolfram ${info.kernel_label || 'Unbound'}**  \n` +
            `Kernel ID: \`${info.kernel_id || 'none'}\`  \nState: ${info.lifecycle}  \n` +
            `PID: ${info.process_id || 'unavailable'}  \nStarted: ${info.started_at || 'not started'}  \n` +
            `Version: ${info.wolfram_version || 'unavailable'}  \nExecutable: \`${info.executable || 'unavailable'}\`  \n` +
            `Folder: ${info.owner_folder || 'shared in this window'}  \nSharing: ${info.sharing || 'shared'}  \n` +
            `Notebooks: ${(info.notebooks || []).map(p => path.basename(p)).join(', ') || '(none)'}` +
            (info.active_operation ? `  \nOperation: \`${info.active_operation.operationId}\` — ${info.active_operation.caption}` : '')
        );
        _kernelIdentityItem.show();
    };
    context.subscriptions.push(_kernelIdentityItem,
        vscode.window.onDidChangeActiveNotebookEditor(_refreshKernelIdentity),
        vscode.commands.registerCommand('wolfbook.manageKernelBinding', async () => {
            const editor = vscode.window.activeNotebookEditor;
            const document = editor?.notebook;
            const notebook = document?.uri?.fsPath;
            if (!notebook) return vscode.window.showInformationMessage('Open a Wolfbook notebook first.');
            _syncRemoteKernelControllers();
            const remoteDescriptors = _remoteKernelDescriptors();
            const remoteIds = new Set(remoteDescriptors.map(kernel => kernel.kernel_id));
            for (const entry of [...kernelManager._entries.values()]) {
                if (entry.remote && !remoteIds.has(entry.id)) {
                    entry.controller.kernelStatusString = 'error';
                    entry.ownerUnavailable = true;
                }
            }
            const entries = kernelManager.list([notebook]);
            const topologyById = new Map(_liveKernelTopology().map(kernel => [kernel.kernel_id, kernel]));
            const current = kernelManager.bindingFor(notebook);
            const picks = entries.map(k => ({
                label: (() => {
                    const count = (topologyById.get(k.kernel_id)?.notebooks || k.notebooks).length;
                    return `$(server-process) Wolfram ${k.kernel_label} · ${count} ${count === 1 ? 'notebook' : 'notebooks'} · ${k.lifecycle}`;
                })(),
                description: k.kernel_id,
                detail: k.remote ? `Owned by ${k.owner_client_id}` : (k.notebooks.length ? 'Current notebook binding' : 'This window'),
                kernelId: k.kernel_id,
            }));
            for (const k of remoteDescriptors) {
                if (entries.some(entry => entry.kernel_id === k.kernel_id)) continue;
                picks.push({
                    label: `$(remote) Wolfram ${k.kernel_label} · ${k.lifecycle}`,
                    description: k.kernel_id,
                    detail: `Owned by ${k.clientId}`,
                    kernelId: k.kernel_id, remoteDescriptor: k,
                });
            }
            const localKernelCount = [...kernelManager._entries.values()].filter(entry => !entry.remote).length;
            picks.push({
                label: '$(add) Start new Wolfram kernel…',
                description: localKernelCount >= kernelManager.maximum ?
                    `Above the recommended ${kernelManager.maximum}; prefer reusing a repository kernel` : 'Start a separate process',
                detail: 'The new kernel and notebook binding will be restored after this window reloads.',
                create: true,
            });
            // A retained binding may refer to a stopped/unavailable kernel.
            // Recovery must still offer live kernels, without trying to read
            // management actions from the missing entry (first Shift+Enter).
            if (current) picks.push(
                { label: `$(bookmark) Use Wolfram ${current.label} for new notebooks in this workspace`, action: 'notebook-default', kernelId: current.id },
                ...(!current.remote ? [{ label: `$(edit) Rename Wolfram ${current.label}`, action: 'rename', kernelId: current.id }] : []),
                { label: `$(debug-restart) Restart Wolfram ${current.label}`, action: 'restart', kernelId: current.id },
                { label: current.remote ? `$(close) Detach Wolfram ${current.label} from this window` : `$(debug-stop) Stop Wolfram ${current.label}`, action: 'stop', kernelId: current.id }
            );
            if (kernelManager.newNotebookDefaultSlot) picks.push({
                label: '$(clear-all) Ask for a kernel for new notebooks', action: 'clear-notebook-default',
            });
            const picked = await vscode.window.showQuickPick(picks, { placeHolder: 'Select the kernel for this notebook' });
            if (!picked || document.isClosed) return;
            if (picked.action === 'notebook-default' || picked.action === 'clear-notebook-default') {
                const entry = picked.action === 'notebook-default' ? kernelManager.get(picked.kernelId) : null;
                if (picked.action === 'notebook-default' && !entry)
                    return vscode.window.showWarningMessage('That kernel is no longer available. Choose another kernel.');
                const slot = entry?.slotKey || '';
                await vscode.workspace.getConfiguration('wolfbook').update(
                    'kernels.defaultForNewNotebooks', slot, vscode.ConfigurationTarget.Workspace);
                kernelManager.setNewNotebookDefaultSlot(slot);
                vscode.window.showInformationMessage(entry
                    ? `New notebooks in this workspace will use Wolfram ${entry.label}. Explicit notebook bindings are preserved.`
                    : 'New notebooks will ask for a kernel on their first keyboard evaluation.');
                return;
            }
            if (picked.action === 'rename') {
                const label = await vscode.window.showInputBox({ prompt: 'Kernel display label', value: current.label, validateInput: v => v.trim() ? null : 'Label cannot be empty' });
                if (label != null) kernelManager.rename(picked.kernelId, label);
                _refreshKernelIdentity(); return;
            }
            if (picked.action === 'restart') {
                if (current.controller.arbiter?.status(current.controller)?.busy) return vscode.window.showWarningMessage('Abort the active operation before restarting this kernel.');
                current.controller.arbiter?.invalidate('kernel restart requested from kernel picker');
                current.controller.operations?.invalidateAll('kernel restart requested from kernel picker');
                await current.controller.restartKernel(); _refreshKernelIdentity(); return;
            }
            if (picked.action === 'stop') {
                if (current.controller.arbiter?.status(current.controller)?.busy) return vscode.window.showWarningMessage('Cannot stop a busy kernel; abort it first.');
                if (current.remote) _detachRemoteKernel(current);
                else if (current.isDefault) await current.controller.quitKernel();
                else await kernelManager.stop(current.id);
                _refreshKernelIdentity(); return;
            }
            if (picked.create) {
                await _startNewKernelForNotebook(document);
                return;
            }
            const entry = kernelManager.get(picked.kernelId) || _attachRemoteKernel(picked.remoteDescriptor);
            if (!entry) return vscode.window.showWarningMessage('That kernel is no longer available. Choose another kernel.');
            await kernelManager.bind(notebook, entry.id);
            const receipt = await associateNotebook(entry.controller, document, { allowReveal: false, notebookEditor: editor });
            _refreshKernelIdentity();
            // QuickPick restores focus to its opener (the status-bar button).
            // Return it to this notebook so the next Shift+Enter reaches the
            // notebook keybinding. Never steal focus after navigation elsewhere.
            if (receipt.associated && !document.isClosed && vscode.window.activeNotebookEditor?.notebook === document) {
                await vscode.window.showNotebookDocument(document, {
                    viewColumn: editor.viewColumn, preserveFocus: false, preview: false,
                    selections: editor.selections,
                });
            }
            if (receipt.associated) vscode.window.showInformationMessage(`Notebook bound to ${entry.label} (${entry.id}). Kernel definitions are not copied.`);
            else vscode.window.showWarningMessage(`Notebook assigned to ${entry.label}, but its controller could not be selected. Try selecting the kernel again.`);
        })
    );
    _refreshKernelIdentity();
    const _kernelIdentityTimer = setInterval(_refreshKernelIdentity, 1000);
    context.subscriptions.push({ dispose: () => clearInterval(_kernelIdentityTimer) });
    _activeController = controller;  // expose for deactivate()

    // Wire auto-format hook: formats cells before execution when autoFormat is on.
    // _autoFormatCell is set inside the formatter try block; null if module failed.
    if (_autoFormatCell) {
        controller.preExecuteHook = async (cells) => {
            if (!vscode.workspace.getConfiguration('wolfbook').get('formatter.autoFormat', false)) return;
            for (const cell of cells) {
                if (cell.kind !== vscode.NotebookCellKind.Code) continue;
                await _autoFormatCell({ document: cell.document });
            }
        };
    }
    // Refresh watch panel once kernel is fully ready (guards against early eval during init.wl)
    controller._onKernelReady = () => { _startLanguageServer(); _debugCtrl.refreshLiveWatch(); _refreshKernelIdentity(); };
    // Register controllers and restore saved slots without starting processes.
    // Their first evaluation (or explicit launch/restart) starts the kernel.
    // Late-bind the Oberon Wolfram-shim to the live controller so the Fairy
    // can call `wolfram_eval` (MVP-2b). Safe no-op if Oberon failed to load.
    try { if (_oberon && typeof _oberon.setKernelController === 'function') _oberon.setKernelController(() => _resolveController()); } catch (_) {}

    // Register Copilot language model tools (Phase 4)
    const _toolMap = _tools.registerTools(context, _resolveController, _debugCtrl, () => _askPanel);
    // Per-window history of notebooks and slide decks actually changed or run
    // through MCP. The process-local event bus keeps secondary VS Code windows
    // isolated, while workspaceState preserves the list across a window reload.
    require('./monitor/recent-mcp-files').registerRecentMcpFiles(context);

    // Late-bind notebook tools for Oberon's Fairy so it can read/edit the
    // charm notebook during revision runs. Uses the same tool implementations
    // as the wolfbook MCP tools but extracts plain text from the LM result.
    try {
        if (_oberon && _toolMap) {
            const _extractToolText = (result) => {
                if (!result) return '(no result)';
                const parts = result.content || [];
                return parts.map(p => (p && p.value) || '').join('').trim() || '(empty)';
            };
            const _getContextImpl = _toolMap.get('wolfbook_getNotebookContext');
            const _editCellImpl   = _toolMap.get('wolfbook_editCell');
            if (_getContextImpl || _editCellImpl) {
                const toolRegistry = require('./oberon/core/toolRegistry');
                toolRegistry.setNotebookToolProvider({
                    getNotebookContext: _getContextImpl
                        ? (opts) => _getContextImpl.invoke({ input: opts }).then(_extractToolText)
                        : () => Promise.resolve('(not available)'),
                    editCell: _editCellImpl
                        ? (opts) => _editCellImpl.invoke({ input: opts }).then(_extractToolText)
                        : () => Promise.resolve('(not available)'),
                });
            }
        }
    } catch (e) {
        console.warn('[Extension] Oberon notebook tool wiring failed (non-fatal):', e && e.message || e);
    }

    // Register @wolfbook chat participant
    _tools.registerChatParticipant(context, () => _resolveController());
    // Register @wolfteam collaborative chat participant
    _tools.registerWolfteamParticipant(context, () => _resolveController());

    // ── Wolfbook Remote Host bridge (optional addon extension) ─────────────
    // Registers wolfbook.remote.* commands consumed by the
    // wolfbook.wolfbook-remote-host addon. Failure to register MUST NOT break
    // the main extension activation.
    try {
        require('./remote').register(context, () => _resolveController(), () => _toolMap);
        const _remoteEventBus = require('./remote/eventBus');
        _remoteEventBus.on('remoteConnected', ({ connected }) => {
            try { _watchPanel.setRemoteStatus(connected); } catch (_) {}
        });
    } catch (err) {
        try { devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook Remote] register failed:', err?.message || err); } catch (_) {}
    }

    // ── Claude Desktop MCP server ──────────────────────────────────────────
    // Exposes all Wolfram notebook tools to Claude via MCP HTTP/SSE protocol.
    const _mcpDisabled = !configCompat.getSetting('mcpEnabled', true);
    if (_mcpDisabled) {
        devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] MCP server disabled via wolfbook.mcpEnabled setting');
    }
    let WolframMCPServer, loadMCPSchemas, configureClaudeDesktop, writeClaudeConfig, repairStaleClaudeConfigs, needsConfigUpdate, resolveNodeBinary, validateNodeBinary, writeAntigravityConfig, needsAntigravityConfigUpdate, installAgentSkills, needsAgentSkillsInstall, installAntigravitySkill, writeClineConfig, needsClineConfigUpdate, writeRooCodeConfig, needsRooCodeConfigUpdate, getMcpInfoPayload, WorkerServer, assignClientId;
    let _mcpUnavailable = false;
    try {
        ({ WolframMCPServer, loadMCPSchemas, configureClaudeDesktop, writeClaudeConfig, repairStaleClaudeConfigs, needsConfigUpdate, resolveNodeBinary, validateNodeBinary, writeAntigravityConfig, needsAntigravityConfigUpdate, installAgentSkills, needsAgentSkillsInstall, installAntigravitySkill, writeClineConfig, needsClineConfigUpdate, writeRooCodeConfig, needsRooCodeConfigUpdate, getMcpInfoPayload } = require('./claude-mcp/server'));
        ({ WorkerServer } = require('./claude-mcp/worker'));
        ({ assignClientId } = require('./claude-mcp/registry'));
    } catch (err) {
        _mcpUnavailable = true;
        console.warn('[Wolfbook MCP] Optional MCP modules unavailable; notebook editor will still activate:', err && err.message || err);
        loadMCPSchemas = () => ({});
        resolveNodeBinary = () => process.execPath || 'node';
        validateNodeBinary = () => ({ ok: true });
        needsConfigUpdate = needsAntigravityConfigUpdate = needsAgentSkillsInstall = needsClineConfigUpdate = needsRooCodeConfigUpdate = () => false;
        writeClaudeConfig = () => ({ configPaths: [], bridgePath: '' });
        writeAntigravityConfig = writeClineConfig = writeRooCodeConfig = () => ({ skipped: true });
        installAgentSkills = () => ({ updated: {}, skillPaths: {} });
        installAntigravitySkill = () => ({});
        configureClaudeDesktop = () => ({});
        getMcpInfoPayload = (bridgePath, nodeBin, port, isSecondary, isDisabled) => ({ bridgePath, nodeBin, port, isSecondary, isDisabled, unavailable: true });
        assignClientId = () => 'VSCode[Wolfbook]';
        WolframMCPServer = class {
            constructor() { this.port = 0; this.isSecondary = false; this._sessionTargets = new Map(); }
            start() { return Promise.reject(new Error('Wolfbook MCP modules are unavailable')); }
            stop() {}
            updateOwnNotebooks() {}
            setOwnClientInfo() {}
        };
        WorkerServer = class {
            updateNotebooks() {}
            onPromoted() {}
            start() { return Promise.resolve(); }
            stop() {}
        };
    }
    const _pkgJson   = path.join(context.extensionPath, 'package.json');
    const _mcpSchema = loadMCPSchemas(_pkgJson);
    const { ActivityMonitor } = require('./monitor/activity');
    const { registerNotebookAudit } = require('./monitor/notebook-audit');
    const _activityMonitor = new ActivityMonitor({
        storageDir: context.globalStorageUri.fsPath,
        logoPath: path.join(context.extensionPath, 'images', 'wolfbook_logo_transparent.png'),
    });
    _activityMonitor.setActionHandler(async request => {
        const action = String(request?.action || '');
        if (action === 'open') {
            let targetPath = String(request.notebook || '');
            if (!targetPath) throw new Error('This operation has no notebook target.');
            if (!require('path').isAbsolute(targetPath)) {
                const folders = vscode.workspace.workspaceFolders || [];
                if (folders.length !== 1) throw new Error('Relative target is ambiguous in this window. Open it from the paper editor.');
                targetPath = require('path').resolve(folders[0].uri.fsPath, targetPath);
            }
            const uri = vscode.Uri.file(targetPath);
            if (/\.(wb|evsnb|vsnb)$/i.test(targetPath)) {
                const document = (vscode.workspace.notebookDocuments || []).find(doc => doc.uri.fsPath === targetPath)
                    || await vscode.workspace.openNotebookDocument(uri);
                const editor = await vscode.window.showNotebookDocument(document, { preserveFocus: false });
                let index = Number(request.cellNumber) - 1;
                if (request.cellId) {
                    const wanted = String(request.cellId);
                    for (let i = 0; i < document.cellCount; i++) {
                        const metadata = document.cellAt(i).metadata || {};
                        if ([metadata.toolId, metadata.id, metadata.cellId].some(value => String(value || '') === wanted)) { index = i; break; }
                    }
                }
                if (Number.isInteger(index) && index >= 0 && document.cellCount) {
                    index = Math.min(index, document.cellCount - 1);
                    const range = new vscode.NotebookRange(index, index + 1);
                    editor.selection = range;
                    editor.revealRange(range, vscode.NotebookEditorRevealType.InCenter);
                }
            } else if (/\.tex$/i.test(targetPath)) {
                const document = await vscode.workspace.openTextDocument(uri);
                const editor = await vscode.window.showTextDocument(document, { preserveFocus: false });
                if (request.selector) {
                    const { projectionOf, findObject } = require('./tools/tex-tools');
                    const object = findObject(projectionOf(targetPath, document.getText()).model, request.selector);
                    if (!object) throw new Error('Paper opened, but the recorded section/object could not be resolved exactly.');
                    const line = Math.max(0, Number(object.sourceRange.startLine) - 1);
                    const position = new vscode.Position(line, 0);
                    editor.selection = new vscode.Selection(position, position);
                    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
                }
            } else {
                await vscode.commands.executeCommand('vscode.open', uri);
            }
            return { ok: true, action, target: targetPath };
        }
        const entry = kernelManager.findEntryByOperation(request.operationId) || kernelManager.get(request.kernelId);
        if (!entry) throw new Error('The operation kernel is no longer available.');
        if (entry.remote) throw new Error('This window does not own the kernel. Refresh activity to resolve its owner.');
        if (action === 'abort') {
            const operationId = String(request.operationId || '');
            const current = entry.controller.arbiter?.status(entry.controller)?.activeOperation;
            if (!operationId || current?.operationId !== operationId) throw new Error('This task is no longer running on that kernel. Refresh activity.');
            const outcome = await entry.controller.arbiter.abort(entry.controller, {
                operationId, requestedBy: 'mcp-control-room', reason: 'user selected Abort',
            });
            if (!outcome.aborted) throw new Error('Abort was not confirmed. Refresh kernel status before continuing.');
            if (operationId) entry.controller.operations?.abort(operationId, {
                requestedBy: 'mcp-control-room', reason: 'user selected Abort', ts: Date.now(),
            });
            return { ok: true, action, operationId };
        }
        if (action === 'restart') {
            const choice = await vscode.window.showWarningMessage(`Restart ${entry.label}? All in-memory Wolfram definitions will be lost.`,
                { modal: true }, 'Restart kernel');
            if (choice !== 'Restart kernel') return { ok: false, cancelled: true };
            entry.controller.arbiter?.invalidate('kernel restart requested from MCP activity');
            entry.controller.operations?.invalidateAll('kernel restart requested from MCP activity');
            await entry.controller.restartKernel();
            return { ok: true, action, kernelId: entry.id };
        }
        throw new Error(`Unknown control-room action: ${action}`);
    });
    context.subscriptions.push({ dispose: () => _activityMonitor.dispose() });
    // Access control (claude-mcp/auth.js): an invisible per-user token for TCP
    // callers, and a one-time, non-blocking notice when a new agent connects.
    const _mcpRequireToken = config.get('mcp.requireToken', true) !== false;
    if (_mcpRequireToken) {
        try { require('./claude-mcp/auth').getToken({ create: true }); }
        catch (e) { console.warn('[Wolfbook MCP] Could not create the access token:', e.message); }
    }
    const _AGENTS_KEY = 'wolfbook.mcp.agents';   // { [clientName]: { firstSeen, blocked } }
    const _agentRecord = () => context.globalState.get(_AGENTS_KEY) || {};
    const _onNewMcpClient = name => {
        const agents = _agentRecord();
        if (agents[name]) return;                  // seen before (in any window): stay quiet
        context.globalState.update(_AGENTS_KEY, { ...agents, [name]: { firstSeen: Date.now(), blocked: false } });
        if (!config.get('mcp.announceNewAgents', true)) return;
        vscode.window.showInformationMessage(
            `"${name}" connected to Wolfbook. It can run Wolfram code and edit your notebooks.`, 'OK', 'Block')
            .then(pick => {
                if (pick !== 'Block') return;
                const now = _agentRecord();
                context.globalState.update(_AGENTS_KEY, { ...now, [name]: { ...(now[name] || {}), blocked: true } });
            });
    };
    const _mcpExposureOptions = {
        scopeStoragePath: path.join(context.globalStorageUri.fsPath, "agent-scopes-v1.json"),
        canonicalProjection: config.get('mcp.canonicalOutputProjection', true),
        renderCache: config.get('mcp.renderCache', false),
        boundedResults: config.get('mcp.boundedResults', true),
        resultThreshold: config.get('mcp.resultHandleThreshold', 12000),
        exposeDeprecatedTools: config.get('mcp.exposeDeprecatedTools', false),
        profile: config.get('mcp.profile', 'auto'),
        activityMonitor: _activityMonitor,
        notebookNotifier: event => require('./tools/shared').notifyAgentNotebookEvent(event),
        requireAuth: _mcpRequireToken,
        onNewClient: _onNewMcpClient,
        isClientBlocked: name => !!_agentRecord()[name]?.blocked,
        // Private Unix socket beside TCP, for sandboxed hosts (Claude Science).
        // An isolated mesh (WOLFBOOK_MCP_PORT, tests) never takes the shared socket.
        socketPath: (() => { try { return require('./claude-mcp/mesh').ISOLATED ? null : require('./claude-mcp/local-socket').localSocketPath(); } catch (_) { return null; } })(),
    };
    let   _mcpServer = new WolframMCPServer(_toolMap, _mcpSchema, _mcpExposureOptions);

    // Stable client identity for this window
    const _appName  = (vscode.env && vscode.env.appName) || 'VSCode';
    const _wsName   = vscode.workspace.name ||
        path.basename(vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || 'untitled');
    const _clientId = assignClientId(_appName, _wsName);
    _activityMonitor.setClientInfo(_clientId, _wsName);
    devLog(LOG_CHANNELS.EXTENSION, `[Wolfbook MCP] Client ID: ${_clientId}`);

    // Helper: ALL open wolfbook notebook paths — loaded documents AND unloaded background tabs.
    // vscode.workspace.notebookDocuments only contains notebooks VS Code has loaded into memory.
    // Tabs opened in previous sessions (or not yet clicked) appear in tabGroups but are NOT
    // in notebookDocuments until the user activates them.  We merge both sources so the agent
    // always sees the complete picture.
    const NB_EXTS = ['.wb', '.evsnb', '.vsnb'];
    const _getOpenNbPaths = () => {
        const seen = new Set();
        // 1. Fully loaded notebook documents
        for (const nb of (vscode.workspace.notebookDocuments || [])) {
            if (nb.notebookType === 'extended-wolfram-notebook') seen.add(nb.uri.fsPath);
        }
        // 2. All editor tabs (catches unloaded background tabs)
        try {
            for (const group of (vscode.window.tabGroups?.all || [])) {
                for (const tab of (group.tabs || [])) {
                    const uri = tab.input?.uri || tab.input?.modified;
                    if (uri && NB_EXTS.some(ext => uri.fsPath.endsWith(ext))) {
                        seen.add(uri.fsPath);
                    }
                }
            }
        } catch {}
        return [...seen];
    };

    // Global activity collector. The primary MCP window persists events; all
    // other windows forward to it over the authenticated localhost channel.
    try {
        registerNotebookAudit(vscode, context, _activityMonitor, { clientId: _clientId, workspace: _wsName });
        const _activityBus = require('./remote/eventBus');
        const offTool = _activityBus.on('toolUsage', ev => {
            const ac = ev?.args?._activityContext;
            if (ac?.source === 'mcp') return; // primary MCP transport already recorded this call
            _activityMonitor.record({
                type: ev.ok === false ? 'tool.failed' : 'tool.completed',
                source: ac?.source || 'copilot', traceId: ac?.traceId,
                operationId: ac?.operationId || ev?.args?._operationId,
                agentSessionId: ac?.agentSessionId, agentName: ac?.agentName,
                notebook: ev?.args?.notebook || ac?.notebook,
                kernelId: ev?.args?.kernel_id || ac?.kernelId,
                state: ev.ok === false ? 'failed' : 'completed', background: !!ev.background,
                payload: { tool: ev.tool, input: ev.args, output: ev.result, durationMs: ev.durationMs },
            });
        });
        const offOperation = _activityBus.on('operation', ev => {
            const op = ev.operation || {};
            _activityMonitor.record({ type: `kernel.operation.${ev.action}`, traceId: op.traceId,
                operationId: op.id, agentSessionId: op.agentSessionId, agentName: op.agentName,
                notebook: op.notebook, kernelId: op.kernelId, kernelLabel: op.kernelLabel, state: op.state,
                background: !!op.background, payload: { ...op, progress: ev.progress || null } });
        });
        context.subscriptions.push({ dispose: offTool }, { dispose: offOperation });
    } catch (e) {
        console.warn('[Wolfbook Monitor] Collector setup failed:', e.message);
    }

    const _openActivityMonitor = async (external = false) => {
        try {
            const url = await _activityMonitor.createLaunchUrl();
            if (external) await vscode.env.openExternal(vscode.Uri.parse(url));
            else {
                try { await vscode.commands.executeCommand('simpleBrowser.show', url); }
                catch (_) { await vscode.env.openExternal(vscode.Uri.parse(url)); }
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Wolfbook MCP Control Room could not open: ${e.message}`);
        }
    };
    context.subscriptions.push(
        vscode.commands.registerCommand('wolfbook.openActivityMonitor', () => _openActivityMonitor(false)),
        vscode.commands.registerCommand('wolfbook.openActivityMonitorExternal', () => _openActivityMonitor(true)),
        vscode.commands.registerCommand('wolfbook.copyActivityMonitorUrl', async () => {
            try {
                const url = await _activityMonitor.createLaunchUrl();
                await vscode.env.clipboard.writeText(url);
                vscode.window.showInformationMessage('Wolfbook MCP Control Room launch link copied. It expires in 60 seconds.');
            } catch (e) { vscode.window.showErrorMessage(`Could not create monitor link: ${e.message}`); }
        })
    );

    // Primary entry point for the global localhost monitor. This intentionally
    // occupies the status-bar slot formerly used by the internal "WL: Auto"
    // indicator and the verbose notebook-name/cell duplicate.
    const _mcpControlRoomItem = vscode.window.createStatusBarItem(
        'wolfbook-mcp-control-room', vscode.StatusBarAlignment.Right, 99
    );
    _mcpControlRoomItem.name = 'Wolfbook MCP Control Room';
    _mcpControlRoomItem.text = '$(loading~spin) MCP Control Room';
    _mcpControlRoomItem.command = 'wolfbook.openActivityMonitor';
    _mcpControlRoomItem.tooltip = 'Starting the Wolfbook MCP Control Room…';
    _mcpControlRoomItem.accessibilityInformation = {
        label: 'Open Wolfbook MCP Control Room', role: 'button'
    };
    if (!_mcpDisabled && !_mcpUnavailable) _mcpControlRoomItem.show();
    context.subscriptions.push(_mcpControlRoomItem);
    const _setMcpControlRoomReady = (port, secondary) => {
        _mcpControlRoomItem.text = '$(pulse) MCP Control Room';
        _mcpControlRoomItem.tooltip = new vscode.MarkdownString(
            `**Wolfbook MCP Control Room**  \n` +
            `Live agents, kernels, background work and notebook changes.  \n` +
            `Local endpoint: \`127.0.0.1:${port}\`  \n` +
            `${secondary ? 'Connected through the primary Wolfbook window.' : `Hosted by this ${require('./host').hostName()} window.`}  \n\n` +
            `Click to open.`
        );
        _mcpControlRoomItem.show();
    };

    // Worker server (started after primary/secondary decision below)
    let _workerServer = null;

    // ── Eager config write (Fix 3 from diagnostics) ────────────────────────
    // Write Claude config SYNCHRONOUSLY before yielding to the event loop.
    // Registers Claude Desktop, user-scoped Claude Code, and Codex so new
    // installs get tools visible immediately without manual steps.
    // The stdio bridge already tolerates the HTTP server not being up yet.
    const _getWsPaths = () => (vscode.workspace.workspaceFolders || []).map(f => f.uri.fsPath);
    {
        const _bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const _nodeBin    = resolveNodeBinary();
        const _wsPaths    = _getWsPaths();

        // If resolveNodeBinary() fell through to the bare 'node' last-resort fallback it means
        // we couldn't locate a Node.js installation at all.  Show a one-time notice so the user
        // understands why AI agent tools will report a cryptic "spawn ENOENT" error.
        // We skip the notice if the user has already seen and dismissed it (globalState flag).
        // We do NOT run `node --version` here — that adds an execSync to the hot startup path.
        if (_nodeBin === 'node' && !context.globalState.get('wolfbook.nodeMissingNoticeSeen')) {
            setTimeout(() => {
                vscode.window.showWarningMessage(
                    `Wolfbook MCP: Node.js not found. AI agent tools (Claude Code, Cline, Roo Code) need Node.js to connect — install it from nodejs.org, then reload ${require('./host').hostName()}.`,
                    'Open nodejs.org', 'Reload Window', 'Dismiss'
                ).then(choice => {
                    if (choice === 'Open nodejs.org') vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/en/download'));
                    if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
                    // Any interaction (including Dismiss) silences future startup warnings.
                    if (choice) context.globalState.update('wolfbook.nodeMissingNoticeSeen', true);
                });
            }, 4000);
        }

        if (needsConfigUpdate(_bridgePath, _nodeBin, _wsPaths)) {
            try {
                writeClaudeConfig(_bridgePath, _nodeBin, undefined, undefined, _wsPaths);
                devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Claude config written eagerly at activate()');
            } catch (e) {
                console.warn('[Wolfbook MCP] Eager config write failed:', e.message);
            }
        }
        // Repair any legacy project-scoped Claude entries that still reference
        // a removed extension version. Current installs use user scope.
        try {
            const _rep = repairStaleClaudeConfigs(_bridgePath, _nodeBin);
            if (_rep.repaired.length) {
                devLog(LOG_CHANNELS.EXTENSION,
                    `[Wolfbook MCP] Repaired ${_rep.repaired.length} stale project config(s): ${_rep.repaired.join(', ')}`);
            }
        } catch (e) {
            console.warn('[Wolfbook MCP] Stale-config repair failed:', e.message);
        }
        if (needsAntigravityConfigUpdate(_bridgePath, _nodeBin)) {
            try {
                writeAntigravityConfig(_bridgePath, _nodeBin);
                devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Antigravity config written eagerly at activate()');
            } catch (e) {
                console.warn('[Wolfbook MCP] Antigravity eager config write failed:', e.message);
            }
        }
        if (needsAgentSkillsInstall()) {
            try {
                installAgentSkills();
                devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Agent skills installed at activate()');
            } catch (e) {
                console.warn('[Wolfbook MCP] Agent skill install failed:', e.message);
            }
        }
        if (needsClineConfigUpdate(_bridgePath, _nodeBin)) {
            try {
                const r = writeClineConfig(_bridgePath, _nodeBin);
                if (!r.skipped) devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Cline config written eagerly at activate()');
            } catch (e) {
                console.warn('[Wolfbook MCP] Cline eager config write failed:', e.message);
            }
        }
        if (needsRooCodeConfigUpdate(_bridgePath, _nodeBin)) {
            try {
                const r = writeRooCodeConfig(_bridgePath, _nodeBin);
                if (!r.skipped) devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Roo Code config written eagerly at activate()');
            } catch (e) {
                console.warn('[Wolfbook MCP] Roo Code eager config write failed:', e.message);
            }
        }
    }

    // Re-register whenever workspace folders change (user opens a new project)
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
        const _bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const _nodeBin    = resolveNodeBinary();
        const _wsPaths    = _getWsPaths();
        try { writeClaudeConfig(_bridgePath, _nodeBin, undefined, _mcpServer.port, _wsPaths); } catch {}
        try { writeAntigravityConfig(_bridgePath, _nodeBin); } catch {}
        try { writeClineConfig(_bridgePath, _nodeBin); } catch {}
        try { writeRooCodeConfig(_bridgePath, _nodeBin); } catch {}
    }));

    // Track the "active" MCP server — may be replaced on election win
    let _activeMCPServer = _mcpServer;
    context.subscriptions.push({ dispose: () => _activeMCPServer.stop() });
    context.subscriptions.push({ dispose: () => _workerServer?.stop() });

    /** Shared logic to start a WorkerServer for non-primary windows (or after election). */
    const _startWorker = () => {
        const ws = new WorkerServer(
            _toolMap, _clientId,
            () => kernelManager.list(_getOpenNbPaths()).filter(kernel => !kernel.remote),
            kernelId => {
                const entry = kernelManager.get(kernelId);
                return entry && !entry.remote ? entry : null;
            },
            async entry => {
                const current = _liveKernelTopology().find(kernel => kernel.kernel_id === entry.id);
                if ((current?.notebooks || []).length) {
                    const error = new Error('Kernel acquired a notebook binding; refresh before stopping it.');
                    error.code = 'KERNEL_ATTACHED'; throw error;
                }
                if (entry.isDefault) await entry.controller.quitKernel();
                else await kernelManager.stop(entry.id);
            },
            () => kernelManager.list(_getOpenNbPaths()).map(kernel => ({
                kernel_id: kernel.kernel_id,
                notebooks: kernel.notebooks,
            })),
            event => require('./tools/shared').notifyAgentNotebookEvent(event)
        );
        ws.activityMonitor = _activityMonitor;
        ws.requireAuth = _mcpRequireToken;
        ws.getMcpServer = () => _mcpServer;
        ws.updateNotebooks(_getOpenNbPaths());
        // A primary from an incompatible Wolfbook (e.g. an old VS Code extension next to a
        // new desktop app) refuses this window: say so once, without blocking anything.
        ws.onRefused(message => { vscode.window.showWarningMessage(message); });
        ws.onPromoted(async () => {
            devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Election won — promoting to primary');
            try {
                // Keep standby sessions and their targets when this window
                // wins the primary port; only the listening socket changes.
                const newPrimary = _mcpServer;
                await newPrimary.startAsPrimary();
                newPrimary.setOwnClientInfo(_clientId, _getOpenNbPaths(), _wsName);
                newPrimary.setKernelProvider(() => kernelManager.list(_getOpenNbPaths()).filter(kernel => !kernel.remote));
                _activeMCPServer = newPrimary;
                _mcpServer = newPrimary;
                await newPrimary.notifyWorkers();
                _setMcpControlRoomReady(newPrimary.port, false);
                devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Now primary after election');
            } catch (e) {
                console.warn('[Wolfbook MCP] Promotion failed:', e.message);
            }
        });
        ws.start().catch(e => console.warn('[Wolfbook MCP] Worker start failed:', e.message));
        return ws;
    };

    if (_mcpDisabled || _mcpUnavailable) {
        devLog(LOG_CHANNELS.EXTENSION, _mcpUnavailable ? '[Wolfbook MCP] Skipping MCP server start (modules unavailable)' : '[Wolfbook MCP] Skipping MCP server start (disabled)');
        try {
            const _bp = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
            _watchPanel.setMcpInfo(getMcpInfoPayload(_bp, resolveNodeBinary(), 0, false, true));
        } catch(e) {}
    } else {

    _mcpServer.start().then(port => {
        // Hoist these so both the secondary and primary branches can use them
        const _bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const _nodeBin    = resolveNodeBinary();
        // Every window can serve a standby MCP connection through its worker.
        // It needs its own identity even when another window owns the hub.
        _mcpServer.setOwnClientInfo(_clientId, _getOpenNbPaths(), _wsName);
        _mcpServer.setKernelProvider(() => kernelManager.list(_getOpenNbPaths()).filter(kernel => !kernel.remote));
        if (_mcpServer.isSecondary) {
            devLog(LOG_CHANNELS.EXTENSION, `[Wolfbook MCP] Secondary window — starting worker for ${_clientId}`);
            _workerServer = _startWorker();
            _setMcpControlRoomReady(port, true);
            try { _watchPanel.setMcpInfo(getMcpInfoPayload(_bridgePath, _nodeBin, port, true, false)); } catch(e) {}
            return;
        }
        // ── We are the primary ──────────────────────────────────────────────
        // Every window owns a worker endpoint, including the MCP primary. This
        // endpoint is also the cross-window kernel broker used by the UI picker.
        _workerServer = _startWorker();
        _setMcpControlRoomReady(port, false);
        // Auto-set session target when Copilot resolves a notebook in this window,
        // so MCP agents inherit the target without needing an explicit wolfbook_setTarget call.
        _tools.setNotebookResolvedCallback((notebook) => {
            if (!_mcpServer._sessionTargets.has('copilot')) {
                // ts lets setTarget age this lock (a ts-less copilot entry rendered
                // "locked NaN min ago" and could never be evicted without force).
                _mcpServer._sessionTargets.set('copilot', { clientId: _clientId, notebook, ts: Date.now() });
            }
        });
        devLog(LOG_CHANNELS.EXTENSION, `[Wolfbook MCP] Primary ready — port ${port}, client: ${_clientId}`);
        // Re-write config if content changed (e.g. bridge path after upgrade)
        const _wsPaths    = _getWsPaths();
        if (needsConfigUpdate(_bridgePath, _nodeBin, _wsPaths)) {
            try {
                writeClaudeConfig(_bridgePath, _nodeBin, undefined, port, _wsPaths);
                devLog(LOG_CHANNELS.EXTENSION, `[Wolfbook MCP] Claude config updated (port ${port})`);
            } catch (e) {
                console.warn('[Wolfbook MCP] Config update failed:', e.message);
            }
        }
        if (needsAntigravityConfigUpdate(_bridgePath, _nodeBin)) {
            try {
                writeAntigravityConfig(_bridgePath, _nodeBin);
                devLog(LOG_CHANNELS.EXTENSION, '[Wolfbook MCP] Antigravity config updated');
            } catch (e) {
                console.warn('[Wolfbook MCP] Antigravity config update failed:', e.message);
            }
        }
        // Push live info to the sidebar info panel
        try { _watchPanel.setMcpInfo(getMcpInfoPayload(_bridgePath, _nodeBin, port, false, false)); } catch(e) {}
    }).catch(e => {
        console.warn('[Wolfbook MCP] Server failed to start:', e.message);
        _mcpControlRoomItem.text = '$(warning) MCP Control Room';
        _mcpControlRoomItem.tooltip = `Wolfbook MCP server failed to start: ${e.message}`;
        _mcpControlRoomItem.show();
    });

    } // end if (!_mcpDisabled)

    // Keep primary's and worker's notebook list fresh as notebooks open/close.
    // Uses lambdas that read _mcpServer/_workerServer at call time so election
    // promotion (which replaces _mcpServer) is picked up automatically.
    // We listen to both notebookDocument events (for loaded docs) AND tabGroups
    // changes (for unloaded background tabs).
    let _topologyRecordTimer = null;
    let _lastTopologySignature = null;
    const _recordTopologyIfChanged = () => {
        _topologyRecordTimer = null;
        try {
            const notebooks = _getOpenNbPaths().slice().sort();
            const kernels = kernelManager.list(notebooks).map(kernel => ({
                kernelId: kernel.kernel_id, label: kernel.label, lifecycle: kernel.lifecycle,
                busy: kernel.busy, notebooks: [...(kernel.notebooks || [])].sort(), remote: !!kernel.remote,
            })).sort((a, b) => String(a.kernelId).localeCompare(String(b.kernelId)));
            const signature = JSON.stringify({ notebooks, kernels });
            if (signature === _lastTopologySignature) return;
            _lastTopologySignature = signature;
            _activityMonitor.record({ type: 'kernel.topology', state: 'observed',
                payload: { notebooks, kernels, category: 'diagnostic' } });
        } catch (_) {}
    };
    // Copilot counterpart of the MCP "auto" profile: the slides/paper tool
    // families declare `when` clauses on these keys (package.json).
    let _docCtxKey = '';
    const _syncDocContextKeys = () => {
        try {
            const info = require('./claude-mcp/paper-routing').paperWindowInfo();
            const slides = (info.slideFiles || []).length > 0, paper = (info.paperFiles || []).length > 0;
            const key = `${slides}|${paper}`;
            if (key === _docCtxKey) return;
            _docCtxKey = key;
            vscode.commands.executeCommand('setContext', 'wolfbook.ctx.slides', slides);
            vscode.commands.executeCommand('setContext', 'wolfbook.ctx.paper', paper);
        } catch (_) {}
    };
    _syncDocContextKeys();
    const _syncNotebooks = () => {
        _syncDocContextKeys();
        const paths = _getOpenNbPaths();
        _mcpServer.updateOwnNotebooks?.(paths);
        _workerServer?.updateNotebooks(paths);
        if (_topologyRecordTimer) clearTimeout(_topologyRecordTimer);
        _topologyRecordTimer = setTimeout(_recordTopologyIfChanged, 150);
    };
    context.subscriptions.push(
        { dispose: () => { if (_topologyRecordTimer) clearTimeout(_topologyRecordTimer); } },
        kernelManager.onDidChange(_syncNotebooks),
        vscode.workspace.onDidOpenTextDocument(d => { if (/\.tex$/i.test(d.uri.fsPath)) _syncNotebooks(); }),
        vscode.workspace.onDidCloseTextDocument(d => { if (/\.tex$/i.test(d.uri.fsPath)) _syncNotebooks(); }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => _syncNotebooks()),
        vscode.workspace.onDidOpenNotebookDocument(() => _syncNotebooks()),
        vscode.workspace.onDidCloseNotebookDocument((closedNotebook) => {
            _syncNotebooks();
            const entry = kernelManager.explicitBindingFor(closedNotebook?.uri?.fsPath);
            if (!entry || entry.isDefault) return;
            setTimeout(async () => {
                const stillBoundOpen = _getOpenNbPaths().some(nb => kernelManager.bindingFor(nb)?.id === entry.id);
                if (stillBoundOpen || entry.controller?.arbiter?.status(entry.controller)?.busy) return;
                const choice = await vscode.window.showInformationMessage(
                    `No open notebook uses Wolfram ${entry.label}. Stop this isolated kernel?`,
                    'Stop Kernel', 'Keep Running'
                );
                if (choice === 'Stop Kernel') await kernelManager.stop(entry.id);
            }, 500);
        }),
        vscode.window.tabGroups?.onDidChangeTabs?.(() => _syncNotebooks()) ?? { dispose: () => {} }
    );

    // Command: configure Claude Desktop, user-scoped Claude Code, Codex, and skills.
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.configureClaude', async () => {
        const port = _mcpServer.port;
        if (!port) {
            vscode.window.showErrorMessage('Wolfbook MCP server is not running. Try reloading the window.');
            return;
        }
        const nodeBin   = resolveNodeBinary();
        const nodeCheck = validateNodeBinary(nodeBin);
        if (!nodeCheck.ok) {
            const choice = await vscode.window.showErrorMessage(
                `Cannot configure MCP: Node.js not found or not working (${nodeCheck.error}). ` +
                `Install Node.js from nodejs.org, then reload ${require('./host').hostName()} and try again.`,
                'Open nodejs.org', 'Reload Window'
            );
            if (choice === 'Open nodejs.org') vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/en/download'));
            if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
            return;
        }
        try {
            const { configPaths, bridgePath } = writeClaudeConfig(
                path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js'),
                nodeBin, undefined, port, _getWsPaths()
            );
            const { skillPaths } = installAgentSkills();
            const action = await vscode.window.showInformationMessage(
                `Claude and Codex configured ✓ (${configPaths.length} config file(s); Wolfbook skills installed). Restart the agent if the skill does not appear.`,
                'Open Claude Code Settings', 'Open Claude Skill'
            );
            if (action === 'Open Claude Code Settings') {
                const settingsPath = configPaths.find(p => p.includes('.claude')) || configPaths[0];
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(settingsPath));
            } else if (action === 'Open Claude Skill') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(skillPaths.claudeCode));
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to configure Claude: ${e.message}`);
        }
    }));

    // Command: write wolfbook MCP entry into Antigravity config
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.configureAntigravity', async () => {
        const bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const nodeBin    = resolveNodeBinary();
        try {
            const { configPath } = writeAntigravityConfig(bridgePath, nodeBin);
            const { skillPath }  = installAntigravitySkill();
            const action = await vscode.window.showInformationMessage(
                `Antigravity configured ✓ (MCP: ${path.basename(configPath)}, Skill: ${path.basename(path.dirname(skillPath))}). Restart Antigravity to apply.`,
                'Open MCP Config', 'Open Skill File'
            );
            if (action === 'Open MCP Config') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(configPath));
            } else if (action === 'Open Skill File') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(skillPath));
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to configure Antigravity: ${e.message}`);
        }
    }));

    // Shared Node.js check for Cline / Roo Code configure commands
    async function _checkNodeForMcpConfig() {
        const nodeBin   = resolveNodeBinary();
        const nodeCheck = validateNodeBinary(nodeBin);
        if (!nodeCheck.ok) {
            // Reset the "seen" flag so the startup notice reappears after install+reload.
            context.globalState.update('wolfbook.nodeMissingNoticeSeen', false);
            const choice = await vscode.window.showErrorMessage(
                `Cannot configure MCP: Node.js not found or not working (${nodeCheck.error}). ` +
                `Install Node.js from nodejs.org, then reload ${require('./host').hostName()} and try again.`,
                'Open nodejs.org', 'Reload Window'
            );
            if (choice === 'Open nodejs.org') vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/en/download'));
            if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
            return null;
        }
        return nodeBin;
    }

    // Command: write wolfbook MCP entry into Cline's settings file
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.configureCline', async () => {
        const bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const nodeBin    = await _checkNodeForMcpConfig();
        if (!nodeBin) return;
        try {
            const { updated, configPath, skipped } = writeClineConfig(bridgePath, nodeBin);
            if (skipped) {
                vscode.window.showWarningMessage(
                    'Cline does not appear to be installed (settings folder not found). ' +
                    'Install the Cline extension (saoudrizwan.claude-dev) and try again.'
                );
                return;
            }
            const { skillPaths } = installAgentSkills();
            const action = await vscode.window.showInformationMessage(
                `Cline configured ✓ MCP entry and Wolfbook skill installed. Reload the VS Code window to apply.`,
                'Open Settings File', 'Open Skill File', 'Reload Window'
            );
            if (action === 'Open Settings File') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(configPath));
            } else if (action === 'Open Skill File') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(skillPaths.cline));
            } else if (action === 'Reload Window') {
                vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to configure Cline: ${e.message}`);
        }
    }));

    // Command: write wolfbook MCP entry into Roo Code's settings file
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.configureRooCode', async () => {
        const bridgePath = path.join(context.extensionPath, 'out', 'extension', 'claude-mcp', 'stdio-bridge.js');
        const nodeBin    = await _checkNodeForMcpConfig();
        if (!nodeBin) return;
        try {
            const { updated, configPath, skipped } = writeRooCodeConfig(bridgePath, nodeBin);
            if (skipped) {
                vscode.window.showWarningMessage(
                    'Roo Code does not appear to be installed (settings folder not found). ' +
                    'Install the Roo Code extension (rooveterinaryinc.roo-cline) and try again.'
                );
                return;
            }
            const { skillPaths } = installAgentSkills();
            const action = await vscode.window.showInformationMessage(
                `Roo Code configured ✓ MCP entry and shared Wolfbook skill installed. Reload the VS Code window to apply.`,
                'Open Settings File', 'Open Skill File', 'Reload Window'
            );
            if (action === 'Open Settings File') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(configPath));
            } else if (action === 'Open Skill File') {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(skillPaths.rooCode));
            } else if (action === 'Reload Window') {
                vscode.commands.executeCommand('workbench.action.reloadWindow');
            }
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to configure Roo Code: ${e.message}`);
        }
    }));

    // Claude Science: command + activation pass (keeps an existing connector
    // current; offers setup; never widens its sandbox without a modal consent).
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.manageAgentAccess', async () => {
        const agents = _agentRecord();
        const names = Object.keys(agents).sort((a, b) => a.localeCompare(b));
        if (!names.length) { vscode.window.showInformationMessage('No AI agent has connected to Wolfbook yet.'); return; }
        const pick = await vscode.window.showQuickPick(names.map(name => ({
            label: `${agents[name].blocked ? '$(circle-slash)' : '$(check)'} ${name}`,
            description: agents[name].blocked ? 'blocked — select to allow' : 'allowed — select to block',
            detail: agents[name].firstSeen ? `First connected ${new Date(agents[name].firstSeen).toLocaleString()}` : undefined,
            name,
        })), { title: 'Wolfbook: AI agents that have connected', placeHolder: 'Select an agent to allow or block it' });
        if (!pick) return;
        const now = _agentRecord();
        const blocked = !now[pick.name]?.blocked;
        await context.globalState.update(_AGENTS_KEY, { ...now, [pick.name]: { ...(now[pick.name] || {}), blocked } });
        vscode.window.showInformationMessage(`"${pick.name}" is now ${blocked ? 'blocked from' : 'allowed to use'} Wolfbook.`);
    }));

    require('./claude-mcp/claude-science-setup').register(context, {
        resolveNodeBinary,
        checkNode: _checkNodeForMcpConfig,
        mcpEnabled: !_mcpDisabled && !_mcpUnavailable,
    });

    // Update WBDirectory[] and NotebookDirectory[] whenever the active notebook changes
    function _updateKernelNotebookDir(ed) {
        if (!ed || ed.notebook?.notebookType !== 'extended-wolfram-notebook') return;
        const activeController = kernelManager.bindingFor(ed.notebook)?.controller;
        if (activeController?.kernelStatusString !== 'resolved') return;
        let _nbDir = require('path').dirname(ed.notebook.uri.fsPath);
        if (process.platform === 'win32') _nbDir = _nbDir.replace(/\\/g, '/');
        const _esc = _nbDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        activeController.session?.evaluate(
            `Unprotect[NotebookDirectory, WBDirectory]; NotebookDirectory[] = "${_esc}"; Protect[NotebookDirectory]; WBDirectory[] = "${_esc}"; Protect[WBDirectory]`,
            { interactive: false }
        ).then(() => {
            if (activeController.kernelStatusString === 'resolved') _debugCtrl.refreshLiveWatch();
        }).catch(() => {});
    }
    context.subscriptions.push(vscode_1.window.onDidChangeActiveNotebookEditor(ed => _updateKernelNotebookDir(ed)));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.launchKernel", async () => {
        try {
            const activeController = _resolveController();
            await activeController.launchKernel();
            if (activeController.kernelStatusString === 'resolved') _debugCtrl.refreshLiveWatch();
        } catch (error) {
            vscode.window.showErrorMessage(`Could not launch Wolfram kernel: ${error.message}`);
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.openWolframDesktop', async () => {
        try {
            await require('./kernel/desktop').openDesktop(extensionKernel.resolveKernel());
        } catch (error) {
            vscode.window.showErrorMessage(`Could not open Wolfram Desktop: ${error.message}`);
        }
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.abortEvaluation", async () => {
        // If a debug session is active, let it handle the abort — it exits Dialog[]
        // gracefully before aborting so the kernel is fully released.
        if (_debugCtrl.isActive) {
            await _debugCtrl.stop();
        } else {
            const activeController = _resolveController();
            await activeController.arbiter.abort(activeController, {
                requestedBy: 'user', reason: 'VS Code Abort command'
            });
        }
        // Always hard-reset all debugger flags so abort is the reliable last resort.
        // This catches stuck states even when debug wasn't "active" (e.g. _finishing
        // stuck true, _liveWatchInFlight stuck, stale _evalQueue promises).
        _debugCtrl.resetAllState();
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.openDialogSubsession", () => {
        _resolveController().openDialogSubsession();
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.pasteImageCell", (args) => {
        _resolveController().pasteImageAsCell(args || {});
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.pasteImageCellBelow", () => {
        _resolveController().pasteImageAsCell({ insertBelow: true });
    }));
    // Auto-format status bar toggle — mirrors wolfbook.formatter.autoFormat setting.
    const _cfg = vscode.workspace.getConfiguration('wolfbook');
    let _autoFormatEnabled = _cfg.get('formatter.autoFormat', false);
    const _fmtStatusBar = vscode.window.createStatusBarItem(
        'wolfbook-auto-format', vscode.StatusBarAlignment.Right, 98
    );
    _fmtStatusBar.name = 'Wolfbook Auto Format';
    _fmtStatusBar.command = 'wolfbook.toggleAutoFormat';
    const _updateFmtStatusBar = () => {
        _fmtStatusBar.text    = _autoFormatEnabled ? '$(check) WL: Fmt' : '$(dash) WL: Fmt';
        _fmtStatusBar.tooltip = _autoFormatEnabled
            ? 'Auto-format on Enter: ON. Click to disable.'
            : 'Auto-format on Enter: OFF. Click to enable.';
    };
    _updateFmtStatusBar();
    _fmtStatusBar.hide(); // hidden until a wolfbook notebook is active
    context.subscriptions.push(_fmtStatusBar);
    context.subscriptions.push(vscode.window.onDidChangeActiveNotebookEditor(ed => {
        if (ed?.notebook?.notebookType === 'extended-wolfram-notebook') _fmtStatusBar.show();
        else _fmtStatusBar.hide();
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.toggleAutoFormat', async () => {
        _autoFormatEnabled = !_autoFormatEnabled;
        await vscode.workspace.getConfiguration('wolfbook').update(
            'formatter.autoFormat', _autoFormatEnabled,
            vscode.ConfigurationTarget.Global
        );
        _updateFmtStatusBar();
    }));
    // Keep toggleAutoEditMode registered (no-op) in case keybinding survives in user settings
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.toggleAutoEditMode', () => {}));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.insertCellAbove', async () => {
        await vscode.commands.executeCommand('notebook.cell.insertCodeCellAbove');
        await new Promise(r => setTimeout(r, 80));
        // VS Code may have auto-entered edit mode after insert — don't toggle it off.
        if (!vscode.window.activeTextEditor) {
            await vscode.commands.executeCommand('notebook.cell.edit');
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.insertCellBelow', async () => {
        await vscode.commands.executeCommand('notebook.cell.insertCodeCellBelow');
        await new Promise(r => setTimeout(r, 80));
        // VS Code may have auto-entered edit mode after insert — don't toggle it off.
        if (!vscode.window.activeTextEditor) {
            await vscode.commands.executeCommand('notebook.cell.edit');
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.deleteActiveCell', async () => {
        await vscode.commands.executeCommand('notebook.cell.delete');
        await new Promise(r => setTimeout(r, 50));
        await vscode.commands.executeCommand('notebook.cell.edit');
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.restartKernel", () => {
        // Hard-reset all debugger state before restarting kernel
        _debugCtrl.resetAllState();
        _resolveController().restartKernel();
    }));

    // Execute cell via keyboard (Shift+Enter): bypasses VS Code's built-in
    // auto-scroll so we can do our own minimal-scroll behaviour after output lands.
    //
    // SCROLL DEBUG: disabled inherited VS Code auto-scroll — location: extension.js wolfram.executeCell
    // VS Code's built-in notebook.cell.execute immediately scrolls to the output cell
    // when execution starts (before any output exists — inherited Jupyter behaviour).
    // We intercept Shift+Enter here instead, so the scroll only fires after first output.
    // console.log('[scroll] notebook.cell.execute auto-scroll') ← original built-in, bypassed here
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.executeCell", async () => {
        try {
            scrollLog('[scroll] Shift+Enter detected — evaluation triggered, waiting for first output');
            const editor = vscode.window.activeNotebookEditor;
            if (!editor) return;
            const initialSelection = editor.selections?.[0];
            const initialCell = initialSelection ? editor.notebook.cellAt(initialSelection.start) : null;
            // A fresh notebook has no explicit association. Apply its configured
            // workspace default and select that controller, or offer the picker
            // when no default is set. Continue the same Shift+Enter after selection;
            // an unavailable saved assignment still needs an explicit choice.
            if (initialCell?.kind === vscode.NotebookCellKind.Code &&
                !kernelManager.explicitBindingFor(editor.notebook.uri.fsPath)) {
                const preferred = !kernelManager.hasNotebookBinding(editor.notebook) && kernelManager.newNotebookDefaultEntry;
                if (preferred) {
                    await kernelManager.bind(editor.notebook.uri.fsPath, preferred.id);
                    const receipt = await associateNotebook(preferred.controller, editor.notebook,
                        { allowReveal: false, notebookEditor: editor });
                    if (!receipt.associated) return vscode.window.showWarningMessage(
                        `Could not select Wolfram ${preferred.label} for this notebook. Choose a kernel and try again.`);
                } else await vscode.commands.executeCommand('wolfbook.manageKernelBinding');
                if (!kernelManager.explicitBindingFor(editor.notebook.uri.fsPath)) return;
            }
            if (editor.notebook.isClosed || !initialCell) return;
            const _execController = _resolveController({ notebook: editor.notebook.uri.fsPath });
            if (initialCell.kind === vscode.NotebookCellKind.Code && !_execController.selectedNotebooks.has(editor.notebook)) {
                const receipt = await associateNotebook(_execController, editor.notebook,
                    { allowReveal: false, notebookEditor: editor });
                if (!receipt.associated) return vscode.window.showWarningMessage(
                    'Could not select the assigned Wolfram kernel. Select a kernel and try again.');
            }
            if (editor.notebook.isClosed) return;
            if (kernelManager.bindingFor(editor.notebook)?.controller !== _execController) {
                return vscode.window.showWarningMessage('The notebook kernel changed during execution setup. Press Shift+Enter again.');
            }

            // ---- Save cursor position NOW — before VS Code's Shift+Enter processing
            // exits edit mode and blurs the cell's text editor.
            const _preSaveTxtEd = vscode.window.activeTextEditor;
            if (_preSaveTxtEd) {
                _execController._refineSavedCursor    = _preSaveTxtEd.selection;
                _execController._refineSavedCursorUri = _preSaveTxtEd.document.uri.toString();
                scrollLog('[executeCell] pre-exec cursor saved:',
                    `anchor(${_preSaveTxtEd.selection.anchor.line},${_preSaveTxtEd.selection.anchor.character})`,
                    `active(${_preSaveTxtEd.selection.active.line},${_preSaveTxtEd.selection.active.character})`);
            } else {
                _execController._refineSavedCursor    = null;
                _execController._refineSavedCursorUri = null;
                scrollLog('[executeCell] no activeTextEditor at Shift+Enter time — cursor not saved');
            }

            const sel = [initialSelection];
            const cell = initialCell;
            if (!cell) return;
            // Markup (markdown) cell: Shift+Enter renders it (exit edit mode →
            // rendered view) and advances to the cell below — the standard notebook
            // behavior. Markdown cells are never routed through controller.execute()
            // (that is code-cell only), so we render and return here.
            if (cell.kind !== vscode.NotebookCellKind.Code) {
                try { await vscode.commands.executeCommand('notebook.cell.quitEdit'); } catch (_) {}
                const nextIdx = sel[0].start + 1;
                if (nextIdx < editor.notebook.cellCount) {
                    const RC = vscode.NotebookRange ?? vscode.NotebookCellRange;
                    editor.selections = [new RC(nextIdx, nextIdx + 1)];
                    editor.revealRange(new RC(nextIdx, nextIdx + 1), vscode.NotebookEditorRevealType.Default);
                }
                return;
            }

            // ---- Save viewport + selection for refine-mode scroll guard ----
            // Saved NOW — before ANY execution-related scroll can fire.
            // The scroll guard in scroll/manager.js restores these at Idle.
            _execController._scrollGuardSavedViewport   = editor.visibleRanges[0] || null;
            _execController._scrollGuardSavedSelections = [...editor.selections];
            scrollLog('[executeCell] viewport saved: start',
                _execController._scrollGuardSavedViewport?.start,
                '| selections:', _execController._scrollGuardSavedSelections.map(r => r.start + '-' + r.end).join(', '));

            // ---- Mode detection (read-only, no side-effects) ----
            // Mirrors controller.execute() logic so we can pre-empt for advance mode.
            const _cellUri    = cell.document.uri.toString();
            const _curSrc     = cell.document.getText();
            const _lastSrc    = _execController._cellLastSource.get(_cellUri);
            const _srcChanged = (_lastSrc !== undefined && _lastSrc !== _curSrc)
                             || (_lastSrc === undefined  && _execController._cellDirty.has(_cellUri));
            const _autoMode   = _srcChanged ? 'refine' : 'advance';
            const _preMode    = (_execController._evalModeOverride !== 'auto')
                              ? _execController._evalModeOverride : _autoMode;

            // ---- PRE-EMPT scroll for advance mode only ----
            // Advance: AtTop — pin cell at top immediately so output fills in below.
            // Refine: NO pre-empt — the scroll guard handles everything at Idle.
            if (_preMode !== 'refine') {
                const RC = vscode.NotebookRange ?? vscode.NotebookCellRange;
                const _preRange = new RC(cell.index, cell.index + 1);
                editor.revealRange(_preRange, vscode.NotebookEditorRevealType.AtTop);
                scrollLog('[executeCell-preempt] advance: AtTop cell', cell.index);
            } else {
                scrollLog('[executeCell-preempt] refine: no pre-empt (scroll guard handles it)');
            }

            // Note: markKeyboardExecution is intentionally NOT called here.
            // execute() determines the eval mode (Advance vs Refine) from cell
            // source history and calls markKeyboardExecution internally with the
            // correct mode. Mode detection above is read-only (no side-effects).

            // Stop any active debug session FIRST — the kernel must be free of Dialog[]
            // before execute() queues the cell, otherwise the cell never runs.
            if (_debugCtrl.isActive) {
                await _debugCtrl.stop();
                // Short settle so the kernel finishes processing the abort.
                await new Promise(r => setTimeout(r, 200));
            }

            _execController._wolframExecPending = true;
            const report = await _execController.execute([cell], editor.notebook, _execController._controller);
            if (report?.skipped?.length && !report.dispatched?.length) {
                vscode.window.showWarningMessage(`Cell was not evaluated: ${report.skipped.map(item => item.reason).join(', ')}. Select the notebook kernel again if needed.`);
            }
        } catch (error) {
            scrollLog('[executeCell] failed:', error?.message);
            vscode.window.showErrorMessage(`Could not evaluate cell: ${error?.message || error}`);
        }
    }));

    // Eval mode toggle commands — cycle: auto → advance → refine → auto
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.evalMode.auto", () => {
        _execController.setEvalMode('advance');  // auto was active → switch to advance
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.evalMode.advance", () => {
        _execController.setEvalMode('refine');   // advance was active → switch to refine
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.evalMode.refine", () => {
        _execController.setEvalMode('auto');     // refine was active → reset to auto
    }));

    // Format switching commands
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.setOutputFormatImage", async () => {
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Setting output format to Image');
        await configCompat.updateSetting('notebook.rendering.outputFormat', 'Image', vscode.ConfigurationTarget.Workspace);
        vscode.window.showInformationMessage('Output format set to Image (PNG)');
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Config updated, current value:', configCompat.getSetting('notebook.rendering.outputFormat'));
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.setOutputFormatHTML", async () => {
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Setting output format to HTML');
        await configCompat.updateSetting('notebook.rendering.outputFormat', 'HTML', vscode.ConfigurationTarget.Workspace);
        vscode.window.showInformationMessage('Output format set to HTML');
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Config updated, current value:', configCompat.getSetting('notebook.rendering.outputFormat'));
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.setOutputFormatMathML", async () => {
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Setting output format to MathML');
        await configCompat.updateSetting('notebook.rendering.outputFormat', 'MathML', vscode.ConfigurationTarget.Workspace);
        vscode.window.showInformationMessage('Output format set to MathML');
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Config updated, current value:', configCompat.getSetting('notebook.rendering.outputFormat'));
    }));
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.setOutputFormatInputForm", async () => {
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Setting output format to InputForm');
        await configCompat.updateSetting('notebook.rendering.outputFormat', 'InputForm', vscode.ConfigurationTarget.Workspace);
        vscode.window.showInformationMessage('Output format set to InputForm');
        console.log('[Extension] Config updated, current value:', configCompat.getSetting('notebook.rendering.outputFormat'));
    }));
    
    // Clear cell output command
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.clearCellOutput", async (cell) => {
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Clear cell output command triggered');
        
        // If cell is not provided (e.g., command palette), try to get from active editor
        if (!cell) {
            const editor = vscode.window.activeNotebookEditor;
            if (!editor) {
                vscode.window.showWarningMessage('No active notebook cell found');
                return;
            }
            const activeCell = editor.notebook.cellAt(editor.selection.start);
            if (!activeCell) {
                vscode.window.showWarningMessage('No active cell found');
                return;
            }
            cell = activeCell;
        }
        
        // Clear the output
        const edit = new vscode.WorkspaceEdit();
        const cellData = new vscode.NotebookCellData(
            cell.kind, cell.document.getText(), cell.document.languageId);
        cellData.metadata = cell.metadata;
        cellData.executionSummary = cell.executionSummary;
        cellData.outputs = [];
        const nbEdit = vscode.NotebookEdit.replaceCells(
            new vscode.NotebookRange(cell.index, cell.index + 1), [cellData]);
        edit.set(cell.notebook.uri, [nbEdit]);
        await vscode.workspace.applyEdit(edit);
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Cell output cleared');
    }));
    
    // Expand truncated output command
    context.subscriptions.push(vscode_1.commands.registerCommand("wolfbook.expandTruncatedOutput", async (args) => {
        const activeController = _resolveController();
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] ========================================');
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Expand truncated output command triggered!');
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Args received:', JSON.stringify(args));
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] Args type:', typeof args);
        
        // Extract UUID from command arguments (if provided) or fall back to last truncated
        let uuid = null;
        
        if (args && args.uuid) {
            // UUID passed from command: URI link
            uuid = args.uuid;
            devLog(LOG_CHANNELS.EXTENSION, '[Extension] Using UUID from command args:', uuid);
        } else if (activeController.lastTruncatedExecution && activeController.lastTruncatedExecution.truncatedOutputId) {
            // Fallback to stored UUID (for toolbar button)
            uuid = activeController.lastTruncatedExecution.truncatedOutputId;
            devLog(LOG_CHANNELS.EXTENSION, '[Extension] Using UUID from lastTruncatedExecution:', uuid);
        } else {
            devLog(LOG_CHANNELS.EXTENSION, '[Extension] No UUID available!');
        }
        
        if (uuid) {
            devLog(LOG_CHANNELS.EXTENSION, '[Extension] Sending expand-output message to kernel with UUID:', uuid);
            activeController.postMessageToKernel({
                type: "expand-output",
                uuid: uuid
            });
            
            vscode.window.showInformationMessage('Requesting full output...');
        } else {
            devLog(LOG_CHANNELS.EXTENSION, '[Extension] WARNING: No truncated output to expand');
            vscode.window.showWarningMessage('No truncated output to expand');
        }
        devLog(LOG_CHANNELS.EXTENSION, '[Extension] ==============================');
    }));
    
    context.subscriptions.push(vscode.workspace.registerNotebookSerializer(
        NOTEBOOK_TYPE,
        new serializer_1.VSNBContentSerializer(),
        // Mark execution-related cell metadata as transient so VS Code does not
        // include it in conflict detection when the file changes on disk (Dropbox sync).
        { transientCellMetadata: { executionSummary: true, lastRunDuration: true, runStartTime: true } }
    ), controller);

    // Mathematica .nb support: the serializer converts them on open; these are
    // the commands and the first-open notice.
    require('./nb-import/index').registerNbImport(context);

    // Wolfbook TeX (Stage 1): structural projection of .tex files — outline,
    // folding, CodeLens, deterministic diagnostics, and the model the paper_*
    // tools read. Never fatal: a .tex feature failing must not stop the
    // notebook extension from activating.
    try {
        // The kernel goes in so that a managed %Mathematica computation in a
        // paper can actually run. _resolveController carries .manager, which is
        // what binds a kernel to a .tex path — the same mechanism, and the same
        // persistence, a notebook uses.
        require('./tex/index').registerTexSupport(context, {
            resolveController: _resolveController,
            kernelManager,
        });
    } catch (texErr) {
        console.error('[wolfbook] TeX support failed to register:', texErr && texErr.message);
    }

    // Setup Unicode replacer for \[Name] -> Unicode conversion
    const extensionPath = context.extensionPath;
    (0, unicode_replacer_1.registerUnicodeReplacer)(context, extensionPath);
    
    // Completion provider for Dynamic[...] lifetime options.
    // Triggers after a comma inside Dynamic[...] and offers LiveTime/LiveEvaluations.
    const _dynOptionCompletions = [
        {
            label: 'LiveTime',
            detail: 'LiveTime -> t',
            doc:    'Stop the Dynamic widget and remove its output after t seconds (wall-clock).\nExample: Dynamic[n, LiveTime -> 10]',
            insert: 'LiveTime -> '
        },
        {
            label: 'LiveEvaluations',
            detail: 'LiveEvaluations -> n',
            doc:    'Stop the Dynamic widget and remove its output after n cell-level dispatches\nhave been sent to the main kernel since the widget started.\nExample: Dynamic[n, LiveEvaluations -> 2]',
            insert: 'LiveEvaluations -> '
        }
    ];
    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            [{ language: 'wolfram' }, { pattern: '**/*.evsnb' }, { pattern: '**/*.vsnb' }],
            {
                provideCompletionItems(document, position) {
                    const linePrefix = document.lineAt(position).text.slice(0, position.character);
                    // Only suggest inside Dynamic[..., <here>]
                    if (!linePrefix.includes('Dynamic[') || !linePrefix.includes(',')) return undefined;
                    return _dynOptionCompletions.map(opt => {
                        const item = new vscode.CompletionItem(opt.label, vscode.CompletionItemKind.Property);
                        item.insertText = opt.insert;
                        item.detail     = opt.detail;
                        item.documentation = new vscode.MarkdownString(opt.doc);
                        item.sortText   = '0' + opt.label; // float to top
                        return item;
                    });
                }
            },
            ',', ' ', 'L'  // trigger on comma, space, or 'L' (LiveTime/LiveEvaluations)
        )
    );

    // wolfram.navLeft / wolfram.navRight (command mode — NOT in cell edit mode)
    // Left:  enter the nearest code cell ABOVE the current selection, cursor at END.
    // Right: enter the nearest code cell BELOW the current selection, cursor at START.
    //        If no code cell exists below — create one and start editing.
    //
    // Bounce-back: if the user just exited a cell via cursorDown (last line → Down key)
    // and immediately presses Up, re-enter the SAME cell with cursor at end of last line.
    // Symmetrically, exit via cursorUp + immediately Down → same cell, cursor at start.
    const BOUNCE_BACK_MS = 1000;
    let _lastArrowExit = null;  // { time, direction: 'up'|'down', cellIndex }

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.navLeft', async () => {
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) return;
        const nb       = editor.notebook;
        const selStart = editor.selection.start;

        // Bounce-back (← key): re-enter the cell we just left via Down arrow, cursor at END of last line.
        if (_lastArrowExit && _lastArrowExit.direction === 'down' &&
            Date.now() - _lastArrowExit.time < BOUNCE_BACK_MS &&
            _lastArrowExit.cellIndex >= 0 && _lastArrowExit.cellIndex < nb.cellCount) {
            const idx = _lastArrowExit.cellIndex;
            _lastArrowExit = null;
            const cell = nb.cellAt(idx);
            if (cell && cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(idx, idx + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const lastLine = txtEditor.document.lineCount - 1;
                    const endPos   = new vscode.Position(lastLine, txtEditor.document.lineAt(lastLine).text.length);
                    txtEditor.selection = new vscode.Selection(endPos, endPos);
                }
                return;
            }
        }
        _lastArrowExit = null;

        // Walk upward to find the nearest code cell above the selection.
        for (let i = selStart - 1; i >= 0; i--) {
            const cell = nb.cellAt(i);
            if (cell.kind === vscode.NotebookCellKind.Code) {
                // Select the target cell in the notebook.
                editor.selection = new vscode.NotebookRange(i, i + 1);
                // Enter edit mode.
                await vscode.commands.executeCommand('notebook.cell.edit');
                // Move cursor to the very end of the cell text.
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const lastLine = txtEditor.document.lineCount - 1;
                    const endPos   = new vscode.Position(lastLine, txtEditor.document.lineAt(lastLine).text.length);
                    txtEditor.selection = new vscode.Selection(endPos, endPos);
                }
                return;
            }
        }
        // No code cell above — fall through to built-in notebook navigation.
        await vscode.commands.executeCommand('notebook.focusPreviousCell');
    }));

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.navRight', async () => {
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) return;
        const nb      = editor.notebook;
        const selEnd  = editor.selection.end;  // exclusive end of selection range

        // Bounce-back: re-enter the cell we just left via Up arrow.
        if (_lastArrowExit && _lastArrowExit.direction === 'up' &&
            Date.now() - _lastArrowExit.time < BOUNCE_BACK_MS &&
            _lastArrowExit.cellIndex >= 0 && _lastArrowExit.cellIndex < nb.cellCount) {
            const idx = _lastArrowExit.cellIndex;
            _lastArrowExit = null;
            const cell = nb.cellAt(idx);
            if (cell && cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(idx, idx + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const startPos = new vscode.Position(0, 0);
                    txtEditor.selection = new vscode.Selection(startPos, startPos);
                }
                return;
            }
        }
        _lastArrowExit = null;

        // Walk downward to find the nearest code cell below (after) the selection.
        for (let i = selEnd; i < nb.cellCount; i++) {
            const cell = nb.cellAt(i);
            if (cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(i, i + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                // Move cursor to the very start.
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const startPos = new vscode.Position(0, 0);
                    txtEditor.selection = new vscode.Selection(startPos, startPos);
                }
                return;
            }
        }
        // No code cell below — insert a new one at the bottom and start editing.
        await vscode.commands.executeCommand('notebook.cell.insertCodeCellBelow');
        await vscode.commands.executeCommand('notebook.cell.edit');
    }));

    // wolfbook.navUp — ↑ key in nav mode.
    // Bounce-back (↑ after down-exit): re-enter the same cell, cursor at BEGINNING of last line.
    // Normal: walk upward to the nearest code cell, cursor at end (same as navLeft).
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.navUp', async () => {
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) return;
        const nb       = editor.notebook;
        const selStart = editor.selection.start;

        // Bounce-back (↑ after down-exit): cursor at BEGINNING of last line.
        if (_lastArrowExit && _lastArrowExit.direction === 'down' &&
            Date.now() - _lastArrowExit.time < BOUNCE_BACK_MS &&
            _lastArrowExit.cellIndex >= 0 && _lastArrowExit.cellIndex < nb.cellCount) {
            const idx = _lastArrowExit.cellIndex;
            _lastArrowExit = null;
            const cell = nb.cellAt(idx);
            if (cell && cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(idx, idx + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const lastLine = txtEditor.document.lineCount - 1;
                    const startOfLast = new vscode.Position(lastLine, 0);
                    txtEditor.selection = new vscode.Selection(startOfLast, startOfLast);
                }
                return;
            }
        }
        _lastArrowExit = null;

        // Walk upward to find the nearest code cell above the selection.
        for (let i = selStart - 1; i >= 0; i--) {
            const cell = nb.cellAt(i);
            if (cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(i, i + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const lastLine = txtEditor.document.lineCount - 1;
                    const endPos   = new vscode.Position(lastLine, txtEditor.document.lineAt(lastLine).text.length);
                    txtEditor.selection = new vscode.Selection(endPos, endPos);
                }
                return;
            }
        }
        await vscode.commands.executeCommand('notebook.focusPreviousCell');
    }));

    // wolfbook.navDown — ↓ key in nav mode: walk to the nearest code cell below.
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.navDown', async () => {
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) return;
        const nb     = editor.notebook;
        const selEnd = editor.selection.end;  // exclusive end

        // Bounce-back (↓ after up-exit): re-enter the same cell at line 0.
        if (_lastArrowExit && _lastArrowExit.direction === 'up' &&
            Date.now() - _lastArrowExit.time < BOUNCE_BACK_MS &&
            _lastArrowExit.cellIndex >= 0 && _lastArrowExit.cellIndex < nb.cellCount) {
            const idx = _lastArrowExit.cellIndex;
            _lastArrowExit = null;
            const cell = nb.cellAt(idx);
            if (cell && cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(idx, idx + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const startPos = new vscode.Position(0, 0);
                    txtEditor.selection = new vscode.Selection(startPos, startPos);
                }
                return;
            }
        }
        _lastArrowExit = null;

        // Walk downward to find the nearest code cell.
        for (let i = selEnd; i < nb.cellCount; i++) {
            const cell = nb.cellAt(i);
            if (cell.kind === vscode.NotebookCellKind.Code) {
                editor.selection = new vscode.NotebookRange(i, i + 1);
                await vscode.commands.executeCommand('notebook.cell.edit');
                const txtEditor = vscode.window.activeTextEditor;
                if (txtEditor) {
                    const startPos = new vscode.Position(0, 0);
                    txtEditor.selection = new vscode.Selection(startPos, startPos);
                }
                return;
            }
        }
        // No code cell below — insert a new one at the bottom and start editing.
        await vscode.commands.executeCommand('notebook.cell.insertCodeCellBelow');
        await vscode.commands.executeCommand('notebook.cell.edit');
    }));

    // shift+up/down cell selection is handled natively by list.expandSelectionUp/Down
    // (keybindings in package.json) — no custom commands needed here.

    // wolfram.cursorLeft / cursorRight / cursorUp / cursorDown
    // At cell boundaries, an isolated key press exits edit mode (like Escape).
    // A repeated press (user holding the key) is treated as auto-repeat and
    // simply moves the cursor — so navigating through code with a held key
    // never accidentally pops out of the cell.
    // Auto-repeat threshold: macOS fires at ~30 Hz (33 ms); human taps are >150 ms apart.
    const ARROW_REPEAT_MS = 120;
    let lastLeftTime  = 0;
    let lastRightTime = 0;
    let lastUpTime    = 0;
    let lastDownTime  = 0;

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.cursorLeft', async () => {
        const now = Date.now();
        const isRepeat = (now - lastLeftTime) < ARROW_REPEAT_MS;
        lastLeftTime = now;
        const editor = vscode.window.activeTextEditor;
        if (!isRepeat && editor && editor.selection.isEmpty) {
            const pos = editor.selection.active;
            if (pos.line === 0 && pos.character === 0) {
                await vscode.commands.executeCommand('notebook.cell.quitEdit');
                return;
            }
        }
        await vscode.commands.executeCommand('cursorLeft');
    }));

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.cursorRight', async () => {
        const now = Date.now();
        const isRepeat = (now - lastRightTime) < ARROW_REPEAT_MS;
        lastRightTime = now;
        const editor = vscode.window.activeTextEditor;
        if (!isRepeat && editor && editor.selection.isEmpty) {
            const pos  = editor.selection.active;
            const last = editor.document.lineCount - 1;
            if (pos.line === last && pos.character === editor.document.lineAt(last).text.length) {
                await vscode.commands.executeCommand('notebook.cell.quitEdit');
                return;
            }
        }
        await vscode.commands.executeCommand('cursorRight');
    }));

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.cursorUp', async () => {
        const now = Date.now();
        const isRepeat = (now - lastUpTime) < ARROW_REPEAT_MS;
        lastUpTime = now;
        const editor = vscode.window.activeTextEditor;
        if (!isRepeat && editor && editor.selection.isEmpty) {
            if (editor.selection.active.line === 0) {
                // Record exit so navRight can bounce back into this cell.
                const nbEd = vscode.window.activeNotebookEditor;
                _lastArrowExit = { time: Date.now(), direction: 'up', cellIndex: nbEd ? nbEd.selection.start : -1 };
                await vscode.commands.executeCommand('notebook.cell.quitEdit');
                return;
            }
        }
        await vscode.commands.executeCommand('cursorUp');
    }));

    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.cursorDown', async () => {
        const now = Date.now();
        const isRepeat = (now - lastDownTime) < ARROW_REPEAT_MS;
        lastDownTime = now;
        const editor = vscode.window.activeTextEditor;
        if (!isRepeat && editor && editor.selection.isEmpty) {
            const last = editor.document.lineCount - 1;
            if (editor.selection.active.line === last) {
                // Record exit so navLeft can bounce back into this cell.
                const nbEd = vscode.window.activeNotebookEditor;
                _lastArrowExit = { time: Date.now(), direction: 'down', cellIndex: nbEd ? nbEd.selection.start : -1 };
                await vscode.commands.executeCommand('notebook.cell.quitEdit');
                return;
            }
        }
        await vscode.commands.executeCommand('cursorDown');
    }));

    // Select all cells belonging to the current section (heading cell + all cells
    // below it until the next heading of the same or higher level).
    // Works from any cell in the section — walks up to find the heading if needed.
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.selectSection', async () => {
        const nbEd = vscode.window.activeNotebookEditor;
        if (!nbEd) return;
        const cells = nbEd.notebook.getCells();
        if (cells.length === 0) return;

        const getHeadingLevel = (cell) => {
            if (cell.kind !== vscode.NotebookCellKind.Markup) return 0;
            const m = cell.document.getText().match(/^(#{1,6})[ \t]/m);
            return m ? m[1].length : 0;
        };

        const startIdx = nbEd.selection.start;

        // If the focused cell is itself a heading, use it; otherwise walk up.
        let sectionStart = -1;
        let sectionLevel = 0;
        const focusLevel = getHeadingLevel(cells[startIdx]);
        if (focusLevel > 0) {
            sectionStart = startIdx;
            sectionLevel = focusLevel;
        } else {
            for (let i = startIdx - 1; i >= 0; i--) {
                const lvl = getHeadingLevel(cells[i]);
                if (lvl > 0) { sectionStart = i; sectionLevel = lvl; break; }
            }
        }
        if (sectionStart < 0) return; // no enclosing heading found

        // Walk down until the next heading of the same or higher level.
        let sectionEnd = sectionStart;
        for (let i = sectionStart + 1; i < cells.length; i++) {
            const lvl = getHeadingLevel(cells[i]);
            if (lvl > 0 && lvl <= sectionLevel) break;
            sectionEnd = i;
        }

        // Exit cell edit mode, then set the notebook selection range.
        try { await vscode.commands.executeCommand('notebook.cell.quitEdit'); } catch (_) {}
        nbEd.selection = new vscode.NotebookRange(sectionStart, sectionEnd + 1);
        // Reveal the heading cell so the selection is visible.
        nbEd.revealRange(new vscode.NotebookRange(sectionStart, sectionStart + 1),
                         vscode.NotebookEditorRevealType.Default);
    }));

    // Auto-expand section when user shift+clicks (or shift+arrows) from a heading cell.
    // Only fires ONCE per heading session: once expanded, subsequent partial selections
    // within the section are left alone (prevents the user getting "trapped" inside the section).
    // Resets when the user single-clicks any cell (navigation without shift).
    let _suppressSectionAutoExpand = false;
    let _lastAutoExpandedHeadingIdx = -1;
    context.subscriptions.push(vscode.window.onDidChangeNotebookEditorSelection(event => {
        if (_suppressSectionAutoExpand) return;
        const editor = event.notebookEditor;
        if (!editor || !editor.notebook) return;
        if (editor.notebook.notebookType !== 'extended-wolfram-notebook') return;
        const selArr = event.selections;
        const sel = (selArr && selArr.length > 0) ? selArr[0] : editor.selection;

        // Single-cell navigation: reset heading session so the next shift+action can re-expand.
        if ((sel.end - sel.start) <= 1) {
            _lastAutoExpandedHeadingIdx = -1;
            return;
        }

        const cells = editor.notebook.getCells();
        const startIdx = sel.start;
        if (startIdx >= cells.length) return;

        // Already expanded from this heading in this session — don't fight the user.
        if (startIdx === _lastAutoExpandedHeadingIdx) return;

        const startCell = cells[startIdx];
        if (startCell.kind !== vscode.NotebookCellKind.Markup) return;
        const m = startCell.document.getText().match(/^(#{1,6})[ \t]/m);
        if (!m) return; // not a heading cell
        const headingLevel = m[1].length;

        // Find the end of this section.
        let sectionEnd = startIdx;
        for (let i = startIdx + 1; i < cells.length; i++) {
            const c = cells[i];
            if (c.kind === vscode.NotebookCellKind.Markup) {
                const hm = c.document.getText().match(/^(#{1,6})[ \t]/m);
                if (hm && hm[1].length <= headingLevel) break;
            }
            sectionEnd = i;
        }

        const targetEnd = sectionEnd + 1; // exclusive
        if (sel.end >= targetEnd) return; // already covers full section or beyond

        _lastAutoExpandedHeadingIdx = startIdx; // record: expanded from this heading
        _suppressSectionAutoExpand = true;
        editor.selection = new vscode.NotebookRange(startIdx, targetEnd);
        setTimeout(() => { _suppressSectionAutoExpand = false; }, 150);
    }));

    // Hover doc expand command: triggered when user clicks the 📖 stub in a hover.
    // Sends raw Markdown to the Watch panel webview; marked+KaTeX renders it there.
    context.subscriptions.push(vscode.commands.registerCommand('wolfbook.expandHoverDoc', async (cacheKey) => {
        if (!cacheKey) return;
        // Extract fallback Markdown from LSP cache (used only when kernel is off)
        const cached = _hoverDocCache.get(cacheKey);
        let fallbackMd = null;
        if (cached) {
            const parts = Array.isArray(cached.contents) ? cached.contents : [cached.contents];
            fallbackMd = parts.map(c =>
                typeof c === 'string' ? c
                : (c && typeof c === 'object' && 'value' in c) ? c.value
                : ''
            ).filter(Boolean).join('\n\n---\n\n');
        }
        // Focus the watch panel first
        try { await vscode.commands.executeCommand('wolfbook.watchPanel.focus'); } catch(_) {}
        // Use same eval-sel pipeline: kernel → BTL render → evalSelUpdate
        // Works for built-in AND user-defined symbols; falls back to LSP Markdown if kernel is off
        await evalSel.docLookup(_resolveController(), cacheKey, _watchPanel, fallbackMd);
    }));

    // Setup Escape Mode (Esc key for Mathematica-style aliases)
    (0, escape_mode_1.registerEscapeMode)(context, extensionPath);
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Escape mode registered');

    // Setup SmartSelect / Expand Selection for Wolfram Language
    require('./editor/selectionRange').register(context);
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Selection range provider registered');

    // Setup bracket-based code folding for Wolfram Language
    require('./editor/folding').register(context);
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Folding range provider registered');

    // Setup refine-mode scroll guard: pins viewport to evaluated cell during
    // streaming output, cancelling VS Code's internal appendOutput-triggered scrolls.
    _scrollMgr.registerExecutionScrollGuard(context, () => _resolveController());
    devLog(LOG_CHANNELS.EXTENSION, '[Extension] Execution scroll guard registered');

    // Setup Notebook Settings — already registered early above

    // ---- One-time macOS file-association prompt ----
    // Asks the user once whether to register .wb/.evsnb/.vsnb with VS Code in
    // the macOS Launch Services database so Finder opens them automatically.
    // Stored in globalState so it only fires once per installation.

    // Shared helper — runs the actual duti + lsregister work.
    // Uses a stub WolfbookOpener.app that exports the com.wolfbook.wb UTI so that
    // macOS Launch Services accepts VS Code as the handler (VS Code itself doesn't
    // declare these extensions in its own Info.plist, so direct duti per-extension fails).
    const _runFileAssoc = () => {
        const cp = require('child_process');
        const _fs = require('fs');
        const _path = require('path');
        const os = require('os');

        // ---- 1. Find duti ----
        const dutiCandidates = ['/opt/homebrew/bin/duti', '/usr/local/bin/duti'];
        const duti = dutiCandidates.find(p => _fs.existsSync(p));
        if (!duti) {
            vscode.window.showWarningMessage(
                'duti not found — required to register file types on macOS. Install with: brew install duti',
                'Copy command'
            ).then(btn => {
                if (btn === 'Copy command')
                    vscode.env.clipboard.writeText('brew install duti');
            });
            context.globalState.update('wolfbook.fileAssocPrompted', false);
            return;
        }

        // ---- 2. Ensure WolfbookOpener.app stub exists in ~/Applications ----
        const stubApp = _path.join(os.homedir(), 'Applications', 'WolfbookOpener.app');
        const contentsDir = _path.join(stubApp, 'Contents');
        const macosDir = _path.join(contentsDir, 'MacOS');
        try {
            _fs.mkdirSync(macosDir, { recursive: true });
            _fs.mkdirSync(_path.join(contentsDir, 'Resources'), { recursive: true });
        } catch (e) { /* already exists */ }

        // ---- 2b. Copy bundled .icns to stub app Resources so Finder shows the icon ----
        const icnsSrc = _path.join(context.extensionPath, 'icons', 'wolfbook_doc.icns');
        const icnsDst = _path.join(contentsDir, 'Resources', 'wolfbook_doc.icns');
        try {
            if (_fs.existsSync(icnsSrc)) _fs.copyFileSync(icnsSrc, icnsDst);
        } catch (e) { /* non-fatal */ }

        const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key>    <string>com.wolfbook.opener</string>
    <key>CFBundleName</key>          <string>WolfbookOpener</string>
    <key>CFBundleVersion</key>       <string>1.1</string>
    <key>CFBundlePackageType</key>   <string>APPL</string>
    <key>LSMinimumSystemVersion</key><string>10.13</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>CFBundleDocumentTypes</key>
    <array>
        <dict>
            <key>CFBundleTypeName</key>      <string>Wolfbook Notebook</string>
            <key>CFBundleTypeRole</key>       <string>Editor</string>
            <key>LSHandlerRank</key>          <string>Owner</string>
            <key>CFBundleTypeIconFile</key>   <string>wolfbook_doc</string>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>wb</string>
                <string>evsnb</string>
                <string>vsnb</string>
            </array>
            <key>LSItemContentTypes</key>
            <array><string>com.wolfbook.wb</string></array>
        </dict>
    </array>
    <key>UTExportedTypeDeclarations</key>
    <array>
        <dict>
            <key>UTTypeIdentifier</key>     <string>com.wolfbook.wb</string>
            <key>UTTypeDescription</key>    <string>Wolfbook Notebook</string>
            <key>UTTypeIconFile</key>       <string>wolfbook_doc</string>
            <key>UTTypeConformsTo</key>
            <array><string>public.plain-text</string></array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>wb</string>
                    <string>evsnb</string>
                    <string>vsnb</string>
                </array>
            </dict>
        </dict>
    </array>
</dict>
</plist>`;

        _fs.writeFileSync(_path.join(contentsDir, 'Info.plist'), plist);
        _fs.writeFileSync(_path.join(contentsDir, 'PkgInfo'), 'APPL????');

        // Minimal launcher if no binary present
        const exeBin = _path.join(macosDir, 'WolfbookOpener');
        if (!_fs.existsSync(exeBin)) {
            const launcher = '#!/bin/bash\nexec /usr/local/bin/code "$@" 2>/dev/null || ' +
                'exec "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" "$@"\n';
            _fs.writeFileSync(exeBin, launcher);
            _fs.chmodSync(exeBin, 0o755);
        }

        const lsreg = '/System/Library/Frameworks/CoreServices.framework/Frameworks/' +
                      'LaunchServices.framework/Support/lsregister';

        // ---- 3. Rebuild LS database FIRST (wipes stale entries) ----
        try {
            cp.execFileSync(lsreg,
                ['-kill', '-r', '-domain', 'local', '-domain', 'system', '-domain', 'user'],
                { timeout: 20000 });
        } catch (e) { /* non-fatal */ }

        // ---- 4. Register stub AFTER rebuild so it's fresh in the new DB ----
        try { cp.execFileSync(lsreg, ['-f', stubApp]); } catch (e) { /* non-fatal */ }

        // ---- 5. Set VS Code as handler via UTI (AFTER both steps above) ----
        let ok = false;
        try {
            cp.execFileSync(duti, ['-s', 'com.microsoft.VSCode', 'com.wolfbook.wb', 'all']);
            ok = true;
        } catch (e) { /* reported below */ }

        if (ok) {
            // Also auto-set the VS Code file icon theme
            vscode.workspace.getConfiguration()
                .update('workbench.iconTheme', 'wolfbook-file-icons',
                        vscode.ConfigurationTarget.Global)
                .then(() => {}, () => {});
            vscode.window.showInformationMessage(
                '✅ .wb, .evsnb and .vsnb files will now open in VS Code from Finder. Wolfbook file icons enabled.');
        } else {
            vscode.window.showWarningMessage(
                'File association failed — duti could not set VS Code as handler for com.wolfbook.wb.');
        }
    };

    // Command palette: "Wolfbook: Register File Types with Finder" — runnable any time.
    if (process.platform === 'darwin') {
        context.subscriptions.push(
            vscode.commands.registerCommand('wolfbook.registerFileTypes', _runFileAssoc)
        );
    }

    // First-launch prompt (macOS only, fires once per install).
    if (process.platform === 'darwin' && !context.globalState.get('wolfbook.fileAssocPrompted')) {
        context.globalState.update('wolfbook.fileAssocPrompted', true);
        vscode.window.showInformationMessage(
            'Wolfbook: Associate .wb, .evsnb and .vsnb files with VS Code so Finder opens them automatically?',
            'Yes, associate', 'Not now'
        ).then(answer => {
            if (answer === 'Yes, associate') _runFileAssoc();
        });
    }

    // Silently ensure the Wolfbook icon theme is active on every activation,
    // unless the user explicitly reverted it (flag === false).
    // This survives reinstalls because globalState persists across extension updates.
    if (context.globalState.get('wolfbook.iconThemeAutoSet') !== false) {
        const cfg = vscode.workspace.getConfiguration();
        const currentTheme = cfg.get('workbench.iconTheme');
        if (currentTheme !== 'wolfbook-file-icons') {
            cfg.update('workbench.iconTheme', 'wolfbook-file-icons',
                       vscode.ConfigurationTarget.Global)
               .then(() => {
                   vscode.window.showInformationMessage(
                       'Wolfbook file icons enabled in the Explorer.',
                       'Revert'
                   ).then(btn => {
                       if (btn === 'Revert') {
                           vscode.workspace.getConfiguration()
                               .update('workbench.iconTheme',
                                       currentTheme === undefined ? null : currentTheme,
                                       vscode.ConfigurationTarget.Global)
                               .then(() => {}, () => {});
                           // Remember user preference — don't re-apply automatically
                           context.globalState.update('wolfbook.iconThemeAutoSet', false);
                       }
                   });
               }, () => {});
        }
        context.globalState.update('wolfbook.iconThemeAutoSet', true);
    }

    // Setup LSP client
    // Popular Wolfram Language functions for completion priority sorting.
    // Items in this set appear before alphabetical results.
    const _wolframPopularFunctions = new Set([
        'Table', 'Do', 'For', 'While', 'If', 'Which', 'Switch', 'Module', 'Block', 'With',
        'Map', 'Apply', 'Select', 'Cases', 'Fold', 'FoldList', 'Nest', 'NestList', 'Thread',
        'Print', 'Echo', 'StringJoin', 'StringReplace', 'StringCases', 'StringSplit',
        'ToString', 'ToExpression', 'InputForm', 'FullForm',
        'Plot', 'ListPlot', 'Plot3D', 'ListLinePlot', 'Show', 'Graphics', 'GraphicsComplex',
        'Solve', 'NSolve', 'DSolve', 'NDSolve', 'Reduce', 'Simplify', 'FullSimplify',
        'Series', 'Normal', 'Coefficient', 'CoefficientList', 'Expand', 'Factor', 'Apart',
        'Integrate', 'NIntegrate', 'D', 'Dt', 'Limit', 'Sum', 'Product',
        'Replace', 'ReplaceAll', 'ReplaceRepeated', 'Rule', 'RuleDelayed',
        'List', 'Association', 'Append', 'Prepend', 'Join', 'Flatten', 'Part', 'Take', 'Drop',
        'Length', 'Dimensions', 'Range', 'ConstantArray', 'Array', 'SparseArray',
        'Sort', 'SortBy', 'Reverse', 'Position', 'MemberQ', 'FreeQ', 'Count',
        'Plus', 'Times', 'Power', 'Sqrt', 'Log', 'Exp', 'Sin', 'Cos', 'Tan',
        'Abs', 'Re', 'Im', 'Conjugate', 'Arg',
        'MatrixForm', 'Transpose', 'Inverse', 'Det', 'Dot', 'Cross', 'Eigenvalues', 'Eigenvectors',
        'LinearSolve', 'SingularValueDecomposition',
        'Set', 'SetDelayed', 'Clear', 'ClearAll', 'Remove',
        'True', 'False', 'None', 'Null', 'Infinity', 'All', 'Automatic',
        'Function', 'Slot', 'SlotSequence', 'Return', 'Break', 'Continue', 'Throw', 'Catch',
        'Head', 'MatchQ', 'Pattern', 'Blank', 'BlankSequence', 'BlankNullSequence',
        'Quiet', 'Check', 'AbsoluteTime', 'AbsoluteTiming', 'Timing',
        'Export', 'Import', 'Put', 'Get', 'ReadList', 'Read', 'Write',
        'Names', 'Context', 'Contexts', 'Begin', 'End', 'BeginPackage', 'EndPackage',
        'Manipulate', 'Dynamic', 'DynamicModule', 'Slider', 'Button',
        'Row', 'Column', 'Grid', 'Panel', 'Pane', 'Style', 'Text',
        'Labeled', 'Tooltip', 'Framed', 'Item',
        'ParallelMap', 'ParallelTable', 'ParallelDo',
        'FindRoot', 'NMinimize', 'NMaximize', 'FindMinimum', 'FindMaximum',
        'Interpolation', 'Fit', 'FindFit', 'LinearModelFit',
        'DownValues', 'OwnValues', 'SubValues', 'UpValues', 'Attributes',
        'Hold', 'HoldForm', 'Evaluate', 'ReleaseHold', 'Unevaluated',
        'Condition', 'PatternTest', 'Alternatives',
        'StringForm', 'TemplateApply', 'FileNameJoin', 'DirectoryName',
        'DateString', 'Now', 'Pause',
        'Keys', 'Values', 'Lookup', 'AssociationThread', 'Merge', 'KeySort',
        'GroupBy', 'Counts', 'Tally', 'DeleteDuplicates', 'Union', 'Intersection', 'Complement',
        'Piecewise', 'Boole', 'UnitStep', 'HeavisideTheta',
        'Assuming', 'Refine', '$Assumptions',
        'N', 'Rationalize', 'Round', 'Floor', 'Ceiling', 'IntegerPart', 'FractionalPart',
        'Mod', 'Quotient', 'GCD', 'LCM', 'FactorInteger', 'PrimeQ',
        'RandomReal', 'RandomInteger', 'RandomChoice', 'SeedRandom',
        'Partition', 'Riffle', 'Transpose', 'MapThread', 'MapIndexed',
        'Total', 'Mean', 'Median', 'Variance', 'StandardDeviation',
        'Max', 'Min', 'MinMax', 'Ordering', 'TakeLargest', 'TakeSmallest',
    ]);

    let enabled = config.get("lsp.serverEnabled", true);
    // Disabling the optional server must not skip slide registration or the
    // remaining activation cleanup below.
    if (enabled) {
    // Resolve the LSP kernel separately: the WSTP kernel may be the Wolfram Engine
    // Player which doesn't support stdio mode. resolveLSPKernel() falls back to
    // the first stdio-capable kernel found on this machine (e.g. Wolfram 3.app).
    const lspKernel = extensionKernel.resolveLSPKernel();
    let lspcommand = config.get("advanced.lsp.command", ["lspKernel"]);
    const _usesWolframLsp = lspcommand[0] === "lspKernel";
    let lspLog = config.get("advanced.lsp.ServerLogDirectory", "Off");
    // Set lspcommand to use standalone LSP app.
    // Use the default option to launch LSPServer
    if (lspcommand[0] == "lspKernel") {
        // No log directory is to be used
        if (lspLog == "Off") {
            lspcommand = [
                lspKernel,
                "-noinit",
                "-noprompt",
                "-nopaclet",
                "-noicon",
                "-nostartuppaclets",
                "-run",
                "Needs[\"LSPServer`\"];LSPServer`StartServer[]"
            ];
        }
        // log directory is a folder location, use that as the log folder
        else {
            lspcommand = [
                lspKernel,
                "-noinit",
                "-noprompt",
                "-nopaclet",
                "-noicon",
                "-nostartuppaclets",
                "-run",
                "Needs[\"LSPServer`\"]; LSPServer`$LogLevel = 1; LSPServer`StartServer[\"" + lspLog + "\"]"
            ];
        }
    }
    ;
    let implicitTokens = config.get("lsp.implicitTokens", []);
    let semanticTokens = config.get("lsp.semanticTokens", false);
    let ignoreUnicodeCharacters = config.get("lsp.ignoreUnicodeCharacters", true);
    wolframTmpDir = path.join(os.tmpdir(), "Wolfram");
    //
    // recursive option suppresses any directory-already-exists error
    //
    fs.mkdirSync(wolframTmpDir, { recursive: true });
    let opts = {
        cwd: wolframTmpDir
    };
    let serverOptions = {
        run: {
            transport: node_1.TransportKind.stdio,
            command: lspcommand[0],
            args: lspcommand.slice(1),
            options: opts
        },
        debug: {
            transport: node_1.TransportKind.stdio,
            command: lspcommand[0],
            args: lspcommand.slice(1),
            options: opts
        }
    };
    let clientOptions = {
        uriConverters: require('./syntax/lsp-uris').notebookUriConverters(vscode),
        documentSelector: [
            { scheme: 'file', language: 'wolfram' },
            { scheme: 'vscode-notebook-cell', language: 'wolfram' }
        ],
        initializationOptions: {
            implicitTokens: implicitTokens,
            // bracketMatcher: bracketMatcher,
            // debugBracketMatcher: debugBracketMatcher
            semanticTokens: semanticTokens,
            ignoreUnicodeCharacters: ignoreUnicodeCharacters
        },
        // Filter noisy LSP diagnostics before VS Code ever sees them.
        middleware: {
            // Wolfram's ReadRawJSONString crashes on UTF-16 surrogate pairs
            // (supplementary-plane chars like 𝕊 U+1D54A).  Replace them with
            // \[WolframName] escapes so the LSP sees valid WL, not surrogates.
            didOpen(document, next) {
                const text = document.getText();
                const safe = wlSanitizeForLSP(text);
                if (safe !== text) {
                    return next({
                        uri: document.uri,
                        languageId: document.languageId,
                        version: document.version,
                        fileName: document.fileName,
                        isUntitled: document.isUntitled,
                        isDirty: document.isDirty,
                        isClosed: document.isClosed,
                        eol: document.eol,
                        lineCount: document.lineCount,
                        getText: () => safe,
                        getWordRangeAtPosition: (...a) => document.getWordRangeAtPosition(...a),
                        lineAt: (...a) => document.lineAt(...a),
                        offsetAt: (...a) => document.offsetAt(...a),
                        positionAt: (...a) => document.positionAt(...a),
                        validateRange: (...a) => document.validateRange(...a),
                        validatePosition: (...a) => document.validatePosition(...a),
                    });
                }
                return next(document);
            },
            didChange(event, next) {
                if (event.contentChanges.some(c => c.text !== wlSanitizeForLSP(c.text))) {
                    const sanitized = Object.assign({}, event, {
                        contentChanges: event.contentChanges.map(c => {
                            const s = wlSanitizeForLSP(c.text);
                            return s !== c.text ? Object.assign({}, c, { text: s }) : c;
                        })
                    });
                    return next(sanitized);
                }
                return next(event);
            },
            handleDiagnostics(uri, diagnostics, next) {
                const doc = vscode_1.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
                const filtered = diagnostics.filter((diag) => {
                    const msg = diag.message;
                    if (msg.toLowerCase().includes('unexpected expression at top-level')) return false;
                    if (msg.includes('Unexpected prefix')) return false;
                    if (msg.includes('Unexpected letterlike')) return false;
                    if (msg.includes('Suspicious use of') && msg.includes('session')) return false;
                    if (msg.includes('Suspicious uppercase') && msg.includes('pattern')) return false;
                    if (msg.includes('Operands') && msg.includes('different lines')) return false;
                    if (/expected.*operand/i.test(msg)) return false;
                    if (msg.includes('Non-ASCII character')) return false;
                    if (msg.includes('letterlike') || msg.includes('Unexpected character') ||
                        msg.includes('unexpected character') || msg.includes('Unknown character')) {
                        if (doc) {
                            const text = doc.getText(diag.range);
                            if (text && /[^\x00-\x7F]/.test(text)) return false;
                        }
                    }
                    // Suppress any diagnostic whose range contains ONLY non-ASCII characters
                    if (doc) {
                        const text = doc.getText(diag.range);
                        if (text && /^[^\x00-\x7F]+$/.test(text)) return false;
                    }
                    return true;
                });
                next(uri, filtered);
            },
            // Completion middleware: suppress auto-triggered LSP completions so the
            // dropdown doesn't steal arrow keys.  Only show LSP completions when
            // explicitly invoked (Ctrl+Space / Cmd+Space) or on trigger characters.
            // When shown, re-sort by approximate function popularity.
            async provideCompletionItem(document, position, context, token, next) {
                // vscode.CompletionTriggerKind: 0=Invoke, 1=TriggerCharacter, 2=TriggerForIncompleteCompletions
                if (context.triggerKind !== 0 && context.triggerKind !== 1) {
                    // Auto-triggered (typing): require at least 3 chars of the current word
                    const line = document.lineAt(position.line).text;
                    const before = line.slice(0, position.character);
                    const wordMatch = before.match(/[A-Za-z$][A-Za-z0-9$]*$/);
                    if (!wordMatch || wordMatch[0].length < 3) {
                        return undefined;
                    }
                }
                const result = await next(document, position, context, token);
                if (!result) return result;
                // Re-sort by popularity: items in the top-tier list get sortText '0...',
                // others get '1...' so VS Code orders popular items first.
                const items = Array.isArray(result) ? result : (result.items || result);
                if (Array.isArray(items)) {
                    const popSet = _wolframPopularFunctions;
                    for (const it of items) {
                        if (!it) continue;
                        const label = typeof it.label === 'string' ? it.label : it.label?.label;
                        if (label && popSet.has(label)) {
                            it.sortText = '0' + (it.sortText || label);
                        } else {
                            it.sortText = '1' + (it.sortText || label || '');
                        }
                    }
                }
                return result;
            },
            // Hover middleware: two-phase hover.
            // Phase 1: immediately return a stub with only a 📖 book-icon link.
            // Phase 2: when user clicks 📖, the expandHoverDoc command sets the
            //   cache key in _hoverExpandSet and re-triggers showHover; this call
            //   then returns the full cached LSP content.
            async provideHover(document, position, token, next) {
                const hover = await next(document, position, token);
                if (!hover) return hover;

                // Suppress the LSP "No function information." placeholder
                const contents = hover.contents;
                const texts = Array.isArray(contents) ? contents : [contents];
                const allEmpty = texts.every(c => {
                    const val = typeof c === 'string' ? c
                              : (c && typeof c === 'object' && 'value' in c) ? c.value
                              : '';
                    return !val || val.trim() === '' || /^No function information\.?$/i.test(val.trim());
                });
                if (allEmpty) return null;

                // Cache the hover keyed by docUri|symbolName (cap at 300 entries)
                const wordRange = document.getWordRangeAtPosition(
                    position,
                    /[A-Za-z$\u00C0-\u024F\u0370-\u03FF\u1E00-\u1EFF][A-Za-z0-9$\u00C0-\u024F\u0370-\u03FF\u1E00-\u1EFF]*/
                );
                const word = wordRange ? document.getText(wordRange) : null;
                // Key by symbol name only — Wolfram docs don't vary by file,
                // and the notebook cell URI fragment changes between hover and click.
                const cacheKey = word || `${position.line}:${position.character}`;
                _hoverDocCache.set(cacheKey, hover);
                if (_hoverDocCache.size > 300) {
                    _hoverDocCache.delete(_hoverDocCache.keys().next().value);
                }

                // Return stub: clickable 📖 that shows full doc in the Watch panel
                const cmdArg = encodeURIComponent(JSON.stringify([cacheKey]));
                const md = new vscode.MarkdownString(
                    `[📖](command:wolfbook.expandHoverDoc?${cmdArg})`
                );
                md.isTrusted = { enabledCommands: ['wolfbook.expandHoverDoc'] };
                return new vscode.Hover(md);
            }
        }
    };
    client = new node_1.LanguageClient('wolfram', 'Wolfram-LSP', serverOptions, clientOptions);
    
    // The primary filter is in clientOptions.middleware.handleDiagnostics above.
    // This secondary hook catches any diagnostics that slip through via other
    // VS Code language-client code paths (e.g. pull-diagnostics in newer clients).
    client.onDidChangeState((event) => {
        if (event.newState === 2) { // Running state
            if (!client.diagnostics?.onDidChangeDiagnostics) return;
            client.diagnostics.onDidChangeDiagnostics((event) => {
                event.uris.forEach((uri) => {
                    const diagnostics = client.diagnostics.get(uri);
                    if (!diagnostics || diagnostics.length === 0) return;
                    const doc = vscode_1.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
                    const filtered = diagnostics.filter((diag) => {
                        const msg = diag.message;
                        if (msg.toLowerCase().includes('unexpected expression at top-level')) return false;
                        if (msg.includes('Unexpected prefix')) return false;
                        if (msg.includes('Unexpected letterlike')) return false;
                        if (msg.includes('Suspicious use of') && msg.includes('session')) return false;
                        if (msg.includes('Suspicious uppercase') && msg.includes('pattern')) return false;
                        if (msg.includes('Operands') && msg.includes('different lines')) return false;
                        if (/expected.*operand/i.test(msg)) return false;
                        if (msg.includes('Non-ASCII character')) return false;
                        if (msg.includes('Unknown word')) return false;
                        // Suppress any diagnostic whose range contains ONLY non-ASCII characters
                        // (these are our \[Name] → Unicode replacements — fully valid WL).
                        if (doc) {
                            const text = doc.getText(diag.range);
                            if (text && /^[^\x00-\x7F]+$/.test(text)) return false;
                        }
                        // Legacy: suppress explicit "Unexpected/Unknown character" LSP messages
                        // on ranges that contain non-ASCII text.
                        if (msg.includes('letterlike') ||
                            msg.includes('Unexpected character') ||
                            msg.includes('unexpected character') ||
                            msg.includes('Unknown character')) {
                            if (doc) {
                                const text = doc.getText(diag.range);
                                if (text && /[^\x00-\x7F]/.test(text)) return false;
                            }
                        }
                        return true; // Keep all other diagnostics
                    });
                    if (filtered.length !== diagnostics.length) {
                        client.diagnostics.set(uri, filtered);
                    }
                });
            });
        }
    });
    
    // LSP owns a separate Wolfram process. Start it only once a requested
    // kernel launch succeeds, never just because a window/notebook opens.
    const lspLifecycle = require('./syntax/lsp-lifecycle').createLspLifecycle(client, {
        beforeStart: () => !_usesWolframLsp || require('./syntax/lsp-license').canStartLanguageServer(lspKernel, {
            reserve: config.get('lsp.reserveKernelSeats', 1),
            log: message => client.outputChannel.appendLine(message),
        }),
        warnSlow: config.get("timeout_warning_enabled", true),
        log: message => client.outputChannel.appendLine(message),
        onReady: () => {
            client.onNotification("textDocument/publishImplicitTokens", (params) => {
                let activeEditor = vscode_1.window.activeTextEditor;
                if (!activeEditor) {
                    return;
                }
                let opts = [];
                params.tokens.forEach((t) => {
                    if (!activeEditor) {
                        return;
                    }
                    const opt = {
                        range: new vscode_1.Range(new vscode_1.Position(t.line - 1, t.column - 1), new vscode_1.Position(t.line - 1, t.column - 1)),
                        renderOptions: {
                            before: {
                                contentText: implicitTokenCharToText(t.character),
                                color: 'gray'
                            }
                        }
                    };
                    opts.push(opt);
                });
                activeEditor.setDecorations(implicitTokensDecorationType, opts);
            });
        },
    });
    _activeLspLifecycle = lspLifecycle;
    context.subscriptions.push({dispose: () => lspLifecycle.dispose()});
    _startLanguageServer = () => _windowClosing ? Promise.resolve() : lspLifecycle.start();
    if ([...kernelManager._entries.values()].some(entry => !entry.remote && entry.controller.kernelStatusString === 'resolved')) {
        _startLanguageServer();
    }
    }

    // Register the .wslide custom editor provider
    const slideEditorProvider_1 = require('./slideEditorProvider');
    const slideProvider = new slideEditorProvider_1.SlideEditorProvider(context);
    slideProvider.setGetController(() => _resolveController());
    context.subscriptions.push(
        vscode.window.registerCustomEditorProvider(
            'wolfbook.slideEditor',
            slideProvider,
            {
                webviewOptions: { retainContextWhenHidden: true },
                supportsMultipleEditorsPerDocument: false,
            }
        )
    );

    // Dismiss the loading indicator now that activation is complete
    clearTimeout(_loadingTimeout);
    _dismissLoading();

    // Show "What's New" panel once after each version upgrade (not on first install).
    try { require('./whats-new-panel').maybeShowWhatsNew(context); } catch (_) {}
}
exports.activate = activate;

/**
 * Called by VS Code when the extension is deactivated (window reload, disable, uninstall).
 * Ensures the Wolfram kernel process is terminated cleanly so no orphan processes
 * are left running after a window reload.
 */
async function deactivate() {
    _windowClosing = true;
    try { require('./execution/running-lines').dispose(); } catch (_) {}
    const manager = _activeKernelManager, controller = _activeController;
    _activeKernelManager = null;
    _activeController = null;
    await require('./kernel/window-shutdown').shutdownWindow(manager, controller, _activeLspLifecycle || client);
    _activeLspLifecycle = null;
}
exports.deactivate = deactivate;

function implicitTokenCharToText(c) {
    switch (c) {
        case "x": return "\xd7";
        case "z": return " \xd7";
        // add a space before Null because it looks nicer
        case "N": return " Null";
        case "1": return "1";
        case "A": return "All";
        // add spaces before and after \u25a1 because it looks nicer
        case "e": return " \u25a1 ";
        case "f": return "\u25a1\xd7";
        case "y": return "\xd71";
        case "B": return "All\xd7";
        case "C": return "All\xd71";
        case "D": return "All1";
        default: return " ";
    }
}
function onDownloadWolframEngine() {
    const uri = vscode_1.Uri.parse(`https://www.wolfram.com/engine/`);
    vscode_1.commands.executeCommand('vscode.open', uri);
}
//# sourceMappingURL=extension.js.map
