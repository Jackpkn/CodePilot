import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { DeepAgentsSidebarProvider } from "./sidebarProvider";
import { InlineDiffManager, registerDiffCommands } from "./inlineDiff";

let diffManager: InlineDiffManager;
let sidebarProvider: DeepAgentsSidebarProvider;

export function activate(context: vscode.ExtensionContext) {
    console.log("DeepAgents extension activated");

    // Initialize diff manager
    diffManager = new InlineDiffManager();
    context.subscriptions.push({ dispose: () => diffManager.dispose() });

    // Register diff-related commands
    registerDiffCommands(context, diffManager);

    // Register sidebar webview provider (like Copilot/Cursor)
    sidebarProvider = new DeepAgentsSidebarProvider(context.extensionUri, diffManager);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            DeepAgentsSidebarProvider.viewType,
            sidebarProvider,
            { webviewOptions: { retainContextWhenHidden: true } }
        )
    );

    // Register commands
    const commands: Record<string, (...args: any[]) => any> = {
        // Focus the sidebar chat
        "deepagents.focus": () => vscode.commands.executeCommand("deepagents.chatView.focus"),

        // Mode switching
        "deepagents.askMode": () => sidebarProvider.setMode("ask"),
        "deepagents.editMode": () => sidebarProvider.setMode("edit"),
        "deepagents.agentMode": () => sidebarProvider.setMode("agent"),

        // Quick actions
        "deepagents.explainSelection": () => sendSelectionWithPrompt("Explain this code:"),
        "deepagents.fixSelection": () => sendSelectionWithPrompt("Fix any issues in this code:"),
        "deepagents.refactorSelection": () => sendSelectionWithPrompt("Refactor this code to be cleaner:"),
        "deepagents.addTests": () => sendSelectionWithPrompt("Write tests for this code:"),
        "deepagents.addDocs": () => sendSelectionWithPrompt("Add documentation comments to this code:"),

        // CLI commands
        "deepagents.run": () => runInTerminal("python -m deepagents_cli", "DeepAgents CLI"),
        "deepagents.startServer": () => runInTerminal("python -m deepagents_cli server --reload", "DeepAgents Server"),



        // Configuration
        "deepagents.setApiKey": setApiKey,
    };

    for (const [id, handler] of Object.entries(commands)) {
        context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    }

    // Automatically move the view to the auxiliary bar (opposite side) on first load
    const hasMovedKey = "deepagents.hasMovedToAuxiliary";
    const hasMoved = context.globalState.get<boolean>(hasMovedKey, false);

    if (!hasMoved) {
        setTimeout(async () => {
            try {
                // Focus the view first
                await vscode.commands.executeCommand("deepagents.chatView.focus");

                // Use the internal moveViews command which is available in the user's list
                await vscode.commands.executeCommand("vscode.moveViews", {
                    viewIds: ["deepagents.chatView"],
                    destinationId: "auxiliarybar"
                });

                context.globalState.update(hasMovedKey, true);
                console.log("Successfully moved view to auxiliary bar");
            } catch (err) {
                console.error("Failed to move view:", err);
            }
        }, 2000);
    }
}

function sendSelectionWithPrompt(prompt: string): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { return; }

    const selection = editor.document.getText(editor.selection);
    if (!selection) {
        vscode.window.showWarningMessage("Please select some code first");
        return;
    }

    // Focus sidebar and send the prompt with selection
    vscode.commands.executeCommand("deepagents.chatView.focus");
    sidebarProvider.sendMessage(`${prompt}\n\n\`\`\`${editor.document.languageId}\n${selection}\n\`\`\``);
}

function getWorkspace(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function getPythonPath(workspace: string): string {
    const venvPython = path.join(workspace, ".venv", "bin", "python");
    return fs.existsSync(venvPython) ? venvPython : "python";
}

function runInTerminal(command: string, name: string): void {
    const workspace = getWorkspace();
    if (!workspace) {
        vscode.window.showErrorMessage("Please open a workspace folder first");
        return;
    }

    const pythonPath = getPythonPath(workspace);
    const fullCommand = command.replace("python", pythonPath);

    const terminal = vscode.window.createTerminal({ name, cwd: workspace });
    terminal.show();
    terminal.sendText(fullCommand);
}

async function setApiKey(): Promise<void> {
    const workspace = getWorkspace();
    if (!workspace) {
        vscode.window.showErrorMessage("Please open a workspace folder first");
        return;
    }

    const apiKey = await vscode.window.showInputBox({
        prompt: "Enter your Google API Key",
        password: true,
        placeHolder: "Your Google API Key for DeepAgents",
        ignoreFocusOut: true,
    });

    if (!apiKey) { return; }

    const envPath = path.join(workspace, ".env");
    const envLine = `GOOGLE_API_KEY=${apiKey}`;

    try {
        let content = "";
        if (fs.existsSync(envPath)) {
            content = fs.readFileSync(envPath, "utf8");
            if (content.includes("GOOGLE_API_KEY=")) {
                content = content.replace(/GOOGLE_API_KEY=.*/g, envLine);
            } else {
                content = content.trimEnd() + "\n" + envLine + "\n";
            }
        } else {
            content = envLine + "\n";
        }

        fs.writeFileSync(envPath, content);
        vscode.window.showInformationMessage("API Key saved to .env");
    } catch (err) {
        vscode.window.showErrorMessage(
            `Failed to save API key: ${err instanceof Error ? err.message : String(err)}`
        );
    }
}

export function getInlineDiffManager(): InlineDiffManager {
    return diffManager;
}

export function deactivate(): void {
    diffManager?.dispose();
}