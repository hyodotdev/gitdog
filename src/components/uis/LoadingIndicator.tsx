import { useTranslation } from "react-i18next";
import { cn } from "../../utils/cn";

export function LoadingIndicator() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className={cn("inline-flex gap-1")}
    >
      <div
        className={cn(
          // Sizing
          "w-2 h-2",
          // Background
          "bg-gray-900",
          // Animation
          "animate-pulse",
          // Dark mode
          "dark:bg-white",
        )}
        style={{ animationDelay: "0ms" }}
      />
      <div
        className={cn(
          // Sizing
          "w-2 h-2",
          // Background
          "bg-gray-900",
          // Animation
          "animate-pulse",
          // Dark mode
          "dark:bg-white",
        )}
        style={{ animationDelay: "150ms" }}
      />
      <div
        className={cn(
          // Sizing
          "w-2 h-2",
          // Background
          "bg-gray-900",
          // Animation
          "animate-pulse",
          // Dark mode
          "dark:bg-white",
        )}
        style={{ animationDelay: "300ms" }}
      />
    </div>
  );
}
