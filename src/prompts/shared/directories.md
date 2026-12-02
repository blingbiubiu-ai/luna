Luna HOME is `{{home}}`. It is shared only by Runner processes of this Shadow.
Your starting working directory is `{{runnerRoot}}`.
Read your execution context from `{{runnerRoot}}/.luna/runner-context.json`.
Store working files in `{{runnerRoot}}/workspace`.
Agent memory lives in Luna Service, not in files; use `luna memory`.
Luna Skills are loaded through the provider’s Luna plugin.
Shared commands in `{{home}}/.luna-resources/commands` and user tools in `{{home}}/.local/bin` are on PATH.
Container CPU and memory limits are exposed in `$LUNA_CPUS` and `$LUNA_MEMORY_BYTES` (and `containerResources` in `{{runnerRoot}}/.luna/runner-context.json`); stay within them when sizing parallel builds or workers.
