import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  normalize,
  storedTask,
  type Effort,
  type Priority,
  type StoredTask,
} from "../shared/task.ts";

export * from "../shared/task.ts";

const taskList = z.array(storedTask);

export interface NewTask {
  title: string;
  due?: string;
  priority?: Priority;
  effort?: Effort;
  parentId?: string;
}

/** 可选字段传 null 表示清除。 */
export interface TaskChanges {
  title?: string;
  done?: boolean;
  due?: string | null;
  priority?: Priority | null;
  effort?: Effort | null;
  parentId?: string | null;
}

/** 输入本身合法，但与清单现状冲突（如父任务不存在）。 */
export class TaskConflictError extends Error {}

export interface TaskStore {
  list(): StoredTask[];
  create(input: NewTask): StoredTask;
  update(id: string, changes: TaskChanges): StoredTask | undefined;
  /** 删除任务及其子任务，返回被删除的任务；找不到时返回空数组。 */
  remove(id: string): StoredTask[];
}

// 子任务只支持一层：父任务必须存在且本身不是子任务，已有子任务的任务也不能再挂到别处。
function checkParent(stored: StoredTask[], parentId: string, selfId?: string) {
  const tasks = stored.map(normalize);
  if (parentId === selfId) throw new TaskConflictError("任务不能作为自己的子任务。");
  const parent = tasks.find((task) => task.id === parentId);
  if (!parent) throw new TaskConflictError("找不到要挂靠的父任务。");
  if (parent.parentId) throw new TaskConflictError("子任务下不能再建子任务，只支持一层。");
  if (selfId && tasks.some((task) => task.parentId === selfId)) {
    throw new TaskConflictError("这条任务已有子任务，不能再变成别人的子任务。");
  }
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): StoredTask[] {
    if (!existsSync(filename)) return [];
    return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: StoredTask[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    create({ title, due, priority, effort, parentId }) {
      const tasks = list();
      if (parentId !== undefined) checkParent(tasks, parentId);
      const task: StoredTask = { id: randomUUID(), title, done: false };
      if (due !== undefined) task.due = due;
      if (priority !== undefined) task.priority = priority;
      if (effort !== undefined) task.effort = effort;
      if (parentId !== undefined) task.parentId = parentId;
      save([...tasks, task]);
      return task;
    },

    update(id, changes) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return undefined;
      if (typeof changes.parentId === "string") checkParent(tasks, changes.parentId, id);

      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) continue;
        if (value === null) delete task[key];
        else task[key] = value;
      }
      save(tasks);
      return task;
    },

    remove(id) {
      const tasks = list();
      const removed = tasks.filter((task) => task.id === id || normalize(task).parentId === id);
      if (!removed.some((task) => task.id === id)) return [];

      save(tasks.filter((task) => !removed.includes(task)));
      return removed;
    },
  };
}
