import "./stock-logo.css";
import { useState } from "react";
import { useTranslation } from "react-i18next";
export function StockLogo({
  symbol,
  size = "small",
  instrumentType,
  allowExternalLogo = false,
}: {
  symbol: string;
  size?: "small" | "large";
  instrumentType?: string | null;
  allowExternalLogo?: boolean;
}) {
  const { t } = useTranslation();
  const [failedUrl, setFailedUrl] = useState<string>();
  // The symbol endpoint uses US tickers. Do not turn a foreign exchange-qualified
  // symbol into a different US company that happens to use the same ticker.
  const parts = symbol.trim().toUpperCase().split(":");
  const [ticker, exchange] = parts;
  const supported = (!instrumentType || instrumentType === "Common Stock" || instrumentType === "ETF") &&
    parts.length <= 2 && /^[A-Z][A-Z0-9.-]{0,14}$/.test(ticker) &&
    (!exchange || ["NASDAQ", "NYSE", "AMEX", "NYSEARCA", "NYSE ARCA", "BATS"].includes(exchange));
  // Only the public Market catalogue opts in to external images.
  const url = allowExternalLogo && supported ? `https://api.elbstream.com/logos/symbol/${encodeURIComponent(ticker)}` : undefined;
  const imageUrl = url === failedUrl ? undefined : url;
  return (
    <span
      className={`market-stock-logo market-stock-logo-${size} ${imageUrl ? "market-stock-logo-image" : "market-stock-logo-symbol"}`}
      title={allowExternalLogo && !imageUrl ? t("marketApi.logoUnavailable", { symbol }) : symbol}
    >
      {imageUrl ? (
        <img
          src={imageUrl}
          alt={symbol}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          width={size === "large" ? 52 : 32}
          height={size === "large" ? 52 : 32}
          style={{ objectFit: "contain", maxWidth: "100%", maxHeight: "100%" }}
          onError={() => setFailedUrl(imageUrl)}
        />
      ) : (
        ticker.slice(0, 5)
      )}
    </span>
  );
}

export function LogoAttribution() {
  const { t } = useTranslation();
  return <footer className="stock-logo-attribution"><a href="https://elbstream.com" target="_blank" rel="noreferrer">{t("marketApi.logoAttribution")}</a></footer>;
}
