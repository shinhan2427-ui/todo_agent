import { z } from "zod";

export const priorities = ["high", "medium", "low"] as const;
export const efforts = ["small", "medium", "large"] as const;

/** 只接受真实存在的日历日期，例如拒绝 2026-02-30。 */
export const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(value + "T00:00:00Z");
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
  }, "日期无效");

export const title = z.string().trim().min(1).max(200);

// 存储层只强制 id/title/done，其余字段原样保留：手工编辑或其他程序写入的非标准值不会让整个清单读不出来。
export const storedTask = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });

export type StoredTask = z.infer<typeof storedTask>;
export type Priority = (typeof priorities)[number];
export type Effort = (typeof efforts)[number];

/** 智能体和展示层使用的任务视图：无法识别的可选字段视为未设置。 */
export interface Task {
  id: string;
  title: string;
  done: boolean;
  due?: string;
  priority?: Priority;
  effort?: Effort;
  parentId?: string;
}

const optionalFields = z.object({
  due: dueDate.optional().catch(undefined),
  priority: z.enum(priorities).optional().catch(undefined),
  effort: z.enum(efforts).optional().catch(undefined),
  parentId: z.string().optional().catch(undefined),
});

export function normalize(task: StoredTask): Task {
  const { id, title, done } = task;
  const result: Task = { id, title, done };
  for (const [key, value] of Object.entries(optionalFields.parse(task))) {
    if (value !== undefined) Object.assign(result, { [key]: value });
  }
  return result;
}
