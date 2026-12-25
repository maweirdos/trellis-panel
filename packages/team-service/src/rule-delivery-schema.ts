export const TEAM_RULE_DELIVERY_SQL = `
CREATE TABLE team_rule_delivery_history(
  deliveryId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES projects(projectId),
  taskId TEXT NOT NULL,
  spaceId TEXT NOT NULL,
  taskCreatedAt TEXT NOT NULL,
  executionId TEXT NOT NULL,
  generation INTEGER NOT NULL,
  nodeId TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  packageId TEXT NOT NULL,
  versionId TEXT NOT NULL,
  recordJson TEXT NOT NULL
);
CREATE INDEX team_rule_delivery_task ON team_rule_delivery_history(projectId,taskId,executionId);
CREATE UNIQUE INDEX team_rule_delivery_target ON team_rule_delivery_history(projectId,taskId,spaceId,taskCreatedAt,executionId,generation,nodeId,attempt,packageId,versionId);
CREATE TABLE team_rule_delivery_reviews(
  reviewId TEXT PRIMARY KEY,
  projectId TEXT NOT NULL REFERENCES projects(projectId),
  taskId TEXT NOT NULL,
  spaceId TEXT NOT NULL,
  taskCreatedAt TEXT NOT NULL,
  actorId TEXT NOT NULL REFERENCES people(userId),
  kind TEXT NOT NULL,
  revision INTEGER NOT NULL,
  recordJson TEXT NOT NULL,
  UNIQUE(reviewId,kind)
);
CREATE INDEX team_rule_delivery_review_task ON team_rule_delivery_reviews(projectId,taskId,actorId,kind);
`
