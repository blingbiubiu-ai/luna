import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A titled card holding a list of rows, as on the account, team and member pages. */
export function ListCard({ title, count, description, actions, empty, children, footer, className }: {
  /** Without a title the header row holds only the actions, e.g. a search toolbar under tabs. */
  readonly title?: ReactNode;
  readonly count?: number | undefined;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  /** Shown instead of the rows when there are none. */
  readonly empty?: ReactNode;
  readonly children?: ReactNode;
  /** Below the rows, e.g. "显示更多". */
  readonly footer?: ReactNode;
  readonly className?: string;
}) {
  const hasTitle = title !== undefined || description !== undefined;
  return (
    <section className={cn("overflow-hidden rounded-xl border bg-card", className)}>
      <div className="flex flex-wrap items-center gap-3 border-b px-5 py-3.5">
        {hasTitle && (
          <div className="min-w-0 flex-1">
            {title !== undefined && (
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold">{title}</h2>
                {count !== undefined && <span className="text-xs tabular-nums text-muted-foreground">{count}</span>}
              </div>
            )}
            {description ? <p className={cn("text-xs text-muted-foreground", title !== undefined && "mt-0.5")}>{description}</p> : null}
          </div>
        )}
        {actions ? <div className={cn("flex min-w-0 items-center gap-2", hasTitle ? "shrink-0" : "flex-1")}>{actions}</div> : null}
      </div>
      {empty ?? <div className="divide-y">{children}</div>}
      {footer ? <div className="border-t px-5 py-2.5">{footer}</div> : null}
    </section>
  );
}

/** One row of a ListCard: a leading mark, a title with a line below it, and trailing actions. */
export function ListRow({ leading, title, subtitle, trailing, href, onNavigate, className }: {
  readonly leading?: ReactNode;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly trailing?: ReactNode;
  readonly href?: string;
  readonly onNavigate?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
  readonly className?: string;
}) {
  const body = (
    <>
      {leading}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">{title}</div>
        {subtitle ? <p className="mt-0.5 truncate text-xs text-muted-foreground">{subtitle}</p> : null}
      </div>
      {trailing ? <div className="flex shrink-0 items-center gap-1.5">{trailing}</div> : null}
    </>
  );
  const rowClass = cn("flex items-center gap-3 px-5 py-3.5", className);
  return href
    ? <a href={href} onClick={onNavigate} className={cn(rowClass, "transition-colors hover:bg-muted/40")}>{body}</a>
    : <div className={rowClass}>{body}</div>;
}

/** The empty state inside a ListCard. */
export function ListEmpty({ children, action }: { readonly children: ReactNode; readonly action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-5 py-10 text-center text-sm text-muted-foreground">
      <p>{children}</p>
      {action}
    </div>
  );
}
