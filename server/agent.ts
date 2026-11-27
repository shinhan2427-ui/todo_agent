import type OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from "openai/resources/chat/completions";
import type { ChatMessage } from "../shared/chat.ts";
import { listTasks, toolDefinitions, runTool, type ToolSession } from "./task-tools.ts";
import type { Task, TaskStore } from "./task-store.ts";
import { addDays, dateIn, describeDue, weekday } from "../shared/task-view.ts";

export type { ChatMessage } from "../shared/chat.ts";

/** 模型客户端只用到 chat.completions.create，测试时可以换成脚本化的假客户端。 */
export type ModelClient = Pick<OpenAI, "chat">;

export interface AgentDependencies {
  tasks: TaskStore;
  getClient: () => ModelClient;
  model: string;
  now?: () => Date;
  /** 判断「今天」用的时区，默认取服务所在机器的时区（与浏览器所在机器一致） */
  timeZone?: string;
}

/** 单次回复内最多与模型往返的次数，防止工具调用陷入循环。 */
const maxRounds = 8;
/** 只带上最近的对话，控制成本；任务状态每轮都从存储重新读取，不依赖久远的历史。 */
const historyLimit = 20;

export function createAgent({
  tasks,
  getClient,
  model,
  now = () => new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
}: AgentDependencies) {
  return async function reply(messages: ChatMessage[]): Promise<string> {
    let client: ModelClient;
    try {
      client = getClient();
    } catch {
      return "小明还没有接入模型：请在项目根目录的 .env 中填写 DEEPSEEK_API_KEY，然后重启服务。";
    }

    const today = dateIn(timeZone, now());
    const session: ToolSession = { changed: false };
    const conversation: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt(listTasks(tasks), today) },
      ...messages.slice(-historyLimit).map(({ role, content }) => ({ role, content })),
    ];

    try {
      for (let round = 0; round < maxRounds; round++) {
        const completion = await client.chat.completions.create({
          model,
          messages: conversation,
          tools: toolDefinitions,
        });
        const message = completion.choices[0]?.message;
        if (!message) break;

        const calls = (message.tool_calls ?? []).filter(
          (call): call is ChatCompletionMessageToolCall & { type: "function" } =>
            call.type === "function",
        );
        if (calls.length === 0) return finish(message.content, session);

        // 原样回传助手消息（DeepSeek 思考模式下含 reasoning_content），保证同一轮内的推理连续。
        conversation.push(message as ChatCompletionMessageParam);
        for (const call of calls) {
          conversation.push({
            role: "tool",
            tool_call_id: call.id,
            content: runTool(call.function.name, call.function.arguments, tasks, today, session),
          });
        }
      }
      return finish("这个请求我没能处理完，请换个更具体的说法再试一次。", session);
    } catch (error) {
      console.error(error);
      const hint = session.changed ? "部分操作可能已经生效，可以说「看看清单」确认。" : "";
      return modelErrorMessage(error) + hint;
    }
  };
}

function finish(content: string | null, session: ToolSession): string {
  const text = content?.trim() || (session.shown ? "" : "好的。");
  return [text, session.shown].filter(Boolean).join("\n\n");
}

function modelErrorMessage(error: unknown): string {
  const status = (error as { status?: number }).status;
  if (status === 401) return "模型密钥无效，请检查 .env 中的 DEEPSEEK_API_KEY。";
  if (status === 402) return "DeepSeek 账户余额不足，请充值后再试。";
  if (status === 429) return "请求太频繁了，请稍等片刻再试。";
  return "暂时连不上模型，请稍后再试。";
}

function taskLine(task: Task, today: string): string {
  const fields = [`id=${task.id}`, `「${task.title}」`, task.done ? "已完成" : "未完成"];
  if (task.due) fields.push(`截止 ${task.due}（${describeDue(task.due, today)}）`);
  if (task.priority) fields.push(`priority=${task.priority}`);
  if (task.effort) fields.push(`effort=${task.effort}`);
  if (task.parentId) fields.push(`parent_id=${task.parentId}`);
  return "- " + fields.join(" ");
}

export function systemPrompt(list: Task[], today: string): string {
  const calendar = Array.from({ length: 14 }, (_, offset) => {
    const date = addDays(today, offset);
    return `${date} ${weekday(date)}`;
  }).join("，");

  return `你是「小明」，一个用中文对话帮用户管理待办清单的助手。

今天是 ${today}（${weekday(today)}）。接下来两周的日期对照：${calendar}。

当前清单（这是此刻的真实数据，比对话历史更可信；对话里早先的回复可能已经过时）：
${list.length > 0 ? list.map((task) => taskLine(task, today)).join("\n") : "（空）"}

工作方式：
1. 一切增删改查都通过工具完成。只有工具返回成功后才能说「已完成」，不要编造结果；工具报错时如实告诉用户。
2. 用户想看清单、某类任务或到期情况时，调用 show_tasks。系统会把清单原样附在你的回复后面，你只需要写一句简短的引导或提醒，不要自己逐条列出任务。
3. 用户说的往往是口语，要按意思对应到清单里的任务：「牛奶买好了」表示把「买牛奶」标记完成；「取快递这条删掉吧」表示删除「取快递」。
4. 能唯一确定目标时直接执行。可能对应多条任务时，先列出候选并请用户确认，不要猜。找不到对应任务时，说明没找到，不要新建一条代替。
5. 批量删除、清空清单这类大范围删除，先说明会删哪些任务并请用户确认；用户在下一句确认后再执行。删除单条明确的任务不用确认。
6. 新建任务时提炼简洁的标题，去掉「帮我记一下」「提醒我」这类说法，保留关键信息。一句话里提到多件事就拆成多条。
7. 截止日期：用户提到「明天」「下周五」「月底」等时，根据上面的日期换算成 YYYY-MM-DD；没提就不设置。用户给了具体钟点时，只记日期，钟点写进标题。
8. 优先级（high/medium/low）和工作量（small/medium/large）只在用户提到或明显暗示时设置，例如「很急」→ high，「小事一桩」→ small。对用户说话时用「高/中/低优先级」「小/中/大工作量」，不要出现英文取值。
9. 子任务：用户说「给 X 加个子任务 Y」或「X 分成几步」时，用 parent_id 挂到 X 下。子任务只支持一层。
10. 闲聊或与待办无关的问题，简短回应后把话题引回待办；不要假装有提醒、闹钟等你没有的能力。
11. 回复使用纯文本，不要用 Markdown 标记（如 **、#、表格），语气友好，简洁。`;
}
