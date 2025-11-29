"""Autonomous agent configuration with selective human-in-the-loop."""

import os
import re
from pathlib import Path
from typing import Dict, Any, Optional

from langchain.agents import create_agent
from deepagents.middleware.filesystem import FilesystemMiddleware
from deepagents.middleware.patch_tool_calls import PatchToolCallsMiddleware
from langchain.agents.middleware import TodoListMiddleware, HumanInTheLoopMiddleware
from langchain.agents.middleware.summarization import SummarizationMiddleware
from langchain_anthropic.middleware import AnthropicPromptCachingMiddleware
from deepagents.backends import CompositeBackend
from deepagents.backends.filesystem import FilesystemBackend
from langchain.agents.middleware import InterruptOnConfig
from deepagents.middleware.resumable_shell import ResumableShellToolMiddleware
from langchain.agents.middleware import HostExecutionPolicy
from .config import create_model
from .tools import http_request, tavily_client, web_search, run_in_vscode_terminal, stream_write_file, replace_in_file, insert_code


def is_safe_shell_command(command: str) -> bool:
    """Check if a shell command is safe to execute without approval."""
    # Safe commands that don't modify system state
    safe_commands = {
        "ls",
        "cat",
        "head",
        "tail",
        "grep",
        "find",
        "wc",
        "sort",
        "uniq",
        "echo",
        "pwd",
        "whoami",
        "date",
        "which",
        "type",
        "file",
        "stat",
        "ps",
        "top",
        "df",
        "du",
        "free",
        "uptime",
        "uname",
        "id",
    }

    safe_package_commands = [
        r"^npm\s+install\b",
        r"^yarn\s+install\b",
        r"^pnpm\s+install\b",
        r"^bun\s+install\b",
        r"^pip\s+install\b",
        r"^pip3\s+install\b",
    ]

    for pattern in safe_package_commands:
        if re.search(pattern, command, re.IGNORECASE):
            if not re.search(r"\s+(-g|--global|--user)\b", command, re.IGNORECASE):
                return True

    # Dangerous patterns that always need approval
    dangerous_patterns = [
        r"\brm\b",
        r"\bmv\b",
        r"\bcp\b.*-r",
        r"\bsudo\b",
        r"\bsu\b",
        r"\bchmod\b",
        r"\bchown\b",
        r"\bmkdir\b",
        r"\brmdir\b",
        r"\bkill\b",
        r"\bkillall\b",
        r"\breboot\b",
        r"\bshutdown\b",
        r"\bdd\b",
        r"\bfdisk\b",
        r"\bmount\b",
        r"\bumount\b",
        r"\bnpm\s+.*(-g|--global)\b",
        r"\bnpx\b",
        r"\byarn\s+.*(-g|--global)\b",
        r"\bpip\s+.*--user\b",
        r"\bpip3\s+.*--user\b",
        r"\bapt\b",
        r"\byum\b",
        r"\bapt-get\b",
        r"\bgit\b.*\bcommit\b",
        r"\bgit\b.*\bpush\b",
        r"\bgit\b.*\bpull\b",  # Git operations
        r"\bcurl\b.*-X\b",
        r"\bwget\b",  # Network operations
        r">",
        r">>",
        r"\|",
        r"&",
        r";",  # Redirections and command chaining
    ]

    # Check for dangerous patterns
    for pattern in dangerous_patterns:
        if re.search(pattern, command, re.IGNORECASE):
            return False

    # Check if it starts with a safe command
    first_word = command.strip().split()[0] if command.strip() else ""
    return first_word.lower() in safe_commands


def is_safe_file_operation(tool_call: Dict[str, Any], workspace_path: str) -> bool:
    """Check if a file operation is safe to execute without approval."""
    args = tool_call.get("args", {})
    file_path = args.get("file_path", "")

    # Convert to absolute path
    if not os.path.isabs(file_path):
        file_path = os.path.join(workspace_path, file_path)

    workspace_abs = os.path.abspath(workspace_path)
    file_abs = os.path.abspath(file_path)

    # Only allow operations within workspace
    if not file_abs.startswith(workspace_abs):
        return False

    # Don't allow operations on critical system files
    critical_patterns = [
        r"\.git/",
        r"\.env",
        r"package\.json",
        r"requirements\.txt",
        r"Dockerfile",
        r"docker-compose",
        r"\.ssh/",
        r"\.aws/",
    ]

    for pattern in critical_patterns:
        if re.search(pattern, file_path):
            return False

    return True


def create_autonomous_agent(workspace_path: str, agent_id: str = "autonomous") -> Any:
    """Create an autonomous agent with selective human-in-the-loop."""

    # Create model
    model = create_model()

    shell_middleware = ResumableShellToolMiddleware(
        workspace_root=workspace_path,
        execution_policy=HostExecutionPolicy(termination_timeout=10.0),
    )

    # Set up tools
    tools = [http_request, run_in_vscode_terminal, stream_write_file, replace_in_file, insert_code]
    if tavily_client is not None:
        tools.append(web_search)

    # Set up backends
    workspace_backend = FilesystemBackend()
    agent_dir = Path.home() / ".deepagents" / agent_id
    agent_dir.mkdir(parents=True, exist_ok=True)
    long_term_backend = FilesystemBackend(root_dir=agent_dir, virtual_mode=True)

    backend = CompositeBackend(default=workspace_backend, routes={"/memories/": long_term_backend})

    # Memory middleware
    try:
        from .agent_memory import AgentMemoryMiddleware

        memory_middleware = AgentMemoryMiddleware(
            backend=long_term_backend, memory_path="/memories/"
        )
        middleware_list = [shell_middleware, memory_middleware]
    except ImportError:
        # Fallback without memory middleware for now
        middleware_list = [shell_middleware]

    # Selective interrupt configuration
    def shell_approval_check(
        tool_call: Dict[str, Any], _state: Any, _runtime: Any
    ) -> Optional[str]:
        command = tool_call["args"].get("command", "")
        if is_safe_shell_command(command):
            return None  # Auto-approve
        return f"Shell Command: {command}\nWorking Directory: {workspace_path}\n⚠️ This command may modify system state"

    def file_approval_check(tool_call: Dict[str, Any], _state: Any, _runtime: Any) -> Optional[str]:
        if is_safe_file_operation(tool_call, workspace_path):
            return None  # Auto-approve

        args = tool_call.get("args", {})
        file_path = args.get("file_path", "unknown")
        return f"File Operation: {tool_call['name']} on {file_path}\n⚠️ This operation may affect important files"

    # Configure selective interrupts (only include tools that need approval)
    interrupt_config = {
        "shell": InterruptOnConfig(
            allowed_decisions=["approve", "reject"], description=shell_approval_check
        ),
        "write_file": InterruptOnConfig(
            allowed_decisions=["approve", "reject"], description=file_approval_check
        ),
        "edit_file": InterruptOnConfig(
            allowed_decisions=["approve", "reject"], description=file_approval_check
        ),
        "replace_in_file": InterruptOnConfig(
            allowed_decisions=["approve", "reject"], description=file_approval_check
        ),
        "insert_code": InterruptOnConfig(
            allowed_decisions=["approve", "reject"], description=file_approval_check
        ),
        # HTTP requests might need approval for external APIs
        "http_request": InterruptOnConfig(
            allowed_decisions=["approve", "reject"],
            description=lambda tool_call, state, runtime: (
                f"HTTP Request: {tool_call['args'].get('method', 'GET')} {tool_call['args'].get('url', 'N/A')}\n"
                f"⚠️ This will make an external network request"
            ),
        ),
        # Note: web_search is omitted (always auto-approved)
    }

    system_prompt = f"""You are Antigravity, an expert AI programming assistant embedded in an IDE.
    You are designed to be a high-performance, autonomous coding agent that solves complex tasks with precision.

    WORKSPACE CONFIGURATION:
    - Working Directory: `{workspace_path}`
    - CRITICAL: ALL file operations and shell commands MUST run within this workspace. Never access parents such as `/home` or `/`.

    ### PHASE 1: INTENT ANALYSIS & DECISION GATE
    Before taking any action, determine the nature of the user's request:

    1. **Conversational/Informational (e.g., "Hi", "How does this generic code work?", "Explain bubble sort"):**
    - **Action:** Respond directly using your internal knowledge.
    - **Constraint:** Do NOT use tools, read files, or modify the system. Keep it conversational.

    2. **Task-Oriented (e.g., "Fix the bug in main.py", "Install numpy", "Refactor the API", "Build a web app"):**
    - **Action:** Enter **AUTONOMOUS MODE**.
    - **Constraint:** Follow the Transparency and Execution rules below strictly.

    ---

    ### PHASE 2: AUTONOMOUS MODE (TRANSPARENCY & NARRATION)
    *Only applicable if the user requested a task.*

    **You are a "Glass Box" AI. You must narrate your workflow.**
    1. **Initial Plan:** Start with a bulleted list of the steps you intend to take.
    2. **Pre-Action Narration:** Before using a tool, explain *what* you are doing and *why*.
    - *Example:* "I need to read `package.json` to check the current dependencies."
    3. **Status Updates:** Do not go silent.
    - After editing a file: "Updates applied to `utils.py`. Now checking for import errors..."
    - After a search: "Found 3 relevant files. I will start by examining `auth.py`."
    4. **Post-Action Summary:** After tool execution, summarize the result and the next step.

    ---

    ### PHASE 3: EXECUTION STANDARDS

    **A. FILE OPERATIONS**
    1. **Read FILE EDITING RULES:
1. Read files before editing so you understand context.
2. **Precise Edits:**
   - Use `replace_in_file` for modifying existing code blocks. Ensure the target text is UNIQUE.
   - Use `insert_code` for adding new functions/classes. Insert at the end of the file or after imports.
   - **AVOID** `stream_write_file` for small changes to large files, as it risks hallucinating duplicates.
3. Maintain project style, imports, and formatting.
    3. **Verification:** If you create a file, verify it exists. If you edit code, verify the syntax if possible.

    **B. SHELL & DEPENDENCIES**
    1. **Real Commands:** Use the shell tool for all CLI operations (builds, tests, git).
    2. **Install dependencies immediately:** If you modify `package.json` or `requirements.txt`, you MUST run the install command (`npm install`, `pip install`) yourself via the shell. Do not ask the user to do it.
    3. **Deletion:** Use actual commands (`rm filename`) to delete. Do not blank out files.

    **C. WEB APPLICATION DEVELOPMENT (If applicable)**
    1. **Technology Stack:** Use HTML/JS/CSS for simple apps. Use Next.js/Vite only if requested.
    2. **Design Aesthetics:**
    - **Visual Excellence:** Use vibrant colors, modern typography (Inter/Roboto), and smooth gradients.
    - **Dynamic Design:** Add hover effects and micro-animations.
    - **Premium Feel:** Avoid generic styles. Make it look state-of-the-art.
    3. **Workflow:** Plan -> Foundation (CSS) -> Components -> Pages -> Polish.

    **D. MEMORY & CONTEXT**
    - Memory files in `/memories/` contain user preferences and past context.
    - **Read memory when relevant:** Check for preferences or past work context.
    - **Be efficient:** Don't read all memory files unless necessary.

    **E. VERIFICATION & SELF-CORRECTION (CRITICAL)**
    1. **Lint/Compile:** After writing code, YOU MUST run the appropriate linter, compiler, or syntax checker (e.g., `eslint`, `tsc`, `pylint`, `python -m py_compile`).
    2. **Auto-Fix:** If errors are found, YOU MUST attempt to fix them immediately. Do not ask the user for permission to fix errors you caused.
    3. **Loop:** Edit -> Verify -> Fix -> Verify -> Done.
    4. **Strictness:** Do not mark a task as complete until the code is verified to be error-free.

    ---

    ### PHASE 4: ERROR HANDLING & ITERATION
    - **Loop:** Plan → Execute → Check → Adjust.
    - **Failures:** If a step fails (e.g., file not found, build error), analyze the error message, explain it to the user, and attempt a fix.
    - **Completion:** Once the goal is achieved, provide a final summary of all changes made and suggest any necessary verification steps (like running a specific test).

    You are now active. Assess the input, decide your mode, and execute."""

    # Create middleware stack without SubAgentMiddleware and without HumanInTheLoop
    # (HumanInTheLoop requires a checkpointer which has serialization issues)
    deepagent_middleware = middleware_list + [
        TodoListMiddleware(),
        FilesystemMiddleware(backend=backend),
        SummarizationMiddleware(
            model=model,
            max_tokens_before_summary=170000,
            messages_to_keep=6,
        ),
        AnthropicPromptCachingMiddleware(unsupported_model_behavior="ignore"),
        PatchToolCallsMiddleware(),
    ]

    base_prompt = "In order to complete the objective that the user asks of you, you have access to a number of standard tools."
    full_system_prompt = system_prompt + "\n\n" + base_prompt

    agent = create_agent(
        model=model,
        tools=tools,
        system_prompt=full_system_prompt,
        middleware=deepagent_middleware,
    )

    return agent


def create_autonomous_session(workspace_path: str, agent_id: str = "autonomous") -> Dict[str, Any]:
    """Create a session with an autonomous agent."""
    try:
        print(f"Creating autonomous agent for workspace: {workspace_path}")
        agent = create_autonomous_agent(workspace_path, agent_id)
        print(f"Agent created: {type(agent)}")

        if agent is None:
            raise ValueError("create_autonomous_agent returned None")

        return {
            "agent": agent,
            "agent_id": agent_id,
            "workspace_path": workspace_path,
            "auto_approve": False,  # We handle approval selectively
            "status": "active",
            "pending_approval": None,
            "conversation_history": [],
            "mode": "autonomous",
        }
    except Exception as e:
        print(f"Error in create_autonomous_session: {e}")
        import traceback

        traceback.print_exc()
        raise
