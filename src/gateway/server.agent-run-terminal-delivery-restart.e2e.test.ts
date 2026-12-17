import { createServer, type ServerResponse } from "node:http";
import { expect, it } from "vitest";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import type { AgentRunTerminalReceipt } from "../agents/agent-run-terminal-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const CHAT_ID = 123456;
const BOT_TOKEN = "123456:terminal-delivery-restart-fixture";
const MESSAGE = "Delivered once before Gateway restart.";

function writeFinalMessageCall(response: ServerResponse): void {
  const args = JSON.stringify({ action: "send", message: MESSAGE, final: true });
  const item = {
    id: "fc_restart_delivery",
    call_id: "call_restart_delivery",
    type: "function_call",
    name: "message",
    status: "completed",
    arguments: args,
  };
  writeOpenAiResponsesSse(response, [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", arguments: "" },
    },
    {
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: 0,
      arguments: args,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_restart_delivery",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    },
  ]);
}

type WaitResult = {
  runId: string;
  status: string;
  terminalReceipt?: AgentRunTerminalReceipt;
  terminalReply?: unknown;
};

it(
  "restores confirmed message-tool delivery on the first agent.wait after Gateway restart",
  { timeout: 240_000 },
  async () => {
    let modelCalls = 0;
    const sends: Array<{ chatId: string; text: string }> = [];
    const loopback = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/v1/responses") {
        request.resume();
        if (++modelCalls === 1) {
          writeFinalMessageCall(response);
        } else {
          writeOpenAiResponsesText(response, {
            text: "NO_REPLY",
            messageId: "msg_no_reply",
            responseId: "resp_no_reply",
          });
        }
        return;
      }
      const botPrefix = "/bot" + BOT_TOKEN + "/";
      const botPath = request.url?.split("?", 1)[0];
      const botMethod = botPath?.startsWith(botPrefix)
        ? botPath.slice(botPrefix.length)
        : undefined;
      if (request.method === "POST" && botMethod === "sendMessage") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          const fields = JSON.parse(body) as { chat_id: number | string; text: string };
          sends.push({ chatId: String(fields.chat_id), text: fields.text });
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              ok: true,
              result: {
                message_id: sends.length,
                date: 1_700_000_000,
                chat: { id: CHAT_ID, type: "private" },
                text: fields.text,
              },
            }),
          );
        });
        return;
      }
      request.resume();
      const reply = (result: unknown) => {
        if (!response.destroyed) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ok: true, result }));
        }
      };
      switch (botMethod) {
        case "getMe":
          reply({
            id: 123456,
            is_bot: true,
            first_name: "Fixture",
            username: "receipt_fixture_bot",
          });
          return;
        case "getUpdates":
          // Keep the loopback poller idle rather than spinning while the Gateway is up.
          setTimeout(() => reply([]), 250).unref();
          return;
        case "getMyCommands":
          reply([]);
          return;
        case "deleteWebhook":
        case "setMyCommands":
        case "deleteMyCommands":
        case "setChatMenuButton":
        case "sendChatAction":
          reply(true);
          return;
        default:
          response.writeHead(404).end();
      }
    });
    let instance: OpenClawTestInstance | undefined;
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    await runQaGatewayFixture(
      async () => {
        await new Promise<void>((resolve, reject) => {
          loopback.once("error", reject);
          loopback.listen(0, "127.0.0.1", resolve);
        });
        const address = loopback.address();
        if (!address || typeof address === "string") {
          throw new Error("Mock provider and Telegram Bot API did not bind");
        }
        const apiRoot = "http://127.0.0.1:" + address.port;
        const provider = buildMockOpenAiResponsesProvider(apiRoot + "/v1", "receipt-restart");
        const cfg = {
          agents: {
            defaults: {
              skipBootstrap: true,
              heartbeat: { every: "0m" },
              model: { primary: provider.modelRef },
              models: {
                [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
              },
            },
          },
          discovery: { mdns: { mode: "off" } },
          update: { checkOnStart: false, auto: { enabled: false } },
          models: { mode: "replace", providers: { [provider.providerId]: provider.config } },
          plugins: { allow: ["telegram"], slots: { memory: "none" } },
          channels: {
            telegram: { enabled: true, botToken: BOT_TOKEN, apiRoot, allowFrom: [CHAT_ID] },
          },
          tools: { profile: "messaging" },
        } satisfies OpenClawConfig;
        const gateway = await createOpenClawTestInstance({
          name: "terminal-delivery-restart",
          config: cfg,
          stopTimeoutMs: 15_000,
          env: {
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
            // Skipping either also strips the outbound channel config.
            OPENCLAW_SKIP_CHANNELS: undefined,
            OPENCLAW_SKIP_PROVIDERS: undefined,
            TELEGRAM_BOT_TOKEN: undefined,
          },
        });
        instance = gateway;
        const connect = () =>
          connectGatewayClient({ url: gateway.url, token: gateway.gatewayToken });
        await gateway.startGateway();
        const firstProcess = gateway.child;
        expect(firstProcess).toBeDefined();
        client = await connect();
        const runId = "terminal-delivery-restart-run";
        const accepted = await client.request<{ runId: string; status: string }>("chat.send", {
          sessionKey: "agent:main:telegram:direct:" + CHAT_ID,
          idempotencyKey: runId,
          message: "Send the final reply using the message tool.",
          originatingChannel: "telegram",
          originatingTo: String(CHAT_ID),
          originatingAccountId: "default",
          deliver: false,
        });
        expect(accepted).toMatchObject({ runId, status: "started" });
        const live = await client.request<WaitResult>(
          "agent.wait",
          {
            runId,
            timeoutMs: 30_000,
          },
          { timeoutMs: 35_000 },
        );
        expect(live, gateway.logs()).toMatchObject({
          runId,
          status: "ok",
          terminalReceipt: { runId, sourceReplyDelivered: true },
        });
        expect(sends).toEqual([{ chatId: String(CHAT_ID), text: MESSAGE }]);
        expect(modelCalls).toBeGreaterThan(0);
        const callsBeforeRestart = modelCalls;

        await disconnectGatewayClient(client);
        client = undefined;
        await gateway.stopGateway();
        expect(firstProcess, gateway.logs()).toMatchObject({ exitCode: 0, signalCode: null });
        await gateway.startGateway();
        expect(gateway.child).toBeDefined();
        expect(gateway.child).not.toBe(firstProcess);
        client = await connect();
        // The first application RPC on the replacement process must recover the receipt.
        const restored = await client.request<WaitResult>("agent.wait", { runId, timeoutMs: 0 });
        expect(restored, gateway.logs()).toMatchObject({ runId, status: "ok" });
        expect(restored.terminalReceipt).toEqual(live.terminalReceipt);
        expect(restored.terminalReply).toBeUndefined();
        await disconnectGatewayClient(client);
        client = undefined;
        await gateway.stopGateway();
        expect(modelCalls).toBe(callsBeforeRestart);
        expect(sends).toEqual([{ chatId: String(CHAT_ID), text: MESSAGE }]);
      },
      () => client && disconnectGatewayClient(client),
      () => instance?.cleanup(),
      async () => {
        loopback.closeAllConnections();
        await new Promise<void>((resolve) => loopback.close(() => resolve()));
      },
    );
  },
);
