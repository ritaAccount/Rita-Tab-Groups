import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { getCurrentGitBranch } from '../workspace/gitBranchUtils';
import {
  buildScannedFiles,
  CONFIG_VERSION,
  defaultAliasFromPath,
  defaultCursorLabel,
  folderFieldForStorage,
  groupContainsPath,
  isVersionLessThan,
  normalizeBranchName,
  normalizeGroupFiles,
  fileEntryMatches,
} from './fileEntryUtils';
import { normalizeGroupColor, normalizeGroupIcon } from './groupAppearanceUtils';
import {
  collectAllFilePaths,
  collectAllFileEntries,
  collectDescendantIds,
  createEmptyGroup,
  findParentGroupId,
  getChildGroups,
  getGroupPathLabel,
  getRootGroups,
  isDescendantOf,
  needsHierarchyMigration,
  normalizeGroupHierarchy,
  removeGroupReferences,
  updateGroupLevels,
} from './groupHierarchyUtils';
import {
  buildExportPackage,
  mergeImportPackage,
  parseImportPackage,
  replaceImportPackage,
  TabGroupsPackage,
} from './importExportUtils';
import {
  CONFIG_BACKUP_RELATIVE_PATH,
  CONFIG_RELATIVE_PATH,
  GlobalConfig,
  Group,
  GroupFileEntry,
  InlineConfig,
  ManualConfig,
  RegexConfig,
  TabGroupsData,
} from './types';

const DEFAULT_MANUAL_CONFIG: ManualConfig = { type: 'manual' };

export class TabGroupsManager {
  private data: TabGroupsData = { version: CONFIG_VERSION, groups: [], configs: [] };
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(readonly folder: vscode.WorkspaceFolder) {}

  private getConfigUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.folder.uri, CONFIG_RELATIVE_PATH);
  }

  private getConfigBackupUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.folder.uri, CONFIG_BACKUP_RELATIVE_PATH);
  }

  /** 迁移写回前覆盖写入 `.bak`；失败则抛错，调用方不得覆盖原配置。 */
  private async writeConfigBackup(originalContent: Uint8Array): Promise<void> {
    const backupUri = this.getConfigBackupUri();
    const dirUri = vscode.Uri.joinPath(backupUri, '..');
    try {
      await vscode.workspace.fs.createDirectory(dirUri);
    } catch {
      // directory may already exist
    }
    await vscode.workspace.fs.writeFile(backupUri, originalContent);
  }

  async load(): Promise<void> {
    const uri = this.getConfigUri();

    try {
      const content = await vscode.workspace.fs.readFile(uri);
      const parsed = JSON.parse(Buffer.from(content).toString('utf8')) as Partial<TabGroupsData>;
      const { data, migrated } = this.normalizeLoadedData(parsed);
      if (migrated) {
        try {
          await this.writeConfigBackup(content);
        } catch (backupError) {
          const message =
            backupError instanceof Error ? backupError.message : String(backupError);
          // 内存可用规范化后的结构，但保留旧 version，便于重试升级；磁盘原文件不动
          const previousVersion =
            typeof parsed.version === 'string' && parsed.version.trim()
              ? parsed.version.trim()
              : '0.0.0';
          this.data = { ...data, version: previousVersion };
          vscode.window.showErrorMessage(
            `配置升级前备份失败，已取消写回（原文件未改）：${message}`,
          );
          return;
        }
        this.data = data;
        await this.save();
        vscode.window.setStatusBarMessage(
          '标签分组配置已升级（已备份为 .vscode/tab-groups.json.bak）',
          5000,
        );
      } else {
        this.data = data;
      }
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
        this.data = { version: CONFIG_VERSION, groups: [], configs: [] };
        await this.save();
        return;
      }
      this.data = { version: CONFIG_VERSION, groups: [], configs: [] };
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`读取标签分组配置失败：${message}`);
    }
  }

  private normalizeLoadedData(parsed: Partial<TabGroupsData>): { data: TabGroupsData; migrated: boolean } {
    const rawGroups = Array.isArray(parsed.groups) ? parsed.groups : [];
    const hierarchyMigration = needsHierarchyMigration(rawGroups);
    const versionMigration = isVersionLessThan(parsed.version, CONFIG_VERSION);

    const groups = rawGroups.map((raw) => {
      const normalized = normalizeGroupHierarchy(raw);
      normalized.files = normalizeGroupFiles(raw.files);
      return normalized;
    });

    return {
      data: {
        version: CONFIG_VERSION,
        groups,
        configs: Array.isArray(parsed.configs) ? parsed.configs : [],
      },
      migrated: hierarchyMigration || versionMigration,
    };
  }

  async save(): Promise<void> {
    const uri = this.getConfigUri();
    const dirUri = vscode.Uri.joinPath(uri, '..');
    try {
      await vscode.workspace.fs.createDirectory(dirUri);
    } catch {
      // directory may already exist
    }

    this.data.version = CONFIG_VERSION;
    const content = JSON.stringify(this.data, null, 2);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
    this.onDidChangeEmitter.fire();
  }

  getGroups(): Group[] {
    return this.data.groups;
  }

  /**
   * 配置中是否引用了某相对路径。
   * sourceFolderName：文件实际所在根的 name；缺省视为本 manager 的根。
   */
  containsFilePath(relativePath: string, sourceFolderName?: string): boolean {
    const folderName = sourceFolderName ?? this.folder.name;
    return this.data.groups.some((group) =>
      group.files.some((file) =>
        fileEntryMatches(file, relativePath, this.folder.name, folderName),
      ),
    );
  }

  getRootGroups(): Group[] {
    return getRootGroups(this.data.groups);
  }

  getChildGroups(parentId: string): Group[] {
    const parent = this.getGroup(parentId);
    if (!parent) {
      return [];
    }
    return getChildGroups(this.data.groups, parent);
  }

  getParentGroupId(groupId: string): string | undefined {
    return findParentGroupId(this.data.groups, groupId);
  }

  getGroupPathLabel(groupId: string): string {
    return getGroupPathLabel(this.data.groups, groupId);
  }

  getConfigs(): GlobalConfig[] {
    return this.data.configs;
  }

  getGroup(id: string): Group | undefined {
    return this.data.groups.find((g) => g.id === id);
  }

  getConfig(id: string): GlobalConfig | undefined {
    return this.data.configs.find((c) => c.id === id);
  }

  getEffectiveConfig(group: Group): InlineConfig {
    if (group.config) {
      return group.config;
    }
    if (group.configId) {
      const globalConfig = this.getConfig(group.configId);
      if (globalConfig) {
        if (globalConfig.type === 'regex') {
          return { type: 'regex', regex: globalConfig.regex };
        }
        return { type: 'manual' };
      }
    }
    return DEFAULT_MANUAL_CONFIG;
  }

  async createGroup(name: string): Promise<Group> {
    const group = createEmptyGroup(name, 0);
    this.data.groups.push(group);
    await this.save();
    return group;
  }

  async createSubGroup(parentId: string, name: string): Promise<Group | undefined> {
    const parent = this.getGroup(parentId);
    if (!parent) {
      return undefined;
    }

    const group = createEmptyGroup(name, parent.level + 1);
    this.data.groups.push(group);
    parent.children.push(group.id);
    await this.save();
    return group;
  }

  async deleteGroup(id: string): Promise<string[]> {
    const idsToDelete = collectDescendantIds(this.data.groups, id);
    const configIds: string[] = [];

    for (const groupId of idsToDelete) {
      const group = this.getGroup(groupId);
      if (group?.configId) {
        configIds.push(group.configId);
      }
    }

    const deleteSet = new Set(idsToDelete);
    removeGroupReferences(this.data.groups, deleteSet);
    this.data.groups = this.data.groups.filter((group) => !deleteSet.has(group.id));
    await this.save();
    return configIds;
  }

  getDescendantIds(groupId: string): string[] {
    return collectDescendantIds(this.data.groups, groupId);
  }

  isConfigReferenced(configId: string): boolean {
    return this.data.groups.some((g) => g.configId === configId);
  }

  async renameGroup(id: string, newName: string): Promise<void> {
    const group = this.getGroup(id);
    if (!group) {
      return;
    }
    group.name = newName;
    await this.save();
  }

  async setGroupColor(id: string, color: string | undefined): Promise<boolean> {
    const group = this.getGroup(id);
    if (!group) {
      return false;
    }
    if (color === undefined) {
      delete group.color;
    } else {
      const normalized = normalizeGroupColor(color);
      if (!normalized) {
        return false;
      }
      group.color = normalized;
    }
    await this.save();
    return true;
  }

  async setGroupIcon(id: string, icon: string | undefined): Promise<boolean> {
    const group = this.getGroup(id);
    if (!group) {
      return false;
    }
    if (icon === undefined) {
      delete group.icon;
    } else {
      const normalized = normalizeGroupIcon(icon);
      if (!normalized) {
        return false;
      }
      group.icon = normalized;
    }
    await this.save();
    return true;
  }

  async addFileToGroup(
    groupId: string,
    filePath: string,
    sourceFolderName?: string,
  ): Promise<boolean> {
    const result = await this.addFilesToGroup(groupId, [
      { path: filePath, folder: sourceFolderName },
    ]);
    return result.added > 0;
  }

  /** 批量加入分组；跳过已存在路径；只写盘一次 */
  async addFilesToGroup(
    groupId: string,
    files: Array<string | { path: string; folder?: string }>,
  ): Promise<{ added: number; skipped: number }> {
    const group = this.getGroup(groupId);
    if (!group || files.length === 0) {
      return { added: 0, skipped: files.length };
    }

    const branch = await getCurrentGitBranch(this.folder);
    let added = 0;
    let skipped = 0;

    for (const item of files) {
      const filePath = typeof item === 'string' ? item : item.path;
      const sourceFolderName = typeof item === 'string' ? undefined : item.folder;
      if (
        !filePath ||
        groupContainsPath(group, filePath, this.folder.name, sourceFolderName)
      ) {
        skipped += 1;
        continue;
      }
      const entry: GroupFileEntry = {
        path: filePath,
        alias: defaultAliasFromPath(filePath),
      };
      const folderField = folderFieldForStorage(sourceFolderName, this.folder.name);
      if (folderField) {
        entry.folder = folderField;
      }
      if (branch) {
        entry.branch = branch;
      }
      group.files.push(entry);
      added += 1;
    }

    if (added > 0) {
      await this.save();
    }
    return { added, skipped };
  }

  async removeFileFromGroup(
    groupId: string,
    filePath: string,
    sourceFolderName?: string,
  ): Promise<void> {
    const group = this.getGroup(groupId);
    if (!group) {
      return;
    }
    group.files = group.files.filter(
      (file) => !fileEntryMatches(file, filePath, this.folder.name, sourceFolderName),
    );
    await this.save();
  }

  async moveFilesToGroup(
    moves: Array<{ sourceGroupId: string; filePath: string; folder?: string }>,
    targetGroupId: string,
  ): Promise<number> {
    const target = this.getGroup(targetGroupId);
    if (!target || moves.length === 0) {
      return 0;
    }

    let moved = 0;
    for (const { sourceGroupId, filePath, folder } of moves) {
      if (sourceGroupId === targetGroupId) {
        continue;
      }

      const source = this.getGroup(sourceGroupId);
      if (!source) {
        continue;
      }

      const entry = source.files.find((file) =>
        fileEntryMatches(file, filePath, this.folder.name, folder),
      );
      if (!entry) {
        continue;
      }

      source.files = source.files.filter(
        (file) => !fileEntryMatches(file, filePath, this.folder.name, folder),
      );
      if (!groupContainsPath(target, filePath, this.folder.name, entry.folder)) {
        target.files.push({ ...entry });
      }
      moved++;
    }

    if (moved > 0) {
      await this.save();
    }
    return moved;
  }

  async moveGroupToParent(groupId: string, newParentId: string): Promise<boolean> {
    if (groupId === newParentId) {
      return false;
    }

    const group = this.getGroup(groupId);
    const newParent = this.getGroup(newParentId);
    if (!group || !newParent) {
      return false;
    }

    if (isDescendantOf(this.data.groups, groupId, newParentId)) {
      return false;
    }

    const oldParentId = findParentGroupId(this.data.groups, groupId);
    if (oldParentId === newParentId) {
      return false;
    }

    if (oldParentId) {
      const oldParent = this.getGroup(oldParentId);
      if (oldParent) {
        oldParent.children = oldParent.children.filter((id) => id !== groupId);
      }
    }

    if (!newParent.children.includes(groupId)) {
      newParent.children.push(groupId);
    }

    updateGroupLevels(this.data.groups, groupId, newParent.level + 1);
    await this.save();
    return true;
  }

  async removeFileFromAllGroups(
    filePath: string,
    sourceFolderName?: string,
  ): Promise<number> {
    let count = 0;
    for (const group of this.data.groups) {
      if (groupContainsPath(group, filePath, this.folder.name, sourceFolderName)) {
        group.files = group.files.filter(
          (file) => !fileEntryMatches(file, filePath, this.folder.name, sourceFolderName),
        );
        count++;
      }
    }
    if (count > 0) {
      await this.save();
    }
    return count;
  }

  async renameFileAlias(
    groupId: string,
    filePath: string,
    alias: string,
    applyToAllGroups: boolean,
    sourceFolderName?: string,
  ): Promise<void> {
    const trimmedAlias = alias.trim();
    if (!trimmedAlias) {
      throw new Error('EMPTY_ALIAS');
    }

    if (applyToAllGroups) {
      for (const group of this.data.groups) {
        for (const file of group.files) {
          if (fileEntryMatches(file, filePath, this.folder.name, sourceFolderName)) {
            file.alias = trimmedAlias;
          }
        }
      }
    } else {
      const group = this.getGroup(groupId);
      const file = group?.files.find((entry) =>
        fileEntryMatches(entry, filePath, this.folder.name, sourceFolderName),
      );
      if (!file) {
        return;
      }
      file.alias = trimmedAlias;
    }

    await this.save();
  }

  /** 更新条目的来源分支元数据（可清空；不改磁盘 / Git） */
  async updateFileBranch(
    groupId: string,
    filePath: string,
    branch: string | undefined,
    sourceFolderName?: string,
  ): Promise<void> {
    const group = this.getGroup(groupId);
    const file = group?.files.find((entry) =>
      fileEntryMatches(entry, filePath, this.folder.name, sourceFolderName),
    );
    if (!file) {
      return;
    }

    const normalized = normalizeBranchName(branch);
    if (normalized) {
      file.branch = normalized;
    } else {
      delete file.branch;
    }

    await this.save();
  }

  countGroupsContainingFile(filePath: string, sourceFolderName?: string): number {
    return this.data.groups.filter((group) =>
      groupContainsPath(group, filePath, this.folder.name, sourceFolderName),
    ).length;
  }

  getFileEntry(
    groupId: string,
    filePath: string,
    sourceFolderName?: string,
  ): GroupFileEntry | undefined {
    return this.getGroup(groupId)?.files.find((file) =>
      fileEntryMatches(file, filePath, this.folder.name, sourceFolderName),
    );
  }

  /**
   * 将完整条目迁入本 manager 的分组（跨根拖放用）。
   * sourceFolderName：文件实际所在根名；与本根相同时省略 folder 字段。
   */
  async adoptFileEntry(
    groupId: string,
    entry: GroupFileEntry,
    sourceFolderName: string,
  ): Promise<boolean> {
    const group = this.getGroup(groupId);
    if (!group) {
      return false;
    }
    if (groupContainsPath(group, entry.path, this.folder.name, sourceFolderName)) {
      return false;
    }
    const next: GroupFileEntry = {
      path: entry.path,
      alias: entry.alias,
    };
    const folderField = folderFieldForStorage(sourceFolderName, this.folder.name);
    if (folderField) {
      next.folder = folderField;
    }
    if (entry.branch) {
      next.branch = entry.branch;
    }
    if (entry.markers) {
      next.markers = entry.markers;
    }
    group.files.push(next);
    await this.save();
    return true;
  }

  getGroupFilePathsRecursive(groupId: string): string[] {
    return collectAllFilePaths(this.data.groups, groupId);
  }

  getGroupFileEntriesRecursive(groupId: string): GroupFileEntry[] {
    return collectAllFileEntries(this.data.groups, groupId);
  }

  async addMarker(
    groupId: string,
    filePath: string,
    marker: {
      type: import('./types').FileMarkerType;
      line: number;
      column: number;
      label?: string;
      symbolName?: string;
      symbolKind?: number;
      query?: string;
      branch?: string;
    },
    sourceFolderName?: string,
  ): Promise<boolean> {
    const entry = this.getFileEntry(groupId, filePath, sourceFolderName);
    if (!entry) {
      return false;
    }

    if (!entry.markers) {
      entry.markers = [];
    }

    let group = entry.markers.find((g) => g.type === marker.type);
    if (!group) {
      group = { type: marker.type, content: [] };
      entry.markers.push(group);
    }

    const label =
      marker.label?.trim() ||
      (marker.type === 'function' && marker.symbolName?.trim()
        ? marker.symbolName.trim()
        : marker.type === 'text' && marker.query?.trim()
          ? marker.query.trim().length > 24
            ? `${marker.query.trim().slice(0, 24)}…`
            : marker.query.trim()
          : defaultCursorLabel(marker.line));

    const next: import('./types').FileMarkerItem = {
      line: marker.line,
      column: marker.column,
      label,
    };
    if (marker.symbolName?.trim()) {
      next.symbolName = marker.symbolName.trim();
    }
    if (marker.symbolKind !== undefined) {
      next.symbolKind = marker.symbolKind;
    }
    if (marker.type === 'text') {
      next.query = marker.query?.trim() || label;
    }

    const branch = normalizeBranchName(marker.branch) ?? (await getCurrentGitBranch(this.folder));
    if (branch) {
      next.branch = branch;
    }

    group.content.push(next);
    await this.save();
    return true;
  }

  async removeMarker(
    groupId: string,
    filePath: string,
    markerType: import('./types').FileMarkerType,
    contentIndex: number,
    sourceFolderName?: string,
  ): Promise<boolean> {
    const entry = this.getFileEntry(groupId, filePath, sourceFolderName);
    if (!entry?.markers) {
      return false;
    }

    const group = entry.markers.find((g) => g.type === markerType);
    if (!group || contentIndex < 0 || contentIndex >= group.content.length) {
      return false;
    }

    group.content.splice(contentIndex, 1);
    if (group.content.length === 0) {
      entry.markers = entry.markers.filter((g) => g.type !== markerType);
    }
    if (entry.markers.length === 0) {
      delete entry.markers;
    }

    await this.save();
    return true;
  }

  async renameMarker(
    groupId: string,
    filePath: string,
    markerType: import('./types').FileMarkerType,
    contentIndex: number,
    label: string,
    sourceFolderName?: string,
  ): Promise<boolean> {
    const entry = this.getFileEntry(groupId, filePath, sourceFolderName);
    const group = entry?.markers?.find((g) => g.type === markerType);
    if (!group || contentIndex < 0 || contentIndex >= group.content.length) {
      return false;
    }

    const trimmed = label.trim();
    if (!trimmed) {
      return false;
    }

    group.content[contentIndex].label = trimmed;
    await this.save();
    return true;
  }

  /** @deprecated */
  async addCursor(
    groupId: string,
    filePath: string,
    cursor: { line: number; column: number; label?: string },
  ): Promise<boolean> {
    return this.addMarker(groupId, filePath, { type: 'cursor', ...cursor });
  }

  /** @deprecated */
  async removeCursor(groupId: string, filePath: string, cursorIndex: number): Promise<boolean> {
    return this.removeMarker(groupId, filePath, 'cursor', cursorIndex);
  }

  /** @deprecated */
  async renameCursor(
    groupId: string,
    filePath: string,
    cursorIndex: number,
    label: string,
  ): Promise<boolean> {
    return this.renameMarker(groupId, filePath, 'cursor', cursorIndex, label);
  }

  getGroupsContainingFile(filePath: string, sourceFolderName?: string): Group[] {
    return this.data.groups.filter((group) =>
      groupContainsPath(group, filePath, this.folder.name, sourceFolderName),
    );
  }

  getConfigVersion(): string | undefined {
    return this.data.version;
  }

  needsConfigUpgrade(): boolean {
    return isVersionLessThan(this.data.version, CONFIG_VERSION);
  }

  /** 重新加载并按当前 schema 迁移；若配置版本落后则升级写回。 */
  async upgradeConfigIfNeeded(): Promise<{ upgraded: boolean; from?: string; to: string }> {
    const from = this.data.version;
    if (!this.needsConfigUpgrade()) {
      return { upgraded: false, from, to: CONFIG_VERSION };
    }

    await this.load();
    if (this.data.version !== CONFIG_VERSION) {
      this.data.version = CONFIG_VERSION;
      await this.save();
    }
    return { upgraded: true, from, to: CONFIG_VERSION };
  }

  async setGroupConfig(groupId: string, config: InlineConfig): Promise<void> {
    const group = this.getGroup(groupId);
    if (!group) {
      return;
    }
    group.config = config;
    delete group.configId;
    await this.save();
  }

  async setGroupConfigId(groupId: string, configId: string): Promise<void> {
    const group = this.getGroup(groupId);
    if (!group) {
      return;
    }
    group.configId = configId;
    delete group.config;
    await this.save();
  }

  async clearGroupConfig(groupId: string): Promise<void> {
    const group = this.getGroup(groupId);
    if (!group) {
      return;
    }
    delete group.config;
    delete group.configId;
    await this.save();
  }

  async createGlobalConfig(config: Omit<GlobalConfig, 'id'> & { id?: string }): Promise<GlobalConfig> {
    const globalConfig: GlobalConfig = {
      ...config,
      id: config.id ?? randomUUID(),
    } as GlobalConfig;
    this.data.configs.push(globalConfig);
    await this.save();
    return globalConfig;
  }

  async deleteGlobalConfig(id: string): Promise<void> {
    this.data.configs = this.data.configs.filter((c) => c.id !== id);
    await this.save();
  }

  async updateGroupFiles(groupId: string, matchedPaths: string[]): Promise<void> {
    const group = this.getGroup(groupId);
    if (!group) {
      return;
    }
    const branch = await getCurrentGitBranch(this.folder);
    group.files = buildScannedFiles(group.files, matchedPaths, branch);
    await this.save();
  }

  getConfigFileUri(): vscode.Uri {
    return this.getConfigUri();
  }

  getGroupLabelSuffix(group: Group): string {
    if (group.config) {
      return group.config.type === 'regex' ? '（正则）' : '（手动）';
    }
    if (group.configId) {
      const config = this.getConfig(group.configId);
      return config ? `（引用：${config.id}）` : '（引用：未知配置）';
    }
    return '（手动）';
  }

  isRegexGroup(group: Group): boolean {
    const config = this.getEffectiveConfig(group);
    return config.type === 'regex';
  }

  getRegexPattern(group: Group): string | undefined {
    const config = this.getEffectiveConfig(group);
    if (config.type === 'regex') {
      return (config as RegexConfig).regex;
    }
    return undefined;
  }

  validateRegex(pattern: string): RegExp | undefined {
    try {
      return new RegExp(pattern);
    } catch {
      return undefined;
    }
  }

  /** 导出全部或指定分组子树（含被引用的全局 configs） */
  buildExportPackage(selectedGroupIds?: string[]): TabGroupsPackage {
    return buildExportPackage(this.data.groups, this.data.configs, selectedGroupIds);
  }

  parseImportPackage(raw: unknown): TabGroupsPackage {
    return parseImportPackage(raw);
  }

  async importPackage(
    incoming: TabGroupsPackage,
    mode: 'merge' | 'replace',
  ): Promise<{ groupsAdded: number; configsAdded: number }> {
    if (mode === 'replace') {
      this.data = replaceImportPackage(incoming);
      await this.save();
      return {
        groupsAdded: this.data.groups.length,
        configsAdded: this.data.configs.length,
      };
    }

    const result = mergeImportPackage(this.data, incoming);
    this.data = result.data;
    await this.save();
    return {
      groupsAdded: result.groupsAdded,
      configsAdded: result.configsAdded,
    };
  }
}
