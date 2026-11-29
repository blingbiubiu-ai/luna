CREATE TABLE lineage_shadow_onboardings (
  subscription_id TEXT NOT NULL REFERENCES lineage_subscriptions(id),
  shadow_id TEXT NOT NULL REFERENCES agent_shadows(id),
  session_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, shadow_id)
);
