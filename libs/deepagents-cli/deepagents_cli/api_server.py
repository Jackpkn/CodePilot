"""Refactored FastAPI server for DeepAgents with clean architecture."""

import asyncio
import difflib
import hashlib
import json
import logging
import os
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from pathlib import Path
from typing import Any

from deepagents.middleware.filesystem import FilesystemMiddleware  # type: ignore
from deepagents.middleware.patch_tool_calls import PatchToolCallsMiddleware  # type: ignore
from deepagents.middleware.resumable_shell import ResumableShellToolMiddleware  # type: ignore
from deepagents.middleware.subagents import SubAgentMiddleware  # type: ignore
from fastapi import Depends, FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from langchain.agents.middleware import (  # type: ignore
    HostExecutionPolicy,  # type: ignore
    HumanInTheLoopMiddleware,
    TodoListMiddleware,
)
from langchain.agents.middleware.summarization import SummarizationMiddleware  # type: ignore
from langchain_anthropic.middleware import AnthropicPromptCachingMiddleware  # type: ignore
from langchain_core.messages import AIMessage, ToolMessage
from langgraph.types import Command
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)


# ============================================================================
# CONFIGURATION
# ============================================================================


class ServerConfig(BaseSettings):
    """Server configuration with environment variable support."""

    max_file_preview_size: int = 10_000
    file_scan_timeout: float = 10.0
    agent_timeout: float = 300.0
    max_conversation_history: int = 100
    recursion_limit: int = 1000
    host: str = "127.0.0.1"
    port: int = 8000

    class Config:
        env_prefix = "DEEPAGENTS_"


config = ServerConfig()


# ============================================================================
# ENUMS & DATA MODELS
# ============================================================================


class SessionStatus(str, Enum):
    ACTIVE = "active"
    CANCELLED = "cancelled"
    COMPLETED = "completed"
    ERROR = "error"


class AgentMode(str, Enum):
    STANDARD = "standard"
    AUTONOMOUS = "autonomous"
    MULTIAGENT = "multiagent"


class FileChangeType(str, Enum):
    CREATED = "created"
    MODIFIED = "modified"
    DELETED = "deleted"


@dataclass
class FileInfo:
    """File metadata snapshot."""

    mtime: float
    size: int
    hash: str
    content: str | None = None  # Store original content for diff generation


@dataclass
class FileChange:
    """Represents a file system change."""

    path: str
    change_type: FileChangeType
    content: str | None = None
    diff: str | None = None


@dataclass
class Message:
    """Conversation message."""

    role: str
    content: str
    timestamp: datetime = field(default_factory=datetime.now)


@dataclass
class AgentSession:
    """Agent session with full context."""

    session_id: str
    agent: Any
    agent_id: str
    workspace_path: Path
    mode: AgentMode
    status: SessionStatus
    auto_approve: bool
    conversation_history: list[Message] = field(default_factory=list)
    created_at: datetime = field(default_factory=datetime.now)
    pending_approval: dict | None = None

    def add_message(self, role: str, content: str):
        """Add message to conversation history."""
        self.conversation_history.append(Message(role=role, content=content))
        if len(self.conversation_history) > config.max_conversation_history:
            self.conversation_history = self.conversation_history[
                -config.max_conversation_history :
            ]

    def is_active(self) -> bool:
        """Check if session is active."""
        return self.status == SessionStatus.ACTIVE

    def cancel(self):
        """Cancel the session."""
        self.status = SessionStatus.CANCELLED

    def to_dict(self) -> dict:
        """Convert to dictionary for API responses."""
        return {
            "session_id": self.session_id,
            "agent_id": self.agent_id,
            "workspace_path": str(self.workspace_path),
            "mode": self.mode.value,
            "status": self.status.value,
            "auto_approve": self.auto_approve,
            "message_count": len(self.conversation_history),
            "created_at": self.created_at.isoformat(),
        }


# ============================================================================
# REQUEST/RESPONSE MODELS
# ============================================================================


class CreateSessionRequest(BaseModel):
    workspace_path: str = Field(..., example="/path/to/workspace")
    agent_id: str | None = Field(None, example="default")
    auto_approve: bool = Field(False, description="Auto-approve all actions")
    mode: AgentMode = Field(AgentMode.MULTIAGENT, description="Agent execution mode")


class ChatRequest(BaseModel):
    session_id: str = Field(..., example="550e8400-e29b-41d4-a716-446655440000")
    message: str = Field(..., example="Create a REST API for user management")


class ApprovalRequest(BaseModel):
    session_id: str
    decision: str = Field(..., pattern="^(approve|reject)$")


class SessionResponse(BaseModel):
    session_id: str
    agent_id: str
    mode: str
    status: str


# ============================================================================
# CORE SERVICES
# ============================================================================


class ResponseParser:
    """Parse agent responses consistently."""

    @staticmethod
    def extract_content(message: Any) -> str:
        """Extract text content from various message formats."""
        if not message:
            return ""

        if hasattr(message, "content"):
            content = message.content

            if isinstance(content, str):
                return content
            if isinstance(content, list):
                # For Gemini 3 with thinking, extract both thinking and text
                text_parts = []
                for item in content:
                    if isinstance(item, dict):
                        # Check if this is a thinking block
                        if item.get("type") == "thinking" or "signature" in item.get("extras", {}):
                            # This is thinking content - we'll handle it separately
                            continue
                        text_parts.append(item.get("text", ""))
                    elif isinstance(item, str):
                        text_parts.append(item)
                return " ".join(text_parts)
            return str(content)

        if isinstance(message, dict):
            return message.get("content", str(message))

        return str(message)

    @staticmethod
    def extract_thinking(message: Any) -> str | None:
        """Extract thinking content from Gemini 3 responses."""
        if not message or not hasattr(message, "content"):
            return None

        content = message.content
        if isinstance(content, list):
            thinking_parts = []
            for item in content:
                if isinstance(item, dict):
                    # Check if this is a thinking block with signature
                    if "signature" in item.get("extras", {}):
                        thinking_parts.append(item.get("text", ""))

            if thinking_parts:
                return "\n".join(thinking_parts)

        return None


class FileChangeDetector:
    """Unified file change detection."""

    def __init__(self, workspace: Path):
        self.workspace = workspace
        self.baseline: dict[str, FileInfo] = {}
        self.ignored_patterns = {".git", "__pycache__", "node_modules", ".venv", "*.pyc"}

    def create_baseline(self):
        """Create initial file snapshot."""
        self.baseline = self._snapshot()

    def detect_changes(self) -> list[FileChange]:
        """Detect all changes since baseline."""
        if not self.baseline:
            self.create_baseline()
            return []

        current = self._snapshot()
        changes = []

        # New and modified files
        for path, info in current.items():
            if path not in self.baseline:
                changes.append(
                    FileChange(
                        path=path,
                        change_type=FileChangeType.CREATED,
                        content=self._read_file(self.workspace / path),
                        diff=self._generate_diff(path, is_new=True),
                    )
                )
            elif info.hash != self.baseline[path].hash:
                original_content = self.baseline[path].content
                changes.append(
                    FileChange(
                        path=path,
                        change_type=FileChangeType.MODIFIED,
                        diff=self._generate_diff(
                            path, is_new=False, original_content=original_content
                        ),
                    )
                )

        # Deleted files
        for path in self.baseline:
            if path not in current:
                changes.append(FileChange(path=path, change_type=FileChangeType.DELETED))

        # Update baseline
        self.baseline = current
        return changes

    def _snapshot(self) -> dict[str, FileInfo]:
        """Create current file snapshot."""
        snapshot = {}
        try:
            for file_path in self.workspace.rglob("*"):
                if not file_path.is_file() or self._should_ignore(file_path):
                    continue

                try:
                    rel_path = str(file_path.relative_to(self.workspace))
                    stat = file_path.stat()
                    content: str | None = None
                    if stat.st_size <= config.max_file_preview_size:
                        content = self._read_file(file_path)

                    snapshot[rel_path] = FileInfo(
                        mtime=stat.st_mtime,
                        size=stat.st_size,
                        hash=self._quick_hash(file_path),
                        content=content,
                    )
                except Exception as e:
                    logger.debug(f"Error snapshotting {file_path}: {e}")
        except Exception as e:
            logger.error(f"Error creating snapshot: {e}")

        return snapshot

    def _should_ignore(self, path: Path) -> bool:
        """Check if path should be ignored."""
        parts = path.parts
        return any(part.startswith(".") or part in self.ignored_patterns for part in parts)

    def _quick_hash(self, path: Path) -> str:
        """Generate quick hash of file."""
        try:
            # For large files, hash only first/last chunks
            size = path.stat().st_size
            if size > 1_000_000:  # 1MB
                with open(path, "rb") as f:
                    h = hashlib.md5()
                    h.update(f.read(8192))  # First 8KB
                    f.seek(-8192, 2)
                    h.update(f.read(8192))  # Last 8KB
                    return h.hexdigest()
            else:
                with open(path, "rb") as f:
                    return hashlib.md5(f.read()).hexdigest()
        except Exception:
            return ""

    def _read_file(self, path: Path) -> str | None:
        """Read file content safely."""
        try:
            if path.stat().st_size > config.max_file_preview_size:
                return f"[File too large: {path.stat().st_size} bytes]"

            with open(path, encoding="utf-8", errors="ignore") as f:
                return f.read()
        except Exception as e:
            return f"[Error reading file: {e}]"

    def _generate_diff(
        self, rel_path: str, is_new: bool, original_content: str | None = None
    ) -> str:
        """Generate unified diff."""
        try:
            file_path = self.workspace / rel_path
            current = self._read_file(file_path)

            if not current or current.startswith("["):
                return current or "[Empty file]"

            if is_new:
                lines = current.splitlines()
                diff_lines = [
                    "--- /dev/null",
                    f"+++ b/{rel_path}",
                ]
                if lines:
                    diff_lines.append(f"@@ -0,0 +1,{min(len(lines), 50)} @@")
                    for line in lines[:50]:
                        diff_lines.append(f"+{line}")
                    if len(lines) > 50:
                        diff_lines.append("+... (truncated)")
                else:
                    diff_lines.append("@@ -0,0 +1,0 @@")
                return "\n".join(diff_lines)

            if original_content is not None and original_content != current:
                original_lines = original_content.splitlines(keepends=True)
                current_lines = current.splitlines(keepends=True)

                diff = difflib.unified_diff(
                    original_lines,
                    current_lines,
                    fromfile=f"a/{rel_path}",
                    tofile=f"b/{rel_path}",
                    lineterm="",
                )
                diff_text = "\n".join(list(diff))

                if not diff_text.strip():
                    logger.warning(f"Empty diff for {rel_path} - falling back to additions")
                    return self._format_as_additions(rel_path, current.splitlines())

                diff_lines = diff_text.splitlines()
                if len(diff_lines) > 200:
                    diff_lines = diff_lines[:200]
                    diff_lines.append("... (diff truncated)")

                return "\n".join(diff_lines)

            return self._format_as_additions(rel_path, current.splitlines())

        except Exception as e:
            return f"[Error generating diff: {e}]"

    def _format_as_additions(self, rel_path: str, lines: list[str]) -> str:
        """Fallback diff that shows file content as additions."""
        diff_lines = [
            f"--- a/{rel_path}",
            f"+++ b/{rel_path}",
        ]
        if lines:
            diff_lines.append(f"@@ -0,0 +1,{min(len(lines), 50)} @@")
            for line in lines[:50]:
                diff_lines.append(f"+{line}")
            if len(lines) > 50:
                diff_lines.append("+... (truncated)")
        else:
            diff_lines.append("@@ -0,0 +1,0 @@")
        return "\n".join(diff_lines)


class AgentExecutor:
    """Execute agent operations with proper error handling."""

    def __init__(self, session: AgentSession):
        self.session = session

    async def execute(self, message: str) -> dict[str, Any]:
        """Execute agent with message."""
        try:
            file_detector = FileChangeDetector(self.session.workspace_path)
            file_detector.create_baseline()

            # Add to conversation
            self.session.add_message("user", message)

            # Configure agent
            config_dict = {"configurable": {"thread_id": self.session.session_id}}

            if self.session.auto_approve:
                config_dict["configurable"]["interrupt_on"] = {}

            # Execute in thread pool
            loop = asyncio.get_event_loop()
            result = await loop.run_in_executor(
                None,
                lambda: self.session.agent.invoke(
                    {
                        "messages": [
                            {"role": m.role, "content": m.content}
                            for m in self.session.conversation_history
                        ]
                    },
                    config=config_dict,
                ),
            )

            # Check for interrupts
            if "__interrupt__" in result:
                return self._handle_interrupt(result)

            # Parse response
            messages = result.get("messages", [])
            response = ResponseParser.extract_content(messages[-1] if messages else None)

            if not response:
                response = "I processed your request but couldn't generate a response."

            # Add to conversation
            self.session.add_message("assistant", response)

            changes = file_detector.detect_changes()

            return {
                "response": response,
                "needs_approval": False,
                "result": result,
                "file_changes": changes,
            }

        except Exception as e:
            logger.error(f"Agent execution error: {e}", exc_info=True)
            raise HTTPException(status_code=500, detail=f"Execution error: {e!s}")

    def _handle_interrupt(self, result: dict) -> dict:
        """Handle agent interrupt for approval."""
        messages = result.get("messages", [])
        if not messages:
            return {"response": "Approval required", "needs_approval": True}

        last_message = messages[-1]
        if not hasattr(last_message, "tool_calls") or not last_message.tool_calls:
            return {"response": "Approval required", "needs_approval": True}

        tool_call = last_message.tool_calls[0]
        tool_name = tool_call.get("name", "unknown")
        tool_args = tool_call.get("args", {})
        interrupt_data = result.get("__interrupt__", {})

        description = f"Tool: {tool_name}\n{json.dumps(tool_args, indent=2)}"
        if tool_name == "shell":
            command = tool_args.get("command", "")
            description = (
                f"Shell Command: `{command}`\nWorking Directory: `{self.session.workspace_path}`"
            )

        # Store for later resumption
        self.session.pending_approval = {
            "type": "tool_approval",
            "tool_name": tool_name,
            "tool_args": tool_args,
            "result": result,
            "interrupt_data": interrupt_data,
        }

        return {
            "response": f"⚠️ Approval Required\n\n{description}",
            "needs_approval": True,
            "approval_type": "tool_usage",
            "approval_details": {"tool_name": tool_name, "args": tool_args},
            "pending_approval": interrupt_data,
        }


class StreamingAgentExecutor:
    """Execute agent with real-time event streaming."""

    FILE_TOOL_OPERATIONS = {
        "write_file": "write",
        "edit_file": "edit",
        "read_file": "read",
        "delete_file": "delete",
        "list_dir": "list_dir",
        "make_dir": "mkdir",
        "replace_in_file": "edit",
        "insert_code": "edit",
    }

    def __init__(
        self,
        session: AgentSession,
        event_callback: Callable[[str, dict[str, Any]], Awaitable[None]],
    ):
        self.session = session
        self.event_callback = event_callback
        self.emitted_tool_calls = set()

    async def execute_streaming(self, message: str) -> dict[str, Any]:
        """Execute agent request and stream events back to client in real-time."""
        try:
            await self.event_callback("agent_start", {"message": message})
            await self.event_callback(
                "thinking", {"phase": "analysis", "message": "🤔 Analyzing your request..."}
            )

            file_detector = FileChangeDetector(self.session.workspace_path)
            file_detector.create_baseline()

            self.session.add_message("user", message)

            config_dict = {
                "configurable": {"thread_id": self.session.session_id},
                "recursion_limit": 100,
            }
            if self.session.auto_approve:
                config_dict["configurable"]["interrupt_on"] = {}

            input_messages = {
                "messages": [
                    {"role": m.role, "content": m.content}
                    for m in self.session.conversation_history
                ]
            }

            # Use astream for LangGraph streaming
            response_text = ""
            current_message_id = None
            is_streaming_response = False
            all_messages = []
            event_count = 0
            self.emitted_tool_calls = set()
            self.emitted_tool_outputs = set()

            logger.info("Starting astream with messages mode for token streaming...")
            # Use stream_mode="messages" to get streaming tokens from LangGraph
            async for message_chunk in self.session.agent.astream(
                input_messages, config_dict, stream_mode="messages"
            ):
                event_count += 1

                # message_chunk is a tuple of (message, metadata)
                if isinstance(message_chunk, (tuple, list)) and len(message_chunk) > 0:
                    msg = (
                        message_chunk[0]
                        if isinstance(message_chunk, (tuple, list))
                        else message_chunk
                    )

                    # Check for new message to reset accumulation
                    msg_id = getattr(msg, "id", None)
                    if msg_id and msg_id != current_message_id:
                        if current_message_id is not None:
                            logger.info(
                                f"New message detected (ID: {msg_id}), resetting response text"
                            )
                            response_text = ""
                        current_message_id = msg_id

                    logger.info(f"Chunk #{event_count}: {type(msg).__name__}")

                    if isinstance(msg, AIMessage):
                        # Check for tool calls
                        if hasattr(msg, "tool_calls") and msg.tool_calls:
                            for tool_call in msg.tool_calls:
                                # Ensure tool call has an ID
                                if not tool_call.get("id"):
                                    # Generate a stable ID if missing
                                    tool_name = tool_call.get("name", "unknown")
                                    # Use a hash of arguments to be somewhat stable, or just event count
                                    # Since we process sequentially, event_count is safe enough for this stream
                                    tool_call["id"] = f"generated_{tool_name}_{event_count}"

                                logger.info(
                                    f"Tool call: {tool_call.get('name')} (ID: {tool_call.get('id')})"
                                )
                                await self._handle_tool_call_event(tool_call)

                        # Extract streaming content
                        if hasattr(msg, "content") and msg.content:
                            chunk_text = self._extract_chunk_content(msg.content)

                            if chunk_text:
                                # Check if this is new content
                                if chunk_text and chunk_text != response_text:
                                    if not is_streaming_response:
                                        is_streaming_response = True
                                        logger.info("🚀 Starting response stream")
                                        await self.event_callback(
                                            "start_response", {"message": "Streaming response..."}
                                        )

                                    # Accumulate the response text
                                    # LangGraph chunks are incremental, so we need to append
                                    if chunk_text.startswith(response_text):
                                        # This chunk contains the full text so far
                                        new_chunk = chunk_text[len(response_text) :]
                                        response_text = chunk_text
                                    else:
                                        # This is a new chunk to append
                                        new_chunk = chunk_text
                                        response_text += chunk_text

                                    # Only send if we have a new chunk
                                    if new_chunk:
                                        # If we get a large chunk at once (likely not streaming properly upstream),
                                        # simulate streaming for better UX
                                        if len(new_chunk) > 50:
                                            await self._stream_tokens(
                                                new_chunk,
                                                current_total=response_text[: -len(new_chunk)],
                                            )
                                        else:
                                            await self.event_callback(
                                                "response_token",
                                                {
                                                    "content": response_text,  # Full accumulated text
                                                    "chunk": new_chunk,  # Just the new part
                                                },
                                            )

                        # Store message
                        all_messages.append(msg)

                    elif isinstance(msg, ToolMessage):
                        # Tool result - emit completion event
                        tool_name = getattr(msg, "name", "unknown")
                        tool_call_id = getattr(msg, "tool_call_id", None)

                        # Deduplicate tool outputs
                        if tool_call_id and tool_call_id in self.emitted_tool_outputs:
                            continue

                        if tool_call_id:
                            self.emitted_tool_outputs.add(tool_call_id)

                        # Skip emitting events for memory tools to reduce noise
                        if not self._is_memory_tool(tool_name, msg.content):
                            logger.info(f"Tool completed: {tool_name}")
                            await self.event_callback(
                                "tool_call_complete",
                                {
                                    "tool_name": tool_name,
                                    "output": str(msg.content)[:200] if msg.content else "",
                                },
                            )

                            # Emit a thinking event to show we are processing the tool output
                            await self.event_callback(
                                "thinking",
                                {
                                    "phase": "processing_tool_output",
                                    "message": "🤔 Analyzing tool output...",
                                },
                            )

                        all_messages.append(msg)

            logger.info(
                f"✅ Stream finished. Total chunks: {event_count}, Response length: {len(response_text)}"
            )

            # Check for interrupts
            if all_messages:
                # Build result dict similar to invoke()
                result = {"messages": all_messages}

                # Check if there's an interrupt
                if any(
                    hasattr(msg, "tool_calls") and msg.tool_calls
                    for msg in all_messages
                    if isinstance(msg, AIMessage)
                ):
                    last_ai_message = next(
                        (msg for msg in reversed(all_messages) if isinstance(msg, AIMessage)), None
                    )
                    if (
                        last_ai_message
                        and hasattr(last_ai_message, "tool_calls")
                        and last_ai_message.tool_calls
                    ):
                        # This might be an interrupt - check if we need approval
                        # For now, we'll handle this in the next iteration
                        pass

                # Extract final response if we didn't stream it
                if not response_text:
                    last_message = all_messages[-1] if all_messages else None
                    thinking_content = ResponseParser.extract_thinking(last_message)
                    response_text = ResponseParser.extract_content(last_message)

                    if thinking_content and not response_text:
                        response_text = thinking_content
                        thinking_content = None

                    if thinking_content:
                        await self.event_callback(
                            "model_thinking",
                            {
                                "thinking": thinking_content,
                                "message": "🧠 Model's Internal Reasoning",
                            },
                        )

                    if response_text:
                        await self.event_callback("start_response", {"message": "Response ready"})
                        await self._stream_tokens(response_text)

            if not response_text:
                response_text = "I processed your request."

            # Detect file changes
            changes = file_detector.detect_changes()
            for change in changes:
                await self.event_callback(
                    "file_change",
                    {"file": change.path, "type": change.change_type.value, "diff": change.diff},
                )
                if change.diff:
                    await self.event_callback(
                        "diff_display", {"fileName": change.path, "diff": change.diff}
                    )

            self.session.add_message("assistant", response_text)

            await self.event_callback(
                "chat_complete",
                {"response": response_text, "needs_approval": False, "status": "success"},
            )

            return {
                "response": response_text,
                "needs_approval": False,
                "file_changes": changes,
                "result": {"messages": all_messages} if all_messages else {},
            }

        except WebSocketDisconnect:
            logger.info("Client disconnected during streaming execution")
            raise
        except asyncio.CancelledError:
            logger.info("Streaming execution cancelled")
            raise
        except Exception as e:
            logger.error(f"Streaming execution error: {e}", exc_info=True)
            try:
                await self.event_callback("error", {"message": str(e)})
            except (WebSocketDisconnect, RuntimeError):
                pass
            raise

    async def _handle_interrupt(self, result: dict[str, Any]) -> dict[str, Any]:
        """Handle interrupt by requesting approval."""
        messages = result.get("messages", [])
        tool_name = "unknown"
        tool_args: dict[str, Any] = {}
        description = "Approval needed"

        if messages:
            last_message = messages[-1]
            if isinstance(last_message, AIMessage) and last_message.tool_calls:
                tool_call = last_message.tool_calls[0]
                tool_name = tool_call.get("name", "unknown")
                tool_args = tool_call.get("args", {})
                description = self._format_tool_description(tool_name, tool_args)

        interrupt_data = result.get("__interrupt__", {})
        self.session.pending_approval = {
            "type": "tool_approval",
            "tool_name": tool_name,
            "tool_args": tool_args,
            "result": result,
            "interrupt_data": interrupt_data,
        }

        await self.event_callback(
            "approval_required",
            {
                "tool_name": tool_name,
                "args": tool_args,
                "description": description,
                "message": description,
                "workspace_path": str(self.session.workspace_path),
            },
        )

        return {
            "response": f"⚠️ Approval Required\n\n{description}",
            "needs_approval": True,
            "pending_approval": interrupt_data,
            "approval_type": "tool_usage",
            "approval_details": {"tool_name": tool_name, "args": tool_args},
        }

    async def _emit_tool_events(self, messages: list[Any]) -> None:
        """Emit tool call events derived from agent messages."""
        tool_call_count = 0
        tool_args_map = {}  # Store args by tool call for later reference

        for message in messages:
            if isinstance(message, AIMessage) and message.tool_calls:
                for tool_call in message.tool_calls:
                    tool_name = tool_call.get("name", "unknown")
                    args = tool_call.get("args", {})
                    tool_call_count += 1

                    # Store args for this tool call
                    tool_call_id = tool_call.get("id", f"{tool_name}_{tool_call_count}")
                    tool_args_map[tool_call_id] = args

                    logger.info(f"Tool call #{tool_call_count}: {tool_name} with args: {args}")

                    # Check if this is a run_in_vscode_terminal tool call
                    if tool_name == "run_in_vscode_terminal":
                        command = args.get("command", "")
                        logger.info(
                            f"✅ LLM requested to run command in VSCode terminal: {command}"
                        )
                        await self.event_callback(
                            "run_in_terminal",
                            {"command": command, "cwd": str(self.session.workspace_path)},
                        )
                        # Don't emit tool_call_start - this is handled by VSCode
                        continue

                    # Check if this is a stream_write_file tool call
                    if tool_name == "stream_write_file":
                        file_path = args.get("file_path", "")
                        content = args.get("content", "")
                        logger.info(f"✅ LLM requested streaming file write: {file_path}")

                        # Send start event
                        await self.event_callback(
                            "stream_file_start",
                            {
                                "file_path": file_path,
                                "workspace_path": str(self.session.workspace_path),
                            },
                        )

                        # Stream content character by character
                        accumulated = ""
                        for char in content:
                            accumulated += char
                            await self.event_callback(
                                "stream_file_char",
                                {"file_path": file_path, "char": char, "content": accumulated},
                            )
                            # Small delay for visual effect (20ms per character)
                            await asyncio.sleep(0.02)

                        # Send completion event
                        await self.event_callback(
                            "stream_file_complete",
                            {
                                "file_path": file_path,
                                "content": content,
                                "workspace_path": str(self.session.workspace_path),
                            },
                        )

                        # Don't emit tool_call_start - this is handled by VSCode
                        continue

                    await self.event_callback(
                        "tool_call_start", {"tool_name": tool_name, "args": args}
                    )

                    if tool_name in self.FILE_TOOL_OPERATIONS:
                        await self.event_callback(
                            "file_operation_start",
                            {
                                "operation": self.FILE_TOOL_OPERATIONS[tool_name],
                                "file": args.get("file_path") or args.get("path"),
                            },
                        )

            if isinstance(message, ToolMessage):
                tool_name = getattr(message, "name", "unknown")
                content = self._stringify_tool_content(message.content)

                await self.event_callback(
                    "tool_call_complete", {"tool_name": tool_name, "output": content}
                )

                # For shell commands, just emit command_output (don't try to detect long-running)
                if tool_name == "shell" and content:
                    await self.event_callback(
                        "command_output", {"output": content, "status": "complete"}
                    )

        logger.info(f"Total tool calls in this execution: {tool_call_count}")

    def _extract_chunk_content(self, content: Any) -> str:
        """Extract text content from chunk (handles string, list, dict formats)."""
        if isinstance(content, str):
            return content

        if isinstance(content, list):
            # Extract text from list of content blocks
            text_parts = []
            for item in content:
                if isinstance(item, dict):
                    # Skip thinking blocks
                    if item.get("type") == "thinking" or "signature" in item.get("extras", {}):
                        continue
                    text_parts.append(item.get("text", ""))
                elif isinstance(item, str):
                    text_parts.append(item)
            return "".join(text_parts)

        if isinstance(content, dict):
            return content.get("text", "")

        return str(content) if content else ""

    def _is_memory_tool(self, tool_name: str, args_or_content: Any) -> bool:
        """Check if this is a memory-related tool call that should be hidden."""
        if tool_name not in ("read_file", "ls"):
            return False

        # Check args/content for memory paths
        text_to_check = str(args_or_content)
        return "/memories/" in text_to_check

    async def _handle_tool_call_event(self, tool_call: dict[str, Any]) -> None:
        """Handle a single tool call event in real-time."""
        tool_name = tool_call.get("name", "unknown")
        args = tool_call.get("args", {})
        tool_id = tool_call.get("id")

        # Deduplicate tool calls
        if tool_id and tool_id in self.emitted_tool_calls:
            return

        if tool_id:
            self.emitted_tool_calls.add(tool_id)

        # Skip memory tools
        if self._is_memory_tool(tool_name, args):
            return

        logger.info(f"Real-time tool call: {tool_name} with args: {args}")

        # Check if this is a run_in_vscode_terminal tool call
        if tool_name == "run_in_vscode_terminal":
            command = args.get("command", "")
            logger.info(f"✅ LLM requested to run command in VSCode terminal: {command}")
            await self.event_callback(
                "run_in_terminal", {"command": command, "cwd": str(self.session.workspace_path)}
            )
            return

        # Check if this is a stream_write_file tool call
        if tool_name == "stream_write_file":
            file_path = args.get("file_path", "")
            content = args.get("content", "")
            logger.info(f"✅ LLM requested streaming file write: {file_path}")

            # Send start event
            await self.event_callback(
                "stream_file_start",
                {"file_path": file_path, "workspace_path": str(self.session.workspace_path)},
            )

            # Stream content character by character
            accumulated = ""
            for char in content:
                accumulated += char
                await self.event_callback(
                    "stream_file_char",
                    {"file_path": file_path, "char": char, "content": accumulated},
                )
                await asyncio.sleep(0.02)

            # Send completion event
            await self.event_callback(
                "stream_file_complete",
                {
                    "file_path": file_path,
                    "content": content,
                    "workspace_path": str(self.session.workspace_path),
                },
            )
            return

        # Regular tool call
        await self.event_callback("tool_call_start", {"tool_name": tool_name, "args": args})

        if tool_name in self.FILE_TOOL_OPERATIONS:
            await self.event_callback(
                "file_operation_start",
                {
                    "operation": self.FILE_TOOL_OPERATIONS[tool_name],
                    "file": args.get("file_path") or args.get("path"),
                },
            )

    def _is_long_running_command(self, command: str) -> bool:
        """Check if a command is likely to be long-running."""
        long_running_patterns = [
            "npm start",
            "npm run dev",
            "yarn start",
            "yarn dev",
            "python -m",
            "flask run",
            "django runserver",
            "uvicorn",
            "gunicorn",
            "node server",
            "nodemon",
            "webpack --watch",
            "tsc --watch",
            "jest --watch",
        ]
        command_lower = command.lower()
        return any(pattern in command_lower for pattern in long_running_patterns)

    async def _stream_tokens(self, text: str, current_total: str = "") -> None:
        """Stream tokens for response text word-by-word."""
        # Split by words but keep whitespace to preserve formatting
        import re

        words = re.split(r"(\s+)", text)
        accumulated = current_total

        for word in words:
            if not word:
                continue

            accumulated += word
            await self.event_callback("response_token", {"chunk": word, "content": accumulated})
            # Delay for visual effect
            await asyncio.sleep(0.01)

    def _stringify_tool_content(self, content: Any) -> str:
        """Convert tool message content to string."""
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "\n".join(
                item.get("text", "") if isinstance(item, dict) else str(item) for item in content
            )
        if isinstance(content, dict):
            stdout = content.get("stdout") or content.get("output")
            stderr = content.get("stderr")
            if stdout and stderr:
                return f"{stdout}\n[stderr]\n{stderr}"
            if stdout:
                return stdout
            if stderr:
                return stderr
            return json.dumps(content, indent=2)
        return str(content)

    def _format_tool_description(self, tool_name: str, tool_args: dict[str, Any]) -> str:
        """Create human-readable description for tool approval."""
        if tool_name == "shell":
            command = tool_args.get("command", "")
            return f"Shell Command: `{command}`\nWorking Directory: `{self.session.workspace_path}`"
        return f"Tool: {tool_name}\nArgs: {json.dumps(tool_args, indent=2)}"


class SessionManager:
    """Manage agent sessions."""

    def __init__(self):
        self.sessions: dict[str, AgentSession] = {}

    def create_session(
        self, workspace_path: str, agent_id: str, mode: AgentMode, auto_approve: bool
    ) -> AgentSession:
        """Create new agent session."""
        session_id = str(uuid.uuid4())
        workspace = Path(workspace_path).resolve()

        # Change to workspace
        os.chdir(workspace)

        # Create agent based on mode
        if mode == AgentMode.AUTONOMOUS:
            agent = self._create_autonomous_agent(workspace, agent_id)
        else:
            agent = self._create_multiagent(workspace, agent_id, auto_approve)

        # Create session
        session = AgentSession(
            session_id=session_id,
            agent=agent,
            agent_id=agent_id,
            workspace_path=workspace,
            mode=mode,
            status=SessionStatus.ACTIVE,
            auto_approve=auto_approve,
        )

        self.sessions[session_id] = session
        logger.info(f"Created session {session_id} in mode {mode.value}")

        return session

    def get_session(self, session_id: str) -> AgentSession:
        """Get session or raise error."""
        session = self.sessions.get(session_id)
        if not session:
            raise HTTPException(status_code=404, detail="Session not found")
        return session

    def list_sessions(self) -> list[AgentSession]:
        """List all sessions."""
        return list(self.sessions.values())

    def delete_session(self, session_id: str):
        """Delete session."""
        if session_id in self.sessions:
            self.sessions[session_id].cancel()
            del self.sessions[session_id]
            logger.info(f"Deleted session {session_id}")

    def _create_autonomous_agent(self, workspace: Path, agent_id: str):
        """Create autonomous agent."""
        try:
            from .simple_autonomous import create_simple_autonomous_session

            session_data = create_simple_autonomous_session(str(workspace), agent_id)
            if not session_data:
                raise ValueError("Failed to create autonomous agent")
            return session_data.get("agent")
        except Exception as e:
            logger.error(f"Error creating autonomous agent: {e}")
            raise HTTPException(status_code=500, detail=str(e))

    def _create_multiagent(self, workspace: Path, agent_id: str, auto_approve: bool):
        """Create multi-agent with subagent support."""
        from deepagents import create_deep_agent
        from deepagents.backends import CompositeBackend
        from deepagents.backends.filesystem import FilesystemBackend

        from .config import create_model
        from .tools import http_request, tavily_client, web_search

        # Set up backends
        workspace_backend = FilesystemBackend()

        agent_dir = Path.home() / ".deepagents" / agent_id
        agent_dir.mkdir(parents=True, exist_ok=True)
        long_term_backend = FilesystemBackend(root_dir=agent_dir, virtual_mode=True)

        backend = CompositeBackend(
            default=workspace_backend, routes={"/memories/": long_term_backend}
        )

        shell_middleware = ResumableShellToolMiddleware(
            workspace_root=str(workspace),
            execution_policy=HostExecutionPolicy(termination_timeout=10.0),
        )

        # Tools
        tools = [http_request]
        if tavily_client is not None:
            tools.append(web_search)

        # System prompt
        system_prompt = f"""You are CodePilot, an expert AI programming assistant embedded in an IDE.
        You are designed to be a high-performance, autonomous coding agent that solves complex tasks with precision.

        WORKSPACE CONFIGURATION:
        - Working Directory: `{workspace}`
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
        1. **Read First:** Always read a file before editing to ensure you don't break existing context.
        2. **Precise Edits:**
           - Use `replace_in_file` for modifying existing code blocks. Ensure the target text is UNIQUE.
           - Use `insert_code` for adding new functions/classes. Insert at the end of the file or after imports.
           - **AVOID** `stream_write_file` for small changes to large files, as it risks hallucinating duplicates.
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

        interrupt_on = {} if auto_approve else None

        try:
            model = create_model()

            deepagent_middleware = [
                shell_middleware,
                TodoListMiddleware(),
                FilesystemMiddleware(backend=backend),
                SubAgentMiddleware(
                    default_model=model,
                    default_tools=tools,
                    subagents=[],
                    task_description="Launch an ephemeral general-purpose subagent for complex parallel work. Always specify subagent_type='general-purpose'.",
                    default_middleware=[
                        ResumableShellToolMiddleware(
                            workspace_root=str(workspace),
                            execution_policy=HostExecutionPolicy(termination_timeout=10.0),
                        ),
                        TodoListMiddleware(),
                        FilesystemMiddleware(backend=backend),
                        SummarizationMiddleware(
                            model=model,
                            max_tokens_before_summary=170000,
                            messages_to_keep=6,
                        ),
                        AnthropicPromptCachingMiddleware(unsupported_model_behavior="ignore"),
                        PatchToolCallsMiddleware(),
                    ],
                    default_interrupt_on=interrupt_on,
                    general_purpose_agent=True,
                ),
                SummarizationMiddleware(
                    model=model,
                    max_tokens_before_summary=170000,
                    messages_to_keep=6,
                ),
                AnthropicPromptCachingMiddleware(unsupported_model_behavior="ignore"),
                PatchToolCallsMiddleware(),
            ]

            if interrupt_on is not None:
                deepagent_middleware.append(HumanInTheLoopMiddleware(interrupt_on=interrupt_on))

            agent = create_deep_agent(
                model=model,
                tools=tools,
                system_prompt=system_prompt,
                backend=backend,
                middleware=deepagent_middleware,
                interrupt_on=interrupt_on,
            ).with_config({"recursion_limit": config.recursion_limit})

            return agent
        except Exception as e:
            logger.error(f"Error creating agent: {e}")
            raise


# ============================================================================
# WEBSOCKET STREAMING
# ============================================================================


def extract_tool_output(messages: list[Any]) -> str | None:
    """Extract command/tool output from agent messages."""
    for msg in messages:
        if isinstance(msg, ToolMessage):
            content = getattr(msg, "content", None)
            if content is None:
                continue
            if isinstance(content, str):
                return content
            if isinstance(content, list):
                return "\n".join(
                    item.get("text", "") if isinstance(item, dict) else str(item)
                    for item in content
                )
            if isinstance(content, dict):
                stdout = content.get("stdout") or content.get("output")
                stderr = content.get("stderr")
                if stdout and stderr:
                    return f"{stdout}\n[stderr]\n{stderr}"
                if stdout:
                    return stdout
                if stderr:
                    return stderr
                return json.dumps(content, indent=2)
    return None


class WebSocketStreamer:
    """Handle WebSocket streaming with detailed events and approvals."""

    def __init__(self, websocket: WebSocket, session: AgentSession):
        self.websocket = websocket
        self.session = session
        self.executor = StreamingAgentExecutor(session, self._send_event)

    async def stream_execution(self, message: str) -> bool:
        """Execute request and stream events. Returns False if disconnected."""
        try:
            # Execute agent with streaming
            result = await self.executor.execute_streaming(message)

            # Send final result if not already sent
            if result and not self.executor.session.pending_approval:
                # Check if we already sent chat_complete
                pass

            return True

        except WebSocketDisconnect:
            logger.info("WebSocket disconnected by client during execution")
            return False
        except asyncio.CancelledError:
            logger.info("Streaming execution cancelled")
            return False
        except Exception as e:
            logger.error(f"Error in stream_execution: {e}", exc_info=True)
            try:
                await self._send_event("error", {"message": str(e)})
                return True
            except (WebSocketDisconnect, RuntimeError):
                logger.warning("Could not send error event - WebSocket disconnected")
                return False

    async def handle_approval(self, decision: str):
        """Handle approval decision from client."""
        try:
            if decision not in {"approve", "reject"}:
                await self._send_event(
                    "approval_result",
                    {"status": "error", "message": f"Unknown decision: {decision}"},
                )
                return

            if decision == "reject":
                if self.session.pending_approval:
                    hitl_response = {"type": "reject", "message": "User rejected the command"}
                    config_dict = {"configurable": {"thread_id": self.session.session_id}}
                    loop = asyncio.get_event_loop()
                    await loop.run_in_executor(
                        None,
                        lambda: self.session.agent.invoke(
                            Command(resume=hitl_response), config=config_dict
                        ),
                    )
                    self.session.pending_approval = None
                self.session.cancel()
                await self._send_event(
                    "approval_result", {"status": "rejected", "session_cancelled": True}
                )
                return

            # Approve path
            pending = self.session.pending_approval
            if not pending:
                await self._send_event(
                    "approval_result", {"status": "error", "message": "No pending approval"}
                )
                return

            hitl_response = {"type": "approve"}
            config_dict = {"configurable": {"thread_id": self.session.session_id}}

            loop = asyncio.get_event_loop()
            result = await loop.run_in_executor(
                None,
                lambda: self.session.agent.invoke(
                    Command(resume=hitl_response), config=config_dict
                ),
            )

            self.session.pending_approval = None

            messages = result.get("messages", [])
            tool_output = extract_tool_output(messages)
            response_text = (
                ResponseParser.extract_content(messages[-1] if messages else None)
                or "Command executed"
            )

            if tool_output:
                await self._send_event(
                    "command_output", {"output": tool_output, "status": "complete"}
                )

            await self._send_event(
                "chat_complete",
                {
                    "response": response_text,
                    "tool_output": tool_output,
                    "needs_approval": False,
                    "status": "success",
                },
            )

            await self._send_event(
                "approval_result", {"status": "approved", "response": response_text}
            )

        except Exception as e:
            logger.error(f"Error handling approval: {e}", exc_info=True)
            self.session.pending_approval = None
            await self._send_event("approval_result", {"status": "error", "message": str(e)})

    async def _send_event(self, event_type: str, data: dict[str, Any]):
        """Send WebSocket event."""
        try:
            await self.websocket.send_json(
                {"type": event_type, "data": data, "timestamp": datetime.now().isoformat()}
            )
        except (RuntimeError, WebSocketDisconnect) as e:
            logger.warning(f"WebSocket disconnected while sending event {event_type}: {e}")
            # Stop further execution if possible, or just log
            raise WebSocketDisconnect() from e
        except Exception as e:
            logger.error(f"Error sending event {event_type}: {e}")


# ============================================================================
# FASTAPI APPLICATION
# ============================================================================

app = FastAPI(
    title="DeepAgents API",
    version="2.0.0",
    description="Clean, production-ready agent orchestration API",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Global session manager
session_manager = SessionManager()


# Dependency
def get_session_manager() -> SessionManager:
    return session_manager


# ============================================================================
# API ENDPOINTS
# ============================================================================


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    return {
        "status": "healthy",
        "active_sessions": len(session_manager.sessions),
        "config": {
            "max_history": config.max_conversation_history,
            "agent_timeout": config.agent_timeout,
        },
    }


@app.post("/sessions", response_model=SessionResponse)
async def create_session(
    request: CreateSessionRequest, manager: SessionManager = Depends(get_session_manager)
):
    """Create new agent session."""
    try:
        session = manager.create_session(
            workspace_path=request.workspace_path,
            agent_id=request.agent_id or "default",
            mode=request.mode,
            auto_approve=request.auto_approve,
        )

        return SessionResponse(
            session_id=session.session_id,
            agent_id=session.agent_id,
            mode=session.mode.value,
            status=session.status.value,
        )
    except Exception as e:
        logger.error(f"Session creation error: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/sessions")
async def list_sessions(manager: SessionManager = Depends(get_session_manager)):
    """List all active sessions."""
    return {"sessions": [s.to_dict() for s in manager.list_sessions()]}


@app.post("/sessions/{session_id}/chat")
async def chat(
    session_id: str, request: ChatRequest, manager: SessionManager = Depends(get_session_manager)
):
    """Send message to agent."""
    session = manager.get_session(session_id)

    if not session.is_active():
        raise HTTPException(status_code=400, detail="Session is not active")

    # Execute
    executor = AgentExecutor(session)
    result = await executor.execute(request.message)

    changes = result.get("file_changes", [])

    return {
        "response": result["response"],
        "needs_approval": result.get("needs_approval", False),
        "approval_details": result.get("approval_details"),
        "file_changes": [
            {"file": c.path, "type": c.change_type.value, "diff": c.diff} for c in changes
        ],
    }


@app.post("/sessions/{session_id}/approve")
async def approve(
    session_id: str,
    request: ApprovalRequest,
    manager: SessionManager = Depends(get_session_manager),
):
    """Approve or reject pending action."""
    session = manager.get_session(session_id)

    if request.decision == "reject":
        if session.pending_approval:
            hitl_response = {"type": "reject", "message": "User rejected the command"}
            config_dict = {"configurable": {"thread_id": session.session_id}}
            loop = asyncio.get_event_loop()
            await loop.run_in_executor(
                None,
                lambda: session.agent.invoke(Command(resume=hitl_response), config=config_dict),
            )
            session.pending_approval = None
        session.cancel()
        return {"status": "rejected", "session_cancelled": True}

    if not session.pending_approval:
        raise HTTPException(status_code=400, detail="No pending approval")

    hitl_response = {"type": "approve"}
    config_dict = {"configurable": {"thread_id": session.session_id}}

    try:
        loop = asyncio.get_event_loop()
        result = await loop.run_in_executor(
            None, lambda: session.agent.invoke(Command(resume=hitl_response), config=config_dict)
        )

        session.pending_approval = None

        messages = result.get("messages", [])
        tool_output = extract_tool_output(messages)
        response_text = (
            ResponseParser.extract_content(messages[-1] if messages else None) or "Command executed"
        )

        return {
            "status": "approved",
            "response": response_text,
            "tool_output": tool_output,
            "result": result,
        }
    except Exception as e:
        logger.error(f"Error resuming after approval: {e}", exc_info=True)
        session.pending_approval = None
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/sessions/{session_id}")
async def delete_session(session_id: str, manager: SessionManager = Depends(get_session_manager)):
    """Delete session."""
    manager.delete_session(session_id)
    return {"status": "deleted"}


@app.websocket("/ws/{session_id}")
async def websocket_endpoint(
    websocket: WebSocket, session_id: str, manager: SessionManager = Depends(get_session_manager)
):
    """WebSocket endpoint for real-time streaming."""
    await websocket.accept()

    try:
        session = manager.get_session(session_id)
        streamer = WebSocketStreamer(websocket, session)

        while True:
            data = await websocket.receive_json()

            if data.get("type") == "chat":
                if not await streamer.stream_execution(data.get("message", "")):
                    break
            elif data.get("type") == "approve":
                await streamer.handle_approval(data.get("decision", "reject"))
            elif data.get("type") == "ping":
                await websocket.send_json({"type": "pong"})

    except WebSocketDisconnect:
        logger.info(f"WebSocket disconnected: {session_id}")
    except Exception as e:
        logger.error(f"WebSocket error: {e}", exc_info=True)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=config.host, port=config.port, reload=True)
