import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';

interface CreateSessionRequest {
    workspace_path: string;
    agent_id?: string;
    auto_approve?: boolean;
    autonomous_mode?: boolean;
}

interface ChatRequest {
    session_id: string;
    message: string;
}

interface FileChange {
    file: string;
    type: 'added' | 'modified';
    diff?: string;
}

interface ChatResponse {
    response: string;
    needs_approval: boolean;
    session_id: string;
    file_changes?: FileChange[];
}

interface SessionInfo {
    session_id: string;
    agent_id: string;
    workspace_path: string;
    auto_approve: boolean;
    status: string;
}

export class DeepAgentsClient {
    private baseUrl: string = 'http://localhost:8000';
    private sessionId?: string;
    private serverTerminal?: vscode.Terminal;

    constructor(private workspacePath: string) { }

    public getWorkspacePath(): string {
        return this.workspacePath;
    }

    public getSessionId(): string | undefined {
        return this.sessionId;
    }

    private cursorContext: any = null;

    public updateCursorContext(context: any): void {
        this.cursorContext = context;
        console.log('DeepAgents: Updated cursor context:', context.relativePath, `line ${context.cursorPosition.line}`);
    }

    public getCursorContext(): any {
        return this.cursorContext;
    }

    public async executeCommand(command: string): Promise<{ output: string, success: boolean }> {
        if (!this.sessionId) {
            throw new Error('Client not initialized');
        }

        try {
            const response = await this.fetch('/execute_command', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    session_id: this.sessionId,
                    command: command
                })
            });

            const result = await response.json();
            return {
                output: result.output || result.error || 'No output',
                success: !result.error
            };

        } catch (error) {
            return {
                output: `Failed to execute command: ${error instanceof Error ? error.message : 'Unknown error'}`,
                success: false
            };
        }
    }

    public async initialize(agentId?: string, autoApprove: boolean = false, autonomousMode: boolean = false, multiAgentMode: boolean = false): Promise<void> {
        try {
            console.log('DeepAgents: Initializing client...');

            // Ensure server is running
            await this.ensureServerRunning();

            console.log('DeepAgents: Creating session...');

            // Always use autonomous mode with the /sessions endpoint
            const response = await this.fetch('/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    workspace_path: this.workspacePath,
                    agent_id: agentId || 'default',
                    auto_approve: autoApprove,
                    mode: 'autonomous'  // Always use autonomous mode
                } as CreateSessionRequest)
            });

            const data = await response.json();
            this.sessionId = data.session_id;
            console.log('DeepAgents: Session created:', this.sessionId, 'Mode:', data.mode || 'standard');
        } catch (error) {
            console.error('Failed to initialize DeepAgents client:', error);
            throw error;
        }
    }

    public async chat(message: string): Promise<ChatResponse> {
        if (!this.sessionId) {
            throw new Error('Client not initialized');
        }

        try {
            console.log('DeepAgents: Sending chat message:', message);

            const response = await this.fetch(`/sessions/${this.sessionId}/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    session_id: this.sessionId,
                    message
                } as ChatRequest)
            });

            const result = await response.json();
            console.log('DeepAgents: Received response:', result);
            return result as ChatResponse;
        } catch (error) {
            console.error('Chat request failed:', error);
            throw error;
        }
    }

    private isProcessing = false;

    public async chatStream(message: string, onUpdate: (data: any) => void): Promise<void> {
        if (!this.sessionId) {
            throw new Error('Client not initialized');
        }

        // Prevent multiple simultaneous requests
        if (this.isProcessing) {
            onUpdate({ type: 'error', message: 'Another request is already in progress. Please wait.' });
            return;
        }

        this.isProcessing = true;

        try {
            console.log('DeepAgents: Starting enhanced streaming chat:', message);

            // Clear any previous streaming state
            onUpdate({ type: 'clear_streaming' });

            // Try WebSocket first, fallback to HTTP
            if (await this.tryWebSocketStreaming(message, onUpdate)) {
                return;
            }

            // Fallback to HTTP streaming
            await this.httpStreamingFallback(message, onUpdate);

        } catch (error) {
            console.error('Streaming chat failed:', error);
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            onUpdate({ type: 'error', message: `Request failed: ${errorMessage}` });
        } finally {
            this.isProcessing = false;
        }
    }

    private wsConnection: any = null; // Store WebSocket connection for approvals

    private async tryWebSocketStreaming(message: string, onUpdate: (data: any) => void): Promise<boolean> {
        try {
            const WebSocket = require('ws');
            const wsUrl = `ws://localhost:8000/ws/${this.sessionId}`;

            return new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                this.wsConnection = ws; // Store for approval handling
                let hasCompleted = false;
                let awaitingApproval = false;

                ws.on('open', () => {
                    console.log('DeepAgents: WebSocket connected');
                    ws.send(JSON.stringify({
                        type: 'chat',
                        message: message
                    }));
                });

                ws.on('message', (data: any) => {
                    try {
                        const messageStr = data.toString();
                        // console.log('WS Message:', messageStr.substring(0, 100)); // Debug log
                        const event = JSON.parse(messageStr);
                        this.handleStreamingEvent(event, onUpdate);

                        // Handle approval_required - don't close connection
                        if (event.type === 'approval_required') {
                            awaitingApproval = true;
                            // Connection stays open for approval
                            return;
                        }

                        if (event.type === 'approval_result') {
                            awaitingApproval = false;
                            if (hasCompleted) {
                                ws.close();
                                resolve(true);
                            }
                            return;
                        }

                        if (event.type === 'chat_complete' || event.type === 'complete' || event.type === 'error') {
                            hasCompleted = true;
                            if (!awaitingApproval) {
                                // Wait a bit for any final events (file_change, diff_display)
                                setTimeout(() => {
                                    ws.close();
                                    resolve(true);
                                }, 500);
                            }
                        }
                    } catch (error) {
                        console.error('Error parsing WebSocket message:', error);
                        console.error('Raw data:', data.toString());
                    }
                });

                ws.on('error', (error: Error) => {
                    console.error('WebSocket error:', error);
                    if (!hasCompleted && !awaitingApproval) {
                        // Don't reject immediately, let close handle it or try to reconnect?
                        // For now, reject to trigger fallback
                        reject(error);
                    }
                });

                ws.on('close', () => {
                    if (!hasCompleted && !awaitingApproval) {
                        resolve(false); // Fallback to HTTP
                    }
                });

                setTimeout(() => {
                    if (!hasCompleted && !awaitingApproval) {
                        ws.close();
                        resolve(false);
                    }
                }, 300000); // 5 minute timeout
            });

        } catch (error) {
            console.log('WebSocket not available, using HTTP fallback');
            return false;
        }
    }

    public async approveViaWebSocket(decision: 'approve' | 'reject'): Promise<void> {
        if (this.wsConnection && this.wsConnection.readyState === 1) { // WebSocket.OPEN
            this.wsConnection.send(JSON.stringify({
                type: 'approve',
                decision: decision
            }));
        } else {
            // Fallback to HTTP
            await this.approve(decision);
        }
    }

    private handleStreamingEvent(event: any, onUpdate: (data: any) => void) {
        const { type, data } = event;
        console.log(`[CLIENT] Received event: ${type}`, data);

        switch (type) {
            case 'agent_start':
                console.log('[CLIENT] → agent_start event');
                onUpdate({ type: 'agent_start', message: data.message });
                break;
            case 'start_response':
                console.log('[CLIENT] → start_response event');
                onUpdate({ type: 'start_response', message: data.message });
                break;

            case 'thinking':
                console.log('[CLIENT] → thinking event');
                onUpdate({ type: 'thinking', message: data.message, phase: data.phase });
                break;

            case 'model_thinking':
                console.log('[CLIENT] → model_thinking event');
                onUpdate({ type: 'model_thinking', thinking: data.thinking, message: data.message });
                break;

            case 'tool_call_start':
                console.log('[CLIENT] → tool_call_start event');
                onUpdate({ type: 'tool_call', tool_name: data.tool_name, args: data.args });
                break;

            case 'tool_call_complete':
                console.log('[CLIENT] → tool_call_complete event');
                onUpdate({ type: 'tool_result', tool_name: data.tool_name, duration_ms: data.duration_ms });
                break;

            case 'file_operation_start':
                console.log('[CLIENT] → file_operation_start event');
                onUpdate({ type: 'file_operation', operation: data.operation, file: data.file });
                break;

            case 'diff_chunk':
                console.log('[CLIENT] → diff_chunk event');
                onUpdate({ type: 'diff_chunk', file: data.file, content: data.content, change_type: data.change_type });
                break;

            case 'diff_complete':
                console.log('[CLIENT] → diff_complete event');
                onUpdate({ type: 'diff_complete', file: data.file, additions: data.additions, deletions: data.deletions });
                break;

            case 'token':
            case 'response_token':
                console.log('[CLIENT] → token event');
                // Accumulate tokens to build the full response
                onUpdate({ type: 'token', content: data.word || data.content });
                break;

            case 'complete':
            case 'chat_complete':
                console.log('[CLIENT] → complete/chat_complete event');
                onUpdate({ type: 'chat_complete', response: data.response, summary: data.summary });
                break;

            case 'approval_required':
                console.log('[CLIENT] → approval_required event');
                onUpdate({
                    type: 'approval_required',
                    approval_type: 'tool_usage',
                    approval_details: {
                        tool_name: data.tool_name,
                        args: data.args
                    },
                    response: data.description || data.message || 'Approval required'
                });
                break;

            case 'command_output':
                console.log('[CLIENT] → command_output event');
                onUpdate({
                    type: 'tool_result',
                    tool_name: 'shell',
                    output: data.output,
                    status: data.status || 'complete'
                });
                break;

            case 'run_in_terminal':
                console.log('[CLIENT] → run_in_terminal event');
                onUpdate({
                    type: 'run_in_terminal',
                    command: data.command,
                    cwd: data.cwd
                });
                break;

            case 'stream_file_start':
                console.log('[CLIENT] → stream_file_start event');
                onUpdate({
                    type: 'stream_file_start',
                    file_path: data.file_path,
                    workspace_path: data.workspace_path
                });
                break;

            case 'stream_file_char':
                console.log('[CLIENT] → stream_file_char event');
                onUpdate({
                    type: 'stream_file_char',
                    file_path: data.file_path,
                    char: data.char,
                    content: data.content
                });
                break;

            case 'stream_file_complete':
                console.log('[CLIENT] → stream_file_complete event');
                onUpdate({
                    type: 'stream_file_complete',
                    file_path: data.file_path,
                    content: data.content,
                    workspace_path: data.workspace_path
                });
                break;
            case 'approval_result':
                console.log('[CLIENT] → approval_result event');
                onUpdate({
                    type: 'approval_result',
                    status: data.status,
                    response: data.response,
                    message: data.message
                });
                break;

            case 'file_change':
                console.log('[CLIENT] → file_change event');
                onUpdate({
                    type: 'file_event',
                    event: data.type,
                    file: data.file,
                    diff: data.diff
                });
                break;

            case 'diff_display':
                console.log('[CLIENT] → diff_display event');
                onUpdate({
                    type: 'diff_display',
                    fileName: data.fileName,
                    diff: data.diff
                });
                break;

            case 'error':
                console.log('[CLIENT] → error event');
                onUpdate({ type: 'error', message: data.message });
                break;

            default:
                console.log(`[CLIENT] → UNKNOWN event type: ${type}`);
        }
    }

    private async httpStreamingFallback(message: string, onUpdate: (data: any) => void): Promise<void> {
        // Show initial status
        onUpdate({ type: 'agent_start', message: `Processing: ${message}` });
        await new Promise(resolve => setTimeout(resolve, 400));

        onUpdate({ type: 'action', message: 'Analyzing request and planning actions...' });
        await new Promise(resolve => setTimeout(resolve, 500));

        onUpdate({ type: 'action', message: 'Invoking agent with conversation history...' });
        await new Promise(resolve => setTimeout(resolve, 400));

        onUpdate({ type: 'action', message: 'Generating response...' });
        await new Promise(resolve => setTimeout(resolve, 300));

        // Make the actual API call with cursor context
        const requestBody: any = {
            session_id: this.sessionId,
            message
        };

        // Include cursor context if available
        if (this.cursorContext) {
            requestBody.cursor_context = this.cursorContext;
        }

        try {
            // Use the regular chat endpoint since streaming endpoint might not exist
            const response = await this.fetch(`/sessions/${this.sessionId}/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestBody)
            });

            const result = await response.json();

            // Handle errors
            if (result.detail) {
                onUpdate({ type: 'error', message: result.detail });
                return;
            }

            // Check if approval is needed
            if (result.needs_approval) {
                onUpdate({
                    type: 'approval_required',
                    ...result
                });
                return;
            }

            // Simulate streaming for the response
            if (result.response && result.response.trim()) {
                onUpdate({ type: 'action', message: 'Streaming response...' });
                await new Promise(resolve => setTimeout(resolve, 200));

                // Simple word-by-word streaming
                const words = result.response.split(' ');
                let currentResponse = '';

                for (const word of words) {
                    currentResponse += word + ' ';
                    onUpdate({ type: 'token', content: currentResponse.trim() });
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
            }

            // Send completion signal
            onUpdate({
                type: 'chat_complete',
                response: result.response || '',
                file_changes: result.file_changes || []
            });

        } catch (error) {
            onUpdate({ type: 'error', message: `Request failed: ${error}` });
        }
    }

    private handleStreamingData(data: any, onUpdate: (data: any) => void): void {
        switch (data.type) {
            case 'status':
                onUpdate({ type: 'action', message: data.message });
                break;
            case 'response':
                if (data.content) {
                    onUpdate({ type: 'token', content: data.content });
                }
                break;
            case 'file_change':
                onUpdate({
                    type: 'file_event',
                    event: data.change.type,
                    file: data.change.file,
                    diff: data.change.diff || ''
                });
                break;
            case 'done':
                onUpdate({
                    type: 'chat_complete',
                    response: data.response || '',
                    file_changes: data.file_changes || []
                });
                break;
            case 'error':
                onUpdate({ type: 'error', message: data.message });
                break;
        }
    }

    private async getFilePreview(fileName: string): Promise<string> {
        try {
            // Try to read file content for preview
            const fs = require('fs');
            const path = require('path');
            const filePath = path.join(this.workspacePath, fileName);

            if (fs.existsSync(filePath)) {
                const content = fs.readFileSync(filePath, 'utf8');
                return content.length > 300 ? content.substring(0, 300) + '...' : content;
            }
        } catch (error) {
            console.log('Could not read file preview:', error);
        }
        return '';
    }

    public async approve(decision: 'approve' | 'reject'): Promise<any> {
        if (!this.sessionId) {
            throw new Error('Client not initialized');
        }

        try {
            const response = await this.fetch(`/sessions/${this.sessionId}/approve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    session_id: this.sessionId,
                    decision
                })
            });

            const result = await response.json();
            return result;
        } catch (error) {
            console.error('Approval request failed:', error);
            throw error;
        }
    }

    public async cancelSession(): Promise<void> {
        if (!this.sessionId) {
            throw new Error('Client not initialized');
        }

        try {
            await this.fetch(`/sessions/${this.sessionId}`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' }
            });
            console.log('DeepAgents: Session cancelled');
        } catch (error) {
            console.error('Failed to cancel session:', error);
            throw error;
        }
    }

    public async listAgents(): Promise<any[]> {
        try {
            const response = await this.fetch('/agents');
            const data = await response.json() as { agents: any[] };
            return data.agents;
        } catch (error) {
            console.error('Failed to list agents:', error);
            throw error;
        }
    }

    public async closeSession(): Promise<void> {
        if (this.sessionId) {
            try {
                await this.fetch(`/sessions/${this.sessionId}`, {
                    method: 'DELETE'
                });
            } catch (error) {
                console.error('Failed to close session:', error);
            }
            this.sessionId = undefined;
        }
    }

    private async ensureServerRunning(): Promise<void> {
        try {
            console.log('DeepAgents: Checking server health...');
            // Try to connect to the server
            await this.fetch('/health');
            console.log('DeepAgents: Server is running');
        } catch (error) {
            console.log('DeepAgents: Server not running, starting it...');
            // Server not running, start it
            await this.startServer();
        }
    }

    private async startServer(): Promise<void> {
        const pythonPath = await this.getPythonPath();

        // Create terminal to run the server
        this.serverTerminal = vscode.window.createTerminal({
            name: 'DeepAgents Server',
            hideFromUser: false
        });

        this.serverTerminal.sendText(`${pythonPath} -m deepagents_cli server --reload`);

        // Wait for server to start
        await this.waitForServer();
    }

    private async waitForServer(retries: number = 15): Promise<void> {
        for (let i = 0; i < retries; i++) {
            try {
                await this.fetch('/health');
                return;
            } catch (error) {
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
        throw new Error('Server failed to start after 15 seconds');
    }

    private async getPythonPath(): Promise<string> {
        // Check for virtual environment first
        const venvPython = path.join(this.workspacePath, '.venv', 'bin', 'python');
        if (fs.existsSync(venvPython)) {
            return venvPython;
        }

        // Check for Windows venv
        const venvPythonWin = path.join(this.workspacePath, '.venv', 'Scripts', 'python.exe');
        if (fs.existsSync(venvPythonWin)) {
            return venvPythonWin;
        }

        // Fall back to system python
        return 'python';
    }

    private async fetch(endpoint: string, options?: any): Promise<any> {
        const url = new URL(endpoint, this.baseUrl);

        return new Promise((resolve, reject) => {
            const postData = options?.body || null;
            const method = options?.method || 'GET';

            const requestOptions = {
                hostname: url.hostname,
                port: url.port || 8000,
                path: url.pathname,
                method: method,
                headers: {
                    'Content-Type': 'application/json',
                    ...options?.headers
                }
            };

            if (postData) {
                requestOptions.headers['Content-Length'] = Buffer.byteLength(postData);
            }

            const req = http.request(requestOptions, (res) => {
                let data = '';

                res.on('data', (chunk) => {
                    data += chunk;
                });

                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                        try {
                            const jsonData = data ? JSON.parse(data) : {};
                            resolve({
                                ok: true,
                                status: res.statusCode,
                                json: () => Promise.resolve(jsonData)
                            });
                        } catch (e) {
                            resolve({
                                ok: true,
                                status: res.statusCode,
                                json: () => Promise.resolve({ response: data })
                            });
                        }
                    } else {
                        reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
                    }
                });
            });

            req.on('error', (error) => {
                reject(error);
            });

            if (postData) {
                req.write(postData);
            }

            req.end();
        });
    }

    private startFileWatcher(onUpdate: (data: any) => void): any {
        try {
            const fs = require('fs');
            const path = require('path');

            // Get initial file state
            const initialFiles = new Map();
            this.scanDirectory(this.workspacePath, initialFiles);

            // Set up polling to detect changes
            const interval = setInterval(() => {
                const currentFiles = new Map();
                this.scanDirectory(this.workspacePath, currentFiles);

                // Check for new or modified files
                for (const [filePath, stats] of currentFiles) {
                    const initial = initialFiles.get(filePath);

                    if (!initial) {
                        // New file
                        const relativePath = path.relative(this.workspacePath, filePath);
                        onUpdate({
                            type: 'file_event',
                            event: 'created',
                            file: relativePath,
                            diff: this.generateSimpleDiff(filePath, true)
                        });
                        initialFiles.set(filePath, stats);
                    } else if (stats.mtime > initial.mtime) {
                        // Modified file
                        const relativePath = path.relative(this.workspacePath, filePath);
                        onUpdate({
                            type: 'file_event',
                            event: 'modified',
                            file: relativePath,
                            diff: this.generateSimpleDiff(filePath, false)
                        });
                        initialFiles.set(filePath, stats);
                    }
                }
            }, 1000); // Check every second

            return {
                dispose: () => clearInterval(interval)
            };
        } catch (error) {
            console.log('File watcher not available:', error);
            return null;
        }
    }

    private scanDirectory(dirPath: string, fileMap: Map<string, any>): void {
        try {
            const fs = require('fs');
            const path = require('path');

            const items = fs.readdirSync(dirPath);

            for (const item of items) {
                if (item.startsWith('.')) {
                    continue; // Skip hidden files
                }

                const fullPath = path.join(dirPath, item);
                const stats = fs.statSync(fullPath);

                if (stats.isFile()) {
                    fileMap.set(fullPath, stats);
                } else if (stats.isDirectory() && !['node_modules', '.git', '__pycache__'].includes(item)) {
                    this.scanDirectory(fullPath, fileMap);
                }
            }
        } catch (error) {
            // Ignore errors in directory scanning
        }
    }

    private generateSimpleDiff(filePath: string, isNew: boolean): string {
        try {
            const fs = require('fs');
            const path = require('path');

            const content = fs.readFileSync(filePath, 'utf8');
            const lines = content.split('\n');
            const relativePath = path.relative(this.workspacePath, filePath);

            if (isNew) {
                // Show as all additions for new files
                const diffLines = [
                    `--- /dev/null`,
                    `+++ b/${relativePath}`,
                    `@@ -0,0 +1,${lines.length} @@`
                ];

                for (const line of lines.slice(0, 20)) { // Limit to first 20 lines
                    diffLines.push(`+${line}`);
                }

                if (lines.length > 20) {
                    diffLines.push(`+... (${lines.length - 20} more lines)`);
                }

                return diffLines.join('\n');
            } else {
                // For modified files, show recent content as additions
                return `--- a/${relativePath}\n+++ b/${relativePath}\n@@ -1,${lines.length} +1,${lines.length} @@\n${lines.slice(0, 10).map((l: string) => `+${l}`).join('\n')}`;
            }
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            return `Error generating diff: ${errorMessage}`;
        }
    }

    public dispose(): void {
        this.closeSession();
        if (this.serverTerminal) {
            this.serverTerminal.dispose();
        }
    }
}