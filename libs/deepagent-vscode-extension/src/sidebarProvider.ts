import * as vscode from "vscode";
import { DeepAgentsClient } from "./client/deepAgentsClient";
import { InlineDiffManager } from "./inlineDiff";

type AgentMode = "ask" | "edit" | "agent";

interface StreamState {
  content: string;
  isStreaming: boolean;
}

export class DeepAgentsSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "deepagents.chatView";

  private view?: vscode.WebviewView;
  private client?: DeepAgentsClient;
  private mode: AgentMode = "ask";
  private isProcessing = false;
  private awaitingApproval = false;
  private stream: StreamState = { content: "", isStreaming: false };

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly diffManager: InlineDiffManager
  ) { }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = this.getHtml(webviewView.webview);
    this.setupMessageHandlers();
    this.setupEditorTracking();
    this.initializeClient();
  }

  public setMode(mode: AgentMode): void {
    this.mode = mode;
    this.postMessage({ type: "mode_changed", mode });
  }

  public sendMessage(text: string): void {
    this.postMessage({ type: "set_input", text });
    setTimeout(() => this.handleUserMessage(text), 100);
  }

  private async initializeClient(): Promise<void> {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      this.postMessage({ type: "system", text: "Open a folder to start." });
      return;
    }

    try {
      this.client = new DeepAgentsClient(workspace.uri.fsPath);
      const isAutonomous = this.mode === "agent";
      await this.client.initialize(
        "default",
        isAutonomous,
        isAutonomous,
        false
      );
      this.postMessage({ type: "system", text: "Ready" });
    } catch (err) {
      this.postMessage({
        type: "error",
        text: `Connection failed: ${err instanceof Error ? err.message : "Unknown"
          }`,
      });
    }
  }

  private setupMessageHandlers(): void {
    this.view?.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case "send":
          await this.handleUserMessage(msg.text);
          break;
        case "approve":
          await this.handleApproval("approve");
          break;
        case "reject":
          await this.handleApproval("reject");
          break;
        case "cancel":
          await this.cancelSession();
          break;
        case "openFile":
          await this.openFile(msg.path);
          break;
        case "viewDiff":
          await this.handleViewDiff(msg);
          break;
        case "setMode":
          this.setMode(msg.mode);
          break;
        case "newChat":
          this.resetChat();
          break;
        case "acceptAll":
          await this.handleGlobalAction("acceptAll");
          break;
        case "rejectAll":
          await this.handleGlobalAction("rejectAll");
          break;
        case "acceptFile":
          await this.handleFileAction(msg.fileName, "accept");
          break;
        case "rejectFile":
          await this.handleFileAction(msg.fileName, "reject");
          break;
        case "moveView":
          await vscode.commands.executeCommand("workbench.action.moveViewToAuxiliaryBar");
          break;
      }
    });
  }

  private async handleUserMessage(message: string): Promise<void> {
    if (this.isProcessing) {
      return;
    }

    if (!this.client) {
      this.postMessage({
        type: "error",
        text: "❌ Client not initialized. Please wait a moment...",
      });
      // Try to initialize again if missing
      await this.initializeClient();
      if (!this.client) {
        return;
      }
    }

    this.isProcessing = true;
    this.stream = { content: "", isStreaming: true };
    this.postMessage({ type: "user", text: message });

    try {
      // Ensure client is ready (has session ID)
      if (!this.client.getSessionId()) {
        this.postMessage({ type: "thinking", text: "Initializing session..." });
        await this.client.initialize(undefined, undefined, this.mode === "agent");
      }

      await this.client.chatStream(message, (event) => {
        this.handleStreamEvent(event);
      });
    } catch (e) {
      this.postMessage({
        type: "error",
        text: `❌ Error: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      this.isProcessing = false;
      this.stream.isStreaming = false;
      this.postMessage({ type: "done" });
    }
  }

  private streamingFiles: Map<
    string,
    { editor: vscode.TextEditor; content: string }
  > = new Map();

  private handleStreamEvent(event: any): void {
    const handlers: Record<string, () => void> = {
      thinking: () =>
        this.postMessage({ type: "thinking", text: event.message }),
      model_thinking: () =>
        this.postMessage({ type: "reasoning", text: event.thinking }),

      tool_call_start: () =>
        this.postMessage({
          type: "tool",
          status: "running",
          tool: event.tool_name,
          args: event.args,
        }),
      tool_call: () =>
        this.postMessage({
          type: "tool",
          status: "running",
          tool: event.tool_name || event.tool,
          args: event.args,
        }),
      tool_result: () =>
        this.postMessage({
          type: "tool",
          status: "complete",
          tool: event.tool_name,
          output: event.output,
        }),
      tool_call_complete: () =>
        this.postMessage({
          type: "tool",
          status: "complete",
          tool: event.tool_name,
          output: event.output,
        }),

      file_operation: () => {
        // Skip - we already show this via tool_call_start
        // this.postMessage({
        //     type: "file", operation: event.operation, path: event.file
        // });
      },
      file_operation_start: () => {
        // Skip - redundant with tool_call_start
      },
      diff_display: async () => {
        // Show file change notification
        this.postMessage({
          type: "system",
          text: `📝 Modified ${event.fileName}`
        });
        // Show inline diff in the file
        await this.showInlineDiff(event.fileName, event.diff);
      },

      start_response: () => this.postMessage({ type: "stream_start" }),
      token: () => this.appendToken(event.content || event.word),
      response_token: () => this.appendToken(event.content || event.word),

      approval_required: () => {
        this.awaitingApproval = true;
        this.postMessage({
          type: "approval",
          approvalType: event.approval_type,
          tool: event.tool_name,
          args: event.args,
          description: event.description || event.message,
        });
      },

      complete: () => this.finalizeStream(event.response || event.content),
      chat_complete: () => this.finalizeStream(event.response || event.content),
      error: () => this.postMessage({ type: "error", text: event.message }),

      run_in_terminal: () => this.runTerminalCommand(event.command, event.cwd),

      stream_file_start: () =>
        this.startStreamingFile(event.file_path, event.workspace_path),
      stream_file_char: () =>
        this.appendFileChar(event.file_path, event.char, event.content),
      stream_file_complete: () =>
        this.completeStreamingFile(event.file_path, event.content),
    };

    handlers[event.type]?.();
  }

  private appendToken(content: string): void {
    if (!content) {
      return;
    }
    this.stream.content = content;
    this.postMessage({ type: "stream_token", content: this.stream.content });
  }

  private finalizeStream(finalContent?: string): void {
    const content = finalContent || this.stream.content;
    if (content.trim()) {
      this.postMessage({ type: "stream_end", content });
    }
    this.stream = { content: "", isStreaming: false };
  }

  private async showDiff(fileName: string, diff: string): Promise<void> {
    this.postMessage({ type: "diff", fileName, diff });

    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace || !diff?.trim()) {
      return;
    }

    try {
      const filePath = vscode.Uri.joinPath(workspace.uri, fileName);
      const doc = await vscode.workspace.openTextDocument(filePath);
      const editor = await vscode.window.showTextDocument(
        doc,
        vscode.ViewColumn.One
      );
      await this.diffManager.showInlineDiff(editor, diff, fileName);
    } catch {
      this.openFile(fileName);
    }
  }

  private activePendingFiles: Map<string, { added: number; deleted: number }> =
    new Map();

  private async handleViewDiff(msg: any): Promise<void> {
    const { tool, args } = msg;
    const filePath = args.file_path || args.target_file; // handle both naming conventions

    if (!filePath) {
      vscode.window.showErrorMessage("No file path provided for diff view");
      return;
    }

    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      return;
    }

    const fileUri = vscode.Uri.joinPath(workspace.uri, filePath);
    let originalContent = "";
    try {
      const fileData = await vscode.workspace.fs.readFile(fileUri);
      originalContent = new TextDecoder().decode(fileData);
    } catch {
      // File doesn't exist, original content is empty
    }

    let newContent = originalContent;
    if (tool === "write_file") {
      newContent = args.content || args.code_content || "";
    } else if (tool === "edit_file") {
      const oldString = args.old_string || "";
      const newString = args.new_string || "";
      const replaceAll =
        args.replace_all === true || args.replace_all === "true";

      if (replaceAll) {
        newContent = originalContent.split(oldString).join(newString);
      } else {
        newContent = originalContent.replace(oldString, newString);
      }

      // Normalize for comparison
      const normalize = (s: string) => s.replace(/\s+/g, " ").trim();

      // If no change detected, check if it was already applied
      if (
        newContent === originalContent &&
        oldString &&
        newString &&
        normalize(originalContent).includes(normalize(newString))
      ) {
        let reconstructed = "";
        if (replaceAll) {
          reconstructed = originalContent.split(newString).join(oldString);
        } else {
          reconstructed = originalContent.replace(newString, oldString);
        }

        if (reconstructed !== originalContent) {
          // Treat reconstructed as original, and current disk content as new
          originalContent = reconstructed;
          newContent = newContent; // stays same (current disk content)
        }
      }
    }

    try {
      const doc = await vscode.workspace.openTextDocument(fileUri);
      const editor = await vscode.window.showTextDocument(
        doc,
        vscode.ViewColumn.One
      );

      const stats = await this.diffManager.showInteractiveDiff(
        editor,
        originalContent,
        newContent
      );

      if (stats) {
        this.activePendingFiles.set(filePath, stats);
        this.updatePendingChangesUI();
      } else {
        vscode.window.showInformationMessage(
          "No changes to review (file might have been already updated)"
        );
      }
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to show diff: ${err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private updatePendingChangesUI(): void {
    const files = Array.from(this.activePendingFiles.entries()).map(
      ([file, stats]) => ({
        fileName: file,
        ...stats,
      })
    );
    this.postMessage({
      type: "pending_changes",
      files,
    });
  }

  private async handleGlobalAction(
    action: "acceptAll" | "rejectAll"
  ): Promise<void> {
    const files = Array.from(this.activePendingFiles.keys());
    for (const file of files) {
      // We need to find the editor or open it?
      // InlineDiffManager needs fileName.
      // But acceptAllChanges takes fileName.
      // However, it relies on "visibleTextEditors" to apply edits.
      // This is a limitation. We might need to open them.

      const workspace = vscode.workspace.workspaceFolders?.[0];
      if (!workspace) {
        continue;
      }
      const uri = vscode.Uri.joinPath(workspace.uri, file);

      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, {
          preserveFocus: true,
          preview: false,
        });

        if (action === "acceptAll") {
          await this.diffManager.acceptAllChanges(uri.fsPath);
        } else {
          await this.diffManager.rejectAllChanges(uri.fsPath);
        }

        this.activePendingFiles.delete(file);
      } catch (e) {
        console.error(`Failed to apply global action to ${file}`, e);
      }
    }
    this.updatePendingChangesUI();
  }

  private async handleFileAction(
    fileName: string,
    action: "accept" | "reject"
  ): Promise<void> {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      return;
    }

    const uri = vscode.Uri.joinPath(workspace.uri, fileName);
    try {
      if (action === "accept") {
        await this.diffManager.acceptAllChanges(uri.fsPath);
      } else {
        await this.diffManager.rejectAllChanges(uri.fsPath);
      }
      this.activePendingFiles.delete(fileName);
      this.updatePendingChangesUI();
    } catch (e) {
      console.error(`Failed to ${action} changes for ${fileName}`, e);
    }
  }

  private async handleApproval(decision: "approve" | "reject"): Promise<void> {
    if (!this.client || !this.awaitingApproval) {
      return;
    }

    try {
      const result = await this.client.approve(decision);
      this.postMessage({
        type: "approval_result",
        approved: decision === "approve",
        output: result.tool_output,
        response: result.response,
      });
    } catch (err) {
      this.postMessage({ type: "error", text: "Approval failed" });
    } finally {
      this.awaitingApproval = false;
    }
  }

  private async cancelSession(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      await this.client.cancelSession();
      this.isProcessing = false;
      this.awaitingApproval = false;
      this.postMessage({ type: "cancelled" });
    } catch { }
  }

  private resetChat(): void {
    this.stream = { content: "", isStreaming: false };
    this.isProcessing = false;
    this.awaitingApproval = false;
    this.postMessage({ type: "reset" });
    this.initializeClient();
  }

  private async openFile(filePath: string): Promise<void> {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      return;
    }

    const uri = filePath.startsWith("/")
      ? vscode.Uri.file(filePath)
      : vscode.Uri.joinPath(workspace.uri, filePath);

    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    } catch {
      vscode.window.showWarningMessage(`Could not open ${filePath}`);
    }
  }

  private async runTerminalCommand(
    command: string,
    cwd?: string
  ): Promise<void> {
    const terminal = vscode.window.createTerminal({
      name: "DeepAgents",
      cwd: cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    });
    terminal.show();
    terminal.sendText(command);
    this.postMessage({ type: "terminal", command });
  }

  private async startStreamingFile(
    filePath: string,
    workspacePath?: string
  ): Promise<void> {
    try {
      const workspace = vscode.workspace.workspaceFolders?.[0];
      if (!workspace) {
        return;
      }

      const fileUri = vscode.Uri.joinPath(workspace.uri, filePath);

      try {
        await vscode.workspace.fs.stat(fileUri);
      } catch {
        await vscode.workspace.fs.writeFile(fileUri, new Uint8Array());
      }

      const doc = await vscode.workspace.openTextDocument(fileUri);
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        preview: false,
        preserveFocus: false,
      });

      await editor.edit((editBuilder) => {
        const fullRange = new vscode.Range(
          doc.positionAt(0),
          doc.positionAt(doc.getText().length)
        );
        editBuilder.delete(fullRange);
      });

      this.streamingFiles.set(filePath, { editor, content: "" });

      this.postMessage({
        type: "system",
        text: `✍️ Writing ${filePath} character-by-character...`,
      });
    } catch (error) {
      console.error("Error starting file stream:", error);
    }
  }

  private async appendFileChar(
    filePath: string,
    char: string,
    fullContent: string
  ): Promise<void> {
    try {
      const streamData = this.streamingFiles.get(filePath);
      if (!streamData) {
        return;
      }

      const { editor } = streamData;
      const doc = editor.document;

      await editor.edit(
        (editBuilder) => {
          const endPosition = doc.positionAt(doc.getText().length);
          editBuilder.insert(endPosition, char);
        },
        {
          undoStopBefore: false,
          undoStopAfter: false,
        }
      );

      streamData.content = fullContent;

      const lastLine = doc.lineAt(doc.lineCount - 1);
      editor.revealRange(
        new vscode.Range(lastLine.range.start, lastLine.range.end),
        vscode.TextEditorRevealType.Default
      );
    } catch (error) {
      console.error("Error appending file char:", error);
    }
  }

  private async completeStreamingFile(
    filePath: string,
    finalContent: string
  ): Promise<void> {
    try {
      const streamData = this.streamingFiles.get(filePath);
      if (!streamData) {
        return;
      }

      const { editor } = streamData;
      await editor.document.save();
      this.streamingFiles.delete(filePath);

      this.postMessage({
        type: "system",
        text: `✅ Completed writing ${filePath}`,
      });
    } catch (error) {
      console.error("Error completing file stream:", error);
    }
  }

  private async showInlineDiff(fileName: string, diff: string): Promise<void> {
    try {
      const workspace = vscode.workspace.workspaceFolders?.[0];
      if (!workspace || !diff?.trim()) {
        return;
      }

      const filePath = vscode.Uri.joinPath(workspace.uri, fileName);
      const doc = await vscode.workspace.openTextDocument(filePath);
      const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);

      // Show inline diff with green/red decorations
      await this.diffManager.showInlineDiff(editor, diff, fileName);
    } catch (error) {
      // Ignore cancellation errors - they're expected when notifications are dismissed
      if (error instanceof Error && error.message !== 'Canceled') {
        console.error("Error showing inline diff:", error);
      }
    }
  }

  private setupEditorTracking(): void {
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!e.textEditor || e.selections.length === 0) {
        return;
      }

      const doc = e.textEditor.document;
      const sel = e.selections[0];

      const context = {
        file: vscode.workspace.asRelativePath(doc.fileName),
        language: doc.languageId,
        line: sel.active.line + 1,
        selection: doc.getText(sel) || null,
      };

      this.client?.updateCursorContext?.(context);

      if (context.selection) {
        this.postMessage({
          type: "context",
          text: `Selected ${context.selection.split("\n").length} lines in ${context.file
            }`,
        });
      }
    });
  }

  private postMessage(msg: any): void {
    this.view?.webview.postMessage(msg);
  }

  private getNonce(): string {
    let text = "";
    const possible =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for (let i = 0; i < 32; i++) {
      text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
  }

  private getHtml(webview: vscode.Webview): string {
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "style.css")
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "main.js")
    );
    const nonce = this.getNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline' https://cdnjs.cloudflare.com; script-src 'nonce-${nonce}' https://cdnjs.cloudflare.com; font-src 'none';">
    <title>DeepAgents</title>
    
    <link href="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/themes/prism-tomorrow.min.css" rel="stylesheet" />
    <link href="${styleUri}" rel="stylesheet" />
</head>
<body>
    <div class="floating-controls">
        <button class="control-btn" id="newChatBtn" title="New Chat">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
            <span class="btn-text">New Chat</span>
            <span class="agent-badge">Agent Mode</span>
        </button>
    </div>

    <div id="planSection" class="plan-section" style="display: none;">
        <div class="plan-header" onclick="togglePlan()">
            <span>EXECUTION PLAN</span>
            <svg id="planArrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </div>
        <div id="planContent" class="plan-content"></div>
    </div>

    <div class="messages-container" id="messagesContainer">
        <div id="emptyState">
            <div class="icon-wrapper">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 2v2"/><path d="M9 2v2"/></svg>
            </div>
            <h2>DeepAgents</h2>
            <p>Your AI coding assistant. Ask questions, get help with code, or let the agent work for you.</p>
            <div class="suggestion-chips">
                <div class="chip" onclick="sendSuggestion('Explain the selected code')">💡 Explain code</div>
                <div class="chip" onclick="sendSuggestion('Refactor this to be more efficient')">🔧 Refactor</div>
                <div class="chip" onclick="sendSuggestion('Add TypeScript types')">🛡️ Add types</div>
            </div>
        </div>
    </div>

    <div class="input-wrapper">
       
        <div class="input-container">
            <textarea id="messageInput" placeholder="Ask DeepAgents anything..." rows="1"></textarea>
            <button class="send-btn" id="sendBtn" title="Send Message">
                <svg id="sendIcon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                <svg id="stopIcon" style="display: none;" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
        </div>
    </div>

    <script src="https://cdnjs.cloudflare.com/ajax/libs/markdown-it/13.0.1/markdown-it.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/prism.min.js"></script>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/plugins/autoloader/prism-autoloader.min.js"></script>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
