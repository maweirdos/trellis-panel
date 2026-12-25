export const TEAM_LESSONS_SQL = `
CREATE TABLE governance_lessons(lessonId TEXT PRIMARY KEY,projectId TEXT NOT NULL REFERENCES projects(projectId),spaceId TEXT NOT NULL,revision INTEGER NOT NULL,recordJson TEXT NOT NULL);
CREATE INDEX governance_lesson_space ON governance_lessons(projectId,spaceId,lessonId);
CREATE INDEX governance_lesson_task ON governance_lessons(projectId,spaceId,json_extract(recordJson,'$.source.task.taskId'));
`
