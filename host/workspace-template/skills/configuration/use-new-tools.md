---
model: smart
---

# Work with newly installed tools

Another run changed the MCP servers or plugins and applied that with `config_reload`. That run still has its old tool set; you started afterwards, so you have the new one. The prompt of this run names the server (or plugin) and the task.

1. Call `tool_list`, filtered by the server's id. If none of its tools show up, don't try workarounds: look up the cause with `log_search` (`mcp: "<id>"`) and report it.
2. Do the task from the prompt with these tools, and nothing beyond it. If it is only a test, use a single harmless read-only call and change nothing.
3. Don't edit the configuration and don't call `config_reload`. Report what should be changed instead.

Your final text goes back to the calling run, not to the user: the tools you found (names), what you called, and the result or the exact error message.
