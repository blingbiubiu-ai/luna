import { createFileRoute } from "@tanstack/react-router";

import { AccountPageRedirect } from "@/components/account-page-redirect";

/** Plugins moved to the account-level page on the platform rail. */
export const Route = createFileRoute("/$agentId/plugins/")({
  component: () => <AccountPageRedirect page="plugins" />,
});
