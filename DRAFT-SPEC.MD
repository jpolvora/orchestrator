new projeto: Orchestrator v. 0.0.1

draft

the goal is crate a complete service infrastructure to run in a homelab machine to serve an API/services/agents/mcp servers that clients connect to it (web ui and terminal) to manage projects and backlog - specs, run implementations etc. It will have a protocol HTTP/Sockets to realtime messaging from client (tui/web browser) -> orchestrator (the homelab service) -> agents host (the workers)

clients:
- primarly a web client http/web that connects to the orchestrator and shows the options, dashboards, etc
- mcp server which client agents (opencode, agy, curosr/grok ci) can query/manage tasks/projects/dispatches
- roadmap: terminal client ui (tui)

main orchestrator:
  the core that provides services between clients and workers

workers:
  they run in any machine, tvboxes, old pcs (linux) and receive tasks commands to execute jobs using third party agents - like opencode/agy/claude/codex/deepseek harness/etc though its cli - execute dispatches tasks by the orchestrator and handoff results to orchestrator

  
The goal is to provide a infrastructure and workers to implement parallel tasks coordinated by the core.