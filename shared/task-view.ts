import type { Effort, Priority, Task } from "./task.ts";

export const priorityLabel: Record<Priority, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};
export const effortLabel: Record<Effort, string> = {
  small: "小工作量",
  medium: "中工作量",
  large: "大工作量",
};
const priorityRank: Record<Priority, number> = { high: 0, medium: 1, low: 3 };
const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 指定时区下的日历日期，格式 YYYY-MM-DD。 */
export function dateIn(timeZone: string, now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(now);
}

function dayNumber(date: string) {
  return Date.parse(date + "T00:00:00Z") / 86_400_000;
}

export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

export function weekday(date: string): string {
  return weekdays[new Date(date + "T00:00:00Z").getUTCDay()]!;
}

export function describeDue(due: string, today: string): string {
  const diff = dayNumber(due) - dayNumber(today);
  if (diff < 0) return `已逾期 ${-diff} 天（${due.slice(5)}）`;
  if (diff === 0) return "今天到期";
  if (diff === 1) return "明天到期";
  if (diff === 2) return "后天到期";
  const [year, month, day] = due.split("-").map(Number);
  const sameYear = due.slice(0, 4) === today.slice(0, 4);
  return `${sameYear ? "" : year + "年"}${month}月${day}日${weekday(due)}到期`;
}

export function isUrgent(task: Task, today: string) {
  return !task.done && task.due !== undefined && task.due <= today;
}

// 待办排序：已逾期或今天到期的最先，其次按优先级（未设置视为介于中、低之间），再按截止日期，最后保持创建顺序。
export function urgencyOrder(tasks: Task[], today: string): Task[] {
  return tasks
    .map((task, index) => ({ task, index }))
    .sort((a, b) => {
      const key = ({ task, index }: { task: Task; index: number }) =>
        [
          isUrgent(task, today) ? 0 : 1,
          task.priority ? priorityRank[task.priority] : 2,
          task.due ?? "9999-12-31",
          index,
        ] as const;
      const [x, y] = [key(a), key(b)];
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
      return 0;
    })
    .map(({ task }) => task);
}

function describe(task: Task, today: string, all: Task[], showParent: boolean): string {
  const parts = [task.title];
  const children = all.filter((child) => child.parentId === task.id);
  if (children.length > 0) {
    parts[0] += `（子任务 ${children.filter((child) => child.done).length}/${children.length}）`;
  }
  if (!task.done && task.due) parts.push(describeDue(task.due, today));
  else if (task.due) parts.push(`截止 ${task.due.slice(5)}`);
  if (task.priority) parts.push(priorityLabel[task.priority]);
  if (task.effort) parts.push(effortLabel[task.effort]);
  if (showParent && task.parentId) {
    const parent = all.find((item) => item.id === task.parentId);
    if (parent) parts.push(`属于「${parent.title}」`);
  }
  return parts.join(" · ");
}

function lines(selected: Task[], all: Task[], today: string): string[] {
  const chosen = new Set(selected.map((task) => task.id));
  const output: string[] = [];
  // 父任务未被选中时，子任务单独成行并注明所属，避免信息丢失。
  const roots = selected.filter((task) => !task.parentId || !chosen.has(task.parentId));
  for (const task of urgencyOrder(roots, today)) {
    output.push(`${task.done ? "✓" : "○"} ${describe(task, today, all, true)}`);
    for (const child of selected.filter((item) => item.parentId === task.id)) {
      output.push(`    ${child.done ? "✓" : "○"} ${describe(child, today, all, false)}`);
    }
  }
  return output;
}

export interface ViewFilter {
  status?: "all" | "pending" | "done";
  /** 只看这一天到期的任务 */
  dueOn?: string;
  /** 只看这一天及之前到期的任务（含已逾期） */
  dueBy?: string;
}

/** 把清单渲染成纯文本。由代码而不是模型生成，保证展示与实际数据一致。 */
export function renderTasks(all: Task[], today: string, filter: ViewFilter = {}): string {
  const status = filter.status ?? "all";
  const filtered = filter.dueOn !== undefined || filter.dueBy !== undefined;
  const matches = all.filter((task) => {
    if (status === "pending" && task.done) return false;
    if (status === "done" && !task.done) return false;
    if (filter.dueOn !== undefined && task.due !== filter.dueOn) return false;
    if (filter.dueBy !== undefined && (task.due === undefined || task.due > filter.dueBy)) {
      return false;
    }
    return true;
  });

  if (all.length === 0) return "清单是空的。";
  if (matches.length === 0) {
    if (filter.dueOn !== undefined && filter.dueOn >= today) {
      return `没有${describeDue(filter.dueOn, today)}的任务。`;
    }
    return "没有符合条件的任务。";
  }

  const pending = matches.filter((task) => !task.done);
  const done = matches.filter((task) => task.done);
  const sections: string[] = [];

  if (status !== "done" && pending.length > 0) {
    const urgent = pending.filter((task) => isUrgent(task, today)).length;
    const note = urgent > 0 && !filtered ? `，其中 ${urgent} 条已到期` : "";
    sections.push([`待办 ${pending.length} 条${note}`, ...lines(pending, all, today)].join("\n"));
  } else if (status === "all" && !filtered) {
    sections.push("待办：全部完成了 🎉");
  }
  if (status !== "pending" && done.length > 0) {
    sections.push([`已完成 ${done.length} 条`, ...lines(done, all, today)].join("\n"));
  }
  return sections.join("\n\n");
}
