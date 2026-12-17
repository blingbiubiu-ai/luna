import { createFileRoute } from "@tanstack/react-router";

import { AccountPageRedirect } from "@/components/account-page-redirect";

/** Provider logins moved to the account model page; plugins are a platform concept. */
export const Route = createFileRoute("/$agentId/plugins/")({
  component: () => <AccountPageRedirect page="models" />,
});
