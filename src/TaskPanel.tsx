import type { Task } from "../shared/task.ts";
import {
  dateIn,
  describeDue,
  effortLabel,
  isUrgent,
  priorityLabel,
  urgencyOrder,
} from "../shared/task-view.ts";

interface TaskPanelProps {
  tasks: Task[];
  error: string;
}

function Badges({ task, today }: { task: Task; today: string }) {
  const overdue = !task.done && task.due !== undefined && task.due < today;
  return (
    <span className="badges">
      {task.due && !task.done && (
        <span className={overdue ? "badge danger" : isUrgent(task, today) ? "badge warn" : "badge"}>
          {describeDue(task.due, today)}
        </span>
      )}
      {task.priority && !task.done && (
        <span className={`badge priority-${task.priority}`}>{priorityLabel[task.priority]}</span>
      )}
      {task.effort && !task.done && <span className="badge">{effortLabel[task.effort]}</span>}
    </span>
  );
}

function TaskItem({ task, all, today }: { task: Task; all: Task[]; today: string }) {
  const children = all.filter((child) => child.parentId === task.id);
  return (
    <li className={task.done ? "task done" : "task"}>
      <span className="check" aria-label={task.done ? "已完成" : "未完成"}>
        {task.done ? "✓" : ""}
      </span>
      <div>
        <span className="title">{task.title}</span>
        {children.length > 0 && (
          <span className="progress">
            {children.filter((child) => child.done).length}/{children.length}
          </span>
        )}
        <Badges task={task} today={today} />
        {children.length > 0 && (
          <ul>
            {children.map((child) => (
              <TaskItem key={child.id} task={child} all={all} today={today} />
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** 实时清单面板：只读，所有修改都通过和小明对话完成，确保只有一条修改路径。 */
export function TaskPanel({ tasks, error }: TaskPanelProps) {
  const today = dateIn(Intl.DateTimeFormat().resolvedOptions().timeZone, new Date());
  const roots = tasks.filter(
    (task) => !task.parentId || !tasks.some((parent) => parent.id === task.parentId),
  );
  const pending = urgencyOrder(
    roots.filter((task) => !task.done),
    today,
  );
  const done = roots.filter((task) => task.done);
  const urgent = tasks.filter((task) => isUrgent(task, today)).length;

  return (
    <aside className="panel" aria-label="任务清单">
      <h2>
        我的清单
        <span>
          {pending.length} 条待办{urgent > 0 && <em> · {urgent} 条已到期</em>}
        </span>
      </h2>
      {error && <p className="error">{error}</p>}
      {tasks.length === 0 ? (
        <p className="empty">还没有任务，试试对小明说「帮我记一下买牛奶」。</p>
      ) : (
        <>
          {pending.length === 0 ? (
            <p className="empty">待办全部完成了 🎉</p>
          ) : (
            <ul>
              {pending.map((task) => (
                <TaskItem key={task.id} task={task} all={tasks} today={today} />
              ))}
            </ul>
          )}
          {done.length > 0 && (
            <details>
              <summary>已完成 {done.length} 条</summary>
              <ul>
                {done.map((task) => (
                  <TaskItem key={task.id} task={task} all={tasks} today={today} />
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </aside>
  );
}
