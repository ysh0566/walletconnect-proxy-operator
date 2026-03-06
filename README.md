# walletconnect proxy service (TypeScript)

该服务实现两类 WalletConnect 角色：

1. 启动时作为 dApp，展示控制台二维码，让你用主钱包扫码连接（作为签名授权来源）。
2. 运行中作为 Wallet，连接其他 dApp 的 `wc:` 登录链接，并把签名请求转发给主钱包确认。

## 1. 安装与启动

```bash
cp .env.example .env
# 编辑 .env，填入 WC_PROJECT_ID
npm install
npm run dev
```

必须配置：

- `WC_PROJECT_ID`: WalletConnect Cloud 的 project id

可选配置：

- `PORT`: API 端口，默认 `3000`
- `SOURCE_CHAIN_ID`: 启动时连接主钱包要求的链，默认 `eip155:1`

## 2. 启动后流程

- 首次启动会打印二维码，使用主钱包扫码并确认连接。
- 服务会持久化主钱包会话，重启时优先复用，不需要每次重新扫码。
- 本地会话状态文件在 `.data/owner-session.json`。
- WalletConnect 会话数据库在 `.data/wc-owner.db` 和 `.data/wc-wallet.db`，用于重启恢复主钱包与目标 dApp 会话。
- 若钱包主动断开或会话过期，服务会自动回到扫码登录流程。

## 3. 连接目标 dApp

调用接口：

```bash
curl -X POST http://localhost:3000/connect-target \
  -H 'content-type: application/json' \
  -d '{"uri":"wc:xxxx@2?relay-protocol=irn&symKey=..."}'
```

也支持传 `walletconnect://wc?uri=...` 形式，服务会自动解码。

成功后接口会阻塞等待该次连接对应的 `session_proposal`，并返回目标网站信息，例如：

```json
{
  "ok": true,
  "message": "Target dApp connected and session approved.",
  "dapp": {
    "name": "Uniswap",
    "url": "https://app.uniswap.org",
    "description": "Swap tokens",
    "icons": ["https://..."],
    "pairingTopic": "xxxx",
    "proposalId": 123456789
  }
}
```

## 4. 签名转发行为

- 当目标 dApp 发起 `personal_sign` / `eth_signTypedData_v4` 等请求时，
- 服务会把原始 RPC 请求转发到“启动时连接的主钱包”会话，
- 主钱包确认后，把签名结果回传给目标 dApp。

## 5. 健康检查

```bash
curl http://localhost:3000/health
```

返回主钱包是否已连接。

## 6. 查看已恢复的目标 dApp 会话

```bash
curl http://localhost:3000/target-sessions
```

可查看当前服务进程中已恢复/活跃的目标 dApp 会话列表。
