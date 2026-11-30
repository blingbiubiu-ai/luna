UPDATE agent_lineages
SET template_json = json_remove(
  template_json,
  '$.onboarding.autoInitiate',
  '$.onboarding.personaChecklist',
  '$.onboarding.tools',
  '$.onboarding.gitSshGuide',
  '$.onboarding.repos',
  '$.onboarding.customInstructions'
)
WHERE json_type(template_json, '$.onboarding') = 'object';
