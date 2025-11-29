import * as Diff from "diff";
import * as vscode from "vscode";

interface DiffLine {
  type: "add" | "del" | "ctx";
  lineNumber: number;
  content: string;
}

interface FileDecorations {
  adds: vscode.TextEditorDecorationType;
  dels: vscode.TextEditorDecorationType;
  ranges: { line: number; type: "add" | "del"; originalText?: string }[];
  summary?: vscode.TextEditorDecorationType;
  summaryOptions?: vscode.DecorationOptions[];
}

export class InlineDiffManager {
  private fileDecorations: Map<string, FileDecorations> = new Map();
  private codeLensProvider: DiffCodeLensProvider;
  private disposables: vscode.Disposable[] = [];

  constructor() {
    this.codeLensProvider = new DiffCodeLensProvider(this);
    this.disposables.push(
      vscode.languages.registerCodeLensProvider(
        { pattern: "**/*" },
        this.codeLensProvider
      )
    );

    this.statusBarAccept = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarAccept.command = "deepagents.acceptAllFiles";
    this.statusBarAccept.tooltip = "Accept all changes across all files";

    this.statusBarReject = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      99
    );
    this.statusBarReject.command = "deepagents.rejectAllFiles";
    this.statusBarReject.tooltip = "Reject all changes across all files";

    this.disposables.push(this.statusBarAccept, this.statusBarReject);

    this.disposables.push(
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of editors) {
          if (this.fileDecorations.has(editor.document.fileName)) {
            this.reapplyDecorations(editor.document.fileName);
          }
        }
      })
    );
  }

  private statusBarAccept: vscode.StatusBarItem;
  private statusBarReject: vscode.StatusBarItem;

  private updateStatusBar(): void {
    const fileCount = this.fileDecorations.size;
    if (fileCount > 0) {
      this.statusBarAccept.text = `$(check) Accept All (${fileCount})`;
      this.statusBarReject.text = `$(x) Reject All (${fileCount})`;
      this.statusBarAccept.show();
      this.statusBarReject.show();
    } else {
      this.statusBarAccept.hide();
      this.statusBarReject.hide();
    }
  }

  async acceptAllFiles(): Promise<void> {
    const files = Array.from(this.fileDecorations.keys());
    for (const file of files) {
      await this.acceptAllChanges(file);
    }
  }

  async rejectAllFiles(): Promise<void> {
    const files = Array.from(this.fileDecorations.keys());
    for (const file of files) {
      await this.rejectAllChanges(file);
    }
  }

  async showInteractiveDiff(
    editor: vscode.TextEditor,
    original: string,
    modified: string
  ): Promise<{ added: number; deleted: number } | null> {
    const fileName = editor.document.fileName;
    this.clearDecorations(fileName);

    const diffs = Diff.diffLines(original, modified);
    let newContent = "";
    const ranges: {
      line: number;
      type: "add" | "del";
      originalText?: string;
    }[] = [];

    const commentPrefix = this.getCommentPrefix(editor.document.languageId);

    for (const part of diffs) {
      const lines = part.value.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }

      if (part.added) {
        const currentLine = (newContent.match(/\n/g) || []).length;
        newContent += part.value;
        for (let i = 0; i < lines.length; i++) {
          ranges.push({ line: currentLine + i, type: "add" });
        }
      } else if (part.removed) {
        const currentLine = (newContent.match(/\n/g) || []).length;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          // Don't add prefix, just keep original content but we will decorate it
          // We need to ensure it doesn't break syntax if possible, but for diff view
          // we prioritize visibility. If we comment it out, we lose syntax highlighting.
          // User wants "red color" not "just text".
          // Compromise: We keep the text as is, but we might need to be careful about syntax errors.
          // However, since we are in a "diff mode", maybe it's okay.
          // Actually, if we don't comment it out, it's valid code (duplicate).
          // Let's try to comment it out BUT use decoration to style it.
          // If we comment it out, it becomes green. We can override color.
          newContent += `${commentPrefix} ${line}\n`;
          ranges.push({
            line: currentLine + i,
            type: "del",
            originalText: line,
          });
        }
      } else {
        newContent += part.value;
      }
    }

    // Apply edit
    const fullRange = new vscode.Range(
      0,
      0,
      editor.document.lineCount,
      editor.document.lineAt(editor.document.lineCount - 1).text.length
    );
    await editor.edit((editBuilder) => {
      editBuilder.replace(fullRange, newContent);
    });

    // Apply decorations
    const adds = vscode.window.createTextEditorDecorationType({
      backgroundColor: "rgba(40, 167, 69, 0.2)",
      isWholeLine: true,
      overviewRulerColor: "rgba(40, 167, 69, 0.8)",
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    });

    const dels = vscode.window.createTextEditorDecorationType({
      backgroundColor: "rgba(220, 53, 69, 0.2)",
      isWholeLine: true,
      opacity: "0.6",
      overviewRulerColor: "rgba(220, 53, 69, 0.8)",
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      textDecoration: "line-through",
      color: "#a0a0a0" // Dim the text color for deletions
    });

    const addRanges: vscode.Range[] = [];
    const delRanges: vscode.Range[] = [];

    for (const r of ranges) {
      const range = new vscode.Range(r.line, 0, r.line, 0);
      if (r.type === "add") {
        addRanges.push(range);
      } else {
        delRanges.push(range);
      }
    }

    editor.setDecorations(adds, addRanges);
    editor.setDecorations(dels, delRanges);

    // Add summary decoration at the top
    const summaryDeco = vscode.window.createTextEditorDecorationType({
      after: {
        margin: "0 0 0 2em",
        textDecoration: "none",
        fontWeight: "bold",
      },
      isWholeLine: true,
    });

    const summaryText = `  (+${addRanges.length} -${delRanges.length} changes)`;
    const summaryColor =
      addRanges.length > delRanges.length
        ? "rgba(40, 167, 69, 0.8)"
        : "rgba(220, 53, 69, 0.8)";

    const summaryRange = new vscode.Range(0, 0, 0, 0);
    const summaryOptions: vscode.DecorationOptions = {
      range: summaryRange,
      renderOptions: {
        after: {
          contentText: summaryText,
          color: summaryColor,
        },
      },
    };

    editor.setDecorations(summaryDeco, [summaryOptions]);

    this.fileDecorations.set(fileName, {
      adds,
      dels,
      ranges,
      summary: summaryDeco,
      summaryOptions: [summaryOptions],
    });
    this.codeLensProvider.refresh();

    const total = addRanges.length + delRanges.length;
    if (total > 0) {
      this.updateStatusBar();
      return { added: addRanges.length, deleted: delRanges.length };
    }

    return null;
  }

  getFileStats(fileName: string): { added: number; deleted: number } | null {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return null;
    }
    const added = deco.ranges.filter((r) => r.type === "add").length;
    const deleted = deco.ranges.filter((r) => r.type === "del").length;
    return { added, deleted };
  }

  private getCommentPrefix(languageId: string): string {
    switch (languageId) {
      case "python":
      case "ruby":
      case "shellscript":
      case "yaml":
      case "dockerfile":
        return "#";
      case "html":
      case "xml":
        return "<!--";
      case "css":
        return "/*";
      default:
        return "//";
    }
  }

  // Legacy method for compatibility
  async showInlineDiff(
    editor: vscode.TextEditor,
    diff: string,
    fileName: string
  ): Promise<void> {
    // Parse unified diff and apply it
    const original = editor.document.getText();

    // Apply the diff to get the modified content
    const modified = this.applyUnifiedDiff(original, diff);

    if (modified) {
      await this.showInteractiveDiff(editor, original, modified);
    }
  }

  private applyUnifiedDiff(original: string, unifiedDiff: string): string | null {
    try {
      // Simple unified diff parser - extracts additions
      const lines = original.split('\n');
      const diffLines = unifiedDiff.split('\n');

      let result: string[] = [];
      let inHunk = false;
      let originalLineNum = 0;

      for (const diffLine of diffLines) {
        if (diffLine.startsWith('@@')) {
          // Parse hunk header: @@ -1,4 +1,6 @@
          const match = diffLine.match(/@@ -(\d+),?\d* \+(\d+),?\d* @@/);
          if (match) {
            originalLineNum = parseInt(match[1]) - 1;
            // Copy lines up to this point
            while (result.length < originalLineNum) {
              result.push(lines[result.length] || '');
            }
          }
          inHunk = true;
        } else if (inHunk) {
          if (diffLine.startsWith('+') && !diffLine.startsWith('+++')) {
            // Addition
            result.push(diffLine.substring(1));
          } else if (diffLine.startsWith('-') && !diffLine.startsWith('---')) {
            // Deletion - skip this line from original
            originalLineNum++;
          } else if (diffLine.startsWith(' ')) {
            // Context line
            result.push(lines[originalLineNum] || diffLine.substring(1));
            originalLineNum++;
          }
        }
      }

      // Add remaining lines
      while (originalLineNum < lines.length) {
        result.push(lines[originalLineNum]);
        originalLineNum++;
      }

      return result.join('\n');
    } catch (error) {
      console.error('Error applying unified diff:', error);
      return null;
    }
  }

  hasDecorations(fileName: string): boolean {
    return this.fileDecorations.has(fileName);
  }

  getDecorationRanges(
    fileName: string
  ): { line: number; type: "add" | "del"; originalText?: string }[] {
    return this.fileDecorations.get(fileName)?.ranges || [];
  }

  async acceptChange(fileName: string, range: vscode.Range): Promise<void> {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    // Find the start of the hunk
    const startIdx = deco.ranges.findIndex((r) => r.line === range.start.line);
    if (startIdx === -1) {
      return;
    }

    const startRange = deco.ranges[startIdx];
    const type = startRange.type;
    const hunkRanges: typeof deco.ranges = [];

    // Collect contiguous ranges of the same type
    for (let i = startIdx; i < deco.ranges.length; i++) {
      const r = deco.ranges[i];
      const prev = hunkRanges.length > 0 ? hunkRanges[hunkRanges.length - 1] : null;
      if (r.type === type && (!prev || r.line === prev.line + 1)) {
        hunkRanges.push(r);
      } else {
        break;
      }
    }

    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document.fileName === fileName
    );
    if (!editor) {
      return;
    }

    // Process hunk (reverse order for deletions to keep indices valid)
    const sortedHunk = [...hunkRanges].sort((a, b) => b.line - a.line);

    await editor.edit((editBuilder) => {
      for (const r of sortedHunk) {
        if (r.type === "del") {
          editBuilder.delete(
            editor.document.lineAt(r.line).rangeIncludingLineBreak
          );
        }
      }
    });

    // Adjust ranges and decorations
    // We need to remove processed ranges from deco.ranges and shift subsequent ones
    // Since we processed a block, we can calculate the total shift
    const count = hunkRanges.length;
    const lastLine = hunkRanges[hunkRanges.length - 1].line;

    // Remove processed ranges
    deco.ranges = deco.ranges.filter(r => !hunkRanges.includes(r));

    // If we deleted lines, shift subsequent ranges up
    if (type === "del") {
      this.adjustRanges(fileName, lastLine, -count);
    } else {
      // For additions, we just kept the lines (removed decorations), no shift needed for subsequent lines
      // But we need to reapply decorations to clear the ones we just accepted
      this.reapplyDecorations(fileName);
    }

    if (deco.ranges.length === 0) {
      this.clearDecorations(fileName);
    }
  }

  async rejectChange(fileName: string, range: vscode.Range): Promise<void> {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    const startIdx = deco.ranges.findIndex((r) => r.line === range.start.line);
    if (startIdx === -1) {
      return;
    }

    const startRange = deco.ranges[startIdx];
    const type = startRange.type;
    const hunkRanges: typeof deco.ranges = [];

    for (let i = startIdx; i < deco.ranges.length; i++) {
      const r = deco.ranges[i];
      const prev = hunkRanges.length > 0 ? hunkRanges[hunkRanges.length - 1] : null;
      if (r.type === type && (!prev || r.line === prev.line + 1)) {
        hunkRanges.push(r);
      } else {
        break;
      }
    }

    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document.fileName === fileName
    );
    if (!editor) {
      return;
    }

    const sortedHunk = [...hunkRanges].sort((a, b) => b.line - a.line);

    await editor.edit((editBuilder) => {
      for (const r of sortedHunk) {
        if (r.type === "add") {
          editBuilder.delete(
            editor.document.lineAt(r.line).rangeIncludingLineBreak
          );
        } else if (r.type === "del" && r.originalText !== undefined) {
          editBuilder.replace(
            editor.document.lineAt(r.line).range,
            r.originalText
          );
        }
      }
    });

    const count = hunkRanges.length;
    const lastLine = hunkRanges[hunkRanges.length - 1].line;

    deco.ranges = deco.ranges.filter(r => !hunkRanges.includes(r));

    if (type === "add") {
      this.adjustRanges(fileName, lastLine, -count);
    } else {
      this.reapplyDecorations(fileName);
    }

    if (deco.ranges.length === 0) {
      this.clearDecorations(fileName);
    }
  }

  async acceptAllChanges(fileName: string): Promise<void> {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fileName));
      const edit = new vscode.WorkspaceEdit();

      // Process deletions first (bottom up to avoid index shift issues)
      const sortedRanges = [...deco.ranges].sort((a, b) => b.line - a.line);

      for (const r of sortedRanges) {
        if (r.type === "del") {
          edit.delete(doc.uri, doc.lineAt(r.line).rangeIncludingLineBreak);
        }
      }

      await vscode.workspace.applyEdit(edit);
      await doc.save();
      this.clearDecorations(fileName);
      vscode.window.showInformationMessage("All changes accepted");
    } catch (error) {
      console.error(`Failed to accept changes for ${fileName}:`, error);
    }
  }

  async rejectAllChanges(fileName: string): Promise<void> {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fileName));
      const edit = new vscode.WorkspaceEdit();
      const sortedRanges = [...deco.ranges].sort((a, b) => b.line - a.line);

      for (const r of sortedRanges) {
        if (r.type === "add") {
          edit.delete(doc.uri, doc.lineAt(r.line).rangeIncludingLineBreak);
        } else if (r.type === "del" && r.originalText !== undefined) {
          edit.replace(doc.uri, doc.lineAt(r.line).range, r.originalText);
        }
      }

      await vscode.workspace.applyEdit(edit);
      await doc.save();
      this.clearDecorations(fileName);
      vscode.window.showInformationMessage("All changes rejected");
    } catch (error) {
      console.error(`Failed to reject changes for ${fileName}:`, error);
    }
  }

  private adjustRanges(
    fileName: string,
    afterLine: number,
    delta: number
  ): void {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    // Remove the processed line
    deco.ranges = deco.ranges.filter((r) => r.line !== afterLine);

    // Shift others
    for (const r of deco.ranges) {
      if (r.line > afterLine) {
        r.line += delta;
      }
    }

    if (deco.ranges.length === 0) {
      this.clearDecorations(fileName);
    } else {
      this.reapplyDecorations(fileName);
    }
  }

  private removeDecoration(fileName: string, lineNumber: number): void {
    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    deco.ranges = deco.ranges.filter((r) => r.line !== lineNumber);

    if (deco.ranges.length === 0) {
      this.clearDecorations(fileName);
    } else {
      this.reapplyDecorations(fileName);
    }
  }

  private reapplyDecorations(fileName: string): void {
    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document.fileName === fileName
    );
    if (!editor) {
      return;
    }

    const deco = this.fileDecorations.get(fileName);
    if (!deco) {
      return;
    }

    const addRanges: vscode.Range[] = [];
    const delRanges: vscode.Range[] = [];

    for (const r of deco.ranges) {
      if (r.line >= editor.document.lineCount) {
        continue;
      }
      const range = new vscode.Range(r.line, 0, r.line, 0);
      if (r.type === "add") {
        addRanges.push(range);
      } else {
        delRanges.push(range);
      }
    }

    editor.setDecorations(deco.adds, addRanges);
    editor.setDecorations(deco.dels, delRanges);
    if (deco.summary && deco.summaryOptions) {
      editor.setDecorations(deco.summary, deco.summaryOptions);
    }
    this.codeLensProvider.refresh();
  }

  clearDecorations(fileName: string): void {
    const deco = this.fileDecorations.get(fileName);
    if (deco) {
      deco.adds.dispose();
      deco.dels.dispose();
      deco.summary?.dispose();
      this.fileDecorations.delete(fileName);
    }
    this.codeLensProvider.refresh();
    this.updateStatusBar();
  }

  dispose(): void {
    for (const deco of this.fileDecorations.values()) {
      deco.adds.dispose();
      deco.dels.dispose();
      deco.summary?.dispose();
    }
    this.fileDecorations.clear();
    this.disposables.forEach((d) => d.dispose());
  }
}

class DiffCodeLensProvider implements vscode.CodeLensProvider {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChange.event;

  constructor(private manager: InlineDiffManager) { }

  refresh(): void {
    this._onDidChange.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const fileName = document.fileName;
    if (!this.manager.hasDecorations(fileName)) {
      return [];
    }

    const ranges = this.manager.getDecorationRanges(fileName);
    if (ranges.length === 0) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const top = new vscode.Range(0, 0, 0, 0);

    // Global actions
    lenses.push(
      new vscode.CodeLens(top, {
        title: `✓ Accept All (${ranges.length})`,
        command: "deepagents.acceptAllChanges",
        arguments: [fileName],
      }),
      new vscode.CodeLens(top, {
        title: "✗ Reject All",
        command: "deepagents.rejectAllChanges",
        arguments: [fileName],
      })
    );

    // Group ranges into hunks
    const hunks: { start: number; end: number; type: "add" | "del" }[] = [];
    if (ranges.length > 0) {
      let currentHunk = {
        start: ranges[0].line,
        end: ranges[0].line,
        type: ranges[0].type,
      };

      for (let i = 1; i < ranges.length; i++) {
        const r = ranges[i];
        if (r.line === currentHunk.end + 1 && r.type === currentHunk.type) {
          currentHunk.end = r.line;
        } else {
          hunks.push(currentHunk);
          currentHunk = { start: r.line, end: r.line, type: r.type };
        }
      }
      hunks.push(currentHunk);
    }

    // Per-hunk actions
    for (const hunk of hunks) {
      const range = new vscode.Range(hunk.start, 0, hunk.start, 0);
      const label = hunk.type === "add" ? "Keep Block" : "Remove Block";
      const rejectLabel = hunk.type === "add" ? "Discard Block" : "Restore Block";

      lenses.push(
        new vscode.CodeLens(range, {
          title: `✓ ${label}`,
          command: "deepagents.acceptInlineChange",
          arguments: [fileName, range], // We pass the start range, logic needs to handle block?
          // Actually, acceptChange currently handles single line.
          // We need to update acceptChange/rejectChange to handle blocks or just iterate here?
          // The command expects a range. If we pass the start line, it finds the range.
          // But acceptChange only accepts ONE line.
          // We need to update the command to accept the whole block.
          // Let's create new commands for blocks or update existing ones.
          // For now, let's keep it simple: The user asked for "group like accept it".
          // If I click "Accept Block", it should accept the whole block.
        }),
        new vscode.CodeLens(range, {
          title: `✗ ${rejectLabel}`,
          command: "deepagents.rejectInlineChange",
          arguments: [fileName, range],
        })
      );
    }

    return lenses;
  }
}

export function registerDiffCommands(
  context: vscode.ExtensionContext,
  manager: InlineDiffManager
): void {
  const commands: Record<string, (...args: any[]) => void> = {
    "deepagents.acceptAllChanges": (fileName: string) =>
      manager.acceptAllChanges(fileName),
    "deepagents.rejectAllChanges": (fileName: string) =>
      manager.rejectAllChanges(fileName),
    "deepagents.acceptInlineChange": (fileName: string, range: vscode.Range) =>
      manager.acceptChange(fileName, range),
    "deepagents.rejectInlineChange": (fileName: string, range: vscode.Range) =>
      manager.rejectChange(fileName, range),
    "deepagents.clearDiffDecorations": () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        manager.clearDecorations(editor.document.fileName);
      }
    },
    "deepagents.acceptAllFiles": () => manager.acceptAllFiles(),
    "deepagents.rejectAllFiles": () => manager.rejectAllFiles(),
  };

  for (const [id, handler] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }
}
