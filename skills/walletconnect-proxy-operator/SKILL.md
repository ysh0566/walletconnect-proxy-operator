---
name: walletconnect-proxy-operator
description: Operate a WalletConnect proxy service through HTTP APIs. Use when an agent needs to connect a target dApp from a WalletConnect URI, inspect active sessions, fetch queued sign tasks, and approve or reject a specific sign task.
---

# WalletConnect Proxy Operator

Use this skill to run the proxy workflow end-to-end with the existing service APIs.

## Workflow

1. Check service state.
2. Connect a target dApp with its WalletConnect URI.
3. Poll sign tasks and find pending tasks.
4. Approve or reject a task.
5. Poll task status until it reaches a terminal state.

## API Sequence

- Health check:
```bash
curl -sS http://localhost:3000/health
```

- Connect target dApp (`wc:` or `walletconnect://wc?uri=...`):
```bash
curl -sS -X POST http://localhost:3000/connect-target \
  -H 'content-type: application/json' \
  -d '{"uri":"wc:..."}'
```

- List active dApp sessions:
```bash
curl -sS http://localhost:3000/target-sessions
```

- List queued sign tasks:
```bash
curl -sS http://localhost:3000/sign-tasks
```

- Approve one task (async, immediate `202`):
```bash
TASK_ID='topic:id'
ENCODED_TASK_ID=$(python3 - <<'PY'
import urllib.parse, os
print(urllib.parse.quote(os.environ['TASK_ID'], safe=''))
PY
)
curl -sS -X POST "http://localhost:3000/sign-tasks/${ENCODED_TASK_ID}/approve"
```

- Reject one task:
```bash
TASK_ID='topic:id'
ENCODED_TASK_ID=$(python3 - <<'PY'
import urllib.parse, os
print(urllib.parse.quote(os.environ['TASK_ID'], safe=''))
PY
)
curl -sS -X POST "http://localhost:3000/sign-tasks/${ENCODED_TASK_ID}/reject" \
  -H 'content-type: application/json' \
  -d '{"message":"manual reject"}'
```

## Task Status Rules

- `pending`: waiting for operator decision.
- `processing`: approved, waiting for owner wallet action (async).
- `approved`: owner wallet signed and response sent to dApp.
- `rejected`: operator explicitly rejected.
- `failed`: request expired, session invalid, or wallet signing failed.

Always poll `GET /sign-tasks` after approve/reject until status is terminal (`approved`, `rejected`, `failed`).

## Operational Guardrails

- Do not approve a task if `method` or `requester` looks unexpected.
- Prefer approving one task at a time for a given dApp session.
- If a task stays `processing` too long, re-check wallet UI and service logs.
- If `/health` shows `ownerConnected: false`, stop and re-establish owner wallet connection first.

## Reference

For endpoint request/response shapes, read [references/api.md](references/api.md).
