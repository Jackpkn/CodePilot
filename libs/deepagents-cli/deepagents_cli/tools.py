"""Custom tools for the CLI agent."""

import os
from typing import Any, Literal

import requests
from tavily import TavilyClient

# Initialize Tavily client if API key is available
tavily_client = (
    TavilyClient(api_key=os.environ.get("TAVILY_API_KEY"))
    if os.environ.get("TAVILY_API_KEY")
    else None
)


def http_request(
    url: str,
    method: str = "GET",
    headers: dict[str, str] = None,
    data: str | dict = None,
    params: dict[str, str] = None,
    timeout: int = 30,
) -> dict[str, Any]:
    """Make HTTP requests to APIs and web services.

    Args:
        url: Target URL
        method: HTTP method (GET, POST, PUT, DELETE, etc.)
        headers: HTTP headers to include
        data: Request body data (string or dict)
        params: URL query parameters
        timeout: Request timeout in seconds

    Returns:
        Dictionary with response data including status, headers, and content
    """
    try:
        kwargs = {"url": url, "method": method.upper(), "timeout": timeout}

        if headers:
            kwargs["headers"] = headers
        if params:
            kwargs["params"] = params
        if data:
            if isinstance(data, dict):
                kwargs["json"] = data
            else:
                kwargs["data"] = data

        response = requests.request(**kwargs)

        try:
            content = response.json()
        except:
            content = response.text

        return {
            "success": response.status_code < 400,
            "status_code": response.status_code,
            "headers": dict(response.headers),
            "content": content,
            "url": response.url,
        }

    except requests.exceptions.Timeout:
        return {
            "success": False,
            "status_code": 0,
            "headers": {},
            "content": f"Request timed out after {timeout} seconds",
            "url": url,
        }
    except requests.exceptions.RequestException as e:
        return {
            "success": False,
            "status_code": 0,
            "headers": {},
            "content": f"Request error: {e!s}",
            "url": url,
        }
    except Exception as e:
        return {
            "success": False,
            "status_code": 0,
            "headers": {},
            "content": f"Error making request: {e!s}",
            "url": url,
        }


def web_search(
    query: str,
    max_results: int = 5,
    topic: Literal["general", "news", "finance"] = "general",
    include_raw_content: bool = False,
):
    """Search the web using Tavily for current information and documentation.

    This tool searches the web and returns relevant results. After receiving results,
    you MUST synthesize the information into a natural, helpful response for the user.

    Args:
        query: The search query (be specific and detailed)
        max_results: Number of results to return (default: 5)
        topic: Search topic type - "general" for most queries, "news" for current events
        include_raw_content: Include full page content (warning: uses more tokens)

    Returns:
        Dictionary containing:
        - results: List of search results, each with:
            - title: Page title
            - url: Page URL
            - content: Relevant excerpt from the page
            - score: Relevance score (0-1)
        - query: The original search query

    IMPORTANT: After using this tool:
    1. Read through the 'content' field of each result
    2. Extract relevant information that answers the user's question
    3. Synthesize this into a clear, natural language response
    4. Cite sources by mentioning the page titles or URLs
    5. NEVER show the raw JSON to the user - always provide a formatted response
    """
    if tavily_client is None:
        return {
            "error": "Tavily API key not configured. Please set TAVILY_API_KEY environment variable.",
            "query": query,
        }

    try:
        search_docs = tavily_client.search(
            query,
            max_results=max_results,
            include_raw_content=include_raw_content,
            topic=topic,
        )
        return search_docs
    except Exception as e:
        return {"error": f"Web search error: {e!s}", "query": query}


def run_in_vscode_terminal(command: str) -> str:
    """Run a command in VSCode's integrated terminal (visible to user).
    
    Use this tool when you need to:
    - Start development servers (npm start, npm run dev, python manage.py runserver, etc.)
    - Run long-running processes that the user needs to see and interact with
    - Execute commands where the user should see live output
    
    The command will run in VSCode's terminal panel where the user can see it.
    
    Args:
        command: The shell command to execute in VSCode terminal
        
    Returns:
        Confirmation that the command was sent to VSCode terminal
    """
    # This is a special tool that gets intercepted by the frontend
    # The actual execution happens in VSCode, not here
    return f"Command '{command}' will be executed in VSCode terminal"


def stream_write_file(file_path: str, content: str) -> str:
    """Write content to a file with streaming visualization in VSCode.
    
    This tool writes file content character-by-character so the user can see
    the code being written in real-time, like watching someone type.
    
    Use this instead of write_file when you want to show the user your thought
    process and let them see the code being created.
    
    Args:
        file_path: Path to the file to write (relative to workspace)
        content: The complete content to write to the file
        
    Returns:
        Confirmation that the file was written with streaming
    """
    # This is intercepted by the frontend for streaming visualization
    return f"File '{file_path}' will be written with streaming visualization"


def replace_in_file(file_path: str, target: str, replacement: str) -> str:
    """Replace a specific block of text in a file with new content.
    
    Use this tool for surgical edits to avoid overwriting large files.
    The target text must match EXACTLY (including whitespace) and be UNIQUE in the file.
    
    Args:
        file_path: Path to the file to modify
        target: The exact text block to replace
        replacement: The new text to insert
        
    Returns:
        Status message indicating success or failure reason
    """
    try:
        # Normalize path
        if not os.path.isabs(file_path):
            # We assume the agent is running in the correct CWD or provides absolute paths
            file_path = os.path.abspath(file_path)
            
        if not os.path.exists(file_path):
            return f"Error: File '{file_path}' not found."
            
        with open(file_path, 'r', encoding='utf-8') as f:
            content = f.read()
            
        count = content.count(target)
        
        if count == 0:
            return "Error: Target text not found in file. Please ensure exact match including whitespace."
        
        if count > 1:
            return f"Error: Target text found {count} times. Please provide more context to make it unique."
            
        new_content = content.replace(target, replacement)
        
        with open(file_path, 'w', encoding='utf-8') as f:
            f.write(new_content)
            
        return f"Successfully replaced text in '{file_path}'."
        
    except Exception as e:
        return f"Error modifying file: {str(e)}"


def insert_code(file_path: str, content: str, line_number: int) -> str:
    """Insert code into a file after a specific line number.
    
    Use this tool to append new functions or classes without rewriting the file.
    
    Args:
        file_path: Path to the file
        content: The code to insert
        line_number: The line number to insert AFTER (1-based). Use 0 to insert at the very beginning.
        
    Returns:
        Status message
    """
    try:
        # Normalize path
        if not os.path.isabs(file_path):
            file_path = os.path.abspath(file_path)
            
        if not os.path.exists(file_path):
            return f"Error: File '{file_path}' not found."
            
        with open(file_path, 'r', encoding='utf-8') as f:
            lines = f.readlines()
            
        if line_number < 0 or line_number > len(lines):
            return f"Error: Line number {line_number} is out of bounds (file has {len(lines)} lines)."
            
        # Ensure content ends with newline if needed
        if not content.endswith('\n'):
            content += '\n'
            
        # Insert
        if line_number == 0:
            lines.insert(0, content)
        else:
            # Check if we need to add a newline to the previous line
            if not lines[line_number - 1].endswith('\n'):
                lines[line_number - 1] += '\n'
            lines.insert(line_number, content)
            
        with open(file_path, 'w', encoding='utf-8') as f:
            f.writelines(lines)
            
        return f"Successfully inserted code into '{file_path}' after line {line_number}."
        
    except Exception as e:
        return f"Error inserting code: {str(e)}"
