UPDATE agent_shadows
SET name = (SELECT a.name FROM luna_agents a WHERE a.id = agent_shadows.agent_id)
WHERE name = '本体'
  AND id IN (SELECT default_shadow_id FROM luna_agents);
--> statement-breakpoint
UPDATE users
SET display_name = (
  SELECT sh.name FROM agent_shadows sh WHERE sh.reply_user_id = users.id
)
WHERE kind = 'shadow'
  AND display_name = '本体'
  AND id IN (
    SELECT sh.reply_user_id
    FROM agent_shadows sh
    INNER JOIN luna_agents a ON a.default_shadow_id = sh.id
  );
