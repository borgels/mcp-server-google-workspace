import { encodePathParam } from '../path-params.js';
import type { UpstreamClient } from './client.js';

/**
 * Google Tasks API v1 (https://developers.google.com/workspace/tasks/reference/rest). Only an open task without
 * subtasks, links or an assignment is deleted (deleteTask).
 */

type Json = Record<string, unknown>;

const obj = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function shapeTask(value: unknown): Json {
  const t = obj(value);
  return {
    id: t.id,
    title: t.title,
    notes: t.notes,
    status: t.status,
    due: t.due,
    completed: t.completed,
    parent: t.parent,
    updated: t.updated,
    webViewLink: t.webViewLink,
  };
}

/** A due date as the API takes it: RFC 3339 at midnight UTC (Tasks keeps only the date). */
function dueOf(date: string): string {
  return `${date}T00:00:00.000Z`;
}

export async function listTaskLists(client: UpstreamClient, input: { pageToken?: string }): Promise<unknown> {
  const answer = obj(await client.get('tasks', '/users/@me/lists', { maxResults: 100, pageToken: input.pageToken }));
  return {
    taskLists: arr(answer.items).map(l => ({ id: obj(l).id, title: obj(l).title, updated: obj(l).updated })),
    nextPageToken: answer.nextPageToken,
  };
}

export async function listTasks(
  client: UpstreamClient,
  input: { taskList?: string; showCompleted?: boolean; dueMin?: string; dueMax?: string; maxResults?: number; pageToken?: string },
): Promise<unknown> {
  const list = encodePathParam(input.taskList ?? '@default', 'taskList');
  const answer = obj(
    await client.get('tasks', `/lists/${list}/tasks`, {
      showCompleted: input.showCompleted ?? false,
      showHidden: input.showCompleted ?? false,
      dueMin: input.dueMin ? dueOf(input.dueMin) : undefined,
      dueMax: input.dueMax ? dueOf(input.dueMax) : undefined,
      maxResults: input.maxResults ?? 50,
      pageToken: input.pageToken,
    }),
  );
  return { tasks: arr(answer.items).map(shapeTask), nextPageToken: answer.nextPageToken };
}

export async function createTask(
  client: UpstreamClient,
  input: { taskList?: string; title: string; notes?: string; due?: string },
): Promise<unknown> {
  const list = encodePathParam(input.taskList ?? '@default', 'taskList');
  const body: Json = { title: input.title };
  if (input.notes !== undefined) body.notes = input.notes;
  if (input.due !== undefined) body.due = dueOf(input.due);
  return shapeTask(await client.post('tasks', `/lists/${list}/tasks`, body));
}

export async function updateTask(
  client: UpstreamClient,
  input: { taskList?: string; task: string; title?: string; notes?: string; due?: string; completed?: boolean },
): Promise<unknown> {
  const list = encodePathParam(input.taskList ?? '@default', 'taskList');
  const path = `/lists/${list}/tasks/${encodePathParam(input.task, 'task')}`;
  const body: Json = {};
  if (input.title !== undefined) body.title = input.title;
  if (input.notes !== undefined) body.notes = input.notes;
  if (input.due !== undefined) body.due = dueOf(input.due);
  if (input.completed !== undefined) body.status = input.completed ? 'completed' : 'needsAction';
  if (Object.keys(body).length === 0) throw new Error('Give at least one field to change.');
  // The task as it was, so the change can be undone.
  const before = shapeTask(await client.get('tasks', path));
  const after = shapeTask(await client.patch('tasks', path, body));
  return { task: after, before: Object.fromEntries(Object.keys(body).map(key => [key, before[key]])) };
}

/** Task pages read to look for subtasks: 100 tasks a page, so up to 2,000 tasks in a list. */
export const MAX_TASK_PAGES = 20;

/**
 * Delete an open task. Reads it first and refuses, without deleting: a task that is done or whose status is not
 * given, one that is deleted or hidden, one with links (made from a mail, a document or a chat) or an assignment
 * (assigned from a document or a space), and one with subtasks (every task of the list is read, done and hidden
 * ones too, to look for one whose parent is this task; a list too long to read in full deletes nothing). A deleted
 * task cannot be restored.
 */
export async function deleteTask(client: UpstreamClient, input: { taskList?: string; task: string }): Promise<unknown> {
  const list = encodePathParam(input.taskList ?? '@default', 'taskList');
  const path = `/lists/${list}/tasks/${encodePathParam(input.task, 'task')}`;
  const task = obj(await client.get('tasks', path));
  if (task.id !== input.task) throw new Error('Google did not give the task asked for. Nothing was deleted.');
  if (task.status !== 'needsAction') throw new Error('Refused: the task is done, or its status is not given; a done task is history. Nothing was deleted.');
  if (task.deleted === true || task.hidden === true) throw new Error('Refused: the task is already deleted or hidden. Nothing was deleted.');
  if ((task.links !== undefined && arr(task.links).length > 0) || task.assignmentInfo !== undefined) {
    throw new Error('Refused: the task was made from a mail, a document or a chat, or assigned to the person. Nothing was deleted.');
  }
  let pageToken: string | undefined;
  for (let page = 1; ; page += 1) {
    if (page > MAX_TASK_PAGES) throw new Error('Refused: the list has too many tasks to check for subtasks. Nothing was deleted.');
    const answer = obj(
      await client.get('tasks', `/lists/${list}/tasks`, { showCompleted: true, showHidden: true, showDeleted: false, maxResults: 100, pageToken }),
    );
    if (!Array.isArray(answer.items) && answer.items !== undefined) throw new Error('Google did not give the list of tasks. Nothing was deleted.');
    if (arr(answer.items).some(item => obj(item).parent === input.task)) {
      throw new Error('Refused: the task has subtasks. Nothing was deleted.');
    }
    pageToken = typeof answer.nextPageToken === 'string' && answer.nextPageToken !== '' ? answer.nextPageToken : undefined;
    if (!pageToken) break;
  }
  await client.delete('tasks', path);
  return { deleted: true, task: input.task, title: task.title };
}
