import * as vscode from 'vscode';
import { countMarkers, flattenMarkers, markerTypeLabel } from '../data/fileEntryUtils';
import { TabGroupsManager } from '../data/tabGroupsManager';
import { GroupFileEntry } from '../data/types';
import {
  fileExists,
  formatEntryDisplayPath,
  resolveEntryFolder,
  toAbsoluteUri,
} from '../workspace/workspaceUtils';

interface FileDetailsPayload {
  alias: string;
  relativePath: string;
  absolutePath: string;
  folderName?: string;
  branch?: string;
  exists: boolean;
  markerSummary: string;
  pathEditHint: string;
}

/** 详情页编辑所需的分组上下文（与树 / 搜索共用同一入口） */
export interface FileDetailsSession {
  manager: TabGroupsManager;
  groupId: string;
  filePath: string;
  sourceFolderName?: string;
  onRefreshTree: () => void;
}

let panel: vscode.WebviewPanel | undefined;
let currentPayload: FileDetailsPayload | undefined;
let currentSession: FileDetailsSession | undefined;

/** 打开文件详情页：可复制；显示名 / 来源分支可编辑并写回配置 */
export function showFileDetailsPanel(
  homeFolder: vscode.WorkspaceFolder,
  entry: GroupFileEntry,
  exists: boolean,
  session: FileDetailsSession,
): void {
  currentSession = session;
  currentPayload = buildPayload(homeFolder, entry, exists);
  const title = `文件信息：${entry.alias}`;

  if (panel) {
    panel.title = title;
    panel.reveal(vscode.ViewColumn.Beside);
    postInit(panel, currentPayload);
    return;
  }

  panel = vscode.window.createWebviewPanel(
    'tabGroupsFileDetails',
    title,
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    },
  );

  panel.webview.html = getHtml(panel.webview);
  panel.webview.onDidReceiveMessage(async (message) => {
    if (message?.type === 'ready') {
      if (panel && currentPayload) {
        postInit(panel, currentPayload);
      }
      return;
    }
    if (message?.type === 'copy' && typeof message.text === 'string') {
      await vscode.env.clipboard.writeText(message.text);
      vscode.window.setStatusBarMessage(`已复制：${message.text}`, 2500);
      return;
    }
    if (message?.type === 'saveAlias' && typeof message.value === 'string') {
      await handleSaveAlias(message.value);
      return;
    }
    if (message?.type === 'saveBranch' && typeof message.value === 'string') {
      await handleSaveBranch(message.value);
    }
  });

  panel.onDidDispose(() => {
    panel = undefined;
    currentPayload = undefined;
    currentSession = undefined;
  });

  postInit(panel, currentPayload);
}

async function handleSaveAlias(rawAlias: string): Promise<void> {
  const session = currentSession;
  if (!session || !panel) {
    return;
  }

  const trimmed = rawAlias.trim();
  if (!trimmed) {
    await vscode.window.showErrorMessage('显示名称不能为空');
    return;
  }

  let applyToAllGroups = false;
  if (session.manager.countGroupsContainingFile(session.filePath, session.sourceFolderName) > 1) {
    const choice = await vscode.window.showInformationMessage(
      '是否要修改所有组别里的别名？',
      '是',
      '否',
    );
    if (!choice) {
      return;
    }
    applyToAllGroups = choice === '是';
  }

  try {
    await session.manager.renameFileAlias(
      session.groupId,
      session.filePath,
      trimmed,
      applyToAllGroups,
      session.sourceFolderName,
    );
  } catch (error) {
    const message = error instanceof Error && error.message === 'EMPTY_ALIAS'
      ? '显示名称不能为空'
      : '保存显示名失败';
    await vscode.window.showErrorMessage(message);
    return;
  }

  session.onRefreshTree();
  await reloadPanelAfterSave();
  vscode.window.setStatusBarMessage(
    `已将 ${session.filePath} 的显示名称改为「${trimmed}」`,
    3000,
  );
}

async function handleSaveBranch(rawBranch: string): Promise<void> {
  const session = currentSession;
  if (!session || !panel) {
    return;
  }

  try {
    await session.manager.updateFileBranch(
      session.groupId,
      session.filePath,
      rawBranch,
      session.sourceFolderName,
    );
  } catch {
    await vscode.window.showErrorMessage('保存来源分支失败');
    return;
  }

  session.onRefreshTree();
  await reloadPanelAfterSave();
  const normalized = rawBranch.trim();
  vscode.window.setStatusBarMessage(
    normalized
      ? `已将来源分支更新为「${normalized}」`
      : '已清空来源分支记录',
    3000,
  );
}

async function reloadPanelAfterSave(): Promise<void> {
  const session = currentSession;
  if (!session || !panel) {
    return;
  }

  const entry = session.manager.getFileEntry(
    session.groupId,
    session.filePath,
    session.sourceFolderName,
  );
  if (!entry) {
    await vscode.window.showErrorMessage('条目已不存在，详情页无法刷新');
    return;
  }

  const sourceFolder =
    resolveEntryFolder(session.manager.folder, entry) ?? session.manager.folder;
  const exists = await fileExists(entry.path, sourceFolder);
  currentPayload = buildPayload(session.manager.folder, entry, exists);
  panel.title = `文件信息：${entry.alias}`;
  postInit(panel, currentPayload);
}

function buildPayload(
  homeFolder: vscode.WorkspaceFolder,
  entry: GroupFileEntry,
  exists: boolean,
): FileDetailsPayload {
  const sourceFolder = resolveEntryFolder(homeFolder, entry) ?? homeFolder;
  const absolutePath = toAbsoluteUri(entry.path, sourceFolder).fsPath;
  const relativePath = formatEntryDisplayPath(entry, homeFolder.name);
  const flat = flattenMarkers(entry.markers);
  const markerSummary =
    flat.length === 0
      ? '无'
      : flat
          .map(
            (marker) =>
              `[${markerTypeLabel(marker.type)}] ${marker.item.label} · L${marker.item.line + 1}:${marker.item.column + 1}`,
          )
          .join('\n');

  return {
    alias: entry.alias,
    relativePath,
    absolutePath,
    folderName: entry.folder,
    branch: entry.branch,
    exists,
    markerSummary:
      flat.length > 0 ? `${countMarkers(entry.markers)} 处\n${markerSummary}` : markerSummary,
    pathEditHint:
      '相对路径与工作区文件夹为配置字段。改路径请先从分组移除再重新加入，或手动编辑 .vscode/tab-groups.json（不会重命名磁盘文件）。',
  };
}

function postInit(webviewPanel: vscode.WebviewPanel, payload: FileDetailsPayload): void {
  webviewPanel.webview.postMessage({ type: 'init', payload });
}

function getHtml(webview: vscode.Webview): string {
  const cspSource = webview.cspSource;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src ${cspSource} 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>文件信息</title>
  <style>
    body {
      margin: 0;
      padding: 16px 20px 24px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 600;
    }
    .hint {
      margin: 0 0 16px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      line-height: 1.5;
    }
    .row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 10px 0;
      border-bottom: 1px solid var(--vscode-widget-border, rgba(127,127,127,0.25));
    }
    .label {
      flex: 0 0 96px;
      color: var(--vscode-descriptionForeground);
      padding-top: 4px;
    }
    .value-wrap {
      flex: 1 1 auto;
      min-width: 0;
    }
    .value {
      white-space: pre-wrap;
      word-break: break-all;
      line-height: 1.45;
      padding-top: 2px;
    }
    .value.muted {
      color: var(--vscode-disabledForeground, var(--vscode-descriptionForeground));
    }
    .field-note {
      margin-top: 6px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      line-height: 1.4;
    }
    input.edit-input {
      box-sizing: border-box;
      width: 100%;
      padding: 4px 8px;
      border: 1px solid var(--vscode-input-border, rgba(127,127,127,0.4));
      border-radius: 2px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
    }
    input.edit-input:focus {
      outline: 1px solid var(--vscode-focusBorder, #007fd4);
      outline-offset: -1px;
    }
    .actions {
      display: flex;
      flex: 0 0 auto;
      gap: 6px;
    }
    button.action {
      height: 26px;
      padding: 0 10px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 2px;
      background: var(--vscode-button-secondaryBackground, var(--vscode-button-background));
      color: var(--vscode-button-secondaryForeground, var(--vscode-button-foreground));
      cursor: pointer;
      font: inherit;
      white-space: nowrap;
    }
    button.action.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button.action.primary:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.action:hover {
      background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-hoverBackground));
    }
    button.action:disabled {
      opacity: 0.5;
      cursor: default;
    }
  </style>
</head>
<body>
  <h1>文件信息</h1>
  <p class="hint">可复制各字段。显示名与来源分支可在此修改并保存；绝对路径为派生值只读；标记请在侧边栏右键编辑。</p>
  <div id="rows"></div>
  <script>
    const vscode = acquireVsCodeApi();
    const rowsEl = document.getElementById('rows');

    function escapeHtml(text) {
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function renderReadonlyRow(label, value, copyText, note) {
      const muted = !value;
      const display = value || '（无）';
      const disabled = !copyText ? ' disabled' : '';
      const noteHtml = note
        ? '<div class="field-note">' + escapeHtml(note) + '</div>'
        : '';
      return '<div class="row">'
        + '<div class="label">' + escapeHtml(label) + '</div>'
        + '<div class="value-wrap"><div class="value' + (muted ? ' muted' : '') + '">'
        + escapeHtml(display) + '</div>' + noteHtml + '</div>'
        + '<div class="actions"><button type="button" class="action copy" data-copy="'
        + escapeHtml(copyText || '') + '"' + disabled + '>复制</button></div>'
        + '</div>';
    }

    function renderEditableRow(label, field, value, placeholder) {
      const copyText = value || '';
      const disabled = !copyText ? ' disabled' : '';
      return '<div class="row" data-edit-field="' + escapeHtml(field) + '">'
        + '<div class="label">' + escapeHtml(label) + '</div>'
        + '<div class="value-wrap"><input class="edit-input" data-field="'
        + escapeHtml(field) + '" value="' + escapeHtml(value || '') + '" placeholder="'
        + escapeHtml(placeholder || '') + '" /></div>'
        + '<div class="actions">'
        + '<button type="button" class="action primary save" data-field="'
        + escapeHtml(field) + '">保存</button>'
        + '<button type="button" class="action copy" data-copy="'
        + escapeHtml(copyText) + '"' + disabled + '>复制</button>'
        + '</div></div>';
    }

    function render(payload) {
      const branch = payload.branch || '';
      const folder = payload.folderName || '';
      rowsEl.innerHTML = [
        renderEditableRow('显示名', 'alias', payload.alias, '侧边栏显示名'),
        renderReadonlyRow('相对路径', payload.relativePath, payload.relativePath, payload.pathEditHint),
        renderReadonlyRow('绝对路径', payload.absolutePath, payload.absolutePath, '由工作区根与相对路径派生，不可编辑。'),
        renderReadonlyRow('工作区文件夹', folder, folder, payload.pathEditHint),
        renderEditableRow('来源分支', 'branch', branch, '可清空；仅记录元数据'),
        renderReadonlyRow('是否存在', payload.exists ? '是' : '否（磁盘上找不到）', ''),
        renderReadonlyRow(
          '标记',
          payload.markerSummary,
          payload.markerSummary === '无' ? '' : payload.markerSummary,
          '完整标记编辑请使用侧边栏文件右键。',
        ),
      ].join('');
    }

    rowsEl.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement)) {
        return;
      }
      if (target.classList.contains('copy')) {
        const text = target.getAttribute('data-copy') || '';
        if (!text) {
          return;
        }
        vscode.postMessage({ type: 'copy', text });
        return;
      }
      if (target.classList.contains('save')) {
        const field = target.getAttribute('data-field') || '';
        const row = target.closest('[data-edit-field]');
        const input = row ? row.querySelector('input.edit-input') : null;
        if (!(input instanceof HTMLInputElement)) {
          return;
        }
        if (field === 'alias') {
          vscode.postMessage({ type: 'saveAlias', value: input.value });
        } else if (field === 'branch') {
          vscode.postMessage({ type: 'saveBranch', value: input.value });
        }
      }
    });

    rowsEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') {
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !target.classList.contains('edit-input')) {
        return;
      }
      event.preventDefault();
      const field = target.getAttribute('data-field') || '';
      if (field === 'alias') {
        vscode.postMessage({ type: 'saveAlias', value: target.value });
      } else if (field === 'branch') {
        vscode.postMessage({ type: 'saveBranch', value: target.value });
      }
    });

    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message && message.type === 'init' && message.payload) {
        render(message.payload);
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
