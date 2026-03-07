# WalletConnect Proxy API Reference

Base URL: `http://localhost:3000`

## `GET /health`
Returns service health and owner connection status.

Example fields:
- `ok`: boolean
- `ownerConnected`: boolean
- `ownerAccount`: string | null
- `targetSessionCount`: number

## `POST /connect-target`
Connects a target dApp and waits for proposal approval.

Request body:
```json
{ "uri": "wc:..." }
```

Response fields:
- `ok`: boolean
- `message`: string
- `dapp`: `{ name, url, description, icons, pairingTopic, proposalId }`

## `GET /target-sessions`
Lists active/restored dApp sessions.

Response fields:
- `ok`: boolean
- `count`: number
- `sessions[]`: `{ topic, expiry, peer: { name, url, description, icons } }`

## `GET /sign-tasks`
Lists queued sign tasks.

Response fields:
- `ok`: boolean
- `count`: number
- `pendingCount`: number
- `tasks[]`: `{ id, createdAt, status, topic, requestId, chainId, method, params, requester, resolvedAt, error }`

## `POST /sign-tasks/:taskId/approve`
Accepts a pending task and starts async processing.

Notes:
- Returns immediately (HTTP `202`).
- Task status changes from `pending` to `processing`, then terminal.

## `POST /sign-tasks/:taskId/reject`
Rejects a pending task and responds to dApp with rejection.

Optional body:
```json
{ "message": "manual reject" }
```

## Task ID Encoding
Task IDs contain `:` (format `topic:id`). URL-encode when used in path params.
