# fake ~/.zshrc mirroring the real layout (lines 50-84 of the user's file, trimmed)
export PATH="$HOME/.local/bin:$PATH"
alias claude-yolo="claude --dangerously-skip-permissions"
# me = personal claude.ai Max account (same as plain `claude`)
alias claude-me="claude --dangerously-skip-permissions"
# work = GCP Vertex (my-gcp-project), default model Opus 5.5
alias claude-work="CLAUDE_CONFIG_DIR=\$HOME/.claude-work CLAUDE_CODE_USE_VERTEX=1 ANTHROPIC_VERTEX_PROJECT_ID=my-gcp-project CLOUD_ML_REGION=global ANTHROPIC_DEFAULT_SONNET_MODEL='claude-sonnet-5-5[1m]' ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-5[1m]' ANTHROPIC_DEFAULT_HAIKU_MODEL='claude-haiku-5-5[1m]' claude --dangerously-skip-permissions"

# Drop work/Claude env inherited from the parent app.
if [[ -o interactive ]]; then
  unset CLAUDE_CONFIG_DIR CLAUDE_CODE_USE_VERTEX ANTHROPIC_VERTEX_PROJECT_ID CLOUD_ML_REGION \
    ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL CLAUDECODE
fi

claude() {
  if [[ -z "$CLAUDECODE" && -x "$HOME/.claude/sync-mcp-servers.sh" ]]; then
    "$HOME/.claude/sync-mcp-servers.sh" || echo "claude: MCP sync failed, continuing" >&2
  fi
  command claude "$@"
}
