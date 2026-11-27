import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { renderTasks } from "../shared/task-view.ts";
import { createAgent, type ModelClient } from "./agent.ts";
import { listTasks, runTool, type ToolSession } from "./task-tools.ts";
import { createJsonTaskStore, normalize, type TaskStore } from "./task-store.ts";

const today = "2026-11-27";

async function tempStore(t: TestContext): Promise<TaskStore> {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return createJsonTaskStore(join(directory, "tasks.json"));
}

type Call = { name: string; args: object };
type Step = Call[] | string | ((conversation: ChatCompletionMessageParam[]) => Call[] | string);

/** 按脚本逐次返回工具调用或最终文本的假模型，并记录每次收到的对话。 */
function scriptedClient(steps: Step[]) {
  const requests: ChatCompletionMessageParam[][] = [];
  let callId = 0;
  const client = {
    chat: {
      completions: {
        async create(body: { messages: ChatCompletionMessageParam[] }) {
          requests.push(structuredClone(body.messages));
          let step = steps.shift();
          if (step === undefined) throw new Error("脚本已用完");
          if (typeof step === "function") step = step(body.messages);
          const message =
            typeof step === "string"
              ? { role: "assistant", content: step }
              : {
                  role: "assistant",
                  content: "",
                  tool_calls: step.map(({ name, args }) => ({
                    id: `call_${callId++}`,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  })),
                };
          return { choices: [{ message }] };
        },
      },
    },
  } as unknown as ModelClient;
  return { client, requests };
}

function agentWith(tasks: TaskStore, steps: Step[]) {
  const { client, requests } = scriptedClient(steps);
  const reply = createAgent({
    tasks,
    getClient: () => client,
    model: "test",
    now: () => new Date("2026-11-27T10:00:00+08:00"),
    timeZone: "Asia/Shanghai",
  });
  return { reply, requests };
}

const user = (content: string) => [{ role: "user" as const, content }];
const titles = (tasks: TaskStore) => listTasks(tasks).map(({ title, done }) => [title, done]);
const idOf = (tasks: TaskStore, title: string) =>
  tasks.list().find((task) => task.title === title)!.id;

test("README 验收对话：创建、查看、完成、删除", async (t) => {
  const tasks = await tempStore(t);

  let { reply } = agentWith(tasks, [
    [{ name: "create_tasks", args: { tasks: [{ title: "买牛奶" }] } }],
    "已记下「买牛奶」。",
  ]);
  assert.equal(await reply(user("帮我记一下买牛奶")), "已记下「买牛奶」。");

  ({ reply } = agentWith(tasks, [
    [{ name: "create_tasks", args: { tasks: [{ title: "取快递" }] } }],
    "好的，加上了。",
  ]));
  await reply(user("再记一条取快递"));
  assert.deepEqual(titles(tasks), [
    ["买牛奶", false],
    ["取快递", false],
  ]);

  ({ reply } = agentWith(tasks, [[{ name: "show_tasks", args: {} }], "你现在有两条待办："]));
  assert.equal(
    await reply(user("我有哪些任务？")),
    "你现在有两条待办：\n\n待办 2 条\n○ 买牛奶\n○ 取快递",
  );

  // 模型从系统提示中的清单拿到 id
  const milk = idOf(tasks, "买牛奶");
  ({ reply } = agentWith(tasks, [
    (conversation) => {
      assert.match(String(conversation[0]!.content), new RegExp(`id=${milk} 「买牛奶」 未完成`));
      return [{ name: "update_task", args: { id: milk, done: true } }];
    },
    "已标记完成。",
  ]));
  await reply(user("牛奶买好了"));
  assert.deepEqual(titles(tasks), [
    ["买牛奶", true],
    ["取快递", false],
  ]);

  ({ reply } = agentWith(tasks, [
    [{ name: "delete_tasks", args: { ids: [idOf(tasks, "取快递")] } }],
    "删掉了。",
  ]));
  await reply(user("取快递这条删掉吧"));

  ({ reply } = agentWith(tasks, [[{ name: "show_tasks", args: {} }], ""]));
  assert.equal(await reply(user("再给我看看清单")), "待办：全部完成了 🎉\n\n已完成 1 条\n✓ 买牛奶");
});

test("工具错误会回传给模型，而不是让请求失败", async (t) => {
  const tasks = await tempStore(t);
  const { reply, requests } = agentWith(tasks, [
    [{ name: "update_task", args: { id: "missing", done: true } }],
    "没找到这条任务。",
  ]);
  assert.equal(await reply(user("把不存在的任务完成")), "没找到这条任务。");
  const toolMessage = requests[1]!.at(-1)!;
  assert.equal(toolMessage.role, "tool");
  assert.match(String(toolMessage.content), /找不到 id 为 missing 的任务/);
});

test("未配置密钥、模型报错和循环过多时给出友好回复", async (t) => {
  const tasks = await tempStore(t);
  const noKey = createAgent({
    tasks,
    getClient: () => {
      throw new Error("no key");
    },
    model: "test",
  });
  assert.match(await noKey(user("你好")), /DEEPSEEK_API_KEY/);

  const unauthorized = createAgent({
    tasks,
    model: "test",
    getClient: () =>
      ({
        chat: {
          completions: {
            create: async () => {
              throw Object.assign(new Error("401"), { status: 401 });
            },
          },
        },
      }) as unknown as ModelClient,
  });
  t.mock.method(console, "error", () => {});
  assert.match(await unauthorized(user("你好")), /密钥无效/);

  const looping = agentWith(
    tasks,
    Array.from({ length: 8 }, () => [{ name: "show_tasks", args: {} }]),
  );
  assert.match(await looping.reply(user("看看")), /没能处理完/);
});

test("只把最近 20 条对话发给模型，并附上当前日期", async (t) => {
  const tasks = await tempStore(t);
  const { reply, requests } = agentWith(tasks, ["好的"]);
  const history = Array.from({ length: 25 }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `第 ${i} 条`,
  }));
  await reply(history);
  assert.equal(requests[0]!.length, 21);
  assert.equal(requests[0]!.at(-1)!.content, "第 24 条");
  assert.match(String(requests[0]![0]!.content), /今天是 2026-11-27（周五）/);
});

function tool(
  tasks: TaskStore,
  name: string,
  args: object,
  session: ToolSession = { changed: false },
) {
  return JSON.parse(runTool(name, JSON.stringify(args), tasks, today, session));
}

test("新建任务会跳过同名未完成任务，并校验字段", async (t) => {
  const tasks = await tempStore(t);
  tool(tasks, "create_tasks", { tasks: [{ title: "买牛奶" }] });
  const again = tool(tasks, "create_tasks", {
    tasks: [{ title: " 买 牛奶" }, { title: "取快递" }],
  });
  assert.equal(again.skipped.length, 1);
  assert.deepEqual(
    again.created.map((task: { title: string }) => task.title),
    ["取快递"],
  );
  assert.equal(
    tool(tasks, "create_tasks", { tasks: [{ title: "买牛奶" }], allow_duplicate: true }).created
      .length,
    1,
  );

  assert.match(
    tool(tasks, "create_tasks", { tasks: [{ title: "x", due: "2026-02-30" }] }).error,
    /due/,
  );
  assert.match(tool(tasks, "create_tasks", { tasks: [{ title: "   " }] }).error, /title/);
  assert.match(tool(tasks, "nope", {}).error, /没有名为 nope/);
  assert.match(
    JSON.parse(runTool("show_tasks", "{bad", tasks, today, { changed: false })).error,
    /JSON/,
  );
});

test("子任务：只支持一层，完成父任务会完成子任务，删除父任务会删除子任务", async (t) => {
  const tasks = await tempStore(t);
  const [trip] = tool(tasks, "create_tasks", { tasks: [{ title: "准备旅行" }] }).created;
  const { created } = tool(tasks, "create_tasks", {
    tasks: [
      { title: "订机票", parent_id: trip.id },
      { title: "收拾行李", parent_id: trip.id },
    ],
  });
  const nested = tool(tasks, "create_tasks", {
    tasks: [{ title: "买箱子", parent_id: created[1].id }],
  });
  assert.match(nested.errors[0].error, /只支持一层/);
  const [other] = tool(tasks, "create_tasks", { tasks: [{ title: "年终总结" }] }).created;
  assert.match(
    tool(tasks, "update_task", { id: trip.id, parent_id: other.id }).error,
    /已有子任务/,
  );
  tool(tasks, "delete_tasks", { ids: [other.id] });

  const done = tool(tasks, "update_task", { id: trip.id, done: true });
  assert.equal(done.also_changed.length, 2);
  const reopened = tool(tasks, "update_task", { id: created[0].id, done: false });
  assert.deepEqual(
    reopened.also_changed.map((task: { id: string }) => task.id),
    [trip.id],
  );

  const removed = tool(tasks, "delete_tasks", { ids: [trip.id, created[0].id] });
  assert.equal(removed.deleted.length, 3);
  assert.deepEqual(removed.not_found, []);
  assert.deepEqual(tasks.list(), []);
});

test("清单展示：到期和高优先级的排在前面，可按截止日期筛选", async (t) => {
  const tasks = await tempStore(t);
  tool(tasks, "create_tasks", {
    tasks: [
      { title: "写周报", priority: "low" },
      { title: "交房租", due: "2026-11-25" },
      { title: "修自行车", priority: "high", effort: "large" },
      { title: "买礼物", due: "2026-11-27" },
      { title: "体检", due: "2026-12-10" },
    ],
  });
  const all = listTasks(tasks);
  assert.equal(
    renderTasks(all, today),
    [
      "待办 5 条，其中 2 条已到期",
      "○ 交房租 · 已逾期 2 天（11-25）",
      "○ 买礼物 · 今天到期",
      "○ 修自行车 · 高优先级 · 大工作量",
      "○ 体检 · 12月10日周四到期",
      "○ 写周报 · 低优先级",
    ].join("\n"),
  );
  assert.equal(
    renderTasks(all, today, { status: "pending", dueOn: today }),
    "待办 1 条\n○ 买礼物 · 今天到期",
  );
  assert.equal(renderTasks(all, today, { dueBy: today }).split("\n").length, 3);
  assert.equal(renderTasks(all, today, { status: "done" }), "没有符合条件的任务。");
  assert.equal(renderTasks(all, today, { dueOn: "2026-11-28" }), "没有明天到期的任务。");
  assert.equal(renderTasks([], today), "清单是空的。");
});

test("可选字段可以清除，非标准的旧数据不影响读取", async (t) => {
  const tasks = await tempStore(t);
  const [task] = tool(tasks, "create_tasks", {
    tasks: [{ title: "体检", due: "2026-12-10" }],
  }).created;
  tool(tasks, "update_task", { id: task.id, due: null, priority: "high" });
  assert.deepEqual(tasks.list(), [{ id: task.id, title: "体检", done: false, priority: "high" }]);
  assert.deepEqual(normalize({ id: "a", title: "x", done: false, priority: 1, due: "明天" }), {
    id: "a",
    title: "x",
    done: false,
  });
});
