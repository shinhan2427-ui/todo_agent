import { Router } from "express";
import { z } from "zod";
import {
  dueDate,
  efforts,
  priorities,
  title,
  TaskConflictError,
  type TaskStore,
} from "./task-store.ts";

const createTaskSchema = z.strictObject({
  title,
  due: dueDate.optional(),
  priority: z.enum(priorities).optional(),
  effort: z.enum(efforts).optional(),
  parentId: z.string().min(1).optional(),
});
const updateTaskSchema = z
  .strictObject({
    title: title.optional(),
    done: z.boolean().optional(),
    due: dueDate.nullable().optional(),
    priority: z.enum(priorities).nullable().optional(),
    effort: z.enum(efforts).nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题和有效的可选字段。" });
    }
    try {
      res.status(201).json(tasks.create(input.data));
    } catch (error) {
      if (error instanceof TaskConflictError) return res.status(409).json({ error: error.message });
      throw error;
    }
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供至少一个有效的可修改字段。" });
    }
    try {
      const updated = tasks.update(req.params.id, input.data);
      if (!updated) return res.status(404).json(taskNotFound);
      res.json(updated);
    } catch (error) {
      if (error instanceof TaskConflictError) return res.status(409).json({ error: error.message });
      throw error;
    }
  });

  router.delete("/:id", (req, res) => {
    if (tasks.remove(req.params.id).length === 0) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
