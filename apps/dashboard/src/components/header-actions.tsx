import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Children, type ReactNode } from "react";

import { LanguageToggle } from "@/components/language-toggle";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * Shared top-right header action capsule: optional page actions + Refresh,
 * Language, and Theme toggles.
 */
export function HeaderActions({
  children,
  className,
}: {
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const hasExtraActions = Children.toArray(children).length > 0;

  return (
    <div className={cn("luna-header-actions", className)}>
      {children}
      {hasExtraActions && <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />}
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("Refresh dashboard")}
        onClick={() => void queryClient.invalidateQueries()}
      >
        <RefreshCw className="size-4" />
      </Button>
      <LanguageToggle />
      <ThemeToggle />
    </div>
  );
}
