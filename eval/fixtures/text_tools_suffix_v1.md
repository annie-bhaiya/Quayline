

## Tools

Choose only from the tools defined in the following JSON.

{TOOLS_JSON}

To call a tool, reply with exactly one block in this format and nothing else:
<tool_call>{"name": "<tool name>", "arguments": {<arguments as JSON>}}</tool_call>

Results of tool calls come back in a message that starts with [tool_result: <tool name>].
If you are not calling a tool, reply in plain text.
