import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import {
  dueDate,
  efforts,
  priorities,
  title,
  normalize,
  TaskConflictError,
  type StoredTask,
  type Task,
  type TaskStore,
} from "./task-store.ts";
import { renderTasks } from "../shared/task-view.ts";

const optionalFields = {
  due: dueDate.describe("截止日期 YYYY-MM-DD"),
  priority: z.enum(priorities).describe("优先级"),
  effort: z.enum(efforts).describe("工作量"),
};

const createArgs = z.object({
  tasks: z
    .array(
      z.object({
        title,
        due: optionalFields.due.optional(),
        priority: optionalFields.priority.optional(),
        effort: optionalFields.effort.optional(),
        parent_id: z.string().optional(),
      }),
    )
    .min(1)
    .max(20),
  allow_duplicate: z.boolean().optional(),
});

const updateArgs = z.object({
  id: z.string(),
  title: title.optional(),
  done: z.boolean().optional(),
  due: optionalFields.due.nullable().optional(),
  priority: optionalFields.priority.nullable().optional(),
  effort: optionalFields.effort.nullable().optional(),
  parent_id: z.string().nullable().optional(),
});

const deleteArgs = z.object({ ids: z.array(z.string()).min(1) });

const showArgs = z.object({
  status: z.enum(["all", "pending", "done"]).optional(),
  due_on: dueDate.optional(),
  due_by: dueDate.optional(),
});

// 给模型看的 JSON Schema。与上面的 zod 校验保持一致；模型给出的参数仍以 zod 为准。
const dateSchema = { type: "string", description: "YYYY-MM-DD" };
const nullable = (schema: object, description: string) => ({
  anyOf: [schema, { type: "null" }],
  description,
});

export const toolDefinitions: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "create_tasks",
      description:
        "新建一条或多条待办。若已有同名未完成任务会跳过并返回 skipped，除非用户明确要求重复添加（allow_duplicate）。",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "简洁的任务标题，1~200 字" },
                due: { ...dateSchema, description: "截止日期 YYYY-MM-DD，用户没提就省略" },
                priority: { type: "string", enum: priorities },
                effort: { type: "string", enum: efforts },
                parent_id: { type: "string", description: "作为子任务时，父任务的 id" },
              },
              required: ["title"],
            },
          },
          allow_duplicate: { type: "boolean" },
        },
        required: ["tasks"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description:
        "修改一条任务：改标题、标记完成/未完成、设置或清除（传 null）截止日期、优先级、工作量、父任务。" +
        "标记父任务完成时会同时完成它的所有子任务；把子任务改回未完成时，已完成的父任务也会改回未完成。",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          done: { type: "boolean" },
          due: nullable(dateSchema, "截止日期，null 表示清除"),
          priority: nullable({ type: "string", enum: priorities }, "null 表示清除"),
          effort: nullable({ type: "string", enum: efforts }, "null 表示清除"),
          parent_id: nullable({ type: "string" }, "父任务 id，null 表示改为独立任务"),
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_tasks",
      description: "删除一条或多条任务。删除父任务会连同其子任务一起删除。",
      parameters: {
        type: "object",
        properties: { ids: { type: "array", items: { type: "string" } } },
        required: ["ids"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "show_tasks",
      description:
        "向用户展示清单。系统会把渲染好的清单原样附在你的回复后面，你不需要也不应该自己再逐条列出任务。" +
        "可按状态和截止日期筛选：due_on 只看某天到期，due_by 看某天及之前到期（含已逾期）。",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["all", "pending", "done"], description: "默认 all" },
          due_on: dateSchema,
          due_by: dateSchema,
        },
      },
    },
  },
];

export function listTasks(tasks: TaskStore): Task[] {
  return tasks.list().map(normalize);
}

/** 一次智能体回复中工具调用产生的副作用记录。 */
export interface ToolSession {
  /** 最近一次 show_tasks 渲染的清单，会附在最终回复后面 */
  shown?: string;
  /** 本轮是否修改过清单 */
  changed: boolean;
}

function summarize(stored: StoredTask | Task) {
  const { id, title, done, due, priority, effort, parentId } = normalize(stored as StoredTask);
  return { id, title, done, due, priority, effort, parent_id: parentId };
}

function sameTitle(a: string, b: string) {
  const normalize = (text: string) => text.replace(/\s+/g, "").toLowerCase();
  return normalize(a) === normalize(b);
}

function zodMessage(error: z.ZodError) {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "参数"}: ${issue.message}`)
    .join("；");
}

/** 执行一次工具调用，返回给模型的 JSON 文本。所有错误都转成 {error}，让模型自行纠正或如实告诉用户。 */
export function runTool(
  name: string,
  rawArguments: string,
  tasks: TaskStore,
  today: string,
  session: ToolSession,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments || "{}");
  } catch {
    return JSON.stringify({ error: "参数不是有效的 JSON。" });
  }
  try {
    return JSON.stringify(dispatch(name, parsed, tasks, today, session));
  } catch (error) {
    if (error instanceof z.ZodError) return JSON.stringify({ error: zodMessage(error) });
    if (error instanceof TaskConflictError) return JSON.stringify({ error: error.message });
    throw error;
  }
}

function dispatch(
  name: string,
  input: unknown,
  tasks: TaskStore,
  today: string,
  session: ToolSession,
): object {
  switch (name) {
    case "create_tasks": {
      const args = createArgs.parse(input);
      const created: StoredTask[] = [];
      const skipped: object[] = [];
      const errors: object[] = [];
      for (const item of args.tasks) {
        const existing = tasks
          .list()
          .map(normalize)
          .find(
            (task) =>
              !task.done && sameTitle(task.title, item.title) && task.parentId === item.parent_id,
          );
        if (existing && !args.allow_duplicate) {
          skipped.push({
            title: item.title,
            reason: "已有同名未完成任务",
            existing: summarize(existing),
          });
          continue;
        }
        try {
          created.push(
            tasks.create({
              title: item.title,
              due: item.due,
              priority: item.priority,
              effort: item.effort,
              parentId: item.parent_id,
            }),
          );
        } catch (error) {
          if (!(error instanceof TaskConflictError)) throw error;
          errors.push({ title: item.title, error: error.message });
        }
      }
      if (created.length > 0) session.changed = true;
      return { created: created.map(summarize), skipped, errors };
    }

    case "update_task": {
      const { id, parent_id, ...rest } = updateArgs.parse(input);
      const changes = { ...rest, parentId: parent_id };
      if (Object.values(changes).every((value) => value === undefined)) {
        return { error: "没有提供要修改的字段。" };
      }
      const updated = tasks.update(id, changes);
      if (!updated) return { error: `找不到 id 为 ${id} 的任务。` };
      session.changed = true;

      const alsoChanged: StoredTask[] = [];
      if (changes.done === true) {
        for (const child of listTasks(tasks).filter((task) => task.parentId === id && !task.done)) {
          alsoChanged.push(tasks.update(child.id, { done: true })!);
        }
      }
      const parentId = normalize(updated).parentId;
      if (changes.done === false && parentId) {
        const parent = listTasks(tasks).find((task) => task.id === parentId);
        if (parent?.done) alsoChanged.push(tasks.update(parent.id, { done: false })!);
      }
      return { updated: summarize(updated), also_changed: alsoChanged.map(summarize) };
    }

    case "delete_tasks": {
      const { ids } = deleteArgs.parse(input);
      const removed: StoredTask[] = [];
      const missing: string[] = [];
      for (const id of new Set(ids)) {
        // 若父任务先被删除，其子任务已随之删除，不再视为找不到。
        if (removed.some((task) => task.id === id)) continue;
        const result = tasks.remove(id);
        if (result.length === 0) missing.push(id);
        removed.push(...result);
      }
      if (removed.length > 0) session.changed = true;
      return { deleted: removed.map(summarize), not_found: missing };
    }

    case "show_tasks": {
      const args = showArgs.parse(input);
      const rendered = renderTasks(listTasks(tasks), today, {
        status: args.status,
        dueOn: args.due_on,
        dueBy: args.due_by,
      });
      session.shown = rendered;
      return { rendered, note: "这段清单会自动附在你的回复后面，不要重复列出。" };
    }

    default:
      return { error: `没有名为 ${name} 的工具。` };
  }
}
