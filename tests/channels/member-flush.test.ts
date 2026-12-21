import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboundQueue } from "../../src/channels/outbound-queue";
import {
  setILinkFetchOverride,
  setPollTimingOverride,
  setWeChatCredentialsOverride,
} from "../../src/channels/override";

const credentials = {
  baseUrl: "https://ilinkai.weixin.qq.com",
  accountId: "owner-account",
  userId: "owner-user",
  token: "token",
};

const runtime = env as unknown as Record<string, unknown>;
let oldChannel: unknown;
let sends: Array<{ text: string; context: string }> = [];
let sendReply: () => Response = () => Response.json({ ret: 0 });
let getUpdatesReply: () => Response = () => Response.json({ ret: 0 });

type Schedule = { id: string; callback: string; payload: unknown };

type Harness = {
  listSchedules(): Promise<Schedule[]>;
  cancelSchedule(id: string): Promise<boolean>;
  schedule(
    delay: number,
    callback: string,
    payload: unknown,
    options?: unknown,
  ): Promise<unknown>;
  alarm(): Promise<void>;
  loadMemberCredentials(
    id: string,
    generation: number,
  ): Promise<typeof credentials | null>;
  connections: {
    setConversation(id: string, conversationId: string): void;
    writeContext(id: string, generation: number, token: string): Promise<boolean>;
  };
  memberQueue(id: string, generation: number): OutboundQueue;
  memberClosedContextKey(connectionId: string, generation: number): string;
  retryMemberFlush(
    payload: { connectionId: string; generation: number },
    schedule?: unknown,
  ): Promise<void>;
  pollMemberWeChat(payload: {
    connectionId: string;
    generation: number;
  }): Promise<void>;
  dispatchMessage: (...args: unknown[]) => boolean;
  acquireMaintenance(op: "export" | "restore", opId: string): Promise<unknown>;
  releaseMaintenance(opId: string): Promise<void>;
};

function makeFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/ilink/bot/sendmessage")) {
      const body = JSON.parse(String(init?.body)) as {
        msg: {
          context_token: string;
          item_list: Array<{ text_item: { text: string } }>;
        };
      };
      sends.push({
        text: body.msg.item_list[0]!.text_item.text,
        context: body.msg.context_token,
      });
      return sendReply();
    }
    if (url.endsWith("/ilink/bot/getupdates")) return getUpdatesReply();
    return Response.json({ ret: 0 });
  }) as typeof fetch;
}

/** One inbound text message as iLink ships it, for the owner's account. */
function inboundBatch(contextToken: string): Response {
  return Response.json({
    ret: 0,
    get_updates_buf: "cursor-2",
    msgs: [
      {
        message_id: "m-refresh",
        from_user_id: credentials.userId,
        message_type: 1,
        context_token: contextToken,
        item_list: [{ type: 1, text_item: { text: "hi" } }],
      },
    ],
  });
}

beforeEach(() => {
  oldChannel = runtime.ACTIVE_CHANNEL;
  runtime.ACTIVE_CHANNEL = "wechat";
  sends = [];
  sendReply = () => Response.json({ ret: 0 });
  getUpdatesReply = () => Response.json({ ret: 0 });
  setWeChatCredentialsOverride(JSON.stringify(credentials));
  setPollTimingOverride({ runMs: 0, baseBackoffMs: 1, manualStart: true });
  setILinkFetchOverride(makeFetch());
});

afterEach(() => {
  if (oldChannel === undefined) delete runtime.ACTIVE_CHANNEL;
  else runtime.ACTIVE_CHANNEL = oldChannel;
  setWeChatCredentialsOverride(null);
  setPollTimingOverride(null);
  setILinkFetchOverride(null);
});

async function withConnection(
  check: (context: {
    hub: Harness;
    state: DurableObjectState;
    ref: { connectionId: string; generation: number };
    queue: OutboundQueue;
    retries: () => Promise<Schedule[]>;
    makeDue: () => void;
  }) => Promise<void>,
): Promise<void> {
  const stub = env.CHANNELS.get(
    env.CHANNELS.idFromName(`member-flush-${crypto.randomUUID()}`),
  );
  await runInDurableObject(stub, async (instance, state) => {
    const hub = instance as unknown as Harness;
    await instance.ensurePolling();
    const [ref] = state.storage.sql
      .exec<{ connectionId: string; generation: number }>(
        `SELECT id AS connectionId, generation FROM member_connections
         WHERE member_id = 'owner'`,
      )
      .toArray();
    if (!ref) throw new Error("owner connection missing");
    hub.loadMemberCredentials = async () => credentials;
    hub.connections.setConversation(ref.connectionId, credentials.userId);
    await hub.connections.writeContext(ref.connectionId, ref.generation, "ctx-1");
    const queue = hub.memberQueue(ref.connectionId, ref.generation);
    const retries = async () =>
      (await hub.listSchedules()).filter(
        (job) => job.callback === "retryMemberFlush",
      );
    const makeDue = () => {
      state.storage.sql.exec(
        `UPDATE cf_agents_jobs SET time = ? WHERE fn = 'retryMemberFlush'`,
        Date.now() - 1_000,
      );
    };
    try {
      await check({ hub, state, ref, queue, retries, makeDue });
    } finally {
      for (const job of await retries()) await hub.cancelSchedule(job.id);
      await state.storage.deleteAlarm();
    }
  });
}

describe("member flush retry chain", () => {
  it("keeps a successor armed when the retry job's send fails", async () => {
    sendReply = () =>
      Response.json({ errcode: 40001, errmsg: "send failed" }, { status: 500 });
    await withConnection(async ({ hub, state, ref, queue, retries, makeDue }) => {
      queue.enqueue({
        conversationId: credentials.userId,
        text: "reply",
        buttons: null,
      });
      const scheduled = (await hub.schedule(0, "retryMemberFlush", ref, {
        idempotent: true,
      })) as { id: string };
      await hub.alarm();

      expect(sends).toHaveLength(1);
      const afterFailure = await retries();
      expect(afterFailure).toHaveLength(1);
      expect(afterFailure[0]!.id).not.toBe(scheduled.id);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(queue.listCurrent()).toMatchObject([{ attempts: 1, text: "reply" }]);

      // The successor is in the future; make it due and let it succeed.
      sendReply = () => Response.json({ ret: 0 });
      makeDue();
      await hub.alarm();

      expect(sends.map((send) => send.text)).toEqual(["reply", "reply"]);
      expect(queue.listCurrent()).toEqual([]);
      expect(await retries()).toEqual([]);
    });
  });

  it("re-arms the retry when draining is deferred for maintenance", async () => {
    await withConnection(async ({ hub, ref, queue, retries }) => {
      queue.enqueue({
        conversationId: credentials.userId,
        text: "reply",
        buttons: null,
      });
      // A lease can land while the retry job is already running: the alarm
      // gate is bypassed and the job itself sees the maintenance state.
      const own = (await hub.schedule(60, "retryMemberFlush", ref, {
        idempotent: true,
      })) as { id: string };
      await hub.acquireMaintenance("export", "op-maintenance");
      try {
        await hub.retryMemberFlush(ref, { id: own.id });

        const afterDefer = await retries();
        const successor = afterDefer.find((job) => job.id !== own.id);
        expect(successor).toBeDefined();
        expect(sends).toEqual([]);
        expect(queue.listCurrent()).toHaveLength(1);
      } finally {
        await hub.releaseMaintenance("op-maintenance");
      }
    });
  });
});

describe("WeChat closed context window", () => {
  it("waits for a fresh inbound context instead of spending the row budget", async () => {
    sendReply = () => Response.json({ ret: -2, errmsg: "prepare failed" });
    await withConnection(async ({ hub, state, ref, queue, retries, makeDue }) => {
      queue.enqueue({
        conversationId: credentials.userId,
        text: "scheduled reminder",
        buttons: null,
      });
      await hub.schedule(0, "retryMemberFlush", ref, { idempotent: true });
      await hub.alarm();

      // First -2 for this token: recorded once and retried once.
      expect(sends).toHaveLength(1);
      expect(queue.listCurrent()).toMatchObject([{ attempts: 1 }]);
      expect(await retries()).toHaveLength(1);

      makeDue();
      await hub.alarm();

      // Same token again: the row waits in place; no budget, no successor.
      expect(sends).toHaveLength(2);
      expect(queue.listCurrent()).toMatchObject([
        { attempts: 1, lastError: "session_expired" },
      ]);
      expect(await retries()).toEqual([]);

      // A real inbound message refreshes the context token: the poll dispatch
      // clears the closed-token marker and flushes the waiting row itself.
      sendReply = () => Response.json({ ret: 0 });
      getUpdatesReply = () => inboundBatch("ctx-2");
      hub.dispatchMessage = () => true;
      await hub.pollMemberWeChat(ref);

      await vi.waitFor(() => {
        expect(queue.listCurrent()).toEqual([]);
      });
      expect(sends.at(-1)).toEqual({
        text: "scheduled reminder",
        context: "ctx-2",
      });
      expect(
        await state.storage.get(
          hub.memberClosedContextKey(ref.connectionId, ref.generation),
        ),
      ).toBeUndefined();
    });
  });

  it("still charges the row when a fresh context also gets -2", async () => {
    sendReply = () => Response.json({ ret: -2, errmsg: "prepare failed" });
    await withConnection(async ({ hub, state, ref, queue, retries }) => {
      queue.enqueue({
        conversationId: credentials.userId,
        text: "poison",
        buttons: null,
      });
      await hub.schedule(0, "retryMemberFlush", ref, { idempotent: true });
      await hub.alarm();
      state.storage.sql.exec(
        `UPDATE cf_agents_jobs SET time = ? WHERE fn = 'retryMemberFlush'`,
        Date.now() - 1_000,
      );
      await hub.alarm();
      expect(queue.listCurrent()).toMatchObject([{ attempts: 1 }]);

      // New context token, same refusal: this is a real rejection, so the
      // row's budget advances rather than waiting forever.
      getUpdatesReply = () => inboundBatch("ctx-2");
      hub.dispatchMessage = () => true;
      await hub.pollMemberWeChat(ref);

      await vi.waitFor(() => {
        expect(queue.listCurrent()).toMatchObject([{ attempts: 2 }]);
      });
      expect(await retries()).toHaveLength(1);
    });
  });
});
