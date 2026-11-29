import { Helmet } from "react-helmet-async";
import { useTranslation } from "react-i18next";
import { cn } from "../../utils/cn";
import { Home, RefreshCw } from "lucide-react";

/**
 * The fallback after a render crash. It deliberately avoids `Layout`, router
 * links and data queries, any of which may be what crashed, so it can also be
 * rendered outside every provider.
 */
export function ErrorContent() {
  const { t } = useTranslation();

  return (
    <main
      className={cn(
        "flex flex-col items-center justify-center",
        "min-h-screen px-6 py-12",
        "bg-[#F5F5F5] dark:bg-[#1a1a1a]",
      )}
    >
      <h1
        className={cn(
          "text-8xl font-brand font-bold text-black mb-4",
          "dark:text-white",
        )}
      >
        500
      </h1>
      <h2
        className={cn(
          "text-2xl font-brand font-bold text-black mb-4",
          "dark:text-white",
        )}
      >
        {t("serverError.heading")}
      </h2>
      <p
        className={cn(
          "text-gray-600 mb-8 text-center max-w-md",
          "dark:text-gray-400",
        )}
      >
        {t("serverError.message")}
      </p>
      <div className={cn("flex gap-4")}>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className={cn(
            "flex items-center gap-2",
            "px-6 py-3",
            "bg-black text-white",
            "hover:bg-gray-800",
            "dark:bg-white dark:text-black dark:hover:bg-gray-200",
          )}
        >
          <RefreshCw size={20} />
          {t("serverError.tryAgain")}
        </button>
        <a
          href="/"
          className={cn(
            "flex items-center gap-2",
            "px-6 py-3 text-black dark:text-white",
            "border border-gray-300",
            "hover:bg-gray-100",
            "dark:border-gray-700 dark:hover:bg-gray-900",
          )}
        >
          <Home size={20} />
          {t("serverError.goHome")}
        </a>
      </div>
    </main>
  );
}

export function ErrorPage() {
  const { t } = useTranslation();

  return (
    <>
      <Helmet>
        <title>{t("serverError.title") || "Server Error - Gitdog"}</title>
        <meta name="description" content={t("serverError.description") || ""} />
      </Helmet>
      <ErrorContent />
    </>
  );
}
