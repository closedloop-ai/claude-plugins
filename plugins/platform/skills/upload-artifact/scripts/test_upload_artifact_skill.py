"""Pin the upload prompt's configured-mode and unavailable-tool contract."""

from pathlib import Path


SKILL = Path(__file__).resolve().parent.parent / "SKILL.md"


def test_availability_guard_precedes_credentials_and_upload_steps() -> None:
    content = SKILL.read_text()
    guard = content.index("### Step 0: Check Prerequisites")
    assert guard < content.index("### Step 1:") < content.index("### Step 2a:")
    prerequisites = content[guard:content.index("### Step 1:")]
    assert "mcp__closedloop__list-projects" in prerequisites
    assert "Do not call an unavailable MCP tool" in prerequisites
    assert "Do not ask for project, file, title, or type" in prerequisites


def test_mode_table_covers_partial_script_credentials_without_mcp() -> None:
    content = SKILL.read_text()
    assert "| Both present | Either | Script mode |" in content
    assert "| Either missing | Available | MCP fallback |" in content
    assert "| Either missing | Unavailable | Stop |" in content
    assert "**If either variable is missing and the MCP tool is available**" in content
    assert "**If either variable is missing and the MCP tool is unavailable**" in content


def test_unconfigured_message_preserves_environment_only_credentials() -> None:
    content = SKILL.read_text()
    message = content.split("> **Artifact Upload — Coming Soon**", 1)[1].split("### Step 1:", 1)[0]
    assert "CLOSEDLOOP_API_KEY" in message
    assert "NEXT_PUBLIC_MCP_SERVER_URL" in message
    assert "current shell environment" in message
    assert "Claude Code settings" in message
    assert ".env.local" not in message
    assert "Do not read, source, or" in content
