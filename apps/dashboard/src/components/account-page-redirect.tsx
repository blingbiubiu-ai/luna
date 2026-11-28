import { useEffect } from "react";

import { useRouteAgent } from "@/lib/agent-route";
import { accountPageHref, type AccountPage } from "@/lib/account-pages";
import { appHistory } from "@/lib/app-history";

/** Former Agent pages for account resources: keep links and login callbacks working by opening the account page. */
export function AccountPageRedirect({ page }: { readonly page: AccountPage }) {
  const agent = useRouteAgent();
  useEffect(() => {
    const params = Object.fromEntries(new URLSearchParams(appHistory.location.search));
    appHistory.replace(accountPageHref(page, agent.id, params));
  }, [page, agent.id]);
  return <p role="status" className="p-6 text-sm text-muted-foreground">正在打开…</p>;
}
