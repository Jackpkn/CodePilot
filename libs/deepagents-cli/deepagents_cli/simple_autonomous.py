"""Simple autonomous agent for testing."""

from pathlib import Path
from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend
from deepagents.backends.filesystem import FilesystemBackend
from .config import create_model
from .tools import http_request, tavily_client, web_search


def create_simple_autonomous_session(workspace_path: str, agent_id: str = "autonomous"):
    """Create a simple autonomous session using the proper autonomous agent."""
    
    try:
        # Import the proper autonomous agent function
        from .autonomous_agent import create_autonomous_session
        
        # Use the autonomous agent that doesn't have subagents
        result = create_autonomous_session(workspace_path, agent_id)
        print(f"Autonomous session created successfully: {type(result)}")
        return result
    except Exception as e:
        print(f"Error in create_simple_autonomous_session: {e}")
        import traceback
        traceback.print_exc()
        raise