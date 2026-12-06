import { cn } from "@/lib/utils";

/**
 * Shared Luna brand mark used across the dashboard rail and standalone pages.
 */
export function LunaBrandIcon({
  className,
  testId,
}: {
  readonly className?: string;
  readonly testId?: string;
}) {
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-linear-to-br from-white to-[#eceee8] shadow-xs ring-1 ring-[#d6d8cf] dark:from-[#262922] dark:to-[#1b1d18] dark:ring-[#353a30]",
        className,
      )}
      data-testid={testId}
      aria-hidden="true"
    >
      <svg viewBox="0 0 40 40" className="size-full" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="12.5" y="10" width="5.5" height="20" rx="2.75" className="fill-[#2c2d27] dark:fill-[#eceee6]" />
        <path
          d="M19.8 24.5H25.2C26.75 24.5 28 25.75 28 27.25C28 28.77 26.75 30 25.2 30H19.8C18.25 30 17 28.77 17 27.25C17 25.75 18.25 24.5 19.8 24.5Z"
          className="fill-[#7f987a] dark:fill-[#8da788]"
        />
        <circle cx="25.2" cy="13.2" r="2.75" className="fill-[#a3b69e] dark:fill-[#b1c5ac]" />
      </svg>
    </span>
  );
}
