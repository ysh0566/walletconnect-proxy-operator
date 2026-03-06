import "dotenv/config";

import cors from "cors";
import express, { type Request, type Response } from "express";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Core } from "@walletconnect/core";
import { SignClient } from "@walletconnect/sign-client";
import type { SessionTypes } from "@walletconnect/types";
import { Web3Wallet } from "@walletconnect/web3wallet";
import qrcode from "qrcode-terminal";

// Run two independent WalletConnect roles (dapp-side + wallet-side) in one process.
// Disable global core reuse to prevent request/history listener collisions.
process.env.DISABLE_GLOBAL_CORE = "true";

type OwnerSessionState = {
  topic: string;
  account: string; // caip-10 account, e.g. eip155:1:0x...
  address: string; // evm address, e.g. 0x...
  chainId: string; // primary chain, e.g. eip155:1
  supportedChains: Set<string>;
};

type ConnectTargetRequest = {
  uri?: string;
};

type TargetDappInfo = {
  name: string;
  url: string;
  description: string;
  icons: string[];
  pairingTopic: string;
  proposalId: number;
};

type SignTaskStatus = "pending" | "processing" | "approved" | "rejected" | "failed";

type SignTask = {
  id: string;
  createdAt: string;
  status: SignTaskStatus;
  topic: string;
  requestId: number;
  chainId: string;
  method: string;
  params: unknown;
  requester: {
    name: string;
    url: string;
    icons: string[];
  } | null;
  resolvedAt?: string;
  error?: string;
};

const PORT = Number(process.env.PORT ?? 3000);
const PROJECT_ID = process.env.WC_PROJECT_ID;
const SOURCE_CHAIN_ID = process.env.SOURCE_CHAIN_ID ?? "eip155:1";
const OWNER_CHAIN_IDS =
  process.env.OWNER_CHAIN_IDS ??
  "eip155:1,eip155:10,eip155:56,eip155:137,eip155:42161,eip155:8453";
const CONNECT_TARGET_TIMEOUT_MS = 120_000;
const DATA_DIR = path.join(process.cwd(), ".data");
const OWNER_STATE_FILE = path.join(DATA_DIR, "owner-session.json");
const OWNER_DB_FILE = path.join(DATA_DIR, "wc-owner.db");
const WALLET_DB_FILE = path.join(DATA_DIR, "wc-wallet.db");

if (!PROJECT_ID) {
  throw new Error("Missing WC_PROJECT_ID in environment variables.");
}

const metadata = {
  name: "WalletConnect Proxy Service",
  description: "Proxy wallet for forwarding WalletConnect signatures",
  url: "https://localhost.walletconnect.proxy",
  icons: ["https://walletconnect.com/walletconnect-logo.png"],
};

const REQUIRED_METHODS = [
  "personal_sign",
  "eth_sign",
  "eth_signTypedData",
  "eth_signTypedData_v3",
  "eth_signTypedData_v4",
  "eth_sendTransaction",
  "eth_signTransaction",
  "eth_sendRawTransaction",
  "wallet_switchEthereumChain",
  "wallet_addEthereumChain",
];

const REQUIRED_EVENTS = ["accountsChanged", "chainChanged"];
const FORWARDABLE_METHODS = new Set([
  "personal_sign",
  "eth_sign",
  "eth_signTypedData",
  "eth_signTypedData_v3",
  "eth_signTypedData_v4",
  "eth_sendTransaction",
  "eth_signTransaction",
  "eth_sendRawTransaction",
]);

let ownerState: OwnerSessionState | null = null;
const pendingTargetInfoResolvers: Array<(info: TargetDappInfo) => void> = [];
const signTasks = new Map<string, SignTask>();

const serializeOwnerState = (state: OwnerSessionState) => ({
  topic: state.topic,
  account: state.account,
  address: state.address,
  chainId: state.chainId,
  supportedChains: Array.from(state.supportedChains),
});

const saveOwnerState = async (state: OwnerSessionState): Promise<void> => {
  await mkdir(path.dirname(OWNER_STATE_FILE), { recursive: true });
  await writeFile(OWNER_STATE_FILE, JSON.stringify(serializeOwnerState(state), null, 2), "utf-8");
};

const clearOwnerStateFile = async (): Promise<void> => {
  await rm(OWNER_STATE_FILE, { force: true });
};

const readPreferredOwnerTopic = async (): Promise<string | null> => {
  try {
    const raw = await readFile(OWNER_STATE_FILE, "utf-8");
    const parsed = JSON.parse(raw) as { topic?: string };
    return parsed.topic ?? null;
  } catch {
    return null;
  }
};

const normalizeWalletConnectUri = (rawUri: string): string => {
  const trimmed = rawUri.trim();

  if (trimmed.startsWith("wc:")) {
    return trimmed;
  }

  if (trimmed.includes("walletconnect://wc?uri=")) {
    const url = new URL(trimmed);
    const uri = url.searchParams.get("uri");
    if (!uri) {
      throw new Error("walletconnect:// URL missing uri parameter.");
    }
    return decodeURIComponent(uri);
  }

  throw new Error("Unsupported URI format. Expect wc:... or walletconnect://wc?uri=...");
};

const toTaskSummary = (task: SignTask) => ({
  id: task.id,
  createdAt: task.createdAt,
  status: task.status,
  topic: task.topic,
  requestId: task.requestId,
  chainId: task.chainId,
  method: task.method,
  params: task.params,
  requester: task.requester,
  resolvedAt: task.resolvedAt ?? null,
  error: task.error ?? null,
});

const extractOwnerAccount = (
  session: SessionTypes.Struct,
): { account: string; address: string; chainId: string; supportedChains: Set<string> } => {
  const eip155 = session.namespaces.eip155;
  if (!eip155?.accounts?.length) {
    throw new Error("Connected wallet session has no eip155 accounts.");
  }

  const first = eip155.accounts[0];
  const parts = first.split(":");
  if (parts.length !== 3) {
    throw new Error(`Unexpected account format: ${first}`);
  }

  const supportedChains = new Set<string>();
  for (const acc of eip155.accounts) {
    const accParts = acc.split(":");
    if (accParts.length === 3) {
      supportedChains.add(`${accParts[0]}:${accParts[1]}`);
    }
  }

  return {
    chainId: `${parts[0]}:${parts[1]}`,
    account: first,
    address: parts[2],
    supportedChains,
  };
};

const main = async () => {
  await mkdir(DATA_DIR, { recursive: true });

  const ownerCore = new Core({
    projectId: PROJECT_ID,
    customStoragePrefix: "owner-sign-client",
    storageOptions: {
      database: OWNER_DB_FILE,
    },
  });
  const walletCore = new Core({
    projectId: PROJECT_ID,
    customStoragePrefix: "proxy-web3wallet",
    storageOptions: {
      database: WALLET_DB_FILE,
    },
  });

  const ownerSignClient = await SignClient.init({
    core: ownerCore,
    metadata,
  });

  const web3wallet = await Web3Wallet.init({
    core: walletCore as never,
    metadata,
  });

  ownerSignClient.on("session_delete", ({ topic }) => {
    if (ownerState?.topic === topic) {
      ownerState = null;
      void clearOwnerStateFile();
      console.warn("[owner] Source wallet disconnected. Restart service and reconnect.");
    }
  });

  web3wallet.on("session_proposal", async (proposal) => {
    if (!ownerState) {
      await web3wallet.rejectSession({
        id: proposal.id,
        reason: {
          code: 5000,
          message: "Owner wallet is not connected.",
        },
      });
      return;
    }
    const owner = ownerState;

    const requiredEip155 = proposal.params.requiredNamespaces.eip155;
    const optionalEip155 = proposal.params.optionalNamespaces?.eip155;
    const proposalEip155 = requiredEip155 ?? optionalEip155;
    if (!proposalEip155) {
      await web3wallet.rejectSession({
        id: proposal.id,
        reason: {
          code: 5100,
          message: "Only eip155 namespace is supported.",
        },
      });
      return;
    }

    const requiredChains = requiredEip155?.chains ?? [];
    const optionalChains = optionalEip155?.chains ?? [];
    const requestedChains = [...new Set([...requiredChains, ...optionalChains])];

    const missingRequiredChains = requiredChains.filter((chain) => !owner.supportedChains.has(chain));
    if (missingRequiredChains.length > 0) {
      await web3wallet.rejectSession({
        id: proposal.id,
        reason: {
          code: 5100,
          message: `Owner wallet does not support required chains: ${missingRequiredChains.join(", ")}`,
        },
      });
      return;
    }

    const approvedChains =
      requestedChains.length > 0
        ? requestedChains.filter((chain) => owner.supportedChains.has(chain))
        : [owner.chainId];
    const approvedAccounts = approvedChains.map((chain) => `${chain}:${owner.address}`);

    const requiredMethods = requiredEip155?.methods ?? [];
    const optionalMethods = optionalEip155?.methods ?? [];
    const approvedMethods = [...new Set([...requiredMethods, ...optionalMethods])];
    if (approvedMethods.length === 0) {
      approvedMethods.push(...REQUIRED_METHODS);
    }

    const requiredEvents = requiredEip155?.events ?? [];
    const optionalEvents = optionalEip155?.events ?? [];
    const approvedEvents = [...new Set([...requiredEvents, ...optionalEvents, ...REQUIRED_EVENTS])];

    const approvedNamespaces = {
      eip155: {
        accounts: approvedAccounts,
        methods: approvedMethods,
        events: approvedEvents,
      },
    };

    await web3wallet.approveSession({
      id: proposal.id,
      namespaces: approvedNamespaces,
    });

    console.log(
      `[target] Approved proposal id=${proposal.id}, chains=${approvedChains.join(",")}, methods=${approvedMethods.join(",")}`,
    );

    const targetInfo: TargetDappInfo = {
      name: proposal.params.proposer.metadata.name,
      url: proposal.params.proposer.metadata.url,
      description: proposal.params.proposer.metadata.description,
      icons: proposal.params.proposer.metadata.icons,
      pairingTopic: proposal.params.pairingTopic,
      proposalId: proposal.id,
    };

    const resolvers = pendingTargetInfoResolvers.splice(0, pendingTargetInfoResolvers.length);
    for (const resolve of resolvers) {
      resolve(targetInfo);
    }

    console.log(`[target] Approved dApp session: ${proposal.params.proposer.metadata.name}`);
  });

  web3wallet.on("session_request", async (event) => {
    if (!ownerState) {
      await web3wallet.respondSessionRequest({
        topic: event.topic,
        response: {
          id: event.id,
          jsonrpc: "2.0",
          error: { code: -32000, message: "Owner wallet is not connected." },
        },
      });
      return;
    }

    const requestChainId = event.params.chainId || ownerState.chainId;
    const request = event.params.request;
    const method = request.method;

    if (!ownerState.supportedChains.has(requestChainId)) {
      await web3wallet.respondSessionRequest({
        topic: event.topic,
        response: {
          id: event.id,
          jsonrpc: "2.0",
          error: {
            code: 4901,
            message: `Owner wallet is not connected on chain ${requestChainId}`,
          },
        },
      });
      return;
    }

    if (!FORWARDABLE_METHODS.has(method)) {
      await web3wallet.respondSessionRequest({
        topic: event.topic,
        response: {
          id: event.id,
          jsonrpc: "2.0",
          error: {
            code: -32601,
            message: `Method not supported by proxy wallet: ${method}`,
          },
        },
      });
      return;
    }

    const taskId = `${event.topic}:${event.id}`;
    const targetSession = web3wallet.getActiveSessions()[event.topic];
    const task: SignTask = {
      id: taskId,
      createdAt: new Date().toISOString(),
      status: "pending",
      topic: event.topic,
      requestId: event.id,
      chainId: requestChainId,
      method,
      params: request.params,
      requester: targetSession
        ? {
            name: targetSession.peer.metadata.name,
            url: targetSession.peer.metadata.url,
            icons: targetSession.peer.metadata.icons,
          }
        : null,
    };

    signTasks.set(taskId, task);
    console.log(`[queue] Enqueued sign task ${taskId} (${method})`);
  });

  const nowInSeconds = Math.floor(Date.now() / 1000);
  const preferredTopic = await readPreferredOwnerTopic();
  const activeSessions = ownerSignClient.session
    .getAll()
    .filter((session) => session.expiry == null || session.expiry > nowInSeconds);

  let ownerSession: SessionTypes.Struct | null = null;
  if (preferredTopic) {
    ownerSession = activeSessions.find((session) => session.topic === preferredTopic) ?? null;
  }
  if (!ownerSession) {
    ownerSession = activeSessions[0] ?? null;
  }

  if (!ownerSession) {
    const { uri, approval } = await ownerSignClient.connect({
      requiredNamespaces: {
        eip155: {
          methods: REQUIRED_METHODS,
          chains: [SOURCE_CHAIN_ID],
          events: REQUIRED_EVENTS,
        },
      },
      optionalNamespaces: {
        eip155: {
          methods: REQUIRED_METHODS,
          chains: OWNER_CHAIN_IDS.split(",").map((item) => item.trim()).filter(Boolean),
          events: REQUIRED_EVENTS,
        },
      },
    });

    if (uri) {
      console.log("\n[owner] Scan this QR code with the wallet that should authorize target dApps:\n");
      qrcode.generate(uri, { small: true });
      console.log("\n[owner] Waiting for wallet approval...\n");
    }

    ownerSession = await approval();
  } else {
    console.log(`[owner] Reused persisted session: ${ownerSession.topic}`);
  }

  const owner = extractOwnerAccount(ownerSession);
  ownerState = {
    topic: ownerSession.topic,
    account: owner.account,
    address: owner.address,
    chainId: owner.chainId,
    supportedChains: owner.supportedChains,
  };
  await saveOwnerState(ownerState);

  console.log(`[owner] Connected account: ${owner.account}`);
  console.log(`[owner] Supported chains: ${Array.from(owner.supportedChains).join(", ")}`);

  const app = express();
  app.use(cors());
  app.use(express.json());

  const listTargetSessions = () =>
    Object.values(web3wallet.getActiveSessions()).map((session) => {
      const peer = session.peer.metadata;
      return {
        topic: session.topic,
        expiry: session.expiry,
        peer: {
          name: peer.name,
          url: peer.url,
          description: peer.description,
          icons: peer.icons,
        },
      };
    });

  const processApprovedSignTask = async (taskId: string): Promise<void> => {
    const task = signTasks.get(taskId);
    if (!task || task.status !== "processing") {
      return;
    }
    if (!ownerState) {
      task.status = "failed";
      task.resolvedAt = new Date().toISOString();
      task.error = "Owner wallet is not connected.";
      return;
    }

    const targetSession = web3wallet.getActiveSessions()[task.topic];
    if (!targetSession) {
      task.status = "failed";
      task.resolvedAt = new Date().toISOString();
      task.error = "Target dApp session is no longer active.";
      return;
    }

    const pending = web3wallet
      .getPendingSessionRequests()
      .find((item) => item.id === task.requestId && item.topic === task.topic);
    if (!pending) {
      task.status = "failed";
      task.resolvedAt = new Date().toISOString();
      task.error = "Pending request not found or expired.";
      return;
    }

    try {
      const result = await ownerSignClient.request({
        topic: ownerState.topic,
        chainId: task.chainId,
        request: {
          method: task.method,
          params: task.params,
        },
      });

      await web3wallet.respondSessionRequest({
        topic: task.topic,
        response: {
          id: task.requestId,
          jsonrpc: "2.0",
          result,
        },
      });

      task.status = "approved";
      task.resolvedAt = new Date().toISOString();
      task.error = undefined;
      console.log(`[queue] Approved sign task ${taskId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown signing error.";
      task.status = "failed";
      task.resolvedAt = new Date().toISOString();
      task.error = message;
      try {
        await web3wallet.respondSessionRequest({
          topic: task.topic,
          response: {
            id: task.requestId,
            jsonrpc: "2.0",
            error: {
              code: 4001,
              message,
            },
          },
        });
      } catch {
        // Response channel may already be expired/closed.
      }
      console.error(`[queue] Failed sign task ${taskId}: ${message}`);
    }
  };

  app.get("/health", (_req: Request, res: Response) => {
    const targetSessions = listTargetSessions();
    res.json({
      ok: true,
      ownerConnected: Boolean(ownerState),
      ownerAccount: ownerState?.account ?? null,
      targetSessionCount: targetSessions.length,
    });
  });

  app.get("/target-sessions", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      count: listTargetSessions().length,
      sessions: listTargetSessions(),
    });
  });

  app.get("/sign-tasks", (_req: Request, res: Response) => {
    const tasks = Array.from(signTasks.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toTaskSummary);
    res.json({
      ok: true,
      count: tasks.length,
      pendingCount: tasks.filter((task) => task.status === "pending").length,
      tasks,
    });
  });

  app.post("/sign-tasks/:taskId/approve", async (req: Request<{ taskId: string }>, res: Response) => {
    const taskId = req.params.taskId;
    const task = signTasks.get(taskId);
    if (!task) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    if (task.status !== "pending") {
      res.status(400).json({ error: `Task already resolved with status: ${task.status}` });
      return;
    }
    if (!ownerState) {
      res.status(400).json({ error: "Owner wallet is not connected." });
      return;
    }
    task.status = "processing";
    task.error = undefined;
    task.resolvedAt = undefined;
    void processApprovedSignTask(taskId);
    res.status(202).json({
      ok: true,
      message: "Task accepted. Waiting for owner wallet authorization asynchronously.",
      task: toTaskSummary(task),
    });
  });

  app.post(
    "/sign-tasks/:taskId/reject",
    async (req: Request<{ taskId: string }, unknown, { message?: string }>, res: Response) => {
      const taskId = req.params.taskId;
      const task = signTasks.get(taskId);
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      if (task.status === "processing") {
        res.status(409).json({ error: "Task is processing and cannot be rejected now." });
        return;
      }
      if (task.status !== "pending") {
        res.status(400).json({ error: `Task already resolved with status: ${task.status}` });
        return;
      }

      const message =
        typeof req.body?.message === "string" && req.body.message.trim()
          ? req.body.message.trim()
          : "User rejected the request.";

      try {
        await web3wallet.respondSessionRequest({
          topic: task.topic,
          response: {
            id: task.requestId,
            jsonrpc: "2.0",
            error: {
              code: 4001,
              message,
            },
          },
        });
      } catch {
        // Request may have expired already; still mark as rejected for audit.
      }

      task.status = "rejected";
      task.resolvedAt = new Date().toISOString();
      task.error = message;
      console.log(`[queue] Rejected sign task ${taskId}`);
      res.json({ ok: true, task: toTaskSummary(task) });
    },
  );

  app.post("/connect-target", async (req: Request<unknown, unknown, ConnectTargetRequest>, res: Response) => {
    try {
      if (!ownerState) {
        res.status(400).json({ error: "Owner wallet is not connected." });
        return;
      }

      const rawUri = req.body?.uri;
      if (!rawUri) {
        res.status(400).json({ error: "Missing uri in request body." });
        return;
      }

      const normalized = normalizeWalletConnectUri(rawUri);
      const targetInfoPromise = new Promise<TargetDappInfo>((resolve, reject) => {
        const wrappedResolve = (info: TargetDappInfo) => {
          clearTimeout(timeout);
          resolve(info);
        };
        const timeout = setTimeout(() => {
          const idx = pendingTargetInfoResolvers.indexOf(wrappedResolve);
          if (idx >= 0) {
            pendingTargetInfoResolvers.splice(idx, 1);
          }
          reject(new Error("Timed out waiting for target dApp session proposal."));
        }, CONNECT_TARGET_TIMEOUT_MS);

        pendingTargetInfoResolvers.push(wrappedResolve);
      });

      await web3wallet.pair({ uri: normalized });
      const targetInfo = await targetInfoPromise;

      res.json({
        ok: true,
        message: "Target dApp connected and session approved.",
        dapp: targetInfo,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      res.status(500).json({ error: message });
    }
  });

  app.listen(PORT, () => {
    console.log(`[api] WalletConnect proxy listening on http://localhost:${PORT}`);
    console.log("[api] POST /connect-target with JSON body: { \"uri\": \"wc:...\" }");
    const targetSessions = listTargetSessions();
    console.log(`[target] Restored sessions: ${targetSessions.length}`);
    if (targetSessions.length > 0) {
      for (const session of targetSessions) {
        console.log(`[target] Restored dApp: ${session.peer.name} (${session.topic})`);
      }
    }
  });
};

main().catch((error) => {
  console.error("Fatal startup error:", error);
  process.exit(1);
});
