# Background technology

A schedule for contracts to build on this starter. It names the code and
tools that stay with their owner, so the client knows what they own and what
they get a license to. Attach it to the contract or the offer before the work
starts, and fill in the two fields in braces. Use the commit you've pushed,
so the client can see the code as it stood.

If you aren't the copyright holder, don't use this schedule. List the starter
in your contract as third-party open source under the Apache License 2.0
instead.

## The schedule

In this schedule, "we" means Wenchao Gou, and "you" means {{client}}.

1. Background technology means the following, as published at
   https://github.com/ChrisShips/readonly-mcp-starter at commit {{commit}} or
   before, and later versions we publish outside this project.
   - The MCP server core in `src/core/`: tool definitions with their read and
     write rules, roles, audit logging, error handling, write confirmations,
     the guarded client for the connected system, input checks, API key
     checks, and the HTTP and stdio entries.
   - Per-user sign-in in `src/core/oauth/`: the OAuth server for MCP clients,
     backed by the connected system's own sign-in, and its token store.
   - The in-product assistant in `src/agent/`: the tool-calling loop, the
     connection that runs an MCP server's tools as one person, and the
     connection to Claude.
   - The eval runner in `src/eval/`: the test case format, the grading, the
     cost accounting and the command that runs them.
   - The scripts in `scripts/`, the helpdesk example in `src/example/`, the
     tests in `test/`, and the templates and checklists in `docs/`.
   - Our methods, checklists and know-how for building, testing, deploying
     and listing MCP servers and in-product assistants.
2. We keep the background technology. It isn't assigned to you, even where a
   deliverable includes it or is built on it.
3. You may use, copy, change and share the background technology in your
   deliverables under the Apache License 2.0, the license it's published
   under. That license is free and has no end date, and it doesn't end with
   this contract. Nothing in this contract narrows it.
4. Everything else written for you in this project is yours once you've paid
   for the milestone it comes in. That includes the code for your system, its
   settings, your test cases, your directory listing material and your
   handoff document.
5. We may keep using and changing the background technology, and use it in
   work for others. We'll never put your code, your data or your
   confidential information into it.
