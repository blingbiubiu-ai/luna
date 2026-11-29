CREATE TABLE shadow_onboardings (
  scope_key TEXT NOT NULL,
  shadow_id TEXT NOT NULL REFERENCES agent_shadows(id),
  session_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  PRIMARY KEY (scope_key, shadow_id)
);
--> statement-breakpoint
INSERT OR IGNORE INTO shadow_onboardings (scope_key, shadow_id, session_id, triggered_at)
SELECT 'lineage:' || subscription_id, shadow_id, session_id, triggered_at
FROM lineage_shadow_onboardings;
--> statement-breakpoint
DROP TABLE lineage_shadow_onboardings;
