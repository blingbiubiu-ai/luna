import { createRootRoute, Outlet } from "@tanstack/react-router";

import { AppBreadcrumb } from "@/components/app-breadcrumb";
import { AppSidebar } from "@/components/app-sidebar";
import { HeaderActions } from "@/components/header-actions";
import { CurrentSpaceBadge } from "@/components/space-switcher";
import type { CSSProperties } from "react";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/sonner";

export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  return (
    <SidebarProvider className="min-w-0 flex-1" style={{ "--sidebar-width": "14rem" } as CSSProperties}>
      <AppSidebar className="md:left-(--rail-width)" />
      <SidebarInset className="luna-shell h-svh min-w-0">
        <header className="luna-header flex shrink-0 items-center gap-2">
          <SidebarTrigger className="-ml-1" />
          <AppBreadcrumb />
          <span className="ml-auto" />
          <CurrentSpaceBadge />
          <HeaderActions />
        </header>
        <div className="luna-content flex flex-1 min-h-0 flex-col">
          <Outlet />
        </div>
      </SidebarInset>
      <Toaster position="top-center" />
    </SidebarProvider>
  );
}
